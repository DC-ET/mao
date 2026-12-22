import type { Db } from '../db/db.js';
import type { FeishuNormalizedMessage } from './types.js';
import {
  PENDING_BINDING_STATE_METADATA_KEY,
  PENDING_CLAIM_STALE_MS,
  PENDING_RECOVER_GRACE_MS,
} from '../channel-bind/pending-binding-policy.js';

export { PENDING_BINDING_STATE_METADATA_KEY };

export interface FeishuPendingBindingMessage {
  id?: number;
  state: string;
  appId: number;
  messageId: string;
  cardMessageId?: string | null;
  event: FeishuNormalizedMessage;
  status?: string;
  /** 绑定链接/卡片有效期（落库时写入，过期后不再参与 claim/恢复）。 */
  expiresAt?: string | null;
  updatedAt?: string | null;
}

/** 新建行必须显式给出有效期（由登录档位决定）。 */
export type FeishuPendingBindingInsertRow = Omit<FeishuPendingBindingMessage, 'expiresAt'> & { expiresAt: Date };

function mapRow(row: Record<string, unknown>): FeishuPendingBindingMessage {
  return {
    id: Number(row.id),
    state: String(row.state),
    appId: Number(row.appId),
    messageId: String(row.messageId),
    cardMessageId: row.cardMessageId == null ? null : String(row.cardMessageId),
    event: JSON.parse(String(row.eventJson)) as FeishuNormalizedMessage,
    status: String(row.status),
    expiresAt: row.expiresAt == null ? null : String(row.expiresAt),
    updatedAt: row.updatedAt == null ? null : String(row.updatedAt),
  };
}

export class MysqlFeishuPendingBindingRepository {
  constructor(private readonly db: Db) {}

  async insert(row: FeishuPendingBindingInsertRow): Promise<void> {
    await this.db.insert('feishu_pending_binding_message', {
      state: row.state,
      appId: row.appId,
      messageId: row.messageId,
      cardMessageId: row.cardMessageId ?? null,
      eventJson: JSON.stringify(row.event),
      status: row.status ?? 'PENDING',
      expiresAt: row.expiresAt,
    });
  }

  async setCardMessageId(state: string, cardMessageId: string): Promise<void> {
    const result = await this.db.execute(
      "UPDATE feishu_pending_binding_message SET card_message_id = ?, status = 'SENT' WHERE state = ? AND status = 'PENDING'",
      [cardMessageId, state],
    );
    if (result.affectedRows !== 1) throw new Error('飞书绑定卡片状态更新失败');
  }

  async fail(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE feishu_pending_binding_message SET status = 'FAILED' WHERE state = ? AND status IN ('PENDING', 'SENT')",
      [state],
    );
  }

  async failClaimed(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE feishu_pending_binding_message SET status = 'FAILED' WHERE state = ? AND status = 'CLAIMED'",
      [state],
    );
  }

  async release(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE feishu_pending_binding_message SET status = 'SENT' WHERE state = ? AND status = 'CLAIMED'",
      [state],
    );
  }

  async complete(state: string): Promise<void> {
    await this.db.execute(
      "UPDATE feishu_pending_binding_message SET status = 'COMPLETED' WHERE state = ? AND status = 'CLAIMED'",
      [state],
    );
  }

  /**
   * 恢复候选：SENT 且在「有效期 + 救援窗口」内，或 CLAIMED 卡住超过 stale 阈值。
   * 未绑定的 SENT 行不在这里排除——由 policy 判定后决定 replay/release/skip。
   */
  async listForRecovery(nowMs: number): Promise<FeishuPendingBindingMessage[]> {
    const rows = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM feishu_pending_binding_message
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
      `UPDATE feishu_pending_binding_message SET status = 'EXPIRED'
       WHERE expires_at < ?
         AND (status IN ('PENDING', 'SENT') OR (status = 'CLAIMED' AND updated_at < ?))`,
      [new Date(nowMs - PENDING_RECOVER_GRACE_MS), new Date(nowMs - PENDING_CLAIM_STALE_MS)],
    );
    return Number(result.affectedRows ?? 0);
  }

  /** 终态旧行清理（分批，避免长事务）。 */
  async deleteTerminalOlderThan(cutoffMs: number): Promise<number> {
    const result = await this.db.execute(
      `DELETE FROM feishu_pending_binding_message
       WHERE status IN ('COMPLETED', 'FAILED', 'EXPIRED') AND updated_at < ?
       LIMIT 5000`,
      [new Date(cutoffMs)],
    );
    return Number(result.affectedRows ?? 0);
  }

  /** 补投落库后登记用户消息 id：恢复时据此判定已补投，不再重复执行。 */
  async markReplayed(state: string, messageId: number): Promise<void> {
    await this.db.execute(
      "UPDATE feishu_pending_binding_message SET replayed_message_id = ? WHERE state = ?",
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
      'SELECT replayed_message_id AS replayedMessageId FROM feishu_pending_binding_message WHERE state = ? LIMIT 1',
      [state],
    );
    return row?.replayedMessageId == null ? null : Number(row.replayedMessageId);
  }

  /**
   * 作废同一张卡片上的其它待完成绑定记录（「重新获取链接」用）。
   * 卡片被换过多次链接时，旧状态对应的行必须失败，否则恢复会把同一条消息重复重放。
   */
  async failOthersForCard(cardMessageId: string, keepState: string): Promise<void> {
    await this.db.execute(
      "UPDATE feishu_pending_binding_message SET status = 'FAILED' WHERE card_message_id = ? AND state <> ? AND status IN ('PENDING', 'SENT')",
      [cardMessageId, keepState],
    );
  }

  /**
   * 按卡片消息 ID 取最近一条待完成绑定记录（「重新获取链接」用）。
   * 同一条卡片可能因多次换链接存在多行，取 id 最大的一行。
   */
  async findByCardMessageId(cardMessageId: string): Promise<FeishuPendingBindingMessage | null> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      "SELECT * FROM feishu_pending_binding_message WHERE card_message_id = ? AND status = 'SENT' ORDER BY id DESC LIMIT 1",
      [cardMessageId],
    );
    return row == null ? null : mapRow(row);
  }

  /**
   * 按 state 取待完成行（密码绑定预览 / complete 用）：只认 SENT，带 expiresAt 供严格 TTL 判断。
   * 不消费状态；claim 才是原子消费点。
   */
  async findByState(state: string): Promise<FeishuPendingBindingMessage | null> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      "SELECT * FROM feishu_pending_binding_message WHERE state = ? AND status = 'SENT' LIMIT 1", [state],
    );
    return row == null ? null : mapRow(row);
  }

  /** 认领：SENT（有效期 + 救援窗口内）或卡住的 CLAIMED，CAS 到 CLAIMED。 */
  async claim(state: string): Promise<FeishuPendingBindingMessage | null> {
    const staleCutoff = new Date(Date.now() - PENDING_CLAIM_STALE_MS);
    const graceStart = new Date(Date.now() - PENDING_RECOVER_GRACE_MS);
    const condition = "(status = 'SENT' AND expires_at > ?) OR (status = 'CLAIMED' AND updated_at < ?)";
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT * FROM feishu_pending_binding_message WHERE state = ? AND (${condition}) LIMIT 1`,
      [state, graceStart, staleCutoff],
    );
    if (row == null) return null;
    const result = await this.db.execute(
      `UPDATE feishu_pending_binding_message SET status = 'CLAIMED' WHERE state = ? AND (${condition})`,
      [state, graceStart, staleCutoff],
    );
    if (result.affectedRows !== 1) return null;
    return { ...mapRow(row), status: 'CLAIMED' };
  }
}
