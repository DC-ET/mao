import { mkdirSync, mkdtempSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BrowserReplayArchiveUnavailableError } from '../common/error-code.js';
import * as harnessLogModule from '../harness/log.js';
import { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import { ObjectStorageError, type ObjectStorageClient } from '../upload/object-storage.client.js';
import type {
  BrowserReplayArchiveListRow,
  BrowserReplayArchiveRecord,
} from './browser-replay-archive.repository.js';
import { BrowserReplayService, MAX_RUNTIME_USER_DIR_SCAN } from './browser-replay.service.js';

/** 造一场回放：<tmp>/<uid>/<sid>/.mao-browser/replay/<liveId>/{manifest.json,timeline.ndjson,f<seq>.jpg}。 */
function writeLive(root: string, opts: {
  userId: number; sessionId: number; liveId: string;
  startedAt?: number; endedAt?: number | null; frameCount?: number;
  truncated?: boolean; brokenManifest?: boolean; frames?: Array<{ seq: number; ts: number }>;
  manifestSessionId?: number | string; omitTimeline?: boolean;
}) {
  const dir = path.join(root, String(opts.userId), String(opts.sessionId), '.mao-browser', 'replay', opts.liveId);
  mkdirSync(dir, { recursive: true });
  const startedAt = opts.startedAt ?? 1000;
  const frameCount = opts.frameCount ?? 2;
  const endedAt = opts.endedAt === undefined ? startedAt + 60_000 : opts.endedAt;
  if (opts.brokenManifest) {
    writeFileSync(path.join(dir, 'manifest.json'), '{"liveId": "half-line');
  } else {
    writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      version: 1, liveId: opts.liveId, sessionId: opts.manifestSessionId ?? opts.sessionId,
      startedAt, endedAt,
      frameCount, durationMs: endedAt == null ? null : endedAt - startedAt,
      approxBytes: 12345, cliSessions: ['default'], urls: ['https://example.com'], truncated: opts.truncated ?? false,
    }));
  }
  const rows = (opts.frames ?? [{ seq: 1, ts: startedAt }, { seq: 5, ts: startedAt + 30_000 }]).slice(0, frameCount);
  if (!opts.omitTimeline) {
    writeFileSync(path.join(dir, 'timeline.ndjson'),
      rows.map((r) => JSON.stringify({ ...r, pageUrl: 'https://example.com/a', width: 1280, height: 720, bytes: 100, file: `f${r.seq}.jpg` })).join('\n') + '\n'
      + (opts.frames == null ? '{"seq": 9, "ts": half-broken-crash-line\n' : ''));
  }
  for (const r of rows) writeFileSync(path.join(dir, `f${r.seq}.jpg`), Buffer.from(`jpeg-${r.seq}`));
  return dir;
}

function serviceWith(root: string): BrowserReplayService {
  return new BrowserReplayService(RuntimeDataResolver.forTest(root, path.join(root, 'home')));
}

function archiveRow(overrides: Partial<BrowserReplayArchiveRecord> = {}): BrowserReplayArchiveRecord {
  return {
    id: 1,
    userId: 7,
    sessionId: 11,
    liveId: 'L1000',
    startedAt: 1000,
    endedAt: 2000,
    frameCount: 2,
    durationMs: 1000,
    approxBytes: 12,
    truncated: false,
    pageUrl: 'https://archive.test',
    storage: 'oss',
    bucket: 'archive-bucket',
    objectPrefix: 'browser-replays/7/11/L1000/',
    status: 'archived',
    generation: 1,
    claimToken: null,
    claimExpiresAt: null,
    attempts: 1,
    nextRetryAt: null,
    lastError: null,
    archivedAt: new Date(),
    archiveExpiresAt: new Date(Date.now() + 60_000),
    localDeletedAt: new Date(),
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

function archiveListRow(row: BrowserReplayArchiveRecord): BrowserReplayArchiveListRow {
  return { ...row, sessionTitle: '会话甲', agentId: 5, sessionUserId: 7 };
}

function archiveManifest(row: BrowserReplayArchiveRecord, sessionId: number | string = row.sessionId): string {
  return JSON.stringify({
    version: 1,
    liveId: row.liveId,
    sessionId,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    frameCount: row.frameCount,
    durationMs: row.durationMs,
    approxBytes: row.approxBytes,
    cliSessions: ['default'],
    urls: [row.pageUrl ?? ''],
    truncated: row.truncated,
  });
}

function archiveTimeline(rows: Array<{ seq: number; ts: number }>): string {
  return rows.map((row) => JSON.stringify({
    ...row,
    pageUrl: 'https://archive.test/frame',
    width: 640,
    height: 480,
    bytes: 6,
    file: `f${row.seq}.jpg`,
  })).join('\n') + '\n';
}

function archiveHarness(root: string, opts?: {
  rows?: BrowserReplayArchiveRecord[];
  runtimeUsers?: number[];
  objects?: Record<string, Buffer>;
  getObjectBuffer?: (key: string) => Promise<Buffer>;
  getReadable?: (sessionId: number, liveId: string) => BrowserReplayArchiveRecord | null;
}) {
  const rows = opts?.rows ?? [];
  const objects = opts?.objects ?? {};
  const repository = {
    findBySessionLive: vi.fn(async (sessionId: number, liveId: string) =>
      rows.find((row) => row.sessionId === sessionId && row.liveId === liveId) ?? null),
    getReadableBySessionLive: vi.fn(async (sessionId: number, liveId: string) => {
      if (opts?.getReadable != null) return opts.getReadable(sessionId, liveId);
      const row = rows.find((item) => item.sessionId === sessionId && item.liveId === liveId);
      return row?.status === 'archived' && (row.archiveExpiresAt?.getTime() ?? 0) > Date.now() ? row : null;
    }),
    listActiveRuntimeUsersBySession: vi.fn(async () => opts?.runtimeUsers ?? []),
    listForUserPage: vi.fn(async () => ({ rows: rows.map(archiveListRow), truncated: false })),
  };
  const getObjectBuffer = vi.fn(async (_storage: string, _cfg: unknown, key: string) => {
    if (opts?.getObjectBuffer != null) return opts.getObjectBuffer(key);
    const value = objects[key];
    if (value == null) throw new ObjectStorageError('missing', 'not-found', 404);
    return value;
  });
  const client = { getObjectBuffer } as unknown as ObjectStorageClient;
  const resolver = vi.fn(async () => ({
    region: 'cn-test', accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'archive-bucket',
  }));
  const service = new BrowserReplayService(
    RuntimeDataResolver.forTest(root, path.join(root, 'home')),
    repository,
    client,
    resolver,
  );
  return { service, repository, getObjectBuffer, resolver };
}

function tmpRoot(): string {
  return mkdtempSync(path.join(os.tmpdir(), 'mao-replay-svc-'));
}

describe('BrowserReplayService.listReplays', () => {
  it('按 startedAt 倒序列出全部场（含 endedAt=null 的未结算场），truncated 透传', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000', startedAt: 1000 });
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L5000', startedAt: 5000, endedAt: null, truncated: true });
    const list = await serviceWith(root).listReplays(7, 11);
    expect(list.map((s) => s.liveId)).toEqual(['L5000', 'L1000']);
    expect(list[0].endedAt).toBeNull();
    expect(list[0].truncated).toBe(true);
    expect(list[1].frameCount).toBe(2);
  });

  it('replay 目录不存在 = 从未录制，返回空列表；坏 manifest 的场跳过', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 12, liveId: 'L1000', brokenManifest: true });
    expect(await serviceWith(root).listReplays(7, 12)).toEqual([]);
    expect(await serviceWith(root).listReplays(7, 99)).toEqual([]);
  });

  it('非 L<数字> 命名的目录不进列表', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 13, liveId: 'L1000' });
    mkdirSync(path.join(root, '7', '13', '.mao-browser', 'replay', 'not-a-live'), { recursive: true });
    const list = await serviceWith(root).listReplays(7, 13);
    expect(list.map((s) => s.liveId)).toEqual(['L1000']);
  });
});

describe('BrowserReplayService.timeline', () => {
  it('返回 manifest + 容错解析的 timeline（跳过崩溃半行）', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000' });
    const tl = await serviceWith(root).timeline(7, 11, 'L1000');
    expect(tl).not.toBeNull();
    expect(tl!.manifest.liveId).toBe('L1000');
    expect(tl!.frames.map((f) => f.seq)).toEqual([1, 5]);
    expect(tl!.frames[0].file).toBe('f1.jpg');
  });

  it('liveId 非法 / 目录穿越 / manifest 缺失返回 null', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000' });
    const svc = serviceWith(root);
    expect(await svc.timeline(7, 11, '../../7')).toBeNull();
    expect(await svc.timeline(7, 11, 'L9999')).toBeNull();
    expect(await svc.timeline(7, 11, 'abc')).toBeNull();
  });
});

describe('BrowserReplayService.frameBuffer', () => {
  it('读取指定帧字节；缺失 / 非法 seq 返回 null', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000', frames: [{ seq: 1, ts: 1000 }] });
    const svc = serviceWith(root);
    expect((await svc.frameBuffer(7, 11, 'L1000', 1))?.toString()).toBe('jpeg-1');
    expect(await svc.frameBuffer(7, 11, 'L1000', 5)).toBeNull();
    expect(await svc.frameBuffer(7, 11, 'L1000', -1)).toBeNull();
    expect(await svc.frameBuffer(7, 11, 'L1000', Number.NaN)).toBeNull();
    expect(await svc.frameBuffer(7, 11, 'L9999', 1)).toBeNull();
  });
});

describe('BrowserReplayService 归属与清理联动', () => {
  it('不同用户 / 会话目录互不可见（无跨会话列举面）', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000' });
    writeLive(root, { userId: 8, sessionId: 11, liveId: 'L2000' });
    expect((await serviceWith(root).listReplays(7, 11)).map((s) => s.liveId)).toEqual(['L1000']);
    expect((await serviceWith(root).listReplays(8, 11)).map((s) => s.liveId)).toEqual(['L2000']);
  });

  it('场目录 mtime 可改写：TTL 清理按「最后写入时间」判定的前提成立', () => {
    const root = tmpRoot();
    const dir = writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000' });
    const old = new Date(Date.now() - 8 * 24 * 3600_000);
    utimesSync(dir, old, old);
    expect(statSync(dir).mtimeMs).toBeLessThan(Date.now() - 7 * 24 * 3600_000);
  });
});

describe('BrowserReplayService 归档读取（技术方案 2026-11-30 §6.2）', () => {
  it('本地优先且合并去重：本地场标 archived，归档独有场标 storage=archive', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000' });
    const localRow = archiveRow();
    const archiveOnly = archiveRow({
      id: 2,
      liveId: 'L2000',
      startedAt: 2000,
      objectPrefix: 'browser-replays/7/11/L2000/',
    });
    const { service, getObjectBuffer } = archiveHarness(root, { rows: [localRow, archiveOnly] });

    const list = await service.listReplays(7, 11);
    expect(list.map((item) => [item.liveId, item.storage, item.archived])).toEqual([
      ['L2000', 'archive', true],
      ['L1000', 'local', true],
    ]);
    const timeline = await service.timeline(7, 11, 'L1000');
    expect(timeline?.storage).toBe('local');
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('本地缺失时读取归档 manifest/timeline/frame，兼容字符串 sessionId 并逐帧校验 seq', async () => {
    const root = tmpRoot();
    const row = archiveRow();
    const prefix = row.objectPrefix;
    const { service, getObjectBuffer } = archiveHarness(root, {
      rows: [row],
      objects: {
        [`${prefix}manifest.json`]: Buffer.from(archiveManifest(row, '11')),
        [`${prefix}timeline.ndjson`]: Buffer.from(archiveTimeline([{ seq: 1, ts: 1000 }, { seq: 5, ts: 2000 }])),
        [`${prefix}f5.jpg`]: Buffer.from('archive-jpeg-5'),
      },
    });

    const timeline = await service.timeline(7, 11, 'L1000');
    expect(timeline?.storage).toBe('archive');
    expect(timeline?.manifest.sessionId).toBe(11);
    expect(timeline?.frames.map((frame) => frame.seq)).toEqual([1, 5]);
    expect((await service.frameBuffer(7, 11, 'L1000', 5))?.toString()).toBe('archive-jpeg-5');
    expect(await service.frameBuffer(7, 11, 'L1000', 9)).toBeNull();
    expect(getObjectBuffer.mock.calls.some(([, , key]) => key.endsWith('/f9.jpg'))).toBe(false);
  });

  it('归档对象 404 返回 null；网络/鉴权/5xx 映射为 ArchiveUnavailableError', async () => {
    const root = tmpRoot();
    const row = archiveRow();
    const missing = archiveHarness(root, { rows: [row] });
    expect(await missing.service.timeline(7, 11, 'L1000')).toBeNull();

    const unavailable = archiveHarness(root, {
      rows: [row],
      getObjectBuffer: async () => { throw new ObjectStorageError('forbidden', 'auth', 403); },
    });
    await expect(unavailable.service.timeline(7, 11, 'L1000'))
      .rejects.toBeInstanceOf(BrowserReplayArchiveUnavailableError);
  });

  it('归档对象 404 按 session/live 节流记录 harnessLog warn', async () => {
    const root = tmpRoot();
    const row = archiveRow({ archiveExpiresAt: new Date(2_000_000) });
    const { service } = archiveHarness(root, { rows: [row] });
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    try {
      expect(await service.timeline(7, 11, 'L1000')).toBeNull();
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('session=11 live=L1000'),
        expect.any(ObjectStorageError),
      );

      nowSpy.mockReturnValue(1_030_000);
      expect(await service.timeline(7, 11, 'L1000')).toBeNull();
      expect(logSpy).toHaveBeenCalledTimes(1);

      nowSpy.mockReturnValue(1_062_000);
      expect(await service.timeline(7, 11, 'L1000')).toBeNull();
      expect(logSpy).toHaveBeenCalledTimes(2);
    } finally {
      nowSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('归档帧 404 同样告警且重复播放不刷屏', async () => {
    const root = tmpRoot();
    const row = archiveRow();
    const prefix = row.objectPrefix;
    const { service } = archiveHarness(root, {
      rows: [row],
      objects: {
        [`${prefix}manifest.json`]: Buffer.from(archiveManifest(row)),
        [`${prefix}timeline.ndjson`]: Buffer.from(archiveTimeline([{ seq: 1, ts: 1000 }])),
      },
    });
    const logSpy = vi.spyOn(harnessLogModule, 'harnessLog').mockImplementation(() => undefined);
    try {
      expect(await service.frameBuffer(7, 11, 'L1000', 1)).toBeNull();
      expect(await service.frameBuffer(7, 11, 'L1000', 1)).toBeNull();
      expect(logSpy).toHaveBeenCalledTimes(1);
      expect(logSpy.mock.calls[0]?.[1]).toContain('key=browser-replays/7/11/L1000/f1.jpg');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('本地 timeline 在但单帧缺失时回源归档；本地已有帧仍优先', async () => {
    const root = tmpRoot();
    const dir = writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000', frames: [{ seq: 1, ts: 1000 }] });
    unlinkSync(path.join(dir, 'f1.jpg'));
    const row = archiveRow();
    const prefix = row.objectPrefix;
    const { service, getObjectBuffer } = archiveHarness(root, {
      rows: [row],
      objects: {
        [`${prefix}manifest.json`]: Buffer.from(archiveManifest(row)),
        [`${prefix}timeline.ndjson`]: Buffer.from(archiveTimeline([{ seq: 1, ts: 1000 }])),
        [`${prefix}f1.jpg`]: Buffer.from('archive-jpeg-1'),
      },
    });
    expect((await service.frameBuffer(7, 11, 'L1000', 1))?.toString()).toBe('archive-jpeg-1');

    writeFileSync(path.join(dir, 'f1.jpg'), Buffer.from('local-jpeg-1'));
    expect((await service.frameBuffer(7, 11, 'L1000', 1))?.toString()).toBe('local-jpeg-1');
    expect(getObjectBuffer.mock.calls.filter(([, , key]) => key.endsWith('/f1.jpg'))).toHaveLength(1);
  });

  it('群聊非 owner 的本地 runtime 场次按 session 枚举后可见', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 8, sessionId: 11, liveId: 'L1000' });
    const { service, repository } = archiveHarness(root, { runtimeUsers: [] });

    expect((await service.listReplays(7, 11)).map((item) => item.liveId)).toEqual(['L1000']);
    expect((await service.timeline(7, 11, 'L1000'))?.storage).toBe('local');
    expect((await service.frameBuffer(7, 11, 'L1000', 1))?.toString()).toBe('jpeg-1');
    expect(repository.listActiveRuntimeUsersBySession).toHaveBeenCalledWith(11);
  });

  it('已有归档 runtime uid 时仍枚举其它 uid，群聊本地场次不遗漏', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 9, sessionId: 11, liveId: 'L1000' });
    const row = archiveRow({ userId: 8 });
    const { service } = archiveHarness(root, { rows: [row], runtimeUsers: [8] });

    const list = await service.listReplays(7, 11);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ liveId: 'L1000', storage: 'local', archived: true });
    expect((await service.timeline(7, 11, 'L1000'))?.storage).toBe('local');
    expect((await service.frameBuffer(7, 11, 'L1000', 1))?.toString()).toBe('jpeg-1');
  });

  it('群聊本地 runtime 身份枚举有硬上限，上限外目录不可见', async () => {
    const root = tmpRoot();
    const userRoot = path.join(root, '7');
    mkdirSync(userRoot, { recursive: true });
    for (let i = 1; i <= MAX_RUNTIME_USER_DIR_SCAN; i += 1) {
      mkdirSync(path.join(root, String(i).padStart(8, '0')), { recursive: true });
    }
    writeLive(root, { userId: 99_999_999, sessionId: 11, liveId: 'L1000' });
    const { service } = archiveHarness(root, { runtimeUsers: [] });
    expect(await service.timeline(7, 11, 'L1000')).toBeNull();
  }, 30_000);

  it('timeline 缓存命中前仍查 DB；删除/过期后不返回缓存，精准失效后重新拉取', async () => {
    const root = tmpRoot();
    const row = archiveRow();
    const prefix = row.objectPrefix;
    let current: BrowserReplayArchiveRecord | null = row;
    const { service, repository, getObjectBuffer } = archiveHarness(root, {
      getReadable: () => current,
      objects: {
        [`${prefix}manifest.json`]: Buffer.from(archiveManifest(row)),
        [`${prefix}timeline.ndjson`]: Buffer.from(archiveTimeline([{ seq: 1, ts: 1000 }])),
      },
    });

    expect(await service.timeline(7, 11, 'L1000')).not.toBeNull();
    expect(await service.timeline(7, 11, 'L1000')).not.toBeNull();
    expect(repository.getReadableBySessionLive).toHaveBeenCalledTimes(2);
    expect(getObjectBuffer).toHaveBeenCalledTimes(2); // manifest + timeline，第二次命中缓存

    current = null;
    expect(await service.timeline(7, 11, 'L1000')).toBeNull();
    expect(getObjectBuffer).toHaveBeenCalledTimes(2);

    current = row;
    service.invalidateSessionTimelines(11);
    expect(await service.timeline(7, 11, 'L1000')).not.toBeNull();
    expect(getObjectBuffer).toHaveBeenCalledTimes(4);
  });

  it('零帧归档返回有效空 timeline；manifest/liveId/sessionId 不匹配按不存在', async () => {
    const root = tmpRoot();
    const row = archiveRow({ frameCount: 0, endedAt: null, durationMs: null });
    const prefix = row.objectPrefix;
    const empty = archiveHarness(root, {
      rows: [row],
      objects: {
        [`${prefix}manifest.json`]: Buffer.from(archiveManifest(row)),
        [`${prefix}timeline.ndjson`]: Buffer.alloc(0),
      },
    });
    const timeline = await empty.service.timeline(7, 11, 'L1000');
    expect(timeline).not.toBeNull();
    expect(timeline?.frames).toEqual([]);

    const wrongSession = archiveHarness(root, {
      rows: [row],
      objects: {
        [`${prefix}manifest.json`]: Buffer.from(archiveManifest(row, '12')),
        [`${prefix}timeline.ndjson`]: Buffer.alloc(0),
      },
    });
    expect(await wrongSession.service.timeline(7, 11, 'L1000')).toBeNull();
  });

  it('pending/deleting/已过期归档不参与列表与读取', async () => {
    const root = tmpRoot();
    const rows = [
      archiveRow({ id: 1, liveId: 'L1000', status: 'pending' }),
      archiveRow({ id: 2, liveId: 'L2000', status: 'deleting' }),
      archiveRow({ id: 3, liveId: 'L3000', archiveExpiresAt: new Date(Date.now() - 1) }),
    ];
    const { service, getObjectBuffer } = archiveHarness(root, { rows });
    expect(await service.listReplays(7, 11)).toEqual([]);
    expect(await service.timeline(7, 11, 'L1000')).toBeNull();
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });

  it('本地 manifest 的真实字符串 sessionId 可等价读取', async () => {
    const root = tmpRoot();
    writeLive(root, { userId: 7, sessionId: 11, liveId: 'L1000', manifestSessionId: '11' });
    const timeline = await serviceWith(root).timeline(7, 11, 'L1000');
    expect(timeline?.manifest.sessionId).toBe(11);
  });

  it('liveId/seq 白名单在访问归档前拒绝', async () => {
    const root = tmpRoot();
    const { service, repository, getObjectBuffer } = archiveHarness(root, { rows: [archiveRow()] });
    expect(await service.timeline(7, 11, '../L1000')).toBeNull();
    expect(await service.frameBuffer(7, 11, 'L1000', -1)).toBeNull();
    expect(await service.frameBuffer(7, 11, 'L1000', 1.5)).toBeNull();
    expect(repository.getReadableBySessionLive).not.toHaveBeenCalled();
    expect(getObjectBuffer).not.toHaveBeenCalled();
  });
});
