import { describe, expect, it, vi } from 'vitest';
import { FileChangeRepository, MessageRepository, SessionRepository } from './session.repository.js';

function mockDb(queryOne: unknown = null, query: unknown[] = []) {
  return {
    query: vi.fn(async () => query),
    queryOne: vi.fn(async () => queryOne),
    execute: vi.fn(async () => ({ affectedRows: 1, insertId: 9 })),
    insert: vi.fn(async () => 42),
    updateById: vi.fn(async () => undefined),
  };
}

describe('SessionRepository', () => {
  it('covers find insert update lock list page and search', async () => {
    const db = mockDb({ id: 7, title: 't' }, [{ id: 7 }]);
    const repo = new SessionRepository(db as never);
    expect(await repo.findById(7)).toEqual({ id: 7, title: 't' });
    expect(await repo.selectById(7)).toEqual({ id: 7, title: 't' });
    expect(await repo.selectByPhase('RUNNING')).toEqual([{ id: 7 }]);
    expect(await repo.listSideTasks(1)).toEqual([{ id: 7 }]);
    expect(await repo.findActiveByUserAndProjectKey(1, 'p')).toEqual({ id: 7, title: 't' });
    expect(await repo.lockActiveSessionById(7)).toBe(7);
    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.lockActiveSessionById(8)).toBeNull();

    const session = { userId: 1, title: 'n', isGit: true } as never;
    expect(await repo.insert(session)).toBe(42);
    await repo.updateById({ id: 42, userId: 1, isGit: false } as never);
    await repo.updateById({ userId: 1 } as never);
    expect(await repo.updateFields(42, {})).toBe(0);
    expect(await repo.updateFields(42, { title: 'x' })).toBe(1);
    expect(await repo.updateWhere({}, 'id=?', [1])).toBe(0);
    expect(await repo.updateWhere({ phase: 'RUNNING' }, 'id=?', [1])).toBe(1);
    expect(await repo.claimRunningIfIdle(42)).toBe(1);
    // CAS：仅当 phase 落在给定集合内才改写，且刷新 last_activity_at。
    expect(await repo.markPhaseIfIn(42, 'RESUMING', ['RUNNING', 'RESUMING'])).toBe(1);
    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining("phase IN (?, ?)"),
      expect.arrayContaining(['RESUMING', 42, 'RUNNING']),
    );
    expect(await repo.markPhaseIfIn(42, 'RESUMING', [])).toBe(0);
    expect(await repo.updateTitleIfPlaceholder(42, 'NORMAL', '未命名会话', '新标题', '2026-08-18 12:00:00')).toBe(1);
    expect(db.execute).toHaveBeenCalledWith(
      expect.stringContaining("session_type = ? AND (title = ? OR title IS NULL OR TRIM(title) = '')"),
      expect.arrayContaining(['新标题', '2026-08-18 12:00:00', 42, 'NORMAL', '未命名会话']),
    );
    await repo.logicalDelete(42);
    db.queryOne.mockResolvedValueOnce({ cnt: 7 });
    expect(await repo.count('user_id=?', [1])).toBe(7);
    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.count('user_id=?', [1])).toBe(0);
    const page = await repo.selectPage(1, 20, 'user_id=?', [1], 'ORDER BY id');
    expect(page.records).toEqual([{ id: 7 }]);
    db.query.mockResolvedValueOnce([{ id: 7 }]).mockResolvedValueOnce([]);
    await repo.selectUserSearchCandidates({
      userId: 1, agentId: null, sessionType: null,
      activeFrom: '2026-10-01 00:00:00', activeToExclusive: '2026-10-08 00:00:00',
    }, 500, 1500);
    expect(db.query).toHaveBeenCalled();
  });

  const candidateFilter = {
    userId: 7, agentId: 9, sessionType: 'NORMAL' as const,
    activeFrom: '2026-10-01 00:00:00', activeToExclusive: '2026-10-08 00:00:00',
  };
  const matchedRow = {
    sessionId: '31', title: '命中', sessionType: 'NORMAL', parentSessionId: null,
    updatedAt: '2026-10-07 10:00:00', phase: 'IDLE', status: 'ACTIVE', agentId: '9',
  };
  const matchedSession = {
    sessionId: 31, title: '命中', sessionType: 'NORMAL', parentSessionId: null,
    updatedAt: '2026-10-07 10:00:00', phase: 'IDLE', status: 'ACTIVE', agentId: 9,
  };

  it('selectUserSearchCandidates bounds USER-only candidates with indexed activity and safe SQL', async () => {
    const db = mockDb(null, [{ id: '31' }]);
    const repo = new SessionRepository(db as never);
    // 多取 1 个只为判断是否触顶：候选 SQL 的 LIMIT = scanSessions + 1
    await expect(repo.selectUserSearchCandidates(candidateFilter, 500, 1500)).resolves.toEqual({
      ids: [31], limitReached: false,
    });
    const [candidateSql, candidateParams] = db.query.mock.calls[0] as [string, unknown[]];
    expect(candidateSql).toContain('MAX_EXECUTION_TIME(1500)');
    expect(candidateSql).toContain('LIMIT 501');
    expect(candidateSql).toContain("session_type IN ('NORMAL', 'SIDE_TASK')");
    expect(candidateSql).toContain('last_activity_at >= ? AND last_activity_at < ?');
    expect(candidateSql).toContain('p.user_id = session.user_id');
    expect(candidateSql).toContain('ORDER BY last_activity_at DESC, id DESC');
    expect(candidateParams).toEqual([7, 7, candidateFilter.activeFrom, candidateFilter.activeToExclusive, 9, 'NORMAL']);
  });

  it('selectUserSearchCandidates reports candidate overflow without keeping the 501st session', async () => {
    const db = mockDb();
    db.query.mockResolvedValueOnce(Array.from({ length: 501 }, (_, index) => ({ id: index + 1 })));
    const repo = new SessionRepository(db as never);
    const result = await repo.selectUserSearchCandidates({
      userId: 7, agentId: null, sessionType: null,
      activeFrom: '2026-10-01 00:00:00', activeToExclusive: '2026-10-02 00:00:00',
    }, 500, 1500);
    expect(result.limitReached).toBe(true);
    expect(result.ids).toHaveLength(500);
    expect(result.ids).not.toContain(501);
  });

  it('selectUserSearchCandidates omits optional agent and type predicates when absent', async () => {
    const db = mockDb();
    const repo = new SessionRepository(db as never);
    await repo.selectUserSearchCandidates({
      userId: 7, agentId: null, sessionType: null,
      activeFrom: '2026-10-01 00:00:00', activeToExclusive: '2026-10-02 00:00:00',
    }, 500, 1500);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('agent_id = ?');
    expect(sql).not.toContain('session_type = ?');
    expect(params).toEqual([7, 7, '2026-10-01 00:00:00', '2026-10-02 00:00:00']);
  });

  it('selectContentMatchedSessions matches USER messages per candidate batch without a result cap', async () => {
    const db = mockDb(null, [matchedRow]);
    const repo = new SessionRepository(db as never);
    const input = {
      userId: 7, candidateIds: [31], escapedKeyword: '100\\%',
      createdFrom: '2026-10-01 00:00:00', createdToExclusive: '2026-10-08 00:00:00', timeoutMs: 1200,
    };
    await expect(repo.selectContentMatchedSessions(input)).resolves.toEqual([matchedSession]);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    // 时限取调用方给的剩余预算；一批最多 100 个候选，命中多少返回多少，不再 LIMIT 21
    expect(sql).toContain('MAX_EXECUTION_TIME(1200)');
    expect(sql).toContain('s.id IN (?)');
    expect(sql).not.toContain('LIMIT');
    expect(sql).toContain("m.role = 'USER'");
    expect(sql).toContain('m.deleted = 0');
    expect(sql).toContain('m.created_at >= ? AND m.created_at < ?');
    expect(sql).toContain("m.content LIKE CONCAT('%', ?, '%') ESCAPE");
    expect(sql).toContain('ORDER BY s.last_activity_at DESC, s.id DESC');
    for (const forbidden of ['MATCH', 'AGAINST', 'COUNT', 'GROUP BY', 'OFFSET']) {
      expect(sql.toUpperCase()).not.toContain(forbidden);
    }
    expect(sql).toContain('shared_workspace_member');
    expect(params).toEqual([7, 7, 31, input.createdFrom, input.createdToExclusive, '100\\%']);
  });

  it('selectContentMatchedSessions / WithSnippet skip the database for an empty batch and allow an open time window', async () => {
    const db = mockDb();
    const repo = new SessionRepository(db as never);
    const input = { userId: 7, candidateIds: [], escapedKeyword: 'kw', createdFrom: null, createdToExclusive: null, timeoutMs: 1500 };
    await expect(repo.selectContentMatchedSessions(input)).resolves.toEqual([]);
    await expect(repo.selectContentMatchesWithSnippet(input)).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalled();

    // 工作区范围的列表过滤不限时间：两个边界为空 = 不拼消息时间窗
    await repo.selectContentMatchedSessions({ ...input, candidateIds: [31] });
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).not.toContain('m.created_at');
    expect(params).toEqual([7, 7, 31, 'kw']);
  });

  it('selectContentMatchesWithSnippet returns the latest matching USER message per session with an 8192-char prefix', async () => {
    const db = mockDb(null, [{ sessionId: '31', hitContent: '登录一直失败' }]);
    const repo = new SessionRepository(db as never);
    await expect(repo.selectContentMatchesWithSnippet({
      userId: 7, candidateIds: [31, 32], escapedKeyword: '登\\%录',
      createdFrom: '2026-10-01 00:00:00', createdToExclusive: '2026-10-08 00:00:00', timeoutMs: 900,
    })).resolves.toEqual([{ sessionId: 31, hitContent: '登录一直失败' }]);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('MAX_EXECUTION_TIME(900)');
    // 每个会话只取最近一条命中：窗口函数按会话分区、消息 id 倒序
    expect(sql).toContain('ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.id DESC)');
    expect(sql).toContain('WHERE t.rn = 1');
    expect(sql).toContain('LEFT(m.content, 8192)');
    expect(sql).toContain("m.role = 'USER'");
    expect(sql).toContain('m.deleted = 0');
    expect(sql).toContain('m.created_at >= ? AND m.created_at < ?');
    expect(sql).toContain("m.content LIKE CONCAT('%', ?, '%') ESCAPE");
    expect(sql).toContain('shared_workspace_member');
    expect(sql).toContain('s.deleted = 0');
    for (const forbidden of ['MATCH', 'AGAINST', 'COUNT', 'GROUP BY', 'OFFSET', 'LIMIT']) {
      expect(sql.toUpperCase()).not.toContain(forbidden);
    }
    expect(params).toEqual([
      7, 7, 31, 32, '2026-10-01 00:00:00', '2026-10-08 00:00:00', '登\\%录',
    ]);
  });

  it('selectSessionIds appends the soft-delete guard and only emits LIMIT when asked', async () => {
    const db = mockDb(null, [{ id: '12' }, { id: 7 }]);
    const repo = new SessionRepository(db as never);
    const whereSql = 'user_id = ? AND (title LIKE ? ESCAPE \'\\\\\' OR summary LIKE ? ESCAPE \'\\\\\')';
    await expect(repo.selectSessionIds(whereSql, [7, '%a%', '%a%'], 'ORDER BY last_activity_at DESC, id DESC', 3))
      .resolves.toEqual([12, 7]);
    const [limitedSql, limitedParams] = db.query.mock.calls[0] as [string, unknown[]];
    expect(limitedSql).toBe(
      "SELECT id FROM `session` WHERE user_id = ? AND (title LIKE ? ESCAPE '\\\\' OR summary LIKE ? ESCAPE '\\\\') AND deleted = 0 ORDER BY last_activity_at DESC, id DESC LIMIT 3",
    );
    expect(limitedParams).toEqual([7, '%a%', '%a%']);

    // 标题通道要完整结果：不传 limit 就不带 LIMIT
    await repo.selectSessionIds(whereSql, [7, '%a%', '%a%'], 'ORDER BY last_activity_at DESC, id DESC');
    expect(String(db.query.mock.calls[1][0])).not.toContain('LIMIT');
    // 非有限数（NaN / Infinity）按「不限」处理，不会拼出 LIMIT NaN 这类非法语句；小数向下取整、最小 1
    await repo.selectSessionIds('user_id = ?', [7], 'ORDER BY id', Number.NaN);
    expect(String(db.query.mock.calls[2][0])).not.toContain('LIMIT');
    await repo.selectSessionIds('user_id = ?', [7], 'ORDER BY id', 2.7);
    expect(String(db.query.mock.calls[3][0])).toContain('LIMIT 2');
    await repo.selectSessionIds('user_id = ?', [7], 'ORDER BY id', 0);
    expect(String(db.query.mock.calls[4][0])).toContain('LIMIT 1');
  });

  it('insert 落列：未声明来源落 web，客户端自报值原样落库', async () => {
    const db = mockDb();
    const repo = new SessionRepository(db as never);
    await repo.insert({ userId: 1, title: 't' } as never);
    expect(db.insert).toHaveBeenCalledWith('session', expect.objectContaining({ source: 'web' }));
    await repo.insert({ userId: 1, title: 't', source: 'cli' } as never);
    expect(db.insert).toHaveBeenLastCalledWith('session', expect.objectContaining({ source: 'cli' }));
  });
});

describe('MessageRepository', () => {
  it('covers insert update list delete and search', async () => {
    const db = mockDb({ id: 3, content: 'hi' }, [{ id: 3 }]);
    const repo = new MessageRepository(db as never);
    expect(await repo.findById(3)).toEqual({ id: 3, content: 'hi' });
    const msg = { sessionId: 1, role: 'USER', content: 'hi' } as never;
    expect(await repo.insert(msg)).toBe(42);
    await repo.updateById({ id: 3, content: 'x' } as never);
    await repo.updateById({ content: 'x' } as never);
    expect(await repo.listBySession(1)).toEqual([{ id: 3 }]);
    expect(await repo.selectMessagesAfterId(1, 2)).toEqual([{ id: 3 }]);
    expect(await repo.selectValidBoundaryMessage(1, 3)).toEqual({ id: 3, content: 'hi' });
    await repo.selectThroughMessage(1, null);
    await repo.selectThroughMessage(1, 3);
    expect(db.query.mock.calls.some(([sql]: [string]) => sql.includes('id <= ?'))).toBe(true);
    db.queryOne.mockResolvedValueOnce({ mx: 9 });
    expect(await repo.selectMaxMessageId(1)).toBe(9);
    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.selectMaxMessageId(1)).toBe(0);
    // 分叉历史里的用户消息都是复制来的（source_session_id 非空），不算「更早的用户消息」
    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.hasOwnEarlierUserMessage(1, 3)).toBe(false);
    db.queryOne.mockResolvedValueOnce({ id: 2 });
    expect(await repo.hasOwnEarlierUserMessage(1, 3)).toBe(true);
    await repo.selectUserStarts(1, 10, 5);
    await repo.selectUserStartsAfter(1, 10, 5);
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('id > ?');
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('ORDER BY id ASC');
    await repo.selectUserStarts(1, null, 5);
    await repo.selectRange(1, 1, 10);
    await repo.selectRange(1, 1, null);
    await repo.selectUserStarts(1, null, 5, 9);
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('id <= ?');
    await repo.selectRange(1, 1, null, 9);
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('id <= ?');
    await repo.selectUserStarts(1, null, 5, null, 99);
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('source_session_id <> ?');
    await repo.selectRange(1, 1, null, null, 99);
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('source_session_id <> ?');
    // 管理端 compact 投影：metadata 去掉图片 base64，且保留 VO 需要的列
    await repo.selectRange(1, 1, null, null, null, true);
    const compactSql = String(db.query.mock.calls.at(-1)?.[0]);
    expect(compactSql).toContain('JSON_REMOVE(metadata');
    expect(compactSql).toContain('thinking_content');
    expect(compactSql).toContain('sender_user_id');
    expect(compactSql).not.toContain('SELECT *');
    await repo.logicalDeleteById(3);
    await repo.deleteById(3);
    await repo.logicalDeleteBySession(1);
    await repo.logicalDeleteAfter(1, 2);
    await repo.selectLast(1);
    await repo.deleteFromId(1, 2);
    expect(await repo.selectUserSearchHits([], 'k', '2026-10-01 00:00:00', '2026-10-02 00:00:00')).toEqual([]);
    expect(await repo.selectFirstMatchingMessages([], 'k')).toEqual([]);
    await repo.selectFirstMatchingMessages([1, 2], 'k');
    await repo.selectUserSearchHits([1, 2], '登录', '2026-10-01 00:00:00', '2026-10-02 00:00:00');
    const hitSql = String(db.query.mock.calls.at(-1)?.[0]);
    expect(hitSql).toContain('created_at >=');
    expect(hitSql).toContain('created_at <');
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual([
      1, '2026-10-01 00:00:00', '2026-10-02 00:00:00', '登录',
      2, '2026-10-01 00:00:00', '2026-10-02 00:00:00', '登录',
    ]);
  });

  it('selectLatestUserMessagePreviews takes one user row per session with time and fork source', async () => {
    const db = mockDb(null, [
      { sessionId: '20', messageId: '9', content: '发布', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
      { sessionId: '10', messageId: '3', content: '主会话', createdAt: '2026-12-17 09:00:00', sourceSessionId: '10' },
    ]);
    const repo = new MessageRepository(db as never);
    await expect(repo.selectLatestUserMessagePreviews([])).resolves.toEqual([]);
    await expect(repo.selectLatestUserMessagePreviews([10, 20, 10])).resolves.toEqual([
      { sessionId: 20, messageId: 9, content: '发布', createdAt: '2026-12-17 09:45:00', sourceSessionId: null },
      { sessionId: 10, messageId: 3, content: '主会话', createdAt: '2026-12-17 09:00:00', sourceSessionId: 10 },
    ]);
    const sql = String(db.query.mock.calls.at(-1)?.[0]);
    expect(sql).toContain('ORDER BY m.id DESC');
    expect(sql).toContain('LIMIT 1');
    expect(sql).toContain('m.created_at AS createdAt');
    expect(sql).toContain('m.source_session_id AS sourceSessionId');
    expect(sql).toContain("m.role = 'USER'");
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual([10, 20]);
  });

  it('selectUserSearchHits uses bounded UNION branches with two USER hits and an 8192-char prefix', async () => {
    const db = mockDb(null, [
      { sessionId: '31', messageId: '9', role: 'USER', content: '新登录', createdAt: '2026-10-07 10:00:00' },
      { sessionId: '31', messageId: '8', role: 'USER', content: '旧登录', createdAt: null },
    ]);
    const repo = new MessageRepository(db as never);
    await expect(repo.selectUserSearchHits([31, 32], '登\\%录', '2026-10-01 00:00:00', '2026-10-08 00:00:00'))
      .resolves.toEqual([
        { sessionId: 31, messageId: 9, role: 'USER', content: '新登录', createdAt: '2026-10-07 10:00:00' },
        { sessionId: 31, messageId: 8, role: 'USER', content: '旧登录', createdAt: null },
      ]);
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql.match(/MAX_EXECUTION_TIME\(1500\)/g)).toHaveLength(1);
    expect(sql.match(/LEFT\(m\.content, 8192\)/g)).toHaveLength(2);
    expect(sql.match(/LIMIT 2/g)).toHaveLength(2);
    expect(sql.match(/UNION ALL/g)).toHaveLength(1);
    expect(sql).toContain(') UNION ALL (SELECT');
    expect(sql).toContain("m.role = 'USER'");
    expect(sql).toContain('m.created_at >= ? AND m.created_at < ?');
    expect(sql).toContain("m.content LIKE CONCAT('%', ?, '%') ESCAPE");
    expect(sql).toContain('ORDER BY m.id DESC');
    for (const forbidden of ['MATCH', 'AGAINST', 'COUNT', 'GROUP BY', 'OFFSET', 'ROW_NUMBER']) {
      expect(sql.toUpperCase()).not.toContain(forbidden);
    }
    expect(params).toEqual([
      31, '2026-10-01 00:00:00', '2026-10-08 00:00:00', '登\\%录',
      32, '2026-10-01 00:00:00', '2026-10-08 00:00:00', '登\\%录',
    ]);
  });

  it('selectUserSearchHits skips the database for an empty candidate list', async () => {
    const db = mockDb();
    const repo = new MessageRepository(db as never);
    await expect(repo.selectUserSearchHits([], 'kw', '2026-10-01 00:00:00', '2026-10-02 00:00:00')).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('selectFirstMatchingMessages limits roles unless scope is ALL', async () => {
    const db = mockDb(null, []);
    const repo = new MessageRepository(db as never);
    await repo.selectFirstMatchingMessages([1], 'k');
    const defaultSql = String(db.query.mock.calls.at(-1)?.[0]);
    expect(defaultSql).toContain("m.role IN ('USER', 'ASSISTANT')");
    // 片段口径必须跟召回一致，否则 ALL 模式下片段会取自工具输出
    await repo.selectFirstMatchingMessages([1], 'k', 'ALL');
    const allSql = String(db.query.mock.calls.at(-1)?.[0]);
    expect(allSql).not.toContain('m.role IN');
  });

  it('selectFirstMatchingMessages applies the message created_at window', async () => {
    const db = mockDb(null, []);
    const repo = new MessageRepository(db as never);
    await repo.selectFirstMatchingMessages([3, 4], 'k', 'CONVERSATION', '2026-10-31 00:00:00', '2026-11-07 00:00:00');
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain('m.created_at >= ?');
    expect(sql).toContain('m.created_at < ?');
    // 窗口参数在占位符顺序上位于会话 id 之前
    expect(params).toEqual(['2026-10-31 00:00:00', '2026-11-07 00:00:00', 3, 4, 'k']);
    // 带回 role：片段只在用户消息上剥 IM 提示段落包装
    expect(sql).toContain('t.role AS role');
    expect(sql).toContain('m.role AS role');
    // 单边窗口只拼一侧
    await repo.selectFirstMatchingMessages([3], 'k', 'CONVERSATION', null, '2026-11-07 00:00:00');
    const oneSided = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(String(oneSided[0])).not.toContain('m.created_at >=');
    expect(oneSided[1]).toEqual(['2026-11-07 00:00:00', 3, 'k']);
  });

  it('selectSessionIdsByContentLike scans the window once and returns distinct session ids', async () => {
    const db = mockDb(null, [{ sessionId: 31 }, { sessionId: 32 }]);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectSessionIdsByContentLike('登录', 'CONVERSATION', '2026-10-31 00:00:00', '2026-11-07 00:00:00', 300))
      .toEqual([31, 32]);
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain('DISTINCT m.session_id AS sessionId');
    expect(sql).toContain("m.role IN ('USER', 'ASSISTANT')");
    expect(sql).toContain('m.created_at >= ?');
    expect(sql).toContain('m.created_at < ?');
    expect(sql).toContain('m.content LIKE');
    expect(params).toEqual(['2026-10-31 00:00:00', '2026-11-07 00:00:00', '登录', 300]);
  });

  it('selectFirstUserStamp takes the earliest non-deleted USER stamp', async () => {
    const db = mockDb({ id: 5, createdAt: '2026-10-12 23:50:11' }, [{ id: 5 }]);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectFirstUserStamp(3)).toEqual({ id: 5, createdAt: '2026-10-12 23:50:11' });
    const [sql, params] = db.queryOne.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'USER'");
    expect(sql).toContain('deleted = 0');
    expect(sql).toContain('created_at AS createdAt');
    expect(sql).toContain('ORDER BY id ASC');
    expect(sql).toContain('LIMIT 1');
    expect(params).toEqual([3]);

    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.selectFirstUserStamp(3)).toBeNull();
  });

  it('selectPreviousUserStamp takes the latest USER stamp strictly before the id', async () => {
    const db = mockDb({ id: 9, createdAt: '2026-10-13 08:00:02' }, [{ id: 9 }]);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectPreviousUserStamp(3, 12)).toEqual({ id: 9, createdAt: '2026-10-13 08:00:02' });
    const [sql, params] = db.queryOne.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'USER'");
    expect(sql).toContain('deleted = 0');
    expect(sql).toContain('id < ?');
    expect(sql).toContain('created_at AS createdAt');
    expect(sql).toContain('ORDER BY id DESC');
    expect(sql).toContain('LIMIT 1');
    expect(params).toEqual([3, 12]);
  });

  it('selectNextUserStamp takes the next USER stamp after the id (run trace page upper bound)', async () => {
    const db = mockDb({ id: 15, createdAt: '2026-10-13 08:05:00' }, []);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectNextUserStamp(3, 12)).toEqual({ id: 15, createdAt: '2026-10-13 08:05:00' });
    const [sql, params] = db.queryOne.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'USER'");
    expect(sql).toContain('deleted = 0');
    expect(sql).toContain('id > ?');
    expect(sql).toContain('ORDER BY id ASC');
    expect(sql).toContain('LIMIT 1');
    expect(params).toEqual([3, 12]);
    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.selectNextUserStamp(3, 12)).toBeNull();
  });

  it('selectDeclaredToolCallIds matches only wanted ids via JSON_TABLE without pulling full tool_calls', async () => {
    const db = mockDb(null, [{ id: 'tc1' }, { id: 'tc2' }]);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectDeclaredToolCallIds(3, ['tc1', 'tc2'])).toEqual(['tc1', 'tc2']);
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain('JSON_TABLE(m.tool_calls');
    expect(sql).toContain("m.role = 'ASSISTANT'");
    expect(sql).toContain('m.tool_calls IS NOT NULL');
    expect(sql).toContain('DISTINCT');
    expect(params).toEqual([JSON.stringify(['tc1', 'tc2']), 3]);
    db.query.mockClear();
    expect(await repo.selectDeclaredToolCallIds(3, [])).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  // 记录详情下钻（技术方案 2026-10-22-run-trace-deep-dive §5.3）：按 tool_call_id 反查。
  // tool_calls 是 MySQL JSON 列，取出来是 `"id": "call_x"`（带空格），用 JSON_CONTAINS 精确匹配。
  it('selectAssistantByToolCallId matches the declaring assistant message via JSON_CONTAINS', async () => {
    const db = mockDb({ id: 5, toolCalls: '[]' }, []);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectAssistantByToolCallId(3, 'call_1')).toEqual({ id: 5, toolCalls: '[]' });
    const [sql, params] = db.queryOne.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'ASSISTANT'");
    expect(sql).toContain('deleted = 0');
    expect(sql).toContain('JSON_CONTAINS(tool_calls, JSON_OBJECT(\'id\', ?))');
    // JSON_CONTAINS 走不了索引：按 created_at, id 排序才能用上 (session_id, deleted, role, created_at) 提前结束，
    // 用 ORDER BY id 会让优化器倒序扫 PRIMARY（百万行级表全表扫描）。
    expect(sql).toContain('ORDER BY created_at ASC, id ASC');
    expect(params).toEqual([3, 'call_1']);

    // JSON_CONTAINS 不解释 LIKE 通配符：% / _ / \ 原样传参，不会误配
    await repo.selectAssistantByToolCallId(3, 'call_%_\\1');
    expect(db.queryOne.mock.calls.at(-1)?.[1]).toEqual([3, 'call_%_\\1']);
  });

  it('selectAssistantByToolCallId / selectToolMessageByCallId 对空 id 不发查询', async () => {
    const db = mockDb(null, []);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectAssistantByToolCallId(3, '')).toBeNull();
    expect(await repo.selectToolMessageByCallId(3, '')).toBeNull();
    expect(db.queryOne).not.toHaveBeenCalled();
  });

  it('selectRecentMessagesForTailCleanup 倒序 LIMIT 取尾部轻列后翻回正序，limit 钳到 1~1000', async () => {
    const db = mockDb(null, [
      { id: 9, role: 'USER', toolCalls: null, toolCallId: null },
      { id: 8, role: 'ASSISTANT', toolCalls: '[]', toolCallId: null },
    ]);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectRecentMessagesForTailCleanup(3, 5000)).toEqual([
      { id: 8, role: 'ASSISTANT', toolCalls: '[]', toolCallId: null },
      { id: 9, role: 'USER', toolCalls: null, toolCallId: null },
    ]);
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain('SELECT id, role, tool_calls, tool_call_id FROM `message`');
    expect(sql).toContain('deleted = 0');
    expect(sql).toContain('ORDER BY id DESC LIMIT ?');
    expect(params).toEqual([3, 1000]);
  });

  it('selectLatestAssistantMessage 单条取最近回复，按 created_at, id 倒序（避免倒扫 PRIMARY）', async () => {
    const db = mockDb({ id: 12, content: '最新回复' }, []);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectLatestAssistantMessage(3)).toEqual({ id: 12, content: '最新回复' });
    const [sql, params] = db.queryOne.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'ASSISTANT'");
    expect(sql).toContain('deleted = 0');
    expect(sql).toContain('ORDER BY created_at DESC, id DESC');
    expect(sql).toContain('LIMIT 1');
    expect(sql).not.toContain('SELECT *');
    expect(params).toEqual([3]);
  });

  it('selectLatestAssistantMessages 倒序取最近若干条 ASSISTANT，limit 钳到 1~100', async () => {
    const db = mockDb(null, [{ id: 9, content: '最近' }, { id: 8, content: '更早' }]);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectLatestAssistantMessages(3, 500)).toEqual([{ id: 9, content: '最近' }, { id: 8, content: '更早' }]);
    const [sql, params] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'ASSISTANT'");
    expect(sql).toContain('ORDER BY created_at DESC, id DESC');
    expect(params).toEqual([3, 100]);
    await repo.selectLatestAssistantMessages(3, 0);
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual([3, 1]);
  });

  it('selectToolMessageByCallId takes the TOOL row by exact tool_call_id', async () => {
    const db = mockDb({ id: 8, role: 'TOOL', toolCallId: 'call_1' }, []);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectToolMessageByCallId(3, 'call_1')).toEqual({ id: 8, role: 'TOOL', toolCallId: 'call_1' });
    const [sql, params] = db.queryOne.mock.calls.at(-1) as [string, unknown[]];
    expect(sql).toContain("role = 'TOOL'");
    expect(sql).toContain('tool_call_id = ?');
    expect(sql).toContain('deleted = 0');
    // 走 idx_message_session_deleted_role_toolcall（末尾隐含主键 id），ORDER BY id ASC 不再扫全表
    expect(sql).toContain('ORDER BY id ASC');
    expect(params).toEqual([3, 'call_1']);
  });

  // compact 补洞回归：页外补抓的 TOOL 行常带截图附件，走 SELECT * 会把 base64
  // data_uri 带回管理端响应，抵消 compact 列表的体积优化（13.7MB → 0.6MB）。
  it('selectToolMessagesByCallIds compactMedia 走紧凑列，默认仍全列', async () => {
    const db = mockDb(null, []);
    const repo = new MessageRepository(db as never);
    expect(await repo.selectToolMessagesByCallIds(3, ['call_1'])).toEqual([]);
    const [defaultSql, defaultParams] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(defaultSql).toContain('SELECT *');
    expect(defaultSql).toContain("role = 'TOOL'");
    expect(defaultSql).toContain('tool_call_id IN (?)');
    expect(defaultParams).toEqual([3, 'call_1']);

    await repo.selectToolMessagesByCallIds(3, ['call_1'], null, null, true);
    const [compactSql, compactParams] = db.query.mock.calls.at(-1) as [string, unknown[]];
    expect(compactSql).toContain('JSON_REMOVE(metadata');
    expect(compactSql).toContain('thinking_content');
    expect(compactSql).toContain('sender_user_id');
    expect(compactSql).not.toContain('SELECT *');
    expect(compactParams).toEqual([3, 'call_1']);

    // 水位/来源过滤参数顺序不受 compact 影响
    await repo.selectToolMessagesByCallIds(3, ['call_1', 'call_2'], 99, 7, true);
    expect(db.query.mock.calls.at(-1)?.[1]).toEqual([3, 'call_1', 'call_2', 99, 7]);
  });
});

describe('FileChangeRepository', () => {
  it('covers insert list and update', async () => {
    const db = mockDb({ id: 1, path: 'a.ts' }, [{ id: 1 }]);
    const repo = new FileChangeRepository(db as never);
    expect(await repo.insert({ sessionId: 1, messageId: 2, path: 'a.ts', type: 'CREATED' } as never)).toBe(42);
    expect(await repo.selectByMessageAndPath(2, 'a.ts')).toEqual({ id: 1, path: 'a.ts' });
    await repo.updateById(1, { linesAdded: 2 });
    expect(await repo.listBySession(1)).toEqual([{ id: 1 }]);
    expect(await repo.listByMessageIds(1, [])).toEqual([]);
    await repo.listByMessageIds(1, [2, 3]);
    expect(await repo.listSummaryByMessageIds(1, [])).toEqual([]);
    await repo.listSummaryByMessageIds(1, [2, 3]);
    await repo.listSummaryBySession(1);
    const summarySql = String(db.query.mock.calls.at(-1)?.[0]);
    expect(summarySql).toContain('deleted = 0');
    expect(summarySql).toMatch(/JOIN\s+`message`/i);
    expect(summarySql).toContain('file_path');
    expect(summarySql).not.toContain('before_content');
    expect(summarySql).not.toContain('after_content');
    expect(summarySql).not.toContain('patch_content');
    await repo.listSummaryBySession(1, 99);
    expect(String(db.query.mock.calls.at(-1)?.[0])).toContain('m.source_session_id <> ?');

    // 历史消息摘要投影：带 diff 轻量列，但绝不读三个 MEDIUMTEXT
    expect(await repo.listVoSummaryByMessageIds(1, [])).toEqual([]);
    await repo.listVoSummaryByMessageIds(1, [2, 3]);
    const lastVoSummary = db.query.mock.calls.at(-1) as unknown as [string, unknown[]];
    const voSummarySql = String(lastVoSummary[0]);
    expect(voSummarySql).toContain('diff_mode');
    expect(voSummarySql).toContain('patch_truncated');
    expect(voSummarySql).toContain('diff_unavailable_reason');
    expect(voSummarySql).not.toContain('before_content');
    expect(voSummarySql).not.toContain('after_content');
    expect(voSummarySql).not.toContain('patch_content');

    // 按 id 懒加载详情：限定会话，跨会话 id 自然缺项
    expect(await repo.listByIds(1, [])).toEqual([]);
    await repo.listByIds(1, [9, 10]);
    const lastDetail = db.query.mock.calls.at(-1) as unknown as [string, unknown[]];
    const detailSql = String(lastDetail[0]);
    expect(detailSql).toContain('session_id = ?');
    expect(detailSql).toContain('id IN (?,?)');
    expect(lastDetail[1]).toEqual([1, 9, 10]);
  });
});

describe('SessionRepository failed-session recovery queries', () => {
  it('listFailedSessionsForRecovery 按窗口/ids 组装 SQL，不按 402/403 收窄，且空 ids 短路不查库', async () => {
    const db = mockDb(null, [{ sessionId: 431, llmErrorMessage: 'tool failed' }]);
    const repo = new SessionRepository(db as never);
    const rows = await repo.listFailedSessionsForRecovery({ windowStart: '2026-11-06 00:00:00' });
    expect(rows).toEqual([{ sessionId: 431, llmErrorMessage: 'tool failed' }]);
    const [sql, params] = db.query.mock.calls[0];
    const text = String(sql);
    expect(text).toContain("s.phase = 'FAILED'");
    expect(text).toContain("s.session_type = 'NORMAL'");
    expect(text).toContain("l2.scene = 'agent'");
    expect(text).toContain('LEFT JOIN llm_call');
    expect(text).toContain('s.runtime_status_json AS runtimeStatusJson');
    expect(text).not.toContain('LLM API returned 402');
    expect(text).not.toContain('l.success = 0');
    expect(text).toContain('s.last_activity_at >= ?');
    expect(params).toEqual(['2026-11-06 00:00:00']);

    await repo.listFailedSessionsForRecovery({ ids: [431, 473] });
    const [idsSql, idsParams] = db.query.mock.calls[1];
    expect(String(idsSql)).toContain('s.id IN (?,?)');
    expect(String(idsSql)).not.toContain('s.last_activity_at >= ?');
    expect(idsParams).toEqual([431, 473]);

    const emptyDb = mockDb(null, []);
    const emptyRepo = new SessionRepository(emptyDb as never);
    expect(await emptyRepo.listFailedSessionsForRecovery({ ids: [] })).toEqual([]);
    expect(emptyDb.query).not.toHaveBeenCalled();
  });

  it('listSessionIdsWithPendingTaskRetry 返回 next_retry_at 非空的会话集合', async () => {
    const db = mockDb(null, [{ sessionId: 431 }, { sessionId: 473 }, { sessionId: 'bad' }]);
    const repo = new SessionRepository(db as never);
    const ids = await repo.listSessionIdsWithPendingTaskRetry([431, 473, 431]);
    expect(ids).toEqual(new Set([431, 473]));
    const [sql, params] = db.query.mock.calls[0];
    expect(String(sql)).toContain('scheduled_task_run');
    expect(String(sql)).toContain('next_retry_at IS NOT NULL');
    expect(params).toEqual([431, 473]);
    expect(await new SessionRepository(mockDb() as never).listSessionIdsWithPendingTaskRetry([])).toEqual(new Set());
  });

  it('listScheduledTaskRefsBySessionIds 按会话归组任务引用', async () => {
    const db = mockDb(null, [
      { id: 77, name: '每日库存播报', sessionId: 431 },
      { id: 80, name: '周报汇总', sessionId: 431 },
      { id: 81, name: '其他任务', sessionId: 473 },
    ]);
    const repo = new SessionRepository(db as never);
    const refs = await repo.listScheduledTaskRefsBySessionIds([431, 473]);
    expect(refs.get(431)).toEqual([{ id: 77, name: '每日库存播报' }, { id: 80, name: '周报汇总' }]);
    expect(refs.get(473)).toEqual([{ id: 81, name: '其他任务' }]);
    const [sql, params] = db.query.mock.calls[0];
    expect(String(sql)).toContain('FROM scheduled_task');
    expect(String(sql)).toContain('deleted = 0');
    expect(params).toEqual([431, 473]);
  });

  it('listLocalWorkspaceSummaries 聚合口径：LOCAL 主会话 / 软删与 embed+signal 排除 / 代表会话优先绑定再最新', async () => {
    const row = {
      workspace: 'D:\\code\\proj-a',
      sessionCount: 3,
      activeSessions: 2,
      archivedSessions: 1,
      lastActiveAt: '2026-11-17 10:00:00',
      targetDeviceId: 'dev-a',
      targetDeviceName: 'DEV-A',
      platform: 'win32',
      shellPath: 'powershell.exe',
      osVersion: '11',
      isGit: 1,
    };
    const db = mockDb(null, [row]);
    const repo = new SessionRepository(db as never);
    expect(await repo.listLocalWorkspaceSummaries(7)).toEqual([row]);
    const [sql, params] = db.query.mock.calls[0];
    const text = String(sql);
    // 聚合层与代表层同一 LOCAL 主会话口径（两处占位参数 → [userId, userId]）
    expect(text.match(/user_id = \?/g)).toHaveLength(2);
    expect(text.match(/execution_mode = 'LOCAL'/g)).toHaveLength(2);
    expect(text.match(/session_type = 'NORMAL'/g)).toHaveLength(2);
    expect(text.match(/deleted = 0/g)).toHaveLength(2);
    expect(text.match(/source NOT IN \('embed', 'signal'\)/g)).toHaveLength(2);
    expect(text).toContain('GROUP BY workspace');
    // 代表会话：窗口函数取 rn=1，优先已绑定（IS NULL ASC）再按 updated_at DESC、id DESC 兜底
    expect(text).toContain('ROW_NUMBER() OVER');
    expect(text).toContain('(target_device_id IS NULL) ASC, updated_at DESC, id DESC');
    expect(text).toContain('WHERE t.rn = 1');
    expect(text).toContain('ORDER BY agg.lastActiveAt DESC, agg.workspace ASC');
    expect(params).toEqual([7, 7]);
  });

  it('listRecentChannelSessionBriefs 口径：source/session_type/未归档/软删过滤 + 群前缀排除 + LIMIT 排序', async () => {
    const rows = [{ id: 5, title: '任务', phase: 'RUNNING', updatedAt: '2026-11-22 10:00:00' }];
    const db = mockDb(null, rows);
    const repo = new SessionRepository(db as never);
    expect(await repo.listRecentChannelSessionBriefs(7, 'feishu', 5, ['feishu-chat-', 'dingtalk-chat-'])).toEqual(rows);
    const [sql, params] = db.query.mock.calls[0];
    const text = String(sql);
    expect(text).toContain('user_id = ?');
    expect(text).toContain('source = ?');
    expect(text).toContain("session_type = 'NORMAL'");
    expect(text).toContain("(status IS NULL OR status <> 'ARCHIVED')");
    expect(text).toContain('deleted = 0');
    expect(text).toContain('project_key NOT LIKE ?');
    expect(text.match(/project_key NOT LIKE \?/g)).toHaveLength(2);
    expect(text).toContain('ORDER BY updated_at DESC, id DESC');
    expect(text).toContain('LIMIT ?');
    expect(params).toEqual([7, 'feishu', 'feishu-chat-%', 'dingtalk-chat-%', 5]);
  });

  it('listRecentChannelSessionBriefs：未传前缀时无 NOT LIKE 子句（微信渠道）', async () => {
    const db = mockDb(null, []);
    const repo = new SessionRepository(db as never);
    await repo.listRecentChannelSessionBriefs(7, 'weixin', 5);
    const [sql, params] = db.query.mock.calls[0];
    expect(String(sql)).not.toContain('NOT LIKE');
    expect(params).toEqual([7, 'weixin', 5]);
  });
});
