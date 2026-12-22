import { describe, expect, it, vi } from 'vitest';
import { MysqlFeishuPendingBindingRepository } from './pending-binding.repository.js';

describe('MysqlFeishuPendingBindingRepository 补投幂等标记', () => {
  it('markReplayed 把落库消息 id 写到待绑定行', async () => {
    const db = { execute: vi.fn(async () => ({ affectedRows: 1 })) };
    const repo = new MysqlFeishuPendingBindingRepository(db as never);
    await repo.markReplayed('st-1', 99);
    const [sql, params] = db.execute.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('UPDATE feishu_pending_binding_message SET replayed_message_id = ? WHERE state = ?');
    expect(params).toEqual([99, 'st-1']);
  });

  it('findReplayedMessageId 按 state 读待绑定行，不再扫 message.metadata', async () => {
    const db = { queryOne: vi.fn(async () => ({ replayedMessageId: 99 })) };
    const repo = new MysqlFeishuPendingBindingRepository(db as never);
    expect(await repo.findReplayedMessageId('st-1')).toBe(99);
    const [sql, params] = db.queryOne.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM feishu_pending_binding_message WHERE state = ?');
    expect(sql).not.toContain('JSON_EXTRACT');
    expect(sql).not.toMatch(/FROM\s+`?message`?\s/i);
    expect(params).toEqual(['st-1']);

    // 未登记（NULL / 行不存在）→ null
    db.queryOne.mockResolvedValueOnce({ replayedMessageId: null });
    expect(await repo.findReplayedMessageId('st-2')).toBeNull();
    db.queryOne.mockResolvedValueOnce(null);
    expect(await repo.findReplayedMessageId('st-3')).toBeNull();
  });
});
