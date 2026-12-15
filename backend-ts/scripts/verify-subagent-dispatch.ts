/**
 * 在 backend-ts/ 运行（不要同时启动会扫描全库的 E2E 后端）：
 *   node --env-file=.env.e2e --import tsx scripts/verify-subagent-dispatch.ts
 * 不读应用默认配置，不启动模型、后台扫描或 HTTP 服务。每个 contender 独占一个连接池。
 */
import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import mysql from 'mysql2/promise';
import { Db } from '../src/db/db.js';
import { BackgroundSubagentManager, type BackgroundSubagentManagerDeps } from '../src/harness/delegate/background-subagent-manager.js';
import { SubagentExecutionMapper } from '../src/harness/delegate/subagent-execution.mapper.js';
import { SubagentInvocationService } from '../src/harness/delegate/subagent-invocation.service.js';
import { SubagentResultLedger, type Parent } from '../src/harness/delegate/subagent-result-ledger.js';
import { MessageQueueRepository } from '../src/session/message-queue.repository.js';
import { MessageQueueService } from '../src/session/message-queue.service.js';
import { SessionDispatchCoordinator, type Admission } from '../src/session/session-dispatch-coordinator.js';
import type { SubagentExecution } from '../src/session/types.js';

function connectionOptions(): mysql.PoolOptions {
  const { MYSQL_URL: url, MYSQL_USERNAME: user, MYSQL_PASSWORD: password } = process.env;
  // 只接受 setup 脚本的显式目标；绝不把 URL 的查询参数或 socket 传给驱动。
  if (!url || !/^(?:jdbc:)?mysql:\/\/127\.0\.0\.1:34153\/mao_e2e(?:\?[\w=&/-]+)?$/.test(url)) {
    throw new Error('必须显式指定本机 MYSQL_URL，且仅允许 127.0.0.1:34153/mao_e2e');
  }
  if (user !== 'mao_e2e' || !password?.trim()) throw new Error('必须提供 E2E 专用 MYSQL_USERNAME 和 MYSQL_PASSWORD');
  return {
    host: '127.0.0.1', port: 34153, database: 'mao_e2e', user, password,
    connectionLimit: 1, connectTimeout: 5000, dateStrings: true, jsonStrings: true,
    supportBigNumbers: true, timezone: '+08:00', charset: 'utf8mb4',
  };
}

function contender(options: mysql.PoolOptions) {
  const db = new Db(mysql.createPool(options), { acquireTimeoutMs: 8000, queryTimeoutMs: 8000 });
  const mapper = new SubagentExecutionMapper(db);
  // 只调用 manager 的账本接口；不注入执行器，禁止实际投递及启动子任务。
  const manager = new BackgroundSubagentManager({ subagentExecutionMapper: mapper } as BackgroundSubagentManagerDeps);
  const dispatch = new SessionDispatchCoordinator(db, manager);
  const repo = new MessageQueueRepository(db);
  return { db, dispatch, mapper, ledger: mapper.ledger, queue: new MessageQueueService(repo), repo };
}
type Worker = ReturnType<typeof contender>;

// 失败时也等另一条事务结束，避免 finally 清理与迟到的提交竞争。
async function race<T>(left: Promise<T>, right: Promise<T>): Promise<T[]> {
  const results = await Promise.allSettled([left, right]);
  return results.map(r => {
    if (r.status === 'rejected') throw r.reason;
    return r.value;
  });
}

async function identity(db: Db) {
  const row = await db.queryOne<{ ok: number; cid: number; uuid: string }>(`
    SELECT DATABASE()='mao_e2e' AND @@port=34153 AND @@bind_address='127.0.0.1'
      AND SUBSTRING_INDEX(CURRENT_USER(),'@',1)='mao_e2e' AS ok,
      CONNECTION_ID() AS cid, @@server_uuid AS uuid`);
  assert(row?.ok, '不是隔离实例，拒绝写入');
  return row;
}

async function cleanup(db: Db, sid: number, tag: string) {
  await db.transaction(async tx => {
    assert(await tx.queryOne('SELECT id FROM session WHERE id=? AND title=? FOR UPDATE', [sid, tag]));
    await tx.execute('DELETE FROM subagent_result_event WHERE parent_session_id=?', [sid]);
    await tx.execute('DELETE FROM subagent_execution WHERE parent_session_id=?', [sid]);
    await tx.execute('DELETE FROM message WHERE session_id=?', [sid]);
    await tx.execute('DELETE FROM message_queue WHERE session_id=?', [sid]);
    await tx.execute(`DELETE m FROM message m JOIN session s ON s.id=m.session_id
      WHERE s.parent_session_id=? AND s.title=?`, [sid, tag]);
    await tx.execute('DELETE FROM session WHERE parent_session_id=? AND title=?', [sid, tag]);
    const result = await tx.execute('DELETE FROM session WHERE id=? AND title=?', [sid, tag]);
    assert.equal(result.affectedRows, 1);
  });
}

interface ResultEvent {
  id: number;
  state: string;
  claimedRunId: string | null;
  acknowledgedAt: string | null;
  reason: string | null;
}

async function verify(a: Worker, b: Worker, sid: number, uid: number, tag: string) {
  const { db, queue, dispatch, ledger, mapper } = a;
  assert(ledger instanceof SubagentResultLedger);
  const invocation = new SubagentInvocationService(db);
  async function parent() {
    const row = await db.queryOne<Parent>('SELECT * FROM session WHERE id=?', [sid]);
    assert(row);
    return row;
  }
  async function event(task: SubagentExecution) {
    const rows = await db.query<ResultEvent>(`SELECT id, state, claimed_run_id, acknowledged_at, reason
      FROM subagent_result_event WHERE parent_session_id=? AND execution_id=? AND attempt_no=?`,
    [sid, task.id, task.attemptNo]);
    assert.equal(rows.length, 1, '每次尝试只能产生一个事件');
    return rows[0];
  }
  const spawn = (p: Parent) => invocation.createBackground(p, 'general', tag, tag, randomUUID());
  async function start(kind: Admission) {
    const run = await dispatch.tryStart(sid, kind);
    assert(run, `未取得 ${kind} 执行权`);
    return run;
  }
  async function blocked(reason: string) {
    assert.equal((await dispatch.snapshot(sid))?.queuePausedReason, reason);
    assert.equal(await dispatch.canAutoDrain(sid), false);
    assert.equal(await b.dispatch.tryStart(sid, 'AUTO_DRAIN'), null);
  }
  async function compete(first: Admission, second: Admission) {
    const runs = await race(dispatch.tryStart(sid, first), b.dispatch.tryStart(sid, second));
    assert.equal(runs.filter(Boolean).length, 1, '同一会话必须且只能有一个赢家');
    const run = runs[0] ?? runs[1];
    assert(run);
    assert.equal((await parent()).activeRunId, run);
    return { run, owner: runs[0] ? a : b };
  }
  const initial = await compete('FRESH_USER', 'FRESH_SCHEDULE');
  const original = await parent();
  const { execution: first, child } = await spawn(original);
  assert.equal(child.parentSessionId, sid);
  assert.equal(child.id, first.childSessionId);
  assert.equal((await mapper.findById(first.id!))?.executionStartMessageId, first.executionStartMessageId);
  assert.deepEqual(await ledger.counts(sid), { activeChildren: 1, unhandledResults: 0, held: false });
  const head = await queue.enqueue(sid, uid, `${tag}-1`, null);
  const next = await queue.enqueue(sid, uid, `${tag}-2`, null);
  await initial.owner.dispatch.finish(sid, initial.run, 'COMPLETED');
  await blocked('CHILDREN_ACTIVE');
  const fresh = await start('FRESH_SIGNAL');
  await assert.rejects(spawn(original), /父任务已停止|执行权已变更/);
  await dispatch.finish(sid, initial.run, 'COMPLETED');
  assert.equal((await parent()).activeRunId, fresh, '旧 run 不得释放新占位');
  await dispatch.finish(sid, fresh, 'COMPLETED');
  console.log('PASS 并发占位、父子登记、主执行释放、拒绝过期登记');

  const success = { status: 'COMPLETED', result: tag };
  assert(first.executionOwner && first.recoveryToken);
  assert.equal(await b.ledger.terminal({ ...first, recoveryToken: randomUUID() }, success), false);
  assert.equal(await b.ledger.terminal({ ...first, executionOwner: randomUUID() }, success), false);
  const applied = await race(ledger.terminal(first, success), b.ledger.terminal(first, success));
  assert.equal(applied.filter(Boolean).length, 1);
  const pending = await event(first);
  assert.equal(pending.state, 'PENDING');
  await blocked('RESULTS_PENDING');
  assert.deepEqual(await ledger.consume(sid), {}, '空闲时不能领取事件');
  const review = await compete('RESULT_WAKE', 'FRESH_USER');
  const claims = await race(ledger.consume(sid), b.ledger.consume(sid));
  const entries = claims.flatMap(batch => Object.entries(batch));
  assert.equal(entries.length, 1);
  const [id, payload] = entries[0];
  assert.equal(id, String(pending.id));
  assert.equal(JSON.parse(payload).result, tag);
  assert.equal((await event(first)).claimedRunId, review.run);
  await review.owner.dispatch.finish(sid, review.run, 'COMPLETED');
  assert.equal((await event(first)).state, 'PENDING', '尚未送入模型的结果不能确认');
  const wake = await start('RESULT_WAKE');
  assert.deepEqual(Object.keys(await ledger.consume(sid)), [id]);
  await ledger.markSeen(sid, [id]);
  await b.dispatch.finish(sid, review.run, 'COMPLETED');
  assert.equal((await event(first)).state, 'CLAIMED');
  assert.equal(await dispatch.canAutoDrain(sid), false);
  await dispatch.finish(sid, wake, 'COMPLETED');
  const ack = await event(first);
  assert.equal(ack.state, 'ACKED');
  assert(ack.acknowledgedAt);
  assert.equal(await dispatch.tryStart(sid, 'RESULT_WAKE'), null);
  console.log('PASS 重复完成去重、并发认领、未读释放、按 run 确认 ACK');

  const queuedIds = async () => (await a.repo.listPending(sid)).map(item => item.id);
  assert.deepEqual(await queuedIds(), [head.id, next.id]);
  assert.equal(await dispatch.canAutoDrain(sid), true);
  const drain = await compete('AUTO_DRAIN', 'AUTO_DRAIN');
  assert.equal(await queue.dequeue(sid, { runId: wake, headId: head.id! }), null);
  const reservation = { runId: drain.run, headId: head.id! };
  const items = await race(queue.dequeue(sid, reservation), b.queue.dequeue(sid, reservation));
  assert.deepEqual(items.flatMap(item => item ? [item.id] : []), [head.id]);
  assert.deepEqual(await queuedIds(), [next.id]);
  // dequeue 仅认领；未完成 USER 落库和 RUNNING 交接就释放会归还原队头。
  assert.equal((await a.repo.findById(head.id!))?.status, 'CLAIMED');
  const [saved, duplicate] = await race(
    queue.saveClaimedMessage(sid, head.id!, drain.run, head.content),
    b.queue.saveClaimedMessage(sid, head.id!, drain.run, head.content),
  );
  assert.equal(saved.id, duplicate.id);
  assert.deepEqual(await db.query('SELECT id FROM message WHERE session_id=? AND role=\'USER\'', [sid]), [saved]);
  await drain.owner.queue.startClaimedMessage(sid, drain.run);
  assert.equal((await parent()).phase, 'RUNNING');
  assert.equal((await a.repo.findById(head.id!))?.status, 'DELETED');
  // 本脚本不启动模型，仅模拟引擎写回终态；认领、交接和释放都走实际服务。
  const done = await db.execute(`UPDATE session SET phase='COMPLETED'
    WHERE id=? AND active_run_id=? AND phase='RUNNING'`, [sid, drain.run]);
  assert.equal(done.affectedRows, 1);
  await drain.owner.dispatch.finish(sid, drain.run, 'COMPLETED');
  assert.deepEqual(await queuedIds(), [next.id]);
  console.log('PASS ACK 后旧队列放行、并发只取同一队头一次');

  const retryRun = await start('FRESH_USER');
  const { execution: failed } = await spawn(await parent());
  await dispatch.finish(sid, retryRun, 'COMPLETED');
  assert(await ledger.terminal(failed, { status: 'FAILED', result: 'test failure' }));
  const attempts = await race(ledger.retry(failed), b.ledger.retry(failed));
  assert.equal(attempts.filter(Boolean).length, 1);
  const retry = attempts[0] ?? attempts[1];
  assert.equal(retry?.attemptNo, 2);
  assert(retry);
  assert.equal((await event(failed)).reason, 'SUPERSEDED');
  assert.equal((await event(failed)).state, 'SUPPRESSED');
  assert.equal(await ledger.terminal(failed, success), false);
  await blocked('CHILDREN_ACTIVE');
  assert(await ledger.terminal(retry, success));
  const hold = await start('RESULT_WAKE');
  const retryId = String((await event(retry)).id);
  assert.deepEqual(Object.keys(await ledger.consume(sid)), [retryId]);
  await ledger.markSeen(sid, [retryId]);
  await dispatch.finish(sid, hold, 'FAILED');
  assert.equal((await event(retry)).state, 'HELD');
  assert.equal(await dispatch.tryStart(sid, 'RESULT_WAKE'), null);
  await blocked('RECOVERY_REQUIRED');
  console.log('PASS 并发重试、旧尝试失效、父执行失败挂起');

  const resume = await start('FRESH_USER');
  const beforeStop = await parent();
  assert.deepEqual(Object.keys(await ledger.consume(sid)), [retryId]);
  const { execution: active } = await spawn(beforeStop);
  const stopped = await b.ledger.stop(sid);
  assert.deepEqual(stopped.map(row => row.id), [active.id]);
  const afterStop = await parent();
  assert.equal(afterStop.taskEpoch, beforeStop.taskEpoch! + 1);
  assert.equal(afterStop.stoppedRunId, resume);
  await assert.rejects(spawn(afterStop), /父任务已停止|执行权已变更/);
  assert.equal((await mapper.findById(active.id!))?.status, 'CANCELLED');
  assert.equal((await event(retry)).state, 'SUPPRESSED');
  assert.equal((await event(retry)).reason, 'TASK_STOPPED');
  assert.equal(await ledger.terminal(active, success), false);
  assert.equal(await ledger.retry(active), null);
  await assert.rejects(spawn(beforeStop), /父任务已停止|执行权已变更/);
  assert.equal(await b.dispatch.tryStart(sid, 'FRESH_USER'), null);
  await dispatch.finish(sid, resume, 'CANCELLED');
  await blocked('RECOVERY_REQUIRED');
  const restored = await start('FRESH_USER');
  assert.deepEqual(await ledger.consume(sid), {});
  await dispatch.finish(sid, restored, 'COMPLETED');
  assert.equal(await dispatch.canAutoDrain(sid), true);
  assert.deepEqual(await queuedIds(), [next.id]);
  console.log('PASS 手动恢复、整体停止、旧代次隔离、保留队列');
}

async function main() {
  const options = connectionOptions();
  const a = contender(options);
  const b = contender(options);
  try {
    const [left, right] = await race(identity(a.db), identity(b.db));
    assert.equal(left.uuid, right.uuid);
    assert.notEqual(left.cid, right.cid);
    // 这些表没有用户/代理外键；用合成身份，不依赖或更新任何种子行。
    const uid = randomInt(1_000_000_000, 2_000_000_000);
    const tag = `dispatch-${randomUUID()}`;
    const sid = await a.db.insert('session', {
      userId: uid, agentId: uid, title: tag, executionMode: 'LOCAL', phase: 'COMPLETED', status: 'ACTIVE',
    });
    try {
      await verify(a, b, sid, uid, tag);
    } finally {
      await cleanup(a.db, sid, tag);
      console.log(`CLEAN parent=${sid}`);
    }
  } finally {
    a.dispatch.close();
    b.dispatch.close();
    await Promise.all([a.db.close(), b.db.close()]);
  }
}

main().catch((error: unknown) => {
  console.error('FAIL', error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
});
