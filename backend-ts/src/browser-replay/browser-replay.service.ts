import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ReplayFrameMeta, ReplayManifest, ReplaySummary, ReplayTimeline } from '@mao/contracts';
import { BrowserReplayArchiveUnavailableError } from '../common/error-code.js';
import { harnessLog } from '../harness/log.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import {
  isObjectNotFound,
  joinObjectKey,
  type ObjectStorageClient,
  type ObjectStorageConfig,
  type ObjectStorageProvider,
} from '../upload/object-storage.client.js';
import type {
  BrowserReplayArchiveListRow,
  BrowserReplayArchiveRecord,
  BrowserReplayArchiveRepository,
  ReplayArchiveListFilters,
} from './browser-replay-archive.repository.js';

/** liveId 形态白名单：sidecar 录制器分配的 `L<毫秒时间戳>`（技术方案 2026-11-22 §4.1）。 */
export const LIVE_ID_PATTERN = /^L\d+$/;

/** 归档元数据对象读取上限：坏对象不能把后端内存打爆。 */
export const ARCHIVE_MANIFEST_MAX_BYTES = 8 * 1024 * 1024;
export const ARCHIVE_TIMELINE_MAX_BYTES = 8 * 1024 * 1024;
export const ARCHIVE_FRAME_MAX_BYTES = 5 * 1024 * 1024;
/** 单会话本地 runtime 身份枚举上限，群聊场景也不能无界扫盘。 */
export const MAX_RUNTIME_USER_DIR_SCAN = 2000;
const LOCAL_SCAN_CONCURRENCY = 16;
const ARCHIVE_TIMELINE_CACHE_TTL_MS = 60_000;
const ARCHIVE_TIMELINE_CACHE_MAX_ENTRIES = 100;
const SINGLE_SESSION_ARCHIVE_CAP = 2000;
/** 同一场归档对象 404 的告警节流，避免逐帧播放把日志打爆。 */
const ARCHIVE_NOT_FOUND_WARN_INTERVAL_MS = 60_000;
const ARCHIVE_NOT_FOUND_WARN_MAX_ENTRIES = 1000;

export type BrowserReplayArchiveReader = Pick<
  BrowserReplayArchiveRepository,
  | 'findBySessionLive'
  | 'getReadableBySessionLive'
  | 'listActiveRuntimeUsersBySession'
  | 'listForUserPage'
>;

export type BrowserReplayArchiveConfigResolver = (
  storage: ObjectStorageProvider,
  bucket: string,
) => Promise<ObjectStorageConfig | null>;

/** recorder 的 manifest.sessionId 实际可能写字符串；只接受与数字会话安全等价的十进制值。 */
export function replayManifestSessionId(value: unknown): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * manifest.json 解析容错（纯函数，service 与跨会话 catalog 共用，避免两套解析口径）：
 * 坏 JSON / liveId 不符 / startedAt 非数字 / sessionId 不安全时按“本场不存在”处理。
 */
export function parseReplayManifest(raw: string, liveId: string, sessionId?: number): ReplayManifest | null {
  try {
    const parsed = JSON.parse(raw) as ReplayManifest;
    const manifestSessionId = replayManifestSessionId(parsed?.sessionId);
    if (
      parsed?.liveId !== liveId
      || typeof parsed?.startedAt !== 'number'
      || !Number.isFinite(parsed.startedAt)
      || manifestSessionId == null
      || (sessionId != null && manifestSessionId !== sessionId)
    ) return null;
    return { ...parsed, sessionId: manifestSessionId };
  } catch {
    return null;
  }
}

function isReadableArchiveRow(row: BrowserReplayArchiveRecord | null | undefined): row is BrowserReplayArchiveRecord {
  if (row == null || row.status !== 'archived' || row.archiveExpiresAt == null) return false;
  const expiresAt = row.archiveExpiresAt instanceof Date
    ? row.archiveExpiresAt.getTime()
    : new Date(row.archiveExpiresAt).getTime();
  return Number.isFinite(expiresAt) && expiresAt > Date.now();
}

function archiveSummary(row: BrowserReplayArchiveListRow): ReplaySummary {
  return {
    liveId: row.liveId,
    startedAt: row.startedAt,
    endedAt: row.endedAt ?? null,
    frameCount: row.frameCount ?? 0,
    durationMs: row.durationMs ?? null,
    approxBytes: row.approxBytes ?? 0,
    truncated: row.truncated === true,
    storage: 'archive',
    archived: true,
  };
}

/**
 * 浏览器直播回放读取服务：本地热数据优先，本地缺失时仅允许已 archived 且未过期的索引回源对象存储。
 * 路由层负责会话归属 / 管理权限；群聊本地目录按 session 枚举 runtime 写入身份，避免归档前后可见性变化。
 */
export class BrowserReplayService {
  private readonly timelineCache = new Map<string, { timeline: ReplayTimeline; expiresAt: number }>();
  private readonly archiveNotFoundWarnedAt = new Map<string, number>();

  constructor(
    private readonly runtimeResolver: RuntimeDataResolver,
    private readonly archiveRepository?: BrowserReplayArchiveReader,
    private readonly objectStorageClient?: ObjectStorageClient,
    private readonly archiveConfigResolver?: BrowserReplayArchiveConfigResolver,
  ) {}

  /** 回放根目录：<runtimeRoot>/<uid>/<sid>/.mao-browser/replay。 */
  replayRootFor(userId: number, sessionId: number): string {
    return path.join(this.runtimeResolver.resolveSessionRuntimeDir(userId, sessionId), '.mao-browser', 'replay');
  }

  /**
   * liveId 白名单 + containment 断言：resolve 后必须仍在回放根内，防目录穿越。
   * root 由 resolver 按 (userId, sessionId) 数字拼出，本身可信；这里防的是 URL 里的 liveId。
   */
  resolveLiveDir(root: string, liveId: string): string | null {
    if (!LIVE_ID_PATTERN.test(liveId)) return null;
    const resolved = path.resolve(root, liveId);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
    return resolved;
  }

  /** 场次列表：本地与归档按 (sessionId, liveId) 合并去重，本地元数据优先。 */
  async listReplays(userId: number, sessionId: number): Promise<ReplaySummary[]> {
    const archivePage = await this.listReadableArchives(userId, sessionId);
    const archiveByLive = new Map(archivePage.rows.map((row) => [row.liveId, row]));
    const runtimeUsers = await this.runtimeUsersForSession(userId, sessionId);
    const local = await this.scanLocalSummaries(runtimeUsers, sessionId);
    const localByLive = new Map<string, ReplaySummary>();
    for (const item of local) {
      if (!localByLive.has(item.liveId)) localByLive.set(item.liveId, item);
    }
    const merged = new Map<string, ReplaySummary>();

    for (const [liveId, item] of localByLive) {
      merged.set(liveId, {
        ...item,
        storage: 'local',
        archived: archiveByLive.has(liveId),
      });
    }
    for (const [liveId, row] of archiveByLive) {
      if (!merged.has(liveId)) merged.set(liveId, archiveSummary(row));
    }
    return [...merged.values()].sort((a, b) => {
      const diff = b.startedAt - a.startedAt;
      return diff !== 0 ? diff : b.liveId.localeCompare(a.liveId, undefined, { numeric: true });
    });
  }

  /** manifest + timeline 全量帧索引；本地缺失时回源归档，均不存在返回 null（404）。 */
  async timeline(userId: number, sessionId: number, liveId: string): Promise<ReplayTimeline | null> {
    if (!LIVE_ID_PATTERN.test(liveId)) return null;
    const local = await this.readLocalTimeline(userId, sessionId, liveId);
    if (local != null) return local;

    const row = await this.readableArchive(sessionId, liveId);
    const runtimeUsers = await this.runtimeUsersForSession(userId, sessionId, row);
    for (const runtimeUserId of runtimeUsers) {
      if (runtimeUserId === userId) continue;
      const grouped = await this.readLocalTimeline(runtimeUserId, sessionId, liveId);
      if (grouped != null) return grouped;
    }
    if (row == null) return null;
    return this.readArchiveTimeline(row, sessionId, liveId);
  }

  /** 读取单帧 JPEG 字节；本地缺失时校验归档 timeline 的 seq 后再回源。 */
  async frameBuffer(userId: number, sessionId: number, liveId: string, seq: number): Promise<Buffer | null> {
    if (!LIVE_ID_PATTERN.test(liveId) || !Number.isSafeInteger(seq) || seq < 0) return null;
    const local = await this.readLocalFrame(userId, sessionId, liveId, seq);
    if (local != null) return local;

    const row = await this.readableArchive(sessionId, liveId);
    const runtimeUsers = await this.runtimeUsersForSession(userId, sessionId, row);
    for (const runtimeUserId of runtimeUsers) {
      if (runtimeUserId === userId) continue;
      const grouped = await this.readLocalFrame(runtimeUserId, sessionId, liveId, seq);
      if (grouped != null) return grouped;
    }
    if (row == null) return null;

    const timeline = await this.readArchiveTimeline(row, sessionId, liveId);
    if (timeline == null || !timeline.frames.some((frame) => frame.seq === seq)) return null;
    return this.readArchiveFrame(row, seq);
  }

  /** 删除 / 取消 / 到期时精准失效本会话的归档 timeline 缓存。 */
  invalidateSessionTimelines(sessionId: number): void {
    const prefix = `${sessionId}:`;
    for (const key of this.timelineCache.keys()) {
      if (key.startsWith(prefix)) this.timelineCache.delete(key);
    }
  }

  private async listReadableArchives(
    userId: number,
    sessionId: number,
  ): Promise<{ rows: BrowserReplayArchiveListRow[]; truncated: boolean }> {
    if (this.archiveRepository == null) return { rows: [], truncated: false };
    const page = await this.archiveRepository.listForUserPage(
      userId,
      { sessionId, agentId: null, keyword: null } satisfies ReplayArchiveListFilters,
      null,
      null,
      SINGLE_SESSION_ARCHIVE_CAP + 1,
    );
    return {
      rows: page.rows.filter((row) => row.sessionId === sessionId && isReadableArchiveRow(row)),
      truncated: page.truncated,
    };
  }

  private async readableArchive(sessionId: number, liveId: string): Promise<BrowserReplayArchiveRecord | null> {
    if (this.archiveRepository == null) return null;
    const row = await this.archiveRepository.getReadableBySessionLive(sessionId, liveId);
    return isReadableArchiveRow(row) ? row : null;
  }

  /**
   * owner、归档 runtime 写入身份与数字 uid 目录枚举始终取并集。
   * 即使已有归档 uid，也不能提前返回：同会话其它群聊发言身份可能仍有本地场次。
   */
  private async runtimeUsersForSession(
    userId: number,
    sessionId: number,
    archiveRow?: BrowserReplayArchiveRecord | null,
  ): Promise<number[]> {
    const users = new Set<number>([userId]);
    if (archiveRow != null) users.add(archiveRow.userId);
    if (this.archiveRepository == null) return [...users];
    const active = await this.archiveRepository.listActiveRuntimeUsersBySession(sessionId);
    for (const id of active) {
      if (Number.isSafeInteger(id) && id >= 0) users.add(id);
    }
    for (const id of await this.enumerateRuntimeUserIds()) users.add(id);
    return [...users];
  }

  private async enumerateRuntimeUserIds(): Promise<number[]> {
    let names: string[];
    try {
      names = await readdir(this.runtimeResolver.getRuntimeRoot());
    } catch {
      return [];
    }
    return names
      .filter((name) => /^\d+$/.test(name))
      .slice(0, MAX_RUNTIME_USER_DIR_SCAN)
      .map((name) => Number(name))
      .filter((id) => Number.isSafeInteger(id) && id >= 0);
  }

  private async scanLocalSummaries(userIds: number[], sessionId: number): Promise<ReplaySummary[]> {
    const summaries: ReplaySummary[] = [];
    for (let offset = 0; offset < userIds.length; offset += LOCAL_SCAN_CONCURRENCY) {
      const batch = userIds.slice(offset, offset + LOCAL_SCAN_CONCURRENCY);
      const pages = await Promise.all(batch.map((userId) => this.scanLocalSummariesForUser(userId, sessionId)));
      for (const page of pages) summaries.push(...page);
    }
    return summaries;
  }

  private async scanLocalSummariesForUser(userId: number, sessionId: number): Promise<ReplaySummary[]> {
    const root = this.replayRootFor(userId, sessionId);
    let names: string[];
    try {
      names = await readdir(root);
    } catch {
      return [];
    }
    const summaries: ReplaySummary[] = [];
    for (const name of names) {
      if (!LIVE_ID_PATTERN.test(name)) continue;
      const liveDir = this.resolveLiveDir(root, name);
      if (liveDir == null) continue;
      const manifest = await this.readManifest(liveDir, name, sessionId);
      if (manifest == null) continue;
      summaries.push({
        liveId: manifest.liveId,
        startedAt: manifest.startedAt,
        endedAt: manifest.endedAt ?? null,
        frameCount: manifest.frameCount ?? 0,
        durationMs: manifest.durationMs ?? null,
        approxBytes: manifest.approxBytes ?? 0,
        truncated: manifest.truncated === true,
      });
    }
    return summaries;
  }

  private async readLocalTimeline(userId: number, sessionId: number, liveId: string): Promise<ReplayTimeline | null> {
    const root = this.replayRootFor(userId, sessionId);
    const liveDir = this.resolveLiveDir(root, liveId);
    if (liveDir == null) return null;
    const manifest = await this.readManifest(liveDir, liveId, sessionId);
    if (manifest == null) return null;
    const frames = await this.readTimeline(liveDir);
    if (frames == null) return null;
    return { manifest, frames, storage: 'local' };
  }

  private async readLocalFrame(
    userId: number,
    sessionId: number,
    liveId: string,
    seq: number,
  ): Promise<Buffer | null> {
    const root = this.replayRootFor(userId, sessionId);
    const liveDir = this.resolveLiveDir(root, liveId);
    if (liveDir == null) return null;
    const file = path.resolve(liveDir, `f${seq}.jpg`);
    if (!file.startsWith(liveDir + path.sep)) return null;
    try {
      const st = await stat(file);
      if (!st.isFile()) return null;
      return await readFile(file);
    } catch {
      return null;
    }
  }

  private async readArchiveTimeline(
    row: BrowserReplayArchiveRecord,
    sessionId: number,
    liveId: string,
  ): Promise<ReplayTimeline | null> {
    if (!isReadableArchiveRow(row)) return null;
    const key = `${sessionId}:${liveId}`;
    const cached = this.timelineCache.get(key);
    if (cached != null) {
      if (cached.expiresAt > Date.now()) {
        this.timelineCache.delete(key);
        this.timelineCache.set(key, cached);
        return cached.timeline;
      }
      this.timelineCache.delete(key);
    }

    let objectKey = joinObjectKey(row.objectPrefix, 'manifest.json');
    try {
      const cfg = await this.archiveConfig(row);
      const manifestRaw = await this.objectStorageClient!.getObjectBuffer(
        row.storage,
        cfg,
        objectKey,
        ARCHIVE_MANIFEST_MAX_BYTES,
      );
      const manifest = parseReplayManifest(manifestRaw.toString('utf8'), liveId, sessionId);
      if (manifest == null) return null;
      objectKey = joinObjectKey(row.objectPrefix, 'timeline.ndjson');
      const timelineRaw = await this.objectStorageClient!.getObjectBuffer(
        row.storage,
        cfg,
        objectKey,
        ARCHIVE_TIMELINE_MAX_BYTES,
      );
      const timeline: ReplayTimeline = {
        manifest,
        frames: parseReplayTimeline(timelineRaw.toString('utf8')),
        storage: 'archive',
      };
      this.timelineCache.set(key, { timeline, expiresAt: Date.now() + ARCHIVE_TIMELINE_CACHE_TTL_MS });
      while (this.timelineCache.size > ARCHIVE_TIMELINE_CACHE_MAX_ENTRIES) {
        const oldest = this.timelineCache.keys().next().value;
        if (oldest == null) break;
        this.timelineCache.delete(oldest);
      }
      return timeline;
    } catch (error) {
      if (isObjectNotFound(error)) {
        this.warnArchiveObjectNotFound(row, sessionId, liveId, objectKey, error);
        return null;
      }
      if (error instanceof BrowserReplayArchiveUnavailableError) throw error;
      throw new BrowserReplayArchiveUnavailableError(error);
    }
  }

  private async readArchiveFrame(row: BrowserReplayArchiveRecord, seq: number): Promise<Buffer | null> {
    const objectKey = joinObjectKey(row.objectPrefix, `f${seq}.jpg`);
    try {
      const cfg = await this.archiveConfig(row);
      return await this.objectStorageClient!.getObjectBuffer(
        row.storage,
        cfg,
        objectKey,
        ARCHIVE_FRAME_MAX_BYTES,
      );
    } catch (error) {
      if (isObjectNotFound(error)) {
        this.warnArchiveObjectNotFound(row, row.sessionId, row.liveId, objectKey, error);
        return null;
      }
      if (error instanceof BrowserReplayArchiveUnavailableError) throw error;
      throw new BrowserReplayArchiveUnavailableError(error);
    }
  }

  /** 归档对象 404 按 session/live 节流告警；Map 有界，避免异常场次长期占用内存。 */
  private warnArchiveObjectNotFound(
    row: BrowserReplayArchiveRecord,
    sessionId: number,
    liveId: string,
    objectKey: string,
    error: unknown,
  ): void {
    const key = `${sessionId}:${liveId}`;
    const now = Date.now();
    const previous = this.archiveNotFoundWarnedAt.get(key);
    if (previous != null && now - previous < ARCHIVE_NOT_FOUND_WARN_INTERVAL_MS) return;
    this.archiveNotFoundWarnedAt.set(key, now);
    while (this.archiveNotFoundWarnedAt.size > ARCHIVE_NOT_FOUND_WARN_MAX_ENTRIES) {
      const oldest = this.archiveNotFoundWarnedAt.keys().next().value;
      if (oldest == null) break;
      this.archiveNotFoundWarnedAt.delete(oldest);
    }
    harnessLog(
      'warn',
      `browser replay archive object not found session=${sessionId} live=${liveId} key=${objectKey} storage=${row.storage}`,
      error,
    );
  }

  private async archiveConfig(row: BrowserReplayArchiveRecord): Promise<ObjectStorageConfig> {
    if (this.objectStorageClient == null || this.archiveConfigResolver == null) {
      throw new BrowserReplayArchiveUnavailableError('归档读取依赖未配置');
    }
    const config = await this.archiveConfigResolver(row.storage, row.bucket);
    if (config == null) throw new BrowserReplayArchiveUnavailableError('归档存储配置不可用');
    return config;
  }

  /** manifest 读取容错：缺文件 / 坏 JSON / liveId 或 sessionId 不符按“本场不存在”处理。 */
  private async readManifest(liveDir: string, liveId: string, sessionId: number): Promise<ReplayManifest | null> {
    try {
      return parseReplayManifest(await readFile(path.join(liveDir, 'manifest.json'), 'utf8'), liveId, sessionId);
    } catch {
      return null;
    }
  }

  /** timeline.ndjson 逐行容错解析：崩溃留下的尾部半行跳过；文件缺失返回 null，空文件是有效空 timeline。 */
  private async readTimeline(liveDir: string): Promise<ReplayFrameMeta[] | null> {
    let raw: string;
    try {
      raw = await readFile(path.join(liveDir, 'timeline.ndjson'), 'utf8');
    } catch {
      return null;
    }
    return parseReplayTimeline(raw);
  }
}

/** 本地与归档共用同一 timeline 解析口径；有效空文件返回 []，不等于场次不存在。 */
export function parseReplayTimeline(raw: string): ReplayFrameMeta[] {
  const frames: ReplayFrameMeta[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    try {
      const row = JSON.parse(trimmed) as ReplayFrameMeta;
      if (
        typeof row?.seq !== 'number'
        || !Number.isSafeInteger(row.seq)
        || row.seq < 0
        || typeof row?.ts !== 'number'
        || !Number.isFinite(row.ts)
        || typeof row?.file !== 'string'
      ) continue;
      frames.push(row);
    } catch {
      /* 坏行跳过 */
    }
  }
  return frames;
}
