import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { whereFilter, type SqlRow } from '../testing/sql-where.js';
import { SessionService, buildSnippet } from './session.service.js';
import { CLOUD_TEMP } from './util/session-group-key.js';
import type { FileChangeRepository, MessageRepository, SessionRepository } from './session.repository.js';
import type { AgentLookup, LlmModelLookup, Message, Session, UserCommandLookup } from './types.js';
import type { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { EnvironmentInfoProvider } from '../harness/core/environment-info.js';
import type { GitOperationService } from './git-operation.service.js';
import type { SessionCompactionService } from './session-compaction.service.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';
import type { SearchConcurrencyLimiter } from './search-concurrency-limiter.js';
import type { SessionSearchRuntimeLimits } from './message-search.js';
import { DEFAULT_SESSION_SEARCH_LIMITS } from './message-search.js';

function session(id: number, title: string, sessionType: string, agentId: number | null, updatedAt: string): Session {
  return { id, userId: 7, title, sessionType, agentId, updatedAt, phase: 'COMPLETED' };
}

function message(id: number, sessionId: number, content: string | null): Message {
  return { id, sessionId, role: 'USER', content };
}

function makeService(options: {
  cleanupRuntimeDir?: (userId: number, sessionId: number) => void;
  stopSessionBrowserLive?: (sessionId: number) => void;
  onSessionDeleted?: (sessionId: number) => Promise<void> | void;
  searchLimiter?: SearchConcurrencyLimiter;
  workspaceRoot?: string;
  searchLimits?: () => Promise<SessionSearchRuntimeLimits>;
} = {}) {
  const txDb = {
    insert: vi.fn(async (table: string, data: Record<string, unknown>) => {
      if (table === 'session') return 99;
      if (table === 'message') {
        data.id = ++txMessageId;
        return data.id;
      }
      return 299;
    }),
    queryOne: vi.fn(async (sql: string) => {
      if (sql.includes('FROM `session`')) {
        return vi.mocked(sessionRepo.findById).getMockImplementation()?.(20) ?? null;
      }
      return null;
    }),
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM `message`')) {
        return [
          { id: 1, sessionId: 20, role: 'USER', content: '检查一下' },
          { id: 2, sessionId: 20, role: 'ASSISTANT', content: '完成' },
        ];
      }
      if (sql.includes('FROM `session`')) return vi.mocked(sessionRepo.list).getMockImplementation()?.(sql, [], '') ?? [];
      if (sql.includes('message_file_change')) return [];
      if (sql.includes('session_todo')) return [];
      return [];
    }),
    execute: vi.fn(async () => ({ affectedRows: 1 })),
    insertMany: vi.fn(async () => undefined),
  };
  let txMessageId = 199;
  const sessionRepo = {
    findById: vi.fn(),
    updateById: vi.fn(),
    updateWhere: vi.fn(),
    updateFields: vi.fn(async () => 1),
    markPhaseIfIn: vi.fn(async () => 0),
    pageSessionsByFilter: vi.fn(),
    count: vi.fn(async () => 0),
    selectUserSearchCandidates: vi.fn(async () => ({ ids: [] as number[], limitReached: false })),
    selectContentMatchedSessions: vi.fn(async () => []),
    selectContentMatchesWithSnippet: vi.fn(async () => []),
    selectSessionIds: vi.fn(async () => [] as number[]),
    selectByIds: vi.fn(async () => []),
    selectPage: vi.fn(async () => ({ records: [], total: 0 })),
    list: vi.fn(),
    listDescendantSideTasks: vi.fn(async () => []),
    listDescendantSideTasksByRoots: vi.fn(async () => new Map<number, Session[]>()),
    insert: vi.fn(async (s: Session) => { s.id = 99; return 99; }),
    claimTargetDevice: vi.fn(async () => 1),
    lockActiveSessionById: vi.fn(),
    logicalDelete: vi.fn(),
    transaction: vi.fn(async (fn: (db: unknown) => Promise<unknown>) => {
      txMessageId = 199;
      return fn(txDb);
    }),
  } as unknown as SessionRepository;
  const messageRepo = {
    selectUserSearchHits: vi.fn(async () => []),
    selectSessionIdsByContentLike: vi.fn(async () => []),
    selectRoundStartForMessage: vi.fn(async () => null),
    selectNextUserMessageId: vi.fn(async () => null),
    hasMessageBefore: vi.fn(async () => false),
    selectUserStarts: vi.fn(async () => []),
    selectUserStartsAfter: vi.fn(async () => []),
    selectRange: vi.fn(async () => []),
    selectFirstMatchingMessages: vi.fn(async () => []),
    listBySession: vi.fn(async () => []),
    insert: vi.fn(async (m: Message) => { m.id = 199; return 199; }),
    logicalDeleteBySession: vi.fn(),
    findById: vi.fn(),
    logicalDeleteAfter: vi.fn(),
    updateById: vi.fn(),
    selectLastUserMessage: vi.fn(),
    selectLatestUserMessagePreviews: vi.fn(async () => []),
    selectRecentUserMessages: vi.fn(async () => []),
    selectValidBoundaryMessage: vi.fn(),
    selectLatestAssistantMessage: vi.fn(async () => null),
    selectLatestAssistantMessages: vi.fn(async () => []),
  } as unknown as MessageRepository;
  const agentLookup = {
    findById: vi.fn(async () => null),
    findByIds: vi.fn().mockResolvedValue([]),
  } as unknown as AgentLookup;
  const modelLookup = {
    findById: vi.fn(async () => null),
    findByIds: vi.fn(async () => []),
    findDefault: vi.fn(async () => null),
  } as unknown as LlmModelLookup;
  const fileChangeRepo = {
    listBySession: vi.fn(async () => []),
    insert: vi.fn(),
  } as unknown as FileChangeRepository;
  const sessionCompactionService = { deleteBySessionId: vi.fn() } as unknown as SessionCompactionService;
  const sessionCompactionEventService = { deleteBySessionId: vi.fn() } as unknown as SessionCompactionEventService;
  const pathSandbox = {
    getWorkspaceRoot: () => options.workspaceRoot ?? '/opt/mao-data/workspace',
  } as unknown as PathSandbox;
  const service = new SessionService(
    sessionRepo,
    messageRepo,
    fileChangeRepo,
    agentLookup,
    modelLookup,
    pathSandbox,
    { detect: vi.fn(async () => ({ isGit: false, platform: 'linux', shell: '/bin/bash', osVersion: 'Linux' })) } as unknown as EnvironmentInfoProvider,
    {} as UserCommandLookup,
    {} as GitOperationService,
    sessionCompactionService,
    sessionCompactionEventService,
    undefined,
    options.cleanupRuntimeDir,
    options.stopSessionBrowserLive,
    undefined,
    options.onSessionDeleted,
    undefined,
    undefined,
    undefined,
    options.searchLimiter,
    options.searchLimits,
  );
  return { service, sessionRepo, messageRepo, fileChangeRepo, agentLookup, modelLookup, txDb, sessionCompactionService, sessionCompactionEventService };
}

describe('SessionService archive', () => {
  it('unarchiveSessionSetsStatusActive', async () => {
    const { service, sessionRepo } = makeService();
    const s: Session = { id: 10, userId: 7, status: 'ARCHIVED' };
    vi.mocked(sessionRepo.findById).mockResolvedValue(s);
    await service.unarchiveSession(10);
    expect(sessionRepo.updateFields).toHaveBeenCalledWith(10, { status: 'ACTIVE' });
    expect(sessionRepo.updateById).not.toHaveBeenCalled();
  });

  it('unarchiveSessionThrowsWhenNotFound', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue(null);
    await expect(service.unarchiveSession(99)).rejects.toBeInstanceOf(BusinessException);
  });

  it('restoreRunningAfterApprovalIssuesConditionalUpdateAndReturnsTrue', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.updateWhere).mockResolvedValue(1);
    expect(await service.restoreRunningAfterApproval(10)).toBe(true);
  });

  it('restoreRunningAfterApprovalReturnsFalseWhenConditionalUpdateMisses', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.updateWhere).mockResolvedValue(0);
    expect(await service.restoreRunningAfterApproval(10)).toBe(false);
  });

  it('markPhaseIfInDelegatesTheConditionalUpdateAndReportsWhetherItTookEffect', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.markPhaseIfIn).mockResolvedValue(1);
    await expect(service.markPhaseIfIn(10, 'RUNNING', ['CANCELLED'])).resolves.toBe(true);
    expect(sessionRepo.markPhaseIfIn).toHaveBeenCalledWith(10, 'RUNNING', ['CANCELLED']);

    // 入口相位已被执行线程推进到终态：CAS 未命中，调用方不得覆盖
    vi.mocked(sessionRepo.markPhaseIfIn).mockResolvedValue(0);
    await expect(service.markPhaseIfIn(10, 'RUNNING', ['CANCELLED'])).resolves.toBe(false);
  });

  it('listDescendantSideTaskSessionsDelegatesToRepoWithUserId', async () => {
    const { service, sessionRepo } = makeService();
    const side: Session = { id: 20, userId: 7, parentSessionId: 10, sessionType: 'SIDE_TASK' };
    vi.mocked(sessionRepo.listDescendantSideTasks).mockResolvedValue([side]);
    const sides = await service.listDescendantSideTaskSessions(10, 7);
    expect(sides).toHaveLength(1);
    expect(sides[0].parentSessionId).toBe(10);
    expect(sessionRepo.listDescendantSideTasks).toHaveBeenCalledWith(10, 7);
  });

  it('listDescendantSideTaskSessionsByRootsReturnsPerRootGroups', async () => {
    const { service, sessionRepo } = makeService();
    const side: Session = { id: 20, userId: 7, parentSessionId: 10, sessionType: 'SIDE_TASK' };
    vi.mocked(sessionRepo.listDescendantSideTasksByRoots).mockResolvedValue(new Map([[10, [side]]]));
    const result = await service.listDescendantSideTaskSessionsByRoots([10, 11]);
    expect(result.get(10)).toHaveLength(1);
    expect(result.has(11)).toBe(false);
    expect(sessionRepo.listDescendantSideTasksByRoots).toHaveBeenCalledWith([10, 11]);
  });

  it('listLastUserMessagePreviews prefers the later own side-task message', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestUserMessagePreviews).mockResolvedValue([
      { sessionId: 10, messageId: 3, content: '补齐 需要我提供什么信息吗？', createdAt: '2026-12-17 09:00:00', sourceSessionId: null },
      { sessionId: 20, messageId: 9, content: '发布', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
      { sessionId: 21, messageId: 8, content: '更早的边路', createdAt: '2026-12-17 08:00:00', sourceSessionId: null },
    ]);
    const map = await service.listLastUserMessagePreviews([10], new Map([
      [10, [{ id: 20, sessionType: 'SIDE_TASK' }, { id: 21, sessionType: 'SIDE_TASK' }]],
    ]));
    expect(map.get(10)).toBe('发布');
    expect(messageRepo.selectLatestUserMessagePreviews).toHaveBeenCalledWith([10, 20, 21]);
  });

  it('listLastUserMessagePreviews keeps the main message when it is newer', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestUserMessagePreviews).mockResolvedValue([
      { sessionId: 10, messageId: 12, content: '主会话后问的', createdAt: '2026-12-17 10:00:00', sourceSessionId: null },
      { sessionId: 20, messageId: 9, content: '发布', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
    ]);
    const map = await service.listLastUserMessagePreviews([10], new Map([
      [10, [{ id: 20, sessionType: 'SIDE_TASK' }]],
    ]));
    expect(map.get(10)).toBe('主会话后问的');
  });

  it('listLastUserMessagePreviews ignores fork copies and same-second ties go to the higher id', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestUserMessagePreviews).mockResolvedValueOnce([
      { sessionId: 10, messageId: 3, content: '主会话问题', createdAt: '2026-12-17 09:00:00', sourceSessionId: null },
      { sessionId: 20, messageId: 30, content: '复制来的旧问题', createdAt: '2026-12-17 11:00:00', sourceSessionId: 10 },
    ]);
    const copied = await service.listLastUserMessagePreviews([10], new Map([
      [10, [{ id: 20, sessionType: 'SIDE_TASK' }]],
    ]));
    expect(copied.get(10)).toBe('主会话问题');

    vi.mocked(messageRepo.selectLatestUserMessagePreviews).mockResolvedValueOnce([
      { sessionId: 10, messageId: 4, content: '主会话', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
      { sessionId: 20, messageId: 5, content: '边路同一秒', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
    ]);
    const tied = await service.listLastUserMessagePreviews([10], new Map([
      [10, [{ id: 20, sessionType: 'SIDE_TASK' }]],
    ]));
    expect(tied.get(10)).toBe('边路同一秒');
  });

  it('listLastUserMessagePreviews keeps promoted main history even when the copy is marked with a source', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestUserMessagePreviews).mockResolvedValue([
      { sessionId: 10, messageId: 40, content: '提升上来的用户消息', createdAt: '2026-12-17 11:00:00', sourceSessionId: 99 },
      { sessionId: 20, messageId: 9, content: '发布', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
    ]);
    const map = await service.listLastUserMessagePreviews([10], new Map([
      [10, [{ id: 20, sessionType: 'SIDE_TASK' }]],
    ]));
    expect(map.get(10)).toBe('提升上来的用户消息');
  });

  it('listLastUserMessagePreviews without descendants stays on each main session', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestUserMessagePreviews).mockResolvedValue([
      { sessionId: 10, messageId: 3, content: '只看主会话', createdAt: '2026-12-17 09:00:00', sourceSessionId: null },
    ]);
    const map = await service.listLastUserMessagePreviews([10]);
    expect(map.get(10)).toBe('只看主会话');
    expect(messageRepo.selectLatestUserMessagePreviews).toHaveBeenCalledWith([10]);
  });

  it('promotesSideTaskToNormalSessionAndCopiesMessages', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20,
      userId: 7,
      title: '边路检查',
      sessionType: 'SIDE_TASK',
      phase: 'COMPLETED',
      agentId: 9,
      executionMode: 'CLOUD',
      workspace: '/tmp/w',
      permissionLevel: 'READ_WRITE',
      modelId: 3,
      projectKey: 'demo',
      source: 'desktop',
    });
    vi.mocked(sessionRepo.list).mockResolvedValue([]);

    const promoted = await service.promoteSideTaskToMainSession(20, 7);

    expect(promoted.id).toBe(99);
    expect(promoted.sessionType).toBe('NORMAL');
    expect(promoted.parentSessionId).toBeNull();
    expect(promoted.projectKey).toBe('demo');
    // 提升继承源会话来源（D8），其余字段不串位（projectKey / 模式在上面已断言）
    expect(promoted.source).toBe('desktop');
    expect(sessionRepo.transaction).toHaveBeenCalled();
  });

  it('promoteSideTaskToMainSession 批量复制消息并按旧新 id 映射 file_change', async () => {
    const { service, sessionRepo, txDb } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20,
      userId: 7,
      title: '边路检查',
      sessionType: 'SIDE_TASK',
      phase: 'COMPLETED',
      executionMode: 'CLOUD',
      workspace: '/tmp/w',
    });
    vi.mocked(sessionRepo.list).mockResolvedValue([]);
    txDb.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM `message`')) {
        // 源 id 按 created_at,id 查；目标 id 按 id 查（新会话只有本次复制的行）
        return sql.includes('ORDER BY created_at ASC, id ASC')
          ? [{ id: 11 }, { id: 12 }]
          : [{ id: 801 }, { id: 802 }];
      }
      if (sql.includes('message_file_change')) {
        return [{ id: 1, messageId: 12, sessionId: 20, filePath: 'a.ts', changeType: 'MODIFIED' }];
      }
      if (sql.includes('session_todo')) return [];
      return [];
    });

    await service.promoteSideTaskToMainSession(20, 7);

    expect(txDb.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO `message`'),
      [99, 20, 20],
    );
    expect(txDb.insertMany).toHaveBeenCalledWith('message_file_change', [
      expect.objectContaining({ messageId: 802, sessionId: 99, filePath: 'a.ts' }),
    ]);
  });

  it('createSession 落列：未传 source 落 web，传 cli 落 cli', async () => {
    const { service, sessionRepo, agentLookup } = makeService();
    const lookup = agentLookup as unknown as { findById: (id: number) => Promise<{ id: number; enabled: number }> };
    lookup.findById = vi.fn(async () => ({ id: 5, enabled: 1 }));

    const def = await service.createSession(7, 5, 't', 'LOCAL', '/tmp/ws');
    expect(def.source).toBe('web');
    expect(sessionRepo.insert).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'web' }));

    const cli = await service.createSession(
      7, 5, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, null, null, null, null, null, 'cli',
    );
    expect(cli.source).toBe('cli');
    expect(sessionRepo.insert).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'cli' }));
  });

  // 通道工作区只带显式 workspace（总览「用于新任务」/ 分组 +）时，projectKey 必须按通道规则补，
  // 否则派生路径尾段得到 private-7 / oc_xxx，私聊分组与 /tasks 过滤都会退化。
  it('createSession 通道 workspace 未显式传 key 时按通道规则生成 projectKey', async () => {
    const root = '/opt/mao-data/workspace';
    const { service, agentLookup } = makeService({ workspaceRoot: root });
    const lookup = agentLookup as unknown as { findById: (id: number) => Promise<{ id: number; enabled: number }> };
    lookup.findById = vi.fn(async () => ({ id: 5, enabled: 1 }));

    const privateChat = await service.createSession(7, 5, 't', 'CLOUD', `${root}/feishu-chat/2/private-7`);
    expect(privateChat.projectKey).toBe('feishu-2-private-7');

    const groupChat = await service.createSession(7, 5, 't', 'CLOUD', `${root}/feishu-chat/2/oc_abc`);
    expect(groupChat.projectKey).toBe('feishu-chat-2-oc_abc');

    const dingtalk = await service.createSession(7, 5, 't', 'CLOUD', `${root}/dingtalk-chat/3/p2p-7`);
    expect(dingtalk.projectKey).toBe('dingtalk-3-private-7');

    // 普通临时工作区仍走路径尾段推导
    const temp = await service.createSession(7, 5, 't', 'CLOUD', `${root}/7/42`);
    expect(temp.projectKey).toBe('42');

    // 显式 key 优先
    const explicit = await service.createSession(
      7, 5, 't', 'CLOUD', `${root}/feishu-chat/2/private-7`, null, null, null, null, null, null, 'custom-key',
    );
    expect(explicit.projectKey).toBe('custom-key');
  });

  // created_at/updated_at 由 DB DEFAULT CURRENT_TIMESTAMP 生成且 insert 不回读；不回填的话
  // POST /sessions 的 VO 缺这两个字段，桌面端新会话实体无时间戳，组内排序按 0 值沉底，
  // 「定位当前会话」的居中滚动把列表拉到中下部（2026-12-04 桌面端新会话后侧栏跳中间段）。
  it('createSession 回填 createdAt/updatedAt，POST 响应 VO 不缺时间字段', async () => {
    const { service, agentLookup } = makeService();
    const lookup = agentLookup as unknown as { findById: (id: number) => Promise<{ id: number; enabled: number }> };
    lookup.findById = vi.fn(async () => ({ id: 5, enabled: 1 }));

    const created = await service.createSession(7, 5, 't', 'LOCAL', '/tmp/ws');
    expect(created.createdAt).toBeTruthy();
    expect(created.updatedAt).toBeTruthy();
    // 与 SessionVO 输出同源（javaLocalDateTimeString 的本地 "T" 格式），而不是 SQL 空格格式
    expect(created.createdAt).toContain('T');
    expect(created.updatedAt).toContain('T');
  });

  // 技术方案 2026-11-05 D5/D14：LOCAL 创建即绑定执行端设备；CLOUD 忽略（不可改绑的前提）。
  // 归一化（trim / 空白归 null / 白名单）由 route 的 normalizeTargetDeviceId/Name 承担（OD-3）；
  // service 原样落库 route 已归一化的值，内部渠道均不传设备字段（undefined → null）。
  it('createSession 仅 LOCAL 落目标设备两列（CLOUD 忽略、未传归 null）', async () => {
    const { service, sessionRepo, agentLookup } = makeService();
    const lookup = agentLookup as unknown as { findById: (id: number) => Promise<{ id: number; enabled: number }> };
    lookup.findById = vi.fn(async () => ({ id: 5, enabled: 1 }));

    const local = await service.createSession(
      7, 5, 't', 'LOCAL', '/tmp/ws', null, null, 'darwin', null, null, null, null, null, null, null, 'desktop', 'dev-a', 'Mac A',
    );
    expect(local.targetDeviceId).toBe('dev-a');
    expect(local.targetDeviceName).toBe('Mac A');
    expect(sessionRepo.insert).toHaveBeenLastCalledWith(expect.objectContaining({
      targetDeviceId: 'dev-a', targetDeviceName: 'Mac A',
    }));

    // CLOUD：传了也不落库（服务端执行，设备绑定无意义）
    const cloud = await service.createSession(
      7, 5, 't', 'CLOUD', '/tmp/ws', null, null, null, null, null, null, null, null, null, null, 'web', 'dev-a', 'Mac A',
    );
    expect(cloud.targetDeviceId).toBeNull();
    expect(cloud.targetDeviceName).toBeNull();
    expect(sessionRepo.insert).toHaveBeenLastCalledWith(expect.objectContaining({
      targetDeviceId: null, targetDeviceName: null,
    }));

    // 未传：归 null
    const blank = await service.createSession(
      7, 5, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, null, null, null, null, null, 'desktop', undefined, undefined,
    );
    expect(blank.targetDeviceId).toBeNull();
    expect(blank.targetDeviceName).toBeNull();
  });

  // 历史 LOCAL 会话惰性认领（D15）：SQL 条件更新只在 NULL 时生效，已认领时读回现值不覆盖。
  it('claimTargetDevice 只补空绑定；已被认领时读回现值；空设备 ID 直接返回 null', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.claimTargetDevice).mockResolvedValue(0);
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20, userId: 7, targetDeviceId: 'dev-b', targetDeviceName: 'Win B',
    } as never);

    await expect(service.claimTargetDevice(20, 'dev-a', 'Mac A')).resolves.toEqual({
      targetDeviceId: 'dev-b', targetDeviceName: 'Win B',
    });
    expect(sessionRepo.claimTargetDevice).toHaveBeenCalledWith(20, 'dev-a', 'Mac A');

    vi.mocked(sessionRepo.claimTargetDevice).mockClear();
    await expect(service.claimTargetDevice(20, '', 'Mac A')).resolves.toBeNull();
    expect(sessionRepo.claimTargetDevice).not.toHaveBeenCalled();
  });

  it('promoteSideTaskToMainSession 继承目标设备绑定', async () => {
    const { service, sessionRepo, txDb } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20, userId: 7, title: '本地边路', sessionType: 'SIDE_TASK', phase: 'COMPLETED',
      executionMode: 'LOCAL', workspace: '/tmp/w', permissionLevel: 'READ_WRITE', source: 'desktop',
      targetDeviceId: 'dev-a', targetDeviceName: 'Mac A',
    });
    vi.mocked(sessionRepo.list).mockResolvedValue([]);

    const promoted = await service.promoteSideTaskToMainSession(20, 7);
    expect(promoted.targetDeviceId).toBe('dev-a');
    expect(promoted.targetDeviceName).toBe('Mac A');
    expect(txDb.insert).toHaveBeenCalledWith('session', expect.objectContaining({
      targetDeviceId: 'dev-a', targetDeviceName: 'Mac A',
    }));
  });

  it('derivesProjectKeyWhenPromotingLegacySideTaskWithoutProjectKey', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20,
      userId: 7,
      title: '旧边路任务',
      sessionType: 'SIDE_TASK',
      phase: 'COMPLETED',
      executionMode: 'CLOUD',
      workspace: '/opt/mao-data/workspace/7/projects/mao',
      projectKey: null,
    });
    vi.mocked(sessionRepo.list).mockResolvedValue([]);

    const promoted = await service.promoteSideTaskToMainSession(20, 7);

    expect(promoted.projectKey).toBe('mao');
  });

  it('rejectsRunningSideTaskPromotion', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 20, userId: 7, sessionType: 'SIDE_TASK', phase: 'RUNNING' });
    await expect(service.promoteSideTaskToMainSession(20, 7)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
  });

  it('rejectsSideTaskPromotionWhenChildSessionExists', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 20, userId: 7, sessionType: 'SIDE_TASK', phase: 'COMPLETED' });
    vi.mocked(sessionRepo.list).mockResolvedValue([{ id: 30, userId: 7, parentSessionId: 20, sessionType: 'SUBAGENT' }]);
    await expect(service.promoteSideTaskToMainSession(20, 7)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(sessionRepo.insert).not.toHaveBeenCalled();
  });

  it('allowsSideTaskPromotionWhenOnlySideTaskChildrenExist', async () => {
    const { service, sessionRepo, txDb } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20,
      userId: 7,
      title: '深层边路',
      sessionType: 'SIDE_TASK',
      phase: 'COMPLETED',
      executionMode: 'CLOUD',
      workspace: '/tmp/w',
    });
    // 仅 SIDE_TASK 子会话：提升放行，子树 parent 不变、自然跟随新主会话。
    // txDb.query 会把真实 SQL 透传给 list mock：SUBAGENT 校验查空、其余查询返回边路子会话
    vi.mocked(sessionRepo.list).mockImplementation(((sql: string) => (
      sql.includes("session_type = 'SUBAGENT'") ? [] : [{ id: 30, userId: 7, parentSessionId: 20, sessionType: 'SIDE_TASK' }]
    )) as never);
    const promoted = await service.promoteSideTaskToMainSession(20, 7);
    expect(promoted.sessionType).toBe('NORMAL');
    expect(promoted.parentSessionId).toBeNull();
    // 子树跟随：直接子会话必须重挂到新主会话 id（99），否则整棵子树在新旧两棵树上都不可达
    expect(txDb.execute).toHaveBeenCalledWith(
      expect.stringContaining('parent_session_id = ?'),
      [99, 20],
    );
  });

  it('promotesSideTaskAndDeletesItsWorkspaceRulesSnapshot', async () => {
    // 边路会话提升不走 onSessionDeleted，工作区规则快照须在同一事务内回收（技术方案 §4.6 评审补充）
    const { service, sessionRepo, txDb } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      id: 20,
      userId: 7,
      title: '边路任务',
      sessionType: 'SIDE_TASK',
      phase: 'COMPLETED',
      executionMode: 'CLOUD',
      workspace: '/tmp/w',
    });
    vi.mocked(sessionRepo.list).mockResolvedValue([]);

    const promoted = await service.promoteSideTaskToMainSession(20, 7);

    expect(promoted.id).toBe(99);
    expect(txDb.execute).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM session_workspace_rules WHERE session_id = ?'),
      [20],
    );
    // 长期记忆快照（V260）同属会话级资源，同一事务内回收
    expect(txDb.execute).toHaveBeenCalledWith(
      expect.stringContaining('DELETE FROM session_memory_snapshot WHERE session_id = ?'),
      [20],
    );
  });

  it('rejectsDeleteWhenSessionRunning', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 11, userId: 7, phase: 'RUNNING' });
    await expect(service.deleteSession(11)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(sessionRepo.logicalDelete).not.toHaveBeenCalled();
  });

  it('deleteSession 在事务内复查相位：锁外读到 IDLE、事务内已 RUNNING 时拒删且不做任何删除', async () => {
    const { service, sessionRepo, messageRepo, txDb } = makeService();
    // 锁前读到 IDLE（执行体被池排队/等锁，相位还没落），事务内复查已是 RUNNING
    vi.mocked(sessionRepo.findById).mockImplementation(async () => ({ id: 11, userId: 7, phase: 'IDLE' }));
    txDb.queryOne.mockImplementation(async (sql: string) => (
      sql.includes('FROM `session`') ? { id: 11, userId: 7, phase: 'RUNNING' } : null
    ));
    await expect(service.deleteSession(11)).rejects.toMatchObject({
      code: ErrorCode.PARAM_INVALID.code,
      message: '会话运行中，无法删除',
    });
    expect(txDb.execute).not.toHaveBeenCalled();
    expect(messageRepo.logicalDeleteBySession).not.toHaveBeenCalled();
  });

  it('deleteSession 逻辑删除在事务内完成，清理管线照常执行', async () => {
    const { service, sessionRepo, messageRepo, txDb } = makeService();
    vi.mocked(sessionRepo.findById).mockImplementation(async () => ({ id: 11, userId: 7, phase: 'IDLE' }));
    txDb.queryOne.mockImplementation(async (sql: string) => (
      sql.includes('FROM `session`') ? { id: 11, userId: 7, phase: 'IDLE' } : null
    ));
    await service.deleteSession(11);
    expect(sessionRepo.transaction).toHaveBeenCalledTimes(1);
    expect(txDb.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE `session` SET deleted = 1'),
      [11],
    );
    // 事务外不再重复逻辑删除（已提前在事务内完成）
    expect(sessionRepo.logicalDelete).not.toHaveBeenCalled();
    expect(messageRepo.logicalDeleteBySession).toHaveBeenCalledWith(11);
  });

  it('deleteSession 的前置 DB 清理失败仍执行归档钩子与 runtime 清理', async () => {
    const cleanupRuntimeDir = vi.fn();
    const onSessionDeleted = vi.fn(async () => undefined);
    const { service, sessionRepo, messageRepo, txDb, sessionCompactionService, sessionCompactionEventService } = makeService({ cleanupRuntimeDir, onSessionDeleted });
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 11, userId: 7, phase: 'IDLE' });
    txDb.queryOne.mockImplementation(async (sql: string) => (
      sql.includes('FROM `session`') ? { id: 11, userId: 7, phase: 'IDLE' } : null
    ));
    vi.mocked(sessionCompactionService.deleteBySessionId).mockRejectedValue(new Error('compaction down'));
    await service.deleteSession(11);
    expect(sessionCompactionEventService.deleteBySessionId).toHaveBeenCalledWith(11);
    expect(messageRepo.logicalDeleteBySession).toHaveBeenCalledWith(11);
    expect(onSessionDeleted).toHaveBeenCalledWith(11);
    expect(cleanupRuntimeDir).toHaveBeenCalledWith(7, 11);
  });

  it('deleteSession 先停浏览器、再清运行时目录（租约 §3.2：目录先删会让 sidecar 判死退出、Chrome 无人管）', async () => {
    const order: string[] = [];
    const cleanupRuntimeDir = vi.fn(() => { order.push('runtime'); });
    const stopSessionBrowserLive = vi.fn(() => { order.push('browser'); });
    const { service, sessionRepo, txDb } = makeService({ cleanupRuntimeDir, stopSessionBrowserLive });
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 11, userId: 7, phase: 'IDLE' });
    txDb.queryOne.mockImplementation(async (sql: string) => (
      sql.includes('FROM `session`') ? { id: 11, userId: 7, phase: 'IDLE' } : null
    ));
    await service.deleteSession(11);
    expect(stopSessionBrowserLive).toHaveBeenCalledWith(11);
    expect(order).toEqual(['browser', 'runtime']);
  });

  it('deleteSession 停浏览器抛错被吞：清理链照常走完', async () => {
    const cleanupRuntimeDir = vi.fn();
    const stopSessionBrowserLive = vi.fn(() => { throw new Error('runner gone'); });
    const { service, sessionRepo, txDb, messageRepo } = makeService({ cleanupRuntimeDir, stopSessionBrowserLive });
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 11, userId: 7, phase: 'IDLE' });
    txDb.queryOne.mockImplementation(async (sql: string) => (
      sql.includes('FROM `session`') ? { id: 11, userId: 7, phase: 'IDLE' } : null
    ));
    await service.deleteSession(11);
    expect(cleanupRuntimeDir).toHaveBeenCalledWith(7, 11);
    expect(messageRepo.logicalDeleteBySession).toHaveBeenCalledWith(11);
  });

  it('rejectsEditMessageFromOtherSession', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 3, sessionId: 99, role: 'USER', content: 'old' });
    await expect(service.editMessageAndTruncate(11, 3, 'new', null)).rejects.toMatchObject({ code: ErrorCode.FORBIDDEN.code });
  });

  it('rejectsEditWhenNotLastUserMessage', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 3, sessionId: 11, role: 'USER', content: 'old' });
    vi.mocked(messageRepo.selectLastUserMessage).mockResolvedValue({ id: 9, sessionId: 11, role: 'USER', content: 'later' });
    await expect(service.editMessageAndTruncate(11, 3, 'new', null)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(messageRepo.logicalDeleteAfter).not.toHaveBeenCalled();
  });
});

describe('SessionService message search', () => {
  const range = { dateFrom: '2026-08-01', dateTo: '2026-08-07' };
  const from = '2026-08-01 00:00:00';
  const toExclusive = '2026-08-08 00:00:00';
  const timeoutError = () => new Error('Query execution was interrupted (max_execution_time)');

  function hit(messageId: number, sessionId: number, content: string | null, role = 'USER') {
    return { messageId, sessionId, role, content, createdAt: '2026-08-07 10:00:00' };
  }

  function row(s: Session) {
    return {
      sessionId: s.id!, title: s.title, sessionType: s.sessionType,
      parentSessionId: s.parentSessionId ?? null, updatedAt: s.updatedAt,
      phase: s.phase, status: s.status ?? 'ACTIVE', agentId: s.agentId,
    };
  }

  /** 按真实仓库的口径打桩：候选 = 传入的全部会话；正文匹配只返回落在本批候选里的会话行。 */
  function prime(
    sessionRepo: { selectUserSearchCandidates: ReturnType<typeof vi.fn>; selectContentMatchedSessions: ReturnType<typeof vi.fn> },
    messageRepo: { selectUserSearchHits: ReturnType<typeof vi.fn> },
    sessions: Session[],
    hits: ReturnType<typeof hit>[],
  ) {
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockResolvedValue({
      limitReached: false,
      ids: sessions.map((s) => s.id!),
    });
    vi.mocked(sessionRepo.selectContentMatchedSessions).mockImplementation(async (input: { candidateIds: number[] }) =>
      sessions.filter((s) => input.candidateIds.includes(s.id!)).map(row));
    vi.mocked(messageRepo.selectUserSearchHits).mockResolvedValue(hits);
  }

  function many(count: number): Session[] {
    return Array.from({ length: count }, (_, i) => session(i + 1, `会话${i + 1}`, 'NORMAL', null, '2026-08-07 10:00:00'));
  }

  it('returns hit sessions with snippets and agent names using the bounded response shape', async () => {
    const { service, sessionRepo, messageRepo, agentLookup } = makeService();
    const s = session(1, '修复登录 Bug', 'NORMAL', 9, '2026-08-07 10:30:00');
    prime(sessionRepo, messageRepo, [s], [hit(100, 1, '帮我看看登录页面为什么报 500 错误')]);
    vi.mocked(agentLookup.findByIds).mockResolvedValue([{ id: 9, name: '默认 Agent' }]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result).toEqual({
      items: [expect.objectContaining({ sessionId: 1, title: '修复登录 Bug', agentName: '默认 Agent' })],
      truncated: false,
    });
    expect(result).not.toHaveProperty('total');
    expect(result).not.toHaveProperty('page');
    expect(result).not.toHaveProperty('size');
    expect(result).not.toHaveProperty('path');
    expect(result.items[0].rootSessionId).toBe(1);
    expect(result.items[0].hits[0].snippet).toContain('登录');
    expect(result.items[0].hits[0].messageId).toBe(100);
    expect(result.items[0].updatedAt).toBe('2026-08-07T10:30');
    expect(sessionRepo.selectUserSearchCandidates).toHaveBeenCalledWith({
      userId: 7,
      agentId: null,
      sessionType: null,
      activeFrom: from,
      activeToExclusive: toExclusive,
    }, DEFAULT_SESSION_SEARCH_LIMITS.scanSessions, DEFAULT_SESSION_SEARCH_LIMITS.timeoutMs);
    expect(sessionRepo.selectContentMatchedSessions).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7,
      escapedKeyword: '登录',
      candidateIds: [1],
      createdFrom: from,
      createdToExclusive: toExclusive,
    }));
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledWith([1], '登录', from, toExclusive, expect.any(Number));
  });

  it('message search snippets strip citation markers', async () => {
    const { service, sessionRepo, messageRepo, agentLookup } = makeService();
    const s = session(1, '申报答疑', 'NORMAL', 9, '2026-08-07 10:30:00');
    prime(sessionRepo, messageRepo, [s], [hit(100, 1, '截止时间是 11 月 30 日[^1^]，详见通知')]);
    vi.mocked(agentLookup.findByIds).mockResolvedValue([{ id: 9, name: '默认 Agent' }]);
    const result = await service.searchMessages(7, '截止时间', range);
    expect(result.items[0].hits[0].snippet).toContain('截止时间是 11 月 30 日');
    expect(result.items[0].hits[0].snippet).not.toContain('[^1^]');
  });

  it('message search snippets drop the IM prompt-section wrapper when the keyword sits near the start of the user body', async () => {
    const { service, sessionRepo, messageRepo, agentLookup } = makeService();
    const s = session(1, '登录排查', 'NORMAL', 9, '2026-08-07 10:30:00');
    // 片段窗口往前多取 80 字上下文：按原文建会切到「【用户消息】\n发送人：」的包装尾部
    prime(sessionRepo, messageRepo, [s], [hit(100, 1,
      '【群内最近消息】\n张三：昨天也超时了\n\n【用户消息】\n李四：登录回调偶尔超时，帮我看看网关日志')]);
    vi.mocked(agentLookup.findByIds).mockResolvedValue([{ id: 9, name: '默认 Agent' }]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items[0].hits[0].snippet).toBe('登录回调偶尔超时，帮我看看网关日志');
  });

  it('keeps the raw snippet when the keyword only occurs in the IM wrapper (searching by sender name)', async () => {
    const { service, sessionRepo, messageRepo, agentLookup } = makeService();
    const s = session(1, '登录排查', 'NORMAL', 9, '2026-08-07 10:30:00');
    prime(sessionRepo, messageRepo, [s], [hit(100, 1, '【用户消息】\n张三：登录回调偶尔超时')]);
    vi.mocked(agentLookup.findByIds).mockResolvedValue([{ id: 9, name: '默认 Agent' }]);
    const result = await service.searchMessages(7, '张三', range);
    // 剥掉包装后正文里没有这个词：回退按原文建，命中语义不变
    expect(result.items[0].hits[0].snippet).toContain('张三：登录回调偶尔超时');
  });

  it('keeps a hit when the keyword is a citation marker itself', async () => {
    const { service, sessionRepo, messageRepo, agentLookup } = makeService();
    const s = session(1, '申报答疑', 'NORMAL', 9, '2026-08-07 10:30:00');
    prime(sessionRepo, messageRepo, [s], [hit(100, 1, '截止时间是 11 月 30 日[^1^]，详见通知')]);
    vi.mocked(agentLookup.findByIds).mockResolvedValue([{ id: 9, name: '默认 Agent' }]);
    const result = await service.searchMessages(7, '[^1^]', range);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].hits[0].snippet).toContain('[^1^]');
  });

  it('treats multi-word text and fulltext operators as literal keywords', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(1, '通配符', 'NORMAL', null, '2026-08-07 10:00:00')], []);
    for (const keyword of ['部署脚本 回滚', '+部署 -测试', '数据库', '"未闭合', 'a*']) {
      await service.searchMessages(7, keyword, range);
      expect(sessionRepo.selectContentMatchedSessions).toHaveBeenLastCalledWith(expect.objectContaining({
        escapedKeyword: keyword,
      }));
    }
  });

  it('passes agent and session type filters with the exact created_at window', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(1, '当天', 'SIDE_TASK', 9, '2026-10-03 10:00:00')], []);
    await service.searchMessages(7, '登', {
      agentId: 9,
      dateFrom: '2026-10-01',
      dateTo: '2026-10-07',
      sessionType: 'SIDE_TASK',
    });
    expect(sessionRepo.selectUserSearchCandidates).toHaveBeenCalledWith(expect.objectContaining({
      userId: 7,
      agentId: 9,
      sessionType: 'SIDE_TASK',
      activeFrom: '2026-10-01 00:00:00',
      activeToExclusive: '2026-10-08 00:00:00',
    }), expect.any(Number), expect.any(Number));
    expect(sessionRepo.selectContentMatchedSessions).toHaveBeenLastCalledWith(expect.objectContaining({
      userId: 7,
      escapedKeyword: '登',
      createdFrom: '2026-10-01 00:00:00',
      createdToExclusive: '2026-10-08 00:00:00',
    }));
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledWith(
      [1], '登', '2026-10-01 00:00:00', '2026-10-08 00:00:00', expect.any(Number),
    );
  });

  it('passes a single-day window through to displayed hits', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(1, '当天', 'NORMAL', null, '2026-10-01 10:00:00')], [hit(8, 1, '登录问题')]);
    await service.searchMessages(7, '登录', { dateFrom: '2026-10-01', dateTo: '2026-10-01' });
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledWith(
      [1], '登录', '2026-10-01 00:00:00', '2026-10-02 00:00:00', expect.any(Number),
    );
  });

  it('fails fast when the candidate query times out, without touching the message table', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockRejectedValue(timeoutError());
    await expect(service.searchMessages(7, '登录', { agentId: 3, ...range }))
      .rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    expect(sessionRepo.selectUserSearchCandidates).toHaveBeenCalledTimes(1);
    expect(sessionRepo.selectContentMatchedSessions).not.toHaveBeenCalled();
    expect(messageRepo.selectUserSearchHits).not.toHaveBeenCalled();
  });

  it('stops at a timed-out batch without retrying through another search path', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const sessions = many(3);
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockResolvedValue({ ids: sessions.map((s) => s.id!), limitReached: false });
    vi.mocked(sessionRepo.selectContentMatchedSessions).mockRejectedValue(timeoutError());
    await expect(service.searchMessages(7, '登录', range)).resolves.toEqual({ items: [], truncated: true });
    expect(sessionRepo.selectContentMatchedSessions).toHaveBeenCalledTimes(1);
    expect(messageRepo.selectUserSearchHits).not.toHaveBeenCalled();
  });

  it('propagates non-timeout database errors without fallback', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const failure = new Error('connection reset');
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockResolvedValue({ ids: [1], limitReached: false });
    vi.mocked(sessionRepo.selectContentMatchedSessions).mockRejectedValue(failure);
    await expect(service.searchMessages(7, '登录', range)).rejects.toBe(failure);
    expect(sessionRepo.selectContentMatchedSessions).toHaveBeenCalledTimes(1);
    expect(messageRepo.selectUserSearchHits).not.toHaveBeenCalled();
  });

  it('returns an empty untruncated result without scanning messages when no candidates exist', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [], []);
    await expect(service.searchMessages(7, '不存在', range)).resolves.toEqual({ items: [], truncated: false });
    expect(sessionRepo.selectContentMatchedSessions).not.toHaveBeenCalled();
    expect(messageRepo.selectUserSearchHits).not.toHaveBeenCalled();
  });

  it.each([undefined, null, '', '   '])('rejects a blank keyword %j before querying', async (keyword) => {
    const { service, sessionRepo } = makeService();
    await expect(service.searchMessages(7, keyword, range)).rejects.toMatchObject({ code: ErrorCode.PARAM_MISSING.code });
    expect(sessionRepo.selectUserSearchCandidates).not.toHaveBeenCalled();
  });

  it('rejects keywords over 100 characters before querying', async () => {
    const { service, sessionRepo } = makeService();
    await expect(service.searchMessages(7, 'a'.repeat(101), range)).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(sessionRepo.selectUserSearchCandidates).not.toHaveBeenCalled();
  });

  it.each([
    ['%', '\\%'],
    ['_', '\\_'],
    ['a\\b%_c', 'a\\\\b\\%\\_c'],
  ])('escapes LIKE wildcards in keyword %s for the content scan and hits', async (keyword, escaped) => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(1, '通配符', 'NORMAL', null, '2026-08-07 10:00:00')], [hit(1, 1, keyword)]);
    await service.searchMessages(7, keyword, range);
    expect(sessionRepo.selectContentMatchedSessions).toHaveBeenCalledWith(expect.objectContaining({ escapedKeyword: escaped }));
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledWith([1], escaped, from, toExclusive, expect.any(Number));
  });

  it('keeps candidate order and does not reload sessions through a second repository path', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const newer = session(10, '较新', 'NORMAL', null, '2026-08-07 12:00:00');
    const older = session(11, '较旧', 'NORMAL', null, '2026-08-01 09:00:00');
    prime(sessionRepo, messageRepo, [newer, older], [hit(2, 11, '旧的登录问题'), hit(1, 10, '新的登录问题')]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items.map((item) => item.sessionId)).toEqual([10, 11]);
    expect(sessionRepo.selectByIds).not.toHaveBeenCalled();
  });

  it('resolves root session id for side task candidates', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const deep = session(30, '深层任务', 'SIDE_TASK', null, '2026-08-07 10:30:00');
    deep.parentSessionId = 20;
    prime(sessionRepo, messageRepo, [deep], [hit(300, 30, '深层任务的关键词')]);
    vi.mocked(sessionRepo.list).mockResolvedValue([
      { id: 20, userId: 7, parentSessionId: 10, sessionType: 'SIDE_TASK' },
      { id: 10, userId: 7, parentSessionId: null, sessionType: 'NORMAL' },
    ]);
    const result = await service.searchMessages(7, '关键词', range);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].sessionId).toBe(30);
    expect(result.items[0].rootSessionId).toBe(10);
  });

  it('drops orphan side task candidates without a reachable root', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const orphan = session(30, '孤儿任务', 'SIDE_TASK', null, '2026-08-07 10:30:00');
    orphan.parentSessionId = 20;
    prime(sessionRepo, messageRepo, [orphan], [hit(300, 30, '孤儿任务的关键词')]);
    vi.mocked(sessionRepo.list).mockResolvedValue([]);
    const result = await service.searchMessages(7, '关键词', range);
    expect(result.items).toHaveLength(0);
  });

  it('sets root session id to self for normal candidates', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(1, '主会话', 'NORMAL', 9, '2026-08-07 10:30:00')], [hit(100, 1, '主会话关键词')]);
    const result = await service.searchMessages(7, '关键词', range);
    expect(result.items[0].rootSessionId).toBe(1);
  });

  it('returns every matched session beyond twenty and loads hits for all of them', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const sessions = many(21);
    prime(sessionRepo, messageRepo, sessions, sessions.map((s) => hit(s.id!, s.id!, '登录')));
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items).toHaveLength(21);
    expect(result.truncated).toBe(false);
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledTimes(1);
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledWith(
      sessions.map((s) => s.id), '登录', from, toExclusive, expect.any(Number),
    );
  });

  it('loads example hits in batches of one hundred sessions', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const sessions = many(150);
    prime(sessionRepo, messageRepo, sessions, []);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items).toHaveLength(0);
    expect(messageRepo.selectUserSearchHits).toHaveBeenCalledTimes(2);
    const batches = vi.mocked(messageRepo.selectUserSearchHits).mock.calls.map((call) => (call[0] as number[]).length);
    expect(batches).toEqual([100, 50]);
  });

  it('scans the content in batches of one hundred candidates', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, many(150), []);
    await service.searchMessages(7, '登录', range);
    const batches = vi.mocked(sessionRepo.selectContentMatchedSessions).mock.calls.map((call) => call[0].candidateIds.length);
    expect(batches).toEqual([100, 50]);
  });

  it('keeps already-scanned hits and marks truncated when a later batch times out', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const sessions = many(150);
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockResolvedValue({ ids: sessions.map((s) => s.id!), limitReached: false });
    let calls = 0;
    vi.mocked(sessionRepo.selectContentMatchedSessions).mockImplementation(async (input: { candidateIds: number[] }) => {
      calls += 1;
      if (calls === 2) throw timeoutError();
      return sessions.filter((s) => input.candidateIds.includes(s.id!)).map(row);
    });
    vi.mocked(messageRepo.selectUserSearchHits).mockResolvedValue(sessions.slice(0, 100).map((s) => hit(s.id!, s.id!, '登录')));
    const result = await service.searchMessages(7, '登录', range);
    expect(calls).toBe(2);
    expect(result.items).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it('returns only sessions whose example hits were loaded when loading hits times out', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const sessions = many(150);
    prime(sessionRepo, messageRepo, sessions, []);
    let calls = 0;
    vi.mocked(messageRepo.selectUserSearchHits).mockImplementation(async (ids: number[]) => {
      calls += 1;
      if (calls === 2) throw timeoutError();
      return ids.map((id) => hit(id, id, '登录'));
    });
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it('marks search truncated when the candidate scan cap is reached even without hits', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockResolvedValue({ ids: [], limitReached: true });
    const result = await service.searchMessages(7, '登录', range);
    expect(result).toEqual({ items: [], truncated: true });
    expect(messageRepo.selectUserSearchHits).not.toHaveBeenCalled();
  });

  it('keeps the two repository-provided hits per session and derives hitCount from them', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(6, '多条命中', 'NORMAL', null, '2026-08-07 10:00:00')], [
      hit(1, 6, '开头 abc登录'),
      hit(2, 6, 'xyz登录123'),
    ]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items[0].hitCount).toBe(2);
    expect(result.items[0].hits).toHaveLength(2);
    expect(result.items[0].hits[0].snippet).toContain('开头');
  });

  it('reads the scan cap, timeout and day cap from the injected limits getter', async () => {
    const { service, sessionRepo, messageRepo } = makeService({
      searchLimits: async () => ({ ...DEFAULT_SESSION_SEARCH_LIMITS, maxDays: 30, scanSessions: 5, timeoutMs: 1234 }),
    });
    prime(sessionRepo, messageRepo, [], []);
    await service.searchMessages(7, '登录', range);
    expect(sessionRepo.selectUserSearchCandidates).toHaveBeenCalledWith(expect.anything(), 5, 1234);
    await expect(service.searchMessages(7, '登录', { dateFrom: '2026-01-01', dateTo: '2026-01-31' }))
      .rejects.toThrow('时间范围不能超过 30 个自然日');
  });

  it('rejects a same-user concurrent search and admits it again after completion', async () => {
    const { SearchConcurrencyLimiter } = await import('./search-concurrency-limiter.js');
    const { service, sessionRepo, messageRepo } = makeService({ searchLimiter: new SearchConcurrencyLimiter(1, 1) });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockImplementation(async () => {
      await gate;
      return { ids: [], limitReached: false };
    });
    const first = service.searchMessages(7, '登录', range);
    await expect(service.searchMessages(7, '登录', range)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    expect(sessionRepo.selectUserSearchCandidates).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toEqual({ items: [], truncated: false });
    await expect(service.searchMessages(7, '登录', range)).resolves.toEqual({ items: [], truncated: false });
    expect(sessionRepo.selectUserSearchCandidates).toHaveBeenCalledTimes(2);
    expect(messageRepo.selectUserSearchHits).not.toHaveBeenCalled();
  });

  it('applies the configured concurrency limit on top of the limiter defaults', async () => {
    const { service, sessionRepo, messageRepo } = makeService({
      searchLimits: async () => ({ ...DEFAULT_SESSION_SEARCH_LIMITS, concurrencyPerUser: 1 }),
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(sessionRepo.selectUserSearchCandidates).mockImplementation(async () => {
      await gate;
      return { ids: [], limitReached: false };
    });
    const first = service.searchMessages(7, '登录', range);
    await expect(service.searchMessages(7, '登录', range)).rejects.toMatchObject({ code: ErrorCode.SEARCH_BUSY.code });
    release();
    await expect(first).resolves.toEqual({ items: [], truncated: false });
  });

  it('snippetContainsKeywordWhenKeywordInMiddle', () => {
    const text = `${'a'.repeat(100)}登录页面${'b'.repeat(100)}`;
    const snippet = buildSnippet(text, '登录页面');
    expect(snippet).toContain('登录页面');
    expect(snippet!.startsWith('…')).toBe(true);
    expect(snippet!.endsWith('…')).toBe(true);
    expect(snippet!.length).toBeLessThanOrEqual(200);
  });

  it('rejectsMultimodalFalseHit', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const jsonContent = '[{"type":"text","text":"帮我看看这个图片"},{"type":"image_url","url":"http://x/login.png"}]';
    prime(sessionRepo, messageRepo, [session(2, '图片会话', 'NORMAL', null, '2026-08-07 10:00:00')], [hit(200, 2, jsonContent)]);
    const result = await service.searchMessages(7, 'image_url', range);
    expect(result.items).toEqual([]);
  });

  it('acceptsMultimodalTextPart', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    const jsonContent = '[{"type":"text","text":"登录页面报错了"},{"type":"image_url","url":"http://x/a.png"}]';
    prime(sessionRepo, messageRepo, [session(3, '带图会话', 'NORMAL', null, '2026-08-07 10:00:00')], [hit(300, 3, jsonContent)]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].hits[0].snippet).toContain('登录页面报错了');
    expect(result.items[0].hits[0].snippet).not.toContain('image_url');
  });

  it('drops false hits and keeps the visible hit count', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(14, '先图后文', 'NORMAL', null, '2026-08-07 10:00:00')], [
      hit(1, 14, '[{"type":"image_url","url":"http://x/登录.png"}]'),
      hit(2, 14, '后续提到了登录页面'),
    ]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items).toHaveLength(1);
    expect(result.items[0].hits).toHaveLength(1);
    expect(result.items[0].hitCount).toBe(1);
    expect(result.items[0].hits[0].snippet).toContain('登录');
  });

  it('plainJsonArrayMessageMatchesAsText', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(13, '数组文本', 'NORMAL', null, '2026-08-07 10:00:00')], [hit(1, 13, '["登录","500"]')]);
    const result = await service.searchMessages(7, '登录', range);
    expect(result.items[0].hits[0].snippet).toContain('登录');
  });

  it('emptyGroupingSurvivesNullContentMessages', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    prime(sessionRepo, messageRepo, [session(12, '空内容', 'NORMAL', null, '2026-08-07 10:00:00')], [hit(1, 12, null)]);
    const result = await service.searchMessages(7, '关键词', range);
    expect(result.items).toEqual([]);
  });

  describe('filterSessions（列表过滤，技术方案 2026-12-20 §5.3）', () => {
    interface FilterFixture {
      titleIds: number[];
      candidateIds: number[];
      content: Array<{ sessionId: number; hitContent: string | null }>;
    }

    /** selectSessionIds 依次是：标题通道 → 候选选取 → 合并后排序；第三次按传入 id 原样返回。 */
    function primeFilter(
      sessionRepo: { selectSessionIds: ReturnType<typeof vi.fn>; selectContentMatchesWithSnippet: ReturnType<typeof vi.fn> },
      fixture: FilterFixture,
    ) {
      let call = 0;
      vi.mocked(sessionRepo.selectSessionIds).mockImplementation(async (whereSql: string, params: unknown[]) => {
        call += 1;
        if (call === 1) return fixture.titleIds;
        if (call === 2) return fixture.candidateIds;
        return params.slice(2).map((id) => Number(id));
      });
      vi.mocked(sessionRepo.selectContentMatchesWithSnippet).mockImplementation(async (input: { candidateIds: number[] }) =>
        fixture.content.filter((item) => input.candidateIds.includes(item.sessionId)));
    }

    it('drops the IM prompt-section wrapper from body-hit snippets', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, {
        titleIds: [],
        candidateIds: [5],
        content: [{
          sessionId: 5,
          hitContent: '【群内最近消息】\n张三：昨天也超时了\n\n【用户消息】\n李四：登录回调偶尔超时，帮我看看网关日志',
        }],
      });
      const result = await service.filterSessions(7, '登录');
      expect(result.matches.get(5)).toEqual({
        titleHit: false,
        snippet: '登录回调偶尔超时，帮我看看网关日志',
      });
    });

    it('merges complete title hits with scanned content hits and orders by recency', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, {
        titleIds: [1, 2],
        candidateIds: [3, 4, 2],
        content: [{ sessionId: 4, hitContent: '正文里提到了登录' }, { sessionId: 2, hitContent: '标题和正文都有登录' }],
      });
      const result = await service.filterSessions(7, '登录');
      expect(result.ids).toEqual([1, 2, 4]);
      expect(result.partial).toBe(false);
      expect(result.scannedSessions).toBe(3);
      expect(result.matches.get(1)).toEqual({ titleHit: true, snippet: null });
      expect(result.matches.get(2)).toEqual({ titleHit: true, snippet: '标题和正文都有登录' });
      expect(result.matches.get(4)).toEqual({ titleHit: false, snippet: '正文里提到了登录' });

      const [titleSql, titleParams, , titleLimit] = vi.mocked(sessionRepo.selectSessionIds).mock.calls[0]!;
      expect(titleSql).toContain('user_id = ?');
      expect(titleSql).toContain("session_type NOT IN ('SUBAGENT','SIDE_TASK')");
      expect(titleSql).toContain("title LIKE ? ESCAPE '\\\\' OR summary LIKE ? ESCAPE '\\\\'");
      expect(titleSql).not.toContain('status =');
      expect(titleParams).toEqual([7, 7, '%登录%', '%登录%']);
      expect(titleLimit).toBeUndefined();

      const [candidateSql, , , candidateLimit] = vi.mocked(sessionRepo.selectSessionIds).mock.calls[1]!;
      expect(candidateSql).toContain('last_activity_at >= ?');
      expect(candidateSql).not.toContain('title LIKE');
      expect(candidateLimit).toBe(DEFAULT_SESSION_SEARCH_LIMITS.scanSessions + 1);

      expect(sessionRepo.selectContentMatchesWithSnippet).toHaveBeenCalledWith(expect.objectContaining({
        userId: 7,
        escapedKeyword: '登录',
        candidateIds: [3, 4, 2],
        createdFrom: expect.any(String),
        createdToExclusive: expect.any(String),
      }));
    });

    it('restricts both channels to the group and drops the time window when groupKey is given', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, { titleIds: [1], candidateIds: [1, 9], content: [] });
      const result = await service.filterSessions(7, '登录', 'LOCAL:/tmp/x');
      expect(result.ids).toEqual([1]);
      for (const call of vi.mocked(sessionRepo.selectSessionIds).mock.calls.slice(0, 2)) {
        expect(call[0]).toContain('execution_mode = ?');
        expect(call[0]).toContain('workspace = ?');
        expect(call[1]).toEqual(expect.arrayContaining(['LOCAL', '/tmp/x']));
      }
      expect(vi.mocked(sessionRepo.selectSessionIds).mock.calls[1]![0]).not.toContain('last_activity_at >= ?');
      expect(sessionRepo.selectContentMatchesWithSnippet).toHaveBeenCalledWith(expect.objectContaining({
        createdFrom: null,
        createdToExclusive: null,
      }));
    });

    it('restricts both channels to archived sessions and drops the time window when status is ARCHIVED', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, { titleIds: [1], candidateIds: [1, 9], content: [] });
      const result = await service.filterSessions(7, '登录', null, 'ARCHIVED');
      expect(result.ids).toEqual([1]);
      for (const call of vi.mocked(sessionRepo.selectSessionIds).mock.calls.slice(0, 2)) {
        expect(call[0]).toContain('status = ?');
        expect(call[1]).toEqual(expect.arrayContaining(['ARCHIVED']));
      }
      expect(vi.mocked(sessionRepo.selectSessionIds).mock.calls[1]![0]).not.toContain('last_activity_at >= ?');
      expect(sessionRepo.selectContentMatchesWithSnippet).toHaveBeenCalledWith(expect.objectContaining({
        createdFrom: null,
        createdToExclusive: null,
      }));
    });

    it('rejects an invalid status before querying', async () => {
      const { service, sessionRepo } = makeService();
      await expect(service.filterSessions(7, '登录', null, 'BOGUS')).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(sessionRepo.selectSessionIds).not.toHaveBeenCalled();
    });

    it('marks partial and scans only up to the cap when candidates exceed the scan cap', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, { titleIds: [], candidateIds: many(501).map((s) => s.id!), content: [] });
      const result = await service.filterSessions(7, '登录');
      expect(result.partial).toBe(true);
      expect(result.scannedSessions).toBe(500);
      const scanned = vi.mocked(sessionRepo.selectContentMatchesWithSnippet).mock.calls.flatMap((call) => call[0].candidateIds);
      expect(scanned).toHaveLength(500);
    });

    it('keeps earlier content hits and marks partial when a later batch times out', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, { titleIds: [], candidateIds: many(150).map((s) => s.id!), content: [{ sessionId: 5, hitContent: '登录' }] });
      let calls = 0;
      vi.mocked(sessionRepo.selectContentMatchesWithSnippet).mockImplementation(async (input: { candidateIds: number[] }) => {
        calls += 1;
        if (calls === 2) throw timeoutError();
        return [{ sessionId: 5, hitContent: '登录' }].filter((item) => input.candidateIds.includes(item.sessionId));
      });
      const result = await service.filterSessions(7, '登录');
      expect(result.ids).toEqual([5]);
      expect(result.partial).toBe(true);
      expect(result.scannedSessions).toBe(100);
    });

    it('returns title hits with partial when the concurrency gate rejects the content scan', async () => {
      const { SearchConcurrencyLimiter } = await import('./search-concurrency-limiter.js');
      const { service, sessionRepo } = makeService({ searchLimiter: new SearchConcurrencyLimiter(0, 0) });
      primeFilter(sessionRepo, { titleIds: [1, 2], candidateIds: [3], content: [{ sessionId: 3, hitContent: '登录' }] });
      const result = await service.filterSessions(7, '登录');
      expect(result.ids).toEqual([1, 2]);
      expect(result.partial).toBe(true);
      expect(result.scannedSessions).toBe(0);
      expect(sessionRepo.selectContentMatchesWithSnippet).not.toHaveBeenCalled();
    });

    it('skips the content scan when the range has no candidates', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, { titleIds: [1], candidateIds: [], content: [] });
      const result = await service.filterSessions(7, '登录');
      expect(result.ids).toEqual([1]);
      expect(result.partial).toBe(false);
      expect(result.scannedSessions).toBe(0);
      expect(sessionRepo.selectContentMatchesWithSnippet).not.toHaveBeenCalled();
    });

    it('returns an empty result without the ordering query when nothing matches', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, { titleIds: [], candidateIds: [3], content: [] });
      const result = await service.filterSessions(7, '登录');
      expect(result.ids).toEqual([]);
      expect(result.partial).toBe(false);
      expect(sessionRepo.selectSessionIds).toHaveBeenCalledTimes(2);
    });

    it('drops multimodal false hits from the content channel', async () => {
      const { service, sessionRepo } = makeService();
      primeFilter(sessionRepo, {
        titleIds: [],
        candidateIds: [4],
        content: [{ sessionId: 4, hitContent: '[{"type":"image_url","url":"http://x/登录.png"}]' }],
      });
      const result = await service.filterSessions(7, '登录');
      expect(result.ids).toEqual([]);
      expect(result.scannedSessions).toBe(1);
    });

    it('uses the configured day window for the all-workspaces scope', async () => {
      const { service, sessionRepo } = makeService({
        searchLimits: async () => ({ ...DEFAULT_SESSION_SEARCH_LIMITS, maxDays: 3 }),
      });
      primeFilter(sessionRepo, { titleIds: [], candidateIds: [], content: [] });
      await service.filterSessions(7, '登录');
      const { resolveRecentDaysWindow } = await import('./message-search.js');
      const window = resolveRecentDaysWindow(3);
      const [candidateSql, candidateParams] = vi.mocked(sessionRepo.selectSessionIds).mock.calls[1]!;
      expect(candidateSql).toContain('last_activity_at >= ?');
      // 候选窗口 = 最近 3 个自然日（含今天，上海日历），与正文消息的时间窗同源
      expect(candidateParams).toEqual([7, 7, window.from, window.toExclusive]);
      expect(sessionRepo.selectContentMatchesWithSnippet).not.toHaveBeenCalled();
    });

    it('rejects an invalid groupKey before querying', async () => {
      const { service, sessionRepo } = makeService();
      await expect(service.filterSessions(7, '登录', 'BOGUS:x')).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(sessionRepo.selectSessionIds).not.toHaveBeenCalled();
    });

    it.each([undefined, null, '', '   '])('rejects a blank keyword %j before querying', async (keyword) => {
      const { service, sessionRepo } = makeService();
      await expect(service.filterSessions(7, keyword)).rejects.toMatchObject({ code: ErrorCode.PARAM_MISSING.code });
      expect(sessionRepo.selectSessionIds).not.toHaveBeenCalled();
    });

    it('rejects keywords over 100 characters before querying', async () => {
      const { service, sessionRepo } = makeService();
      await expect(service.filterSessions(7, 'a'.repeat(101))).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
      expect(sessionRepo.selectSessionIds).not.toHaveBeenCalled();
    });
  });

  it('admin keyword search follows the configured day cap', async () => {
    const { service } = makeService({
      searchLimits: async () => ({ ...DEFAULT_SESSION_SEARCH_LIMITS, maxDays: 30 }),
    });
    await expect(service.listSessionsForAdmin(1, 10, null, null, null, null, 'kw', null, null, null, { dateFrom: '2026-01-01', dateTo: '2026-01-31' }))
      .rejects.toThrow('关键词搜索时间范围不能超过 30 个自然日');
  });

  it('admin keyword search accepts a window up to a raised day cap', async () => {
    const { service, messageRepo } = makeService({
      searchLimits: async () => ({ ...DEFAULT_SESSION_SEARCH_LIMITS, maxDays: 180 }),
    });
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue([]);
    await expect(service.listSessionsForAdmin(1, 10, null, null, null, null, 'kw', null, null, null, { dateFrom: '2026-01-01', dateTo: '2026-06-29' }))
      .resolves.toMatchObject({ records: [] });
  });

  it('aroundAssistantHitUsesNextUserAsUpperBound', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockImplementation(async (id: number) => {
      if (id === 100) return { id: 100, sessionId: 11, role: 'ASSISTANT', content: '修复方案' };
      if (id === 110) return { id: 110, sessionId: 11, role: 'USER', content: '下一轮' };
      return null;
    });
    vi.mocked(messageRepo.selectRoundStartForMessage).mockResolvedValue(90);
    vi.mocked(messageRepo.selectNextUserMessageId).mockResolvedValue(110);
    vi.mocked(messageRepo.selectUserStarts).mockResolvedValue([{ id: 90, sessionId: 11, role: 'USER' }]);
    vi.mocked(messageRepo.selectRange).mockResolvedValue([
      { id: 90, sessionId: 11, role: 'USER', content: '问题' },
      { id: 100, sessionId: 11, role: 'ASSISTANT', content: '修复方案' },
    ]);
    const page = await service.getMessagesByRounds(11, 5, null, { aroundMessageId: 100 });
    expect(messageRepo.selectUserStarts).toHaveBeenCalledWith(11, 110, 6);
    expect(page.messages.map((m) => m.id)).toEqual([90, 100]);
    expect(page.hasNewer).toBe(true);
    expect(page.nextAfterMessageId).toBe(90);
  });

  it('aroundLastRoundHasNoNewer', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 100, sessionId: 11, role: 'ASSISTANT', content: '末尾' });
    vi.mocked(messageRepo.selectRoundStartForMessage).mockResolvedValue(90);
    vi.mocked(messageRepo.selectNextUserMessageId).mockResolvedValue(null);
    vi.mocked(messageRepo.selectUserStarts).mockResolvedValue([{ id: 90, sessionId: 11, role: 'USER' }]);
    vi.mocked(messageRepo.selectRange).mockResolvedValue([
      { id: 90, sessionId: 11, role: 'USER', content: '问' },
      { id: 100, sessionId: 11, role: 'ASSISTANT', content: '末尾' },
    ]);
    const page = await service.getMessagesByRounds(11, 5, null, { aroundMessageId: 100 });
    expect(messageRepo.selectUserStarts).toHaveBeenCalledWith(11, null, 6);
    expect(page.hasNewer).toBe(false);
    expect(page.nextAfterMessageId).toBeNull();
  });

  it('afterMessageId loads the following rounds and keeps a forward cursor', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 100, sessionId: 11, role: 'ASSISTANT', content: '命中' });
    vi.mocked(messageRepo.selectUserStartsAfter).mockResolvedValue([
      { id: 110, sessionId: 11, role: 'USER' },
      { id: 130, sessionId: 11, role: 'USER' },
      { id: 150, sessionId: 11, role: 'USER' },
    ]);
    vi.mocked(messageRepo.selectRange).mockResolvedValue([
      { id: 110, sessionId: 11, role: 'USER', content: '下一轮' },
      { id: 120, sessionId: 11, role: 'ASSISTANT', content: '回复' },
      { id: 130, sessionId: 11, role: 'USER', content: '再下一轮' },
      { id: 140, sessionId: 11, role: 'ASSISTANT', content: '再回复' },
    ]);
    const page = await service.getMessagesByRounds(11, 2, null, { afterMessageId: 100 });
    expect(messageRepo.selectUserStartsAfter).toHaveBeenCalledWith(11, 100, 3, null);
    expect(messageRepo.selectRange).toHaveBeenCalledWith(11, 110, 150, undefined, undefined, false);
    expect(page.messages.map((m) => m.id)).toEqual([110, 120, 130, 140]);
    expect(page.hasNewer).toBe(true);
    expect(page.nextAfterMessageId).toBe(130);
    expect(page.hasMore).toBe(false);
  });

  it('afterMessageId at the tail reports no newer rounds', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 100, sessionId: 11, role: 'USER', content: '命中' });
    vi.mocked(messageRepo.selectUserStartsAfter).mockResolvedValue([
      { id: 110, sessionId: 11, role: 'USER' },
    ]);
    vi.mocked(messageRepo.selectRange).mockResolvedValue([
      { id: 110, sessionId: 11, role: 'USER', content: '最后一轮' },
      { id: 120, sessionId: 11, role: 'ASSISTANT', content: '结束' },
    ]);
    const page = await service.getMessagesByRounds(11, 5, null, { afterMessageId: 100 });
    expect(messageRepo.selectRange).toHaveBeenCalledWith(11, 110, null, undefined, undefined, false);
    expect(page.hasNewer).toBe(false);
    expect(page.nextAfterMessageId).toBeNull();
  });

  it('afterMessageId rejects a foreign message and a mixed cursor', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 100, sessionId: 99, role: 'USER', content: 'x' });
    await expect(service.getMessagesByRounds(11, 5, null, { afterMessageId: 100 })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(messageRepo.selectUserStartsAfter).not.toHaveBeenCalled();
    await expect(service.getMessagesByRounds(11, 5, 10, { afterMessageId: 20 })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.getMessagesByRounds(11, 5, null, { aroundMessageId: 5, afterMessageId: 20 })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
  });
  it('aroundRejectsMessageFromAnotherSession', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.findById).mockResolvedValue({ id: 100, sessionId: 99, role: 'ASSISTANT', content: 'x' });
    await expect(service.getMessagesByRounds(11, 5, null, { aroundMessageId: 100 })).rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(messageRepo.selectUserStarts).not.toHaveBeenCalled();
  });

  it('withoutAroundDoesNotReportHasNewer', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectUserStarts).mockResolvedValue([{ id: 5, sessionId: 11, role: 'USER' }]);
    vi.mocked(messageRepo.selectRange).mockResolvedValue([{ id: 5, sessionId: 11, role: 'USER', content: 'x' }]);
    const page = await service.getMessagesByRounds(11, 5, null);
    expect(page.hasNewer).toBeUndefined();
    expect(messageRepo.selectRoundStartForMessage).not.toHaveBeenCalled();
  });
});

describe('SessionService embed source', () => {
  it('marks legacy resident session web -> embed once', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById)
      .mockResolvedValueOnce({ ...session(20, '常驻', 'NORMAL', 9, '2026-08-07 10:00:00'), source: 'web' })
      .mockResolvedValueOnce({ ...session(20, '常驻', 'NORMAL', 9, '2026-08-07 10:00:00'), source: 'embed' });
    const updated = await service.markSessionSource(20, 7, 'embed');
    expect(updated.source).toBe('embed');
    expect(sessionRepo.updateFields).toHaveBeenCalledWith(20, { source: 'embed' });
  });

  it('is idempotent when session is already embed', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById)
      .mockResolvedValue({ ...session(20, '常驻', 'NORMAL', 9, '2026-08-07 10:00:00'), source: 'embed' });
    const updated = await service.markSessionSource(20, 7, 'embed');
    expect(updated.source).toBe('embed');
    expect(sessionRepo.updateFields).not.toHaveBeenCalled();
  });

  it('rejects marking a shared session as embed', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({
      ...session(20, '共享', 'NORMAL', 9, '2026-08-07 10:00:00'),
      source: 'web',
      sharedWorkspaceId: 3,
    });
    await expect(service.markSessionSource(20, 7, 'embed')).rejects.toThrow('共享会话不能改为嵌入来源');
    expect(sessionRepo.updateFields).not.toHaveBeenCalled();
  });

  it('rejects non-embed target and foreign owner', async () => {
    const { service, sessionRepo } = makeService();
    vi.mocked(sessionRepo.findById)
      .mockResolvedValue({ ...session(20, '常驻', 'NORMAL', 9, '2026-08-07 10:00:00'), source: 'web' });
    await expect(service.markSessionSource(20, 7, 'web' as 'embed')).rejects.toThrow();
    expect(sessionRepo.updateFields).not.toHaveBeenCalled();
    await expect(service.markSessionSource(20, 8, 'embed')).rejects.toThrow();
    expect(sessionRepo.updateFields).not.toHaveBeenCalled();
  });

  it('lists sessions by filter with clamped pagination', async () => {
    const { service, sessionRepo } = makeService();
    const page = {
      items: [{ ...session(20, '常驻', 'NORMAL', 9, '2026-08-07 10:00:00'), source: 'embed' }],
      total: 1, offset: 0, limit: 20, hasMore: false,
    };
    vi.mocked(sessionRepo.pageSessionsByFilter).mockResolvedValue(page);
    const result = await service.listSessionsByFilter(7, 9, 'embed', 0, 999);
    expect(sessionRepo.pageSessionsByFilter).toHaveBeenCalledWith(
      { userId: 7, agentId: 9, source: 'embed' }, 0, 50,
    );
    expect(result.items[0].source).toBe('embed');
  });

  it('admin list orders by last activity desc with id tiebreaker', async () => {
    const { service, sessionRepo } = makeService();
    await service.listSessionsForAdmin(1, 10, null, null, null, null, null, null);
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    expect(String(call[4])).toBe('ORDER BY last_activity_at DESC, id DESC');
  });

  it('admin list matches message content and returns match snippets', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    // 消息表只扫一次拿到命中会话 id，再用 id 回填会话表条件
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue([31]);
    vi.mocked(messageRepo.selectFirstMatchingMessages).mockResolvedValue([
      { sessionId: 31, content: '用户反馈登录页面一直报 500 错误' },
    ]);

    const result = await service.listSessionsForAdmin(1, 10, null, null, null, null, '登录页面', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    expect(String(call[2])).toContain('title LIKE');
    expect(String(call[2])).toContain('id IN (?)');
    expect(String(call[2])).not.toContain('EXISTS (SELECT 1 FROM message m');
    expect(String(call[2])).not.toContain('AGAINST');
    expect(call[3]).toEqual(['2026-08-01 00:00:00', '2026-08-08 00:00:00', '%登录页面%', '%登录页面%', 31, 'ACTIVE']);
    expect(result.matchSnippets[31]).toContain('登录页面');
    expect(result.matchSnippets[31]).toContain('500');
  });

  it('admin match snippets strip the IM wrapper on user messages but not on assistant messages', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue([31]);
    vi.mocked(messageRepo.selectFirstMatchingMessages).mockResolvedValue([
      { sessionId: 31, role: 'ASSISTANT', content: '【用户消息】\n张三：日志原文如下，登录失败 3 次' },
    ]);
    const userHit = await service.listSessionsForAdmin(1, 10, null, null, null, null, '登录', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    // 助手消息里的「【用户消息】」是正文字面量（比如它在引用一段 IM 日志），不能当包装剥掉
    expect(userHit.matchSnippets[31]).toContain('【用户消息】');

    vi.mocked(messageRepo.selectFirstMatchingMessages).mockResolvedValue([
      { sessionId: 31, role: 'USER', content: '【用户消息】\n张三：登录一直失败，帮我看看' },
    ]);
    const wrapped = await service.listSessionsForAdmin(1, 10, null, null, null, null, '登录', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    expect(wrapped.matchSnippets[31]).toBe('登录一直失败，帮我看看');
  });

  it('admin list keeps the default 7-day activity window for non-keyword browsing', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-06T10:00:00+08:00'));
    try {
      const { service, sessionRepo, messageRepo } = makeService();
      vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
      await service.listSessionsForAdmin(1, 10, null, null, null, null, null, null);
      const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
      const sql = String(call[2]);
      expect(sql).toContain('last_activity_at >= ?');
      expect(sql).toContain('last_activity_at < ?');
      expect(messageRepo.selectSessionIdsByContentLike).not.toHaveBeenCalled();
      expect(call[3]).toEqual([
        '2026-10-31 00:00:00', '2026-11-07 00:00:00', 'ACTIVE',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('admin keyword search rejects missing explicit dates and preset-only ranges', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    await expect(service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null))
      .rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    await expect(service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, { range: '7D' }))
      .rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(sessionRepo.selectPage).not.toHaveBeenCalled();
    expect(messageRepo.selectSessionIdsByContentLike).not.toHaveBeenCalled();
  });

  it('admin list rejects range=ALL for keyword searches before querying', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    await expect(service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, { range: 'ALL' }))
      .rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    expect(sessionRepo.selectPage).not.toHaveBeenCalled();
    expect(messageRepo.selectSessionIdsByContentLike).not.toHaveBeenCalled();
  });

  it('admin list takes explicit date range over the preset', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, {
      range: '30D',
      dateFrom: '2026-11-01',
      dateTo: '2026-11-06',
    });
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledWith(
      'P单', 'CONVERSATION', '2026-11-01 00:00:00', '2026-11-07 00:00:00', expect.any(Number),
    );
    expect(call[3]).toEqual([
      '2026-11-01 00:00:00', '2026-11-07 00:00:00',
      '%P单%', '%P单%', 'ACTIVE',
    ]);
  });

  it('admin list rejects an unknown activity range', async () => {
    const { service, sessionRepo } = makeService();
    await expect(
      service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, {
        range: '5Y', dateFrom: '2026-08-01', dateTo: '2026-08-07',
      }),
    ).rejects.toThrow('时间范围不合法');
    expect(sessionRepo.selectPage).not.toHaveBeenCalled();
  });

  it('admin list match snippets strip citation markers', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    vi.mocked(messageRepo.selectFirstMatchingMessages).mockResolvedValue([
      { sessionId: 31, content: '截止时间是 11 月 30 日[^1^]，详见通知' },
    ]);

    const result = await service.listSessionsForAdmin(1, 10, null, null, null, null, '截止时间', null, null, null, {
      dateFrom: '2026-08-01', dateTo: '2026-08-07',
    });
    expect(result.matchSnippets[31]).toContain('截止时间是 11 月 30 日');
    expect(result.matchSnippets[31]).not.toContain('[^1^]');
  });

  it('admin list match snippet falls back when keyword is citation marker itself', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    vi.mocked(messageRepo.selectFirstMatchingMessages).mockResolvedValue([
      { sessionId: 31, content: '截止时间是 11 月 30 日[^1^]，详见通知' },
    ]);

    const result = await service.listSessionsForAdmin(1, 10, null, null, null, null, '[^1^]', null, null, null, {
      dateFrom: '2026-08-01', dateTo: '2026-08-07',
    });
    expect(result.matchSnippets[31]).toContain('[^1^]');
  });

  it('admin list without keyword skips message snippet load', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    const result = await service.listSessionsForAdmin(1, 10, null, null, null, null, '  ', null);
    expect(result.matchSnippets).toEqual({});
    expect(messageRepo.selectFirstMatchingMessages).not.toHaveBeenCalled();
  });

  it('admin list keeps the message scan out of the session table SQL', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    await service.listSessionsForAdmin(1, 10, null, null, null, null, '登录页面', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    const sql = String(call[2]);
    // 会话表 SQL 里既不再有全局 MATCH ... AGAINST，也不再有逐会话 EXISTS：
    // 消息表只被扫一次，count 与分页列表只查 3400 行的会话表
    expect(sql).not.toContain('AGAINST');
    expect(sql).not.toContain('MATCH(');
    expect(sql).not.toContain('EXISTS (SELECT 1 FROM message m');
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledTimes(1);
  });

  it('admin list single-char keyword still matches message content', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listSessionsForAdmin(1, 10, null, null, null, null, '的', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    // 单字同样走窗口内单次 LIKE 扫描（不经全文索引）
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledWith(
      '的', 'CONVERSATION', '2026-08-01 00:00:00', '2026-08-08 00:00:00', expect.any(Number),
    );
  });

  it('admin list escapes like wildcards in title and summary match', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listSessionsForAdmin(1, 10, null, null, null, null, '100%', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    // 消息侧与标题/摘要侧都要按 LIKE 转义
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledWith(
      '100\\%', 'CONVERSATION', '2026-08-01 00:00:00', '2026-08-08 00:00:00', expect.any(Number),
    );
    expect(call[3]).toEqual(['2026-08-01 00:00:00', '2026-08-08 00:00:00', '%100\\%%', '%100\\%%', 'ACTIVE']);
  });

  it('admin list returns to per-session EXISTS when matched sessions exceed the cap', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    const { ADMIN_MATCHED_SESSION_LIMIT } = await import('./message-search.js');
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue(
      Array.from({ length: ADMIN_MATCHED_SESSION_LIMIT }, (_, i) => i + 1),
    );
    await service.listSessionsForAdmin(1, 10, null, null, null, null, 'kw', null, null, null, {
      dateFrom: '2026-08-01', dateTo: '2026-08-07',
    });
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    // 一次性列举不下：退回逐会话 EXISTS，宁可慢也不丢命中
    expect(String(call[2])).toContain('EXISTS (SELECT /*+ MAX_EXECUTION_TIME(3000) */ 1 FROM message m');
    expect(String(call[2])).not.toContain('id IN (');
  });

  it('admin list reuses cached keyword hits across pages', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue([31]);
    await service.listSessionsForAdmin(1, 10, null, null, null, null, 'keyword', null, null, null, {
      dateFrom: '2026-08-01', dateTo: '2026-08-07',
    });
    await service.listSessionsForAdmin(2, 10, null, null, null, null, 'keyword', null, null, null, {
      dateFrom: '2026-08-01', dateTo: '2026-08-07',
    });
    // 同条件翻页不再重扫消息表
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledTimes(1);
    expect(sessionRepo.selectPage).toHaveBeenCalledTimes(2);
    const second = vi.mocked(sessionRepo.selectPage).mock.calls[1];
    expect(String(second[2])).toContain('id IN (?)');
  });

  it('admin list defaults to conversation-only message match', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue([31]);
    await service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    // 召回与片段都只认对话双方
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledWith(
      'P单', 'CONVERSATION', '2026-08-01 00:00:00', '2026-08-08 00:00:00', expect.any(Number),
    );
    expect(messageRepo.selectFirstMatchingMessages).toHaveBeenCalledWith([31], 'P单', 'CONVERSATION', '2026-08-01 00:00:00', '2026-08-08 00:00:00');
  });

  it('admin list message scope ALL keeps tool output searchable', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({
      records: [session(31, '排障会话', 'NORMAL', 9, '2026-08-07 10:00:00')],
      total: 1,
    });
    vi.mocked(messageRepo.selectSessionIdsByContentLike).mockResolvedValue([31]);
    await service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, 'all', null, { dateFrom: '2026-08-01', dateTo: '2026-08-07' });
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledWith(
      'P单', 'ALL', '2026-08-01 00:00:00', '2026-08-08 00:00:00', expect.any(Number),
    );
    expect(messageRepo.selectFirstMatchingMessages).toHaveBeenCalledWith([31], 'P单', 'ALL', '2026-08-01 00:00:00', '2026-08-08 00:00:00');
  });

  it('admin list rejects unknown message scope', async () => {
    const { service, sessionRepo } = makeService();
    await expect(
      service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, 'TOOL'),
    ).rejects.toThrow('搜索范围不合法');
    expect(sessionRepo.selectPage).not.toHaveBeenCalled();
  });

  it('admin list allows ALL only without a keyword and never scans messages', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listSessionsForAdmin(1, 10, null, null, null, null, null, null, null, null, { range: 'ALL' });
    const call = vi.mocked(sessionRepo.selectPage).mock.calls[0];
    expect(String(call[2])).not.toContain('last_activity_at >=');
    expect(call[3]).toEqual(['ACTIVE']);
    expect(messageRepo.selectSessionIdsByContentLike).not.toHaveBeenCalled();
    expect(messageRepo.selectFirstMatchingMessages).not.toHaveBeenCalled();
  });

  it('admin list rejects keyword windows longer than ninety days or missing a boundary', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    for (const options of [
      { dateFrom: '2026-01-01', dateTo: '2026-04-01' },
      { dateFrom: '2026-01-01' },
      { dateTo: '2026-01-08' },
    ]) {
      await expect(service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, options))
        .rejects.toMatchObject({ code: ErrorCode.PARAM_INVALID.code });
    }
    expect(sessionRepo.selectPage).not.toHaveBeenCalled();
    expect(messageRepo.selectSessionIdsByContentLike).not.toHaveBeenCalled();
  });

  it('admin list accepts an explicit historical keyword window', async () => {
    const { service, sessionRepo, messageRepo } = makeService();
    vi.mocked(sessionRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listSessionsForAdmin(1, 10, null, null, null, null, 'P单', null, null, null, {
      dateFrom: '2026-01-01', dateTo: '2026-01-07',
    });
    expect(messageRepo.selectSessionIdsByContentLike).toHaveBeenCalledWith(
      'P单', 'CONVERSATION', '2026-01-01 00:00:00', '2026-01-08 00:00:00', expect.any(Number),
    );
    expect(vi.mocked(sessionRepo.selectPage).mock.calls[0][3]).toEqual([
      '2026-01-01 00:00:00', '2026-01-08 00:00:00', '%P单%', '%P单%', 'ACTIVE',
    ]);
  });
});

describe('SessionService session group filtering', () => {
  /**
   * 回归：round 1 BUG-4。分组预览按 SessionGroupKey.of() 分组，「展开更多」按
   * applyFilter() 过滤，两端口径漂移时同一会话会在预览里出现一次、展开后却多出
   * 一条（total 对不上、分页偏移错乱）。这里用 testing/sql-where.ts 的求值器
   * 代替 MySQL，驱动真实 SessionService 的两个列表接口互相对照。
   *
   * 行同时带 SQL 列名（WHERE 求值用）与 camelCase 字段（of() 读取用）。
   */
  function groupRow(over: Record<string, unknown>): Session {
    const base: Record<string, unknown> = {
      id: 1,
      user_id: 7, userId: 7,
      title: '会话',
      session_type: 'NORMAL', sessionType: 'NORMAL',
      status: 'ACTIVE',
      phase: 'IDLE',
      agent_id: 9, agentId: 9,
      execution_mode: 'CLOUD', executionMode: 'CLOUD',
      workspace: '/data/workspace/projects/proj',
      project_key: null, projectKey: null,
      source: null,
      updated_at: '2026-10-13 10:00:00', updatedAt: '2026-10-13 10:00:00',
    };
    const merged = { ...base, ...over };
    // 两套命名保持同值，避免 spec 自身因命名不一致误判
    merged.userId = merged.user_id;
    merged.sessionType = merged.session_type;
    merged.agentId = merged.agent_id;
    merged.executionMode = merged.execution_mode;
    merged.projectKey = merged.project_key;
    return merged as unknown as Session;
  }

  function mockGroupRepo(rows: Session[]) {
    const { service, sessionRepo } = makeService();
    const sqlRows = rows as unknown as SqlRow[];
    vi.mocked(sessionRepo.list).mockImplementation(
      async (whereSql: string, params: unknown[]) => whereFilter(whereSql, params, sqlRows) as unknown as Session[],
    );
    vi.mocked(sessionRepo.count).mockImplementation(
      async (whereSql: string, params: unknown[]) => whereFilter(whereSql, params, sqlRows).length,
    );
    return { service };
  }

  it('嵌入 SDK 会话只出现在 EMBED 分组，不挤进同工作区的 CLOUD 分组', async () => {
    const normal = groupRow({ id: 1, title: '普通会话' });
    const embedded = groupRow({ id: 2, title: '嵌入会话', source: 'embed' });
    const { service } = mockGroupRepo([normal, embedded]);

    // 1) 分组预览：EMBED 与 CLOUD:<ws> 各一条，互不重叠
    const groups = await service.listSessionGroups(7, null, null, 5);
    const byKey = new Map(groups.map((g) => [g.key, g]));
    expect([...byKey.keys()].sort()).toEqual(['CLOUD:/data/workspace/projects/proj', 'EMBED:9']);
    expect(byKey.get('CLOUD:/data/workspace/projects/proj')!.total).toBe(1);
    expect(byKey.get('EMBED:9')!.total).toBe(1);

    // 2) 展开 CLOUD 分组：只能拿到普通会话，不能把嵌入会话也带出来
    const cloudPage = await service.listSessionsByGroup(7, 'CLOUD:/data/workspace/projects/proj', null, null, 0, 20);
    expect(cloudPage.total).toBe(1);
    expect(cloudPage.items.map((s) => s.id)).toEqual([1]);

    // 3) 展开 EMBED 分组：只能拿到嵌入会话
    const embedPage = await service.listSessionsByGroup(7, 'EMBED:9', null, null, 0, 20);
    expect(embedPage.total).toBe(1);
    expect(embedPage.items.map((s) => s.id)).toEqual([2]);
  });

  it('临时工作区桶不含 embed 会话（含 workspace 为 NULL 的 embed 行）', async () => {
    // embed 会话的 workspace 可能是 NULL（早期创建）或 {root}/{userId}/{sessionId}
    // （create-app.ts 的自动工作区）；of() 一律分流到 EMBED:<agentId>，
    // CLOUD:临时工作区 桶必须把两类 embed 都排除在外
    const temp = groupRow({ id: 1, title: '临时会话', workspace: null });
    const embeddedNull = groupRow({ id: 2, title: '嵌入会话(无工作区)', source: 'embed', workspace: null });
    const embeddedAuto = groupRow({ id: 3, title: '嵌入会话(自动工作区)', source: 'embed', workspace: '/data/workspace/9/42' });
    const { service } = mockGroupRepo([temp, embeddedNull, embeddedAuto]);

    const groups = await service.listSessionGroups(7, null, null, 5);
    const byKey = new Map(groups.map((g) => [g.key, g]));
    expect([...byKey.keys()].sort()).toEqual([CLOUD_TEMP, 'EMBED:9']);
    expect(byKey.get(CLOUD_TEMP)!.total).toBe(1);

    const page = await service.listSessionsByGroup(7, CLOUD_TEMP, null, null, 0, 20);
    expect(page.items.map((s) => s.id)).toEqual([1]);
  });

  it('飞书私聊会话只出现在 FEISHU_PRIVATE 分组', async () => {
    // 形态与生产一致：飞书私聊 workspace 在 {root}/feishu-chat/{账号}/private-{userId} 下
    const feishuPrivate = groupRow({
      id: 3, title: '飞书私聊',
      project_key: 'feishu-1-private-5', projectKey: 'feishu-1-private-5',
      workspace: '/data/workspace/feishu-chat/1/private-5',
    });
    const { service } = mockGroupRepo([feishuPrivate]);

    const groups = await service.listSessionGroups(7, null, null, 5);
    expect(groups.map((g) => g.key)).toEqual(['FEISHU_PRIVATE:9']);

    const page = await service.listSessionsByGroup(7, 'FEISHU_PRIVATE:9', null, null, 0, 20);
    expect(page.items.map((s) => s.id)).toEqual([3]);
  });
});

describe('SessionService fork cut point', () => {
  it('findOwnedMessage returns the message only when it belongs to the session', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectValidBoundaryMessage).mockResolvedValue(message(77, 20, 'reply'));
    expect(await service.findOwnedMessage(20, 77)).toEqual(message(77, 20, 'reply'));
    expect(messageRepo.selectValidBoundaryMessage).toHaveBeenCalledWith(20, 77);

    vi.mocked(messageRepo.selectValidBoundaryMessage).mockResolvedValue(null);
    expect(await service.findOwnedMessage(20, 78)).toBeNull();
  });
});

describe('SessionService getRecentUserMessages', () => {
  it('倒序查询、内存过滤非真实用户消息（系统注入 / 空内容）后正序返回', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectRecentUserMessages).mockResolvedValue([
      { id: 30, sessionId: 20, role: 'USER', content: '<system-notice>\n第 5 轮提醒\n</system-notice>' },
      { id: 29, sessionId: 20, role: 'USER', content: '真正的用户消息 B' },
      { id: 28, sessionId: 20, role: 'USER', content: '   ' },
      { id: 27, sessionId: 20, role: 'USER', content: '[{"type":"text","text":"多模态用户消息 A"}]' },
    ]);
    const rows = await service.getRecentUserMessages(20, 2);

    // 30 / 28 被过滤；27（多模态数组）与 29 都是真实用户消息，返回时翻转为正序
    expect(rows.map((row) => row.id)).toEqual([27, 29]);
    expect(messageRepo.selectRecentUserMessages).toHaveBeenCalledTimes(1);
    expect(messageRepo.selectRecentUserMessages).toHaveBeenCalledWith(20, 50, null);
  });

  it('非真实消息占满一批时按游标继续向前扫描，保证凑满 limit 条', async () => {
    const { service, messageRepo } = makeService();
    const noise = Array.from({ length: 50 }, (_, i) => ({ id: 1000 - i, sessionId: 20, role: 'USER', content: null }));
    vi.mocked(messageRepo.selectRecentUserMessages)
      .mockResolvedValueOnce(noise)
      .mockResolvedValueOnce([{ id: 900, sessionId: 20, role: 'USER', content: 'target' }]);

    const rows = await service.getRecentUserMessages(20, 1);

    expect(rows.map((row) => row.id)).toEqual([900]);
    expect(messageRepo.selectRecentUserMessages).toHaveBeenNthCalledWith(1, 20, 50, null);
    expect(messageRepo.selectRecentUserMessages).toHaveBeenNthCalledWith(2, 20, 50, 951);
  });

  it('limit 下限收敛为 1，负数不会返回空', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectRecentUserMessages).mockResolvedValue([
      { id: 2, sessionId: 20, role: 'USER', content: 'b' },
      { id: 1, sessionId: 20, role: 'USER', content: 'a' },
    ]);
    const rows = await service.getRecentUserMessages(20, -3);
    expect(rows.map((row) => row.id)).toEqual([2]);
  });

  it('没有用户消息时返回空数组', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectRecentUserMessages).mockResolvedValue([]);
    expect(await service.getRecentUserMessages(20, 1)).toEqual([]);
  });
});

describe('SessionService 客户端模型可选（技术方案 2026-11-24 §6.3）', () => {
  const AGENT_ID = 5;
  const AGENT_DEFAULT_MODEL = 30;
  const HIDDEN_MODEL = 31;
  const DISABLED_MODEL = 32;

  function setAgent(overrides: Partial<{ defaultModelId: number | null }> = {}) {
    return { id: AGENT_ID, name: 'A', enabled: 1, ...overrides };
  }

  function setModels(
    lookup: ReturnType<typeof makeService>['modelLookup'],
  ) {
    vi.mocked(lookup.findById).mockImplementation(async (id: number) => {
      if (id === AGENT_DEFAULT_MODEL) return { id, name: 'default', status: 1, clientVisible: 0 } as never;
      if (id === HIDDEN_MODEL) return { id, name: 'hidden', status: 1, clientVisible: 0 } as never;
      if (id === DISABLED_MODEL) return { id, name: 'off', status: 0, clientVisible: 1 } as never;
      return null;
    });
  }

  it('createSession：不可见且非 Agent 默认模型 → 拒绝', async () => {
    const { service, agentLookup, modelLookup } = makeService();
    vi.mocked(agentLookup.findById).mockResolvedValue(setAgent({ defaultModelId: AGENT_DEFAULT_MODEL }) as never);
    setModels(modelLookup);
    await expect(service.createSession(
      7, AGENT_ID, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, HIDDEN_MODEL,
      null, null, null, null, null, null, null, { enforceClientModel: true },
    )).rejects.toBeInstanceOf(BusinessException);
  });

  it('createSession：Agent 默认模型即使是隐形的也放行', async () => {
    const { service, sessionRepo, agentLookup, modelLookup } = makeService();
    vi.mocked(agentLookup.findById).mockResolvedValue(setAgent({ defaultModelId: AGENT_DEFAULT_MODEL }) as never);
    setModels(modelLookup);
    const created = await service.createSession(
      7, AGENT_ID, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, AGENT_DEFAULT_MODEL,
      null, null, null, null, null, null, null, { enforceClientModel: true },
    );
    expect(created.modelId).toBe(AGENT_DEFAULT_MODEL);
    expect(sessionRepo.insert).toHaveBeenCalled();
  });

  it('createSession：停用模型与不存在模型都拒绝', async () => {
    const { service, agentLookup, modelLookup } = makeService();
    vi.mocked(agentLookup.findById).mockResolvedValue(setAgent() as never);
    setModels(modelLookup);
    await expect(service.createSession(
      7, AGENT_ID, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, DISABLED_MODEL,
      null, null, null, null, null, null, null, { enforceClientModel: true },
    )).rejects.toBeInstanceOf(BusinessException);
    await expect(service.createSession(
      7, AGENT_ID, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, 999,
      null, null, null, null, null, null, null, { enforceClientModel: true },
    )).rejects.toBeInstanceOf(BusinessException);
  });

  it('createSession：内部通道（飞书/钉钉等）不传 enforceClientModel 时隐藏/停用模型都放行', async () => {
    const { service, agentLookup, modelLookup } = makeService();
    vi.mocked(agentLookup.findById).mockResolvedValue(setAgent() as never);
    setModels(modelLookup);
    // 机器人配置了「仅管理端」模型：需求要求关掉可见性后渠道照常可用
    const created = await service.createSession(
      7, AGENT_ID, 't', 'LOCAL', '/tmp/ws', null, null, null, null, null, HIDDEN_MODEL,
    );
    expect(created.modelId).toBe(HIDDEN_MODEL);
    expect(modelLookup.findById).not.toHaveBeenCalled();
  });

  it('createSession：不传 modelId 不查模型', async () => {
    const { service, agentLookup, modelLookup } = makeService();
    vi.mocked(agentLookup.findById).mockResolvedValue(setAgent() as never);
    await service.createSession(7, AGENT_ID, 't', 'LOCAL', '/tmp/ws');
    expect(modelLookup.findById).not.toHaveBeenCalled();
  });

  it('updateRuntimeStatus 合并瞬态字段，null 清空，同会话按调用顺序串行', async () => {
    const { service, sessionRepo } = makeService();
    let stored: string | null = null;
    vi.mocked(sessionRepo.findById).mockImplementation(async () => ({ id: 11, runtimeStatusJson: stored } as never));
    let releaseFirst: () => void = () => {};
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let writes = 0;
    vi.mocked(sessionRepo.updateFields).mockImplementation(async (_id, fields) => {
      writes += 1;
      if (writes === 1) await firstGate;
      stored = (fields.runtimeStatusJson as string | null) ?? null;
      return 1;
    });

    const compacting = { type: 'session', messageCount: 8, estimatedTokens: 1000 };
    const first = service.updateRuntimeStatus(11, { compacting });
    const waiting = { phase: 'stream_data', elapsedSeconds: 2 };
    const second = service.updateRuntimeStatus(11, { llmWaiting: waiting, llmRetry: null });
    for (let i = 0; i < 10 && writes < 1; i++) await Promise.resolve();
    expect(writes).toBe(1);
    releaseFirst();
    await first;
    await second;
    expect(JSON.parse(stored!)).toEqual({ compacting, llmWaiting: waiting });

    await service.updateRuntimeStatus(11, {
      llmRetry: { reason: 'rate', attempt: 1, maxRetries: 3, delaySeconds: 2 },
      llmWaiting: null,
    });
    expect(JSON.parse(stored!)).toEqual({
      compacting,
      llmRetry: { reason: 'rate', attempt: 1, maxRetries: 3, delaySeconds: 2 },
    });

    stored = 'not-json';
    await service.updateRuntimeStatus(11, { llmWaiting: waiting });
    expect(JSON.parse(stored!)).toEqual({ llmWaiting: waiting });

    await service.updateRuntimeStatus(11, { llmWaiting: null });
    expect(stored).toBeNull();
    await service.updateRuntimeStatus(11, null);
    expect(stored).toBeNull();
  });

  it('updateModelId：不可见非默认拒绝；Agent 默认模型放行', async () => {
    const { service, sessionRepo, agentLookup, modelLookup } = makeService();
    vi.mocked(sessionRepo.findById).mockResolvedValue({ id: 11, userId: 7, agentId: AGENT_ID, status: 'ACTIVE' } as never);
    vi.mocked(agentLookup.findById).mockResolvedValue(setAgent({ defaultModelId: AGENT_DEFAULT_MODEL }) as never);
    setModels(modelLookup);

    await expect(service.updateModelId(11, HIDDEN_MODEL)).rejects.toBeInstanceOf(BusinessException);
    expect(sessionRepo.updateFields).not.toHaveBeenCalledWith(11, { modelId: HIDDEN_MODEL });

    await service.updateModelId(11, AGENT_DEFAULT_MODEL);
    expect(sessionRepo.updateFields).toHaveBeenCalledWith(11, { modelId: AGENT_DEFAULT_MODEL });
  });
});

describe('SessionService 最近一条 ASSISTANT 回复（渠道终态单条查询）', () => {
  it('getLatestAssistantReply 走单条查询并去引用角标，不调用 getMessages', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestAssistantMessage).mockResolvedValue({ id: 12, content: '结论[^1^]，详见通知[^2^]。' });
    expect(await service.getLatestAssistantReply(7, 'fallback')).toBe('结论，详见通知。');
    expect(messageRepo.selectLatestAssistantMessage).toHaveBeenCalledWith(7);
    expect(messageRepo.listBySession).not.toHaveBeenCalled();
  });

  it('getLatestAssistantReply 无 ASSISTANT 消息时回退 fallback；正文为空串时不回退（与 channelAssistantReply 同口径）', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestAssistantMessage).mockResolvedValue(null);
    expect(await service.getLatestAssistantReply(7, 'fallback')).toBe('fallback');
    vi.mocked(messageRepo.selectLatestAssistantMessage).mockResolvedValue({ id: 13, content: '' });
    expect(await service.getLatestAssistantReply(7, 'fallback')).toBe('');
  });

  it('getLatestAssistantReplyWithId 返回最后一条 ASSISTANT 的 id 与正文；无消息时 id 为 null', async () => {
    const { service, messageRepo } = makeService();
    vi.mocked(messageRepo.selectLatestAssistantMessage).mockResolvedValue({ id: 12, content: '回复[^1^]' });
    expect(await service.getLatestAssistantReplyWithId(7, 'fallback')).toEqual({ text: '回复', messageId: 12 });
    vi.mocked(messageRepo.selectLatestAssistantMessage).mockResolvedValue(null);
    expect(await service.getLatestAssistantReplyWithId(7, 'fallback')).toEqual({ text: 'fallback', messageId: null });
  });
});
