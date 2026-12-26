import { recoverQueueClaim } from './message-queue.repository.js';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { SessionDispatchSnapshot } from '@mao/contracts';
import type { Db } from '../db/db.js';
import { isActivePhase } from './util/session-group-key.js';
import type { BackgroundSubagentManager } from '../harness/delegate/background-subagent-manager.js';

export type Admission = 'SCHEDULE_RETRY' | 'FRESH_USER' | 'FRESH_SCHEDULE' | 'FRESH_SIGNAL' | 'MANUAL_PROMOTE' | 'OTHER' | 'RESULT_WAKE' | 'AUTO_DRAIN';
export type DispatchOutcome = 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'RELEASED';
type Ledger = Pick<BackgroundSubagentManager, 'hasOutstanding' | 'pendingWake' | 'finishRun' | 'resumeHeld' | 'counts' | 'countsMany' | 'listWakeable'>;

/** 列表 / 详情行里拼只读调度快照所需的字段（Session 整行与聚焦候选行都满足）。 */
export interface DispatchStateRow {
  id?: number | null;
  phase?: string | null;
  activeRunId?: string | null;
  dispatchPaused?: number | string | null;
  dispatchRevision?: number | string | null;
  dispatchKind?: string | null;
  dispatchWaiting?: number | string | null;
  taskEpoch?: number | string | null;
  subagentHoldReason?: string | null;
  deleted?: number | null;
}
interface Slot {
  activeRunId: string | null;
  phase: string | null;
  userId: number;
  dispatchPaused: number;
  dispatchRevision: number;
  dispatchKind: Admission | null;
  dispatchWaiting: number;
  stoppedRunId: string | null;
}
interface Hooks {
  isPromotionPending?(sid: number): boolean;
  retryDeliveries?(): Promise<void>;
  wake(sid: number, runId: string): Promise<Exclude<DispatchOutcome, 'RELEASED'>>;
  drain(sid: number, uid: number): Promise<void>;
  notify(sid: number): Promise<void>;
  isLeader(): boolean;
  cancel(sid: number): void;
}

let current: SessionDispatchCoordinator | undefined;
export function sessionDispatch() { return current; }

/** All channels contend on the same session row, never on the presence of children.
 * Admission is the linearization point: once reserved no competing channel may dequeue. */
export class SessionDispatchCoordinator {
  private readonly owner = randomUUID();
  private readonly reservations = new Map<number, string>();
  private readonly dirty = new Set<number>();
  private readonly handling = new Set<number>();
  private sweepTimer?: NodeJS.Timeout;
  private leaseTimer?: NodeJS.Timeout;
  private scanning = false;
  private hooks?: Hooks;

  constructor(private readonly db: Db, private readonly ledger: Ledger) {}

  attach(hooks: Hooks) {
    this.hooks = hooks;
    current = this;
    this.leaseTimer = setInterval(() => void this.renew().catch(report), 20_000).unref();
  }

  start() {
    if (this.sweepTimer || !this.hooks) return;
    this.sweepTimer = setInterval(() => void this.sweep().catch(report), 30_000).unref();
    void this.sweep().catch(report);
  }

  close() {
    clearInterval(this.leaseTimer);
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    if (current === this) current = undefined;
    this.hooks = undefined;
  }

  private slot(tx: Db, sid: number, lock = false) {
    return tx.queryOne<Slot>(`SELECT active_run_id, phase, user_id, dispatch_paused, dispatch_revision, dispatch_kind, dispatch_waiting, stopped_run_id
      FROM session WHERE id=? AND deleted=0${lock ? ' FOR UPDATE' : ''}`, [sid]);
  }

  async isReserved(sid: number) { return !!(await this.slot(this.db, sid))?.activeRunId; }

  async setWaiting(sid: number, waiting: boolean) {
    const runId = this.reservations.get(sid);
    if (!runId) return;
    // Parallel tool calls can overlap. A short timeout must not clear another wait.
    const changed = await this.db.execute(`UPDATE session SET dispatch_waiting=GREATEST(0,dispatch_waiting+?),dispatch_revision=dispatch_revision+1
      WHERE id=? AND active_run_id=? AND deleted=0`, [waiting ? 1 : -1, sid, runId]);
    if (changed.affectedRows) this.notify(sid);
  }

  async canAutoDrain(sid: number): Promise<boolean> {
    const row = await this.slot(this.db, sid);
    return !!row && !row.activeRunId && !isActivePhase(row.phase) && !row.dispatchPaused
      && row.phase !== 'FAILED' && !(await this.ledger.hasOutstanding(sid));
  }

  async tryStart(sid: number, kind: Admission): Promise<string | null> {
    const id = await this.db.transaction(async tx => {
      const row = await this.slot(tx, sid, true);
      if (!row || row.activeRunId) return null;
      const auto = kind === 'AUTO_DRAIN' || kind === 'OTHER' || kind === 'RESULT_WAKE';
      if (auto && (this.hooks?.isPromotionPending?.(sid) || row.dispatchPaused || isActivePhase(row.phase) || row.phase === 'FAILED')) return null;
      if (kind === 'RESULT_WAKE') {
        if (!(await this.ledger.pendingWake(sid, tx))) return null;
      } else if (auto && await this.ledger.hasOutstanding(sid, tx)) return null;
      const runId = randomUUID();
      await tx.execute(`UPDATE session SET active_run_id=?, dispatch_owner=?, dispatch_kind=?, dispatch_waiting=0,
        dispatch_lease_until=DATE_ADD(NOW(3), INTERVAL 120 SECOND), dispatch_revision=dispatch_revision+1 WHERE id=?`,
      [runId, this.owner, kind, sid]);
      if (kind === 'FRESH_USER' || kind === 'MANUAL_PROMOTE') await this.ledger.resumeHeld(sid, tx);
      return runId;
    });
    if (id) {
      this.reservations.set(sid, id);
      this.notify(sid);
    }
    return id;
  }

  async finish(sid: number, runId: string, outcome: DispatchOutcome): Promise<void> {
    // Once execution has left the engine it must never be renewed indefinitely.
    if (this.reservations.get(sid) === runId) this.reservations.delete(sid);
    for (let attempt = 0; ; attempt++) {
      try {
        await this.release(sid, runId, outcome);
        break;
      } catch (error) {
        if (attempt === 3) throw error;
        await delay(50 * 4 ** attempt);
      }
    }
    if (outcome === 'COMPLETED') this.signal(sid);
    else this.notify(sid);
  }

  private async release(sid: number, runId: string, outcome: DispatchOutcome) {
    await this.db.transaction(async tx => {
      const row = await this.slot(tx, sid, true);
      if (row?.activeRunId !== runId) return;
      const stopped = row.stoppedRunId === runId;
      await this.ledger.finishRun(sid, stopped ? 'CANCELLED' : outcome, tx, runId);
      if (row.dispatchKind === 'AUTO_DRAIN' || row.dispatchKind === 'MANUAL_PROMOTE') await recoverQueueClaim(tx, sid, runId);
      await tx.execute(`UPDATE session SET active_run_id=NULL, dispatch_owner=NULL, dispatch_lease_until=NULL,
        dispatch_kind=NULL, dispatch_waiting=0, dispatch_revision=dispatch_revision+1, dispatch_paused=? WHERE id=? AND active_run_id=?`,
      [stopped || outcome === 'FAILED' ? 1 : outcome === 'COMPLETED' ? 0 : row.dispatchPaused, sid, runId]);
    });
  }

  private notify(sid: number) { void this.hooks?.notify(sid).catch(report); }

  signal(sid: number) {
    this.notify(sid);
    if (!this.sweepTimer) return;
    this.dirty.add(sid);
    if (this.handling.has(sid)) return;
    this.handling.add(sid);
    setImmediate(() => void this.reconcile(sid).catch(report));
  }

  private async reconcile(sid: number) {
    try {
      while (this.dirty.delete(sid) && this.hooks?.isLeader()) {
        const row = await this.slot(this.db, sid);
        if (!row || row.activeRunId || row.dispatchPaused || isActivePhase(row.phase) || row.phase === 'FAILED') continue;
        if (!await this.ledger.pendingWake(sid)) {
          if (await this.canAutoDrain(sid)) await this.hooks.drain(sid, row.userId);
          continue;
        }
        const runId = await this.tryStart(sid, 'RESULT_WAKE');
        if (!runId) continue;
        let result: DispatchOutcome = 'FAILED';
        try {
          result = await this.hooks.wake(sid, runId);
        } finally {
          await this.finish(sid, runId, result);
        }
      }
    } finally {
      this.handling.delete(sid);
      if (this.dirty.has(sid)) this.signal(sid);
    }
  }

  async snapshot(sid: number) {
    // Allocate a revision before reading: an older, slower snapshot cannot overwrite a later one.
    const row = await this.db.transaction(async tx => {
      const state = await this.slot(tx, sid, true);
      if (!state) return null;
      await tx.execute('UPDATE session SET dispatch_revision=dispatch_revision+1 WHERE id=?', [sid]);
      return state;
    });
    if (!row) return null;
    const [counts, queue] = await Promise.all([
      this.ledger.counts(sid),
      this.db.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM message_queue WHERE session_id=? AND deleted=0 AND status='PENDING'", [sid]),
    ]);
    return this.composeSnapshot(sid, row, Number(row.dispatchRevision) + 1, counts, Number(queue?.n ?? 0));
  }

  /**
   * 列表 / 详情首屏的只读快照（不开事务、不分配新 revision、不改库）。
   * 与 snapshot() 同结构同口径：前端按 revision 守卫合并，旧 REST 快照不会覆盖
   * 已到达的新 WS 增量。revision 取当前 dispatch_revision（所有影响快照的提交都自增它）。
   */
  async snapshotsFor(rows: readonly DispatchStateRow[]): Promise<Map<number, SessionDispatchSnapshot>> {
    const eligible = new Map<number, DispatchStateRow>();
    for (const row of rows) {
      const sid = row.id != null ? Number(row.id) : NaN;
      if (!Number.isSafeInteger(sid) || sid <= 0 || Number(row.deleted ?? 0) === 1) continue;
      eligible.set(sid, row);
    }
    const result = new Map<number, SessionDispatchSnapshot>();
    const ids = [...eligible.keys()];
    if (ids.length === 0) return result;
    const [countsById, queuedById] = await Promise.all([
      this.ledger.countsMany(ids),
      this.pendingQueueCounts(ids),
    ]);
    for (const [sid, row] of eligible) {
      const counts = countsById.get(sid) ?? { activeChildren: 0, unhandledResults: 0, held: false };
      result.set(sid, this.composeSnapshot(sid, row, Number(row.dispatchRevision ?? 0), counts, queuedById.get(sid) ?? 0));
    }
    return result;
  }

  private composeSnapshot(
    sid: number,
    row: Pick<DispatchStateRow, 'phase' | 'activeRunId' | 'dispatchPaused' | 'dispatchKind' | 'dispatchWaiting'>,
    revision: number,
    counts: { activeChildren: number; unhandledResults: number; held: boolean },
    queuedCount: number,
  ): SessionDispatchSnapshot {
    const busy = !!row.activeRunId || isActivePhase(row.phase);
    // 停止/忽略只保留旧队列的自动执行门禁。没有待处理的后台工作时，
    // 不要让这个门禁再次邀请用户重试（普通执行失败由错误条处理）。
    const outstanding = !!(counts.activeChildren || counts.unhandledResults);
    const paused = counts.held || row.dispatchPaused
      ? !busy && outstanding ? 'RECOVERY_REQUIRED' as const : 'QUEUE_PAUSED' as const
      : row.dispatchKind === 'RESULT_WAKE' ? 'WAKE_RESERVED' as const
      : counts.unhandledResults ? 'RESULTS_PENDING' as const
      : counts.activeChildren ? 'CHILDREN_ACTIVE' as const : null;
    return { sessionId: sid, revision,
      mainState: row.dispatchWaiting ? 'WAITING_SUBAGENTS' as const : busy ? 'RUNNING' as const : 'IDLE' as const,
      activeChildren: counts.activeChildren, unhandledResults: counts.unhandledResults,
      queuePausedReason: paused, queuedCount, canSendNow: !busy,
      canStopTask: busy || outstanding };
  }

  private async pendingQueueCounts(ids: number[]): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.db.query<{ sessionId: number; n: number }>(
        `SELECT session_id, COUNT(*) AS n FROM message_queue
          WHERE deleted=0 AND status='PENDING' AND session_id IN (${placeholders}) GROUP BY session_id`,
        chunk,
      );
      for (const row of rows) result.set(Number(row.sessionId), Number(row.n ?? 0));
    }
    return result;
  }

  private async renew() {
    for (const [sid, id] of this.reservations) {
      const { affectedRows } = await this.db.execute(`UPDATE session SET dispatch_lease_until=DATE_ADD(NOW(3), INTERVAL 120 SECOND)
        WHERE id=? AND deleted=0 AND active_run_id=? AND dispatch_owner=?`, [sid, id, this.owner]);
      if (!affectedRows && this.reservations.get(sid) === id) {
        this.reservations.delete(sid);
        this.hooks?.cancel(sid);
      }
    }
  }

  private async sweep() {
    if (this.scanning || !this.hooks?.isLeader()) return;
    this.scanning = true;
    try {
      // Never steal an executing session: the existing crash runner owns active-phase recovery.
      const expired = await this.db.query<{ id: number; activeRunId: string }>(
        'SELECT id, active_run_id FROM session WHERE deleted=0 AND dispatch_lease_until<NOW(3) LIMIT 100');
      for (const { id, activeRunId } of expired) {
        await this.db.transaction(async tx => {
          const row = await this.slot(tx, id, true);
          if (!row || row.activeRunId !== activeRunId) return;
          if (isActivePhase(row.phase) && row.dispatchKind !== 'RESULT_WAKE') return;
          const valid = await tx.queryOne<{ id: number }>('SELECT id FROM session WHERE id=? AND dispatch_lease_until<NOW(3)', [id]);
          if (!valid) return;
          const reviewed = await tx.queryOne(`SELECT id FROM session_activity WHERE session_id=? AND type='background_review'
            AND target=? AND status='SUCCESS' LIMIT 1`, [id, activeRunId]);
          const interrupted = row.dispatchKind === 'RESULT_WAKE' && !reviewed && isActivePhase(row.phase);
          // An interrupted review may have made external changes. Never replay a user turn here.
          if (interrupted) await tx.execute("UPDATE session SET phase='FAILED', dispatch_paused=1 WHERE id=?", [id]);
          await this.ledger.finishRun(id, reviewed ? 'COMPLETED' : interrupted || row.phase === 'FAILED' ? 'FAILED' : 'RELEASED', tx, activeRunId);
          await recoverQueueClaim(tx, id, activeRunId);
          await tx.execute(`UPDATE session SET active_run_id=NULL, dispatch_owner=NULL, dispatch_kind=NULL, dispatch_waiting=0,
            dispatch_lease_until=NULL, dispatch_revision=dispatch_revision+1 WHERE id=?`, [id]);
        });
        this.notify(id);
      }
      await this.hooks.retryDeliveries?.().catch(report);
      for (const id of await this.ledger.listWakeable()) this.signal(id);
      const queued = await this.db.query<{ id: number }>(`SELECT s.id FROM session s JOIN (
        SELECT session_id FROM message_queue WHERE status='PENDING' AND deleted=0
        UNION SELECT session_id FROM feishu_inbound_queue WHERE status='QUEUED'
        UNION SELECT session_id FROM dingtalk_inbound_queue WHERE status='QUEUED'
      ) q ON q.session_id=s.id WHERE s.deleted=0
        AND s.phase='COMPLETED' AND s.active_run_id IS NULL AND s.dispatch_paused=0`);
      for (const { id } of queued) this.signal(id);
    } finally { this.scanning = false; }
  }
}

function report(error: unknown) {
  console.error('Session dispatch reconciliation failed', error);
}
