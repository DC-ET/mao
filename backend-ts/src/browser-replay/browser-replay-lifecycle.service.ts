import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { harnessLog } from '../harness/log.js';
import type { Db } from '../db/db.js';
import type { SessionRepository } from '../session/session.repository.js';
import type { BrowserReplayArchiveConfig } from '../settings/types.js';
import type { ObjectStorageClient, ObjectStorageConfig, ObjectStorageProvider } from '../upload/object-storage.client.js';
import { isObjectNotFound, joinObjectKey } from '../upload/object-storage.client.js';
import type { ReplayFrameMeta, ReplayManifest } from '@mao/contracts';
import { LIVE_ID_PATTERN, parseReplayManifest } from './browser-replay.service.js';
import type { BrowserReplayArchiveRecord, BrowserReplayArchiveRepository, ReplayArchiveSummaryInput } from './browser-replay-archive.repository.js';
import { errorText } from '../common/errors.js';

const DAY_MS = 86_400_000;
const CLAIM_STALE_MS = 30 * 60_000;
const RUN_BUDGET_MS = 5 * 60_000;
const ARCHIVE_TOTAL_DEADLINE_MS = 30 * 60_000;
const SHUTDOWN_DRAIN_MS = 35_000;
const FRAME_CONCURRENCY = 4;
const METADATA_MAX_BYTES = 8 * 1024 * 1024;
const FRAME_MAX_BYTES = 5 * 1024 * 1024;

export interface BrowserReplayLifecycleDeps {
  db: Db;
  repo: BrowserReplayArchiveRepository;
  runtimeRoot: string;
  objectStorage: ObjectStorageClient;
  sessionRepository: Pick<SessionRepository, 'findById'>;
  getArchiveConfig: () => Promise<BrowserReplayArchiveConfig>;
  getTtlDays: () => Promise<number>;
  resolveStorageConfig: (storage: ObjectStorageProvider, bucket: string) => Promise<ObjectStorageConfig | null>;
  hasCrossChannelBusy: (userId: number, sessionId: number) => boolean | Promise<boolean>;
  isActiveBackend: () => boolean | Promise<boolean>;
  invalidateSession: (sessionId: number) => void;
  invalidateSessionTimelines: (sessionId: number) => void;
  intervalMs?: number;
  now?: () => Date;
}

interface LocalReplay {
  userId: number;
  sessionId: number;
  liveId: string;
  liveDir: string;
  expireAt: number;
  /** 会话已删除/不存在时只做本地清理，不再创建新归档。 */
  discard?: boolean;
}

async function statIfExists(filePath: string): Promise<Awaited<ReturnType<typeof stat>> | null> {
  try {
    return await stat(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function dateMs(value: Date | string | null | undefined): number {
  if (value == null) return 0;
  return (value instanceof Date ? value : new Date(value)).getTime();
}

/** TTL 冷归档、对象到期删除与软删会话对账。所有删除均 fail-closed，归档成功后才能删本地。 */
export class BrowserReplayLifecycleService {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private deletingRunning = false;
  private stopping = false;
  private closed = false;
  private inFlight = 0;
  private readonly idleWaiters: Array<() => void> = [];
  private readonly now: () => Date;

  constructor(private readonly deps: BrowserReplayLifecycleDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  start(): void {
    if (this.closed || this.timer != null) return;
    this.stopping = false;
    this.timer = setInterval(() => { void this.runSafely(); }, this.deps.intervalMs ?? 600_000);
    void this.runSafely();
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.closed = true;
    if (this.timer != null) clearInterval(this.timer);
    this.timer = null;
    const deadline = Date.now() + SHUTDOWN_DRAIN_MS;
    while (this.inFlight > 0 || this.running || this.deletingRunning) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        harnessLog('warn', 'browser replay lifecycle shutdown drain timed out; retaining local data and leases for next start');
        return;
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          const index = this.idleWaiters.indexOf(done);
          if (index >= 0) this.idleWaiters.splice(index, 1);
          resolve();
        };
        const timer = setTimeout(done, remaining);
        timer.unref?.();
        this.idleWaiters.push(done);
      });
    }
  }

  private async runSafely(): Promise<void> {
    if (this.running || this.stopping) return;
    this.running = true;
    try {
      if (!await this.deps.isActiveBackend()) return;
      const [ttlDays, config] = await Promise.all([this.deps.getTtlDays(), this.deps.getArchiveConfig()]);
      if (!await this.deps.isActiveBackend()) return;
      await this.reconcileSoftDeleted();
      await this.reconcileMissingLocal();
      if (!config.enabled) {
        for (const row of await this.deps.repo.listArchiving(2000)) {
          await this.deps.repo.fenceAndMarkDeleting(row.sessionId, row.liveId);
        }
      }
      if (!await this.deps.isActiveBackend()) return;
      await this.expireArchives();
      await this.processDeleting();
      if (ttlDays <= 0 || this.stopping) return;
      const deadline = Date.now() + RUN_BUDGET_MS;
      for await (const item of this.scanExpired(ttlDays, deadline)) {
        if (this.stopping || Date.now() >= deadline) break;
        await this.processLocal(item, config);
      }
    } catch (error) {
      harnessLog('warn', 'browser replay lifecycle round failed; local data retained', error);
    } finally {
      this.running = false;
      this.wakeIdle();
    }
  }

  private async reconcileSoftDeleted(): Promise<void> {
    for (const row of await this.deps.repo.listSoftDeletedSessions(1000)) {
      await this.deps.repo.fenceAndMarkDeleting(row.sessionId, row.liveId);
      this.deps.invalidateSession(row.sessionId);
      this.deps.invalidateSessionTimelines(row.sessionId);
    }
  }

  private async reconcileMissingLocal(): Promise<void> {
    for (const row of await this.deps.repo.listUnarchived(1000)) {
      const liveDir = path.join(this.deps.runtimeRoot, String(row.userId), String(row.sessionId), '.mao-browser', 'replay', row.liveId);
      if (await statIfExists(liveDir) != null) continue;
      if (row.status === 'pending') await this.deps.repo.deletePendingRow(row.id);
      else await this.deps.repo.fenceAndMarkDeleting(row.sessionId, row.liveId);
      this.deps.invalidateSession(row.sessionId);
      this.deps.invalidateSessionTimelines(row.sessionId);
    }
  }

  private async expireArchives(): Promise<void> {
    for (const row of await this.deps.repo.listExpired(this.now(), 200)) {
      await this.deps.repo.fenceAndMarkDeleting(row.sessionId, row.liveId);
      this.deps.invalidateSession(row.sessionId);
      this.deps.invalidateSessionTimelines(row.sessionId);
    }
  }

  private async processDeleting(): Promise<void> {
    if (this.deletingRunning || this.stopping) return;
    this.deletingRunning = true;
    try {
      if (!await this.deps.isActiveBackend()) return;
      for (const row of await this.deps.repo.listDeleting(200)) {
        if (this.stopping || !await this.deps.isActiveBackend()) break;
        const claimed = await this.deps.repo.claimDeleting(row);
        if (claimed == null) continue;
        this.inFlight += 1;
        try {
          await this.deleteArchiveObjects(claimed);
          await this.deps.repo.deleteRow(claimed.id, claimed.generation);
          this.deps.invalidateSession(claimed.sessionId);
          this.deps.invalidateSessionTimelines(claimed.sessionId);
        } catch (error) {
          if (!this.stopping) {
            await this.deps.repo.releaseDeleting(claimed).catch((releaseError) => {
              harnessLog('warn', `browser replay archive delete lease release failed session=${claimed.sessionId} live=${claimed.liveId}`, releaseError);
            });
          }
          harnessLog('warn', `browser replay archive delete failed session=${claimed.sessionId} live=${claimed.liveId}`, error);
        } finally {
          this.inFlight -= 1;
          this.wakeIdle();
        }
      }
    } finally {
      this.deletingRunning = false;
      this.wakeIdle();
    }
  }

  /** 会话删除只同步完成 fencing；对象删除后台进行，不阻塞会话删除链路。 */
  async deleteBySession(sessionId: number): Promise<void> {
    await this.deps.repo.fenceAndMarkDeleting(sessionId);
    this.deps.invalidateSession(sessionId);
    this.deps.invalidateSessionTimelines(sessionId);
    if (this.stopping || this.deletingRunning) return;
    this.inFlight += 1;
    void this.processDeleting().catch((error) => {
      harnessLog('warn', `browser replay archive delete queue failed session=${sessionId}`, error);
    }).finally(() => {
      this.inFlight -= 1;
      this.wakeIdle();
    });
  }

  private async *scanExpired(ttlDays: number, deadline: number): AsyncGenerator<LocalReplay> {
    let users: string[];
    try { users = await readdir(this.deps.runtimeRoot); } catch { return; }
    const queue: LocalReplay[] = [];
    const nowMs = this.now().getTime();
    for (const userId of users) {
      if (!/^\d+$/.test(userId) || this.stopping || Date.now() >= deadline) break;
      let sessions: string[];
      try { sessions = await readdir(path.join(this.deps.runtimeRoot, userId)); } catch { continue; }
      for (const sessionId of sessions) {
        if (!/^\d+$/.test(sessionId)) continue;
        const replayRoot = path.join(this.deps.runtimeRoot, userId, sessionId, '.mao-browser', 'replay');
        let lives: string[];
        try { lives = await readdir(replayRoot); } catch { continue; }
        for (const liveId of lives) {
          if (!LIVE_ID_PATTERN.test(liveId)) continue;
          const liveDir = path.join(replayRoot, liveId);
          try {
            const mtime = await this.latestMtime(liveDir);
            if (nowMs >= mtime + ttlDays * DAY_MS) queue.push({ userId: Number(userId), sessionId: Number(sessionId), liveId, liveDir, expireAt: mtime + ttlDays * DAY_MS });
          } catch { /* 目录消失或不可读：下轮再对账 */ }
        }
      }
    }
    for (const item of queue) {
      if (this.stopping || Date.now() >= deadline) return;
      const disposition = await this.sessionDisposition(item);
      if (disposition === 'busy') continue;
      item.discard = disposition === 'discard';
      this.inFlight += 1;
      try { yield item; } finally {
        this.inFlight -= 1;
        this.wakeIdle();
      }
    }
  }

  private async sessionDisposition(item: LocalReplay): Promise<'busy' | 'discard' | 'archive'> {
    try {
      const session = await this.deps.sessionRepository.findById(item.sessionId);
      if (await this.deps.hasCrossChannelBusy(item.userId, item.sessionId)) return 'busy';
      return session == null || session.deleted ? 'discard' : 'archive';
    } catch (error) {
      harnessLog('warn', `browser replay busy/session check failed session=${item.sessionId}; retained`, error);
      return 'busy';
    }
  }

  private async processLocal(item: LocalReplay, config: BrowserReplayArchiveConfig): Promise<void> {
    if (!await this.deps.isActiveBackend()) return;
    const existing = await this.deps.repo.findBySessionLive(item.sessionId, item.liveId);
    // 到期删除尚未成功时本地可能是最后一份副本，绝不能因 TTL 扫描提前删除。
    if (existing?.status === 'deleting') return;
    if (existing?.status === 'archived') {
      if (dateMs(existing.archiveExpiresAt) > this.now().getTime()) await this.removeLocal(item);
      return;
    }
    if (item.discard) {
      if (existing?.status === 'archiving') await this.deps.repo.fenceAndMarkDeleting(item.sessionId, item.liveId);
      await this.removeLocal(item);
      return;
    }
    if (!config.enabled) {
      if (existing?.status === 'archiving') await this.deps.repo.fenceAndMarkDeleting(item.sessionId, item.liveId);
      await this.removeLocal(item);
      return;
    }
    // archiving 不在这里直接跳过：租约过期后仍走 upsert + CAS claim 回收。
    let snapshot: { summary: ReplayArchiveSummaryInput; manifest: ReplayManifest; frames: ReplayFrameMeta[]; timelineRaw: string };
    try {
      snapshot = await this.readSnapshot(item);
    } catch (error) {
      harnessLog('warn', `browser replay manifest unreadable session=${item.sessionId} live=${item.liveId}; retained`, error);
      return;
    }
    const provider = config.provider;
    if (provider == null) return;
    const bucket = config.bucket?.trim() || (await this.deps.resolveStorageConfig(provider, ''))?.bucket || '';
    if (!bucket) return;
    if (this.stopping) return;
    const prefix = `browser-replays/${item.userId}/${item.sessionId}/${item.liveId}/`;
    const row = await this.deps.repo.upsertPending(snapshot.summary, { storage: provider, bucket, objectPrefix: prefix });
    if (row == null) return;
    const claimed = await this.deps.repo.claim(row, new Date(this.now().getTime() - CLAIM_STALE_MS));
    if (claimed == null) return;
    this.inFlight += 1;
    try {
      await this.uploadArchive(item, claimed, snapshot);
    } catch (error) {
      if (!this.stopping) {
        const attempts = claimed.attempts;
        const retryMs = Math.min(60_000 * 2 ** Math.min(attempts, 10), 3_600_000);
        await this.deps.repo.markFailed(claimed, errorText(error), new Date(this.now().getTime() + retryMs));
      }
      harnessLog('warn', `browser replay archive failed session=${item.sessionId} live=${item.liveId}; local retained`, error);
    } finally {
      this.inFlight -= 1;
      this.wakeIdle();
    }
  }

  private async uploadArchive(
    item: LocalReplay,
    row: BrowserReplayArchiveRecord,
    snapshot: { summary: ReplayArchiveSummaryInput; manifest: ReplayManifest; frames: ReplayFrameMeta[]; timelineRaw: string },
  ): Promise<void> {
    const deadline = Date.now() + ARCHIVE_TOTAL_DEADLINE_MS;
    const assertDeadline = () => {
      if (this.stopping) throw new Error('服务正在停机，取消归档写入');
      if (Date.now() >= deadline) throw new Error('单场归档超过总时限');
    };
    assertDeadline();
    const cfg = await this.requireConfig(row);
    // 固定前缀重试时合并旧清单，避免较小快照覆盖 keys.ndjson 后遗留无法回收的旧帧。
    const keys = [...new Set([
      ...await this.readExistingKeys(row, cfg),
      ...snapshot.frames.map((frame) => joinObjectKey(row.objectPrefix, `f${frame.seq}.jpg`)),
      joinObjectKey(row.objectPrefix, 'timeline.ndjson'),
    ])];
    const keysRaw = `${keys.map((key) => JSON.stringify({ key })).join('\n')}\n`;
    const timelineHash = createHash('sha256').update(snapshot.timelineRaw).digest('hex');
    const keysHash = createHash('sha256').update(keysRaw).digest('hex');
    const manifest = {
      ...snapshot.manifest,
      generation: row.generation,
      keysSha256: keysHash,
      timelineSha256: timelineHash,
      frameCount: snapshot.frames.length,
      approxBytes: snapshot.summary.approxBytes,
      durationMs: snapshot.summary.durationMs,
    };
    const temp = await mkdtemp(path.join(tmpdir(), 'mao-replay-archive-'));
    try {
      const keysPath = path.join(temp, 'keys.ndjson');
      const manifestPath = path.join(temp, 'manifest.json');
      await writeFile(keysPath, keysRaw);
      await writeFile(manifestPath, JSON.stringify(manifest));
      await this.put(row, cfg, joinObjectKey(row.objectPrefix, 'keys.ndjson'), keysPath, 'application/x-ndjson', Buffer.byteLength(keysRaw), deadline);
      let cursor = 0;
      const workers = Array.from({ length: FRAME_CONCURRENCY }, async () => {
        for (;;) {
          assertDeadline();
          const index = cursor++;
          if (index >= snapshot.frames.length) return;
          if (!await this.deps.repo.heartbeat(row)) throw new Error('归档写者已失去租约');
          const frame = snapshot.frames[index];
          const filePath = path.join(item.liveDir, `f${frame.seq}.jpg`);
          const st = await stat(filePath);
          if (!st.isFile() || st.size > FRAME_MAX_BYTES) throw new Error('归档帧大小非法');
          await this.put(row, cfg, joinObjectKey(row.objectPrefix, `f${frame.seq}.jpg`), filePath, 'image/jpeg', st.size, deadline);
        }
      });
      const outcomes = await Promise.allSettled(workers);
      const failed = outcomes.find((outcome) => outcome.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      assertDeadline();
      await this.put(row, cfg, joinObjectKey(row.objectPrefix, 'timeline.ndjson'), path.join(item.liveDir, 'timeline.ndjson'), 'application/x-ndjson', Buffer.byteLength(snapshot.timelineRaw), deadline);
      assertDeadline();
      await this.put(row, cfg, joinObjectKey(row.objectPrefix, 'manifest.json'), manifestPath, 'application/json', (await stat(manifestPath)).size, deadline);
      const verifyRaw = (await this.deps.objectStorage.getObjectBuffer(row.storage, cfg, joinObjectKey(row.objectPrefix, 'manifest.json'), METADATA_MAX_BYTES)).toString('utf8');
      const verified = JSON.parse(verifyRaw) as typeof manifest;
      if (verified.generation !== row.generation || verified.keysSha256 !== keysHash || verified.timelineSha256 !== timelineHash
        || verified.frameCount !== snapshot.frames.length || verified.approxBytes !== manifest.approxBytes
        || verified.durationMs !== manifest.durationMs) {
        throw new Error('归档提交校验失败');
      }
      assertDeadline();
      if (!await this.assertArchiveWritable()) throw new Error('归档已关闭或当前实例非 active，取消提交');
      const archiveExpiresAt = new Date(Math.max(item.expireAt + (await this.getExtraRetentionDays(row)) * DAY_MS, this.now().getTime() + DAY_MS));
      if (!await this.deps.repo.markArchived(row, archiveExpiresAt)) return;
      // CAS 成功后仍可能已切流或关闭归档；此时保留本地，由下一任 active 实例收尾。
      if (!await this.assertArchiveWritable()) return;
      if (await this.removeLocal(item)) await this.deps.repo.markLocalDeleted(row);
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async readExistingKeys(row: BrowserReplayArchiveRecord, cfg: ObjectStorageConfig): Promise<string[]> {
    try {
      const raw = (await this.deps.objectStorage.getObjectBuffer(
        row.storage, cfg, joinObjectKey(row.objectPrefix, 'keys.ndjson'), METADATA_MAX_BYTES,
      )).toString('utf8');
      return raw.split('\n').filter((line) => line.trim())
        .map((line) => (JSON.parse(line) as { key?: unknown }).key)
        .filter((key): key is string => typeof key === 'string' && key.startsWith(row.objectPrefix));
    } catch (error) {
      if (isObjectNotFound(error)) return [];
      throw error;
    }
  }

  private async getExtraRetentionDays(row: BrowserReplayArchiveRecord): Promise<number> {
    // 到期时间按本轮配置计算；读取归档配置失败时保留最保守的 1 天，由下轮告警。
    return (await this.deps.getArchiveConfig()).extraRetentionDays;
  }

  private async assertArchiveWritable(): Promise<boolean> {
    if (this.stopping || !await this.deps.isActiveBackend()) return false;
    return (await this.deps.getArchiveConfig()).enabled;
  }

  private async requireConfig(row: BrowserReplayArchiveRecord): Promise<ObjectStorageConfig> {
    const cfg = await this.deps.resolveStorageConfig(row.storage, row.bucket);
    if (cfg == null) throw new Error('归档存储配置缺失');
    return cfg;
  }

  private async put(row: BrowserReplayArchiveRecord, cfg: ObjectStorageConfig, key: string, filePath: string, mime: string, size: number, deadline: number): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.stopping) throw new Error('服务正在停机，取消归档写入');
      if (Date.now() >= deadline) throw new Error('单场归档超过总时限');
      if (!await this.deps.isActiveBackend()) throw new Error('当前实例已非 active，取消归档写入');
      if (!await this.deps.repo.heartbeat(row)) throw new Error('归档写者已失去租约');
      try { await this.deps.objectStorage.putFile(row.storage, cfg, key, filePath, mime, size); return; }
      catch (error) { lastError = error; }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  private async deleteArchiveObjects(row: BrowserReplayArchiveRecord): Promise<void> {
    if (this.stopping) throw new Error('服务正在停机，取消归档删除');
    const cfg = await this.requireConfig(row);
    if (!await this.deps.repo.heartbeatDeleting(row)) throw new Error('归档删除者已失去租约');
    let keys: string[] | null = null;
    try {
      const raw = (await this.deps.objectStorage.getObjectBuffer(row.storage, cfg, joinObjectKey(row.objectPrefix, 'keys.ndjson'), METADATA_MAX_BYTES)).toString('utf8');
      keys = raw.split('\n').filter((line) => line.trim()).map((line) => (JSON.parse(line) as { key: string }).key)
        .filter((key) => typeof key === 'string' && key.startsWith(row.objectPrefix));
    } catch (error) {
      if (!isObjectNotFound(error)) throw error;
    }
    if (keys == null) {
      try {
        const raw = (await this.deps.objectStorage.getObjectBuffer(row.storage, cfg, joinObjectKey(row.objectPrefix, 'timeline.ndjson'), METADATA_MAX_BYTES)).toString('utf8');
        keys = raw.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as ReplayFrameMeta)
          .filter((frame) => Number.isSafeInteger(frame.seq) && frame.seq >= 0)
          .map((frame) => joinObjectKey(row.objectPrefix, `f${frame.seq}.jpg`));
      } catch (error) {
        if (!isObjectNotFound(error)) throw error;
      }
    }
    // 清单缺失也仍尝试删除提交元数据，避免留下可读取的 manifest。
    for (const key of new Set([...(keys ?? []), joinObjectKey(row.objectPrefix, 'manifest.json'), joinObjectKey(row.objectPrefix, 'keys.ndjson')])) {
      if (this.stopping) throw new Error('服务正在停机，取消归档删除');
      if (!await this.deps.repo.heartbeatDeleting(row)) throw new Error('归档删除者已失去租约');
      await this.deps.objectStorage.deleteObject(row.storage, cfg, key);
    }
  }

  private async removeLocal(item: LocalReplay): Promise<boolean> {
    if (!await this.deps.isActiveBackend()) return false;
    try {
      await rm(item.liveDir, { recursive: true, force: true });
      const archived = await this.deps.repo.findBySessionLive(item.sessionId, item.liveId);
      if (archived?.status === 'archived' && dateMs(archived.archiveExpiresAt) > this.now().getTime()) {
        await this.deps.repo.markLocalDeleted(archived);
      }
      return true;
    } catch (error) {
      harnessLog('warn', `browser replay local delete failed session=${item.sessionId} live=${item.liveId}`, error);
      return false;
    }
  }

  private async latestMtime(liveDir: string): Promise<number> {
    const candidates = [liveDir, path.join(liveDir, 'manifest.json'), path.join(liveDir, 'timeline.ndjson')];
    let latest = 0;
    for (const candidate of candidates) {
      const info = await statIfExists(candidate);
      if (info != null) latest = Math.max(latest, Number(info.mtimeMs));
    }
    const names = await readdir(liveDir);
    for (const name of names) {
      if (!/^f\d+\.jpg$/.test(name)) continue;
      const info = await statIfExists(path.join(liveDir, name));
      if (info != null) latest = Math.max(latest, Number(info.mtimeMs));
    }
    return latest;
  }

  private async readSnapshot(item: LocalReplay): Promise<{ summary: ReplayArchiveSummaryInput; manifest: ReplayManifest; frames: ReplayFrameMeta[]; timelineRaw: string }> {
    const manifest = parseReplayManifest(await readFile(path.join(item.liveDir, 'manifest.json'), 'utf8'), item.liveId, item.sessionId);
    if (manifest == null) throw new Error('manifest 归属非法');
    const timelineRaw = await readFile(path.join(item.liveDir, 'timeline.ndjson'), 'utf8');
    if (Buffer.byteLength(timelineRaw) > METADATA_MAX_BYTES) throw new Error('timeline 超过归档上限');
    const frames: ReplayFrameMeta[] = [];
    const seen = new Set<number>();
    let approxBytes = 0;
    for (const line of timelineRaw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const frame = JSON.parse(line) as ReplayFrameMeta;
        if (!Number.isSafeInteger(frame.seq) || frame.seq < 0 || seen.has(frame.seq)
          || typeof frame.ts !== 'number' || !Number.isFinite(frame.ts) || typeof frame.file !== 'string') continue;
        const info = await statIfExists(path.join(item.liveDir, `f${frame.seq}.jpg`));
        const size = info == null ? 0 : Number(info.size);
        if (info == null || !info.isFile() || size > FRAME_MAX_BYTES) throw new Error('归档帧缺失或大小非法');
        seen.add(frame.seq);
        frames.push(frame);
        approxBytes += size;
      } catch (error) {
        // 崩溃尾部半行可跳过；已声明的帧缺失/不可读必须 fail-closed。
        if (error instanceof SyntaxError) continue;
        throw error;
      }
    }
    const durationMs = frames.length > 1 ? frames[frames.length - 1].ts - frames[0].ts : 0;
    return {
      manifest,
      frames,
      timelineRaw,
      summary: {
        userId: item.userId, sessionId: item.sessionId, liveId: item.liveId,
        startedAt: manifest.startedAt, endedAt: manifest.endedAt ?? null,
        frameCount: frames.length, durationMs, approxBytes,
        truncated: manifest.truncated === true, pageUrl: manifest.urls?.[0]?.slice(0, 2048) ?? null,
      },
    };
  }

  private wakeIdle(): void {
    for (const resolve of this.idleWaiters.splice(0)) resolve();
  }
}
