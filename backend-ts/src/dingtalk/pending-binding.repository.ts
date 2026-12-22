import type { Db } from '../db/db.js';
import type { DingtalkNormalizedMessage } from './types.js';
import {
  PENDING_CLAIM_STALE_MS,
  PENDING_RECOVER_GRACE_MS,
} from '../channel-bind/pending-binding-policy.js';

export interface DingtalkPendingBindingMessage {
  state: string;
  botId: number;
  /** 原始入站消息 id（与飞书对齐，便于排查与幂等审计）。 */
  messageId?: string | null;
  /** 绑定卡片实例 ID（钉钉卡片为纯链接，暂无换链接能力，仅落库留痕）。 */
  cardMessageId?: string | null;
  event: DingtalkNormalizedMessage;
  status?: string;
  /** 绑定链接有效期（落库时写入，过期后不再参与 claim/恢复）。 */
  expiresAt?: string | null;
  updatedAt?: string | null;
}

function mapRow(row: Record<string, unknown>): DingtalkPendingBindingMessage {
  return {
    state: String(row.state),
    botId: Number(row.botId),
    messageId: row.messageId == null ? null : String(row.messageId),
    cardMessageId: row.cardMessageId == null ? null : String(row.cardMessageId),
    event: JSON.parse(String(row.payload)) as DingtalkNormalizedMessage,
    status: String(row.status),
    expiresAt: row.expiresAt == null ? null : String(row.expiresAt),
    updatedAt: row.updatedAt == null ? null : String(row.updatedAt),
  };
}

export class MysqlDingtalkPendingBindingRepository {
  constructor(private readonly db: Db) {}

  async insert(row: DingtalkPendingBindingMessage, expiresAt: Date): Promise<void> {
    await this.db.insert('dingtalk_pending_binding_message', {
      state: row.state,
      botId: row.botId,
      messageId: row.messageId ?? null,
      cardMessageId: row.cardMessageId ?? null,
      payload: JSON.stringify(row.event),
      status: row.status ?? 'PENDING',
      expiresAt,
    });
  }

  async markSent(state: string, cardMessageId?: string | null): Promise<void> {
    if (cardMessageId != null && cardMessageId !== '') {
      await this.db.execute(
        "UPDATE dingtalk_pending_binding_message SET card_message_id = ?, status = 'SENT' WHERE state = ? AND status = 'PENDING'",
        [cardMessageId, state],
      );
      return;
    }
    await this.db.execute(
      "UPDATE dingtalk_pending_binding_message SET status = 'SENT' WHERE state = ? AND status = 'PENDING'",
      [state],
    );
  }

  async fail(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE dingtalk_pending_binding_message SET status = 'FAILED' WHERE state = ? AND status IN ('PENDING', 'SENT', 'CLAIMED')",
      [state],
    );
  }

  async complete(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE dingtalk_pending_binding_message SET status = 'COMPLETED' WHERE state = ? AND status = 'CLAIMED'",
      [state],
    );
  }

  async release(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE dingtalk_pending_binding_message SET status = 'SENT' WHERE state = ? AND status = 'CLAIMED'",
      [state],
    );
  }

  /** 恢复候选：SENT 且在「有效期 + 救援窗口」内，或 CLAIMED 卡住超过 stale 阈值。 */
  async listForRecovery(nowMs: number): Promise<DingtalkPendingBindingMessage[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM dingtalk_pending_binding_message
       WHERE (status = 'SENT' AND expires_at > ?)
          OR (status = 'CLAIMED' AND updated_at < ?)
       ORDER BY id`,
      [new Date(nowMs - PENDING_RECOVER_GRACE_MS), new Date(nowMs - PENDING_CLAIM_STALE_MS)],
    );
    return rows.map(mapRow);
  }

  /** 过期回收：PENDING/SENT 超过「有效期 + 救援窗口」，或 CLAIMED 卡住且已超期。 */
  async expireOverdue(nowMs: number): Promise<number> {
    const result = await this.db.execute(
      `UPDATE dingtalk_pending_binding_message SET status = 'EXPIRED'
       WHERE expires_at < ?
         AND (status IN ('PENDING', 'SENT') OR (status = 'CLAIMED' AND updated_at < ?))`,
      [new Date(nowMs - PENDING_RECOVER_GRACE_MS), new Date(nowMs - PENDING_CLAIM_STALE_MS)],
    );
    return Number(result.affectedRows ?? 0);
  }

  /** 终态旧行清理（分批，避免长事务）。 */
  async deleteTerminalOlderThan(cutoffMs: number): Promise<number> {
    const result = await this.db.execute(
      `DELETE FROM dingtalk_pending_binding_message
       WHERE status IN ('COMPLETED', 'FAILED', 'EXPIRED') AND updated_at < ?
       LIMIT 5000`,
      [new Date(cutoffMs)],
    );
    return Number(result.affectedRows ?? 0);
  }

  /** 补投落库后登记用户消息 id：恢复时据此判定已补投，不再重复执行。 */
  async markReplayed(state: string, messageId: number): Promise<void> {
    await this.db.execute(
      'UPDATE dingtalk_pending_binding_message SET replayed_message_id = ? WHERE state = ?',
      [messageId, state],
    );
  }

  /**
   * 补投是否已落库（幂等标记命中返回消息 id），用于恢复时不重复执行。
   * 读待绑定行自身的 replayed_message_id（state 唯一索引），不再反查 message.metadata
   * 的 JSON 表达式（177 万行全表扫描 ~20s）。
   */
  async findReplayedMessageId(state: string): Promise<number | null> {
    const row = await this.db.queryOne<{ replayedMessageId: number | null }>(
      'SELECT replayed_message_id AS replayedMessageId FROM dingtalk_pending_binding_message WHERE state = ? LIMIT 1',
      [state],
    );
    return row?.replayedMessageId == null ? null : Number(row.replayedMessageId);
  }

  /**
   * 按 state 取待完成行（密码绑定预览 / complete 用）：只认 SENT 且未过期（严格口径）。
   * 不消费状态；claim 才是原子消费点。
   */
  async findByState(state: string): Promise<DingtalkPendingBindingMessage | null> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      "SELECT * FROM dingtalk_pending_binding_message WHERE state = ? AND status = 'SENT' AND expires_at > CURRENT_TIMESTAMP LIMIT 1",
      [state],
    );
    return row == null ? null : mapRow(row);
  }

  /** 认领：SENT（有效期 + 救援窗口内）或卡住的 CLAIMED，CAS 到 CLAIMED。 */
  async claim(state: string): Promise<DingtalkPendingBindingMessage | null> {
    const staleCutoff = new Date(Date.now() - PENDING_CLAIM_STALE_MS);
    const graceStart = new Date(Date.now() - PENDING_RECOVER_GRACE_MS);
    const condition = "(status = 'SENT' AND expires_at > ?) OR (status = 'CLAIMED' AND updated_at < ?)";
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT * FROM dingtalk_pending_binding_message WHERE state = ? AND (${condition}) LIMIT 1`,
      [state, graceStart, staleCutoff],
    );
    if (row == null) return null;
    const result = await this.db.execute(
      `UPDATE dingtalk_pending_binding_message SET status = 'CLAIMED' WHERE state = ? AND (${condition})`,
      [state, graceStart, staleCutoff],
    );
    if (result.affectedRows !== 1) return null;
    return { ...mapRow(row), status: 'CLAIMED' };
  }
}
