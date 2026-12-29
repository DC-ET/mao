import type { DingtalkConversation, DingtalkGroupLog, MysqlDingtalkMessageRepository } from './message.repository.js';
import type { DingtalkInboundContext, DingtalkNormalizedMessage } from './types.js';
import { errorText } from '../common/errors.js';

export interface DingtalkSessionFactory {
  create(accountId: string, context: DingtalkInboundContext): Promise<{ sessionId: number; ownerUserId: number; workspace?: string | null }>;
}

const GROUP_CONTEXT_TITLE = '【群内 @ 机器人的最近往来】（不是完整群聊）';

export class DingtalkMessageService {
  constructor(
    private readonly repository: MysqlDingtalkMessageRepository,
    private readonly sessionFactory: DingtalkSessionFactory,
    private readonly contextWindow = 10,
    private readonly maxMinutes = 120,
  ) {}

  findActive(accountId: string, conversationId: string): Promise<DingtalkConversation | null> {
    return this.repository.findConversation(Number(accountId), conversationId);
  }

  async getOrCreate(accountId: string, context: DingtalkInboundContext, ownerUserId: number): Promise<DingtalkConversation> {
    const botId = Number(accountId);
    const groupTitle = context.chatType === 'group' ? normalizeGroupTitle(context.conversationTitle) : null;
    const existing = await this.repository.findConversation(botId, context.conversationId);
    if (existing != null) {
      // 群名称跟随入站回调的 conversationTitle 刷新；写失败只告警，不影响会话继续执行。
      if (groupTitle != null && groupTitle !== (existing.title ?? null)) {
        try {
          await this.repository.updateConversationTitle(botId, context.conversationId, groupTitle);
        } catch (error) {
          console.warn(`钉钉群名称更新失败, botId=${botId}, conversationId=${context.conversationId}: ${errorText(error)}`);
        }
      }
      return existing;
    }
    const created = await this.sessionFactory.create(accountId, context);
    return this.repository.saveConversation({
      botId,
      conversationId: context.conversationId,
      chatType: context.chatType,
      sessionId: created.sessionId,
      ownerUserId,
      workspace: created.workspace ?? null,
      title: groupTitle,
    });
  }

  /** `---` 新建：新 session 行，指针切过去。工作区仍由 factory 按用户固定。 */
  async createP2pSession(accountId: string, context: DingtalkInboundContext, ownerUserId: number): Promise<DingtalkConversation> {
    const created = await this.sessionFactory.create(accountId, context);
    return this.repository.saveConversation({
      botId: Number(accountId),
      conversationId: context.conversationId,
      chatType: 'p2p',
      sessionId: created.sessionId,
      ownerUserId,
      workspace: created.workspace ?? null,
      title: null,
    });
  }

  /**
   * `/tasks <n>` 切换私聊指针（技术方案 2026-11-22 D4）：指针行不存在或目标即当前返回 null
   * （调用方前置已挡「即当前」，null 只剩失败语义）；归属校验由装配层 switchSession 完成后才到这里。
   * upsert 保留原行 ownerUserId / workspace（私聊工作区按用户固定，切换不换工作区）。
   */
  async switchP2pSession(accountId: string, context: DingtalkInboundContext, targetSessionId: number): Promise<DingtalkConversation | null> {
    const existing = await this.repository.findConversation(Number(accountId), context.conversationId);
    if (existing == null || existing.sessionId === targetSessionId) return null;
    return this.repository.saveConversation({
      botId: Number(accountId),
      conversationId: context.conversationId,
      chatType: 'p2p',
      sessionId: targetSessionId,
      ownerUserId: existing.ownerUserId,
      workspace: existing.workspace ?? null,
      title: null,
    });
  }

  claimInbound(accountId: string, message: DingtalkNormalizedMessage): Promise<boolean> {
    return this.repository.claimInboundMessage(Number(accountId), message.messageId, message.conversationId);
  }

  releaseInbound(accountId: string, messageId: string): Promise<void> {
    return this.repository.releaseInboundMessage(Number(accountId), messageId);
  }

  completeInbound(accountId: string, messageId: string): Promise<void> {
    return this.repository.completeInboundMessage(Number(accountId), messageId);
  }

  recordGroupInbound(accountId: string, message: DingtalkNormalizedMessage): Promise<number> {
    return this.repository.appendGroupMessage({
      botId: Number(accountId),
      conversationId: message.conversationId,
      senderUserid: message.senderUserid ?? '',
      senderName: message.senderName || '未知用户',
      direction: 'IN',
      content: message.text,
      messageId: message.messageId,
    });
  }

  recordGroupOutbound(botId: number, conversationId: string, content: string, messageId?: string | null): Promise<number> {
    const summary = content.length > 200 ? `${content.slice(0, 200)}…` : content;
    return this.repository.appendGroupMessage({
      botId,
      conversationId,
      senderUserid: 'bot',
      senderName: '机器人',
      direction: 'OUT',
      content: summary,
      messageId: messageId ?? null,
    });
  }

  async addMember(accountId: string, conversationId: string, userId: number, userid: string, displayName: string | null): Promise<void> {
    await this.repository.addMember(Number(accountId), conversationId, userId, userid, displayName);
  }

  /**
   * 只格式化已落库的 @ 往来。调用方应在写入本条之前取上下文，避免本条重复出现。
   * excludeMessageIds 支持一次排除多条：合并窗口把连续多条 @ 合并为一次触发时，
   * 批内全部消息都已落库，只排除末条会让批内其余消息作为「历史」重复注入。
   */
  async buildGroupContext(accountId: string, conversationId: string, excludeMessageIds: readonly string[] = []): Promise<string> {
    const rows = await this.repository.listGroupMessages(Number(accountId), conversationId, this.contextWindow + 1, this.maxMinutes);
    const kept = rows
      .filter((row) => excludeMessageIds.length === 0 || row.messageId == null || !excludeMessageIds.includes(row.messageId))
      .slice(0, this.contextWindow)
      .reverse();
    if (kept.length === 0) return '';
    return `${GROUP_CONTEXT_TITLE}\n${kept.map(formatLogLine).join('\n')}`;
  }
}

function formatLogLine(row: DingtalkGroupLog): string {
  const clock = row.createdAt != null && row.createdAt.length >= 16 ? row.createdAt.slice(11, 16) : '--:--';
  const name = row.direction === 'OUT' ? '机器人' : (row.senderName || '未知用户');
  return `[${clock}] ${name}：${row.content ?? ''}`;
}

/** 群名称快照裁剪到 dingtalk_chat.title 列宽（VARCHAR(128)）。 */
function normalizeGroupTitle(title: string | null | undefined): string | null {
  const trimmed = (title ?? '').trim();
  return trimmed === '' ? null : trimmed.slice(0, 128);
}

export { GROUP_CONTEXT_TITLE };
