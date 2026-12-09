import * as Lark from '@larksuiteoapi/node-sdk';
import { BusinessException } from './common/business-exception.js';
import { ErrorCode } from './common/error-code.js';
import { decryptAesGcm } from './crypto/aes-gcm.js';
import { countCompletedAgentRounds } from './feishu/card-progress-listener.js';
import type { MysqlFeishuBotRepository } from './feishu/feishu_bot.repository.js';
import type { FeishuNormalizedMessage } from './feishu/types.js';
import { describeFeishuApiError, isFeishuAnchorUnavailable, wrapFeishuApiError } from './feishu/feishu-api-error.js';
import type { SessionService } from './session/session.service.js';
import { errorText } from './common/errors.js';

// ========== 飞书客户端 ==========

export interface FeishuClientDeps {
  feishuBots: MysqlFeishuBotRepository;
  appSecretKey: string;
  replyMaxLength: number;
}

export interface FeishuClientHelper {
  getFeishuClient(botId: number): Promise<Lark.Client | null>;
  /** 群名称（兼容旧调用）；与 getFeishuChatMeta 共用缓存。 */
  getFeishuChatTitle(botId: number, chatId: string): Promise<string>;
  /** 群元数据：名称 + 头像 URL（同一次 chat.get）。 */
  getFeishuChatMeta(botId: number, chatId: string): Promise<{ name: string; avatar: string }>;
  sendFeishuText(botId: number, event: FeishuNormalizedMessage, text: string): Promise<string | null>;
}

export function createFeishuClientHelper(deps: FeishuClientDeps): FeishuClientHelper {
  const { feishuBots, appSecretKey, replyMaxLength } = deps;
  const feishuClients = new Map<string, Lark.Client>();
  // 群元数据缓存：TTL + 失败不缓存（展示名/头像共用，群改名换头像最多延迟一个 TTL）。
  const feishuChatMeta = new Map<string, { value: Promise<{ name: string; avatar: string }>; at: number }>();
  const FEISHU_CHAT_TITLE_TTL_MS = 60 * 60 * 1000;

  const getFeishuClient = async (botId: number): Promise<Lark.Client | null> => {
    const bot = await feishuBots.findById(botId);
    if (bot == null || bot.enabled === 0 || !appSecretKey) return null;
    const key = `${botId}:${bot.appId}:${bot.appSecret}`;
    const cached = feishuClients.get(key);
    if (cached != null) return cached;
    const appSecret = decryptAesGcm(bot.appSecret, appSecretKey, '飞书Bot appSecret解密失败');
    const client = new Lark.Client({ appId: bot.appId, appSecret });
    feishuClients.set(key, client);
    return client;
  };

  const getFeishuChatMeta = (botId: number, chatId: string): Promise<{ name: string; avatar: string }> => {
    const key = `${botId}:${chatId}`;
    const cached = feishuChatMeta.get(key);
    if (cached != null && Date.now() - cached.at < FEISHU_CHAT_TITLE_TTL_MS) return cached.value;
    const promise = (async () => {
      try {
        const client = await getFeishuClient(botId);
        if (client == null) return { name: '', avatar: '' };
        const response = await client.im.v1.chat.get({ path: { chat_id: chatId } });
        const data = (response as { data?: { name?: string; avatar?: string } }).data;
        return { name: data?.name?.trim() ?? '', avatar: data?.avatar?.trim() ?? '' };
      } catch (error) {
        console.warn(`获取飞书群信息失败, botId=${botId}, chatId=${chatId}: ${errorText(error)}`);
        return { name: '', avatar: '' };
      }
    })();
    feishuChatMeta.set(key, { value: promise, at: Date.now() });
    // 失败（名与头像都空）不缓存：下个调用重新拉取，否则一次网络抖动会把群信息永久钉成空。
    void promise.then((meta) => {
      if (meta.name === '' && meta.avatar === '' && feishuChatMeta.get(key)?.value === promise) feishuChatMeta.delete(key);
    });
    return promise;
  };

  const getFeishuChatTitle = async (botId: number, chatId: string): Promise<string> =>
    (await getFeishuChatMeta(botId, chatId)).name;

  const sendFeishuText = async (botId: number, event: FeishuNormalizedMessage, text: string): Promise<string | null> => {
    const client = await getFeishuClient(botId);
    if (client == null) return null;
    const maxReplyLength = Math.max(100, Math.min(10000, replyMaxLength));
    const limited = text.length > maxReplyLength ? `${text.slice(0, maxReplyLength)}…（回复过长已截断）` : text;
    if (event.chatType === 'group' && event.messageId != null) {
      try {
        const response = await client.im.v1.message.reply({
          path: { message_id: event.messageId },
          data: { msg_type: 'text', content: JSON.stringify({ text: limited }) },
        });
        return (response as { data?: { message_id?: string } }).data?.message_id ?? null;
      } catch (error) {
        // 锚点消息已撤回/机器人已不在该会话：reply 注定失败，降级为普通群消息，避免用户收不到回答。
        if (!isFeishuAnchorUnavailable(error)) {
          throw wrapFeishuApiError(error, '飞书文本回复失败');
        }
        console.warn(
          `飞书文本回复失败（锚点不可回复），降级为普通消息: messageId=${event.messageId}, ${describeFeishuApiError(error) ?? 'unknown'}`,
        );
      }
    }
    const receiveId = event.chatType === 'group' ? event.chatId : event.senderId;
    const receiveIdType = event.chatType === 'group' ? 'chat_id' : 'open_id';
    if (receiveId == null) return null;
    try {
      const response = await client.im.v1.message.create({
        params: { receive_id_type: receiveIdType },
        data: { receive_id: receiveId, msg_type: 'text', content: JSON.stringify({ text: limited }) },
      });
      return (response as { data?: { message_id?: string } }).data?.message_id ?? null;
    } catch (error) {
      throw wrapFeishuApiError(error, '飞书文本消息发送失败');
    }
  };

  return { getFeishuClient, getFeishuChatTitle, getFeishuChatMeta, sendFeishuText };
}

// ========== 轮次偏移 ==========

export interface FeishuRoundOffsetDeps {
  sessionService: SessionService;
}

export function createFeishuRoundOffsetHelper(deps: FeishuRoundOffsetDeps) {
  const { sessionService } = deps;

  return async (sessionId: number): Promise<number> => {
    try {
      return countCompletedAgentRounds(await sessionService.getMessages(sessionId));
    } catch (e) {
      // 会话已删：偏移按 0 处理属正常态，静默；其它错误（DB 瞬断等）不该无声吞掉——
      // 记 warn 后仍返回 0（进度卡片偏移失败不应阻断主流程，但出问题要能定位）。
      if (!(e instanceof BusinessException && e.code === ErrorCode.SESSION_NOT_FOUND.code)) {
        console.warn(`[feishu] round offset query failed for session ${sessionId}: ${errorText(e)}`);
      }
      return 0;
    }
  };
}
