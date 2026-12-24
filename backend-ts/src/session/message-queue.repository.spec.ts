import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../db/db.js';
import { MessageQueueRepository, recoverQueueClaim } from './message-queue.repository.js';
import { MessageQueueService } from './message-queue.service.js';

let sql: DatabaseSync;
afterEach(() => sql.close());

function fixture() {
  sql = new DatabaseSync(':memory:');
  sql.exec(`CREATE TABLE session (id INTEGER PRIMARY KEY, deleted DEFAULT 0, active_run_id, stopped_run_id,
    dispatch_revision DEFAULT 0, phase DEFAULT 'COMPLETED', started_at, last_activity_at, updated_at);
    INSERT INTO session(id,active_run_id) VALUES(1,'r1');
    CREATE TABLE message_queue (id INTEGER PRIMARY KEY, session_id DEFAULT 1, user_id, content, images, sort_order,
      status DEFAULT 'PENDING', scheduled_task_id, source_type, open_trigger_id, open_call_log_id,
      signal_watcher_id, signal_single_triggered_at, signal_interrupt DEFAULT 0, deleted DEFAULT 0, claimed_run_id, claimed_message_id UNIQUE,
      UNIQUE(session_id,claimed_run_id));
    INSERT INTO message_queue(id,content,sort_order) VALUES(10,'重复正文',1),(20,'重复正文',2);
    CREATE TABLE message (id INTEGER PRIMARY KEY, session_id, sender_user_id, role, content, thinking_content, tool_call_id,
      tool_calls,token_count,model_id,metadata,source_session_id,deleted DEFAULT 0);
    INSERT INTO message(id,session_id,role,content) VALUES(1,1,'USER','重复正文');`);
  function prepare({ sql: query, values }: { sql: string; values: (number | string | null)[] }) {
    const stmt = sql.prepare(query.replaceAll(' FOR UPDATE', '').replaceAll('<=>', ' IS ')
      .replace(/NOW\(3?\)/g, 'CURRENT_TIMESTAMP'));
    return { stmt, values };
  }
  const connection = {
    beginTransaction: () => sql.exec('BEGIN'), release() {}, rollback: () => sql.exec('ROLLBACK'),
    commit: () => sql.exec('COMMIT'),
    query(q: Parameters<typeof prepare>[0]) { const { stmt, values } = prepare(q); return [stmt.all(...values)]; },
    execute(q: Parameters<typeof prepare>[0]) {
      const { stmt, values } = prepare(q);
      const res = stmt.run(...values);
      return [{ affectedRows: res.changes, insertId: res.lastInsertRowid }];
    },
  };
  const db = new Db({ getConnection: async () => connection } as never);
  const repo = new MessageQueueRepository(db);
  const queue = new MessageQueueService(repo);
  const pending = async () => (await queue.listPending(1)).map(q => q.id);
  const visible = () => sql.prepare('SELECT id FROM message WHERE deleted=0 ORDER BY id').all().map(m => m.id);
  const recover = (runId = 'r1') => db.transaction(tx => recoverQueueClaim(tx, 1, runId));
  const rows = () => sql.prepare('SELECT * FROM message_queue ORDER BY sort_order ASC, id ASC').all();
  return { db, repo, queue, pending, visible, recover, rows };
}

const head = { runId: 'r1', headId: 10 };
describe('持久队列认领交接', () => {
  it('出队后、USER 保存前崩溃：只归还本轮认领，重复恢复仍是原队头', async () => {
    const { queue, pending, visible, recover } = fixture();
    expect(await queue.dequeue(1, head)).toMatchObject({ id: 10, status: 'CLAIMED' });
    expect(await queue.delete(10)).toBe(false);
    await expect(queue.startClaimedMessage(1, 'r1')).rejects.toThrow();
    await recover('stale');
    expect(await pending()).toEqual([20]);
    await recover();
    await recover();
    expect(await pending()).toEqual([10, 20]);
    expect(visible()).toEqual([1]);
  });

  it('插队保存后崩溃：重复保存复用 id，释放事务回滚不拆分 USER 与队列，归还不删同正文历史', async () => {
    const { db, queue, pending, visible, recover } = fixture();
    expect(await queue.delete(20, 'r1')).toBe(true);
    const save = () => queue.saveClaimedMessage(1, 20, 'r1', '重复正文');
    const { id } = await save();
    expect(await save()).toEqual({ id });
    await expect(db.transaction(async tx => {
      await recoverQueueClaim(tx, 1, 'r1');
      throw new Error('release failed');
    })).rejects.toThrow('release failed');
    expect(visible()).toEqual([1, id]);
    expect(await pending()).toEqual([10]);
    await recover();
    expect(visible()).toEqual([1]);
    expect(await pending()).toEqual([10, 20]);
    await expect(save()).rejects.toThrow();
  });

  it('停止后禁止启动，但可恢复；新一轮 RUNNING 后崩溃保留 USER 续跑、不重新入队', async () => {
    const { queue, pending, visible, recover } = fixture();
    await queue.dequeue(1, head);
    await queue.saveClaimedMessage(1, 10, 'r1', '重复正文');
    sql.exec("UPDATE session SET stopped_run_id='r1'");
    await expect(queue.startClaimedMessage(1, 'r1')).rejects.toThrow();
    await queue.restore(1, 10, 'r1');
    expect(visible()).toEqual([1]);
    sql.exec("UPDATE session SET active_run_id='r2'");
    await queue.dequeue(1, { ...head, runId: 'r2' });
    const { id } = await queue.saveClaimedMessage(1, 10, 'r2', '重复正文');
    await recover('r1');
    await queue.startClaimedMessage(1, 'r2');
    await recover('r2');
    expect(sql.prepare('SELECT phase FROM session').get()?.phase).toBe('RUNNING');
    expect(await pending()).toEqual([20]);
    expect(visible()).toEqual([1, id]);
    await expect(queue.startClaimedMessage(1, 'r2')).rejects.toThrow();
  });
});


describe('哨兵排队消息追加合并（真实 SQL，技术方案 2026-12-15）', () => {
  const signal = (content: string, triggeredAt: string) => ({
    sessionId: 1, userId: 7, content, watcherId: 5, triggeredAt,
  });

  it('连续三次触发合并成一行：正文分段累积、单条时间清空、ID 与位置不变', async () => {
    const { queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    await queue.enqueueSignal(signal('A1', '2026-12-15 10:00:00'), 'always');
    expect(rows()).toHaveLength(1);
    const first = rows()[0]!;
    expect(first).toMatchObject({
      content: 'A1', source_type: 'SIGNAL', signal_watcher_id: 5,
      signal_single_triggered_at: '2026-12-15 10:00:00', sort_order: 1,
    });

    await queue.enqueueSignal(signal('A2', '2026-12-15 10:05:00'), 'always');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.id).toBe(first.id);
    expect(rows()[0]!.content).toBe(
      '--- 哨兵触发 2026-12-15 10:00:00 ---\nA1\n\n--- 哨兵触发 2026-12-15 10:05:00 ---\nA2',
    );
    expect(rows()[0]!.signal_single_triggered_at).toBeNull();

    await queue.enqueueSignal(signal('A3', '2026-12-15 10:10:00'), 'always');
    expect(rows()).toHaveLength(1);
    expect(rows()[0]!.content).toBe(
      '--- 哨兵触发 2026-12-15 10:00:00 ---\nA1\n\n--- 哨兵触发 2026-12-15 10:05:00 ---\nA2'
      + '\n\n--- 哨兵触发 2026-12-15 10:10:00 ---\nA3',
    );
    expect(rows()[0]!.signal_single_triggered_at).toBeNull();
  });

  it('takeById 在同一事务内取最新正文并认领；认领后的行不再接受追加更新', async () => {
    const { db, repo, queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    await queue.enqueueSignal(signal('A1', '2026-12-15 10:00:00'), 'always');
    await queue.enqueueSignal(signal('A2', '2026-12-15 10:05:00'), 'always');
    const id = rows()[0]!.id as number;

    const taken = await queue.takeById(1, id, 'r1');
    expect(taken?.content).toBe('--- 哨兵触发 2026-12-15 10:00:00 ---\nA1\n\n--- 哨兵触发 2026-12-15 10:05:00 ---\nA2');
    expect(taken?.status).toBe('CLAIMED');
    // 条件更新被状态挡下：受影响行数为 0，调用方必须回滚而不是再插一条
    expect(await db.transaction((tx) => repo.updateSignalContent(id, 1, 7, 5, 'x', null))).toBe(0);
    expect(rows()[0]!.status).toBe('CLAIMED');
  });

  it('takeById 对跨会话、已认领、已删除的行返回 null', async () => {
    const { queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    await queue.enqueueSignal(signal('A1', '2026-12-15 10:00:00'), 'always');
    const id = rows()[0]!.id as number;

    expect(await queue.takeById(2, id, 'r1')).toBeNull();
    expect(await queue.takeById(1, 99999, 'r1')).toBeNull();
    expect((await queue.takeById(1, id, 'r1'))?.id).toBe(id);
    expect(await queue.takeById(1, id, 'r1')).toBeNull();
  });
});

describe('哨兵插队入队（真实 SQL，V244）', () => {
  const signal = (content: string, triggeredAt: string) => ({
    sessionId: 1, userId: 7, content, watcherId: 5, triggeredAt,
  });

  it('插队到队首/插队带末尾，普通消息顺序不变且 sort_order 重排为 1..n', async () => {
    const { queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    await queue.enqueue(1, 7, 'U1', null);
    await queue.enqueue(1, 7, 'U2', null);
    const { queueId: i1 } = await queue.enqueueSignalInterrupt(signal('I1', '2026-12-19 10:00:00'));
    expect(rows().map((r) => r.content)).toEqual(['I1', 'U1', 'U2']);
    expect(rows().map((r) => r.sort_order)).toEqual([1, 2, 3]);
    expect(rows()[0]).toMatchObject({
      id: i1, signal_interrupt: 1, source_type: 'SIGNAL', signal_watcher_id: 5,
      signal_single_triggered_at: '2026-12-19 10:00:00',
    });
    const { queueId: i2 } = await queue.enqueueSignalInterrupt(signal('I2', '2026-12-19 10:01:00'));
    expect(rows().map((r) => r.content)).toEqual(['I1', 'I2', 'U1', 'U2']);
    expect(rows().map((r) => r.sort_order)).toEqual([1, 2, 3, 4]);
    expect(rows()[1]!.id).toBe(i2);
  });

  it('插队行不被合并更新命中（条件 SQL 兜底）', async () => {
    const { db, repo, queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    const { queueId } = await queue.enqueueSignalInterrupt(signal('I1', '2026-12-19 10:00:00'));
    expect(await db.transaction((tx) => repo.updateSignalContent(queueId, 1, 7, 5, 'x', null))).toBe(0);
    expect(rows()[0]!.content).toBe('I1');
  });

  it('回补队首保留插队标记与哨兵身份（enqueueHead）', async () => {
    const { queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    await queue.enqueue(1, 7, 'U1', null);
    await queue.enqueueHead(1, 7, 'I1', null, null, 'SIGNAL', null, null, 5, '2026-12-19 10:00:00', 1);
    expect(rows()[0]).toMatchObject({
      content: 'I1', signal_interrupt: 1, signal_watcher_id: 5, signal_single_triggered_at: '2026-12-19 10:00:00',
    });
    expect(rows()[1]!.content).toBe('U1');
  });

  it('认领后回滚恢复原行：保留插队标记与哨兵身份', async () => {
    const { queue, rows } = fixture();
    sql.exec('DELETE FROM message_queue');
    const { queueId } = await queue.enqueueSignalInterrupt(signal('I1', '2026-12-19 10:00:00'));
    expect(await queue.delete(queueId, 'r1')).toBe(true);
    await queue.saveClaimedMessage(1, queueId, 'r1', 'I1');
    await queue.restore(1, queueId, 'r1');
    expect(rows().find((r) => r.id === queueId)).toMatchObject({
      status: 'PENDING', content: 'I1', signal_interrupt: 1, signal_watcher_id: 5,
      signal_single_triggered_at: '2026-12-19 10:00:00',
    });
  });
});
