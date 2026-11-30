import * as Lark from '@larksuiteoapi/node-sdk';
import { decryptAesGcm } from './crypto/aes-gcm.js';
import { countCompletedAgentRounds } from './feishu/card-progress-listener.js';
import type { MysqlFeishuBotRepository } from './feishu/feishu_bot.repository.js';
import type { FeishuNormalizedMessage } from './feishu/types.js';
import { describeFeishuApiError, isFeishuAnchorUnavailable, wrapFeishuApiError } from './feishu/feishu-api-error.js';
import type { SessionService } from './session/session.service.js';

// ========== 飞书客户端 ==========

export interface FeishuClientDeps {
  feishuBots: MysqlFeishuBotRepository;
  appSecretKey: string;
  replyMaxLength: number;
}

export interface FeishuClientHelper {
  getFeishuClient(botId: number): Promise<Lark.Client | null>;
  getFeishuChatTitle(botId: number, chatId: string): Promise<string>;
  sendFeishuText(botId: number, event: FeishuNormalizedMessage, text: string): Promise<string | null>;
}

export function createFeishuClientHelper(deps: FeishuClientDeps): FeishuClientHelper {
  const { feishuBots, appSecretKey, replyMaxLength } = deps;
  const feishuClients = new Map<string, Lark.Client>();
  const feishuChatTitles = new Map<string, Promise<string>>();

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

  const getFeishuChatTitle = (botId: number, chatId: string): Promise<string> => {
    const key = `${botId}:${chatId}`;
    const cached = feishuChatTitles.get(key);
    if (cached != null) return cached;
    const promise = (async () => {
      try {
        const client = await getFeishuClient(botId);
        if (client == null) return '';
        const response = await client.im.v1.chat.get({ path: { chat_id: chatId } });
        return (response as { data?: { name?: string } }).data?.name?.trim() ?? '';
      } catch (error) {
        console.warn(`获取飞书群名称失败, botId=${botId}, chatId=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
        return '';
      }
    })();
    feishuChatTitles.set(key, promise);
    return promise;
  };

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

  return { getFeishuClient, getFeishuChatTitle, sendFeishuText };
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
    } catch {
      return 0;
    }
  };
}
