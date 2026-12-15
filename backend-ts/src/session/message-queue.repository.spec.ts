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
    CREATE TABLE message_queue (id INTEGER PRIMARY KEY, session_id DEFAULT 1, content, sort_order,
      status DEFAULT 'PENDING', deleted DEFAULT 0, claimed_run_id, claimed_message_id UNIQUE,
      UNIQUE(session_id,claimed_run_id));
    INSERT INTO message_queue(id,content,sort_order) VALUES(10,'重复正文',1),(20,'重复正文',2);
    CREATE TABLE message (id INTEGER PRIMARY KEY, session_id, role, content, thinking_content, tool_call_id,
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
  const queue = new MessageQueueService(new MessageQueueRepository(db));
  const pending = async () => (await queue.listPending(1)).map(q => q.id);
  const visible = () => sql.prepare('SELECT id FROM message WHERE deleted=0 ORDER BY id').all().map(m => m.id);
  const recover = (runId = 'r1') => db.transaction(tx => recoverQueueClaim(tx, 1, runId));
  return { db, queue, pending, visible, recover };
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
