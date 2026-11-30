import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserReplayLifecycleService } from './browser-replay-lifecycle.service.js';
import { ObjectStorageError } from '../upload/object-storage.client.js';
import type { BrowserReplayArchiveRecord, BrowserReplayArchiveRepository } from './browser-replay-archive.repository.js';

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'mao-replay-lifecycle-'));
  roots.push(root);
  const liveDir = path.join(root, '7', '99', '.mao-browser', 'replay', 'L1000');
  await mkdir(liveDir, { recursive: true });
  const manifest = { liveId: 'L1000', sessionId: '99', startedAt: 1000, endedAt: 2000, frameCount: 1, approxBytes: 3, truncated: false, urls: ['https://example.com'] };
  await writeFile(path.join(liveDir, 'manifest.json'), JSON.stringify(manifest));
  await writeFile(path.join(liveDir, 'timeline.ndjson'), `${JSON.stringify({ seq: 0, ts: 1000, file: 'f0.jpg', bytes: 3 })}\n`);
  await writeFile(path.join(liveDir, 'f0.jpg'), Buffer.from('jpg'));
  const old = new Date(Date.now() - 3 * 86_400_000);
  await utimes(path.join(liveDir, 'f0.jpg'), old, old);
  await utimes(path.join(liveDir, 'timeline.ndjson'), old, old);
  await utimes(path.join(liveDir, 'manifest.json'), old, old);
  await utimes(liveDir, old, old);
  return { root, liveDir };
}

function setup(root: string, enabled = true, extraKeys: string[] = []) {
  let row: BrowserReplayArchiveRecord | null = null;
  const repo = {
    findBySessionLive: vi.fn(async () => row),
    upsertPending: vi.fn(async (_summary: unknown, target: { storage: 'oss'; bucket: string; objectPrefix: string }): Promise<BrowserReplayArchiveRecord | null> => {
      row = { id: 1, userId: 7, sessionId: 99, liveId: 'L1000', startedAt: 1000, endedAt: 2000,
        frameCount: 1, durationMs: 0, approxBytes: 3, truncated: false, pageUrl: null,
        ...target, status: 'pending', generation: 0, claimToken: null, claimExpiresAt: null,
        attempts: 0, nextRetryAt: null, lastError: null, archivedAt: null, archiveExpiresAt: null,
        localDeletedAt: null, createdAt: new Date(), updatedAt: new Date() };
      return row;
    }),
    claim: vi.fn(async (current: BrowserReplayArchiveRecord) => {
      row = { ...current, status: 'archiving', generation: 1, claimToken: 'token', attempts: 1 };
      return row;
    }),
    heartbeat: vi.fn(async () => true),
    markArchived: vi.fn(async (current: BrowserReplayArchiveRecord) => {
      if (row?.status === 'deleting') return false;
      row = { ...current, status: 'archived', archivedAt: new Date(), archiveExpiresAt: new Date(Date.now() + 86_400_000) };
      return true;
    }),
    markFailed: vi.fn(async (current: BrowserReplayArchiveRecord, error: string) => { row = { ...current, status: 'failed', lastError: error }; return true; }),
    markLocalDeleted: vi.fn(async () => undefined),
    fenceAndMarkDeleting: vi.fn(async () => { if (row != null) row = { ...row, status: 'deleting', generation: row.generation + 1 }; }),
    listSoftDeletedSessions: vi.fn(async () => []),
    listUnarchived: vi.fn(async () => []),
    deletePendingRow: vi.fn(async () => undefined),
    listExpired: vi.fn(async () => []),
    listArchiving: vi.fn(async () => []),
    listDeleting: vi.fn(async () => []),
    claimDeleting: vi.fn(async (current: BrowserReplayArchiveRecord) => ({ ...current, generation: current.generation + 1, claimToken: 'delete-token' })),
    heartbeatDeleting: vi.fn(async () => true),
    releaseDeleting: vi.fn(async () => undefined),
    deleteRow: vi.fn(async () => undefined),
  };
  const putFile = vi.fn(async (_storage: unknown, _cfg: unknown, _key: string, _filePath: string, _mime: string, _size: number) => undefined);
  const service = new BrowserReplayLifecycleService({
    db: {} as never,
    repo: repo as unknown as BrowserReplayArchiveRepository,
    runtimeRoot: root,
    objectStorage: { putFile, getObjectBuffer: vi.fn(async (_s, _c, key: string) => {
      const timeline = await readFile(path.join(root, '7/99/.mao-browser/replay/L1000/timeline.ndjson'), 'utf8');
      const keysRaw = `${[...new Set([...extraKeys, 'browser-replays/7/99/L1000/f0.jpg', 'browser-replays/7/99/L1000/timeline.ndjson'])]
        .map((key) => JSON.stringify({ key })).join('\n')}\n`;
      if (key.endsWith('keys.ndjson')) return Buffer.from(keysRaw);
      const value = JSON.parse(await readFile(path.join(root, '7/99/.mao-browser/replay/L1000/manifest.json'), 'utf8'));
      Object.assign(value, { generation: 1, keysSha256: createHash('sha256').update(keysRaw).digest('hex'), timelineSha256: createHash('sha256').update(timeline).digest('hex'), frameCount: 1, approxBytes: 3, durationMs: 0 });
      return Buffer.from(JSON.stringify(value));
    }), deleteObject: vi.fn() } as never,
    sessionRepository: { findById: vi.fn(async () => ({ id: 99, deleted: false })) } as never,
    getArchiveConfig: vi.fn(async () => ({ enabled, provider: 'oss' as const, bucket: 'archive', extraRetentionDays: 90 })),
    getTtlDays: vi.fn(async () => 1),
    resolveStorageConfig: vi.fn(async () => ({ bucket: 'archive' })) as never,
    hasCrossChannelBusy: vi.fn(() => false),
    isActiveBackend: vi.fn(() => true),
    invalidateSession: vi.fn(),
    invalidateSessionTimelines: vi.fn(),
  });
  return { service, repo, putFile, row: () => row };
}

function archiveRecord(overrides: Partial<BrowserReplayArchiveRecord> = {}): BrowserReplayArchiveRecord {
  return {
    id: 1, userId: 7, sessionId: 99, liveId: 'L1000', startedAt: 1000, endedAt: 2000,
    frameCount: 1, durationMs: 0, approxBytes: 3, truncated: false, pageUrl: null,
    storage: 'oss', bucket: 'archive', objectPrefix: 'browser-replays/7/99/L1000/',
    status: 'deleting', generation: 2, claimToken: null, claimExpiresAt: null,
    attempts: 1, nextRetryAt: null, lastError: null, archivedAt: null, archiveExpiresAt: null,
    localDeletedAt: null, createdAt: new Date(), updatedAt: new Date(), ...overrides,
  };
}

async function run(service: BrowserReplayLifecycleService) {
  await (service as unknown as { runSafely(): Promise<void> }).runSafely();
}

describe('BrowserReplayLifecycleService', () => {
  it('归档校验成功后才删本地', async () => {
    const { root, liveDir } = await fixture();
    const { service, putFile, row } = setup(root);
    await run(service);
    expect(putFile).toHaveBeenCalledTimes(4);
    expect(row()?.status).toBe('archived');
    await expect(readFile(path.join(liveDir, 'manifest.json'))).rejects.toThrow();
  });

  it('上传失败保留本地并进入退避', async () => {
    const { root, liveDir } = await fixture();
    const { service, putFile, repo, row } = setup(root);
    putFile.mockRejectedValue(new Error('oss down'));
    await run(service);
    expect(JSON.parse(await readFile(path.join(liveDir, 'manifest.json'), 'utf8')).liveId).toBe('L1000');
    expect(repo.markFailed).toHaveBeenCalled();
    expect(row()?.status).toBe('failed');
  });

  it('关闭归档时 TTL 到期直接删本地', async () => {
    const { root, liveDir } = await fixture();
    const { service, putFile } = setup(root, false);
    await run(service);
    expect(putFile).not.toHaveBeenCalled();
    await expect(readFile(path.join(liveDir, 'manifest.json'))).rejects.toThrow();
  });

  it('删除已赢时旧上传器不得复活记录', async () => {
    const { root } = await fixture();
    const { service, repo, row } = setup(root);
    repo.markArchived.mockImplementation(async () => false);
    await run(service);
    expect(row()?.status).not.toBe('archived');
  });

  it('TTL=0 不触发自动归档', async () => {
    const { root } = await fixture();
    const { service, putFile } = setup(root);
    (service as unknown as { deps: { getTtlDays: () => Promise<number> } }).deps.getTtlDays = async () => 0;
    await run(service);
    expect(putFile).not.toHaveBeenCalled();
  });

  it('删除清单确证 404 时才删除归档行', async () => {
    const { root } = await fixture();
    const { service, repo } = setup(root);
    const deleting = { id: 3, sessionId: 99, liveId: 'L1000', generation: 2, claimExpiresAt: null, status: 'deleting', storage: 'oss', bucket: 'archive', objectPrefix: 'browser-replays/7/99/L1000/' };
    repo.listDeleting.mockResolvedValue([deleting as never]);
    (service as unknown as { deps: { objectStorage: { getObjectBuffer: () => Promise<Buffer> } } }).deps.objectStorage.getObjectBuffer = async () => {
      throw new ObjectStorageError('missing', 'not-found', 404);
    };
    await run(service);
    expect(repo.deleteRow).toHaveBeenCalledWith(3, 3);
  });

  it('busy 会话跳过，不读文件也不归档', async () => {
    const { root } = await fixture();
    const { service, putFile } = setup(root);
    (service as unknown as { deps: { hasCrossChannelBusy: () => boolean } }).deps.hasCrossChannelBusy = () => true;
    await run(service);
    expect(putFile).not.toHaveBeenCalled();
  });

  it('归档到期删除失败时保留本地最后副本', async () => {
    const { root, liveDir } = await fixture();
    const { service, repo } = setup(root);
    const deleting = archiveRecord();
    repo.findBySessionLive.mockResolvedValue(deleting);
    repo.listDeleting.mockResolvedValue([deleting]);
    (service as unknown as { deps: { objectStorage: { deleteObject: () => Promise<void> } } }).deps.objectStorage.deleteObject = async () => {
      throw new Error('oss down');
    };
    await run(service);
    expect(JSON.parse(await readFile(path.join(liveDir, 'manifest.json'), 'utf8')).liveId).toBe('L1000');
    expect(repo.releaseDeleting).toHaveBeenCalled();
  });

  it('已过期 archived 行不会被 TTL 扫描当作可删本地依据', async () => {
    const { root, liveDir } = await fixture();
    const { service, repo } = setup(root);
    const expired = archiveRecord({ status: 'archived', archiveExpiresAt: new Date(Date.now() - 1000) });
    repo.findBySessionLive.mockResolvedValue(expired);
    await run(service);
    await expect(readFile(path.join(liveDir, 'manifest.json'), 'utf8')).resolves.toContain('L1000');
  });

  it('过期 archiving 租约可重新认领并完成归档', async () => {
    const { root } = await fixture();
    const { service, repo, putFile, row } = setup(root);
    repo.findBySessionLive.mockResolvedValue(archiveRecord({ status: 'archiving', claimExpiresAt: new Date(0) }));
    await run(service);
    expect(repo.claim).toHaveBeenCalled();
    expect(putFile).toHaveBeenCalled();
    expect(row()?.status).toBe('archived');
  });

  it('stop 有界等待，超时后保留租约并禁止再次启动', async () => {
    const { service } = setup('/tmp/mao-replay-stop');
    vi.useFakeTimers();
    (service as unknown as { inFlight: number }).inFlight = 1;
    const stopped = service.stop();
    await vi.advanceTimersByTimeAsync(35_001);
    await stopped;
    service.start();
    expect((service as unknown as { timer: NodeJS.Timeout | null }).timer).toBeNull();
    expect((service as unknown as { closed: boolean }).closed).toBe(true);
  });

  it('会话在 upsert 前已逻辑删除则不认领上传并保留本地', async () => {
    const { root, liveDir } = await fixture();
    const { service, repo, putFile } = setup(root);
    repo.upsertPending.mockResolvedValue(null);
    await run(service);
    expect(repo.claim).not.toHaveBeenCalled();
    expect(putFile).not.toHaveBeenCalled();
    await expect(readFile(path.join(liveDir, 'manifest.json'), 'utf8')).resolves.toContain('L1000');
  });

  it('停机标志在上传期间生效时取消后续写入并保留本地', async () => {
    const { root, liveDir } = await fixture();
    const { service, putFile, row } = setup(root);
    putFile.mockImplementationOnce(async () => {
      (service as unknown as { stopping: boolean }).stopping = true;
    });
    await run(service);
    expect(row()?.status).toBe('archiving');
    await expect(readFile(path.join(liveDir, 'manifest.json'), 'utf8')).resolves.toContain('L1000');
  });

  it('上传期间关闭归档则取消提交并保留本地', async () => {
    const { root, liveDir } = await fixture();
    const { service, repo, row } = setup(root);
    let calls = 0;
    (service as unknown as { deps: { getArchiveConfig: () => Promise<unknown> } }).deps.getArchiveConfig = async () => {
      calls += 1;
      return calls === 1
        ? { enabled: true, provider: 'oss', bucket: 'archive', extraRetentionDays: 90 }
        : { enabled: false, provider: 'oss', bucket: 'archive', extraRetentionDays: 90 };
    };
    await run(service);
    expect(repo.markArchived).not.toHaveBeenCalled();
    expect(row()?.status).toBe('failed');
    await expect(readFile(path.join(liveDir, 'manifest.json'), 'utf8')).resolves.toContain('L1000');
  });

  it('已删除会话只清理本地残留，不再创建归档', async () => {
    const { root, liveDir } = await fixture();
    const { service, putFile } = setup(root);
    (service as unknown as { deps: { sessionRepository: { findById: () => Promise<unknown> } } }).deps.sessionRepository.findById = async () => ({ id: 99, deleted: true });
    await run(service);
    expect(putFile).not.toHaveBeenCalled();
    await expect(readFile(path.join(liveDir, 'manifest.json'))).rejects.toThrow();
  });

  it('归档字节数取真实帧大小，不信任 timeline 声明', async () => {
    const { root } = await fixture();
    const { service, row } = setup(root);
    await writeFile(path.join(root, '7/99/.mao-browser/replay/L1000/timeline.ndjson'), `${JSON.stringify({ seq: 0, ts: 1000, file: 'f0.jpg', bytes: 999999 })}\n`);
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(path.join(root, '7/99/.mao-browser/replay/L1000/timeline.ndjson'), old, old);
    await run(service);
    expect(row()?.approxBytes).toBe(3);
  });

  it('重试归档合并旧 keys 清单，避免遗留旧帧对象', async () => {
    const { root } = await fixture();
    const oldKey = 'browser-replays/7/99/L1000/f999.jpg';
    const { service, putFile } = setup(root, true, [oldKey]);
    let uploaded = '';
    putFile.mockImplementation(async (_storage, _cfg, key, filePath) => {
      if (String(key).endsWith('keys.ndjson')) uploaded = await readFile(filePath, 'utf8');
    });
    await run(service);
    expect(uploaded).toContain(oldKey);
    expect(uploaded).toContain('browser-replays/7/99/L1000/f0.jpg');
  });

  it('非十进制 sessionId 的 manifest 不归档且保留本地', async () => {
    const { root, liveDir } = await fixture();
    const { service, putFile } = setup(root);
    await writeFile(path.join(liveDir, 'manifest.json'), JSON.stringify({ liveId: 'L1000', sessionId: '0x63', startedAt: 1000 }));
    const old = new Date(Date.now() - 3 * 86_400_000);
    await utimes(path.join(liveDir, 'manifest.json'), old, old);
    await run(service);
    expect(putFile).not.toHaveBeenCalled();
    await expect(readFile(path.join(liveDir, 'manifest.json'), 'utf8')).resolves.toContain('0x63');
  });
});
