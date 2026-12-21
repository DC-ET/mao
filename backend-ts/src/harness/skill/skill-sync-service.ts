import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { Writable } from 'node:stream';
import archiver from 'archiver';
import { harnessLog } from '../log.js';
import type { Agent } from '../deps.js';
import type { PathSandbox } from '../safety/path-sandbox.js';
import type { RuntimeDataResolver } from '../runtime/runtime-data-resolver.js';
import type { SkillLoader } from './skill-loader.js';
import type { SkillViewService } from './skill-view.service.js';
import { isValidSkillName, parseSkillMdContent, type SkillDocument } from './skill-md.js';

/** 角色授权查询。测试不注入时视为没有授权。includeAgentSpecific=false 只返回「全部 Agent」。 */
export interface SystemSkillGrantLookup {
  namesFor(userId: number, agentId: number, includeAgentSpecific?: boolean): Promise<string[]>;
}

const EMPTY_GRANTS: SystemSkillGrantLookup = { namesFor: async () => [] };

export class SkillSyncService {
  private readonly syncState = new Map<string, Map<string, number>>();
  /** sessionId → 服务端下发 skill_sync_required 的时刻（LOCAL 同步耗时观测，容量截断防泄漏）。 */
  private readonly localSyncDispatches = new Map<number, number>();

  constructor(
    private readonly skillLoader: SkillLoader,
    private readonly pathSandbox: PathSandbox,
    private readonly runtimeDataResolver: RuntimeDataResolver,
    private readonly userSkillsDir: string,
    private readonly skillViewService: SkillViewService,
    private readonly grants: SystemSkillGrantLookup = EMPTY_GRANTS,
  ) {}

  async syncToSession(
    agent: Agent,
    runtimeUserId: number | null,
    sessionId: number | null,
  ): Promise<{ failed: string[] }> {
    if (runtimeUserId == null || sessionId == null) {
      harnessLog('warn', 'Cannot sync skills: userId or sessionId is null');
      return { failed: [] };
    }
    const userId = runtimeUserId;
    const failed = new Set<string>();
    const systemNames = await this.resolveSystemSkillNames(agent, runtimeUserId);
    const userSkillFolders = new Map<string, string>();
    for (const [name, doc] of Object.entries(this.loadUserSkillDocs(userId))) {
      if (doc.folderPath) userSkillFolders.set(name, doc.folderPath);
    }
    // 系统技能与用户技能统一进 merged（用户技能同名覆盖系统技能），链接目标分开：
    // 系统技能 → 用户级只读视图（skill-views/{u}/{name}）；用户技能 → userskills/{u}/{name}
    const merged = new Map<string, { folder: string; system: boolean }>();
    for (const name of systemNames) {
      const folder = this.skillLoader.getSkillFolder(name);
      if (folder) merged.set(name, { folder, system: true });
    }
    for (const [k, v] of userSkillFolders) merged.set(k, { folder: v, system: false });
    if (merged.size === 0) return { failed: [] };

    const runtimeDir = this.runtimeDataResolver.resolveSessionRuntimeDir(userId, sessionId);
    const skillsDir = this.runtimeDataResolver.resolveSkillsDir(userId, sessionId);
    this.pathSandbox.addAllowedRoot(runtimeDir);
    mkdirSync(skillsDir, { recursive: true });
    const state = this.getSyncState(agent.id, userId, sessionId);
    const toRemove = new Set(state.keys());
    for (const [skillName, entry] of merged) {
      toRemove.delete(skillName);
      const targetFolder = path.join(skillsDir, skillName);
      try {
        if (!isValidSkillName(skillName)) {
          harnessLog('warn', `Skip syncing skill with unsafe name: ${skillName}`);
          continue;
        }
        assertInside(skillsDir, targetFolder);
        let linkSource = entry.folder;
        if (entry.system) {
          // 系统技能先物化「用户+Agent 级只读视图」，链接指向视图（路径稳定，源永进不了容器）。
          // 视图按 (user, agent) 物化（2026-11-07）：容器只 ro 挂载当前 (user, agent) 的视图目录，
          // 其他 Agent 的技能视图在容器内不存在。agent.id 理论不可达为空（session.agent_id NOT NULL），
          // 空则本轮降级不挂载（failed 清单剔除），与物化失败同径。
          if (agent.id == null) {
            removeSkillLink(targetFolder);
            state.delete(skillName);
            failed.add(skillName);
            harnessLog('warn', `Skip syncing skill ${skillName}: agent id is missing`);
            continue;
          }
          const viewPath = await this.skillViewService.ensureView(userId, agent.id, skillName, entry.folder);
          if (viewPath == null) {
            // 源已下线：清掉残留链接，避免指向不存在视图的悬空（视图已由 ensureView 清理）；
            // 本轮实际不可读，计入 failed 让调用侧从可用清单剔除（D7：清单与路径一致）。
            removeSkillLink(targetFolder);
            state.delete(skillName);
            failed.add(skillName);
            continue;
          }
          linkSource = viewPath;
        }
        linkSkill(linkSource, targetFolder);
        // 链接指向视图 / 用户技能目录；源更新由下一轮 sync 重建视图后即时可读，
        // state 仅用于追踪本会话已挂载的技能名
        state.set(skillName, 0);
        harnessLog('info', `Linked skill ${skillName} to ${targetFolder}`);
      } catch (e) {
        // 物化失败降级（技术方案 §4.3）：该技能本轮不挂载（删除已有链接）并告警，
        // 避免「指向不存在视图」的悬空；下一轮 sync 会重新尝试
        try {
          removeSkillLink(targetFolder);
        } catch { /* 链接清理失败不影响其余技能 */ }
        state.delete(skillName);
        failed.add(skillName);
        harnessLog('error', `Failed to sync skill ${skillName} to session runtime: ${(e as Error).message}`);
      }
    }
    for (const name of toRemove) {
      try {
        if (!isValidSkillName(name)) continue;
        const target = path.join(skillsDir, name);
        assertInside(skillsDir, target);
        removeSkillLink(target);
      } catch { /* ignore */ }
      state.delete(name);
    }
    return { failed: [...failed] };
  }

  getUserSkillNames(userId: number): string[] {
    return Object.keys(this.loadUserSkillDocs(userId));
  }

  /**
   * LOCAL 技能同步耗时观测：WS handler 下发 skill_sync_required 时记时刻，
   * /v1/skills/sync-package 到达时取出算 elapsed（取出即删，不跨轮污染）。
   * 容量截断：正常同 sessionId 覆盖写，不会膨胀；兜底防异常会话堆积。
   */
  recordLocalSyncDispatched(sessionId: number, dispatchedAt: number): void {
    if (this.localSyncDispatches.size >= 1000) {
      const oldest = this.localSyncDispatches.keys().next().value;
      if (oldest != null) this.localSyncDispatches.delete(oldest);
    }
    this.localSyncDispatches.set(sessionId, dispatchedAt);
  }

  /** 取出并删除该会话的下发时刻；无记录返回 null（旧客户端 / 观测缺失时不误报）。 */
  takeLocalSyncDispatchedAt(sessionId: number): number | null {
    const at = this.localSyncDispatches.get(sessionId);
    this.localSyncDispatches.delete(sessionId);
    return at ?? null;
  }

  /** Skills previously synced to this session that are no longer on the agent/user. */
  async getRemovedSkillNames(agent: Agent | null | undefined, userId: number | null, sessionId: number | null): Promise<string[]> {
    if (agent == null || sessionId == null) return [];
    const state = userId == null ? undefined : this.syncState.get(`${agent.id}:${userId}:${sessionId}`);
    if (state == null || state.size === 0) return [];
    const current = new Set(await this.resolveSystemSkillNames(agent, userId));
    if (userId != null) {
      for (const name of Object.keys(this.loadUserSkillDocs(userId))) current.add(name);
    }
    const removed: string[] = [];
    for (const name of state.keys()) {
      if (!current.has(name)) removed.push(name);
    }
    return removed;
  }

  getUserSkillDocuments(userId: number): SkillDocument[] {
    return Object.values(this.loadUserSkillDocs(userId));
  }

  loadUserSkillDocs(userId: number): Record<string, SkillDocument> {
    const result: Record<string, SkillDocument> = {};
    const root = path.join(this.userSkillsDir, String(userId));
    if (!existsSync(root)) return result;
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      return result;
    }
    for (const name of entries) {
      const folder = path.join(root, name);
      try {
        if (!statSync(folder).isDirectory()) continue;
        const skillMd = path.join(folder, 'SKILL.md');
        if (!existsSync(skillMd) || !statSync(skillMd).isFile()) continue;
        const doc = parseSkillMdContent(readFileSync(skillMd, 'utf8'));
        if (doc?.name && isValidSkillName(doc.name)) {
          doc.filePath = path.resolve(skillMd);
          doc.folderPath = path.resolve(folder);
          result[doc.name] = doc;
        }
      } catch { /* skip */ }
    }
    return result;
  }

  /**
   * Agent 侧共用系统技能名。空（NULL / 空数组 / 非法 JSON）一律返回空清单，
   * 不回退「加载全部」——2026-08 已按此口径修复，DB 列注释由 V209 同步校正。
   */
  resolveSkillNames(agent: Agent): string[] {
    const raw = agent.skillNames ?? agent.skills;
    if (!raw || raw.trim() === '') return [];
    try {
      const parsed = JSON.parse(raw) as string[];
      return Array.isArray(parsed) ? parsed.filter(isValidSkillName) : [];
    } catch {
      return [];
    }
  }

  /**
   * 一次会话的系统技能：Agent 共用名单（原顺序）∪ 执行身份在该 Agent 上的角色授权（仅新增部分按名字升序）。
   * 加载器里没有的名字直接丢掉，不计入挂载失败。userId 或 agent.id 为空时不查角色。
   */
  async resolveSystemSkillNames(agent: Agent, userId: number | null): Promise<string[]> {
    const agentNames = this.resolveSkillNames(agent).filter((name) => this.skillLoader.hasSkill(name));
    if (userId == null || agent.id == null) return agentNames;
    const includeSpecific = agent.deleted == null || agent.deleted === 0;
    const roleNames = await this.grants.namesFor(userId, agent.id, includeSpecific);
    const seen = new Set(agentNames);
    const extra: string[] = [];
    for (const name of roleNames) {
      if (!isValidSkillName(name) || !this.skillLoader.hasSkill(name) || seen.has(name)) continue;
      seen.add(name);
      extra.push(name);
    }
    extra.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return [...agentNames, ...extra];
  }

  private getSyncState(agentId: number | undefined, userId: number, sessionId: number): Map<string, number> {
    const key = `${agentId}:${userId}:${sessionId}`;
    let state = this.syncState.get(key);
    if (!state) {
      state = new Map();
      this.syncState.set(key, state);
    }
    return state;
  }

  async writeSyncZip(agent: Agent, sessionId: number | null, out: Writable, userId: number | null): Promise<void> {
    const systemNames = await this.resolveSystemSkillNames(agent, userId);
    const merged = new Map<string, string>();
    for (const name of systemNames) {
      const folder = this.skillLoader.getSkillFolder(name);
      if (folder) merged.set(name, folder);
    }
    if (userId != null) {
      for (const [name, doc] of Object.entries(this.loadUserSkillDocs(userId))) {
        if (doc.folderPath) merged.set(name, doc.folderPath);
      }
    }
    const state = sessionId != null && userId != null
      ? this.getSyncState(agent.id, userId, sessionId)
      : new Map<string, number>();
    const archive = archiver('zip', { zlib: { level: 5 } });
    // 客户端可能在读完响应头就断开（同步请求被 abort / 超时），此时 out 已被销毁：
    // pipeline 会立刻 reject，而 finalize() 在目的端销毁后可能永不 settle。若按
    // 「await finalize() → await done」的顺序写，done 的拒绝在此期间没有任何 handler，
    // Node 判为 unhandledRejection 直接终止进程（2026-11-25 线上 sync-package 崩溃）。
    // 先挂兜底 catch 消掉未处理窗口，再并发等待，避免被挂起的 finalize 卡住。
    const done = pipeline(archive, out);
    done.catch(() => undefined);
    for (const [skillName, sourceFolder] of merged) {
      state.set(skillName, getLastModified(sourceFolder));
      archive.directory(sourceFolder, skillName);
    }
    const skillList = [...merged.keys()].map((name) => ({ name, version: String(state.get(name) ?? 0) }));
    archive.append(JSON.stringify({ syncedAt: new Date().toISOString(), agentId: agent.id, skills: skillList }, null, 2), {
      name: '.sync-manifest.json',
    });
    const finalizing = archive.finalize();
    await Promise.all([finalizing, done]);
  }
}

/** 取整棵目录树的最大 mtime：只改嵌套文件时顶层目录 mtime 不变，仅看顶层会漏掉同步。 */
function getLastModified(folder: string): number {
  try {
    const stat = statSync(folder);
    if (!stat.isDirectory()) return stat.mtimeMs;
    let latest = stat.mtimeMs;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const child = path.join(folder, entry.name);
      const childMtime = entry.isDirectory() ? getLastModified(child) : statSync(child).mtimeMs;
      if (childMtime > latest) latest = childMtime;
    }
    return latest;
  } catch {
    return 0;
  }
}

/**
 * 以符号链接把技能源目录挂到会话 runtime 下。
 * 源目录是持久数据（全局技能 / 用户技能），链接只是引用，因此定时清理删掉 runtime 副本不会影响源，
 * 也不会让已 `npm install . -g` 的 CLI 因源目录消失而失效（npm 会 realpath 到源目录）。
 * 目标已是正确链接时跳过；否则先移除旧的实体目录或错误/悬空链接再重建。
 */
function linkSkill(src: string, dest: string): void {
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing != null) {
    if (existing.isSymbolicLink() && resolveLinkTarget(dest) === path.resolve(src)) return;
    // 悬空链接必须用 unlinkSync：rmSync 会跟随链接，ENOENT 被 force 吞掉后链接仍在
    if (existing.isSymbolicLink()) unlinkSync(dest);
    else rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(path.dirname(dest), { recursive: true });
  symlinkSync(path.resolve(src), dest, 'dir');
}

/** 移除技能链接（或历史遗留的实体副本目录）。悬空链接只能 unlink，rmSync 会跟随链接而失败。 */
function removeSkillLink(dest: string): void {
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (existing == null) return;
  if (existing.isSymbolicLink()) unlinkSync(dest);
  else rmSync(dest, { recursive: true, force: true });
}

/** 读取链接指向的绝对路径；读取失败（悬空等）时返回 null。 */
function resolveLinkTarget(link: string): string | null {
  try {
    return path.resolve(path.dirname(link), readlinkSync(link));
  } catch {
    return null;
  }
}

/** 断言 target 严格位于 root 之内，防止技能名路径穿越。 */
function assertInside(root: string, target: string): void {
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Unsafe skill target path: ${target} (outside ${root})`);
  }
}
