import { notDeleted } from '../db/db.js';
import type { Db } from '../db/db.js';

export interface FeishuConversation {
  id: number;
  appId: string;
  chatId: string;
  sessionId: number;
  ownerUserId: number;
  workspace?: string | null;
  /** 群聊上下文增量注入水位线：上次已注入的最大群消息 log id。 */
  lastContextLogId?: number | null;
  /** 注入窗口外更早消息的 LLM 摘要缓存；contextSummaryLogId 为摘要已覆盖的最大 log id。 */
  contextSummary?: string | null;
  contextSummaryLogId?: number | null;
}

export interface FeishuGroupMessage {
  id?: number;
  appId: string;
  chatId: string;
  senderOpenId: string;
  senderName: string;
  msgType?: string;
  content?: string | null;
  fileKey?: string | null;
  fileName?: string | null;
  messageId?: string | null;
  threadId?: string | null;
  isMention: boolean;
  /** 1=图片/文件/卡片内容尚未回填；水位线不得越过该行。 */
  enrichPending?: boolean | number | null;
  createdAt?: string | null;
}

export interface FeishuThreadSession {
  id?: number;
  appId: string;
  chatId: string;
  threadId: string;
  rootMessageId: string;
  sessionId: number;
  lastContextLogId?: number | null;
}

export interface FeishuMessageRepository {
  findGroupConversation(appId: string, chatId: string, ownerUserId?: number): Promise<FeishuConversation | null>;
  /** 飞书群元数据缓存（桌面端通道工作区展示名/头像）：无行时返回 null。 */
  findGroupChatMeta(appId: string, chatId: string): Promise<{
    title: string | null;
    avatar: string | null;
    titleUpdatedAt: string | null;
  } | null>;
  /** 回写群名称/头像与拉取时间（行不存在时静默 0 行）。 */
  saveGroupChatMeta(appId: string, chatId: string, meta: { title: string; avatar: string }): Promise<void>;
  /** 按消息 ID 查询群消息中的媒体元数据（下载工具用）。 */
  findMediaByMessageId(messageId: string): Promise<{ appId: string; fileKey: string | null; fileName: string | null; msgType: string | null } | null>;
  /** 按消息 ID 查询群消息完整记录（引用消息内容预取优先走日志，免 API 调用）。 */
  findGroupMessageByMessageId(appId: string, chatId: string, messageId: string): Promise<FeishuGroupMessage | null>;
  saveConversation(conversation: Omit<FeishuConversation, 'id'>): Promise<FeishuConversation>;
  claimInboundMessage(appId: string, messageId: string, eventId: string | null, chatId: string | null): Promise<boolean>;
  releaseInboundMessage(appId: string, messageId: string): Promise<void>;
  completeInboundMessage(appId: string, messageId: string): Promise<void>;
  appendGroupMessage(message: FeishuGroupMessage): Promise<number>;
  listGroupMessages(appId: string, chatId: string, limit: number, maxMinutes?: number, threadId?: string | null): Promise<FeishuGroupMessage[]>;
  /** 追溯注入窗口之前被丢弃的未注入普通消息（id > watermark 且 id < beforeId，不限时间），供溢出摘要。 */
  listOverflowGroupMessages(appId: string, chatId: string, watermark: number, beforeId: number, limit: number, threadId?: string | null): Promise<FeishuGroupMessage[]>;
  /** 水位线之后最旧的未富化行。窗口外的占位行也算，水位线不得越过它。没有则 null。 */
  findOldestPendingGroupMessageId(appId: string, chatId: string, afterId: number, threadId?: string | null): Promise<number | null>;
  /** 触发前同步补齐用：本群/话题范围内仍标记待富化（enrich_pending=1）的行快照，按 id 升序。 */
  listPendingGroupMessages(appId: string, chatId: string, threadId?: string | null, limit?: number): Promise<Array<{ id: number; messageId: string; msgType: string }>>;
  /** 推进群聊上下文增量注入水位线（只前进不后退；仅非话题）。 */
  updateGroupContextWatermark(appId: string, chatId: string, logId: number): Promise<void>;
  /** 推进话题上下文增量注入水位线（只前进不后退）。 */
  updateThreadContextWatermark(appId: string, threadId: string, logId: number): Promise<void>;
  /** 写入溢出摘要缓存（logId 只前进不后退）。 */
  updateGroupContextSummary(appId: string, chatId: string, summary: string, logId: number): Promise<void>;
  /** 回填群消息行的内容占位文本（如图片预下载完成后的本地路径引用），并清除 enrich_pending。 */
  updateGroupMessageContent(id: number, content: string): Promise<void>;
  /** 富化收尾（无内容回填时也清标记），使该行可参与水位线推进。 */
  markGroupMessageEnriched(id: number): Promise<void>;
  /** 回填群消息行的发送人显示名（入站时原始事件可能缺少姓名）。 */
  updateGroupMessageSenderName(id: number, senderName: string): Promise<void>;
  addGroupMember(appId: string, chatId: string, userId: number, openId: string, displayName: string): Promise<void>;
  /** 记录飞书私聊消息 → 会话归属映射（INSERT IGNORE 防重；direction: IN=入站 / OUT=出站）。 */
  recordP2pMessage(appId: string, messageId: string, sessionId: number, direction: 'IN' | 'OUT'): Promise<void>;

  /** 按飞书消息 ID 查询归属会话 ID；未记录返回 null。 */
  findP2pMessageSession(appId: string, messageId: string): Promise<number | null>;
  /** 记录话题→会话映射（INSERT IGNORE 防重）。 */
  recordThreadSession(params: { appId: string; chatId: string; threadId: string; rootMessageId: string; sessionId: number }): Promise<void>;
  /** 按话题 ID 查归属会话（含话题水位线）；未记录返回 null。 */
  findThreadSession(appId: string, threadId: string): Promise<{ sessionId: number; rootMessageId: string; lastContextLogId?: number | null } | null>;
  /** 会话 → 飞书通道绑定（创建时落行、不可变）：session_id 唯一，upsert 幂等；
   *  awaiting_first_message_title 用 GREATEST「只进不清」——指针切换的 upsert(false) 不会清掉 `---` 置上的待命名标志。 */
  upsertSessionChannel(sessionId: number, appId: string, chatId: string, chatType: 'p2p' | 'group', awaitingFirstMessageTitle?: boolean): Promise<void>;
  /** 按会话查通道绑定；非飞书会话返回 null。 */
  findSessionChannel(sessionId: number): Promise<{ sessionId: number; appId: string; chatId: string; chatType: 'p2p' | 'group'; awaitingFirstMessageTitle: number } | null>;
  /** 清除「等待首条消息命名」标志（命名完成后调用，幂等）。 */
  clearAwaitingFirstMessageTitle(sessionId: number): Promise<void>;
  /** 会话是否已有（未软删）USER 消息（群 `/new` 空会话复用判定；`idx_session` 命中）。 */
  hasSessionUserMessage(sessionId: number): Promise<boolean>;
  /** 按消息 ID 查群日志行 id（`/new` 水位线推进用）；messageId 为空或未入库返回 null。 */
  findGroupLogIdByMessageId(appId: string, chatId: string, messageId: string | null | undefined): Promise<number | null>;
  /** 群 `/new` 切换：单条 UPDATE 原子完成「切指针 + 推水位线（logId null 时不动）+ 清摘要」。
   *  owner_user_id 与 workspace 不在 SET 清单 → 保持原值。群行不存在时用 fallback 落 INSERT（首条 `/new` 即第一会话）。 */
  switchGroupSession(appId: string, chatId: string, sessionId: number, logId: number | null, fallback: { ownerUserId: number; workspace?: string | null }): Promise<FeishuConversation>;
  /** 记录本轮触发消息作为 media reply 锚点（runExecution 开始时调用；UPDATE 0 行静默跳过）。 */
  setReplyAnchor(sessionId: number, messageId: string): Promise<void>;
  /** 清空 reply 锚点：主动推送回到「最新入站」口径（幂等）。 */
  clearReplyAnchor(sessionId: number): Promise<void>;
  /** reply 锚点：优先本轮触发消息（feishu_session_channel.last_trigger_message_id）；
   *  为空 / 无行时回退最新入站（私聊 feishu_p2p_message、话题 feishu_thread_session.root_message_id、群 feishu_group_message_log）。 */
  findReplyAnchorMessageId(sessionId: number, channel: { appId: string; chatId: string; chatType: 'p2p' | 'group' }): Promise<string | null>;
  /** 查询话题会话的话题根消息 ID（reply 该 ID 会落入当前话题）；非话题会话返回 null。 */
  findThreadRootMessageId(sessionId: number): Promise<string | null>;
}

/** Persistence boundary for Feishu conversations. Session creation is deliberately
 * supplied by the caller because this module must not depend on create-app. */
export class MysqlFeishuMessageRepository implements FeishuMessageRepository {
  constructor(private readonly db: Db) {}

  /**
   * 活跃指针读取：会话可能已被用户删除（删会话不清理通道指针），这里只认存活会话——
   * 失效指针按「无指针」返回，由上层重建并改写指针。否则后续 getSession 抛「会话不存在」，
   * 异常在合窗 flush 里被吞掉，用户侧零回复（2026-11-27 飞书私聊事故）。
   */
  findGroupConversation(appId: string, chatId: string, ownerUserId?: number): Promise<FeishuConversation | null> {
    const ownerFilter = ownerUserId == null ? '' : ' AND c.owner_user_id = ?';
    const params = ownerUserId == null ? [appId, chatId] : [appId, chatId, ownerUserId];
    return this.db.queryOne<FeishuConversation>(
      `SELECT c.* FROM feishu_chat c
       JOIN \`session\` s ON s.id = c.session_id AND s.deleted = 0
       WHERE c.app_id = ? AND c.chat_id = ?${ownerFilter} LIMIT 1`,
      params,
    );
  }

  findGroupChatMeta(appId: string, chatId: string): Promise<{
    title: string | null;
    avatar: string | null;
    titleUpdatedAt: string | null;
  } | null> {
    return this.db.queryOne<{
      title: string | null;
      avatar: string | null;
      titleUpdatedAt: string | null;
    }>(
      'SELECT title, avatar, title_updated_at AS titleUpdatedAt FROM feishu_chat WHERE app_id = ? AND chat_id = ? LIMIT 1',
      [appId, chatId],
    );
  }

  async saveGroupChatMeta(appId: string, chatId: string, meta: { title: string; avatar: string }): Promise<void> {
    await this.db.execute(
      'UPDATE feishu_chat SET title = ?, avatar = ?, title_updated_at = NOW() WHERE app_id = ? AND chat_id = ?',
      [meta.title, meta.avatar, appId, chatId],
    );
  }

  findMediaByMessageId(messageId: string): Promise<{ appId: string; fileKey: string | null; fileName: string | null; msgType: string | null } | null> {
    return this.db.queryOne(
      'SELECT app_id, file_key, file_name, msg_type FROM feishu_group_message_log WHERE message_id = ? AND file_key IS NOT NULL LIMIT 1',
      [messageId],
    );
  }

  findGroupMessageByMessageId(appId: string, chatId: string, messageId: string): Promise<FeishuGroupMessage | null> {
    return this.db.queryOne<FeishuGroupMessage>(
      'SELECT * FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ? AND message_id = ? LIMIT 1',
      [appId, chatId, messageId],
    );
  }

  async saveConversation(conversation: Omit<FeishuConversation, 'id'>): Promise<FeishuConversation> {
    await this.db.execute(
      `INSERT INTO feishu_chat (app_id, chat_id, session_id, owner_user_id, workspace)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE session_id = VALUES(session_id), owner_user_id = VALUES(owner_user_id), workspace = VALUES(workspace)`,
      [conversation.appId, conversation.chatId, conversation.sessionId, conversation.ownerUserId, conversation.workspace ?? null],
    );
    // 会话 → 通道绑定（不可变）：任何会话行写入路径同步落绑定，活跃指针切换不影响反查。
    // awaiting_first_message_title 不在 ON DUPLICATE 中重置（`---` 新建的待命名标志只由命名动作清除）。
    await this.upsertSessionChannel(
      conversation.sessionId, conversation.appId, conversation.chatId,
      conversation.chatId.startsWith('p2p:') ? 'p2p' : 'group',
    );
    const saved = await this.findGroupConversation(conversation.appId, conversation.chatId);
    if (saved == null) throw new Error('Failed to save Feishu conversation');
    return saved;
  }

  async claimInboundMessage(appId: string, messageId: string, eventId: string | null, chatId: string | null): Promise<boolean> {
    const result = await this.db.execute(
      `INSERT INTO feishu_inbound_event (app_id, message_id, event_id, chat_id, status)
       VALUES (?, ?, ?, ?, 'CLAIMED')
       ON DUPLICATE KEY UPDATE
         status = IF(status = 'FAILED' OR (status = 'CLAIMED' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 10 MINUTE)), 'CLAIMED', status),
         updated_at = IF(status = 'FAILED' OR (status = 'CLAIMED' AND updated_at < DATE_SUB(CURRENT_TIMESTAMP, INTERVAL 10 MINUTE)), CURRENT_TIMESTAMP, updated_at)`, [appId, messageId, eventId, chatId],
    );
    return Number(result.affectedRows ?? 0) > 0;
  }

  async releaseInboundMessage(appId: string, messageId: string): Promise<void> {
    await this.db.execute(
      `UPDATE feishu_inbound_event SET status = 'FAILED' WHERE app_id = ? AND message_id = ? AND status = 'CLAIMED'`,
      [appId, messageId],
    );
  }

  async completeInboundMessage(appId: string, messageId: string): Promise<void> {
    await this.db.execute(
      `UPDATE feishu_inbound_event SET status = 'DONE' WHERE app_id = ? AND message_id = ?`,
      [appId, messageId],
    );
  }

  async appendGroupMessage(message: FeishuGroupMessage): Promise<number> {
    if (message.messageId == null || message.messageId === '') throw new Error('Feishu group message requires messageId');
    await this.db.execute(
      `INSERT IGNORE INTO feishu_group_message_log
       (app_id, chat_id, sender_open_id, sender_name, msg_type, content, file_key, file_name, message_id, is_mention, thread_id, enrich_pending)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [message.appId, message.chatId, message.senderOpenId, message.senderName, message.msgType ?? 'text', message.content ?? null,
        message.fileKey ?? null, message.fileName ?? null, message.messageId, message.isMention ? 1 : 0, message.threadId ?? null,
        message.enrichPending ? 1 : 0],
    );
    const saved = await this.db.queryOne<{ id?: number }>(
      'SELECT id FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ? AND message_id = ? LIMIT 1',
      [message.appId, message.chatId, message.messageId],
    );
    if (saved?.id == null) throw new Error('Failed to record Feishu group message');
    return Number(saved.id);
  }

  async addGroupMember(appId: string, chatId: string, userId: number, openId: string, displayName: string): Promise<void> {
    await this.db.execute(
      `INSERT INTO feishu_chat_member (app_id, chat_id, user_id, open_id, display_name)
       VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), display_name = VALUES(display_name)`,
      [appId, chatId, userId, openId, displayName],
    );
  }

  listGroupMessages(appId: string, chatId: string, limit: number, maxMinutes = 120, threadId: string | null = null): Promise<FeishuGroupMessage[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const safeMinutes = Math.max(1, Math.min(10080, Math.floor(maxMinutes)));
    // 非话题上下文排除话题消息（话题有独立会话与水位线），避免两条注入路径互相污染。
    const threadFilter = threadId != null ? ' AND thread_id = ?' : ' AND thread_id IS NULL';
    const params = threadId != null ? [appId, chatId, threadId] : [appId, chatId];
    return this.db.query<FeishuGroupMessage>(
      `SELECT * FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ?${threadFilter}
       AND created_at >= DATE_SUB(CURRENT_TIMESTAMP, INTERVAL ${safeMinutes} MINUTE)
       ORDER BY created_at DESC, id DESC LIMIT ${safeLimit}`, params,
    ).then((rows) => rows.reverse());
  }

  listOverflowGroupMessages(appId: string, chatId: string, watermark: number, beforeId: number, limit: number, threadId: string | null = null): Promise<FeishuGroupMessage[]> {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    const threadFilter = threadId != null ? ' AND thread_id = ?' : ' AND thread_id IS NULL';
    const params = threadId != null ? [appId, chatId, watermark, beforeId, threadId] : [appId, chatId, watermark, beforeId];
    return this.db.query<FeishuGroupMessage>(
      `SELECT * FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ?
       AND id > ? AND id < ? AND is_mention = 0 AND enrich_pending = 0${threadFilter}
       ORDER BY created_at DESC, id DESC LIMIT ${safeLimit}`, params,
    ).then((rows) => rows.reverse());
  }

  findOldestPendingGroupMessageId(appId: string, chatId: string, afterId: number, threadId: string | null = null): Promise<number | null> {
    const threadFilter = threadId != null ? ' AND thread_id = ?' : ' AND thread_id IS NULL';
    const params = threadId != null ? [appId, chatId, afterId, threadId] : [appId, chatId, afterId];
    return this.db.queryOne<{ minId: number | null }>(
      `SELECT MIN(id) AS minId FROM feishu_group_message_log
       WHERE app_id = ? AND chat_id = ? AND enrich_pending = 1 AND id > ?${threadFilter}`,
      params,
    ).then((row) => (row?.minId == null ? null : Number(row.minId)));
  }

  listPendingGroupMessages(appId: string, chatId: string, threadId: string | null = null, limit = 10): Promise<Array<{ id: number; messageId: string; msgType: string }>> {
    const safeLimit = Math.max(1, Math.min(50, Math.floor(limit)));
    const threadFilter = threadId != null ? ' AND thread_id = ?' : ' AND thread_id IS NULL';
    const params = threadId != null ? [appId, chatId, threadId, safeLimit] : [appId, chatId, safeLimit];
    // 只取快照字段：合并转发行仅凭 messageId 即可重建富化输入，其余类型靠在飞行任务等待。
    return this.db.query<{ id: number; messageId: string; msgType: string }>(
      `SELECT id, message_id, msg_type FROM feishu_group_message_log
       WHERE app_id = ? AND chat_id = ? AND enrich_pending = 1${threadFilter}
       ORDER BY id ASC LIMIT ${safeLimit}`, params,
    );
  }

  async updateGroupContextWatermark(appId: string, chatId: string, logId: number): Promise<void> {
    await this.db.execute(
      'UPDATE feishu_chat SET last_context_log_id = GREATEST(last_context_log_id, ?) WHERE app_id = ? AND chat_id = ?',
      [logId, appId, chatId],
    );
  }

  async updateThreadContextWatermark(appId: string, threadId: string, logId: number): Promise<void> {
    await this.db.execute(
      'UPDATE feishu_thread_session SET last_context_log_id = GREATEST(last_context_log_id, ?) WHERE app_id = ? AND thread_id = ?',
      [logId, appId, threadId],
    );
  }

  async updateGroupContextSummary(appId: string, chatId: string, summary: string, logId: number): Promise<void> {
    await this.db.execute(
      'UPDATE feishu_chat SET context_summary = ?, context_summary_log_id = GREATEST(context_summary_log_id, ?) WHERE app_id = ? AND chat_id = ?',
      [summary, logId, appId, chatId],
    );
  }

  updateGroupMessageContent(id: number, content: string): Promise<void> {
    return this.db.execute(
      'UPDATE feishu_group_message_log SET content = ?, enrich_pending = 0 WHERE id = ?',
      [content, id],
    ).then(() => undefined);
  }

  markGroupMessageEnriched(id: number): Promise<void> {
    return this.db.execute(
      'UPDATE feishu_group_message_log SET enrich_pending = 0 WHERE id = ?',
      [id],
    ).then(() => undefined);
  }

  updateGroupMessageSenderName(id: number, senderName: string): Promise<void> {
    return this.db.execute('UPDATE feishu_group_message_log SET sender_name = ? WHERE id = ?', [senderName, id]).then(() => undefined);
  }

  async recordP2pMessage(appId: string, messageId: string, sessionId: number, direction: 'IN' | 'OUT'): Promise<void> {
    if (messageId == null || messageId === '') return;
    await this.db.execute(
      'INSERT IGNORE INTO feishu_p2p_message (app_id, message_id, session_id, direction) VALUES (?, ?, ?, ?)',
      [appId, messageId, sessionId, direction],
    );
  }

  async findP2pMessageSession(appId: string, messageId: string): Promise<number | null> {
    if (messageId == null || messageId === '') return null;
    const row = await this.db.queryOne<{ sessionId: number }>(
      'SELECT session_id FROM feishu_p2p_message WHERE app_id = ? AND message_id = ? LIMIT 1',
      [appId, messageId],
    );
    return row?.sessionId ?? null;
  }

  /** 话题映射写入：同一话题换了会话时要覆盖旧指针。曾用 INSERT IGNORE，映射指向已删会话后
   *  无法替换，话题里的每条消息都会再建一个会话且映射永远过期；水位线归零让新会话重新取近期上下文。 */
  async recordThreadSession(params: { appId: string; chatId: string; threadId: string; rootMessageId: string; sessionId: number }): Promise<void> {
    if (params.threadId == null || params.threadId === '') return;
    await this.db.execute(
      `INSERT INTO feishu_thread_session (app_id, chat_id, thread_id, root_message_id, session_id)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE chat_id = VALUES(chat_id), root_message_id = VALUES(root_message_id),
        session_id = VALUES(session_id), last_context_log_id = 0`,
      [params.appId, params.chatId, params.threadId, params.rootMessageId, params.sessionId],
    );
  }

  /** 话题映射读取：与 feishu_chat 同口径只认存活会话，失效映射按「无映射」返回（上层重建并覆盖）。 */
  async findThreadSession(appId: string, threadId: string): Promise<{ sessionId: number; rootMessageId: string; lastContextLogId?: number | null } | null> {
    if (threadId == null || threadId === '') return null;
    const row = await this.db.queryOne<{ sessionId: number; rootMessageId: string; lastContextLogId?: number | null }>(
      `SELECT t.session_id, t.root_message_id, t.last_context_log_id FROM feishu_thread_session t
       JOIN \`session\` s ON s.id = t.session_id AND s.deleted = 0
       WHERE t.app_id = ? AND t.thread_id = ? LIMIT 1`,
      [appId, threadId],
    );
    return row ?? null;
  }

  async upsertSessionChannel(sessionId: number, appId: string, chatId: string, chatType: 'p2p' | 'group', awaitingFirstMessageTitle = false): Promise<void> {
    await this.db.execute(
      `INSERT INTO feishu_session_channel (session_id, app_id, chat_id, chat_type, awaiting_first_message_title)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE app_id = VALUES(app_id), chat_id = VALUES(chat_id), chat_type = VALUES(chat_type),
        awaiting_first_message_title = GREATEST(awaiting_first_message_title, VALUES(awaiting_first_message_title))`,
      [sessionId, appId, chatId, chatType, awaitingFirstMessageTitle ? 1 : 0],
    );
  }

  findSessionChannel(sessionId: number): Promise<{ sessionId: number; appId: string; chatId: string; chatType: 'p2p' | 'group'; awaitingFirstMessageTitle: number } | null> {
    return this.db.queryOne(
      'SELECT session_id, app_id, chat_id, chat_type, awaiting_first_message_title FROM feishu_session_channel WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
  }

  async clearAwaitingFirstMessageTitle(sessionId: number): Promise<void> {
    await this.db.execute(
      'UPDATE feishu_session_channel SET awaiting_first_message_title = 0 WHERE session_id = ?',
      [sessionId],
    );
  }

  async hasSessionUserMessage(sessionId: number): Promise<boolean> {
    const row = await this.db.queryOne<{ id: number }>(
      // 口径与 session.repository.hasOwnEarlierUserMessage 一致：排除软删与复制来的消息（边路任务分叉历史不算用户发言）。
      `SELECT id FROM \`message\` WHERE session_id = ? AND role = 'USER' AND source_session_id IS NULL AND ${notDeleted()} LIMIT 1`,
      [sessionId],
    );
    return row != null;
  }

  async findGroupLogIdByMessageId(appId: string, chatId: string, messageId: string | null | undefined): Promise<number | null> {
    if (messageId == null || messageId === '') return null;
    const row = await this.db.queryOne<{ id: number }>(
      'SELECT id FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ? AND message_id = ? LIMIT 1',
      [appId, chatId, messageId],
    );
    return row?.id ?? null;
  }

  async switchGroupSession(
    appId: string, chatId: string, sessionId: number, logId: number | null,
    fallback: { ownerUserId: number; workspace?: string | null },
  ): Promise<FeishuConversation> {
    // 指针、水位线、摘要同属 feishu_chat 一行，单语句原子：任一失败指针与水位线保持原值。
    const watermarkSql = logId != null ? ', last_context_log_id = GREATEST(last_context_log_id, ?)' : '';
    const params = logId != null ? [sessionId, logId, appId, chatId] : [sessionId, appId, chatId];
    const result = await this.db.execute(
      `UPDATE feishu_chat SET session_id = ?${watermarkSql}, context_summary = NULL, context_summary_log_id = 0
       WHERE app_id = ? AND chat_id = ?`,
      params,
    );
    if (Number(result.affectedRows ?? 0) > 0) {
      const updated = await this.findGroupConversation(appId, chatId);
      if (updated == null) throw new Error('Failed to reload feishu group conversation after switch');
      return updated;
    }
    // 群行不存在（群里第一条交互就是 /new）：直接落第一会话。水位线随 INSERT 一起落到 /new 日志 id，
    // 否则此前未 @ 的普通聊天日志（is_mention=0 也落库）会在新会话首次 @ 时全部注入，违背 D5。
    await this.db.execute(
      'INSERT INTO feishu_chat (app_id, chat_id, session_id, owner_user_id, workspace, last_context_log_id) VALUES (?, ?, ?, ?, ?, ?)',
      [appId, chatId, sessionId, fallback.ownerUserId, fallback.workspace ?? null, logId ?? 0],
    );
    const saved = await this.findGroupConversation(appId, chatId);
    if (saved == null) throw new Error('Failed to save feishu group conversation');
    return saved;
  }

  async setReplyAnchor(sessionId: number, messageId: string): Promise<void> {
    // 历史异常数据缺通道行时 UPDATE 命中 0 行：静默跳过，读取侧自然回退最新入站。
    await this.db.execute(
      'UPDATE feishu_session_channel SET last_trigger_message_id = ? WHERE session_id = ?',
      [messageId, sessionId],
    );
  }

  async clearReplyAnchor(sessionId: number): Promise<void> {
    await this.db.execute(
      'UPDATE feishu_session_channel SET last_trigger_message_id = NULL WHERE session_id = ?',
      [sessionId],
    );
  }

  async findReplyAnchorMessageId(sessionId: number, channel: { appId: string; chatId: string; chatType: 'p2p' | 'group' }): Promise<string | null> {
    const row = await this.db.queryOne<{ lastTriggerMessageId: string | null }>(
      'SELECT last_trigger_message_id FROM feishu_session_channel WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
    const anchor = row?.lastTriggerMessageId;
    if (anchor != null && anchor !== '') return anchor;
    return this.latestInboundMessageId(sessionId, channel);
  }

  /** 回退分支：会话无锚点时按旧口径取最新入站。私聊查 feishu_p2p_message，群聊查 feishu_group_message_log，话题查 feishu_thread_session.root_message_id。 */
  private async latestInboundMessageId(sessionId: number, channel: { appId: string; chatId: string; chatType: 'p2p' | 'group' }): Promise<string | null> {
    if (channel.chatType === 'p2p') {
      const row = await this.db.queryOne<{ messageId: string }>(
        'SELECT message_id FROM feishu_p2p_message WHERE session_id = ? AND direction = ? ORDER BY created_at DESC LIMIT 1',
        [sessionId, 'IN'],
      );
      return row?.messageId ?? null;
    }
    // 群聊：优先查话题根消息（话题群 reply 根消息可落入当前话题），无话题时查最新群消息。
    const threadRow = await this.db.queryOne<{ rootMessageId: string }>(
      'SELECT root_message_id FROM feishu_thread_session WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
    if (threadRow?.rootMessageId != null && threadRow.rootMessageId !== '') return threadRow.rootMessageId;
    const groupRow = await this.db.queryOne<{ messageId: string }>(
      'SELECT message_id FROM feishu_group_message_log WHERE app_id = ? AND chat_id = ? ORDER BY created_at DESC LIMIT 1',
      [channel.appId, channel.chatId],
    );
    return groupRow?.messageId ?? null;
  }

  async findThreadRootMessageId(sessionId: number): Promise<string | null> {
    const row = await this.db.queryOne<{ rootMessageId: string }>(
      'SELECT root_message_id FROM feishu_thread_session WHERE session_id = ? LIMIT 1',
      [sessionId],
    );
    return row?.rootMessageId ?? null;
  }
}
