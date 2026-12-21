import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Db } from '../../db/db.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import { assignLease } from './subagent-execution-lease.js';
import { SubagentExecutionMapper } from './subagent-execution.mapper.js';
import { BackgroundSubagentManager } from './background-subagent-manager.js';
import { SubagentResultDeliveryService } from './subagent-result-delivery.service.js';

// 真实执行 mapper、事务与状态转换 SQL；仅适配 SQLite 的时间函数、IF 和行锁语法。
function fixture() {
  const sql = new DatabaseSync(':memory:');
  handles.push(sql);
  sql.exec(`CREATE TABLE session (id INTEGER PRIMARY KEY, deleted DEFAULT 0, task_epoch DEFAULT 4, active_run_id,
    dispatch_revision DEFAULT 0, dispatch_paused DEFAULT 0, user_id DEFAULT 8, last_runtime_user_id, phase DEFAULT 'COMPLETED',
    subagent_hold_reason, stopped_run_id, session_type, parent_session_id, updated_at, title);
    INSERT INTO session(id,active_run_id) VALUES(1,'r1');
    INSERT INTO session(id,parent_session_id,session_type) VALUES(2,1,'SUBAGENT');
    CREATE TABLE subagent_execution (id INTEGER PRIMARY KEY, parent_session_id DEFAULT 1, parent_epoch DEFAULT 4,
      child_session_id DEFAULT 2, attempt_no DEFAULT 1, runtime_user_id DEFAULT 8, invocation_type DEFAULT 'BACKGROUND',
      status DEFAULT 'RUNNING', recovery_token, execution_owner, execution_lease_until, cancel_requested DEFAULT 0, delivery_status DEFAULT 'PENDING',
      started_at, completed_at, result, final_message_id, execution_start_message_id, parent_assistant_message_id,
      parent_tool_message_id, parent_result_delivered_at, total_rounds,total_tool_calls,total_prompt_tokens,total_completion_tokens,
      agent_type DEFAULT 'worker', task_description, parent_tool_call_id DEFAULT 'call1');
    INSERT INTO subagent_execution(id) VALUES(7);
    CREATE TABLE subagent_result_event (id INTEGER PRIMARY KEY, parent_session_id, parent_epoch, child_session_id,
      execution_id, attempt_no, runtime_user_id, outcome, payload, state, reason, claimed_run_id, seen_at, acknowledged_at,
      next_retry_at, retry_count, UNIQUE(execution_id, attempt_no));
    CREATE TABLE message (id INTEGER PRIMARY KEY, session_id, role, content, thinking_content, tool_call_id, tool_calls,
      token_count,model_id,metadata,source_session_id,deleted);`);
  const statements: string[] = [];
  function prepare({ sql: query, values }: { sql: string; values: unknown[] }) {
    statements.push(query);
    const stmt = sql.prepare(query.replaceAll(' FOR UPDATE', '').replaceAll('<=>', ' IS ')
      .replaceAll('DATE_ADD(NOW(3), INTERVAL 120 SECOND)', "datetime('now','+120 seconds')")
      .replace(/NOW\(3?\)/g, 'CURRENT_TIMESTAMP').replaceAll('IF(', 'IIF('));
    const args = values.map(v => typeof v === 'boolean' ? Number(v) : v as string | number | null);
    return { stmt, args };
  }
  const connection = {
    beginTransaction: () => sql.exec('BEGIN'), release() {}, rollback: () => sql.exec('ROLLBACK'),
    commit() { sql.exec('COMMIT'); statements.push('commit'); },
    query(q: Parameters<typeof prepare>[0]) { const { stmt, args } = prepare(q); return [stmt.all(...args)]; },
    execute(q: Parameters<typeof prepare>[0]) {
      const { stmt, args } = prepare(q);
      const res = stmt.run(...args);
      return [{ affectedRows: res.changes, insertId: res.lastInsertRowid }];
    },
  };
  const pool = { getConnection: vi.fn(async () => connection) };
  const db = new Db(pool as never);
  const mapper = new SubagentExecutionMapper(db);
  const wake = vi.fn();
  const recordSubagentDone = vi.fn();
  const broadcastCompletionNotice = vi.fn();
  const finishSubagent = vi.fn();
  const loop = { getCancelFlag: vi.fn(), registerCancelFlag: () => new AtomicBoolean(),
    getCancelReason: vi.fn(() => undefined), removeCancelFlag: vi.fn() };
  const submit = vi.fn();
  const executeVisible = vi.fn(async () => ({ executionId: 'worker-run' }));
  const deps = {
    subagentExecutionMapper: mapper, inboxRecorder: { recordSubagentDone }, completionNoticeBroadcaster: { broadcastCompletionNotice },
    sessionMapper: { selectById: (id: number) => db.queryOne('SELECT * FROM session WHERE id = ?', [id]) },
    agentLoop: () => loop, agentExecutor: { submit }, localToolSessionRegistry: {},
    definitionRegistry: { getDefinition: () => ({ name: 'worker' }) },
    harnessService: () => ({ buildContext: async () => ({ tools: [], availableSkillDocs: new Map() }) }),
    subagentInvocationService: { createBackground: async () => {
      const execution = (await mapper.findById(7))!;
      await assignLease(db, execution);
      return { child: { id: 2 }, execution };
    } },
    visibilityService: { notifySubagentCreated: vi.fn(), finishSubagent, executeVisible },
    sessionService: { getMessagesAfterId: async () => [{ role: 'ASSISTANT', content: '结论' }], saveMessage: vi.fn() },
  };
  const manager = new BackgroundSubagentManager(deps as never);
  manager.setWakeHandler(wake);
  const row = async (id = 7) => (await mapper.findById(id))!;
  const owned = async (id = 7) => {
    const execution = await row(id);
    await assignLease(db, execution);
    return execution;
  };
  const finish = async (id = 7, result = 'ok') => mapper.updateTerminal(await owned(id), { status: 'COMPLETED', result });
  const events = () => sql.prepare('SELECT * FROM subagent_result_event ORDER BY id').all();
  return { sql, db, pool, mapper, manager, row, owned, finish, wake, events, statements, recordSubagentDone,
    broadcastCompletionNotice, finishSubagent, submit, executeVisible, loop };
}

const handles: DatabaseSync[] = [];
afterEach(() => { for (const handle of handles.splice(0)) handle.close(); });

describe('BackgroundSubagentManager 持久化重试与通知', () => {
  it('新尝试清空旧终态和统计，旧 callback 不得收敛新尝试，历史快照不可变', async () => {
    const { sql, row, owned, mapper, manager, events } = fixture();
    const original = await owned();
    await mapper.updateTerminal(original, { status: 'FAILED', result: 'old', finalMessageId: 500, totalRounds: 3,
      totalToolCalls: 5, totalPromptTokens: 1200, totalCompletionTokens: 300 });
    sql.exec('INSERT INTO message(id, session_id) VALUES(500,2)');
    await manager.consumeResults(1);
    const began = await manager.beginRetry(1, 2);
    expect(began).toMatchObject({ ok: true, taskId: 7, attemptNo: 2 });
    expect(await row()).toMatchObject({ status: 'RUNNING', result: null, completedAt: null, finalMessageId: null,
      executionStartMessageId: 500, deliveryStatus: 'PENDING' });
    expect(await manager.progress(1,7)).toMatchObject({ status: 'RUNNING', totalRounds: 0, totalToolCalls: 0,
      totalPromptTokens: 0, totalCompletionTokens: 0 });
    expect(await mapper.updateTerminal(original, { status: 'COMPLETED' })).toBe(false);
    expect(events()[0].state).toBe('SUPPRESSED');
    expect(JSON.parse(String(events()[0].payload)).result).toBe('old');
    expect(await manager.counts(1)).toMatchObject({ activeChildren: 1, unhandledResults: 0 });
    await manager.completeRetry(1,7,'FAILED',1);
    expect((await row()).status).toBe('RUNNING');
    await manager.completeRetry(1,7,'FAILED',2);
    expect(events()[1]).toMatchObject({ attempt_no: 2, outcome: 'FAILED' });
  });

  it.each(['FAILED','CANCELLED','COMPLETED'] as const)('父 COMPLETED 接收重试 %s；通知与确认互不替代', async status => {
    const { manager, row, finish, events, recordSubagentDone, broadcastCompletionNotice, db } = fixture();
    await finish();
    expect(await manager.beginRetry(1,2)).toMatchObject({ ok: true });
    await manager.completeRetry(1,7,status);
    expect(await row()).toMatchObject({ status, deliveryStatus: 'DELIVERED' });
    expect(events()[1].state).toBe('PENDING');
    expect(recordSubagentDone).toHaveBeenCalledWith(expect.objectContaining({ executionId: 7, status }));
    expect(broadcastCompletionNotice).toHaveBeenCalledWith(8, expect.objectContaining({ sessionId: 1,
      data: expect.objectContaining({ messageId: 1, status, metadata: expect.stringContaining('"attemptNo":2') }) }));
    const result = JSON.parse((await manager.consumeResults(1))['2']);
    expect(result).toMatchObject({ task_id: 7, attempt_no: 2, status });
    if (status === 'COMPLETED') expect(result.result).toBe('结论');
    expect(await new SubagentResultDeliveryService(db).deliver(7)).toBe('SKIPPED');
    expect(events()[1].state).toBe('CLAIMED');
  });

  it('拒绝运行中、跨父和非子会话重试', async () => {
    const { manager, sql, finish } = fixture();
    expect((await manager.beginRetry(1,2)).ok).toBe(false);
    await finish();
    expect((await manager.beginRetry(99,2)).ok).toBe(false);
    sql.exec("UPDATE session SET session_type='SIDE_TASK' WHERE id=2");
    expect((await manager.beginRetry(1,2)).ok).toBe(false);
  });

  it('通知提交故障保留 PENDING，恢复只补通知，不重发事件；广播异常不改变终态', async () => {
    const { manager, sql, row, finish, events, recordSubagentDone, broadcastCompletionNotice, db } = fixture();
    await finish();
    await manager.beginRetry(1,2);
    sql.exec(`CREATE TRIGGER reject BEFORE INSERT ON message BEGIN SELECT RAISE(ABORT,'notice failed'); END`);
    await manager.completeRetry(1,7,'COMPLETED');
    expect(await row()).toMatchObject({ status: 'COMPLETED', deliveryStatus: 'PENDING' });
    expect(recordSubagentDone).not.toHaveBeenCalled();
    expect(broadcastCompletionNotice).not.toHaveBeenCalled();
    sql.exec('DROP TRIGGER reject');
    broadcastCompletionNotice.mockImplementation(() => { throw new Error('closed'); });
    expect(await new SubagentResultDeliveryService(db, undefined, undefined, { broadcastCompletionNotice }).deliver(7)).toBe('DELIVERED');
    expect(events()).toHaveLength(2);
  });

  it('单独取消排队中的执行仍产生事件，不继承主 run 的取消标志', async () => {
    const { manager, mapper, row, submit, executeVisible, events, loop, recordSubagentDone } = fixture();
    await manager.spawn(1,'worker','工作','tc');
    await mapper.ledger.requestCancel(await row());
    await submit.mock.calls[0][0]();
    expect(executeVisible).not.toHaveBeenCalled();
    expect(loop.getCancelFlag).not.toHaveBeenCalledWith(1);
    expect(events()[0]).toMatchObject({ state: 'PENDING', outcome: 'CANCELLED' });
    expect(recordSubagentDone).toHaveBeenCalledOnce();
  });

  it('父删除或代次过期时不再启动排队任务，不投递或唤醒', async () => {
    for (const change of ['deleted=1', 'task_epoch=5']) {
      const { sql, manager, submit, executeVisible, events, wake, recordSubagentDone } = fixture();
      await manager.spawn(1, 'worker', '工作', 'tc');
      sql.exec(`UPDATE session SET ${change} WHERE id=1`);
      await submit.mock.calls[0][0]();
      expect(executeVisible).not.toHaveBeenCalled();
      expect(events()).toHaveLength(0);
      expect(wake).not.toHaveBeenCalled();
      expect(recordSubagentDone).not.toHaveBeenCalled();
    }
  });

  it('并发整体取消已收敛，执行器迟到的成功不覆盖、不重复收尾', async () => {
    const { manager, row, submit, executeVisible, events, finishSubagent } = fixture();
    executeVisible.mockImplementationOnce(async () => {
      await manager.cancelAllForParent(1);
      return { executionId: 'late' };
    });
    await manager.spawn(1, 'worker', '工作', 'tc');
    await submit.mock.calls[0][0]();
    expect(await row()).toMatchObject({ status: 'CANCELLED', deliveryStatus: 'SUPPRESSED' });
    expect(finishSubagent).toHaveBeenCalledOnce();
    expect(events()).toHaveLength(0);
  });

  it('父本轮结束后子执行正常启动，提交失败同样入账', async () => {
    for (const reject of [false,true]) {
      const { manager, submit, events, executeVisible, recordSubagentDone } = fixture();
      if (reject) submit.mockImplementation(() => { throw new Error('busy'); });
      expect((await manager.spawn(1,'worker','工作','tc')).ok).toBe(!reject);
      if (!reject) await submit.mock.calls[0][0]();
      expect(executeVisible).toHaveBeenCalledTimes(reject ? 0 : 1);
      expect(events()[0]).toMatchObject({ state: 'PENDING', outcome: reject ? 'FAILED' : 'COMPLETED' });
      expect(recordSubagentDone).toHaveBeenCalledOnce();
    }
  });
});

describe('子执行租约与主体隔离', () => {
  it('新快照不能重复认领 RECOVERING；到期不得续租，接管轮换令牌，旧回调失效', async () => {
    const { mapper, row, sql, events } = fixture();
    const original = await row();
    expect(await mapper.claimRecovering(original)).toBe(true);
    const live = (await mapper.listRecoveryCandidates())[0];
    expect(live).toMatchObject({ status: 'RECOVERING', leaseLive: 1 });
    expect(await mapper.claimRecovering(live)).toBe(false);
    const old = mapper.keepAlive(original);
    const flag = new AtomicBoolean();
    old.bind(flag);
    sql.exec(`UPDATE subagent_execution SET execution_lease_until = CURRENT_TIMESTAMP`);
    expect(await old.check()).toBe(false);
    expect(flag.get()).toBe(true);
    expect(await mapper.updateTerminal(original, { status: 'FAILED' })).toBe(false);
    const next = await row();
    expect(await mapper.claimRecovering(next)).toBe(true);
    expect(next.recoveryToken).not.toBe(original.recoveryToken);
    expect(await mapper.updateTerminal(original, { status: 'FAILED' })).toBe(false);
    expect(await mapper.updateTerminal({ ...next, executionOwner: 'another' }, { status: 'FAILED' })).toBe(false);
    expect(await mapper.updateTerminal(next, { status: 'COMPLETED' })).toBe(true);
    expect(await row()).toMatchObject({ executionOwner: null, executionLeaseUntil: null });
    expect(events()).toHaveLength(1);
  });

  it.each(['排队', '恢复', '重试'])('%s 期间定期续租，重新扫描不可接管，结束释放定时器', async mode => {
    vi.useFakeTimers();
    try {
      const { mapper, manager, sql, row, submit, finish, loop } = fixture();
      let close: () => Promise<void>;
      if (mode === '排队') {
        await manager.spawn(1, 'worker', '工作', 'tc');
        close = submit.mock.calls[0][0];
      } else if (mode === '恢复') {
        const scan = await row();
        expect(await mapper.claimRecovering(scan)).toBe(true);
        const lease = mapper.keepAlive(scan);
        close = async () => { lease.close(); };
      } else {
        await finish();
        expect((await manager.beginRetry(1, 2)).ok).toBe(true);
        const flag = new AtomicBoolean();
        loop.getCancelFlag.mockReturnValue(flag);
        expect((await manager.buildRetryContext(2)).cancelFlag).toBe(flag);
        close = () => manager.completeRetry(1, 7, 'COMPLETED', 2);
      }
      sql.exec(`UPDATE subagent_execution SET execution_lease_until = datetime('now','+30 seconds')`);
      await vi.advanceTimersByTimeAsync(15000);
      expect(sql.prepare(`SELECT execution_lease_until > datetime('now','+90 seconds') AS renewed FROM subagent_execution`).get()?.renewed).toBe(1);
      expect(await mapper.claimRecovering(await row())).toBe(false);
      await close();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('运行中失权设置原标记且迟到回调不写终态', async () => {
    vi.useFakeTimers();
    try {
      const { mapper, manager, sql, row, submit, executeVisible, events } = fixture();
      const flags: boolean[] = [];
      executeVisible.mockImplementationOnce(async () => {
        const context = (executeVisible.mock.calls[0] as unknown[])[1] as { cancelFlag: AtomicBoolean };
        sql.exec(`UPDATE subagent_execution SET execution_lease_until = CURRENT_TIMESTAMP`);
        await mapper.claimRecovering(await row());
        await vi.advanceTimersByTimeAsync(15000);
        flags.push(context.cancelFlag.get());
        return { executionId: 'stale' };
      });
      await manager.spawn(1, 'worker', '工作', 'tc');
      await submit.mock.calls[0][0]();
      expect(flags).toEqual([true]);
      expect((await row()).status).toBe('RECOVERING');
      expect(events()).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('指定查询、列表与卡片按主体、代次过滤，运行中只显示本次消息', async () => {
    const { sql, manager } = fixture();
    sql.exec(`UPDATE session SET title='历史标题' WHERE id=2;
      UPDATE subagent_execution SET invocation_type='FOLLOWUP',task_description='本次任务' WHERE id=7;
      INSERT INTO subagent_execution(id,runtime_user_id,status,result) VALUES(8,9,'COMPLETED','私有'),(9,NULL,'COMPLETED','未知');
      INSERT INTO subagent_execution(id,parent_epoch,status,result) VALUES(10,3,'COMPLETED','历史');
      INSERT INTO subagent_execution(id,child_session_id,runtime_user_id) VALUES(11,3,9);
      INSERT INTO message(id, session_id, role, content, deleted) VALUES(1,2,'ASSISTANT','历史消息',0);`);
    for (const id of [8,9,10,11]) expect(await manager.progress(1,id)).toBeNull();
    expect(await manager.progress(1,null)).toEqual([expect.objectContaining({ taskId: 7, recentOutput: null })]);
    expect(await manager.listRunning(1)).toEqual([expect.objectContaining({ taskId: 7, title: '本次任务' })]);
    sql.exec(`UPDATE subagent_execution SET execution_start_message_id=2 WHERE id=7;
      INSERT INTO message(id,session_id,role,content,deleted) VALUES(3,2,'ASSISTANT','本轮',0),(4,2,'ASSISTANT','已删除',1)`);
    expect(await manager.progress(1,7)).toMatchObject({ recentOutput: '本轮' });
    sql.exec(`UPDATE session SET last_runtime_user_id=9 WHERE id=1`);
    expect(await manager.progress(1,7)).toBeNull();
    expect(await manager.progress(1,8)).toMatchObject({ recentOutput: '私有' });
    sql.exec('UPDATE session SET task_epoch=5 WHERE id=1');
    expect(await manager.progress(1,null)).toEqual([]);
    expect(await manager.listRunning(1)).toEqual([]);
  });

  it('WS 只持久化取消本代的指定子执行，并通知已注册标记', async () => {
    const { sql, manager, loop, row } = fixture();
    sql.exec('INSERT INTO subagent_execution(id,child_session_id) VALUES(8,3)');
    const flag = new AtomicBoolean();
    loop.getCancelFlag.mockReturnValue(flag);
    expect(await manager.cancelForChild(99,2)).toBe(false);
    expect(flag.get()).toBe(false);
    expect(await manager.cancelForChild(1,2)).toBe(true);
    expect(flag.get()).toBe(true);
    expect((await row()).cancelRequested).toBe(1);
    sql.exec('UPDATE session SET task_epoch=5 WHERE id=1');
    expect(await manager.cancelForChild(1,3)).toBe(false);
    expect((await row(8)).cancelRequested).toBe(0);
  });
});

describe('子执行事务账本', () => {
  it('十条合并、显式等待和轮首互斥、seen 仅成功收尾确认，迟到项保留', async () => {
    const { manager, sql, finish, events } = fixture();
    for (let i = 8; i <= 17; i++) sql.exec(`INSERT INTO subagent_execution(id) VALUES(${i})`);
    for (let i = 7; i < 17; i++) await finish(i);
    expect(await manager.counts(1)).toEqual({ activeChildren: 1, unhandledResults: 10, held: false });
    expect(await manager.waitForAll(1, null, 0)).toEqual({ completed: false, timedOut: true });
    const results = await manager.consumeResults(1);
    expect(Object.keys(results)).toHaveLength(10);
    expect(JSON.parse(results['1'])).toMatchObject({ event_id: '1', task_id: 7, attempt_no: 1 });
    expect(await manager.consumeResults(1)).toEqual({});
    expect(await manager.pendingWake(1)).toBe(false);
    await manager.markResultsSeen(1, ['1','2','1','not-an-id','11']);
    await finish(17);
    await manager.finishRun(1, 'COMPLETED', undefined, 'old');
    expect(events()[0].state).toBe('CLAIMED');
    await manager.finishRun(1, 'COMPLETED', undefined, 'r1');
    expect(events().map(e => e.state)).toEqual(['ACKED','ACKED', ...Array(9).fill('PENDING')]);
    expect(await manager.hasOutstanding(1)).toBe(true);
    expect(await manager.pendingWake(1)).toBe(true);
  });

  it.each(['CANCELLED','RELEASED'] as const)('%s 归还 seen、主执行锁内只用 tx，回滚恢复 CLAIMED', async status => {
    const { manager, db, pool, finish, events } = fixture();
    await finish();
    await manager.consumeResults(1);
    await manager.markResultsSeen(1, ['1']);
    pool.getConnection.mockClear();
    await expect(db.transaction(async tx => {
      expect(await manager.hasOutstanding(1, tx)).toBe(true);
      await manager.finishRun(1, status, tx, 'r1');
      await manager.resumeHeld(1, tx);
      expect(await manager.pendingWake(1, tx)).toBe(true);
      throw new Error('rollback');
    })).rejects.toThrow('rollback');
    expect(pool.getConnection).toHaveBeenCalledOnce();
    expect(events()[0].state).toBe('CLAIMED');
    await manager.finishRun(1, status);
    expect(events()[0]).toMatchObject({ state: 'PENDING', claimed_run_id: null, seen_at: null });
  });

  it('失败暂停已有和迟到项，按运行身份恢复；ACK 后不再唤醒', async () => {
    const { manager, sql, finish, events } = fixture();
    sql.exec('INSERT INTO subagent_execution(id) VALUES(8)');
    await finish();
    await manager.consumeResults(1);
    await manager.finishRun(1, 'FAILED');
    await finish(8);
    expect(events().map(e => e.state)).toEqual(['HELD','HELD']);
    expect(await manager.counts(1)).toEqual({ activeChildren: 0, unhandledResults: 2, held: true });
    sql.exec('UPDATE session SET last_runtime_user_id=9');
    await manager.resumeHeld(1);
    expect(await manager.pendingWake(1)).toBe(false);
    expect(await manager.consumeResults(1)).toEqual({});
    sql.exec("UPDATE session SET last_runtime_user_id=8, active_run_id='r2'");
    await manager.resumeHeld(1);
    await manager.markResultsSeen(1, Object.keys(await manager.consumeResults(1)));
    await manager.finishRun(1, 'COMPLETED');
    expect(await manager.hasOutstanding(1)).toBe(false);
    expect(await manager.pendingWake(1)).toBe(false);
    expect(events().every(e => e.acknowledged_at != null)).toBe(true);
  });

  it('单条超限保留前后文和详情定位，预算外项可继续领取', async () => {
    const { manager, sql, finish } = fixture();
    sql.exec('INSERT INTO subagent_execution(id) VALUES(8),(9)');
    for (const id of [7,8,9]) await finish(id, 'x'.repeat(13000) + 'END');
    const first = await manager.consumeResults(1);
    expect(Object.keys(first)).toEqual(['1','2']);
    expect(first['1']).toContain('子会话 #2');
    expect(first['1']).toContain('END');
    expect(Object.keys(await manager.consumeResults(1))).toEqual(['3']);
  });

  it('整体停止推进 epoch、取消在途、抑制未确认事件，旧回调和重试失效', async () => {
    const { manager, sql, finish, events, mapper, row, wake } = fixture();
    sql.exec('INSERT INTO subagent_execution(id) VALUES(8)');
    const old = await row(8);
    await finish();
    await manager.consumeResults(1);
    await manager.cancelAllForParent(1);
    expect(events()[0].state).toBe('SUPPRESSED');
    expect(sql.prepare('SELECT stopped_run_id, task_epoch, dispatch_paused FROM session WHERE id=1').get())
      .toMatchObject({ stopped_run_id: 'r1', task_epoch: 5, dispatch_paused: 1 });
    expect((await row(8)).status).toBe('CANCELLED');
    expect(await mapper.updateTerminal(old, { status: 'COMPLETED' })).toBe(false);
    expect((await manager.beginRetry(1, 2)).ok).toBe(false);
    expect(await manager.hasOutstanding(1)).toBe(false);
    expect(wake).toHaveBeenCalledOnce();
  });

  it('恢复 token 排除同快照竞争者及原执行回调，恢复中依然阻止放行', async () => {
    const { mapper, manager, row, events } = fixture();
    const a = await row(), b = await row();
    expect(await mapper.claimRecovering(a)).toBe(true);
    expect(await mapper.claimRecovering(b)).toBe(false);
    expect(await manager.hasOutstanding(1)).toBe(true);
    expect(await mapper.updateTerminal(b, { status: 'FAILED' })).toBe(false);
    expect(await mapper.updateTerminal(a, { status: 'COMPLETED' })).toBe(true);
    expect(events()).toHaveLength(1);
  });

  it('终态和事件同事务、提交后通知、重复回调不覆盖', async () => {
    const { sql, statements, row, mapper, finish, wake, events, manager } = fixture();
    const original = await row();
    sql.exec(`CREATE TRIGGER reject BEFORE INSERT ON subagent_result_event BEGIN SELECT RAISE(ABORT,'reject'); END`);
    await expect(finish()).rejects.toThrow('reject');
    expect((await row()).status).toBe('RUNNING');
    expect(wake).not.toHaveBeenCalled();
    sql.exec('DROP TRIGGER reject');
    wake.mockImplementation(() => statements.push('wake'));
    expect(await finish()).toBe(true);
    expect(statements.slice(-2)).toEqual(['commit','wake']);
    expect(await mapper.updateTerminal(original, { status: 'FAILED' })).toBe(false);
    expect(events()).toHaveLength(1);
    expect(await manager.listWakeable()).toEqual([]);
    sql.exec('UPDATE session SET active_run_id=NULL WHERE id=1');
    expect(await manager.listWakeable()).toEqual([1]);
    expect(await manager.consumeResults(1)).toEqual({});
  });
});
