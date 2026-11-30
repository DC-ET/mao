import {
  PENDING_CLAIM_STALE_MS,
  PENDING_RECOVER_GRACE_MS,
  PENDING_TERMINAL_RETENTION_DAYS,
  decidePendingRecovery,
  type PendingBindingLifecycleRow,
} from './pending-binding-policy.js';

/**
 * 待绑定消息的启动恢复 + 过期回收（渠道无关）。
 *
 * 恢复只做「补投中断救援」：
 * - CLAIMED 卡住（进程在 bind/replay 中间挂掉）；
 * - SENT 且发送者已绑定（绑定成功但补投丢失）。
 * 未绑定用户的 SENT 行一律不动，重启不会重新发绑定卡，也不会重跑超期消息。
 */
export interface PendingBindingRecoveryAdapter<Row extends PendingBindingLifecycleRow> {
  /** 渠道名，仅用于日志。 */
  channelLabel: string;
  /** 取候选行：SENT 且在救援窗口内，或 CLAIMED 且卡住超过 stale 阈值。 */
  listForRecovery(nowMs: number): Promise<Row[]>;
  /** 认领（CAS SENT/卡住 CLAIMED → CLAIMED）；失败返回 null。 */
  claim(state: string): Promise<Row | null>;
  /** 补投原消息（幂等靠 findReplayedMessageId 保证）。 */
  replay(row: Row): Promise<void>;
  complete(state: string): Promise<void>;
  release(state: string): Promise<void>;
  /** 批量置 EXPIRED：PENDING/SENT 超过「有效期 + 救援窗口」；CLAIMED 另需卡住超过 stale。 */
  expireOverdue(nowMs: number): Promise<number>;
  /** 删除终态旧行。 */
  deleteTerminalOlderThan(cutoffMs: number): Promise<number>;
  /** 原消息发送者当前是否已绑定（返回 Mao 用户 id）。 */
  resolveSenderUserId(row: Row): Promise<number | null>;
  /** 补投是否已落库（消息 metadata 幂等标记），命中返回消息 id。 */
  findReplayedMessageId(row: Row): Promise<number | null>;
  /** 渠道告警日志出口（默认 console）。 */
  warn?: (message: string, error?: unknown) => void;
}

export interface PendingBindingRecoveryStats {
  replayed: number;
  completed: number;
  released: number;
  expired: number;
  skipped: number;
  failed: number;
  deleted: number;
}

export interface PendingBindingRecoveryOptions {
  now?: () => number;
  /** 周期巡检间隔；不传则不自动巡检。 */
  intervalMs?: number;
}

export class PendingBindingRecoveryService<Row extends PendingBindingLifecycleRow> {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly adapter: PendingBindingRecoveryAdapter<Row>,
    private readonly options: PendingBindingRecoveryOptions = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private warn(message: string, error?: unknown): void {
    if (this.adapter.warn != null) return this.adapter.warn(message, error);
    if (error === undefined) console.warn(message);
    else console.warn(message, error);
  }

  /** 执行一轮：先回收过期/清理终态，再逐行救援。异常不外抛。 */
  async runOnce(): Promise<PendingBindingRecoveryStats> {
    const stats: PendingBindingRecoveryStats = {
      replayed: 0, completed: 0, released: 0, expired: 0, skipped: 0, failed: 0, deleted: 0,
    };
    const nowMs = this.now();
    try {
      stats.expired = await this.adapter.expireOverdue(nowMs);
      stats.deleted = await this.adapter.deleteTerminalOlderThan(
        nowMs - PENDING_TERMINAL_RETENTION_DAYS * 24 * 60 * 60_000,
      );
    } catch (error) {
      this.warn(`[${this.adapter.channelLabel}] 待绑定消息过期回收失败`, error);
    }
    let rows: Row[] = [];
    try {
      rows = await this.adapter.listForRecovery(nowMs);
    } catch (error) {
      this.warn(`[${this.adapter.channelLabel}] 待绑定消息恢复列表读取失败`, error);
      return stats;
    }
    for (const row of rows) {
      try {
        const outcome = await this.recoverRow(row, nowMs);
        stats[outcome] += 1;
      } catch (error) {
        stats.failed += 1;
        this.warn(`[${this.adapter.channelLabel}] 待绑定消息恢复失败, state=${row.state}`, error);
      }
    }
    return stats;
  }

  private async recoverRow(
    row: Row, nowMs: number,
  ): Promise<'replayed' | 'completed' | 'released' | 'expired' | 'skipped' | 'failed'> {
    const senderUserId = await this.adapter.resolveSenderUserId(row);
    const replayPersisted = (await this.adapter.findReplayedMessageId(row)) != null;
    const decision = decidePendingRecovery({
      row, nowMs, senderBound: senderUserId != null, replayPersisted,
    });
    if (decision === 'skip') return 'skipped';
    if (decision === 'expire') {
      // 过期行由 expireOverdue 批量处理；这里只兜住本行的状态。
      await this.adapter.expireOverdue(nowMs);
      return 'expired';
    }
    const claimed = await this.adapter.claim(row.state);
    if (claimed == null) return 'skipped';
    if (decision === 'complete') {
      await this.adapter.complete(claimed.state);
      return 'completed';
    }
    if (decision === 'release') {
      await this.adapter.release(claimed.state);
      return 'released';
    }
    try {
      await this.adapter.replay(claimed);
      await this.adapter.complete(claimed.state);
      return 'replayed';
    } catch (error) {
      await this.adapter.release(claimed.state).catch(() => undefined);
      this.warn(`[${this.adapter.channelLabel}] 待绑定消息补投失败, state=${claimed.state}`, error);
      return 'failed';
    }
  }

  /** 启动周期巡检（幂等）。 */
  startPeriodic(): void {
    const intervalMs = this.options.intervalMs;
    if (intervalMs == null || intervalMs <= 0 || this.timer != null) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      void this.runOnce()
        .catch((error) => this.warn(`[${this.adapter.channelLabel}] 待绑定消息周期巡检异常`, error))
        .finally(() => { this.running = false; });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer != null) clearInterval(this.timer);
    this.timer = null;
  }
}

/** 供适配器复用的默认 SQL 参数：救援窗口与 stale 判定的时间点。 */
export function recoveryWindowStart(nowMs: number): number {
  return nowMs - PENDING_RECOVER_GRACE_MS;
}

export function staleClaimCutoff(nowMs: number): number {
  return nowMs - PENDING_CLAIM_STALE_MS;
}
