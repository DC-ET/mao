/**
 * 钉钉触发进度卡适配器（方案 2026-12-19 §6.3）：
 * 复用 dingtalk/runtime 的 credentialsOf/templateOf/cardProgress/createAndDeliverCard/updateCard
 * 逻辑，把「从入站 context 构造」抽象为「从会话绑定构造」。目标解析复用
 * resolveSendTarget 的 dingtalk_chat + bot + binding 链路；私聊/群聊都使用原 conversation，
 * 不因最近发言变化改投。
 */

import type { Db } from '../db/db.js';
import type { DingtalkBot } from './types.js';
import { createAndDeliverCard, updateCard } from './card-client.js';
import { progressCardParams } from './card-body.js';
import { FeishuCardProgressListener, type FeishuCardProgress } from '../feishu/card-progress-listener.js';
import { errorText } from '../common/errors.js';
import {
  progressTargetHash,
  type ChannelProgressAdapter,
  type TriggeredProgressHandle,
  type TriggeredRunContext,
} from '../session/channel-run-progress.js';

export interface DingtalkRunProgressAdapterDeps {
  db: Db;
  fetchImpl: typeof fetch;
  /** bot 凭据解析：bot 停用/无密钥返回 null（与 runtime.credentialsOf 同口径）。 */
  credentialsOf: (botId: number) => Promise<{ bot: DingtalkBot; secret: string } | null>;
  tokenOf: (bot: DingtalkBot, secret: string) => Promise<string>;
  templateOf: (bot: DingtalkBot) => string | null;
  /** 进度卡映射 upsert（V242 列已含 execution_id / trigger_kind / trigger_label）。 */
  upsertProgressCard: (row: {
    sessionId: number; botId: number; outTrackId: string; chatType: string; conversationId: string | null;
    senderUserid: string | null; executionId?: string | null; triggerKind?: string | null; triggerLabel?: string | null;
  }) => Promise<void>;
  /** 会话详情深链；不可用时空串。 */
  sessionDetailUrl?: (sessionId: number) => Promise<string | undefined>;
}

/** 目标路由结果：bot 凭据 + 会话类型 + conversation/用户 id。 */
interface DingtalkTargetRoute {
  botId: number;
  chatType: 'p2p' | 'group';
  conversationId: string | null;
  /** p2p 收件人 userid（卡片按钮鉴权 senderUserid）。 */
  userId: string | null;
  robotCode: string;
}

export class DingtalkRunProgressAdapter implements ChannelProgressAdapter {
  readonly channel = 'dingtalk' as const;

  constructor(private readonly deps: DingtalkRunProgressAdapterDeps) {}

  /**
   * 目标解析（方案 §8）：dingtalk_chat + bot + dingtalk_binding，与 runtime.resolveSendTarget
   * 同源口径。私聊绑定失效 / bot 停用返回 null，不建卡、不改投。
   */
  async resolveTarget(ctx: TriggeredRunContext): Promise<DingtalkTargetRoute | null> {
    const chat = await this.deps.db.queryOne<{
      botId: number; conversationId: string | null; chatType: string;
    }>(
      'SELECT bot_id AS botId, conversation_id AS conversationId, chat_type AS chatType FROM dingtalk_chat WHERE session_id=? LIMIT 1',
      [ctx.sessionId],
    ).catch(() => null);
    if (chat == null || (chat.chatType !== 'p2p' && chat.chatType !== 'group')) return null;
    const cred = await this.deps.credentialsOf(Number(chat.botId));
    if (cred == null) return null;
    if (chat.chatType === 'group') {
      const conversationId = String(chat.conversationId ?? '').trim();
      if (conversationId === '') return null;
      return { botId: Number(chat.botId), chatType: 'group', conversationId, userId: null, robotCode: cred.bot.robotCode };
    }
    // p2p：绑定仍是可变指针，校验绑定有效且 bot 未停用（credentialOf 已含 enabled 校验）。
    const binding = await this.deps.db.queryOne<{ userid: string }>(
      'SELECT userid FROM dingtalk_binding WHERE user_id=? AND deleted=0 AND userid IS NOT NULL LIMIT 1',
      [ctx.userId],
    ).catch(() => null);
    const userid = String(binding?.userid ?? '').trim();
    if (userid === '') return null;
    return { botId: Number(chat.botId), chatType: 'p2p', conversationId: chat.conversationId, userId: userid, robotCode: cred.bot.robotCode };
  }

  async resolveTargetHash(ctx: TriggeredRunContext): Promise<string | null> {
    const target = await this.resolveTarget(ctx);
    if (target == null) return null;
    return progressTargetHash(target.botId, ctx.sessionId, this.channel);
  }

  /**
   * 建卡：群聊/私聊都投原会话；无进度卡模板返回 null（调用方按旧文本推送兜底）。
   * queuedCardId 非空时原位升级（updateCard 首刷，不再新建实例）。
   */
  async create(ctx: TriggeredRunContext, queuedCardId: string | null): Promise<TriggeredProgressHandle | null> {
    const target = await this.resolveTarget(ctx);
    if (target == null) return null;
    const cred = await this.deps.credentialsOf(target.botId);
    if (cred == null) return null;
    const label = labelOf(ctx);
    const sender = target.userId ?? '';
    const sessionUrl = (await this.deps.sessionDetailUrl?.(ctx.sessionId).catch(() => undefined)) ?? '';
    const startedAt = Date.now();
    const params = (round: number, detail: string): Record<string, string> => progressCardParams({
      status: 'running', round, detail, sessionUrl, sessionId: ctx.sessionId, senderUserid: sender, triggerLabel: label,
    });
    const existing = queuedCardId?.trim() ?? '';
    let outTrackId = existing;
    if (existing !== '') {
      // 排队卡原位升级：卡片实例已存在，更新按 outTrackId 定位，与模板无关。
      await updateCard(this.deps.fetchImpl, await this.deps.tokenOf(cred.bot, cred.secret), existing, params(0, '任务已接收，正在准备执行。'))
        .catch((error) => console.warn(`钉钉触发排队卡升级进度卡失败, sessionId=${ctx.sessionId}: ${errorText(error)}`));
    } else {
      const templateId = this.deps.templateOf(cred.bot);
      if (templateId == null) return null; // 无模板：调用方走旧文本推送兜底
      outTrackId = await createAndDeliverCard(this.deps.fetchImpl, await this.deps.tokenOf(cred.bot, cred.secret), {
        chatType: target.chatType,
        senderUserid: sender,
        conversationId: target.conversationId ?? '',
        templateId,
        cardParamMap: params(0, '任务已接收，正在准备执行。'),
        robotCode: cred.bot.robotCode,
      });
    }
    await this.deps.upsertProgressCard({
      sessionId: ctx.sessionId, botId: target.botId, outTrackId,
      chatType: target.chatType, conversationId: target.conversationId, senderUserid: sender || null,
      executionId: ctx.executionId, triggerKind: ctx.trigger.kind, triggerLabel: label,
    }).catch((error) => console.warn(`钉钉触发进度卡映射写入失败, sessionId=${ctx.sessionId}: ${errorText(error)}`));

    const progress: FeishuCardProgress = {
      update: async (status, round, content, tools) => {
        const mapped = status === 'RUNNING' ? 'running' : status === 'COMPLETED' ? 'completed' : status === 'FAILED' ? 'failed' : 'cancelled';
        const cardParams = progressCardParams({
          status: mapped,
          round,
          elapsedMs: mapped === 'running' ? undefined : Date.now() - startedAt,
          tools,
          detail: content,
          sessionUrl,
          sessionId: ctx.sessionId,
          senderUserid: sender,
          triggerLabel: label,
        });
        await updateCard(this.deps.fetchImpl, await this.deps.tokenOf(cred.bot, cred.secret), outTrackId, cardParams);
      },
    };
    const listener = new FeishuCardProgressListener(progress, 0);
    return {
      channel: this.channel,
      cardId: outTrackId,
      listener,
      complete: (text, messageId) => listener.complete(text, messageId),
      fail: (reason) => listener.fail(reason),
      cancel: (interrupted) => listener.cancel(interrupted),
      dispose: () => { /* 映射清理在终态分支统一做 */ },
    };
  }
}

function labelOf(ctx: TriggeredRunContext): string {
  const names = (ctx.trigger.names ?? []).map((name) => name.trim()).filter((name) => name !== '');
  switch (ctx.trigger.kind) {
    case 'SCHEDULED':
      return names.length > 0 ? `定时任务「${names[0]}」触发` : '定时任务触发';
    case 'SIGNAL':
      return names.length > 0 ? `信号哨兵「${names[0]}」触发` : '信号哨兵触发';
    case 'BACKGROUND_REVIEW': {
      if (names.length === 1) return `子代理「${names[0]}」结果回传触发`;
      if (names.length > 1) return `子代理${names.map((name) => `「${name}」`).join('')}结果回传触发`;
      return '子代理结果回传触发';
    }
  }
}
