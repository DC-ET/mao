import type { FeishuMessageRepository, FeishuConversation, FeishuGroupMessage } from './message.repository.js';
import type { FeishuInboundContext, FeishuNormalizedMessage } from './types.js';
import type { GroupContextSummarizer } from './group-context-summarizer.js';

export interface FeishuSessionFactory {
  /** 建会话（标题一律「飞书Bot会话」+ 首条用户消息命名；options.pendingTitle 已无行为差异，保留签名兼容）。 */
  create(accountId: string, context: FeishuInboundContext, options?: { pendingTitle?: boolean }): Promise<{ sessionId: number; ownerUserId: number; workspace?: string | null }>;
}

export interface FeishuGroupContext {
  conversation: FeishuConversation;
  messages: FeishuGroupMessage[];
  prompt: string;
}

export interface FeishuThreadSessionResult {
  sessionId: number;
  rootMessageId: string;
  workspace?: string | null;
}

export class FeishuMessageService {
  constructor(
    private readonly repository: FeishuMessageRepository,
    private readonly sessionFactory: FeishuSessionFactory,
    private readonly contextWindow = 20,
    private readonly maxMinutes = 120,
    private readonly summarizer: GroupContextSummarizer | null = null,
    private readonly overflowWindow = 100,
  ) {}

  async getOrCreateP2p(accountId: string, context: FeishuInboundContext, userId?: number): Promise<FeishuConversation> {
    const chatId = p2pChatIdOf(context);
    // 私聊会话按当前绑定用户隔离：同一身份换绑到其他用户时不会复用原会话/工作区。
    const existing = await this.repository.findGroupConversation(accountId, chatId, userId);
    if (existing != null) return existing;
    return this.withChatLock(`${accountId}:${chatId}`, () => this.createConversation(accountId, chatId, context, userId));
  }

  /** 查询私聊当前活跃会话（不动指针、不创建）。 */
  async findActiveP2p(accountId: string, context: FeishuInboundContext, userId?: number): Promise<FeishuConversation | null> {
    return this.repository.findGroupConversation(accountId, p2pChatIdOf(context), userId);
  }

  /** 查询群级当前活跃会话（不动指针、不创建；群命令 /stop 的只读目标查询）。 */
  findGroupSession(accountId: string, chatId: string): Promise<FeishuConversation | null> {
    return this.repository.findGroupConversation(accountId, chatId);
  }

  /**
   * `---` 新建私聊会话：创建新 session 并把活跃指针切到它（chat 级锁内）。
   * 工作区由 sessionFactory 按 `private-{userId}` 固定分配，同一私聊所有会话天然共享根工作区。
   * 返回新会话行；sessionFactory 抛错时向上传播（调用方回复失败提示）。
   * 新会话标记「等待首条消息命名」（持久化，重启安全）。
   */
  async createP2pSession(accountId: string, context: FeishuInboundContext, userId?: number): Promise<FeishuConversation> {
    const chatId = p2pChatIdOf(context);
    return this.withChatLock(`${accountId}:${chatId}`, async () => {
      const session = await this.sessionFactory.create(accountId, context);
      const conversation = await this.repository.saveConversation({ appId: accountId, chatId, sessionId: session.sessionId, ownerUserId: session.ownerUserId, workspace: session.workspace });
      // 标记「等待首条消息命名」。GREATEST 语义下 saveConversation 刚落的 awaiting=0 行会被置 1；
      // 失败仅记日志（会话已建成，命名是体验增强，不应让创建整体报失败）。
      try {
        await this.repository.upsertSessionChannel(session.sessionId, accountId, chatId, 'p2p', true);
      } catch (error) {
        console.warn(`飞书新会话待命名标记失败, sessionId=${session.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return conversation;
    });
  }

  /**
   * 引用消息自动切换：把活跃指针切到 targetSessionId（chat 级锁内）。
   * 指针行不存在（如未建过会话/换绑后首条消息）或目标与当前相同 → 返回 null（调用方静默）。
   */
  async switchP2pSession(accountId: string, context: FeishuInboundContext, targetSessionId: number, userId?: number): Promise<FeishuConversation | null> {
    const chatId = p2pChatIdOf(context);
    return this.withChatLock(`${accountId}:${chatId}`, async () => {
      const existing = await this.repository.findGroupConversation(accountId, chatId, userId);
      if (existing == null || existing.sessionId === targetSessionId) return null;
      return this.repository.saveConversation({ appId: accountId, chatId, sessionId: targetSessionId, ownerUserId: existing.ownerUserId, workspace: existing.workspace });
    });
  }

  /** 记录私聊消息 → 会话映射（INSERT IGNORE 防重，失败不阻断主流程）。 */
  async recordP2pMessage(accountId: string, messageId: string | null | undefined, sessionId: number, direction: 'IN' | 'OUT'): Promise<void> {
    if (messageId == null || messageId === '') return;
    try {
      await this.repository.recordP2pMessage(accountId, messageId, sessionId, direction);
    } catch (error) {
      console.warn(`飞书私聊消息映射记录失败, appId=${accountId}, messageId=${messageId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 按飞书消息 ID 查归属会话；查询失败降级为 null（调用方静默保持当前会话）。 */
  async findP2pMessageSession(accountId: string, messageId: string | null | undefined): Promise<number | null> {
    if (messageId == null || messageId === '') return null;
    try {
      return await this.repository.findP2pMessageSession(accountId, messageId);
    } catch (error) {
      console.warn(`飞书私聊消息映射查询失败, appId=${accountId}, messageId=${messageId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 按会话查飞书通道绑定（创建时落行、不可变，活跃指针切换不影响）；查询失败降级 null。 */
  async findSessionChannel(sessionId: number): Promise<{ sessionId: number; appId: string; chatId: string; chatType: 'p2p' | 'group'; awaitingFirstMessageTitle: number } | null> {
    try {
      return await this.repository.findSessionChannel(sessionId);
    } catch (error) {
      console.warn(`飞书会话通道绑定查询失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 清除「等待首条消息命名」标志（命名完成后由装配层调用，失败仅记日志）。 */
  async clearAwaitingFirstMessageTitle(sessionId: number): Promise<void> {
    try {
      await this.repository.clearAwaitingFirstMessageTitle(sessionId);
    } catch (error) {
      console.warn(`清除飞书待命名标志失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 记录本轮触发消息锚点；失败只告警（发送时回退最新入站）。空 messageId 视为 no-op。 */
  async setReplyAnchor(sessionId: number, messageId: string | null | undefined): Promise<void> {
    if (messageId == null || messageId === '') return;
    try {
      await this.repository.setReplyAnchor(sessionId, messageId);
    } catch (error) {
      console.warn(`记录飞书触发消息锚点失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 清空 reply 锚点；失败只告警（下轮 begin 会覆盖）。 */
  async clearReplyAnchor(sessionId: number): Promise<void> {
    try {
      await this.repository.clearReplyAnchor(sessionId);
    } catch (error) {
      console.warn(`清除飞书触发消息锚点失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 查询 reply 锚点（本轮触发消息优先，缺省回退最新入站）；查询失败降级 null → 发送侧回退 create。 */
  async findReplyAnchorMessageId(sessionId: number, channel: { appId: string; chatId: string; chatType: 'p2p' | 'group' }): Promise<string | null> {
    try {
      return await this.repository.findReplyAnchorMessageId(sessionId, channel);
    } catch (error) {
      console.warn(`查询飞书reply锚点失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 查询话题会话的话题根消息 ID（reply 该 ID 会落入当前话题）；非话题会话或查询失败返回 null。 */
  async findThreadRootMessageId(sessionId: number): Promise<string | null> {
    try {
      const rootMessageId = await this.repository.findThreadRootMessageId(sessionId);
      return rootMessageId != null && rootMessageId !== '' ? rootMessageId : null;
    } catch (error) {
      console.warn(`查询飞书话题根消息ID失败, sessionId=${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  async getOrCreateGroup(accountId: string, context: FeishuInboundContext): Promise<FeishuConversation> {
    if (context.chatId == null) throw new Error('Feishu group message requires chatId');
    const existing = await this.repository.findGroupConversation(accountId, context.chatId);
    if (existing != null) return existing;
    return this.createConversation(accountId, context.chatId, context);
  }

  /**
   * 群 `/new` 新会话（chat 级锁内）：当前活跃会话已有 USER 消息（或还没有群行）时新建并切换；
   * 还没有 USER 消息则复用（created=false，指针/水位线/摘要全部不动）。
   * 步骤：复用检查 → 工厂建会话（pendingTitle，不取群名）→ upsertSessionChannel 待命名 →
   * 最后单条 UPDATE feishu_chat 原子完成「切指针 + 推水位线（/new 日志 id）+ 清摘要」——
   * 任一步失败向上抛（调用方回复失败文案），指针与水位线保持原值；工厂已成功时会留下一条空会话（可接受残留）。
   */
  async createGroupSession(accountId: string, context: FeishuInboundContext): Promise<{ sessionId: number; created: boolean }> {
    if (context.chatId == null) throw new Error('Feishu group message requires chatId');
    const chatId = context.chatId;
    return this.withChatLock(`${accountId}:${chatId}`, async () => {
      const existing = await this.repository.findGroupConversation(accountId, chatId);
      if (existing != null && !(await this.repository.hasSessionUserMessage(existing.sessionId))) {
        return { sessionId: existing.sessionId, created: false };
      }
      const session = await this.sessionFactory.create(accountId, context);
      // 标记「等待首条消息命名」。失败仅告警：会话已建成，命名是体验增强，不应让创建整体报失败。
      try {
        await this.repository.upsertSessionChannel(session.sessionId, accountId, chatId, 'group', true);
      } catch (error) {
        console.warn(`飞书群新会话待命名标记失败, sessionId=${session.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      const logId = await this.repository.findGroupLogIdByMessageId(accountId, chatId, context.messageId);
      if (logId == null) {
        console.warn(`飞书群新会话未找到 /new 群日志行, 水位线不动, accountId=${accountId}, chatId=${chatId}, messageId=${context.messageId}`);
      }
      const conversation = await this.repository.switchGroupSession(accountId, chatId, session.sessionId, logId, {
        ownerUserId: session.ownerUserId, workspace: session.workspace,
      });
      return { sessionId: conversation.sessionId, created: true };
    });
  }

  /** 查询话题→会话映射；未记录返回 null。 */
  async findThreadSession(accountId: string, threadId: string | null | undefined): Promise<{ sessionId: number; rootMessageId: string } | null> {
    if (threadId == null || threadId === '') return null;
    try {
      return await this.repository.findThreadSession(accountId, threadId);
    } catch (error) {
      console.warn(`飞书话题映射查询失败, appId=${accountId}, threadId=${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /**
   * 获取或创建话题→会话映射。
   * - 映射存在：返回已有会话；
   * - 映射不存在：创建新会话并记录映射。根消息用自身 messageId，回复用 rootId（话题根）作为 rootMessageId。
   *   本方法仅在消息通过 mention 门禁后被调用（@bot 或映射已存在），因此非根消息创建是安全的
   *   （典型场景：先建话题不 @bot，后续在话题内 @bot 触发建会话）。
   */
  async getOrCreateThreadSession(accountId: string, context: FeishuInboundContext): Promise<FeishuThreadSessionResult | null> {
    if (context.threadId == null || context.chatId == null) return null;
    return this.withChatLock(`${accountId}:thread:${context.threadId}`, async () => {
      const existing = await this.repository.findThreadSession(accountId, context.threadId!);
      if (existing != null) {
        const conversation = await this.repository.findGroupConversation(accountId, context.chatId!);
        return { sessionId: existing.sessionId, rootMessageId: existing.rootMessageId, workspace: conversation?.workspace ?? null };
      }
      // rootMessageId：话题根消息用自身 messageId；话题内回复用 rootId（指向话题根的 message_id，
      // reply API 回复该 ID 可自动落入话题）。
      const isRoot = context.parentId == null || context.parentId === '';
      const rootMessageId = isRoot ? context.messageId! : (context.rootId ?? context.parentId ?? context.messageId!);
      const session = await this.sessionFactory.create(accountId, context);
      await this.repository.recordThreadSession({
        appId: accountId, chatId: context.chatId!, threadId: context.threadId!,
        rootMessageId, sessionId: session.sessionId,
      });
      // 话题会话标记待命名（复用 p2p 的持久化标志，首条消息 LLM 生成短标题命名）。
      try {
        await this.repository.upsertSessionChannel(session.sessionId, accountId, context.chatId!, 'group', true);
      } catch (error) {
        console.warn(`飞书话题会话待命名标记失败, sessionId=${session.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { sessionId: session.sessionId, rootMessageId, workspace: session.workspace };
    });
  }

  async claimInboundMessage(accountId: string, context: FeishuInboundContext): Promise<boolean> {
    if (context.messageId == null || context.messageId === '') return false;
    return this.repository.claimInboundMessage(accountId, context.messageId, context.eventId, context.chatId);
  }

  async releaseInboundMessage(accountId: string, messageId: string): Promise<void> {
    await this.repository.releaseInboundMessage(accountId, messageId);
  }

  async completeInboundMessage(accountId: string, messageId: string): Promise<void> {
    await this.repository.completeInboundMessage(accountId, messageId);
  }

  async recordGroupMessage(
    accountId: string,
    context: FeishuInboundContext,
    isMention: boolean,
    options?: { enrichPending?: boolean },
  ): Promise<number> {
    if (context.chatId == null || context.senderId == null) throw new Error('Feishu group message is missing chat or sender');
    return this.repository.appendGroupMessage({
      appId: accountId, chatId: context.chatId, senderOpenId: context.senderId,
      senderName: senderName(context), content: context.text, messageId: context.messageId,
      threadId: context.threadId ?? null,
      isMention, msgType: context.messageType ?? 'text',
      fileKey: context.fileKey ?? context.imageKey ?? null,
      fileName: context.fileName ?? null,
      enrichPending: options?.enrichPending ?? false,
    });
  }

  /** 回填群消息行内容（图片预下载完成后的本地路径引用等），并清除 enrich_pending。 */
  async updateGroupMessageContent(logId: number, content: string): Promise<void> {
    await this.repository.updateGroupMessageContent(logId, content);
  }

  /** 回填群消息行发送人显示名。 */
  async updateGroupMessageSenderName(logId: number, senderName: string): Promise<void> {
    await this.repository.updateGroupMessageSenderName(logId, senderName);
  }

  /** 富化收尾：即使无内容回填也要清 enrich_pending，否则水位线永远停在该行之前。 */
  async markGroupMessageEnriched(logId: number): Promise<void> {
    await this.repository.markGroupMessageEnriched(logId);
  }

  /** 查询群消息日志行 ID；null 表示该消息尚未入库。话题根消息补拉据此短路。 */
  findGroupLogIdByMessageId(accountId: string, chatId: string, messageId: string | null | undefined): Promise<number | null> {
    return this.repository.findGroupLogIdByMessageId(accountId, chatId, messageId);
  }

  /**
   * 群消息日志行的注入状态：id + is_mention。
   * 迟到判定只信任「is_mention=0（非触发消息，如补拉的话题根）且已过水位线」的行——
   * 触发消息自身的行是 is_mention=1，buildGroupContext 只推进水位线、不注入正文，
   * 不能拿水位线证明其内容已进过上下文。
   */
  async findGroupMessageLogState(
    accountId: string, chatId: string, messageId: string | null | undefined,
  ): Promise<{ id: number; isMention: boolean; msgType: string; content: string } | null> {
    if (messageId == null || messageId === '') return null;
    const row = await this.repository.findGroupMessageByMessageId(accountId, chatId, messageId);
    if (row?.id == null) return null;
    return {
      id: Number(row.id),
      isMention: row.isMention === true || Number(row.isMention ?? 0) === 1,
      msgType: row.msgType ?? 'text',
      content: row.content ?? '',
    };
  }

  /** 话题会话已注入到的日志水位线；无映射或查询失败返回 0（迟到判定按「未被注入过」处理，安全侧）。 */
  async findThreadContextWatermark(accountId: string, threadId: string): Promise<number> {
    if (threadId === '') return 0;
    const thread = await this.repository.findThreadSession(accountId, threadId).catch(() => null);
    return thread?.lastContextLogId ?? 0;
  }

  /** 触发前同步补齐用：本群/话题仍待富化（enrich_pending=1）的行快照，按 id 升序。 */
  listPendingGroupMessages(accountId: string, chatId: string, threadId?: string | null, limit?: number): Promise<Array<{ id: number; messageId: string; msgType: string }>> {
    return this.repository.listPendingGroupMessages(accountId, chatId, threadId, limit);
  }

  async buildGroupContext(accountId: string, context: FeishuInboundContext): Promise<FeishuGroupContext> {
    const conversation = await this.getOrCreateGroup(accountId, context);
    const threadId = context.threadId ?? null;
    const messages = await this.repository.listGroupMessages(accountId, context.chatId!, this.contextWindow, this.maxMinutes, threadId);
    // 增量注入：仅注入上次触发之后新增的未 @ 机器人的普通群消息。
    // 已注入的历史随上一轮 USER 消息保存在会话上下文中，重复注入只会浪费 token；
    // @ 机器人的消息本身已作为会话消息保存，同样无需注入。
    // 消息中的文件/图片由 Agent 按需通过 feishu_download_file 工具懒加载，占位文本携带消息 ID。
    const watermark = await this.resolveContextWatermark(accountId, conversation, threadId);
    // 未富化完成（图片/文件/卡片占位）的行不参与注入与水位线推进：
    // 否则后续触发会把水位线推过占位行，回填后的真实内容永远进不了上下文。
    const isPending = (message: FeishuGroupMessage) => message.enrichPending === true || Number(message.enrichPending ?? 0) === 1;
    // 注入与水位线共用同一截断点：遇未富化行即停，不跳洞。
    // 跳过占位行会把它永久留在水位线之下或之上（回填后进不了上下文 / 就绪消息重复注入）。
    const filtered: FeishuGroupMessage[] = [];
    let maxLogId = watermark;
    for (const message of messages) {
      const id = message.id ?? 0;
      if (id <= watermark) continue;
      if (isPending(message)) break;
      maxLogId = Math.max(maxLogId, id);
      if (message.isMention || message.messageId === context.messageId) continue;
      filtered.push(message);
    }
    // 窗口外的未富化行循环看不见。水位线若直接跳到窗口最大 id，回填后的摘录永远进不了上下文。
    const oldestPending = await this.repository.findOldestPendingGroupMessageId(accountId, context.chatId!, watermark, threadId);
    if (oldestPending != null) {
      for (let i = filtered.length - 1; i >= 0; i--) {
        if ((filtered[i].id ?? 0) >= oldestPending) filtered.splice(i, 1);
      }
      if (maxLogId >= oldestPending) maxLogId = oldestPending - 1;
    }
    // 被窗口淘汰（超出条数上限或时间窗）且从未注入过的更早消息：摘要后一次性注入，避免上下文断层。
    const overflowSection = await this.buildOverflowSummary(accountId, context, conversation, messages, threadId, watermark, oldestPending);
    const lines = filtered.map((message) => `[${formatGroupTime(message.createdAt)}] ${message.senderName}：${message.content ?? ''}`);
    const prompt = [...(overflowSection != null ? [overflowSection] : []), ...lines].join('\n');
    if (maxLogId > watermark) {
      await this.persistContextWatermark(accountId, conversation, threadId, maxLogId);
    }
    return { conversation, messages: filtered, prompt };
  }

  /** 话题水位线独立于群级水位线，避免非话题触发把话题消息从增量注入中永久跳过（反向同理）。 */
  private async resolveContextWatermark(
    accountId: string, conversation: FeishuConversation, threadId: string | null,
  ): Promise<number> {
    if (threadId == null) return conversation.lastContextLogId ?? 0;
    const thread = await this.repository.findThreadSession(accountId, threadId).catch(() => null);
    return thread?.lastContextLogId ?? 0;
  }

  private async persistContextWatermark(
    accountId: string, conversation: FeishuConversation, threadId: string | null, logId: number,
  ): Promise<void> {
    if (threadId == null) {
      await this.repository.updateGroupContextWatermark(accountId, conversation.chatId, logId);
      return;
    }
    await this.repository.updateThreadContextWatermark(accountId, threadId, logId);
  }

  /** 溢出摘要：取注入窗口边界之前、水位线之后的未注入普通消息（最多 overflowWindow 条，不限时间），
   *  LLM 摘要后放在最近消息之前。结果缓存于会话行；摘要失败降级为不注入，不阻塞触发链路。 */
  private async buildOverflowSummary(
    accountId: string, context: FeishuInboundContext,
    conversation: FeishuConversation, recentMessages: FeishuGroupMessage[],
    threadId: string | null = null, watermark = 0, pendingCap: number | null = null,
  ): Promise<string | null> {
    if (this.summarizer == null || recentMessages.length === 0) return null;
    const chatId = context.chatId!;
    const windowMinId = Math.min(...recentMessages.map((message) => message.id ?? 0));
    // 未富化行之前的消息才进溢出摘要。把占位行之后的内容先摘要掉，缓存水位会盖过它，展开结果再也补不进来。
    const beforeId = pendingCap != null ? Math.min(windowMinId, pendingCap) : windowMinId;
    const overflow = await this.repository.listOverflowGroupMessages(accountId, chatId, watermark, beforeId, this.overflowWindow, threadId);
    if (overflow.length === 0) return null;
    const maxOverflowId = Math.max(...overflow.map((message) => message.id ?? 0));
    const cached = conversation.contextSummary?.trim();
    if (cached != null && cached !== '' && (conversation.contextSummaryLogId ?? 0) >= maxOverflowId) {
      return `[更早历史消息摘要]\n${cached}`;
    }
    const record = renderOverflowRecord(overflow);
    if (record === '') return null;
    // L-3：渲染可能因超长丢弃最旧行，记账水位必须以「实际参与摘要的最大消息 id」为准，
    // 否则被丢弃的最旧消息既不会增量注入、也永远进不了溢出查询，永久丢失于上下文。
    const keptMaxId = keptMaxOverflowId(overflow, record);
    // 调用归属：本次触发的发言者优先（群内任何成员都可能触发），未解析出绑定用户时回退会话归属人。
    const summary = await this.summarizer.summarize(
      record, conversation.sessionId, context.maoUserId ?? conversation.ownerUserId,
    );
    if (summary == null || summary.trim() === '') return null;
    const trimmed = summary.trim();
    await this.repository.updateGroupContextSummary(accountId, chatId, trimmed, keptMaxId > 0 ? keptMaxId : maxOverflowId);
    return `[更早历史消息摘要]\n${trimmed}`;
  }

  private readonly locks = new Map<string, Promise<void>>();

  /** chat 级互斥（指针创建/切换/新建的临界区），key 为 `${accountId}:${chatId}`。 */
  private async withChatLock<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.locks.set(lockKey, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(lockKey) === queued) this.locks.delete(lockKey);
    }
  }

  private async createConversation(accountId: string, chatId: string, context: FeishuInboundContext, ownerUserId?: number): Promise<FeishuConversation> {
    // 锁内重查同样携带 owner 过滤，避免换绑场景命中旧用户会话。
    const existing = await this.repository.findGroupConversation(accountId, chatId, ownerUserId);
    if (existing != null) return existing;
    const session = await this.sessionFactory.create(accountId, context);
    // 首次会话同样标记「等待首条消息命名」（2026-12-07 统一口径）：群/私聊标题一律由首条用户消息生成，
    // 不再取群名；群名只用于工作区展示名（feishu_chat.title）。失败仅告警，不影响建会话。
    try {
      await this.repository.upsertSessionChannel(
        session.sessionId, accountId, chatId, chatId.startsWith('p2p:') ? 'p2p' : 'group', true,
      );
    } catch (error) {
      console.warn(`飞书首次会话待命名标记失败, appId=${accountId}, chatId=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return this.repository.saveConversation({ appId: accountId, chatId, sessionId: session.sessionId, ownerUserId: session.ownerUserId, workspace: session.workspace });
  }
}

function senderName(context: FeishuNormalizedMessage): string {
  if (context.senderName != null && context.senderName.trim() !== '') return context.senderName;
  if (isBotSender(context)) return botSenderLabel(context.senderId);
  const raw = context.rawEvent as Record<string, any>;
  const mentions: any[] = raw?.event?.message?.mentions ?? raw?.message?.mentions ?? [];
  const self = mentions.find((item) => (item?.id?.open_id ?? item?.key) === context.senderId);
  if (self?.name) return String(self.name);
  const name = raw?.event?.sender?.sender_id?.name ?? raw?.sender?.sender_id?.name;
  return name ?? context.senderId ?? '未知用户';
}

/** 消息发送者是否为机器人（应用）：receive_v1 事件 sender_type 实际取值 app，部分事件文档为 bot，两者都识别。 */
function isBotSender(context: { senderType?: string | null }): boolean {
  const type = context.senderType?.trim().toLowerCase();
  return type === 'app' || type === 'bot';
}

/** 机器人发送者统一显示名：飞书不提供跨应用机器人名称的查询能力，用「机器人_」+ id 前 8 位区分。 */
function botSenderLabel(senderId: string | null | undefined): string {
  const bare = (senderId ?? '').replace(/^ou_/, '');
  return `机器人_${bare.slice(0, 8)}`;
}

/** createdAt 为 'YYYY-MM-DD HH:mm:ss'（库内本地时间），取 'YYYY-MM-DD HH:mm' 避免跨日丢失年月日。 */
function formatGroupTime(createdAt?: string | null): string {
  if (createdAt == null || createdAt.length < 16) return '--:--';
  return createdAt.slice(0, 16);
}

/** 溢出消息渲染为摘要输入：与注入格式一致；单条截断防超长，总量超限时优先保留最近的行。 */
function renderOverflowRecord(messages: FeishuGroupMessage[]): string {
  const maxContentChars = 200;
  const maxTotalChars = 16000;
  const lines = messages.map((message) => {
    const content = message.content ?? '';
    const trimmed = content.length > maxContentChars ? `${content.slice(0, maxContentChars)}…` : content;
    return `[${formatGroupTime(message.createdAt)}] ${message.senderName}：${trimmed}`;
  });
  let total = 0;
  const kept: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i].length + 1;
    if (total > maxTotalChars) break;
    kept.unshift(lines[i]);
  }
  return kept.join('\n');
}

/** 被 renderOverflowRecord 实际保留（未因超长丢弃）的消息中最大的 id；0 表示无法判定。 */
function keptMaxOverflowId(messages: FeishuGroupMessage[], rendered: string): number {
  // 渲染为空 → 无保留；否则取 messages 中最后一个能「复原」到 rendered 的行近似——
  // 更稳妥做法：按与渲染相同的保留策略逆推（保留尾部直到总长超限）。
  if (rendered.trim() === '') return 0;
  const maxContentChars = 200;
  const maxTotalChars = 16000;
  const lines = messages.map((message) => {
    const content = message.content ?? '';
    const trimmed = content.length > maxContentChars ? `${content.slice(0, maxContentChars)}…` : content;
    return `[${formatGroupTime(message.createdAt)}] ${message.senderName}：${trimmed}`;
  });
  let total = 0;
  let keptMax = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    total += lines[i].length + 1;
    if (total > maxTotalChars) break;
    const id = messages[i]?.id ?? 0;
    if (id > keptMax) keptMax = id;
  }
  return keptMax;
}

export { senderName, isBotSender, botSenderLabel, formatGroupTime, p2pChatIdOf };

/** 私聊会话键：身份形态在建会话时确定并编码进前缀，发送侧据此直接解析 receiveIdType（见 feishuSendTargetOf）。 */
function p2pChatIdOf(context: FeishuInboundContext): string {
  const unionId = context.senderUnionId ?? '';
  return unionId !== '' ? `p2p:union:${unionId}` : `p2p:open:${context.senderId ?? ''}`;
}
