/**
 * 飞书触发进度卡适配器（方案 2026-12-19 §6.2）：
 * 触发路径没有入站消息上下文，目标从 feishu_session_channel / feishu_binding /
 * feishu_thread_session 解析（与 background-review-im.resolveRoute 同源校验口径），
 * 卡片构建复用 buildFeishuProgressCard + createPatchedProgressHelper（来源行由
 * triggerLabel 注入，listener 更新签名不变）。
 */

import type * as Lark from '@larksuiteoapi/node-sdk';
import type { Db } from '../db/db.js';
import type { FeishuMessageService } from './message.service.js';
import { FeishuCardProgressListener, type FeishuCardProgress } from './card-progress-listener.js';
import { buildFeishuProgressCard } from './progress-card.js';
import { resolveFeishuOpenIdByUnionId } from './union-open-id.js';
import { errorText } from '../common/errors.js';
import {
  progressTargetHash,
  triggerLabelOf,
  type ChannelProgressAdapter,
  type TriggeredProgressHandle,
  type TriggeredRunContext,
} from '../session/channel-run-progress.js';

/** 依赖窄接口：由装配层（app-feishu-handler / create-app）注入具体实现。 */
export interface FeishuRunProgressAdapterDeps {
  db: Db;
  getFeishuClient: (botId: number) => Promise<Lark.Client | null>;
  feishuMessageService: Pick<FeishuMessageService, 'recordP2pMessage' | 'findThreadRootMessageId'>;
  /** 复用入站路径同款 patched progress 工厂（triggerLabel 参数已透传）。 */
  createPatchedProgress: (
    client: Lark.Client,
    cardMessageId: string,
    sessionId: number,
    cancelAction: { sessionId: number; sender: string; botId?: number } | null,
    startedAtMs: number,
    sessionDetailUrl?: string,
    seed?: { round?: number; content?: string },
    botId?: number,
    triggerLabel?: string,
  ) => FeishuCardProgress;
  /** 进度卡映射 upsert（V242 列已含 execution_id / trigger_kind / trigger_label）。 */
  upsertProgressCard: (row: {
    sessionId: number; botId: number; cardMessageId: string; chatType: string; chatId: string | null;
    senderOpenId: string | null; executionId?: string | null; triggerKind?: string | null; triggerLabel?: string | null;
  }) => Promise<void>;
  deleteProgressCard: (sessionId: number) => Promise<void>;
  /** 会话详情深链；不可用时 undefined，卡片不渲染按钮。 */
  sessionDetailUrl?: (sessionId: number) => Promise<string | undefined>;
}

interface FeishuTargetRoute {
  botId: number;
  appId: string;
  chatType: 'p2p' | 'group';
  /** 私聊发 union_id/open_id；群聊 chat_id。 */
  receiveId: string;
  receiveIdType: 'union_id' | 'open_id' | 'chat_id';
  threadRootMessageId: string | null;
  /** 取消/重试按钮鉴权主体：属主 open_id（回调按 operator.open_id 比对；解析失败时退化为 union_id，由回调侧兼容换算）。 */
  senderOpenId: string;
}

export class FeishuRunProgressAdapter implements ChannelProgressAdapter {
  readonly channel = 'feishu' as const;

  constructor(private readonly deps: FeishuRunProgressAdapterDeps) {}

  /**
   * 目标解析（方案 §8）：feishu_session_channel 是会话创建时落行的不可变绑定；
   * 私聊要求绑定仍有效且 union 前缀可解析，群聊校验 bot 可用。bot 停用/绑定失效返回 null。
   */
  async resolveTarget(ctx: TriggeredRunContext): Promise<FeishuTargetRoute | null> {
    const channel = await this.deps.db.queryOne<{
      appId: string; chatId: string; chatType: string;
    }>(
      'SELECT app_id AS appId, chat_id AS chatId, chat_type AS chatType FROM feishu_session_channel WHERE session_id=? LIMIT 1',
      [ctx.sessionId],
    ).catch(() => null);
    if (channel == null || channel.chatType !== 'p2p' && channel.chatType !== 'group') return null;
    const botId = Number(channel.appId);
    if (!Number.isFinite(botId) || botId <= 0) return null;
    const client = await this.deps.getFeishuClient(botId);
    if (client == null) return null;
    const chatId = String(channel.chatId ?? '');
    if (chatId.trim() === '') return null;
    let receiveIdType: FeishuTargetRoute['receiveIdType'];
    let receiveId: string;
    let senderUnionId = '';
    if (channel.chatType === 'p2p') {
      if (chatId.startsWith('p2p:union:')) {
        receiveIdType = 'union_id';
        receiveId = chatId.slice('p2p:union:'.length);
      } else if (chatId.startsWith('p2p:open:')) {
        receiveIdType = 'open_id';
        receiveId = chatId.slice('p2p:open:'.length);
      } else return null;
      // 私聊校验原绑定仍指向该 union：绑定失效不建卡（改绑/解绑后目标漂移防护）。
      const binding = await this.deps.db.queryOne<{ unionId: string }>(
        'SELECT union_id AS unionId FROM feishu_binding WHERE user_id=? AND deleted=0 LIMIT 1',
        [ctx.userId],
      ).catch(() => null);
      if (binding?.unionId != null && receiveIdType === 'union_id' && binding.unionId !== receiveId) return null;
      // 取消/重试按钮鉴权主体：原绑定 union（方案 §6.2「senderOpenId 从原绑定用户解析」）。
      senderUnionId = String(binding?.unionId ?? '').trim();
    } else {
      receiveIdType = 'chat_id';
      receiveId = chatId;
      // 群聊按会话归属用户解析绑定：缺失时取消/重试按钮退化（sender 为空不渲染），不阻塞建卡。
      const binding = await this.deps.db.queryOne<{ unionId: string }>(
        'SELECT union_id AS unionId FROM feishu_binding WHERE user_id=? AND deleted=0 LIMIT 1',
        [ctx.userId],
      ).catch(() => null);
      senderUnionId = String(binding?.unionId ?? '').trim();
    }
    const threadRootMessageId = channel.chatType === 'group'
      ? await this.deps.feishuMessageService.findThreadRootMessageId(ctx.sessionId).catch(() => null)
      : null;
    // 方案 §6.2「senderOpenId 从原绑定用户解析」：绑定表只存 union_id，
    // 卡片按钮回调按 operator.open_id 鉴权，故这里换成同用户的 open_id。
    const senderOpenId = (await resolveFeishuOpenIdByUnionId(client, senderUnionId)) ?? senderUnionId;
    return { botId, appId: channel.appId, chatType: channel.chatType, receiveId, receiveIdType, threadRootMessageId, senderOpenId };
  }

  async resolveTargetHash(ctx: TriggeredRunContext): Promise<string | null> {
    const target = await this.resolveTarget(ctx);
    if (target == null) return null;
    return progressTargetHash(target.botId, ctx.sessionId, this.channel);
  }

  /**
   * 建卡：话题会话回复到话题根消息，普通群/私聊用 message.create 发到原目标。
   * 触发路径不回复用户消息（没有入站 messageId）。
   */
  async create(ctx: TriggeredRunContext, queuedCardId: string | null): Promise<TriggeredProgressHandle | null> {
    const target = await this.resolveTarget(ctx);
    if (target == null) return null;
    const client = await this.deps.getFeishuClient(target.botId);
    if (client == null) return null;
    const label = triggerLabelOf(ctx.trigger);
    const cancelAction = { sessionId: ctx.sessionId, sender: target.senderOpenId, botId: target.botId };
    const startedAtMs = Date.now();
    const sessionDetailUrl = await this.deps.sessionDetailUrl?.(ctx.sessionId).catch(() => undefined);
    let cardMessageId = queuedCardId?.trim() ?? '';
    if (cardMessageId !== '') {
      // 排队卡原位升级（飞书同款）：PATCH 既有 message_id。
      const card = buildFeishuProgressCard(
        'RUNNING', 0, '任务已接收，正在准备执行。', [], cancelAction, undefined, sessionDetailUrl,
        undefined, false, [], label,
      );
      await client.im.v1.message.patch({ path: { message_id: cardMessageId }, data: { content: JSON.stringify(card) } });
    } else {
      const card = buildFeishuProgressCard('RUNNING', 0, '任务已接收，正在准备执行。', [], cancelAction, undefined, sessionDetailUrl, undefined, false, [], label);
      const data = { msg_type: 'interactive', content: JSON.stringify(card) };
      const response = target.threadRootMessageId != null
        ? await client.im.v1.message.reply({ path: { message_id: target.threadRootMessageId }, data })
        : await client.im.v1.message.create({
          params: { receive_id_type: target.receiveIdType },
          data: { ...data, receive_id: target.receiveId },
        });
      const messageId = (response as { data?: { message_id?: string } }).data?.message_id;
      if (messageId == null || messageId === '') throw new Error('飞书触发进度卡发送失败：未返回 message_id');
      cardMessageId = messageId;
    }
    await this.deps.upsertProgressCard({
      sessionId: ctx.sessionId, botId: target.botId, cardMessageId,
      chatType: target.chatType,
      chatId: target.chatType === 'group' ? target.receiveId : null,
      senderOpenId: target.senderOpenId || null,
      executionId: ctx.executionId,
      triggerKind: ctx.trigger.kind,
      triggerLabel: label,
    }).catch((error) => console.warn(`飞书触发进度卡映射写入失败, sessionId=${ctx.sessionId}: ${errorText(error)}`));
    if (target.chatType === 'p2p') {
      await this.deps.feishuMessageService.recordP2pMessage(String(target.botId), cardMessageId, ctx.sessionId, 'OUT')
        .catch(() => undefined);
    }
    const progress = this.deps.createPatchedProgress(
      client, cardMessageId, ctx.sessionId, cancelAction, startedAtMs, sessionDetailUrl,
      { content: '任务已接收，正在准备执行。' }, target.botId, label,
    );
    // 与入站路径同款包装：listener 吃 AgentLoop 事件，句柄暴露 complete/fail/cancel 终态。
    const listener = new FeishuCardProgressListener(progress, 0);
    // 映射清理按终态区分（与入站路径 onExecutionFinished / 钉钉 dispose 同口径）：
    // COMPLETED/CANCELLED 清掉活跃映射；FAILED 保留映射，失败卡「重试」依赖它做旧卡防护与定位。
    const clearMapping = () => {
      void this.deps.deleteProgressCard(ctx.sessionId).catch(() => undefined);
    };
    return {
      channel: this.channel,
      cardId: cardMessageId,
      botId: target.botId,
      listener,
      complete: async (text, messageId) => {
        const ok = await listener.complete(text, messageId);
        if (ok) clearMapping();
        return ok;
      },
      fail: (reason) => listener.fail(reason),
      cancel: async (interrupted) => {
        const ok = await listener.cancel(interrupted);
        if (ok) clearMapping();
        return ok;
      },
      dispose: () => {
        // 进程内句柄回收；映射按终态在 complete/cancel 成功后清理，FAILED 不清。
      },
    };
  }
}

