import { randomUUID } from 'node:crypto';
import type { Db } from '../../db/db.js';
import type { SubagentExecution } from '../../session/types.js';
import type { AtomicBoolean } from '../atomic-boolean.js';
import { harnessLog } from '../log.js';

// 进程重启即换持有者；同实例接管也必须轮换 token，防止旧回调写回。
export const executionOwner = randomUUID();
export const leaseDeadline = 'DATE_ADD(NOW(3), INTERVAL 120 SECOND)';

/** 仅在登记/重试事务内，持父锁、执行行锁后调用。 */
export async function assignLease(tx: Db, row: SubagentExecution): Promise<void> {
  const token = randomUUID();
  await tx.execute(`UPDATE subagent_execution SET execution_owner = ?, recovery_token = ?,
    execution_lease_until = ${leaseDeadline} WHERE id = ?`, [executionOwner, token, row.id]);
  row.executionOwner = executionOwner;
  row.recoveryToken = token;
}

type Pulse = 'active' | 'cancel' | 'lost';

/** 续租只更新单条执行行，绝不反向锁父会话。禁止过期后自行复活。 */
async function pulse(db: Db, row: SubagentExecution): Promise<Pulse> {
  const args = [row.id, row.parentSessionId, row.parentEpoch ?? 0, row.attemptNo ?? 1, executionOwner, row.recoveryToken];
  const where = `id = ? AND parent_session_id = ? AND parent_epoch = ? AND attempt_no = ?
    AND execution_owner = ? AND recovery_token = ? AND execution_lease_until > NOW(3)
    AND status IN ('RUNNING','RECOVERING')`;
  await db.execute(`UPDATE subagent_execution SET execution_lease_until = ${leaseDeadline} WHERE ${where}`, args);
  // 同毫秒续租可能没有 changedRows；查回时再次检查所有权，同时接收跨实例取消。
  const owned = await db.queryOne<{ cancelRequested: number }>(
    `SELECT cancel_requested FROM subagent_execution WHERE ${where}`, args);
  return !owned ? 'lost' : owned.cancelRequested ? 'cancel' : 'active';
}

/** 从提交队列前一直续租到终态提交，覆盖模型、工具、审批、LOCAL 等待及恢复。 */
export class ChildLease {
  private closed = false;
  private cancelled = false;
  private flag?: AtomicBoolean;
  private pending?: Promise<boolean>;
  private readonly timer: NodeJS.Timeout;
  private readonly watchdog: NodeJS.Timeout;

  constructor(private readonly db: Db, private readonly row: SubagentExecution) {
    this.timer = setInterval(() => void this.check(), 15_000).unref();
    // DB 连接长时间卡住时本地提前停机，不能等到另一实例已接管才停。
    this.watchdog = setTimeout(() => this.lose(), 90_000).unref();
  }

  bind(flag: AtomicBoolean): void {
    this.flag = flag;
    if (this.closed || this.cancelled) flag.set(true);
  }

  check(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    this.pending ??= this.renew().finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async renew(): Promise<boolean> {
    try {
      const state = await pulse(this.db, this.row);
      if (this.closed) return false;
      if (state === 'lost') return this.lose();
      this.watchdog.refresh();
      if (state === 'cancel') {
        this.cancelled = true;
        this.flag?.set(true);
      }
      return true;
    } catch (err) {
      harnessLog('warn', `subagent_lease_error executionId=${this.row.id}`, err);
      return this.lose();
    }
  }

  private lose(): false {
    if (!this.closed) this.flag?.set(true);
    this.close();
    return false;
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.watchdog);
  }
}
