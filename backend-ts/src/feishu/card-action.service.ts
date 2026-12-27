import type { FeishuCardActionEvent, FeishuCardActionPort, FeishuCardActionResponse, FeishuCardActionValue, FeishuAskCardActionValue, FeishuEcpAuthCardActionValue, FeishuProgressCardActionValue } from './types.js';
import { mapFeishuAskAnswers } from './ask-answers.js';
import type { FeishuPendingAsk } from './ask-form-store.js';
import { buildFeishuProgressCard } from './progress-card.js';
import { buildFeishuAuthGuideCard, type FeishuUnauthorizedGuide } from './ecp-inbound-gate.js';

/** 排队卡片终态/中间态 PATCH 内容构建（可选「会话详情」跳转按钮）。 */
function buildQueueCardText(bold: string, body: string, sessionDetailUrl?: string): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: `**${bold}**`, text_align: 'left', text_size: 'normal_v2' },
    { tag: 'markdown', content: body, text_align: 'left', text_size: 'normal_v2' },
  ];
  const detailUrl = sessionDetailUrl?.trim();
  if (detailUrl != null && detailUrl !== '') {
    elements.push({
      tag: 'column_set', flex_mode: 'flow', background_style: 'default',
      columns: [{
        tag: 'column', width: 'auto', vertical_align: 'top',
        elements: [{
          tag: 'button',
          text: { tag: 'plain_text', content: '会话详情' },
          type: 'default',
          size: 'sm',
          behaviors: [{
            type: 'open_url',
            default_url: detailUrl,
            pc_url: detailUrl,
            ios_url: detailUrl,
            android_url: detailUrl,
          }],
        }],
      }],
    });
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    body: { direction: 'vertical', padding: '12px 12px 12px 12px', elements },
  };
}

/** 将排队卡终态包进 card.action.trigger 回调响应，避免客户端还原点击前内容。 */
function toCardCallback(bold: string, body: string, toast?: FeishuCardActionResponse['toast']): FeishuCardActionResponse {
  return {
    ...(toast != null ? { toast } : {}),
    card: { type: 'raw', data: buildQueueCardText(bold, body) },
  };
}

/** 排队卡片「已取消」终态卡：飞书按钮取消与 web 端取消共用同一份文案与结构（不传会话详情 URL）。 */
export function buildQueueCancelledCard(): Record<string, unknown> {
  return buildQueueCardText('✖️ 已取消', '这条消息已取消，未进入执行。');
}

/**
 * SDK EventDispatcher 会把 v2 信封的 header/event 展开到顶层；部分入口仍可能传入原始信封。
 * 两种形态都要能读到 action / operator / open_message_id，否则按钮点击会静默无效。
 */
function unwrapCardActionEvent(raw: unknown): FeishuCardActionEvent {
  if (raw == null || typeof raw !== 'object') return {};
  const root = raw as Record<string, unknown>;
  const nested = root.event;
  if (root.action == null && nested != null && typeof nested === 'object') {
    const inner = nested as Record<string, unknown>;
    return {
      context: (inner.context as FeishuCardActionEvent['context']) ?? (root.context as FeishuCardActionEvent['context']),
      open_message_id: (inner.open_message_id as string | undefined) ?? (root.open_message_id as string | undefined),
      open_chat_id: (inner.open_chat_id as string | undefined) ?? (root.open_chat_id as string | undefined),
      token: (inner.token as string | undefined) ?? (root.token as string | undefined),
      operator: (inner.operator as FeishuCardActionEvent['operator']) ?? (root.operator as FeishuCardActionEvent['operator']),
      action: inner.action as FeishuCardActionEvent['action'],
    };
  }
  return root as FeishuCardActionEvent;
}

/**
 * 飞书卡片按钮回调处理器：解析 card.action.trigger 事件，分派「立即发送」与「取消本次任务」。
 * 按钮仅原发送者可操作（open_id 比对）；有效操作必须在回调响应里带回新卡片（不能只 PATCH），
 * 否则飞书客户端会把 loading 还原为点击前的「排队中」。
 */
export class FeishuCardActionService {
  constructor(private readonly options: {
    queuePort: FeishuCardActionPort;
    /** 中断当前会话执行（设置取消标志 + 关闭 shell）。 */
    interrupt: (sessionId: number) => void;
    /** 活跃进度卡映射查询（方案 2026-12-19 旧卡防护）：返回当前 card_message_id，无活跃行返回 null。 */
    findActiveCard?: (sessionId: number) => Promise<string | null>;
    /** 中断后批量推进队列（含「中断未命中时兜底消费」与「命中后立即接力」）。 */
    interruptAndDrain?: (sessionId: number) => void;
    /** 取消会话当前执行中的任务（进度卡「取消任务」按钮）；返回 false 表示当前无在执行任务。 */
    cancelRunning: (sessionId: number) => boolean | Promise<boolean>;
    /**
     * 完成卡「点踩」toggle（飞书）：写库/删库 message_feedback 记录，并同步进度卡内存点踩态。
     * cardMessageId 为被点卡片身份（事件 context.open_message_id，null 表示事件未携带）；
     * 装配层据此把反馈落到该卡对应的消息、点踩态按卡隔离。
     * 返回 null 表示未找到可反馈的任务结果（会话不存在或该卡对应消息已不存在）。
     */
    toggleDislike?: (sessionId: number, cardMessageId: string | null) => Promise<{ disliked: boolean } | null>;
    /**
     * 失败卡「重试」：基于会话历史续跑（不插入新用户消息），并 PATCH 原进度卡片。
     * cardMessageId 取自回调事件的 open_message_id（点击的那张失败卡）。
     */
    retryFailed?: (sessionId: number, cardMessageId: string) => Promise<
      | { ok: true }
      | { ok: false; reason: 'BUSY' | 'NOT_FAILED' | 'NO_PROGRESS' }
    >;
    /** PATCH 卡片内容（botId 用于定位客户端）。仅作群内其他人的补充推送，不得阻塞回调。 */
    patchCard: (botId: number, cardMessageId: string, card: Record<string, unknown>) => Promise<void>;
    /** 拼「会话详情」深链（已含 `/tasks/{id}`）；返回 undefined 时不渲染按钮。 */
    sessionDetailUrl?: (sessionId: number) => Promise<string | undefined> | string | undefined;
    /**
     * 兼容存量触发卡：旧卡的按钮 sender 写的是 union_id，回调 operator 是 open_id。
     * 按 open_id 反查 union_id 后与按钮 sender 比对（open_id 口径的新卡无需调用）。
     */
    resolveSenderUnionId?: (botId: number, operatorOpenId: string) => Promise<string | null>;
    /** 进度卡上的提问表单。取消任务时先清掉，避免随后的进度更新把表单再画上去。 */
    askForms?: {
      get(sessionId: number, requestId: string): FeishuPendingAsk | null;
      remove(sessionId: number, requestId: string): boolean;
      clearSession(sessionId: number): void;
      list(sessionId: number): FeishuPendingAsk[];
    };
    /** 按当前表单状态渲染进度卡；没有进度对象时调用方改用一张不含表单的卡。 */
    renderProgressCard?: (sessionId: number) => Record<string, unknown> | null;
    /**
     * 按被点卡片渲染（一级降级）：内存里该卡的句柄快照，保真度最高（含提问表单等运行态细节）。
     * 未绑定过该卡（如进程重启后的旧卡）返回 null。
     */
    renderProgressCardByCard?: (cardMessageId: string) => Record<string, unknown> | null;
    /**
     * 按持久化快照重建该卡（二级降级）：查快照行 → 行缺失返回 null；否则按行内轮次/耗时/正文重建。
     * sender 必须传被点卡片原发送者（回调鉴权已保证点击者即原发送者），否则点踩按钮不渲染。
     */
    rebuildCardFromSnapshot?: (sessionId: number, cardMessageId: string, disliked: boolean, sender: string) => Promise<Record<string, unknown> | null>;
    /** 给群内其他人补一次 PATCH。不得在回调返回前 await。 */
    refreshProgress?: (sessionId: number) => void | Promise<unknown>;
    /** 唤醒挂起的 ask_user_questions。返回 false 表示这轮提问已经不在了。 */
    completeAsk?: (sessionId: number, requestId: string, resultJson: string) => boolean;
    /** complete 成功后通知已连接的桌面/网页收起提问面板，并刷新会话树。 */
    notifyAskAnswered?: (sessionId: number, requestId: string) => void;
    /**
     * 绑定卡「重新获取链接」：按被点卡片找回原入站消息并换发新的 ECP 授权链接。
     * ok=false 时把 message 作为 toast 提示给用户。
     */
    renewAuthLink?: (params: { botId: number; cardMessageId: string; sender: string }) => Promise<{
      ok: boolean;
      authUrl?: string;
      guide?: FeishuUnauthorizedGuide;
      message?: string;
    }>;
  }) {}

  /**
   * web 端「取消排队」复用的终态卡：与卡片按钮取消（handleCancel）同一份文案与结构，
   * 不传 sessionDetailUrl（否则 web 取消出的卡会多一个「会话详情」按钮，两端表现不一致）。
   */
  renderCancelledCard(): Record<string, unknown> {
    return buildQueueCancelledCard();
  }

  async handle(raw: unknown, accountId: string): Promise<FeishuCardActionResponse | undefined> {
    const event = unwrapCardActionEvent(raw);
    const action = this.parseActionValue(event.action?.value);
    if (action == null) return undefined;
    const cardMessageIdForLog = event.context?.open_message_id ?? event.open_message_id ?? 'null';
    if (action.kind === 'feishu_ecp_auth') {
      console.info(`飞书卡片动作 ecp_auth.${action.act}, openMessageId=${cardMessageIdForLog}`);
      return this.handleEcpAuthRenew(event, action, accountId);
    }
    if (action.kind === 'feishu_progress') {
      console.info(`飞书卡片动作 progress.${action.act}, sessionId=${action.sessionId}, openMessageId=${cardMessageIdForLog}`);
      if (action.act === 'retry') return this.handleProgressRetry(event, action, accountId);
      if (action.act === 'dislike') return this.handleProgressDislike(event, action, accountId);
      return this.handleProgressCancel(event, action, accountId);
    }
    if (action.kind === 'feishu_ask') {
      console.info(`飞书卡片动作 ask.submit, sessionId=${action.sessionId}, requestId=${action.requestId}, openMessageId=${cardMessageIdForLog}`);
      return this.handleAskSubmit(event, action);
    }
    const cardMessageId = event.context?.open_message_id ?? event.open_message_id;
    if (cardMessageId == null) return undefined;
    const row = await this.options.queuePort.findByCardMessageId(cardMessageId);
    if (row == null) return { toast: { type: 'info', content: '消息已失效，请重新发送' } };
    // 交叉核对按钮携带的 queueId 与行 id，避免卡片归属不一致时误操作。
    if (row.id !== action.queueId) return { toast: { type: 'info', content: '消息已失效，请重新发送' } };
    const operatorOpenId = event.operator?.open_id;
    if (operatorOpenId == null || operatorOpenId !== row.senderOpenId) {
      return { toast: { type: 'error', content: '仅消息发送者可操作' } };
    }
    console.info(`飞书卡片动作 queue.${action.act}, queueId=${action.queueId}, sessionId=${row.sessionId}, rowStatus=${row.status}, openMessageId=${cardMessageId}`);
    if (action.act === 'run') return this.handleRun(row);
    if (action.act === 'cancel') return this.handleCancel(row);
    console.warn(`飞书排队卡片未知动作, act=${String(action.act)}, queueId=${action.queueId}`);
    return undefined;
  }

  /** 绑定卡「重新获取链接」：仅卡片原发送者可点；成功时回调带回新卡片，链接 3 分钟内有效。 */
  private async handleEcpAuthRenew(
    event: FeishuCardActionEvent,
    action: FeishuEcpAuthCardActionValue,
    accountId: string,
  ): Promise<FeishuCardActionResponse | undefined> {
    const operatorOpenId = event.operator?.open_id;
    if (operatorOpenId == null || operatorOpenId !== action.sender) {
      return { toast: { type: 'error', content: '仅消息发送者可操作' } };
    }
    const cardMessageId = event.context?.open_message_id ?? event.open_message_id;
    if (cardMessageId == null) {
      return { toast: { type: 'info', content: '卡片已失效，请在飞书里重新发送一条消息' } };
    }
    const renew = this.options.renewAuthLink;
    if (renew == null) return { toast: { type: 'info', content: '暂时无法获取新的授权链接' } };
    const result = await renew({ botId: Number(accountId), cardMessageId, sender: action.sender });
    if (!result.ok || result.authUrl == null || result.authUrl.trim() === '' || result.guide == null) {
      return { toast: { type: 'info', content: result.message ?? '获取新的授权链接失败，请稍后重试' } };
    }
    return {
      toast: { type: 'success', content: '已重新获取授权链接（3 分钟内有效）' },
      card: { type: 'raw', data: buildFeishuAuthGuideCard(result.guide, result.authUrl, { sender: action.sender }) },
    };
  }

  /** 按钮仅原发送者可操作：正常按 open_id 比对；存量触发卡 sender 为 union_id 时经通讯录换算。 */
  private async isOriginalSender(event: FeishuCardActionEvent, sender: string, accountId: string): Promise<boolean> {
    const operatorOpenId = event.operator?.open_id;
    if (operatorOpenId == null || sender === '') return false;
    if (operatorOpenId === sender) return true;
    if (!sender.startsWith('on_') || this.options.resolveSenderUnionId == null) return false;
    const unionId = await this.options.resolveSenderUnionId(Number(accountId), operatorOpenId).catch(() => null);
    return unionId != null && unionId === sender;
  }

  /** 进度卡「取消任务」：点击者须为触发任务的原发送者；取消成功后回调带回终态卡片，避免客户端还原为「正在处理」。 */
  private async handleProgressCancel(event: FeishuCardActionEvent, action: FeishuProgressCardActionValue, accountId: string): Promise<FeishuCardActionResponse | undefined> {
    if (!await this.isOriginalSender(event, action.sender, accountId)) {
      return { toast: { type: 'error', content: '仅消息发送者可操作' } };
    }
    // 旧卡防护（方案 2026-12-19 §6.2/§9.2）：被点卡片不再是该会话当前活跃映射时不得操作新任务。
    // cardMessageId 取被点卡片身份（与重试路径同款）；缺 id 时 isCurrentActiveCard 恒为 true，不传则防护空转。
    const cancelCardMessageId = event.context?.open_message_id ?? event.open_message_id;
    if (!await this.isCurrentActiveCard(action.sessionId, cancelCardMessageId)) {
      return { toast: { type: 'info', content: '任务已更新，此卡片已失效' } };
    }
    console.info(`飞书进度卡取消任务, sessionId=${action.sessionId}`);
    // 先清表单，再让取消把挂起的提问唤醒。随后的进度更新读到的是空列表。
    this.options.askForms?.clearSession(action.sessionId);
    const cancelled = await this.options.cancelRunning(action.sessionId);
    if (!cancelled) {
      return { toast: { type: 'info', content: '该任务已结束' } };
    }
    return {
      toast: { type: 'success', content: '正在取消任务' },
      card: { type: 'raw', data: buildQueueCardText('任务已取消', '已停止当前任务。', await this.resolveSessionDetailUrl(action.sessionId)) },
    };
  }

  /**
   * 完成卡「点踩」toggle：鉴权同取消任务（仅原发送者可点）。
   * 回调必须带回整张新卡片（飞书 3 秒约束，否则客户端还原为点击前旧卡）。
   * 按卡归属：卡片身份取事件 context.open_message_id（与 retry 同款），反馈落在该卡对应的消息上，
   * 重绘也只重绘该卡——旧完成卡与新任务互不影响。三级降级：① 内存按卡句柄 → ② 持久化快照重建 →
   * ③ 会话级兜底（仅存量卡，补 warn 日志）。任何一级都不得返回 round=0 的空壳卡，除非确无快照。
   * 与方案一致：群内其他人只更新点击者视图，不做额外 PATCH。
   */
  private async handleProgressDislike(event: FeishuCardActionEvent, action: FeishuProgressCardActionValue, accountId: string): Promise<FeishuCardActionResponse | undefined> {
    if (!await this.isOriginalSender(event, action.sender, accountId)) {
      return { toast: { type: 'error', content: '仅消息发送者可操作' } };
    }
    const toggleDislike = this.options.toggleDislike;
    if (toggleDislike == null) return { toast: { type: 'info', content: '点踩功能不可用' } };
    // 被点卡片 ID：回调事件始终携带（队列卡与 retry 路径同款读法）；为空时退化为会话级行为。
    const clickedCardId = event.context?.open_message_id ?? event.open_message_id ?? null;
    const result = await toggleDislike(action.sessionId, clickedCardId);
    if (result == null) {
      return { toast: { type: 'info', content: '未找到可反馈的任务结果' } };
    }
    let card: Record<string, unknown> | null = null;
    if (clickedCardId != null) {
      // ① 内存按卡句柄：保真度最高；未命中（进程重启后的旧卡）落 ②
      card = this.options.renderProgressCardByCard?.(clickedCardId) ?? null;
      // ② 持久化快照重建：正文/轮次/耗时与该卡终态一致，按钮按 toggle 后状态渲染
      card ??= (await this.options.rebuildCardFromSnapshot?.(action.sessionId, clickedCardId, result.disliked, action.sender)) ?? null;
    }
    if (card == null) {
      // ③ 兜底：存量卡（改造前发出，无快照行）或事件缺卡片身份。按 today 行为走会话级，
      // warn 日志便于线上发现（当前兜底路径完全静默，是问题 A 长期未暴露的原因之一）。
      if (clickedCardId != null) {
        console.warn(`飞书点踩无快照可重绘, cardMessageId=${clickedCardId}, sessionId=${action.sessionId}`);
      }
      card = this.options.renderProgressCard?.(action.sessionId)
        ?? buildFeishuProgressCard(
          'COMPLETED', 0, '', [], { sessionId: action.sessionId, sender: action.sender },
          undefined, await this.resolveSessionDetailUrl(action.sessionId), undefined, result.disliked,
        );
    }
    return {
      toast: { type: result.disliked ? 'success' : 'info', content: result.disliked ? '已标记不满意' : '已取消点踩' },
      card: { type: 'raw', data: card },
    };
  }

  /** 失败卡「重试」：鉴权同取消；成功后回调带回 RUNNING 卡，后续由 progress 闭包续更。 */
  private async handleProgressRetry(event: FeishuCardActionEvent, action: FeishuProgressCardActionValue, accountId: string): Promise<FeishuCardActionResponse | undefined> {
    if (!await this.isOriginalSender(event, action.sender, accountId)) {
      return { toast: { type: 'error', content: '仅消息发送者可操作' } };
    }
    const cardMessageId = event.context?.open_message_id ?? event.open_message_id;
    if (cardMessageId == null) return undefined;
    // 旧卡防护（方案 2026-12-19 §6.2）：被点卡片不是当前活跃映射时不得触发新重试。
    if (await this.isCurrentActiveCard(action.sessionId, cardMessageId) === false) {
      return { toast: { type: 'info', content: '任务已更新，此卡片已失效' } };
    }
    const retryFailed = this.options.retryFailed;
    if (retryFailed == null) return { toast: { type: 'info', content: '重试功能不可用' } };
    const result = await retryFailed(action.sessionId, cardMessageId);
    if (!result.ok) {
      if (result.reason === 'BUSY') return { toast: { type: 'info', content: '任务正在执行中' } };
      if (result.reason === 'NOT_FAILED') return { toast: { type: 'info', content: '任务已结束，无法重试' } };
      return { toast: { type: 'info', content: '无法定位原进度卡片，请重新发送消息' } };
    }
    return {
      toast: { type: 'success', content: '已开始重试' },
      card: {
        type: 'raw',
        data: buildFeishuProgressCard(
          'RUNNING', 0, '正在重试，请稍候…', [],
          undefined, undefined, await this.resolveSessionDetailUrl(action.sessionId),
        ),
      },
    };
  }

  /**
   * 进度卡表单提交。只做内存完成和组卡：群内 PATCH 与桌面通知都不在返回前等待。
   * 飞书要求回调 3 秒内带回整张新卡，否则客户端会还原成点击前的表单。
   */
  private handleAskSubmit(event: FeishuCardActionEvent, action: FeishuAskCardActionValue): FeishuCardActionResponse {
    const operatorOpenId = event.operator?.open_id;
    if (operatorOpenId == null || operatorOpenId !== action.sender) {
      return { toast: { type: 'error', content: '仅消息发送者可操作' } };
    }
    const pending = this.options.askForms?.get(action.sessionId, action.requestId) ?? null;
    if (pending == null) {
      this.refreshLater(action.sessionId);
      return {
        toast: { type: 'info', content: '问题已失效' },
        card: { type: 'raw', data: this.currentProgressCard(action.sessionId, action.sender) },
      };
    }
    const mapped = mapFeishuAskAnswers(pending.questions, this.readFormValue(event.action), event.action?.name);
    if (!mapped.ok) {
      return {
        toast: { type: 'warning', content: '请至少选择一项或填写其他' },
        card: { type: 'raw', data: this.currentProgressCard(action.sessionId, action.sender) },
      };
    }
    this.options.askForms?.remove(action.sessionId, action.requestId);
    const card = this.currentProgressCard(action.sessionId, action.sender);
    const completed = this.options.completeAsk?.(
      action.sessionId, action.requestId, JSON.stringify({ answers: mapped.answers }),
    ) === true;
    this.refreshLater(action.sessionId);
    if (!completed) {
      return { toast: { type: 'info', content: '问题已失效' }, card: { type: 'raw', data: card } };
    }
    try {
      this.options.notifyAskAnswered?.(action.sessionId, action.requestId);
    } catch (error) {
      console.warn(`飞书提问提交后通知客户端失败, sessionId=${action.sessionId}, requestId=${action.requestId}`, error);
    }
    return { toast: { type: 'success', content: '已提交' }, card: { type: 'raw', data: card } };
  }

  /**
   * 旧卡防护（方案 2026-12-19 §6.2/§9.2）：活跃映射仍指向本会话（可选核对卡片 id）。
   * 映射在终态后删除：找不到行视为「无活跃任务」，允许取消按钮走「该任务已结束」分支，
   * 但重试必须卡 id 精确匹配 —— 防旧失败卡对已开启的新任务发起重试。
   */
  private async isCurrentActiveCard(sessionId: number, cardMessageId?: string): Promise<boolean> {
    const lookup = this.options.findActiveCard;
    if (lookup == null) return true; // 未装配映射查询（精简桩）：保持原行为
    try {
      const row = await lookup(sessionId);
      if (row == null) return cardMessageId == null;
      if (cardMessageId == null) return true;
      return row === cardMessageId;
    } catch {
      return true; // 查询异常不误伤：放行走原鉴权路径
    }
  }

  private currentProgressCard(sessionId: number, sender: string): Record<string, unknown> {
    return this.options.renderProgressCard?.(sessionId)
      ?? buildFeishuProgressCard('RUNNING', 0, '', [], { sessionId, sender });
  }

  private refreshLater(sessionId: number): void {
    const refresh = this.options.refreshProgress;
    if (refresh == null) return;
    void Promise.resolve(refresh(sessionId)).catch((error) => {
      console.warn(`飞书提问表单刷新进度卡失败, sessionId=${sessionId}`, error);
    });
  }

  private readFormValue(action: FeishuCardActionEvent['action']): Record<string, unknown> {
    const raw = action?.form_value;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch { /* 空表单按未作答处理 */ }
      return {};
    }
    if (raw != null && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
    return {};
  }

  private async resolveSessionDetailUrl(sessionId: number): Promise<string | undefined> {
    const resolve = this.options.sessionDetailUrl;
    if (resolve == null) return undefined;
    try {
      const url = await resolve(sessionId);
      return url?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async handleRun(row: { id: number; sessionId: number; status: string; cardMessageId: string | null; botId: number }): Promise<FeishuCardActionResponse | undefined> {
    if (row.status === 'RUNNING') return { toast: { type: 'info', content: '该消息已开始执行' } };
    if (row.status !== 'QUEUED') return { toast: { type: 'info', content: '该消息已失效' } };
    const jumped = await this.options.queuePort.jumpToFront(row.id);
    if (!jumped) return { toast: { type: 'info', content: '该消息已开始执行' } };
    // 先中断后排空：drain 为 fire-and-forget，不得 await PATCH。回调必须在 3s 内返回新卡片，
    // 空响应会让点击端把卡片还原为「排队中」，看起来像消息没发出去。
    const interruptAndDrain = this.options.interruptAndDrain;
    if (interruptAndDrain != null) {
      interruptAndDrain(row.sessionId);
    } else {
      this.options.interrupt(row.sessionId);
    }
    const card = buildQueueCardText('🚀 已插队', '正在中断当前任务并执行这条消息…');
    // 不在这里 PATCH：排队卡稍后会被 drain 就地升级为进度卡；若后台 PATCH「已插队」
    // 晚于进度卡升级，会把「正在处理」盖回插队文案。点击者靠回调 card 更新，群内其他人
    // 会在任务开始执行时看到进度卡。
    return {
      toast: { type: 'success', content: '已插队，正在中断当前任务并执行这条消息' },
      card: { type: 'raw', data: card },
    };
  }

  private async handleCancel(row: { id: number; sessionId: number; cardMessageId: string | null; botId: number }): Promise<FeishuCardActionResponse | undefined> {
    console.info(`飞书排队卡片取消, queueId=${row.id}, sessionId=${row.sessionId}, cardMessageId=${row.cardMessageId ?? 'null'}`);
    const result = await this.options.queuePort.cancel(row.id);
    if (result === 'ALREADY_STARTED') return { toast: { type: 'info', content: '该消息已开始执行' } };
    if (result === 'NOT_FOUND') return { toast: { type: 'info', content: '该消息已失效' } };
    const card = buildQueueCancelledCard();
    this.patchInBackground(row, card);
    return toCardCallback('✖️ 已取消', '这条消息已取消，未进入执行。', {
      type: 'success',
      content: '这条排队消息已取消，不会进入执行。',
    });
  }

  /** 群内其他人看不到回调响应里的卡片，后台 PATCH 一次；失败只记日志，不阻塞也不改回调结果。 */
  private patchInBackground(row: { cardMessageId: string | null; botId: number }, card: Record<string, unknown>): void {
    if (row.cardMessageId == null) return;
    void this.options.patchCard(row.botId, row.cardMessageId, card).catch((error) => {
      console.warn(`飞书排队卡片 PATCH 失败, cardMessageId=${row.cardMessageId}`, error);
    });
  }

  private parseActionValue(value: unknown): FeishuCardActionValue | null {
    if (value == null) return null;
    let obj: Record<string, unknown>;
    if (typeof value === 'string') {
      // 飞书回调中 value 可能是 JSON 字符串（SDK 存在 string/object 双形态），需兼容解析。
      try {
        const parsed = JSON.parse(value) as unknown;
        if (parsed == null || typeof parsed !== 'object') return null;
        obj = parsed as Record<string, unknown>;
      } catch {
        return null;
      }
    } else if (typeof value === 'object') {
      obj = value as Record<string, unknown>;
    } else {
      return null;
    }
    if (obj.kind === 'feishu_progress') {
      const sessionId = Number(obj.sessionId);
      const sender = obj.sender;
      if (!Number.isFinite(sessionId) || typeof sender !== 'string' || sender === '') return null;
      if (obj.act !== 'cancel' && obj.act !== 'retry' && obj.act !== 'dislike') return null;
      return { kind: 'feishu_progress', act: obj.act, sessionId, sender };
    }
    if (obj.kind === 'feishu_ask') {
      const sessionId = Number(obj.sessionId);
      const sender = obj.sender;
      const requestId = obj.requestId;
      if (!Number.isFinite(sessionId) || typeof sender !== 'string' || sender === '') return null;
      if (typeof requestId !== 'string' || requestId === '') return null;
      if (obj.act !== 'submit') return null;
      return { kind: 'feishu_ask', act: 'submit', sessionId, sender, requestId };
    }
    if (obj.kind === 'feishu_ecp_auth') {
      const sender = obj.sender;
      if (typeof sender !== 'string' || sender === '') return null;
      if (obj.act !== 'renew') return null;
      return { kind: 'feishu_ecp_auth', act: 'renew', sender };
    }
    if (obj.kind !== 'feishu_queue') return null;
    const queueId = Number(obj.queueId);
    if (!Number.isFinite(queueId)) return null;
    const act = obj.act;
    if (act !== 'run' && act !== 'cancel') return null;
    return { kind: 'feishu_queue', queueId, act };
  }
}
