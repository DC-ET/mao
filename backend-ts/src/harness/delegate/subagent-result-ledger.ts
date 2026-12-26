import type { SubagentResultTriggerItem } from '@mao/contracts';
import { assignLease, executionOwner } from './subagent-execution-lease.js';
import { loadSeenSubagentTriggers } from '../core/background-review.js';
import { nowSql } from '../../common/datetime.js';
import type { Db } from '../../db/db.js';
import type { SubagentExecution } from '../../session/types.js';
import type { Session } from '../deps.js';
import { harnessLog } from '../log.js';

export type Parent = Session & {
  taskEpoch?: number;
  activeRunId?: string | null;
  stoppedRunId?: string | null;
  subagentHoldReason?: string | null;
  deleted?: number;
};
export type Outcome = 'COMPLETED' | 'CANCELLED' | 'FAILED';
export type Counts = { activeChildren: number; unhandledResults: number; held: boolean };
const OPEN = "('PENDING','CLAIMED','HELD')";
const ACTIVE = "('RUNNING','RECOVERING')";
const ASYNC = "('BACKGROUND','FOLLOWUP')";
const WAKEABLE = `r.state = 'PENDING' AND (r.next_retry_at IS NULL OR r.next_retry_at <= NOW(3))
  AND p.deleted = 0 AND p.task_epoch = r.parent_epoch AND p.subagent_hold_reason IS NULL
  AND r.runtime_user_id = COALESCE(p.last_runtime_user_id, p.user_id)`;

export function lockParent(tx: Db, sid: number): Promise<Parent | null> {
  return tx.queryOne<Parent>('SELECT * FROM session WHERE id = ? FOR UPDATE', [sid]);
}

/** CANCELLED can be just a displaced run. Only a task stop invalidates its epoch. */
export function current(parent: Parent | null, row: SubagentExecution): parent is Parent {
  return !!parent && !parent.deleted && parent.id === row.parentSessionId
    && (parent.taskEpoch ?? 0) === (row.parentEpoch ?? 0);
}

export function sameAttempt(a: SubagentExecution, b: SubagentExecution): boolean {
  return a.id === b.id && a.parentSessionId === b.parentSessionId && a.childSessionId === b.childSessionId
    && (a.parentEpoch ?? 0) === (b.parentEpoch ?? 0) && (a.attemptNo ?? 1) === (b.attemptNo ?? 1);
}

export function background(e: SubagentExecution): boolean {
  return e.invocationType === 'BACKGROUND' || e.invocationType === 'FOLLOWUP';
}

export async function bump(tx: Db, sid: number): Promise<void> {
  await tx.execute('UPDATE session SET dispatch_revision = dispatch_revision + 1 WHERE id = ?', [sid]);
}

export async function supersede(tx: Db, row: SubagentExecution): Promise<void> {
  await tx.execute(`UPDATE subagent_result_event SET state = 'SUPPRESSED', reason = 'SUPERSEDED'
    WHERE execution_id = ? AND attempt_no = ? AND state IN ${OPEN}`, [row.id, row.attemptNo ?? 1]);
}

export function snapshot(e: SubagentExecution): string {
  const full = e.result ?? '';
  const result = full.length <= 12000 ? full : `${full.slice(0, 9600)}…[截断，详见子会话 #${e.childSessionId}]…${full.slice(-2200)}`;
  const prompt = e.totalPromptTokens ?? 0;
  const completion = e.totalCompletionTokens ?? 0;
  return JSON.stringify({
    task_id: e.id, attempt_no: e.attemptNo ?? 1, child_session_id: e.childSessionId,
    task: e.taskDescription?.slice(0, 400), agent_type: e.agentType ?? '', status: e.status,
    success: e.status === 'COMPLETED', cancelled: e.status === 'CANCELLED', result,
    error: e.status === 'COMPLETED' ? undefined : result.slice(0, 2000),
    rounds: e.totalRounds ?? 0, tool_calls: e.totalToolCalls ?? 0,
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
    final_message_id: e.finalMessageId ?? null,
  });
}

/** Mutations always lock the parent first. Only execution finish creates an event;
 * notification retries and historical DELEGATE repairs never create events. */
export class SubagentResultLedger {
  private wake?: (sid: number) => void;
  constructor(readonly db: Db) {}

  setWakeHandler(fn: (sid: number) => void): void { this.wake = fn; }

  notify(sid: number): void {
    // An exception after commit must never cause a second (FAILED) completion.
    void Promise.resolve().then(() => this.wake?.(sid)).catch((err) => {
      harnessLog('warn', `subagent_wake_failed parent=${sid}`, err);
    });
  }

  async counts(sid: number, tx = this.db): Promise<Counts> {
    // 同一快照：不能分别查询运行数和结果数，在并发创建/完成之间读出两个零。
    const row = await tx.queryOne<{ activeChildren: number; unhandledResults: number; held: number }>(`
      SELECT (SELECT COUNT(*) FROM subagent_execution e WHERE e.parent_session_id = p.id
                AND e.parent_epoch = p.task_epoch AND e.invocation_type IN ${ASYNC} AND e.status IN ${ACTIVE}) active_children,
             (SELECT COUNT(*) FROM subagent_result_event r WHERE r.parent_session_id = p.id
                AND r.parent_epoch = p.task_epoch AND r.state IN ${OPEN}) unhandled_results,
             (p.subagent_hold_reason IS NOT NULL OR EXISTS (SELECT 1 FROM subagent_result_event r
                WHERE r.parent_session_id = p.id AND r.parent_epoch = p.task_epoch AND r.state = 'HELD')) held
        FROM session p WHERE p.id = ? AND p.deleted = 0`, [sid]);
    return { activeChildren: Number(row?.activeChildren ?? 0), unhandledResults: Number(row?.unhandledResults ?? 0), held: !!row?.held };
  }

  /** 列表 / 详情首屏批量计数（只读）：与 counts 同口径，避免逐会话查询。 */
  async countsMany(sids: number[]): Promise<Map<number, Counts>> {
    const ids = [...new Set(sids.filter((sid) => Number.isInteger(sid) && sid > 0))];
    const result = new Map<number, Counts>();
    for (const sid of ids) result.set(sid, { activeChildren: 0, unhandledResults: 0, held: false });
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.db.query<{ sessionId: number; activeChildren: number; unhandledResults: number; held: number }>(`
        SELECT p.id AS session_id,
               (SELECT COUNT(*) FROM subagent_execution e WHERE e.parent_session_id = p.id
                  AND e.parent_epoch = p.task_epoch AND e.invocation_type IN ${ASYNC} AND e.status IN ${ACTIVE}) active_children,
               (SELECT COUNT(*) FROM subagent_result_event r WHERE r.parent_session_id = p.id
                  AND r.parent_epoch = p.task_epoch AND r.state IN ${OPEN}) unhandled_results,
               (p.subagent_hold_reason IS NOT NULL OR EXISTS (SELECT 1 FROM subagent_result_event r
                  WHERE r.parent_session_id = p.id AND r.parent_epoch = p.task_epoch AND r.state = 'HELD')) held
        FROM session p WHERE p.id IN (${placeholders}) AND p.deleted = 0`, chunk);
      for (const row of rows) {
        result.set(Number(row.sessionId), {
          activeChildren: Number(row.activeChildren ?? 0),
          unhandledResults: Number(row.unhandledResults ?? 0),
          held: !!Number(row.held ?? 0),
        });
      }
    }
    return result;
  }

  async pendingWake(sid: number, tx = this.db): Promise<boolean> {
    return !!await tx.queryOne(`SELECT r.id FROM subagent_result_event r JOIN session p ON p.id = r.parent_session_id
      WHERE p.id = ? AND ${WAKEABLE} LIMIT 1`, [sid]);
  }

  async listWakeable(): Promise<number[]> {
    const rows = await this.db.query<{ parentSessionId: number }>(`SELECT r.parent_session_id
      FROM subagent_result_event r JOIN session p ON p.id = r.parent_session_id
      WHERE p.active_run_id IS NULL AND p.dispatch_paused = 0 AND p.phase IN ('COMPLETED','IDLE') AND ${WAKEABLE}
      GROUP BY r.parent_session_id ORDER BY MIN(r.id) LIMIT 256`);
    return rows.map(row => row.parentSessionId);
  }

  async consume(sid: number): Promise<Record<string, string>> {
    return this.db.transaction(async tx => {
      const p = await lockParent(tx, sid);
      const result: Record<string, string> = {};
      if (!p?.activeRunId || p.activeRunId === p.stoppedRunId || p.deleted || p.subagentHoldReason) return result;
      const rows = await tx.query<{ id: number; payload: string }>(`SELECT id, payload FROM subagent_result_event
        WHERE parent_session_id = ? AND parent_epoch = ? AND state = 'PENDING' AND runtime_user_id = ?
          AND (next_retry_at IS NULL OR next_retry_at <= NOW(3)) ORDER BY id LIMIT 32 FOR UPDATE`,
        [sid, p.taskEpoch, p.lastRuntimeUserId ?? p.userId]);
      let budget = 32000;
      for (const row of rows) {
        const value = JSON.stringify({ ...JSON.parse(row.payload), event_id: String(row.id) });
        if (budget < value.length && budget < 32000) break;
        result[String(row.id)] = value;
        budget -= value.length;
      }
      const ids = Object.keys(result);
      if (ids.length) {
        await tx.execute(`UPDATE subagent_result_event SET state = 'CLAIMED', claimed_run_id = ?, seen_at = NULL
          WHERE id IN (${ids.map(() => '?')}) AND state = 'PENDING'`, [p.activeRunId, ...ids]);
        await bump(tx, sid);
      }
      return result;
    });
  }

  async markSeen(sid: number, ids: string[]): Promise<void> {
    const unique = [...new Set(ids.filter(id => /^\d+$/.test(id)))];
    if (!unique.length) return;
    await this.db.transaction(async tx => {
      const p = await lockParent(tx, sid);
      if (!p?.activeRunId || p.deleted) return;
      await tx.execute(`UPDATE subagent_result_event SET seen_at = NOW(3)
        WHERE parent_session_id = ? AND parent_epoch = ? AND claimed_run_id = ? AND state = 'CLAIMED'
          AND id IN (${unique.map(() => '?')})`, [sid, p.taskEpoch, p.activeRunId, ...unique]);
    });
  }

  /** 查询当前 run 已送模的子代理结果来源（用于失败重试等路径补齐触发来源元数据）。 */
  async listSeenTriggers(sid: number, runId: string): Promise<SubagentResultTriggerItem[]> {
    const p = await this.db.queryOne<Parent>('SELECT * FROM session WHERE id = ? AND deleted = 0', [sid]);
    if (!p || p.activeRunId !== runId) return [];
    const runtimeUserId = p.lastRuntimeUserId ?? p.userId;
    if (runtimeUserId == null) return [];
    return loadSeenSubagentTriggers(this.db, {
      parentSessionId: sid,
      parentEpoch: p.taskEpoch ?? 0,
      runtimeUserId,
      runId,
    });
  }

  async finish(sid: number, status: Outcome | 'RELEASED', tx?: Db, runId?: string): Promise<void> {
    if (!tx) return this.db.transaction(db => this.finish(sid, status, db, runId));
    const p = await lockParent(tx, sid);
    if (!p || p.deleted || (runId != null && p.activeRunId !== runId)) return;
    const args = [sid, p.taskEpoch];
    if (status === 'FAILED') {
      // 即使此时还没有结果，也要暂停之后到达的结果。
      const counts = await this.counts(sid, tx);
      if (!counts.activeChildren && !counts.unhandledResults) return;
      await tx.execute(`UPDATE session SET subagent_hold_reason = 'PARENT_FAILED' WHERE id = ?`, [sid]);
      await tx.execute(`UPDATE subagent_result_event SET state = 'HELD', reason = 'PARENT_FAILED', claimed_run_id = NULL, seen_at = NULL
        WHERE parent_session_id = ? AND parent_epoch = ? AND (state = 'PENDING' OR (state = 'CLAIMED' AND claimed_run_id = ?))`,
        [...args, p.activeRunId]);
    } else {
      if (!p.activeRunId) return;
      const res = await tx.execute(`UPDATE subagent_result_event SET
        acknowledged_at = IF(? AND seen_at IS NOT NULL, NOW(3), NULL),
        state = IF(? AND seen_at IS NOT NULL, 'ACKED', 'PENDING'),
        claimed_run_id = IF(? AND seen_at IS NOT NULL, claimed_run_id, NULL), seen_at = IF(?, seen_at, NULL)
        WHERE parent_session_id = ? AND parent_epoch = ? AND state = 'CLAIMED' AND claimed_run_id = ?`,
        [...Array(4).fill(status === 'COMPLETED'), ...args, p.activeRunId]);
      if (!res.affectedRows) return;
    }
    await bump(tx, sid);
  }

  async resume(sid: number, tx?: Db): Promise<void> {
    if (!tx) return this.db.transaction(db => this.resume(sid, db));
    const p = await lockParent(tx, sid);
    if (!p || p.deleted) return;
    const res = await tx.execute(`UPDATE subagent_result_event SET state = 'PENDING', reason = NULL, next_retry_at = NULL,
      retry_count = 0, seen_at = NULL, claimed_run_id = NULL WHERE parent_session_id = ? AND parent_epoch = ?
      AND state = 'HELD' AND runtime_user_id = ?`, [sid, p.taskEpoch, p.lastRuntimeUserId ?? p.userId]);
    if (res.affectedRows || p.subagentHoldReason) {
      await tx.execute('UPDATE session SET subagent_hold_reason = NULL, dispatch_revision = dispatch_revision + 1 WHERE id = ?', [sid]);
    }
  }

  async retry(expected: SubagentExecution): Promise<SubagentExecution | null> {
    const sid = expected.parentSessionId!;
    return this.db.transaction(async tx => {
      const p = await lockParent(tx, sid);
      if (!current(p, expected) || p.phase === 'CANCELLING') return null;
      const row = await tx.queryOne<SubagentExecution>(`SELECT * FROM subagent_execution
        WHERE child_session_id = ? ORDER BY id DESC LIMIT 1 FOR UPDATE`, [expected.childSessionId]);
      if (!row || !sameAttempt(expected, row) || !background(row) || row.runtimeUserId == null
        || row.runtimeUserId !== (p.lastRuntimeUserId ?? p.userId)
        || !['COMPLETED','FAILED','CANCELLED'].includes(row.status ?? '')) return null;
      const child = await lockParent(tx, row.childSessionId!);
      if (!child || child.deleted || child.parentSessionId !== sid || child.sessionType !== 'SUBAGENT') return null;
      // 使用消息 ID 而非秒级时间作为恢复边界，避免同秒重试采纳旧答案。
      const last = await tx.queryOne<{ id: number }>('SELECT id FROM message WHERE session_id = ? ORDER BY id DESC LIMIT 1', [child.id]);
      const fields: Partial<SubagentExecution> = {
        status: 'RUNNING', attemptNo: (row.attemptNo ?? 1) + 1, recoveryToken: null, cancelRequested: 0,
        executionStartMessageId: last?.id ?? row.executionStartMessageId ?? 0,
        runtimeUserId: row.runtimeUserId, result: null, completedAt: null,
        deliveryStatus: 'PENDING', parentAssistantMessageId: null, parentResultDeliveredAt: null,
        parentToolMessageId: null, finalMessageId: null, totalRounds: 0, totalToolCalls: 0,
        totalPromptTokens: 0, totalCompletionTokens: 0, startedAt: nowSql(),
      };
      await supersede(tx, row);
      await tx.updateById('subagent_execution', row.id!, fields);
      const next = { ...row, ...fields };
      await assignLease(tx, next);
      await bump(tx, sid);
      return next;
    });
  }

  async requestCancel(expected: SubagentExecution): Promise<boolean> {
    return this.db.transaction(async tx => {
      const p = await lockParent(tx, expected.parentSessionId!);
      if (!current(p, expected)) return false;
      const res = await tx.execute(`UPDATE subagent_execution SET cancel_requested = 1
        WHERE id = ? AND parent_session_id = ? AND child_session_id = ? AND parent_epoch = ? AND attempt_no = ?
          AND invocation_type IN ${ASYNC} AND status IN ${ACTIVE} AND runtime_user_id = ?`,
        [expected.id, expected.parentSessionId, expected.childSessionId, expected.parentEpoch, expected.attemptNo,
          p.lastRuntimeUserId ?? p.userId]);
      return res.affectedRows === 1;
    });
  }

  async stop(sid: number): Promise<SubagentExecution[]> {
    return this.db.transaction(async tx => {
      const p = await lockParent(tx, sid);
      if (!p) return [];
      const args = [sid, p.taskEpoch];
      const rows = await tx.query<SubagentExecution>(`SELECT * FROM subagent_execution WHERE parent_session_id = ?
        AND parent_epoch = ? AND invocation_type IN ${ASYNC} AND status IN ${ACTIVE} ORDER BY id FOR UPDATE`, args);
      await tx.execute(`UPDATE session SET task_epoch = task_epoch + 1, dispatch_revision = dispatch_revision + 1,
        stopped_run_id = active_run_id, subagent_hold_reason = NULL, dispatch_paused = 1 WHERE id = ?`, [sid]);
      await tx.execute(`UPDATE subagent_execution SET delivery_status = 'SUPPRESSED',
        execution_owner = NULL, execution_lease_until = NULL,
        completed_at = IF(status IN ${ACTIVE}, NOW(), completed_at),
        result = IF(status IN ${ACTIVE}, '后台子代理已随父会话取消', result),
        status = IF(status IN ${ACTIVE}, 'CANCELLED', status)
        WHERE parent_session_id = ? AND parent_epoch = ? AND invocation_type IN ${ASYNC}
        AND (status IN ${ACTIVE} OR delivery_status = 'PENDING')`, args);
      await tx.execute(`UPDATE subagent_result_event SET state = 'SUPPRESSED', reason = 'TASK_STOPPED'
        WHERE parent_session_id = ? AND parent_epoch = ? AND state IN ${OPEN}`, args);
      return rows;
    });
  }

  async terminal(expected: SubagentExecution, data: Partial<SubagentExecution>): Promise<boolean> {
    const sid = expected.parentSessionId!;
    if (!['COMPLETED','FAILED','CANCELLED'].includes(data.status ?? '')) throw new Error('Invalid child outcome');
    const applied = await this.db.transaction(async tx => {
      const parent = await lockParent(tx, sid);
      const row = await tx.queryOne<SubagentExecution>(`SELECT *, execution_lease_until > NOW(3) AS lease_live
        FROM subagent_execution WHERE id = ? FOR UPDATE`, [expected.id]);
      if (!row || !sameAttempt(expected, row) || !['RUNNING','RECOVERING'].includes(row.status ?? '')
        || row.executionOwner !== executionOwner || expected.executionOwner !== executionOwner || !row.leaseLive
        || !row.recoveryToken || row.recoveryToken !== expected.recoveryToken) return false;
      const valid = current(parent, row);
      const suppressed = !valid || row.deliveryStatus === 'SUPPRESSED';
      const fields = {
        ...data, completedAt: data.completedAt ?? nowSql(), executionOwner: null, executionLeaseUntil: null,
        ...(!valid || row.cancelRequested ? { status: 'CANCELLED', result: '后台子代理已取消' } : {}),
        deliveryStatus: suppressed ? 'SUPPRESSED' as const : 'PENDING' as const,
      };
      // The locking read above is the attempt + nonterminal CAS, including recovery ownership.
      await tx.updateById('subagent_execution', row.id!, fields);
      if (!valid || suppressed || !background(row)) return valid;
      const runtimeUserId = row.runtimeUserId ?? parent.userId;
      const reason = parent.subagentHoldReason ?? (parent.phase === 'FAILED' ? 'PARENT_FAILED'
        : runtimeUserId !== (parent.lastRuntimeUserId ?? parent.userId) ? 'IDENTITY_CHANGED' : null);
      await tx.insert('subagent_result_event', {
        parentSessionId: sid, parentEpoch: row.parentEpoch, executionId: row.id, attemptNo: row.attemptNo,
        childSessionId: row.childSessionId, runtimeUserId, outcome: fields.status,
        payload: snapshot({ ...row, ...fields }), state: reason ? 'HELD' : 'PENDING', reason,
      });
      await bump(tx, sid);
      return true;
    });
    if (applied && background(expected)) this.notify(sid);
    return applied;
  }
}
