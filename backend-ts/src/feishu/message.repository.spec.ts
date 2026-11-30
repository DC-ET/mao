import { describe, expect, it, vi } from 'vitest';
import { Db } from '../db/db.js';
import { sqlOf } from '../testing/db-call.js';
import { fakeDbPool } from '../testing/fake-db-pool.js';
import { MysqlFeishuMessageRepository } from './message.repository.js';

// 只替换驱动层，保留真实 Db 的 snake_case → camelCase 转换契约。
function setup(rows: Record<string, unknown>[]) {
  const query = vi.fn(async () => [rows, []]);
  const execute = vi.fn(async () => [{ affectedRows: 1 }, []]);
  const db = new Db(fakeDbPool({ query, execute }));
  return { repo: new MysqlFeishuMessageRepository(db), query, execute };
}

describe('MysqlFeishuMessageRepository p2p mapping', () => {
  it('returns the mapped session after Db converts column names', async () => {
    const { repo, query } = setup([{ session_id: 5 }]);
    expect(await repo.findP2pMessageSession('1', 'om_assistant')).toBe(5);
    expect(query).toHaveBeenCalledWith({
      sql: 'SELECT session_id FROM feishu_p2p_message WHERE app_id = ? AND message_id = ? LIMIT 1',
      values: ['1', 'om_assistant'],
    });
  });

  it('returns null for an unmapped message', async () => {
    const { repo } = setup([]);
    expect(await repo.findP2pMessageSession('1', 'om_missing')).toBeNull();
  });

  it('does not query for an empty message id', async () => {
    const { repo, query } = setup([]);
    expect(await repo.findP2pMessageSession('1', '')).toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
});

describe('MysqlFeishuMessageRepository thread mapping', () => {
  it('returns the topic root message id for a topic session', async () => {
    const { repo, query } = setup([{ root_message_id: 'om_root' }]);
    expect(await repo.findThreadRootMessageId(7)).toBe('om_root');
    expect(query).toHaveBeenCalledWith({
      sql: 'SELECT root_message_id FROM feishu_thread_session WHERE session_id = ? LIMIT 1',
      values: [7],
    });
  });

  it('returns null for a session without a topic mapping', async () => {
    const { repo } = setup([]);
    expect(await repo.findThreadRootMessageId(7)).toBeNull();
  });
});

describe('MysqlFeishuMessageRepository pending enrichment rows', () => {
  it('lists group-scope pending rows ordered by id with the default limit', async () => {
    const { repo, query } = setup([{ id: 3, message_id: 'om_a', msg_type: 'merge_forward' }]);
    const rows = await repo.listPendingGroupMessages('1', 'oc_group');
    expect(rows).toEqual([{ id: 3, messageId: 'om_a', msgType: 'merge_forward' }]);
    expect(query).toHaveBeenCalledWith({
      sql: `SELECT id, message_id, msg_type FROM feishu_group_message_log
       WHERE app_id = ? AND chat_id = ? AND enrich_pending = 1 AND thread_id IS NULL
       ORDER BY id ASC LIMIT 10`,
      values: ['1', 'oc_group', 10],
    });
  });

  it('filters by thread and clamps the limit for topic scope', async () => {
    const { repo, query } = setup([]);
    await repo.listPendingGroupMessages('1', 'oc_group', 'omt_1', 500);
    expect(query).toHaveBeenCalledWith({
      sql: `SELECT id, message_id, msg_type FROM feishu_group_message_log
       WHERE app_id = ? AND chat_id = ? AND enrich_pending = 1 AND thread_id = ?
       ORDER BY id ASC LIMIT 50`,
      values: ['1', 'oc_group', 'omt_1', 50],
    });
  });

  it('does not query with a non-positive limit', async () => {
    const { repo, query } = setup([]);
    await repo.listPendingGroupMessages('1', 'oc_group', null, 0);
    expect(query).toHaveBeenCalledWith({
      sql: expect.stringContaining('LIMIT 1'),
      values: ['1', 'oc_group', 1],
    });
  });
});

describe('MysqlFeishuMessageRepository reply anchor', () => {
  const groupChannel = { appId: '1', chatId: 'oc_group', chatType: 'group' as const };

  it('returns the trigger anchor from feishu_session_channel without querying inbound logs', async () => {
    const { repo, query } = setup([{ last_trigger_message_id: 'om_trigger' }]);
    expect(await repo.findReplyAnchorMessageId(7, groupChannel)).toBe('om_trigger');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({
      sql: 'SELECT last_trigger_message_id FROM feishu_session_channel WHERE session_id = ? LIMIT 1',
      values: [7],
    });
  });

  it('falls back to latest p2p inbound when the anchor is null', async () => {
    const { repo, query } = setup([]);
    query.mockResolvedValueOnce([[{ last_trigger_message_id: null }], []]);
    query.mockResolvedValueOnce([[{ message_id: 'om_in' }], []]);
    expect(await repo.findReplyAnchorMessageId(7, { appId: '1', chatId: 'p2p:union:on_x', chatType: 'p2p' })).toBe('om_in');
    expect(query).toHaveBeenNthCalledWith(2, {
      sql: 'SELECT message_id FROM feishu_p2p_message WHERE session_id = ? AND direction = ? ORDER BY created_at DESC LIMIT 1',
      values: [7, 'IN'],
    });
  });

  it('falls back to thread root when the anchor is missing for a topic session', async () => {
    const { repo, query } = setup([]);
    query.mockResolvedValueOnce([[], []]); // 无通道行
    query.mockResolvedValueOnce([[{ root_message_id: 'om_root' }], []]);
    expect(await repo.findReplyAnchorMessageId(7, groupChannel)).toBe('om_root');
    expect(query).toHaveBeenNthCalledWith(2, {
      sql: 'SELECT root_message_id FROM feishu_thread_session WHERE session_id = ? LIMIT 1',
      values: [7],
    });
  });

  it('falls back to latest group message when the anchor is empty and no thread mapping', async () => {
    const { repo, query } = setup([]);
    query.mockResolvedValueOnce([[{ last_trigger_message_id: '' }], []]);
    query.mockResolvedValueOnce([[], []]);
    query.mockResolvedValueOnce([[{ message_id: 'om_last' }], []]);
    expect(await repo.findReplyAnchorMessageId(7, groupChannel)).toBe('om_last');
    expect(query).toHaveBeenNthCalledWith(3, {
      sql: 'SELECT message_id FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ? ORDER BY created_at DESC LIMIT 1',
      values: ['1', 'oc_group'],
    });
  });

  it('writes and clears the anchor with exact SQL', async () => {
    const { repo, execute } = setup([]);
    await repo.setReplyAnchor(7, 'om_trigger');
    await repo.clearReplyAnchor(7);
    expect(execute).toHaveBeenNthCalledWith(1, {
      sql: 'UPDATE feishu_session_channel SET last_trigger_message_id = ? WHERE session_id = ?',
      values: ['om_trigger', 7],
    });
    expect(execute).toHaveBeenNthCalledWith(2, {
      sql: 'UPDATE feishu_session_channel SET last_trigger_message_id = NULL WHERE session_id = ?',
      values: [7],
    });
  });
});

describe('MysqlFeishuMessageRepository group /new switch', () => {
  it('checks for existing user messages with the soft-delete and source filters', async () => {
    const { repo, query } = setup([{ id: 3 }]);
    expect(await repo.hasSessionUserMessage(9)).toBe(true);
    expect(query).toHaveBeenCalledWith({
      sql: expect.stringContaining("role = 'USER'"),
      values: [9],
    });
    expect(query).toHaveBeenCalledWith({
      sql: expect.stringContaining('deleted = 0'),
      values: [9],
    });
    // 复制来的消息（边路任务分叉）不算用户发言，口径与 session.repository.hasOwnEarlierUserMessage 一致。
    expect(query).toHaveBeenCalledWith({
      sql: expect.stringContaining('source_session_id IS NULL'),
      values: [9],
    });
    const { repo: emptyRepo } = setup([]);
    expect(await emptyRepo.hasSessionUserMessage(9)).toBe(false);
  });

  it('looks up the group log row id by message id', async () => {
    const { repo, query } = setup([{ id: 42 }]);
    expect(await repo.findGroupLogIdByMessageId('1', 'oc_group', 'om_new')).toBe(42);
    expect(query).toHaveBeenCalledWith({
      sql: 'SELECT id FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ? AND message_id = ? LIMIT 1',
      values: ['1', 'oc_group', 'om_new'],
    });
    const { repo: emptyRepo, query: emptyQuery } = setup([]);
    expect(await emptyRepo.findGroupLogIdByMessageId('1', 'oc_group', null)).toBeNull();
    expect(emptyQuery).not.toHaveBeenCalled();
  });

  it('switches the session, advances the watermark and clears the summary in one UPDATE', async () => {
    // 回读群行：Db 层 snake_case → camelCase 后 sessionId=10。
    const conversationRow = { id: 1, app_id: '1', chat_id: 'oc_group', session_id: 10, owner_user_id: 3, workspace: '/ws/group' };
    const { repo, execute, query } = setup([conversationRow]);
    await repo.switchGroupSession('1', 'oc_group', 10, 42, { ownerUserId: 5, workspace: '/ws/group' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith({
      sql: expect.stringContaining('session_id = ?'),
      values: [10, 42, '1', 'oc_group'],
    });
    expect(execute).toHaveBeenCalledWith({
      sql: expect.stringContaining('GREATEST(last_context_log_id, ?)'),
      values: [10, 42, '1', 'oc_group'],
    });
    expect(execute).toHaveBeenCalledWith({
      sql: expect.stringContaining('context_summary = NULL'),
      values: [10, 42, '1', 'oc_group'],
    });
    // owner / workspace 不在 SET 清单 → 原值保持（R10 / 目标 7）。
    const sql = sqlOf(execute.mock.calls[0]);
    expect(sql).not.toContain('owner_user_id');
    expect(sql).not.toContain('workspace');
    expect(query).toHaveBeenCalled(); // 回读群行
  });

  it('skips the GREATEST term when the /new log row id is missing (watermark untouched)', async () => {
    const conversationRow = { id: 1, app_id: '1', chat_id: 'oc_group', session_id: 10, owner_user_id: 3 };
    const { repo, execute } = setup([conversationRow]);
    await repo.switchGroupSession('1', 'oc_group', 10, null, { ownerUserId: 5, workspace: null });
    expect(execute).toHaveBeenCalledWith({
      sql: expect.not.stringContaining('GREATEST'),
      values: [10, '1', 'oc_group'],
    });
  });

  it('inserts the first session with the fallback owner and the /new watermark when no group row exists', async () => {
    const conversationRow = { id: 1, app_id: '1', chat_id: 'oc_group', session_id: 10, owner_user_id: 5, workspace: '/ws/group' };
    const { repo, execute, query } = setup([conversationRow]);
    // 首次 UPDATE 命中 0 行（无群行）→ INSERT 落第一会话。
    execute.mockResolvedValueOnce([{ affectedRows: 0 }, []]);
    const conversation = await repo.switchGroupSession('1', 'oc_group', 10, 42, { ownerUserId: 5, workspace: '/ws/group' });
    expect(execute).toHaveBeenNthCalledWith(2, {
      sql: 'INSERT INTO feishu_chat (app_id, chat_id, session_id, owner_user_id, workspace, last_context_log_id) VALUES (?, ?, ?, ?, ?, ?)',
      values: ['1', 'oc_group', 10, 5, '/ws/group', 42],
    });
    expect(conversation.sessionId).toBe(10);
    expect(query).toHaveBeenCalled();
  });
});

// 用户删会话不清理通道指针：读取时必须只认存活会话，失效指针按「无指针」返回由上层重建。
// 漏掉过滤会让每条消息都在 getSession 抛「会话不存在」，整条飞书消息静默无回复。
describe('MysqlFeishuMessageRepository 活跃指针读取', () => {
  it('只返回会话仍存活的私聊指针（JOIN session 过滤已删会话）', async () => {
    const { repo, query } = setup([{ session_id: 9, owner_user_id: 3 }]);
    const conversation = await repo.findGroupConversation('1', 'p2p:union:on_user', 3);
    expect(conversation).toEqual({ sessionId: 9, ownerUserId: 3 });
    expect(query).toHaveBeenCalledWith({
      sql: `SELECT c.* FROM feishu_chat c
       JOIN \`session\` s ON s.id = c.session_id AND s.deleted = 0
       WHERE c.app_id = ? AND c.chat_id = ? AND c.owner_user_id = ? LIMIT 1`,
      values: ['1', 'p2p:union:on_user', 3],
    });
  });

  it('群指针查询不带 owner 过滤', async () => {
    const { repo, query } = setup([]);
    expect(await repo.findGroupConversation('1', 'oc_group')).toBeNull();
    expect(query).toHaveBeenCalledWith({
      sql: expect.stringContaining('WHERE c.app_id = ? AND c.chat_id = ? LIMIT 1'),
      values: ['1', 'oc_group'],
    });
  });

  it('只返回会话仍存活的话题映射', async () => {
    const { repo, query } = setup([{ session_id: 12, root_message_id: 'om_root', last_context_log_id: 3 }]);
    expect(await repo.findThreadSession('1', 'omt_1')).toEqual({
      sessionId: 12, rootMessageId: 'om_root', lastContextLogId: 3,
    });
    expect(query).toHaveBeenCalledWith({
      sql: `SELECT t.session_id, t.root_message_id, t.last_context_log_id FROM feishu_thread_session t
       JOIN \`session\` s ON s.id = t.session_id AND s.deleted = 0
       WHERE t.app_id = ? AND t.thread_id = ? LIMIT 1`,
      values: ['1', 'omt_1'],
    });
  });

  it('话题映射改指新会话时覆盖旧行并重置水位线', async () => {
    const { repo, execute } = setup([]);
    await repo.recordThreadSession({
      appId: '1', chatId: 'oc_group', threadId: 'omt_1', rootMessageId: 'om_root', sessionId: 12,
    });
    expect(execute).toHaveBeenCalledWith({
      sql: `INSERT INTO feishu_thread_session (app_id, chat_id, thread_id, root_message_id, session_id)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE chat_id = VALUES(chat_id), root_message_id = VALUES(root_message_id),
        session_id = VALUES(session_id), last_context_log_id = 0`,
      values: ['1', 'oc_group', 'omt_1', 'om_root', 12],
    });
  });
});
