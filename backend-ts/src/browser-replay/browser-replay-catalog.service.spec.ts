import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ReplayManifest } from '@mao/contracts';
import { ErrorCode } from '../common/error-code.js';
import { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { Session } from '../session/types.js';
import { BrowserReplayService } from './browser-replay.service.js';
import { BrowserReplayCatalogService, type BrowserReplayCatalogDeps } from './browser-replay-catalog.service.js';
import type { BrowserReplayArchiveListRow, BrowserReplayArchiveRecord } from './browser-replay-archive.repository.js';

const OWNER = 7;
const OTHER = 8;

/** 进程本地时区解析：catalog 的窗口换算同口径（生产由 config/process-timezone.ts 固定 Asia/Shanghai）。 */
function ts(local: string): number {
  return new Date(local.replace(' ', 'T')).getTime();
}

/** liveId = L<startedAt 毫秒>（sidecar 分配规则，目录名必须匹配 /^L\d+$/）。 */
function liveId(local: string): string {
  return `L${ts(local)}`;
}

const WINDOW = { dateFrom: '2026-11-10', dateTo: '2026-11-12' };

function writeLive(
  root: string,
  userId: number,
  sessionId: number,
  liveId: string,
  overrides: Partial<ReplayManifest> = {},
): void {
  const dir = path.join(root, String(userId), String(sessionId), '.mao-browser', 'replay', liveId);
  mkdirSync(dir, { recursive: true });
  const manifest: ReplayManifest = {
    version: 1,
    liveId,
    sessionId,
    startedAt: Number(liveId.slice(1)),
    endedAt: Number(liveId.slice(1)) + 60_000,
    frameCount: 3,
    durationMs: 60_000,
    approxBytes: 1024,
    cliSessions: ['default'],
    urls: ['https://example.test/page'],
    truncated: false,
    ...overrides,
  };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
}

function fakeSessions(rows: Array<{ id: number; userId: number; agentId: number; title: string | null }>): Session[] {
  return rows.map((row) => ({ ...row, executionMode: 'CLOUD' }) as unknown as Session);
}

function archiveRow(overrides: Partial<BrowserReplayArchiveRecord> = {}): BrowserReplayArchiveRecord {
  return {
    id: 1,
    userId: OTHER,
    sessionId: 101,
    liveId: liveId('2026-11-11 12:00:00'),
    startedAt: ts('2026-11-11 12:00:00'),
    endedAt: ts('2026-11-11 12:01:00'),
    frameCount: 3,
    durationMs: 60_000,
    approxBytes: 2048,
    truncated: false,
    pageUrl: 'https://archive.test/page',
    storage: 'oss',
    bucket: 'archive-bucket',
    objectPrefix: `browser-replays/${OTHER}/101/${liveId('2026-11-11 12:00:00')}/`,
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

function archiveListRow(row: BrowserReplayArchiveRecord, sessionUserId = OWNER): BrowserReplayArchiveListRow {
  return { ...row, sessionTitle: `会话 ${row.sessionId}`, agentId: 5, sessionUserId };
}

interface Harness {
  service: BrowserReplayCatalogService;
  candidateFilter: () => unknown[];
  getSessionsByIds: ReturnType<typeof vi.fn>;
  listForUserPage: ReturnType<typeof vi.fn>;
  listForAdminPage: ReturnType<typeof vi.fn>;
}

function harness(root: string, opts?: {
  sessions?: Array<{ id: number; userId: number; agentId: number; title: string | null }>;
  manifestReadCap?: number;
  archiveRows?: BrowserReplayArchiveListRow[];
  archiveTruncated?: boolean;
}): Harness {
  const sessions = opts?.sessions ?? [
    { id: 101, userId: OWNER, agentId: 5, title: '会话甲' },
    { id: 102, userId: OWNER, agentId: 6, title: null },
  ];
  const candidateFilter: unknown[] = [];
  const getSessionsByIds = vi.fn(async (ids: number[]) =>
    fakeSessions(sessions).filter((s) => ids.includes(s.id as number)));
  const archiveRows = opts?.archiveRows ?? [];
  const listForUserPage = vi.fn(async () => ({ rows: archiveRows, truncated: opts?.archiveTruncated === true }));
  const listForAdminPage = vi.fn(async () => ({ rows: archiveRows, truncated: opts?.archiveTruncated === true }));
  const deps: BrowserReplayCatalogDeps = {
    runtimeResolver: RuntimeDataResolver.forTest(root, path.join(root, 'home')),
    replayService: new BrowserReplayService(RuntimeDataResolver.forTest(root, path.join(root, 'home'))),
    sessionService: { getSessionsByIds },
    sessionRepository: {
      selectReplayCandidateSessions: vi.fn(async (filter: unknown) => {
        candidateFilter.push(filter);
        // 只回放 filter 里选中的会话（模拟 DB 的 CLOUD + 时间窗 + 筛选）
        const f = filter as { userId?: number | null; sessionId?: number | null };
        return sessions
          .filter((s) => (f.userId == null || s.userId === f.userId))
          .filter((s) => (f.sessionId == null || s.id === f.sessionId))
          .map((s) => ({ id: s.id, userId: s.userId, agentId: s.agentId, title: s.title }));
      }),
    },
    userLookup: { findByIds: async (ids: number[]) => ids.map((id) => ({ id, username: `user${id}` })) },
    agentLookup: { findByIds: async (ids: number[]) => ids.map((id) => ({ id, name: `agent${id}` })) },
    archiveRepository: { listForUserPage, listForAdminPage },
    ...(opts?.manifestReadCap != null ? { manifestReadCap: opts.manifestReadCap } : {}),
  };
  return {
    service: new BrowserReplayCatalogService(deps),
    candidateFilter: () => candidateFilter,
    getSessionsByIds,
    listForUserPage,
    listForAdminPage,
  };
}

/** 造一轮典型数据：会话 101 三场（结算/截断/未结算）+ 窗外一场 + 损坏目录；会话 102 一场；他人 201 一场。 */
function seed(root: string): void {
  writeLive(root, OWNER, 101, liveId('2026-11-11 09:00:00'));
  writeLive(root, OWNER, 101, liveId('2026-11-11 10:00:00'), { truncated: true, urls: ['https://truncated.test'] });
  writeLive(root, OWNER, 101, liveId('2026-11-12 23:30:00'), { endedAt: null, durationMs: null });
  // 窗外场（liveId 时间戳预过滤就应排除，不读 manifest）
  writeLive(root, OWNER, 101, liveId('2026-11-01 09:00:00'));
  // liveId 在窗内但 manifest.startedAt 在窗外：二次精确校验排除
  writeLive(root, OWNER, 101, liveId('2026-11-11 09:30:00'), { startedAt: ts('2026-11-01 09:30:00') });
  // 非 L\d+ 目录名 + liveId 不匹配 + 坏 JSON：容错跳过
  const badRoot = path.join(root, String(OWNER), '101', '.mao-browser', 'replay');
  mkdirSync(path.join(badRoot, 'not-a-live'), { recursive: true });
  writeLive(root, OWNER, 101, liveId('2026-11-11 11:00:00'), { liveId: 'Lmismatch' } as Partial<ReplayManifest>);
  mkdirSync(path.join(badRoot, liveId('2026-11-11 11:30:00')), { recursive: true });
  writeFileSync(path.join(badRoot, liveId('2026-11-11 11:30:00'), 'manifest.json'), '{ broken json');
  writeLive(root, OWNER, 102, liveId('2026-11-11 08:00:00'));
  writeLive(root, OTHER, 201, liveId('2026-11-11 09:00:00'));
}

describe('BrowserReplayCatalogService（跨会话回放列表聚合，方案 2026-11-27 §4.3）', () => {
  it('owner 列表：时间窗双重过滤 + 倒序 + 未结算/截断场 + 元数据补齐', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-'));
    seed(root);
    const { service } = harness(root);

    const result = await service.listForUser(OWNER, WINDOW, 1, 20);

    expect(result.total).toBe(4);
    expect(result.records.map((r) => r.liveId)).toEqual([
      liveId('2026-11-12 23:30:00'),
      liveId('2026-11-11 10:00:00'),
      liveId('2026-11-11 09:00:00'),
      liveId('2026-11-11 08:00:00'),
    ]);
    // 他人目录不可见
    expect(result.records.every((r) => r.sessionId !== 201)).toBe(true);
    const unsettled = result.records[0]!;
    expect(unsettled.sessionId).toBe(101);
    expect(unsettled.endedAt).toBeNull();
    expect(unsettled.durationMs).toBeNull();
    // 会话 102 无标题（排在最末）
    expect(result.records[3]!.sessionTitle).toBeNull();
    const truncated = result.records[1]!;
    expect(truncated.truncated).toBe(true);
    expect(truncated.pageUrl).toBe('https://truncated.test');
    const settled = result.records[2]!;
    expect(settled.sessionId).toBe(101);
    expect(settled.sessionTitle).toBe('会话甲');
    expect(settled.agentName).toBe('agent5');
    expect(settled.executionMode).toBe('CLOUD');
    expect(settled.pageUrl).toBe('https://example.test/page');
    expect(settled.frameCount).toBe(3);
    expect(settled.approxBytes).toBe(1024);
    // owner 列表不带 userId/username（仅 admin）
    expect('userId' in settled).toBe(false);
  });

  it('窗外场（liveId 预过滤）与 manifest.startedAt 越界场均不出现', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-win-'));
    seed(root);
    const { service } = harness(root);
    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.records.map((r) => r.liveId)).not.toContain(liveId('2026-11-01 09:00:00'));
    expect(result.records.map((r) => r.liveId)).not.toContain(liveId('2026-11-11 09:30:00'));
  });

  it('分页：size/page 切分与 total 一致', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-page-'));
    seed(root);
    const { service } = harness(root);
    const first = await service.listForUser(OWNER, WINDOW, 1, 2);
    const second = await service.listForUser(OWNER, WINDOW, 2, 2);
    expect(first.records).toHaveLength(2);
    expect(first.total).toBe(4);
    expect(second.records).toHaveLength(2);
    expect(first.records.map((r) => r.liveId)).not.toEqual(second.records.map((r) => r.liveId));
  });

  it('孤儿会话（runtime 有目录但 DB 无会话）被过滤且不占 total', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-orphan-'));
    seed(root);
    // 会话 103 有录制目录，但 sessions 元数据里没有它
    writeLive(root, OWNER, 103, liveId('2026-11-11 12:00:00'));
    const { service } = harness(root, {
      sessions: [
        { id: 101, userId: OWNER, agentId: 5, title: '会话甲' },
        { id: 102, userId: OWNER, agentId: 6, title: null },
      ],
    });
    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.total).toBe(4);
    expect(result.records.some((r) => r.sessionId === 103)).toBe(false);
  });

  it('owner 列表按 user_id 收敛：群聊产物落在发言者 runtime 目录也不可见（方案 §7 越权枚举）', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-group-'));
    seed(root);
    // 群聊会话 301 归属 OTHER，但其运行期产物按「发言者运行身份」落在 OWNER 目录下
    writeLive(root, OWNER, 301, liveId('2026-11-11 13:00:00'));
    const { service } = harness(root, {
      sessions: [
        { id: 101, userId: OWNER, agentId: 5, title: '会话甲' },
        { id: 102, userId: OWNER, agentId: 6, title: null },
        { id: 301, userId: OTHER, agentId: 7, title: '群聊会话' },
      ],
    });
    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.total).toBe(4); // 301 不计入 total
    expect(result.records.some((r) => r.sessionId === 301)).toBe(false);
  });

  it('30s 结果缓存命中；refresh=1 重扫并回写缓存（刷新对后续读生效）', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-cache-'));
    seed(root);
    const { service, getSessionsByIds } = harness(root);

    await service.listForUser(OWNER, WINDOW, 1, 20);
    await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(getSessionsByIds).toHaveBeenCalledTimes(1); // 第二次命中缓存，未重新扫描

    await service.listForUser(OWNER, WINDOW, 1, 20, true);
    expect(getSessionsByIds).toHaveBeenCalledTimes(2);
    // refresh 也回写（审计 2026-11-28 问题 37）：刷新后的普通读必须吃到新结果
    // ——此前 refresh 只跳过读取不回写，翻页回来 / 别的标签页仍吃 30s 内的旧缓存
    await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(getSessionsByIds).toHaveBeenCalledTimes(2);

    // 不同分页是不同缓存 key
    await service.listForUser(OWNER, WINDOW, 2, 20);
    expect(getSessionsByIds).toHaveBeenCalledTimes(3);
  });

  it('manifest 读取超上限：返回截断标记而不是拖死接口', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-cap-'));
    seed(root);
    const { service } = harness(root, { manifestReadCap: 2 });
    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.truncatedCandidates).toBe(true);
    expect(result.records.length).toBeLessThan(4);
  });

  it('admin 列表：DB 候选筛选条件下传 + username/agentName 补齐 + 非候选目录不扫', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-admin-'));
    seed(root);
    const { service, candidateFilter } = harness(root);

    const result = await service.listForAdmin(
      { userId: OWNER, agentId: 5, sessionId: 101, keyword: '会话', ...WINDOW },
      1,
      20,
    );

    // 候选查询收到转换后的筛选条件（时间窗为 Shanghai 墙钟字符串，manifest 侧再精确过滤）
    const filter = candidateFilter()[0] as {
      userId: number; agentId: number; sessionId: number; keyword: string;
      activityFrom: string; activityToExclusive: string;
    };
    expect(filter.userId).toBe(OWNER);
    expect(filter.agentId).toBe(5);
    expect(filter.sessionId).toBe(101);
    expect(filter.keyword).toBe('会话');
    expect(filter.activityFrom).toBe('2026-11-10 00:00:00');
    expect(filter.activityToExclusive).toBe('2026-11-13 00:00:00');

    expect(result.records).toHaveLength(3); // 只含候选会话 101 的三场（11-12/11-11x2）
    expect(result.records.every((r) => r.sessionId === 101)).toBe(true);
    expect(result.records[0]!.userId).toBe(OWNER);
    expect(result.records[0]!.username).toBe('user7');
    expect(result.records[0]!.agentName).toBe('agent5');
  });

  it('admin 候选会话触顶（5000）返回 truncatedCandidates', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-cap5k-'));
    seed(root);
    const sessions = Array.from({ length: 5000 }, (_, i) => ({
      id: 1000 + i, userId: OWNER, agentId: 5, title: `s${i}`,
    }));
    const { service } = harness(root, { sessions });
    const result = await service.listForAdmin(WINDOW, 1, 20);
    expect(result.truncatedCandidates).toBe(true);
  });

  it('非法时间范围 → PARAM_INVALID 业务错误', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-badrange-'));
    seed(root);
    const { service } = harness(root);
    await expect(service.listForUser(OWNER, { range: '3H' }, 1, 20)).rejects.toMatchObject({
      name: 'BusinessException',
      code: ErrorCode.PARAM_INVALID.code,
    });
  });

  it('本地 + 归档合并去重：本地元数据优先，归档独有场次统一排序分页', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-merge-'));
    seed(root);
    const duplicate = archiveListRow(archiveRow({
      liveId: liveId('2026-11-11 09:00:00'),
      startedAt: ts('2026-11-11 09:00:00'),
      approxBytes: 9999,
      pageUrl: 'https://archive.test/duplicate',
    }));
    const archiveOnly = archiveListRow(archiveRow({
      id: 2,
      liveId: liveId('2026-11-11 12:00:00'),
      startedAt: ts('2026-11-11 12:00:00'),
    }));
    const { service, listForUserPage } = harness(root, { archiveRows: [duplicate, archiveOnly] });

    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.total).toBe(5); // 本地 4 + 归档独有 1；同键不重复
    expect(result.records.map((row) => row.liveId)).toEqual([
      liveId('2026-11-12 23:30:00'),
      liveId('2026-11-11 12:00:00'),
      liveId('2026-11-11 10:00:00'),
      liveId('2026-11-11 09:00:00'),
      liveId('2026-11-11 08:00:00'),
    ]);
    const localDuplicate = result.records.find((row) => row.liveId === liveId('2026-11-11 09:00:00'))!;
    expect(localDuplicate).toMatchObject({ storage: 'local', archived: true, approxBytes: 1024 });
    expect(localDuplicate.pageUrl).toBe('https://example.test/page');
    const cold = result.records.find((row) => row.liveId === liveId('2026-11-11 12:00:00'))!;
    expect(cold).toMatchObject({ storage: 'archive', archived: true, executionMode: 'CLOUD' });
    expect('userId' in cold).toBe(false); // owner 列表不泄漏 runtime 写入身份
    expect(listForUserPage).toHaveBeenCalledWith(OWNER, WINDOW, ts('2026-11-10 00:00:00'), ts('2026-11-13 00:00:00'), 2001);
  });

  it('owner 归档按会话归属者收敛；孤儿与不可读归档不占位', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-archive-owner-'));
    const visible = archiveListRow(archiveRow({ userId: OTHER, sessionUserId: OWNER }));
    const orphan = archiveListRow(archiveRow({ id: 2, sessionId: 999, sessionUserId: OWNER }));
    const pending = archiveListRow(archiveRow({ id: 3, liveId: 'L3000', status: 'pending' }));
    const deleting = archiveListRow(archiveRow({ id: 4, liveId: 'L4000', status: 'deleting' }));
    const expired = archiveListRow(archiveRow({ id: 5, liveId: 'L5000', archiveExpiresAt: new Date(Date.now() - 1) }));
    const { service } = harness(root, { archiveRows: [visible, orphan, pending, deleting, expired] });

    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.total).toBe(1);
    expect(result.records[0]).toMatchObject({ sessionId: 101, storage: 'archive', archived: true });
  });

  it('admin 归档独立查询并下推全部筛选，归档截断标记合并返回', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-archive-admin-'));
    const row = archiveListRow(archiveRow({ sessionId: 102, sessionUserId: OTHER }));
    const { service, listForAdminPage } = harness(root, {
      sessions: [{ id: 102, userId: OTHER, agentId: 5, title: '归档会话' }],
      archiveRows: [row],
      archiveTruncated: true,
    });
    const filters = { userId: OTHER, agentId: 5, sessionId: 102, keyword: '归档', ...WINDOW };
    const result = await service.listForAdmin(filters, 1, 20);

    expect(result.total).toBe(1);
    expect(result.truncatedCandidates).toBe(true);
    expect(result.records[0]).toMatchObject({
      sessionId: 102,
      storage: 'archive',
      archived: true,
      userId: OTHER,
      username: 'user8',
    });
    expect(listForAdminPage).toHaveBeenCalledWith(filters, ts('2026-11-10 00:00:00'), ts('2026-11-13 00:00:00'), 2001);
  });

  it('零帧归档场次仍是有效列表项', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-archive-empty-'));
    const row = archiveListRow(archiveRow({ frameCount: 0, endedAt: null, durationMs: null }));
    const { service } = harness(root, { archiveRows: [row] });
    const result = await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(result.total).toBe(1);
    expect(result.records[0]).toMatchObject({ frameCount: 0, endedAt: null, storage: 'archive' });
  });

  it('列表缓存按 session 精准失效，不影响其它会话缓存', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'mao-replay-catalog-invalidate-'));
    seed(root);
    const { service, getSessionsByIds } = harness(root);
    await service.listForUser(OWNER, WINDOW, 1, 20);
    service.invalidateSession(999);
    await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(getSessionsByIds).toHaveBeenCalledTimes(1);
    service.invalidateSession(101);
    await service.listForUser(OWNER, WINDOW, 1, 20);
    expect(getSessionsByIds).toHaveBeenCalledTimes(2);
  });
});
