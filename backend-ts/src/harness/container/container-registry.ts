import { execFile as execFileCb } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { harnessLog } from '../log.js';
import type { ContainerEntrySummary, ContainerRecycleResult } from '@mao/contracts';
import type { CloudRuntimeConfig } from '../../config/app-config.js';
import { ContainerMountPlanner, type ContainerMount } from './container-mount-planner.js';
import { isChannelWorkspace } from './channel-workspace.js';
import { isSharedWorkspacePath } from '../../shared-workspace/shared-workspace-path.js';
import { containerHostsFingerprint, EMPTY_CONTAINER_HOSTS_FINGERPRINT } from '../../common/container-hosts.js';
import type { ContainerHostsResolution } from './container-hosts-resolver.js';
import type { RuntimeStatus } from './runtime-channel-server.js';
import { readRuntimeBuildManifest } from './runtime-build.js';

/**
 * 容器生命周期注册表（宿主机单例，技术方案 §5.2；2026-11-07 起容器键为 (userId, agentId)）。
 * create / start / stop / reuse、idle 与 lifetime 回收、资源限制、启动预检。
 * docker 命令统一经 DockerCli 调用，单测注入 fake。
 *
 * 容器键：`containerKey(userId, agentId)`，容器名 `mao-user-{userId}-agent-{agentId}`。
 * 同一用户的不同 Agent 各自一个容器，互不共享生命周期；userId 维度沿用运行身份口径
 * （路由侧 runtimeUserId，见 tool-dispatcher）。
 *
 * 并发模型（N-4a/b/c）：同一容器键的全部生命周期操作（创建、重启、recycle、stop）
 * 经 withUserLock 按容器键串行。容器名固定为 mao-user-{userId}-agent-{agentId}，两个
 * 并发调用各自执行"停-删-建"会互相摧毁对方刚建好的容器，并让在册条目的挂载集合与
 * 真实容器错位（重复重建、条目被删、容器被 rm -f）。
 * recycle 走原地更新条目（对象身份不变、generation +1）：并发调用方持有的句柄
 * 始终是在册条目，startedAtMs/mountedPaths 不会错位；await 之后的副作用点靠
 * generation 识别条目已被重建，避免按容器名误伤新容器。
 */

/** 容器复合键：注册表/锁/连接表的统一键形态。 */
export function containerKey(userId: number, agentId: number): string {
  return `${userId}:${agentId}`;
}

export interface ContainerEntry {
  userId: number;
  agentId: number;
  containerName: string;
  state: 'creating' | 'running' | 'stopped';
  startedAtMs: number;
  lastUsedAtMs: number;
  /** 容器内活跃状态（runtime_status 上报，§5.3.1）：有活跃 shell/任务/终端时 idle 不推进。 */
  inContainer: RuntimeStatus;
  /** 连接断开（容器内 agent 未重连）时置 true，下次 ensureRunning 触发重建。 */
  connectionDead: boolean;
  /**
   * 本次 docker run 固化的挂载源路径集合（N-2）。docker 挂载清单在创建时定型，
   * 运行中/停止后启动都无法新增：会话工作区不在集合内时 ensureRunning 只能重建容器。
   */
  mountedPaths: ReadonlySet<string>;
  /** 本次挂载的通道会话工作区（mountedPaths 中除每用户标准根之外的部分），重建时并入新清单。 */
  sessionWorkspaces: readonly string[];
  /**
   * 条目世代：每次 docker run/start 成功 +1。recycle 原地更新条目（对象身份不变），
   * 世代用于在 await 之后识别"条目已被重建"，防止陈旧副作用点按容器名误伤新容器。
   */
  generation: number;
  /**
   * 本次 docker run 固化的标准挂载计划指纹（planner.standardMountsFingerprint）。
   * 挂载清单在 docker run 时定型：planner 变更（新增 uploads 挂载等）后既有容器
   * 不会自动重建，指纹漂移时 ensureRunning 主动回收重建（一次性代价）。
   * 缺省（升级过渡的旧条目 / 测试手工构造）视为漂移，自然自愈一次。
   */
  mountFingerprint?: string;
  /**
   * 本次 docker run 固化的 /etc/hosts 注入指纹（容器域名解析注入方案）：
   * `docker start` 复用旧容器不会更新 --add-host，宿主机 hosts / 后台规则变化后
   * 指纹漂移时 ensureRunning 主动回收重建（与 mountFingerprint 同机制）。
   * 缺省（升级前旧条目）：仅当当前期望条目非空时按漂移处理，避免无配置机器全量重建。
   */
  hostsFingerprint?: string;
  /**
   * 容器内 agent 最近一次 hello 上报的运行时闭包版本（runtime-build.json 的 buildId）。
   * undefined = unknown（旧 agent 未上报 / 尚未连上）：按漂移处理，one-shot 自愈。
   */
  runtimeBuild?: string;
  /**
   * 已为哪个宿主机 runtime build 尝试过自动重启（防环）：同一（容器 × host build）只动作一次，
   * 避免蓝绿过渡期「旧实例缓存旧 build ↔ 容器已升到新 build」反复重启。
   */
  upgradeTargetBuild?: string;
}

/**
 * 容器运维契约（admin「容器管理」列表 + 重建结果）：类型下沉 @mao/contracts，
 * 后端 re-export 保持既有 import 路径不变。事实源见 shared/contracts/src/container.ts。
 */
export type { ContainerEntrySummary, ContainerRecycleStatus, ContainerRecycleResult } from '@mao/contracts';

/** 管理后台容器运维依赖（窄接口，路由层用，不暴露生命周期内部细节）。 */
export interface ContainerOps {
  /** 列表 = 本进程在册容器 ∪ Docker 中未在册的运行时残留容器（tracked=false）。 */
  listEntries(): Promise<ContainerEntrySummary[]>;
  /**
   * 重建容器：指定 agentId 时回收该 (user, agent) 容器；缺省回收该用户全部容器
   * （在册走停→rm→重建，Docker 残留未在册容器直接 rm，聚合结果，任一失败即 failed）。
   * none=当前无任何容器（下次使用时按新配置创建）。
   */
  recycleUser(userId: number, opts?: { force?: boolean; agentId?: number }): Promise<ContainerRecycleResult>;
}

/** 容器是否处于忙碌状态（有活跃 shell / 在途任务 / 已连接终端 / 脚本探针）。 */
function isBusy(entry: ContainerEntry): boolean {
  return entry.inContainer.shellSessions > 0
    || entry.inContainer.pendingTasks > 0
    || entry.inContainer.attachedTerminals > 0
    || (entry.inContainer.scriptProbes ?? 0) > 0;
}

export interface DockerCli {
  run(args: string[], timeoutMs: number): Promise<string>;
}

export class DockerCliImpl implements DockerCli {
  run(args: string[], timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
      execFileCb('docker', args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`docker ${args.join(' ')} failed: ${(err as Error).message}${stderr ? ' | ' + stderr.trim() : ''}`));
        } else {
          resolve(stdout);
        }
      });
    });
  }
}

export class ContainerStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContainerStartError';
  }
}

export interface ContainerRegistryOptions {
  config: CloudRuntimeConfig;
  workspaceRoot: string;
  userHomeDir: string;
  runtimeDir: string;
  userSkillsDir: string;
  skillsDir: string;
  /** 技能视图根（SKILL_VIEWS_DIR）：容器内按 (user, agent) ro 挂 {skillViewsDir}/{userId}/{agentId}。 */
  skillViewsDir: string;
  /** 图片产物上传根（FILE_UPLOAD_DIR）：按用户挂 {uploadDir}/{userId} 并注入容器 env。 */
  uploadDir: string;
  /** 公共共享目录根（共享目录方案 §4.3；2026-11-07 决策 13 维持整根 rw 挂载）并注入容器 env。 */
  shareDir: string;
  /** 创建前确保宿主机 socket server 已监听（先 listen 再 docker run），返回 socket 路径。 */
  ensureChannelListening(userId: number, agentId: number): Promise<string>;
  /** 创建前确保该容器键的连接 token 已落盘（容器启动时经 -e 注入）。 */
  issueChannelToken(userId: number, agentId: number): string;
  /** 容器启动命令等待 socket 就绪时轮询连接的回调。 */
  waitSocketReady(userId: number, agentId: number, timeoutMs: number): Promise<void>;
  /** 停止前发 shutdown 帧让容器收尾（§5.3.1 对策 3）。返回 false 表示容器无响应。 */
  requestShutdown(userId: number, agentId: number): Promise<boolean>;
  /**
   * 自动升级总开关（system_setting.runtime.container.autoUpgrade）：返回 false 时跳过自动重启，
   * 仅记录日志。未注入按开启处理（测试 / 旧装配零改动）。
   */
  autoUpgradeEnabled?: () => Promise<boolean>;
  /**
   * 本实例是否处于蓝绿排空（draining）：true 时跳过自动重启，交给承接流量的实例执行。
   * 未注入按 false（非蓝绿部署）。
   */
  isDraining?: () => boolean;
  /**
   * 该用户该 Agent 当前会话使用的工作区绝对路径（N-2）。创建/重建容器时把越出每用户根的
   * 通道会话工作区一并挂入；返回空数组或未注入时行为与旧版一致。
   * 实现必须按数据库 (user_id, agent_id) 过滤（归属校验），不得返回其他用户/Agent 的工作区。
   */
  sessionWorkspacesOf?(userId: number, agentId: number): Promise<string[]>;
  /**
   * 当前应注入容器的 /etc/hosts 条目（容器域名解析注入方案）。
   * 创建容器时逐条转 `--add-host host:ip` 并固化指纹；未注入或返回空数组时
   * 行为与旧版一致（不追加任何参数）。解析内部已降级，异常由本层兜底。
   * `degraded=true`（读库/读文件失败）时结果不完整：注入用可用子集，
   * 但漂移判定必须跳过（见 hostsInjectionDrifted），避免瞬时故障误重建存量容器。
   */
  resolveHostsInjection?(): Promise<ContainerHostsResolution>;
}

const IDLE_CHECK_INTERVAL_MS = 60_000;

export class ContainerRegistry {
  /** 在册条目：键为 containerKey(userId, agentId)。 */
  private readonly entries = new Map<string, ContainerEntry>();
  /** 每容器键串行锁：值是该键上一个 Section 的占位 Promise，后到者链接到链尾。 */
  private readonly userLocks = new Map<string, Promise<unknown>>();
  /** 持锁上下文：识别同一异步上下文内的重入（requestShutdown 回调里触发 ensureRunning），避免自死锁。 */
  private readonly lockContext = new AsyncLocalStorage<Set<string>>();
  private readonly planner: ContainerMountPlanner;
  /**
   * 本实例加载的容器运行时闭包版本（dist/harness/container/runtime-build.json 的 buildId）。
   * null = manifest 缺失（LOCAL/dev / 异常部署）：build 漂移检查整体关闭，不误伤。
   */
  private readonly hostRuntimeBuild: string | null;
  /**
   * 每容器键最近一次 agent hello 上报的代码版本。独立于条目保存：新容器创建过程中
   * （条目登记前）到达的首个 hello 也要接住，否则首调会被误判 unknown 漂移多重启一次。
   */
  private readonly lastAgentBuild = new Map<string, string | null>();
  private idleTimer: NodeJS.Timeout | null = null;
  /** 每用户 /tmp 过期清理节流（24h 一次，容器创建 / idle 巡检触发）。 */
  private lastTmpCleanupAtMs = 0;

  constructor(
    private readonly opts: ContainerRegistryOptions,
    private readonly docker: DockerCli = new DockerCliImpl(),
  ) {
    const c = opts.config.container;
    this.planner = new ContainerMountPlanner({
      userHomeDir: opts.userHomeDir,
      runtimeDir: opts.runtimeDir,
      workspaceRoot: opts.workspaceRoot,
      depsDir: c.depsDir,
      userSkillsDir: opts.userSkillsDir,
      channelDir: c.channelDir,
      distDir: c.distDir,
      skillsDir: opts.skillsDir,
      skillViewsDir: opts.skillViewsDir,
      uploadDir: opts.uploadDir,
      tmpDir: c.tmpDir,
      shareDir: opts.shareDir,
    });
    this.hostRuntimeBuild = readRuntimeBuildManifest(path.join(c.distDir, 'harness', 'container'))?.buildId ?? null;
    if (this.hostRuntimeBuild == null) {
      harnessLog('warn', '[container] dist runtime-build.json missing; runtime build drift auto-upgrade disabled');
    }
  }

  static containerName(userId: number, agentId: number): string {
    return `mao-user-${userId}-agent-${agentId}`;
  }

  /** 当前 (user, agent) 的技能视图目录（挂载源，创建前显式就位）。 */
  private skillViewsAgentDir(userId: number, agentId: number): string {
    return path.join(path.resolve(this.opts.skillViewsDir), String(userId), String(agentId));
  }

  get mountsPlanner(): ContainerMountPlanner {
    return this.planner;
  }

  /** docker 模式启动预检：任一不满足直接抛错，不静默降级（§5.2）。 */
  async precheck(): Promise<void> {
    const c = this.opts.config.container;
    await this.docker.run(['version', '--format', '{{.Server.Version}}'], 10_000);
    const images = await this.docker.run(['images', '--format', '{{.Repository}}:{{.Tag}}', c.image], 10_000);
    if (!images.split('\n').some((line) => line.trim() === c.image)) {
      throw new ContainerStartError(
        `容器镜像 ${c.image} 不存在。请先运行 scripts/build-runtime-image.sh 构建运行时镜像`,
      );
    }
    if (!existsSync(c.channelDir) || !isWritable(c.channelDir)) {
      throw new ContainerStartError(`socket 根目录不可写: ${c.channelDir}`);
    }
    // 依赖冒烟（2026-10-30 事故回归）：容器侧 agent 的第三方依赖全部来自镜像的
    // node_modules、代码来自宿主机只读挂载的 dist。backend-ts 新增 npm 依赖（如团队经验库
    // 引入的 yaml）后若镜像未重建，容器内 agent 启动即 ERR_MODULE_NOT_FOUND 退出，表现为
    // 每个用户工具调用等满 startTimeoutMs 后报「容器运行时通道连接超时」。这里用当前 dist
    // 实际加载一次，把「镜像与 dist 依赖不匹配」拦在切模式（后台保存 runtime.mode）之前。
    await this.assertImageLoadsRuntimeAgent();
    harnessLog('info', `[container] precheck OK: image=${c.image}`);
  }

  /**
   * 镜像 + 当前 dist 的加载冒烟（precheck 调用）。
   * - 只加载不运行：node -e 下 process.argv[1] 为空，runtime-agent 的 isMainModule 判定为
   *   false，不会真的启动 agent；
   * - sharp / node-pty 一并加载：两者是镜像里的 native 模块，宿主机 Node 升级后漏重建
   *   镜像会导致容器内读图/pty 静默失败（§4），这里提前显性暴露；
   * - 工作目录取 dist 的父目录：镜像把 backend-ts 的 node_modules 装在该层（见
   *   Dockerfile.runtime），bare import 才能命中。
   */
  private async assertImageLoadsRuntimeAgent(): Promise<void> {
    const c = this.opts.config.container;
    const distDir = path.resolve(c.distDir);
    const agentEntry = `file://${distDir}/harness/container/runtime-agent.js`;
    const code = `Promise.all([import('${agentEntry}'), import('sharp'), import('node-pty')])`
      + `.catch((e) => { console.error('[precheck]', (e && e.message) || e); process.exit(1); });`;
    try {
      await this.docker.run([
        'run', '--rm',
        '-w', path.dirname(distDir),
        '-v', `${distDir}:${distDir}:ro`,
        c.image,
        'node', '-e', code,
      ], 60_000);
    } catch (e) {
      throw new ContainerStartError(
        `运行时镜像 ${c.image} 无法加载当前 dist 的 runtime-agent（容器内依赖与代码不匹配，通常是有新增 npm 依赖或 Node 版本升级后未重建镜像；请执行 scripts/build-runtime-image.sh 后重试）: ${(e as Error).message}`,
      );
    }
  }

  getEntry(userId: number, agentId: number): ContainerEntry | undefined {
    return this.entries.get(containerKey(userId, agentId));
  }

  /**
   * 「容器管理」列表（creating 中间态不列出）：本进程在册容器（tracked=true）∪
   * Docker 中存在但不在册的运行时残留容器（tracked=false，后端重启/崩溃遗留，
   * 只能整删，下次使用时按最新配置惰性重建）。docker 扫描失败时降级为仅在册条目。
   */
  async listEntries(): Promise<ContainerEntrySummary[]> {
    const tracked = [...this.entries.values()]
      .filter((entry) => entry.state === 'running' || entry.state === 'stopped')
      .map((entry) => ({
        userId: entry.userId,
        agentId: entry.agentId,
        containerName: entry.containerName,
        state: entry.state as 'running' | 'stopped',
        tracked: true,
        busy: isBusy(entry),
        startedAtMs: entry.startedAtMs,
        lastUsedAtMs: entry.lastUsedAtMs,
        runtimeBuild: entry.runtimeBuild ?? null,
        hostRuntimeBuild: this.hostRuntimeBuild,
        pendingUpgrade: entry.state === 'running'
          && this.hostRuntimeBuild != null
          && entry.runtimeBuild !== this.hostRuntimeBuild,
        ageText: null,
      }));
    const rows = await this.listDockerRows();
    const untracked = rows
      .filter((row) => !this.entries.has(containerKey(row.userId, row.agentId)))
      .map((row) => ({
        userId: row.userId,
        agentId: row.agentId,
        containerName: row.name,
        state: row.running ? ('running' as const) : ('stopped' as const),
        tracked: false,
        busy: false,
        startedAtMs: 0,
        lastUsedAtMs: 0,
        runtimeBuild: null,
        hostRuntimeBuild: this.hostRuntimeBuild,
        pendingUpgrade: false,
        ageText: row.ageText,
      }));
    return [...tracked, ...untracked].sort((a, b) => a.userId - b.userId || a.agentId - b.agentId);
  }

  /**
   * Docker 中全部运行时容器行（ps -a + label 过滤，解析 mao.user/mao.agent label）。
   * - 旧命名孤儿（mao-user-{纯数字}，升级自复合容器键之前）没有 agent label，直接跳过
   *   ——它们在 Registry 重启后必为孤儿，仍由 container-gc.sh 兜底清理；
   * - docker 异常时返回空数组：列表/聚合回收降级为仅在册条目，不因 ps 失败整体失败。
   */
  private async listDockerRows(): Promise<Array<{ userId: number; agentId: number; name: string; running: boolean; ageText: string | null }>> {
    let out: string;
    try {
      out = await this.docker.run([
        'ps', '-a',
        '--filter', 'label=mao.runtime=user',
        '--format', '{{.Names}}\t{{.Label "mao.user"}}\t{{.Label "mao.agent"}}\t{{.State}}\t{{.RunningFor}}',
      ], 15_000);
    } catch (e) {
      harnessLog('warn', `[container] list docker containers failed (degrade to tracked entries only): ${(e as Error).message}`);
      return [];
    }
    const rows: Array<{ userId: number; agentId: number; name: string; running: boolean; ageText: string | null }> = [];
    for (const line of out.split('\n')) {
      const [name, user, agent, state, age] = line.split('\t');
      if (!name?.trim() || !/^\d+$/.test(user ?? '') || !/^\d+$/.test(agent ?? '')) continue;
      rows.push({
        userId: Number(user),
        agentId: Number(agent),
        name: name.trim(),
        // restarting/paused 视为运行中；created（从未启动）/exited/dead/removing → stopped
        running: state === 'running' || state === 'restarting' || state === 'paused',
        ageText: age?.trim() || null,
      });
    }
    return rows;
  }

  /**
   * 重建容器（管理后台「重建容器」）：
   * - 指定 agentId：只回收该 (user, agent) 容器——无在册条目时尝试删除 Docker 残留
   *   未在册容器（removed；不存在则 none）；忙碌且未强制 → skipped-busy；其余复用
   *   rebuildEntry（停 → rm → docker run），重建后自动带上最新 hosts 注入；
   * - 缺省 agentId：回收该用户全部容器（在册条目 + Docker 未在册残留），聚合结果
   *   （任一 failed 即 failed，其次 skipped-busy，有 rebuilt 即 rebuilt，只有 removed
   *   时为 removed；全部不存在为 none）。
   * - 失败不抛出，返回 failed + 错误摘要（供批量场景逐条汇报）。
   * 与自动重建共用 per-key 串行锁，不会并发互相摧毁。
   */
  async recycleUser(userId: number, opts: { force?: boolean; agentId?: number } = {}): Promise<ContainerRecycleResult> {
    if (opts.agentId != null) {
      const agentId = opts.agentId;
      return this.withUserLock(containerKey(userId, agentId), () => this.recycleOne(userId, agentId, opts.force === true));
    }
    const results: ContainerRecycleResult[] = [];
    for (const entry of [...this.entries.values()].filter((entry) => entry.userId === userId)) {
      results.push(await this.withUserLock(containerKey(userId, entry.agentId), () => this.recycleOne(userId, entry.agentId, opts.force === true)));
    }
    for (const agentId of await this.untrackedAgentIdsOf(userId)) {
      results.push(await this.withUserLock(containerKey(userId, agentId), () => this.removeUntrackedLocked(userId, agentId, opts.force === true)));
    }
    if (results.length === 0) return { userId, agentId: null, status: 'none' as const };
    const failed = results.find((r) => r.status === 'failed');
    if (failed) return { userId, agentId: null, status: 'failed' as const, error: failed.error };
    const skipped = results.find((r) => r.status === 'skipped-busy');
    if (skipped) return { userId, agentId: null, status: 'skipped-busy' as const };
    if (results.some((r) => r.status === 'rebuilt')) return { userId, agentId: null, status: 'rebuilt' as const };
    if (results.some((r) => r.status === 'removed')) return { userId, agentId: null, status: 'removed' as const };
    // 全为 none（残留恰被外部 gc 清掉等）：如实报 none，不虚报已删除
    return { userId, agentId: null, status: 'none' as const };
  }

  /** 回收单个 (user, agent) 容器；调用方必须已持有该键的串行锁。 */
  private async recycleOne(userId: number, agentId: number, force: boolean): Promise<ContainerRecycleResult> {
    const entry = this.entries.get(containerKey(userId, agentId));
    if (entry != null) return this.rebuildTrackedLocked(entry, force);
    return this.removeUntrackedLocked(userId, agentId, force);
  }

  /** 在册容器回收（停 → rm → docker run）；调用方必须已持有该键的串行锁。 */
  private async rebuildTrackedLocked(entry: ContainerEntry, force: boolean): Promise<ContainerRecycleResult> {
    if (!force && isBusy(entry)) return { userId: entry.userId, agentId: entry.agentId, status: 'skipped-busy' as const };
    try {
      await this.rebuildEntry(entry, entry.sessionWorkspaces);
      return { userId: entry.userId, agentId: entry.agentId, status: 'rebuilt' as const };
    } catch (e) {
      return { userId: entry.userId, agentId: entry.agentId, status: 'failed' as const, error: (e as Error).message };
    }
  }

  /**
   * 该用户在 Docker 中存在但不在注册表内的容器 agentId 集合（聚合回收的第二类目标，
   * 后端重启/崩溃遗留）。docker 扫描失败视为无目标（与列表接口同口径降级）。
   */
  private async untrackedAgentIdsOf(userId: number): Promise<number[]> {
    const rows = await this.listDockerRows();
    const agentIds = new Set<number>();
    for (const row of rows) {
      if (row.userId === userId && !this.entries.has(containerKey(row.userId, row.agentId))) {
        agentIds.add(row.agentId);
      }
    }
    return [...agentIds];
  }

  /**
   * 删除不在册的 Docker 残留容器（recycleOne 的无条目分支；调用方已持有该键串行锁）。
   * 残留容器脱离 Registry 管控（条目已随进程消失），无法走停→重建的在册路径，
   * 直接 rm 让容器名腾出：下次 ensureRunning 按当前配置全新创建（与同名冲突自愈路径
   * 一致，挂载数据都在宿主机目录不受影响）。
   * - 锁内复核在册状态：聚合回收逐键取锁，扫描与取锁的间隙里并发 ensureRunning 可能
   *   已建好容器并登记条目——此时必须回到在册重建路径，rm 会摧毁新容器并把条目毒化
   *   成"自称 running、容器已不存在"（F-2 同类缺陷）；
   * - 按容器名精确匹配 + 运行时 label 三重过滤（name/mao.user/mao.agent）：绝不误删
   *   外部同名容器；
   * - 无匹配容器 → none（不是失败：目标本就不存在）；docker 查询 / rm 失败 →
   *   failed + 错误摘要，不抛出（批量场景逐条汇报，列表接口才做静默降级）。
   */
  private async removeUntrackedLocked(userId: number, agentId: number, force: boolean): Promise<ContainerRecycleResult> {
    const entry = this.entries.get(containerKey(userId, agentId));
    if (entry != null) return this.rebuildTrackedLocked(entry, force);
    const name = ContainerRegistry.containerName(userId, agentId);
    try {
      const listed = await this.docker.run([
        'ps', '-a',
        '--filter', `name=^/${name}$`,
        '--filter', 'label=mao.runtime=user',
        '--filter', `label=mao.user=${userId}`,
        '--filter', `label=mao.agent=${agentId}`,
        '--format', '{{.ID}}',
      ], 15_000);
      if (!listed.split('\n').some((line) => line.trim() !== '')) {
        return { userId, agentId, status: 'none' as const };
      }
      await this.docker.run(['rm', '-f', name], 30_000);
      harnessLog('info', `[container] removed untracked container user=${userId} agent=${agentId} (admin recycle)`);
      return { userId, agentId, status: 'removed' as const };
    } catch (e) {
      return { userId, agentId, status: 'failed' as const, error: (e as Error).message };
    }
  }

  /**
   * ensureRunning：不存在则创建并等待就绪；stopped 则 start；running 直接复用。
   * 全程按容器键串行（见类注释），requiredWorkspace 的挂载检查与必要的重建都在锁内
   * 完成，不存在"登记条目后又被并发重建替换"的窗口。
   *
   * requiredWorkspace：本次调用所属会话的工作区（N-2）。docker 挂载清单在 docker run
   * 时定型，运行中容器无法新增挂载：工作区不在已挂载集合内时重建容器（旧容器内既有
   * shell/pty/在途任务随重建丢失，这是把新通道会话工作区纳入容器的必要代价，仅在
   * 用户新建该类会话的首次调用时发生）。web 会话工作区在 {workspaceRoot}/{userId}
   * 之下，命中已挂载集合，不会触发重建。
   */
  async ensureRunning(userId: number, agentId: number, requiredWorkspace?: string | null): Promise<ContainerEntry> {
    return this.withUserLock(containerKey(userId, agentId), () => this.ensureRunningLocked(userId, agentId, requiredWorkspace));
  }

  private async ensureRunningLocked(userId: number, agentId: number, requiredWorkspace?: string | null): Promise<ContainerEntry> {
    const key = containerKey(userId, agentId);
    const entry = this.entries.get(key);
    if (!entry) {
      const created = await this.createAndStart(userId, agentId, requiredWorkspace ? [requiredWorkspace] : []);
      return this.ensureWorkspaceMounted(created, requiredWorkspace);
    }
    if (entry.state === 'running' && !entry.connectionDead) {
      // 挂载计划漂移（planner 变更，如新增 uploads 挂载）：docker start/复用都不会
      // 补上新挂载，只能重建。指纹缺省（旧条目/测试构造）同样按漂移处理，自愈一次
      if (this.mountPlanDrifted(entry) || await this.hostsInjectionDrifted(entry)) {
        harnessLog('warn', `[container] recreating container for user=${userId} agent=${agentId} (mount plan or hosts injection changed)`);
        return this.ensureWorkspaceMounted(
          await this.rebuildEntry(entry, entry.sessionWorkspaces),
          requiredWorkspace,
        );
      }
      // 容器内代码版本漂移（技术方案 §3.4）：代码新鲜度问题，空闲时才重启进程（不重建容器）
      if (this.runtimeBuildDrifted(entry) && await this.applyRuntimeBuildUpgrade(entry)) {
        return this.ensureWorkspaceMounted(entry, requiredWorkspace);
      }
      entry.lastUsedAtMs = Date.now();
      return this.ensureWorkspaceMounted(entry, requiredWorkspace);
    }
    if (entry.state === 'stopped' && !entry.connectionDead) {
      // 停止期间（idle 回收后）新增的通道会话工作区只能随完整重建挂入：docker start
      // 复用创建时的挂载清单，带不上新目录。requiredWorkspace 一并参与判定，避免
      // "先 docker start 再立刻重建"的一次无用启动；挂载计划漂移同理（先判定再 start）
      const desired = [
        ...await this.sessionWorkspaces(userId, agentId),
        ...(requiredWorkspace ? [path.resolve(requiredWorkspace)] : []),
      ].filter((p) => isChannelWorkspace(p, this.opts.workspaceRoot) || isSharedWorkspacePath(p, this.opts.workspaceRoot));
      if (this.hasUnmountedWorkspace(entry, desired) || this.mountPlanDrifted(entry) || await this.hostsInjectionDrifted(entry)) {
        harnessLog('warn', `[container] recreating container for user=${userId} agent=${agentId} (new session workspaces, mount plan or hosts injection changed while stopped)`);
        return this.ensureWorkspaceMounted(
          await this.rebuildEntry(entry, [...entry.sessionWorkspaces, ...desired]),
          requiredWorkspace,
        );
      }
      entry.lastUsedAtMs = Date.now();
      await this.dockerStart(entry);
      return this.ensureWorkspaceMounted(entry, requiredWorkspace);
    }
    // connectionDead（容器内 agent 失联）或状态异常：停止旧容器后重建
    harnessLog('warn', `[container] rebuilding container for user=${userId} agent=${agentId} (state=${entry.state}, dead=${entry.connectionDead})`);
    const extras = [...entry.sessionWorkspaces, ...await this.sessionWorkspaces(userId, agentId)];
    await this.stopContainer(entry, { force: true });
    return this.ensureWorkspaceMounted(await this.rebuildEntry(entry, extras), requiredWorkspace);
  }

  /**
   * 按用户串行化容器生命周期操作（N-4a/b/c）。同一用户同一时刻只有一个 Section 在
   * 执行：创建、重启、recycle、stop 全部在其中完成，从结构上消除"两个并发调用各自
   * 停-删-建、互相摧毁对方刚建好的容器"这类竞态。
   *
   * 重入：同一异步上下文内已持有该用户锁时直接执行（stopContainer 的 requestShutdown
   * 回调里同步触发 ensureWorking 的场景），不识别重入会自死锁。
   */
  private withUserLock<T>(key: string, section: () => Promise<T>): Promise<T> {
    const held = this.lockContext.getStore();
    if (held?.has(key)) return section();
    const chained = this.lockContext.run(
      new Set([...(held ?? []), key]),
      () => (this.userLocks.get(key) ?? Promise.resolve()).then(section, section),
    );
    // 链尾只保留"已 settles"的占位：单个 Section 失败不污染后续排队者
    this.userLocks.set(
      key,
      chained.then(
        () => undefined,
        () => undefined,
      ),
    );
    return chained;
  }

  /** 该用户该 Agent 的会话工作区（供挂载清单附加项）；未注入回调时为空。 */
  private async sessionWorkspaces(userId: number, agentId: number): Promise<string[]> {
    if (!this.opts.sessionWorkspacesOf) return [];
    try {
      const list = await this.opts.sessionWorkspacesOf(userId, agentId);
      if (!Array.isArray(list)) return [];
      // 防御性过滤：只放行通道工作区（结构校验见 ContainerMountPlanner.planSessionWorkspace）。
      // web 会话在每用户根内无需附加；其余异常形态忽略，由 ensureRunning 的明确报错兜底
      return list.filter((p): p is string => typeof p === 'string' && p.length > 0)
        .map((p) => path.resolve(p))
        .filter((p) => isChannelWorkspace(p, this.opts.workspaceRoot) || isSharedWorkspacePath(p, this.opts.workspaceRoot));
    } catch (e) {
      // 查询失败不阻塞容器创建：附加挂载缺失时通道会话按明确报错失败，好过静默错位
      harnessLog('warn', `[container] session workspace lookup failed for user=${userId} agent=${agentId}: ${(e as Error).message}`);
      return [];
    }
  }

  /** 路径是否已被当前挂载清单覆盖（等于某挂载源或位于其下）。 */
  private isMounted(entry: ContainerEntry, workspace: string): boolean {
    const target = path.resolve(workspace);
    for (const mounted of entry.mountedPaths) {
      if (target === mounted || target.startsWith(mounted + path.sep)) return true;
    }
    return false;
  }

  private hasUnmountedWorkspace(entry: ContainerEntry, workspaces: readonly string[]): boolean {
    return workspaces.some((w) => !this.isMounted(entry, w));
  }

  /**
   * 标准挂载计划是否已漂移（条目固化的指纹与当前 planner 产出不一致）。docker 挂载
   * 清单在 docker run 时定型，planner 变更（新增 uploads 挂载、根路径调整）后既有
   * 容器永远补不上新挂载；指纹缺省按漂移处理，让升级过渡的旧条目自愈重建一次。
   */
  private mountPlanDrifted(entry: ContainerEntry): boolean {
    return entry.mountFingerprint !== this.planner.standardMountsFingerprint(entry.userId, entry.agentId);
  }

  /**
   * 容器内代码版本是否漂移：agent 上报的闭包指纹 ≠ 本实例 dist manifest。
   * unknown（旧 agent 未上报）同样视为漂移 → one-shot 自愈一次；manifest 缺失时检查关闭。
   */
  private runtimeBuildDrifted(entry: ContainerEntry): boolean {
    return this.hostRuntimeBuild != null && entry.runtimeBuild !== this.hostRuntimeBuild;
  }

  /**
   * 处理容器内代码漂移（技术方案 §3.4/§3.5）：重启容器进程加载新 dist（不重建，保挂载/env/容器名）。
   * 返回 true 表示已执行重启。守卫顺序：one-shot → 总开关 → 蓝绿 draining → 忙碌延后。
   */
  private async applyRuntimeBuildUpgrade(entry: ContainerEntry): Promise<boolean> {
    const host = this.hostRuntimeBuild;
    if (host == null) return false;
    const agent = entry.runtimeBuild ?? 'unknown';
    if (entry.upgradeTargetBuild === host) {
      // 已为当前 host build 尝试过（蓝绿过渡 / 重启后仍不一致）：不重复重启，防风暴
      harnessLog('info', `[container] runtime build drift: user=${entry.userId} agent=${agent} host=${host} action=skipped-persisted`);
      return false;
    }
    if (this.opts.autoUpgradeEnabled != null && !(await this.opts.autoUpgradeEnabled())) {
      harnessLog('info', `[container] runtime build drift: user=${entry.userId} agent=${agent} host=${host} action=skipped-disabled`);
      return false;
    }
    if (this.opts.isDraining?.() === true) {
      harnessLog('info', `[container] runtime build drift: user=${entry.userId} agent=${agent} host=${host} action=skipped-draining`);
      return false;
    }
    if (isBusy(entry)) {
      harnessLog('info', `[container] runtime build drift: user=${entry.userId} agent=${agent} host=${host} action=deferred-busy`);
      return false;
    }
    entry.upgradeTargetBuild = host;
    harnessLog('info', `[container] runtime build drift: user=${entry.userId} agent=${agent} host=${host} action=restart`);
    // 复用停-起语义（优雅 shutdown 帧 + waitSocketReady + 失败 cleanupFailedStart），不用裸 docker restart
    await this.stopContainer(entry, { force: false });
    await this.dockerStart(entry);
    entry.lastUsedAtMs = Date.now();
    return true;
  }

  /**
   * /etc/hosts 注入是否已漂移（条目固化指纹 ≠ 当前解析结果）。docker run 时注入参数
   * 定型，docker start/复用不会更新 --add-host：宿主机 hosts / 后台规则变化后只能重建。
   * 缺省指纹（升级前旧条目）仅当当前期望条目非空时按漂移处理，避免未启用该功能的
   * 机器把全部存量容器无谓重建一次。
   */
  private async hostsInjectionDrifted(entry: ContainerEntry): Promise<boolean> {
    const expected = await this.currentHostsFingerprint();
    // 解析降级 / 异常（null）：本次不做漂移判定——瞬时读库/读文件失败不得把存量容器误重建
    if (expected == null) return false;
    if (entry.hostsFingerprint === expected) return false;
    if (entry.hostsFingerprint == null && expected === EMPTY_CONTAINER_HOSTS_FINGERPRINT) return false;
    return true;
  }

  /** 当前期望注入指纹；未注入/解析降级/异常返回 null（表示"不可判定"）。 */
  private async currentHostsFingerprint(): Promise<string | null> {
    if (!this.opts.resolveHostsInjection) return EMPTY_CONTAINER_HOSTS_FINGERPRINT;
    try {
      const resolution = await this.opts.resolveHostsInjection();
      if (resolution.degraded) return null;
      return containerHostsFingerprint(resolution.entries);
    } catch {
      return null;
    }
  }

  /** 创建容器前解析应注入条目；未注入返回空、异常按"降级"（注入空、跳漂移判定）。 */
  private async resolveHostsForInjection(): Promise<ContainerHostsResolution> {
    if (!this.opts.resolveHostsInjection) return { entries: [], degraded: false };
    try {
      return await this.opts.resolveHostsInjection();
    } catch (e) {
      harnessLog('warn', `[container] resolve hosts injection failed: ${(e as Error).message}`);
      return { entries: [], degraded: true };
    }
  }

  /**
   * 运行中容器的工作区挂载检查（N-2）：
   * - 已挂载（每用户根之下的 web 会话工作区即此列）→ 直接返回；
   * - 未挂载但是通道会话工作区 → 重建容器把该工作区并入挂载清单；
   * - 未挂载也不是通道工作区 → 容器内永远不可见，明确抛错。绝不让"容器内目录
   *   不存在"退化成的空输出 / 会话秒退这类无法归因的静默失败，也不做无意义的重建。
   */
  private async ensureWorkspaceMounted(entry: ContainerEntry, workspace?: string | null): Promise<ContainerEntry> {
    if (!workspace) return entry;
    const target = path.resolve(workspace);
    if (this.isMounted(entry, target)) return entry;
    if (!isChannelWorkspace(target, this.opts.workspaceRoot) && !isSharedWorkspacePath(target, this.opts.workspaceRoot)) {
      throw new ContainerStartError(
        `会话工作区不在容器可挂载范围内（仅支持每用户工作区、飞书/钉钉通道工作区与共享工作区）: ${target}`,
      );
    }
    harnessLog('warn', `[container] recycling container user=${entry.userId} agent=${entry.agentId} to mount session workspace ${target}`);
    // 保留此前已挂载的会话工作区，只增量并入新工作区（rebuildEntry 原地更新条目）
    await this.rebuildEntry(entry, [...entry.sessionWorkspaces, target]);
    if (!this.isMounted(entry, target)) {
      throw new ContainerStartError(
        `会话工作区不在容器可挂载范围内（仅支持每用户工作区、飞书/钉钉通道工作区与共享工作区）: ${target}`,
      );
    }
    return entry;
  }

  /**
   * 重建容器（recycle）：停旧容器（如仍在运行）→ rm → docker run 新建 → 原地更新条目。
   * 条目对象身份不变，持有旧句柄的并发调用方看到的始终是在册条目（N-4b）。
   * 调用方必须持有该用户的串行锁。
   */
  private async rebuildEntry(entry: ContainerEntry, extraWorkspaces: readonly string[]): Promise<ContainerEntry> {
    if (entry.state !== 'stopped') {
      await this.stopContainer(entry, { force: true });
    }
    // 停止的容器仍占用容器名：不 rm 掉的话 docker run 同名必然冲突
    await this.cleanupHalfCreated(entry.containerName);
    return this.createAndStart(entry.userId, entry.agentId, extraWorkspaces, entry);
  }

  /** 宿主机主动标记连接断开（RuntimeChannelServer onConnectionDead 回调）。 */
  markConnectionDead(userId: number, agentId: number): void {
    const entry = this.entries.get(containerKey(userId, agentId));
    if (entry) entry.connectionDead = true;
  }

  reportRuntimeStatus(userId: number, agentId: number, status: RuntimeStatus): void {
    const entry = this.entries.get(containerKey(userId, agentId));
    if (entry) entry.inContainer = status;
  }

  /** 容器 agent hello 上报的运行时闭包版本（旧 agent 传 null → 记为 unknown，按漂移处理）。 */
  reportAgentHello(userId: number, agentId: number, build: string | null): void {
    this.lastAgentBuild.set(containerKey(userId, agentId), build);
    const entry = this.entries.get(containerKey(userId, agentId));
    if (entry) {
      entry.runtimeBuild = build ?? undefined;
      // hello 通过 token 校验说明容器 agent 已重新在线（容器重建/进程重启后重连）：
      // 清除失联标记，避免 ensureRunning 把刚恢复的容器再推去「停旧重建」
      entry.connectionDead = false;
    }
  }

  startIdleLoop(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      void this.reapExpired().catch((e) => harnessLog('warn', `[container] idle reap failed: ${(e as Error).message}`));
      this.cleanupExpiredTmp();
    }, IDLE_CHECK_INTERVAL_MS);
    this.idleTimer.unref?.();
  }

  stopIdleLoop(): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
  }

  /**
   * 每用户 /tmp 过期条目清理：24h 最多一次（容器创建与 idle 巡检触发）。
   * 只清 {tmpDir}/{数字 userId} 目录内 mtime 超过阈值的顶层条目，目录本身保留；
   * 单项失败不影响其余条目。
   */
  private cleanupExpiredTmp(): void {
    if (Date.now() - this.lastTmpCleanupAtMs < 24 * 3600_000) return;
    this.lastTmpCleanupAtMs = Date.now();
    const c = this.opts.config.container;
    const days = c.tmpRetentionDays > 0 ? c.tmpRetentionDays : 7;
    const retentionMs = days * 86400_000;
    let users: string[];
    try { users = readdirSync(c.tmpDir); } catch { return; }
    for (const name of users) {
      if (!/^\d+$/.test(name)) continue;
      const dir = path.join(c.tmpDir, name);
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory() || st.isSymbolicLink()) continue;
      } catch { continue; }
      let entries: string[];
      try { entries = readdirSync(dir); } catch { continue; }
      for (const entry of entries) {
        const target = path.join(dir, entry);
        try {
          if (Date.now() - lstatSync(target).mtimeMs > retentionMs) {
            rmSync(target, { recursive: true, force: true });
          }
        } catch { /* 单项失败不阻塞其它条目 */ }
      }
    }
  }

  /** 应用关闭时停掉本实例管理的容器（数据在挂载卷，下次 start 秒级恢复）。 */
  async stopAllForShutdown(): Promise<void> {
    for (const entry of [...this.entries.values()]) {
      await this.withUserLock(containerKey(entry.userId, entry.agentId), () => this.stopContainer(entry, { force: false })).catch(() => undefined);
    }
  }

  /** idle/lifetime 回收巡检（供 idle loop 与测试直接调用）。 */
  async reapExpired(): Promise<void> {
    const c = this.opts.config.container;
    const idleMs = c.idleMinutes * 60_000;
    const lifetimeMs = c.maxLifetimeHours * 3600_000;
    for (const entry of [...this.entries.values()]) {
      if (entry.state !== 'running') continue;
      // §5.3.1：容器内有活跃 shell 会话/未消费任务/attach 终端时 idle 与 lifetime 都不推进
      const busy = this.isBusy(entry);
      if (busy) continue;
      const idle = Date.now() - entry.lastUsedAtMs > idleMs;
      const expired = Date.now() - entry.startedAtMs > lifetimeMs;
      if (!idle && !expired) continue;
      harnessLog('info', `[container] stopping container user=${entry.userId} agent=${entry.agentId} (idle=${idle}, lifetimeExpired=${expired})`);
      // 按容器键串行：等锁期间条目可能已被 recycle 原地重建，锁内复核后再停
      await this.withUserLock(containerKey(entry.userId, entry.agentId), async () => {
        if (this.entries.get(containerKey(entry.userId, entry.agentId)) !== entry) return;
        if (entry.state !== 'running') return;
        if (this.isBusy(entry)) return;
        const idleNow = Date.now() - entry.lastUsedAtMs > idleMs;
        const expiredNow = Date.now() - entry.startedAtMs > lifetimeMs;
        if (!idleNow && !expiredNow) return;
        await this.stopContainer(entry, { force: false });
      });
    }
  }

  private isBusy(entry: ContainerEntry): boolean {
    return entry.inContainer.shellSessions > 0
      || entry.inContainer.pendingTasks > 0
      || entry.inContainer.attachedTerminals > 0
      || (entry.inContainer.scriptProbes ?? 0) > 0;
  }

  /**
   * 脚本探针能否向这只容器发帧：两边闭包版本都非空且一致。
   * 旧 agent 不认识 script_probe，发了只会干等满超时；不一致时调用方记基础设施失败，不回退宿主。
   */
  scriptProbeRuntimeReady(entry: ContainerEntry): boolean {
    return this.hostRuntimeBuild != null
      && entry.runtimeBuild != null
      && entry.runtimeBuild !== ''
      && entry.runtimeBuild === this.hostRuntimeBuild;
  }

  /**
   * 创建并启动容器。existing 非空表示 recycle 的原地重建：条目对象身份不变，
   * 只更新容器相关状态（N-4b）。
   */
  private async createAndStart(
    userId: number,
    agentId: number,
    extraWorkspaces: readonly string[] = [],
    existing?: ContainerEntry,
  ): Promise<ContainerEntry> {
    this.cleanupExpiredTmp();
    const name = ContainerRegistry.containerName(userId, agentId);
    const c = this.opts.config.container;
    // agent 维度挂载源显式就位（容器内 ro 挂载的根）：预热窗口可能早于首轮技能同步
    // （ensureView 物化视图），不预创建会让 docker 以隐式行为自动建宿主目录
    // （2026-11-07 方案 §5.1）。share 根由 create-app 启动时 mkdirSync，无需在此创建
    mkdirSync(this.skillViewsAgentDir(userId, agentId), { recursive: true });
    // 会话工作区（通道会话）并入挂载清单。统一按通道根过滤：web 会话工作区在
    // {workspaceRoot}/{userId} 之内、由标准清单覆盖，显式传入也不需要附加挂载
    const sessionWorkspaces = [...new Set([
      ...await this.sessionWorkspaces(userId, agentId),
      ...extraWorkspaces.map((p) => path.resolve(p)),
    ])].filter((p) => isChannelWorkspace(p, this.opts.workspaceRoot) || isSharedWorkspacePath(p, this.opts.workspaceRoot));
    const mounts = this.planner.plan(userId, agentId, sessionWorkspaces);
    // 指纹与 standardMountsFingerprint 同源（共享序列化口径）：只含标准挂载，
    // 动态会话工作区不进指纹，否则每次新通道会话都会误判漂移触发重建
    const mountFingerprint = this.planner.fingerprintOf(mounts.filter((m) => !m.sessionWorkspace));
    this.planner.auditLog(userId, agentId, mounts);
    // 先 listen 再 run：容器 agent 启动即连 socket，宿主机没监听时只会无限重连
    const socketPath = await this.opts.ensureChannelListening(userId, agentId);
    const channelToken = this.opts.issueChannelToken(userId, agentId);
    // 容器域名解析注入（技术方案 §4.5）：本次 docker run 固化的条目集合，
    // 同时用于 args 与 entry.hostsFingerprint（保证"注入值"与"指纹"同源）。
    const hostsInjection = await this.resolveHostsForInjection();
    // HOME 取 userHome 挂载的容器路径（与挂载清单同一事实源：配置含相对路径/.. 时也不会
    // 与真实挂载点漂移）；该挂载由 planner 的标准挂载清单保证存在
    const userHomeMount = mounts.find((m) => m.purpose === 'userHome');
    const args = [
      'run', '-d',
      // PID 1 用 docker-init（tini）回收孤儿进程：Node 作为 PID 1 只回收自己 spawn 的子进程，
      // Chrome/playwright 等孙进程被 reparent 到 PID 1 后永久变僵尸，把 --pids-limit 配额
      // 逐步耗尽（2026-11-13 事故：396 僵尸占满 512 配额，spawn 全部 EAGAIN）；tini 统一
      // wait 孤儿，同时把 SIGTERM 转发给 node，docker stop 不再依赖超时后 SIGKILL。
      '--init',
      '--name', name,
      '--label', 'mao.runtime=user',
      '--label', `mao.user=${userId}`,
      '--label', `mao.agent=${agentId}`,
      '--memory', `${c.memoryMb}m`,
      // V8 默认堆上限约为容器内存的一半（4096m → 2096MB），vtn-int-h5 这类 MPA 构建会
      // 「JavaScript heap out of memory」V8 abort（SIGABRT）；显式放到内存上限的 3/4
      // （8192m → 6144MB），剩下 1/4 留给 native/系统，避免反过来被内核 cgroup OOM kill
      '-e', `NODE_OPTIONS=--max-old-space-size=${Math.floor(c.memoryMb * 0.75)}`,
      // 禁止写 core dump：V8 abort 时宿主 apport 会把 2~3.5GB core 写到系统盘
      // /var/lib/apport/coredump（apport 收到 core limit=0 即不落盘），避免打满根分区
      '--ulimit', 'core=0',
      '--cpus', String(c.cpus),
      '--pids-limit', String(c.pidsLimit),
      '--network', c.network,
      // 容器域名解析注入：宿主机 hosts 继承 + 后台自定义规则，逐条 --add-host host:ip
      ...hostsInjection.entries.flatMap((entry) => ['--add-host', `${entry.host}:${entry.ip}`]),
      // locale 统一 C.UTF-8（Bookworm 镜像自带 C.utf8，无需装 locales 包）：未设置时 libc
      // 回落 POSIX/C 语义，wc -m / grep -i 等对多字节字符按字节处理，与宿主机模式行为漂移
      '-e', 'LANG=C.UTF-8',
      // /tmp 由 planner 按 {tmpDir}/{userId} 挂载（持久化，跨重建保留），不再使用 --tmpfs。
      // 容器 agent 硬依赖：userId/agentId 缺失即 exit(1)；roots 显式注入避免容器内出现第二套路径真相
      '-e', `MAO_CONTAINER_USER_ID=${userId}`,
      '-e', `MAO_CONTAINER_AGENT_ID=${agentId}`,
      '-e', `MAO_CHANNEL_TOKEN=${channelToken}`,
      '-e', `MAO_WORKSPACE_ROOT=${this.opts.workspaceRoot}`,
      '-e', `MAO_RUNTIME_DIR=${this.opts.runtimeDir}`,
      '-e', `MAO_USER_HOME_DIR=${this.opts.userHomeDir}`,
      // 脚本探针在容器内复核 deps 前缀时用；与挂载清单同一路径（hostPath = containerPath）
      '-e', `MAO_DEPS_DIR=${c.depsDir}`,
      // HOME 对齐用户数据目录（与宿主机模式一致）：npm/.npmrc、pip 缓存、git/.m2 等用户级
      // 配置直接读持久挂载；Java 的 user.home 由 runtime-agent 启动时同步 /etc/passwd 兜住
      '-e', `HOME=${userHomeMount?.containerPath ?? path.posix.join(this.opts.userHomeDir, String(userId))}`,
      '-e', `MAO_USER_SKILLS_DIR=${this.opts.userSkillsDir}`,
      // 技能视图目录：会话技能符号链接的目标（SkillSyncService 指向 {skillViewsDir}/{u}/{a}/{name}），
      // 容器内文件工具据此登记沙箱允许根（技术方案 2026-11-03 §4.5；2026-11-07 按 agent 收窄）。
      // 注入前 path.resolve：与 planner 挂载路径（path.resolve 后的宿主路径）同一解析基准，
      // 配置为相对值时容器内（cwd=/）也能命中真实挂载点（round-1 review I-1）
      '-e', `MAO_SKILL_VIEWS_DIR=${this.skillViewsAgentDir(userId, agentId)}`,
      '-e', `MAO_UPLOAD_DIR=${this.opts.uploadDir}`,
      // 共享目录根（共享目录方案 2026-10-21；2026-11-07 决策 13 维持整根 rw 挂载）：
      // 容器内沙箱允许根同为 share 根，ExperienceIndexService 的 root 构造依赖
      '-e', `MAO_SHARE_DIR=${this.opts.shareDir}`,
      ...this.planner.toDockerArgs(mounts),
      // 容器不暴露任何端口：进出只走 Unix socket（§5.2）
      '--restart', 'no',
      c.image,
      'node', path.posix.join(c.distDir, 'harness/container/runtime-agent.js'),
      '--socket', socketPath,
    ];
    const entry: ContainerEntry = existing ?? {
      userId,
      agentId,
      containerName: name,
      state: 'creating',
      startedAtMs: 0,
      lastUsedAtMs: 0,
      inContainer: { shellSessions: 0, pendingTasks: 0, attachedTerminals: 0, scriptProbes: 0 },
      connectionDead: false,
      mountedPaths: new Set<string>(),
      sessionWorkspaces: [],
      generation: 0,
    };
    entry.state = 'creating';
    // 进入失败路径时的世代：recycle 原地更新条目后对象身份恒等，识别"失败等待期间
    // 条目已被重入 recycle 重建"只能靠世代（见 cleanupFailedStart）
    const generation = entry.generation;
    try {
      await this.docker.run(args, c.startTimeoutMs + 30_000);
    } catch (e) {
      const message = (e as Error).message;
      if (message.includes('already in use')) {
        // 同名容器残留（上次进程退出未清理、或外部创建）：其 agent 连的是已不在的
        // socket server，永远就绪不了。清掉后重试一次。绝不能把冲突吞掉、按本次
        // 挂载清单登记一个与真实容器不符的条目（N-4a 同类缺陷）
        harnessLog('warn', `[container] container name ${name} already in use, removing stale container and retrying`);
        await this.cleanupHalfCreated(name);
        try {
          await this.docker.run(args, c.startTimeoutMs + 30_000);
        } catch (retryError) {
          await this.cleanupFailedStart(userId, agentId, entry, generation, name);
          throw new ContainerStartError(`容器创建失败（清理同名容器后重试仍失败）: ${(retryError as Error).message}`);
        }
      } else {
        await this.cleanupFailedStart(userId, agentId, entry, generation, name);
        throw new ContainerStartError(`容器创建失败: ${message}`);
      }
    }
    try {
      await this.opts.waitSocketReady(userId, agentId, c.startTimeoutMs);
    } catch (e) {
      // 条目必须等 socket 就绪后才登记/固化为 running：先登记会把超时失败固化成
      // "容器就绪"的毒化状态，后续 ensureRunning 直接复用、永不重试（N-3）
      await this.cleanupFailedStart(userId, agentId, entry, generation, name);
      throw e;
    }
    entry.state = 'running';
    entry.connectionDead = false;
    entry.startedAtMs = Date.now();
    entry.lastUsedAtMs = Date.now();
    entry.mountedPaths = new Set(mounts.map((m) => m.hostPath));
    entry.sessionWorkspaces = sessionWorkspaces;
    entry.mountFingerprint = mountFingerprint;
    entry.hostsFingerprint = containerHostsFingerprint(hostsInjection.entries);
    // 新容器（含原地重建）内没有任何 shell/pty/在途任务：忙计数清零，避免旧容器的
    // 陈旧 runtime_status 把 idle 回收挡在门外（新 agent 握手后会补报真实状态）
    entry.inContainer = { shellSessions: 0, pendingTasks: 0, attachedTerminals: 0, scriptProbes: 0 };
    entry.generation += 1;
    // 接住创建过程中（条目登记前）到达的首个 hello：否则新容器首调会被误判 unknown 漂移多重启一次
    entry.runtimeBuild = this.lastAgentBuild.get(containerKey(userId, agentId)) ?? undefined;
    // 新容器 = 新的一次收敛机会（防环标记只在同一容器 × 同一 host build 内有效）
    entry.upgradeTargetBuild = undefined;
    this.entries.set(containerKey(userId, agentId), entry);
    harnessLog('info', `[container] container ready: user=${userId}, agent=${agentId}, name=${name}`);
    return entry;
  }

  /**
   * 启动失败收尾（N-3 / F-1 / F-2 / G-1）：摘除条目 + rm 半成品容器，让下次 ensureRunning
   * 走完整重建，不把失败固化成"自称就绪"或"卡死 stopped"的条目。
   *
   * 两道校验都是承重的：
   * - 世代校验识别"同一条目对象被原地重建"（recycle 交错，F-1）：世代变了说明在册的
   *   已是新容器，整个清理都必须跳过；
   * - 摘条目后再按"在册条目是本人或无人"决定是否 rm（首建交错，G-1）：容器名按用户
   *   固定，失败等待期间重入方可能另建并登记了新条目（外层条目尚未登记，世代没变），
   *   此时在册容器是它的——rm -f 会摧毁健康容器、把在册条目毒化成"自称 running、
   *   容器已不存在"。新条目首次创建的正常失败（无重入）在册无人，照常清理半成品。
   */
  private async cleanupFailedStart(
    userId: number,
    agentId: number,
    entry: ContainerEntry,
    generation: number,
    name: string,
  ): Promise<void> {
    if (entry.generation !== generation) {
      harnessLog('warn', `[container] skip cleanup of failed start for user=${userId} agent=${agentId} (entry rebuilt concurrently)`);
      return;
    }
    this.dropFailedEntry(userId, agentId, entry);
    const current = this.entries.get(containerKey(userId, agentId));
    if (current !== undefined && current !== entry) {
      harnessLog('warn', `[container] skip rm of container ${name} for user=${userId} agent=${agentId} (a newer entry owns it now)`);
      return;
    }
    await this.cleanupHalfCreated(name);
  }

  /**
   * 启动失败后摘除条目（N-3）：只摘自己那一条。身份校验是纵深防御——串行锁 + 世代校验
   * （cleanupFailedStart）已保证不会误删在册新条目，这里再兜一层。
   */
  private dropFailedEntry(userId: number, agentId: number, entry: ContainerEntry): void {
    const current = this.entries.get(containerKey(userId, agentId));
    if (current !== undefined && current !== entry) return;
    this.entries.delete(containerKey(userId, agentId));
  }

  private async dockerStart(entry: ContainerEntry): Promise<void> {
    const c = this.opts.config.container;
    const generation = entry.generation;
    try {
      await this.docker.run(['start', entry.containerName], 30_000);
    } catch (e) {
      // docker start 失败（典型：idle 回收产生的 exited 容器已被 scripts/container-gc.sh
      // 或 docker container prune 清掉，报 No such container）：条目必须摘除，否则卡在
      // stopped——该用户此后每次工具调用都同样失败、永不重建，只有重启后端才恢复（F-2）。
      // 与 createAndStart 失败路径同口径：下次 ensureRunning 走完整 docker run 重建
      await this.cleanupFailedStart(entry.userId, entry.agentId, entry, generation, entry.containerName);
      throw new ContainerStartError(`容器启动失败: ${(e as Error).message}`);
    }
    entry.state = 'running';
    entry.connectionDead = false;
    entry.startedAtMs = Date.now();
    entry.lastUsedAtMs = Date.now();
    // 停止期间容器内的 shell/pty/任务已全部消亡：忙计数清零，避免陈旧 runtime_status
    // 把 idle 回收永久挡在门外（新 agent 握手后会补报真实状态）
    entry.inContainer = { shellSessions: 0, pendingTasks: 0, attachedTerminals: 0, scriptProbes: 0 };
    try {
      await this.opts.waitSocketReady(entry.userId, entry.agentId, c.startTimeoutMs);
    } catch (e) {
      // 与 createAndStart 同口径收尾：重启路径等待超时同样不能留下"自称 running"的
      // 毒化条目（后续 ensureRunning 直接复用、工具调用固定报"未就绪"且要等 idle
      // 回收才可能恢复）。删条目 + rm 容器，下次 ensureRunning 走完整 docker run
      // 重建（新容器带新 agent），根因未除时也每次都有一次自愈机会。
      // 身份/世代校验：条目在失败等待期间已被重建/摘除时，不得删在册新条目、rm 新容器
      await this.cleanupFailedStart(entry.userId, entry.agentId, entry, generation, entry.containerName);
      throw e;
    }
    entry.generation += 1;
    harnessLog('info', `[container] container restarted: user=${entry.userId} agent=${entry.agentId}`);
  }

  /** idle 回收只 stop 不 rm：挂载数据保留（§5.2）。 */
  private async stopContainer(entry: ContainerEntry, opts: { force: boolean }): Promise<void> {
    // 陈旧条目防护：await 期间条目已被重建（recycle 原地更新、generation +1）或已从
    // 注册表摘除时，旧操作的 docker stop 会按容器名误伤新容器，必须直接跳过。
    // requestShutdown 是异步通知，其回调里可能同步触发 recycle（重入），因此通知
    // 前后各校验一次
    const generation = entry.generation;
    if (!this.isLive(entry, generation)) return;
    entry.state = 'stopped';
    if (!opts.force) {
      // 回收前通知：容器内有机会拒绝/收尾（§5.3.1 对策 3）。无响应时按 idle 判定结果照常停。
      await this.opts.requestShutdown(entry.userId, entry.agentId);
      if (!this.isLive(entry, generation)) return;
    }
    await this.docker.run(['stop', '-t', '10', entry.containerName], 30_000).catch((e) => {
      harnessLog('warn', `[container] docker stop failed for user=${entry.userId} agent=${entry.agentId}: ${(e as Error).message}`);
    });
    harnessLog('info', `[container] container stopped: user=${entry.userId} agent=${entry.agentId}`);
  }

  /** 条目是否仍是"本次操作面对的那个"：在册且世代未变（await 之后调用）。 */
  private isLive(entry: ContainerEntry, generation: number): boolean {
    if (this.entries.get(containerKey(entry.userId, entry.agentId)) === entry && entry.generation === generation) return true;
    harnessLog('warn', `[container] skipping stale container op for user=${entry.userId} agent=${entry.agentId} (entry replaced or reaped)`);
    return false;
  }

  private async cleanupHalfCreated(name: string): Promise<void> {
    await this.docker.run(['rm', '-f', name], 15_000).catch(() => undefined);
  }
}

function isWritable(dir: string): boolean {
  try {
    const probe = path.join(dir, `.mao-write-probe-${process.pid}`);
    writeFileSync(probe, '');
    rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}
