import { ImDispatch, canRelayImQueue, continuesImQueue, type ImSettlePhase } from './im-dispatch.js';
import { isDeployResumingPhase } from '../harness/core/deploy-interrupt.js';
import { sessionDispatch } from '../session/session-dispatch-coordinator.js';
import { randomUUID } from 'node:crypto';
import type { FeishuHarnessService, FeishuInboundContext, FeishuInboundHandler, FeishuNormalizedMessage, FeishuReply, CancelFlag, FeishuTaskQueuePort, FeishuQueuePayload, FeishuQueueStoredContext, FeishuInboundQueueRow } from './types.js';
import type { StreamingWsRegistry } from '../session/ws/streaming-ws-registry.js';
import { userMessagePayloadOf } from '../session/ws/streaming-ws-handler.js';
import { wsEvent } from '../session/ws/ws-event.js';
import { CompositeAgentEventListener } from '../harness/core/composite-agent-event-listener.js';
import { NoopAgentEventListener } from '../harness/core/agent-event-listener.js';
import { FeishuCardProgressListener, countCompletedAgentRounds, type FeishuCardProgress } from './card-progress-listener.js';
import { inboundFileItems, isInboundAttachmentOnly } from './event-normalizer.js';
import { PENDING_BINDING_STATE_METADATA_KEY } from './pending-binding.repository.js';
import { buildQueueViewColumns } from './inbound-queue-view.js';
import { parseChannelCommand, renderChannelSessionList, type ChannelCommand } from '../common/channel-command.js';
import type { ChannelSessionBrief } from '../session/session.repository.js';
import { toWorkspaceRelative } from '../common/workspace-path.js';
import { mapWithConcurrency } from '../common/concurrency.js';
import { isActivePhase } from '../session/util/session-group-key.js';
import { INBOUND_IMAGE_COMPRESS_CONCURRENCY, PromptImageResizer } from '../harness/tool/prompt-image-resizer.js';
import { errorText } from '../common/errors.js';

export interface FeishuSessionAdapter {
  getOrCreateSession(accountId: string, context: FeishuInboundContext): Promise<{ id: number; workspace?: string | null; executionUserId?: number | null }>;
  /**
   * 钉会话入口（群 `/new` 指针竞态防护）：会话已由 buildGroupContext 当时的指针确定，不再读新指针；
   * 但适配器的既有副作用必须保留——resolveFeishuUserId（executionUserId）、applyFeishuBotConfig（机器人热切换）、
   * 群名称刷新（feishu_chat.title 展示名）。未配置时钉会话路径回退 getOrCreateSession。
   */
  pinnedSession?(accountId: string, context: FeishuInboundContext, sessionId: number, workspace: string | null): Promise<{ id: number; workspace?: string | null; executionUserId?: number | null }>;
  /** 保存用户消息，返回落库消息 id（供待绑定补投登记幂等标记）。metadata 用于标记该消息与某条队列行的关联（hydrate 判断消息是否已落库）。 */
  saveUserMessage(sessionId: number, content: unknown, metadata?: string | null): Promise<number | void>;
  /**
   * 终态回复连同其消息 ID 一次取出（同一批消息，文本与 id 同源）：
   * 文本即卡片正文口径（channelAssistantReply，取最后一条 ASSISTANT，不论 content 是否为空）；
   * messageId 供完成卡快照按卡归属落库——终态回复为空/纯空白时也必须绑定本卡终态消息，
   * 不能静默落到更早的有内容消息上（否则点踩反馈打错对象）。
   */
  getLatestAssistantReplyWithId(sessionId: number): Promise<{ text: string; messageId: number | null }>;
  /** 读取会话消息，供失败重试把进度卡片轮次接到已完成的助手轮之后。 */
  getMessages?(sessionId: number): Promise<Array<{ role?: string | null }>>;
  /** 执行前重置会话 phase（如 RUNNING），避免上一轮终态（FAILED/CANCELLED）触发 AgentLoop 取消。 */
  updatePhase?(sessionId: number, phase: string): Promise<void>;
  /** 清理取消/失败执行残留的不完整消息尾部，避免污染后续上下文。 */
  cleanupIncompleteTail?(sessionId: number): Promise<number>;
  /** 读取会话当前 phase（DB 层），用于判定会话是否处于 RUNNING/RESUMING（含崩溃恢复中）。 */
  getPhase?(sessionId: number): Promise<string | null>;
  /**
   * 最近一次执行的运行身份（技术方案 2026-11-04 §5.2）：失败卡重试续跑同一次执行时透传给 execute，
   * 避免在身份不匹配的失败轮上以 owner 身份重跑。
   */
  getLastRuntimeUserId?(sessionId: number): Promise<number | null>;
}

export interface FeishuMediaDownload {
  /** 图片 data URI（多模态直传模型）。 */
  images: string[];
  /** 图片落盘路径（{workspace}/chat-files/{日期}/，供 Agent 工具二次读取）。 */
  imagePaths: string[];
  filePaths: string[];
  errors: string[];
}

/** 私聊多会话控制端口：活跃指针查询/新建/切换、消息→会话映射、新会话命名。 */
export interface FeishuP2pSessionControl {
  /** 当前活跃会话（不创建）；null=尚未建会话。 */
  findActiveSession(accountId: string, context: FeishuInboundContext): Promise<{ id: number } | null>;
  /** `---` 新建会话：创建 session 并把活跃指针切到它，返回新会话。 */
  createSession(accountId: string, context: FeishuInboundContext): Promise<{ id: number }>;
  /** 引用切换：把活跃指针切到目标会话；指针行不存在或目标即当前 → null。 */
  switchSession(accountId: string, context: FeishuInboundContext, targetSessionId: number): Promise<{ id: number } | null>;
  /** 按飞书消息 ID 查归属会话；未记录返回 null。 */
  findSessionByMessageId(accountId: string, messageId: string): Promise<number | null>;
  /** 记录消息 → 会话映射（INSERT IGNORE 防重，内部容错不抛）。 */
  recordMessageMapping(accountId: string, messageId: string | null | undefined, sessionId: number, direction: 'IN' | 'OUT'): Promise<void>;
  /** 新会话首条消息命名（持久化待命名标志驱动，非新会话/已命名时为 no-op）。 */
  finalizeNewSessionTitle?(sessionId: number, title: string): Promise<boolean>;
  /** 查询会话是否待命名（持久化标志）；命名前的廉价门禁，已命名会话不再触发 LLM。 */
  isAwaitingFirstMessageTitle?(sessionId: number): Promise<boolean>;
}

/** 话题会话控制端口：话题→会话映射查询/创建。 */
export interface FeishuThreadSessionControl {
  /** 查询话题→会话映射；未记录返回 null（不创建）。 */
  findSession(accountId: string, context: FeishuInboundContext): Promise<{ sessionId: number; rootMessageId: string } | null>;
  /** 获取或创建话题→会话映射：映射存在返回已有；不存在且为话题根消息创建新会话；非根消息返回 null。 */
  getOrCreateSession(accountId: string, context: FeishuInboundContext): Promise<{ sessionId: number; rootMessageId: string; workspace?: string | null; executionUserId?: number | null } | null>;
}

/** 新会话标题生成端口：LLM 生成短标题，失败由实现方降级本地启发式；null=无法生成（放弃本次命名）。 */
export interface FeishuTitleGenerator {
  generate(sessionId: number, text: string): Promise<string | null>;
}

/** `---` 新建会话指令：trim 后为 3 个及以上半角连字符或全角破折号的宽松变体集合。 */
export function isNewSessionCommand(text: string | null | undefined): boolean {
  return /^[-—]{3,}$/u.test((text ?? '').trim());
}

/** 剥掉正文里的 @ 展示名（飞书 text 内 @ 以 `@名称` 原文出现）；名单为空原样返回。 */
export function stripFeishuMentionNames(text: string, names: string[] | null | undefined): string {
  let result = text;
  for (const name of names ?? []) {
    if (name === '') continue;
    result = result.replaceAll(`@${name}`, '');
  }
  return result.trim();
}

/**
 * 群聊命令的剥名文本：@ 本机器人、剥掉 @ 机器人名后的正文 trim 结果；不满足群命令前提返回 null。
 * 前提：普通对话群（话题内 null——话题命令按 R8 沿用免 @ 放行语义直接以正文判定，不在此剥）、
 * isBotMentioned、名单非空（is_at_me 兜底命中、身份无法确认时无法可靠剥名，一律 null——
 * 方向是漏触发而非误触发，安全默认）。
 * 群 `/new` 之外的命令（/stop /help）共用同一剥名口径。
 */
export function groupCommandTextOf(
  event: Pick<FeishuNormalizedMessage, 'chatType' | 'threadId' | 'isBotMentioned' | 'text' | 'botMentionNames'>,
): string | null {
  if (event.chatType !== 'group') return null;
  if (event.threadId != null && event.threadId !== '') return null;
  if (event.isBotMentioned !== true) return null;
  const names = event.botMentionNames ?? [];
  if (names.length === 0) return null;
  return stripFeishuMentionNames(event.text ?? '', names);
}

/**
 * 群聊 `/new` 新会话指令（普通对话群专属）：@ 本机器人、剥掉 @ 机器人名后正文 trim 恰为 `/new`。
 * 大小写敏感；`/new 帮我查` 是普通任务；话题内（threadId 非空）不命中；没 @ 不命中（今天也不触发）。
 * 名单为空（is_at_me 兜底命中、身份无法确认）时无法可靠剥名，一律不命中（整句当普通消息）——
 * 方向是漏触发而非误触发，安全默认。
 */
export function isGroupNewSessionCommand(
  event: Pick<FeishuNormalizedMessage, 'chatType' | 'threadId' | 'isBotMentioned' | 'text' | 'botMentionNames'>,
): boolean {
  return groupCommandTextOf(event) === '/new';
}

/**
 * 组装入站消息的纯文本部分（不含媒体下载）：群上下文 + 引用 + 用户消息按段拼接。
 * Agent 执行（buildMessage）与新会话标题命名共用同一份「完整消息」——
 * 群聊触发常是裸 @提及（context.text 只有 @机器人），真正的任务在【群内最近消息】里，
 * 标题若只喂 context.text 会退化成「提及xxx」这类无信息量标题。
 * trim 契约：groupContext/quotedContext 在函数内 trim；context.text 原样拼接
 * （buildMessage 保持既有行为，不对 Agent 输入做额外处理），调用方需要 trim 自行先裁好再传入。
 */
function composePromptText(context: FeishuInboundContext): string {
  const isGroup = context.chatType === 'group';
  const senderLabel = context.senderLabel?.trim() || '未知用户';
  const sections: string[] = [];
  const groupContext = context.groupContext?.trim();
  if (isGroup && groupContext != null && groupContext !== '') sections.push(`【群内最近消息】\n${groupContext}`);
  const quoted = context.quotedContext?.trim();
  if (quoted != null && quoted !== '') sections.push(`【引用的消息】\n${quoted}`);
  if (isGroup) {
    sections.push(`【用户消息】\n${senderLabel}：${context.text}`);
  } else {
    sections.push(context.text);
  }
  return sections.join('\n\n');
}

const NEW_SESSION_CONFIRM_TEXT = '已开启新会话，后续消息将在新的上下文中处理。';
/** 群 `/new` 确认文案：只说明之后的 @ 进新会话，不提旧任务是否还在跑（方案已确认项 #1）。 */
const GROUP_NEW_SESSION_CONFIRM_TEXT = '已开启新会话，之后本群里 @ 机器人的消息都会进入这个新会话。';
const SWITCH_SESSION_CONFIRM_TEXT = '已切换到该消息所在的会话，后续消息将以该会话上下文为准。';
const NEW_SESSION_FAILED_TEXT = '开启新会话失败，请稍后再试。';

// 渠道控制命令文案（技术方案 2026-11-22 §4.6 文案表；中英混合禁用、emoji 禁用）。
const CHANNEL_COMMAND_FAILED_TEXT = '命令处理失败，请稍后再试。';
const CHANNEL_COMMAND_UNSUPPORTED_TEXT = '此命令暂不支持。';
const STOP_CONFIRM_TEXT = '已停止当前任务。';
const STOP_IDLE_TEXT = '当前没有进行中的任务。';
const GROUP_NO_SESSION_TEXT = '本群还没有会话。';
const TASKS_EMPTY_TEXT = '该渠道还没有任务记录。';
const SWITCH_TASKS_CONFIRM_TEXT = '已切换到「{标题}」，后续消息将以该会话上下文为准。';
const ALREADY_CURRENT_TEXT = '已在当前会话。';
const CHANNEL_HELP_TEXT = [
  '可用命令：',
  '/new 开启新会话',
  '/stop 停止当前任务',
  '/tasks 查看最近任务',
  '/tasks <序号> 切换到对应任务，如 /tasks 2',
  '/help 显示本帮助',
].join('\n');
const GROUP_HELP_TEXT = [
  '可用命令：',
  '/new 开启新会话（之后本群里 @ 机器人的消息都会进入这个新会话）',
  '/stop 停止当前任务（群内任意成员可停止群任务）',
  '/help 显示本帮助',
].join('\n');

type FeishuContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; imageUrl: { url: string } };

const NOOP_CANCEL_FLAG: CancelFlag = { get: () => false, set: () => undefined };

/** 从入站上下文与构建后的消息组装 payload（用于持久化到队列表）。 */
function buildQueuePayload(botId: number, context: FeishuInboundContext, message: unknown): string {
  const stored: FeishuQueueStoredContext = {
    accountId: context.accountId,
    chatType: context.chatType,
    chatId: context.chatId,
    senderId: context.senderId,
    senderUnionId: context.senderUnionId,
    senderName: context.senderName,
    maoUserId: context.maoUserId,
    messageId: context.messageId,
    threadId: context.threadId,
    parentId: context.parentId,
    rootId: context.rootId,
    senderLabel: context.senderLabel,
    groupContext: context.groupContext,
    quotedContext: context.quotedContext,
  };
  const payload: FeishuQueuePayload = { message, context: stored, botId };
  return JSON.stringify(payload);
}

/** 从队列行重构 FeishuInboundContext（progressCardMessageId 指向排队卡片，供 createProgressCard PATCH 升级）。 */
function reconstructFromQueue(row: FeishuInboundQueueRow): { context: FeishuInboundContext; message: unknown; botId: number } {
  const payload = JSON.parse(row.payload) as FeishuQueuePayload;
  const s = payload.context;
  const context: FeishuInboundContext = {
    eventId: null, messageId: s.messageId, parentId: s.parentId ?? null, rootId: s.rootId ?? null, threadId: s.threadId ?? null,
    chatId: s.chatId, chatType: s.chatType, senderId: s.senderId,
    senderUnionId: s.senderUnionId, senderName: s.senderName, maoUserId: s.maoUserId,
    senderType: 'user', messageType: 'text', imageKey: null, fileKey: null, fileName: null,
    text: '', mentions: [], isBotMentioned: false, content: {}, rawEvent: {},
    accountId: s.accountId, groupContext: s.groupContext, senderLabel: s.senderLabel,
    quotedContext: s.quotedContext,
    progressCardMessageId: row.cardMessageId,
  };
  return { context, message: payload.message, botId: payload.botId };
}

export class AgentFeishuInboundHandler implements FeishuInboundHandler {
  /** 会话级互斥：序列化 busy 检查 + 执行启动的临界区，防止并发 onMessage/drainNext 竞态。 */
  private readonly mutex = new Map<number, Promise<void>>();
  /** 当前正在执行的会话集合。 */
  private readonly busy = new ImDispatch();
  /** 当前执行的取消标志（与 agentLoop 共享同一对象引用）。 */
  private readonly cancelFlags = new Map<number, CancelFlag>();
  /** 被按钮「立即发送」中断的会话标记，用于卡片文案区分。 */
  private readonly interrupted = new Set<number>();
  /** p2p chat 级互斥：序列化指令判定→指针切换→归属确定的临界区（key = accountId:sender）。 */
  private readonly p2pChatMutex = new Map<string, Promise<void>>();
  /** 同一会话的文件入站下载/落库门闩：后续文字执行前必须等在途文件 ingest 完成。 */
  private readonly fileIngestGates = new Map<number, Promise<unknown>>();
  /** 会话忙碌时暂存的文件引用，合并进下一句文字或在空闲时落库（不单独触发 Agent）。 */
  private readonly pendingAttachments = new Map<number, string[]>();

  constructor(private readonly options: {
    sessionService: FeishuSessionAdapter;
    harnessService: FeishuHarnessService;
    /** 多端同步：用户消息落库后按执行归属用户广播 user_message_saved（未配置时跳过）。 */
    registry?: StreamingWsRegistry;
    /**
     * 流式事件与终态 session_status 的接收用户（会话 owner）。
     * 网页端在上一轮结束后会屏蔽流式事件，直到收到带 executionId 的 RUNNING；
     * 必须发给实际接收流式事件的用户，不能只发给本次触发者。
     */
    resolveStreamUserId?: (sessionId: number) => Promise<number | null>;
    createCancelFlag?: (sessionId: number) => CancelFlag;
    releaseCancelFlag?: (sessionId: number) => void;
    /** 「立即发送」按钮中断当前执行时的回调（如关闭该会话的 shell、置位 AgentLoop 取消标志）。 */
    onInterruptRunning?: (sessionId: number) => void;
    /**
     * 内存中没有正在执行的任务（典型：崩溃恢复尚未/未能挂上 cancel flag，DB 仍为 RUNNING）时，
     * 先把会话落成 CANCELLED 再排空队列，避免飞书「取消/立即发送」空转、任务永久卡住。
     */
    resolveIdleRunning?: (sessionId: number) => Promise<void>;
    /** 图片/文件下载：返回 data URI 与落盘路径；返回 null 表示无媒体或未处理。 */
    downloadMedia?: (context: FeishuInboundContext, workspace: string | null) => Promise<FeishuMediaDownload | null>;
    listenerFactory?: (sessionId: number, context: FeishuInboundContext, executionId: string) => Parameters<FeishuHarnessService['execute']>[2] | Promise<Parameters<FeishuHarnessService['execute']>[2]>;
    onExecutionFinished?: (sessionId: number, context: FeishuInboundContext, executionId: string, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED', failureReason?: string) => Promise<void>;
    createProgressCard?: (context: FeishuInboundContext, sessionId: number) => Promise<FeishuCardProgress | null>;
    // 队列支持
    queueService?: FeishuTaskQueuePort;
    /**
     * 跨通道忙判定：WS/桌面端（含 autoConsume 消费 message_queue）正在执行本会话时，
     * IM 收尾的排空与直接执行都必须让行——两套执行簿记互不可见，不让行会双跑。
     */
    isSessionExecuting?: (sessionId: number) => boolean;
    /**
     * 入站队列排空且会话空闲时，接力消费平台排队消息（message_queue：定时任务/Webhook/插队）。
     * 覆盖「定时任务在会话忙时入队 → 该会话后续只有飞书执行」导致的永久排队。
     */
    onQueuesDrained?: (sessionId: number) => void;
    /** 发送排队交互卡片并返回其 message_id（null=发送失败，降级为文本提示）。 */
    createQueueCard?: (context: FeishuInboundContext, queueId: number, sessionId: number) => Promise<string | null>;
    /** botId 解析（accountId → feishu_bot.id）。 */
    resolveBotId?: (accountId: string) => number;
    /**
     * 渠道控制命令 `/stop`：终止指定会话的进行中执行（与进度卡「取消」同一服务闭包，装配层同喂两处）。
     * 返回 true=已置取消（含崩溃恢复补写终态），false=空闲。未配置时命令回「暂不支持」。
     */
    stopRunning?: (sessionId: number) => Promise<boolean>;
    /** 渠道控制命令 `/tasks`：该用户本渠道最近会话简报（群聊绑定会话已由装配层排除）。 */
    listChannelSessions?: (userId: number, limit: number) => Promise<ChannelSessionBrief[]>;
    /** 群命令 `/stop` 的群级目标查询（只读，不创建；null=本群还没有会话）。 */
    findGroupSession?: (accountId: string, chatId: string) => Promise<{ sessionId: number } | null>;
    /** 私聊多会话控制（未配置时 `---`/引用切换不生效，行为与旧版一致）。 */
    p2pSessionControl?: FeishuP2pSessionControl;
    /** 群 `/new` 新会话控制（未配置时群里 `/new` 按普通消息走现有群逻辑，行为与旧版一致）。 */
    groupSessionControl?: {
      /** 创建（或复用空会话）并把群活跃指针切过去；失败抛错，由调用方回复失败文案。 */
      createGroupSession(accountId: string, context: FeishuInboundContext): Promise<{ sessionId: number; created: boolean }>;
    };
    /** 话题会话控制（未配置时话题消息走现有群逻辑）。 */
    threadSessionControl?: FeishuThreadSessionControl;
    /** 新会话标题生成（未配置时跳过 LLM 命名，保留默认标题）。 */
    titleGenerator?: FeishuTitleGenerator;
    /** 每轮执行前重放机器人/用户偏好配置（技术方案 2026-12-15）：覆盖消息忙碌期间交错入队的模型覆盖。 */
    applyBotConfig?: (sessionId: number, botId: number, executionUserId: number | null) => Promise<void>;
    /** 失败卡重试前只重放用户偏好（无机器人上下文；技术方案 2026-12-15 §6.3）。 */
    applyUserModelPreference?: (sessionId: number, executionUserId: number | null) => Promise<void>;
    /** 文本回复发送：成功返回飞书 message_id（供出站映射），失败返回 null（内部可抛错，由 reply 统一容错）。 */
    onReply?: (context: FeishuInboundContext, text: string, sessionId?: number) => Promise<string | null>;
    /**
     * 终态卡片更新失败时的补发卡片：优先于纯文本兜底，让用户仍能看到渲染后的完整结果。
     * 返回 false 或抛错时退回 onReply 文本（文本是最后兜底，保证结果一定送达）。
     * @param round 进度卡同口径的展示轮次（未知时 undefined，卡片只显示状态行与正文）。
     */
    onReplyCard?: (
      context: FeishuInboundContext, phase: 'COMPLETED' | 'FAILED', text: string,
      sessionId?: number, round?: number,
    ) => Promise<boolean>;
    /** 进度卡在途工具耗时刷新间隔（ms）；缺省用监听器默认值（与 app-config feishu.bot.cardToolTickMs 对齐）。 */
    cardToolTickMs?: number;
    /** 图片/文件 reply 锚点：轮次开始记录触发消息，结束清空（发送侧优先锚定本轮触发消息）。
     *  实现内部吞错，不阻断执行；未配置时跳过（媒体发送回退「最新入站」口径）。 */
    replyAnchor?: {
      begin(sessionId: number, messageId: string | null | undefined): Promise<void>;
      end(sessionId: number): Promise<void>;
    };
    /**
     * 待绑定补投的用户消息落库后登记幂等标记（消息 id 记到待绑定行），恢复巡检据此跳过重复执行。
     * 未配置时跳过；内部吞错，不阻断本轮执行（登记失败最多让恢复多看一次 message）。
     */
    markPendingBindingReplayed?: (state: string, messageId: number) => Promise<void>;
  }) {}

  authorizeDirectMessage(): boolean { return true; }

  /** IM 侧是否正在执行（供 WS autoConsume 的跨通道忙检查；同步、无副作用）。 */
  hasRunningSession(sessionId: number): boolean {
    return this.busy.has(sessionId);
  }

  /** 中断指定会话的当前执行（由卡片动作服务在「立即发送」时调用）。返回是否命中本 handler 的执行。 */
  interrupt(sessionId: number): boolean {
    const flag = this.cancelFlags.get(sessionId);
    if (flag != null) {
      flag.set(true);
      this.interrupted.add(sessionId);
    }
    // 崩溃恢复续跑走 AgentLoop flag，不在本 handler 的 cancelFlags 里；shell / AgentLoop 取消仍要发。
    this.options.onInterruptRunning?.(sessionId);
    return flag != null;
  }

  /**
   * 进度卡「取消任务」：只置取消标志，不写 interrupted 标记——
   * interrupted 语义是「被下一条指令插队中断」，用户主动取消应显示「任务已取消」。
   */
  cancel(sessionId: number): boolean {
    const flag = this.cancelFlags.get(sessionId);
    if (flag != null) flag.set(true);
    this.options.onInterruptRunning?.(sessionId);
    return flag != null;
  }

  /**
   * 失败卡「重试」：与桌面端同语义——清理未完成尾巴，基于会话历史续跑（不插入新用户消息）。
   * 仅 await 完成「取卡 → 置 busy → 起跑」，实际 execute 后台续跑——飞书卡片回调须在数秒内返回 RUNNING 卡。
   * @param createProgress 为点击的那张失败卡创建可续更的 progress 闭包（PATCH 原卡片）。
   */
  async retryExecution(
    sessionId: number,
    createProgress: () => Promise<FeishuCardProgress | null>,
  ): Promise<{ ok: true } | { ok: false; reason: 'BUSY' | 'NOT_FAILED' | 'NO_PROGRESS' }> {
    if (this.busy.has(sessionId)) return { ok: false, reason: 'BUSY' };
    const phase = await this.options.sessionService.getPhase?.(sessionId).catch(() => null);
    if (phase != null && phase !== 'FAILED') return { ok: false, reason: 'NOT_FAILED' };
    let outcome: { ok: true } | { ok: false; reason: 'BUSY' | 'NOT_FAILED' | 'NO_PROGRESS' } = { ok: false, reason: 'BUSY' };
    await this.withLock(sessionId, async () => {
      if (await this.isBusyOrRecovering(sessionId)) return;
      if (this.options.isSessionExecuting?.(sessionId) === true) return;
      const finish = await this.busy.reserve(sessionId, 'FRESH_USER');
      if (finish == null) return;
      const progress = await Promise.resolve().then(createProgress).catch(() => null);
      if (progress == null) {
        this.interrupted.delete(sessionId);
        await finish();
        outcome = { ok: false, reason: 'NO_PROGRESS' };
        return;
      }
      outcome = { ok: true };
      // 卡片回调不等模型，后台任务持有预约直至终态处理结束。
      void (async () => {
        let phase: ImSettlePhase = 'FAILED';
        try {
          phase = await this.runRetry(sessionId, progress);
        } finally {
          this.interrupted.delete(sessionId);
          await finish(phase);
        }
        if (continuesImQueue(phase)) await this.drainNextIfPending(sessionId);
      })().catch((error) => console.error(`飞书重试后台执行未捕获异常, sessionId=${sessionId}`, error));
    });
    return outcome;
  }

  /** 重试执行主体：不 saveUserMessage / prepareMessage，直接 execute 续跑历史。 */
  private async runRetry(sessionId: number, progress: FeishuCardProgress): Promise<ImSettlePhase> {
    const cancelFlag = this.options.createCancelFlag?.(sessionId) ?? NOOP_CANCEL_FLAG;
    this.cancelFlags.set(sessionId, cancelFlag);
    let executionId = '';
    let cardListener: FeishuCardProgressListener | null = null;
    let outcome: ImSettlePhase = 'FAILED';
    const stubContext = {
      accountId: '0', chatType: 'unknown', chatId: null, senderId: null, senderUnionId: null,
      messageId: null, senderType: 'user', messageType: 'text', text: '', mentions: [],
      isBotMentioned: false, content: {}, rawEvent: {}, eventId: null,
    } as unknown as FeishuInboundContext;
    try {
      await this.options.sessionService.cleanupIncompleteTail?.(sessionId);
      await this.options.sessionService.updatePhase?.(sessionId, 'RUNNING');
      let roundOffset = 0;
      try {
        roundOffset = countCompletedAgentRounds(await this.options.sessionService.getMessages?.(sessionId));
      } catch {
        roundOffset = 0;
      }
      cardListener = new FeishuCardProgressListener(progress, roundOffset, this.options.cardToolTickMs);
      // 立刻把原失败卡刷成执行中，避免用户点击后卡片仍停留在失败态。
      try {
        await progress.update('RUNNING', roundOffset, '正在重试，请稍候…', []);
      } catch (error) {
        console.warn(`飞书重试进度卡片首次 PATCH 失败, sessionId=${sessionId}: ${errorText(error)}`);
      }
      executionId = randomUUID();
      await this.broadcastRunning(sessionId, executionId, null);
      const listener = await this.options.listenerFactory?.(sessionId, stubContext, executionId)
        ?? new NoopAgentEventListener();
      // 重试续跑同一次执行（技术方案 2026-11-04 §5.2）：按持久化的运行身份恢复；读取失败回落 owner。
      let retryRuntimeUserId: number | null = null;
      try {
        retryRuntimeUserId = (await this.options.sessionService.getLastRuntimeUserId?.(sessionId)) ?? null;
      } catch (e) {
        // 读取失败回落 owner（与崩溃恢复同源语义），但留痕：否则「身份漂移」在故障时静默复现。
        console.warn(`飞书重试读取运行身份失败，回落 owner, sessionId=${sessionId}: ${errorText(e)}`);
      }
      try {
        await this.options.applyUserModelPreference?.(sessionId, retryRuntimeUserId);
      } catch (error) {
        // 偏好只是辅助信息，写回失败不应阻断重试执行。
        console.warn(`飞书重试应用用户模型偏好失败, sessionId=${sessionId}: ${errorText(error)}`);
      }
      this.busy.started(sessionId);
      await this.options.harnessService.execute(
        sessionId, null,
        CompositeAgentEventListener.of(listener, cardListener),
        cancelFlag,
        retryRuntimeUserId,
      );
      if (cancelFlag.get()) {
        if (await this.isDeployResuming(sessionId)) return 'RELEASED';
        const wasInterrupted = this.interrupted.has(sessionId);
        await this.options.sessionService.cleanupIncompleteTail?.(sessionId);
        await cardListener.cancel(wasInterrupted);
        await this.options.onExecutionFinished?.(sessionId, stubContext, executionId, 'CANCELLED');
        outcome = 'CANCELLED';
        return outcome;
      }
      await this.options.onExecutionFinished?.(sessionId, stubContext, executionId, 'COMPLETED');
      const reply = await this.options.sessionService.getLatestAssistantReplyWithId(sessionId);
      const cardUpdated = await cardListener.complete(reply.text, reply.messageId ?? undefined);
      if (cardUpdated === false && reply.text != null && reply.text !== '') {
        await this.replyTerminalFallback(stubContext, reply.text, 'COMPLETED', sessionId, cardListener.currentRound).catch(() => undefined);
      }
      outcome = 'COMPLETED';
      return outcome;
    } catch (error) {
      console.error(`飞书重试执行失败, sessionId=${sessionId}`, error);
      await this.options.sessionService.cleanupIncompleteTail?.(sessionId);
      const failText = feishuFailureText(error);
      const cardUpdated = await cardListener?.fail(failText);
      await this.options.onExecutionFinished?.(sessionId, stubContext, executionId, 'FAILED', failText);
      if ((cardListener == null || cardUpdated === false) && failText !== '') {
        await this.replyTerminalFallback(stubContext, failText, 'FAILED', sessionId, cardListener?.currentRound).catch(() => undefined);
      }
      outcome = 'FAILED';
      return outcome;
    } finally {
      this.removeCancelFlag(sessionId, cancelFlag);
    }
  }

  /**
   * M-6：插队按钮的「中断 + 接力」原子路径。
   * - 命中当前执行：置取消标志，并在下一条消息/队列接力时机由 onExecutionFinished/onMessage 驱动；
   * - 未命中（会话已空闲或仅 DB 残留 RUNNING）：先 resolveIdleRunning 落 CANCELLED，再排空，
   *   避免重启后飞书「立即发送」空转、排队消息永久滞留。
   */
  interruptAndDrain(sessionId: number): void {
    const hitInbound = this.interrupt(sessionId);
    if (hitInbound) {
      void this.drainNextIfPending(sessionId).catch((error) => {
        console.error(`飞书插队后排空异常, sessionId=${sessionId}`, error);
      });
      return;
    }
    const resolveIdle = this.options.resolveIdleRunning;
    if (resolveIdle == null) {
      void this.drainNextIfPending(sessionId).catch((error) => {
        console.error(`飞书插队后排空异常, sessionId=${sessionId}`, error);
      });
      return;
    }
    void resolveIdle(sessionId).then(() => this.drainNextIfPending(sessionId)).catch((error) => {
      console.error(`飞书插队后排空异常, sessionId=${sessionId}`, error);
    });
  }

  async onMessage(context: FeishuInboundContext): Promise<FeishuReply | null> {
    if (context.chatType === 'p2p' && this.options.p2pSessionControl != null) {
      return this.onP2pMessage(context);
    }
    return this.onGroupMessage(context);
  }

  /**
   * p2p 入站：chat 级锁内完成「指令判定 → 指针切换/新建 → 会话归属确定 + 映射记录」，
   * 保证同一用户的消息按到达顺序归属（并发下不会出现后发消息读到旧指针）。
   * 执行/入队在锁外按 sessionId 粒度互斥，旧会话执行不阻塞新会话消息（允许并行）。
   */
  private async onP2pMessage(context: FeishuInboundContext): Promise<FeishuReply | null> {
    const outcome = await this.withP2pChatLock(context, async () => {
      const resolved = await this.resolveP2pInbound(context);
      // 纯附件入站放在 chat 锁内：下一句文字的归属判定会等到下载/落库完成，避免未带附件就开跑。
      if (!resolved.intercepted && resolved.session != null && isInboundAttachmentOnly(context)) {
        await this.ingestFileWithoutExecute(resolved.session, context);
        return { ...resolved, intercepted: true };
      }
      return resolved;
    });
    if (outcome.confirm != null) {
      await this.reply(context, outcome.confirm.text, outcome.confirm.sessionId ?? undefined);
    }
    if (outcome.intercepted) return null;
    return this.executeWithSession(outcome.session!, context);
  }

  /** p2p 临界区：只做 DB 决策与映射记录，网络发送（确认文案）由调用方在锁外执行。 */
  private async resolveP2pInbound(context: FeishuInboundContext): Promise<{
    intercepted: boolean;
    confirm?: { text: string; sessionId: number | null };
    session?: { id: number; workspace?: string | null; executionUserId?: number | null };
  }> {
    const control = this.options.p2pSessionControl!;
    const accountId = context.accountId;
    const command = parseChannelCommand(context.text);
    // 1) `---` / `/new` 新建会话：创建新 session + 指针切换 + 拦截本消息（不入会话消息流）。
    //    `/new` 是 `---` 的等价别名（技术方案 2026-11-22 D8 对齐三渠道肌肉记忆）。
    if (isNewSessionCommand(context.text) || command.kind === 'NEW') {
      try {
        const created = await control.createSession(accountId, context);
        await control.recordMessageMapping(accountId, context.messageId, created.id, 'IN');
        return { intercepted: true, confirm: { text: NEW_SESSION_CONFIRM_TEXT, sessionId: created.id } };
      } catch (error) {
        console.error(`飞书私聊新建会话失败, accountId=${accountId}, messageId=${context.messageId}`, error);
        return { intercepted: true, confirm: { text: NEW_SESSION_FAILED_TEXT, sessionId: null } };
      }
    }
    // 1.5) 渠道控制命令（/stop /tasks /tasks <n> /help）：命中即拦截，不进会话消息流、不触发 Agent。
    //      命令埠未配置（测试直调 / 旧装配）时回「暂不支持」，不让命令文本落进 Agent。
    if (command.kind === 'STOP') {
      const stopRunning = this.options.stopRunning;
      if (stopRunning == null) {
        return { intercepted: true, confirm: { text: CHANNEL_COMMAND_UNSUPPORTED_TEXT, sessionId: null } };
      }
      try {
        const active = await control.findActiveSession(accountId, context);
        if (active == null) {
          return { intercepted: true, confirm: { text: STOP_IDLE_TEXT, sessionId: null } };
        }
        const ok = await stopRunning(active.id);
        return { intercepted: true, confirm: { text: ok ? STOP_CONFIRM_TEXT : STOP_IDLE_TEXT, sessionId: null } };
      } catch (error) {
        console.error(`飞书私聊 /stop 处理失败, accountId=${accountId}, messageId=${context.messageId}`, error);
        return { intercepted: true, confirm: { text: CHANNEL_COMMAND_FAILED_TEXT, sessionId: null } };
      }
    }
    if (command.kind === 'TASKS' || command.kind === 'TASKS_SELECT') {
      const listChannelSessions = this.options.listChannelSessions;
      if (listChannelSessions == null) {
        return { intercepted: true, confirm: { text: CHANNEL_COMMAND_UNSUPPORTED_TEXT, sessionId: null } };
      }
      try {
        const briefs = await listChannelSessions(context.maoUserId ?? 0, 5);
        const listText = (): string => (briefs.length === 0 ? TASKS_EMPTY_TEXT : renderChannelSessionList(briefs, isActivePhase));
        if (command.kind === 'TASKS' || command.index > briefs.length) {
          // 裸 /tasks、空列表、越界序号：一律回列表（越界回退是 D8 定案）。
          return { intercepted: true, confirm: { text: listText(), sessionId: null } };
        }
        const target = briefs[command.index - 1]!;
        const active = await control.findActiveSession(accountId, context);
        if (active != null && active.id === target.id) {
          return { intercepted: true, confirm: { text: ALREADY_CURRENT_TEXT, sessionId: active.id } };
        }
        const switched = await control.switchSession(accountId, context, target.id);
        if (switched == null) {
          // 指针行不存在 / 归属拒绝（列表过期间隙目标被删或转移）：回退列表。
          return { intercepted: true, confirm: { text: listText(), sessionId: null } };
        }
        const title = (target.title ?? '').trim() === '' ? '未命名会话' : target.title!;
        return { intercepted: true, confirm: { text: SWITCH_TASKS_CONFIRM_TEXT.replace('{标题}', title), sessionId: switched.id } };
      } catch (error) {
        console.error(`飞书私聊 /tasks 处理失败, accountId=${accountId}, messageId=${context.messageId}`, error);
        return { intercepted: true, confirm: { text: CHANNEL_COMMAND_FAILED_TEXT, sessionId: null } };
      }
    }
    if (command.kind === 'HELP') {
      return { intercepted: true, confirm: { text: CHANNEL_HELP_TEXT, sessionId: null } };
    }
    // 2) 引用切换：parentId 查映射定位归属会话；命中且 ≠ 当前活跃 → 切指针并回复确认；
    //    未命中（历史消息/跨聊天/映射缺失）→ 静默保持当前会话，仅记日志。
    let confirm: { text: string; sessionId: number } | null = null;
    if (context.parentId != null && context.parentId !== '') {
      const targetSessionId = await control.findSessionByMessageId(accountId, context.parentId);
      if (targetSessionId != null) {
        const active = await control.findActiveSession(accountId, context);
        if (active == null) {
          console.warn(`飞书引用切换跳过: 活跃会话不存在, appId=${accountId}, parentId=${context.parentId}, target=${targetSessionId}`);
        } else if (active.id === targetSessionId) {
          // 已在目标会话：静默。
        } else {
          const switched = await control.switchSession(accountId, context, targetSessionId);
          if (switched != null) {
            console.info(`飞书引用切换会话, appId=${accountId}, ${active.id} -> ${targetSessionId}, messageId=${context.messageId}`);
            confirm = { text: SWITCH_SESSION_CONFIRM_TEXT, sessionId: switched.id };
            // 不提前返回：继续走正常路径取会话行（workspace）并记录映射。
          }
        }
      }
    }
    // 3) 正常路径：指针会话（可能已被上面切换）→ 记录入站映射 → 新会话首条消息命名。
    const session = await this.options.sessionService.getOrCreateSession(accountId, context);
    await control.recordMessageMapping(accountId, context.messageId, session.id, 'IN');
    this.scheduleNewSessionTitle(session.id, context);
    return { intercepted: false, ...(confirm != null ? { confirm } : {}), session };
  }

  /**
   * 新会话首条消息命名：LLM 生成短标题（失败由生成方降级本地启发式），经持久化待命名标志应用。
   * 异步执行、不阻塞 Agent：标题在首条消息执行期间更新，进度卡片不依赖标题。
   * 待命名标志门禁保证仅新建会话触发，已命名会话的后续消息不再打 LLM。
   * 标题素材取 composePromptText 的完整消息（群上下文 + 引用 + 用户消息），与 Agent 执行所见一致；
   * 用户消息文本先 trim 再入素材（与重构前直接传 context.text.trim() 的行为一致），
   * 群上下文/引用段的 trim 由 composePromptText 负责。buildMessage 仍用原始 text，Agent 输入不受影响。
   */
  private scheduleNewSessionTitle(sessionId: number, context: FeishuInboundContext): void {
    const control = this.options.p2pSessionControl;
    const finalize = control?.finalizeNewSessionTitle;
    if (control == null || finalize == null) return;
    if ((context.text?.trim() ?? '') === '') return;
    const promptText = composePromptText({ ...context, text: context.text?.trim() ?? '' });
    void (async () => {
      try {
        if (control.isAwaitingFirstMessageTitle != null
          && !(await control.isAwaitingFirstMessageTitle(sessionId))) return;
        const title = await this.options.titleGenerator?.generate(sessionId, promptText);
        if (title == null || title === '') return;
        if (await finalize(sessionId, title)) {
          console.info(`飞书新会话命名, sessionId=${sessionId}, title=${title}`);
        }
      } catch (error) {
        console.warn(`飞书新会话命名失败, sessionId=${sessionId}: ${errorText(error)}`);
      }
    })();
  }

  /** 群聊入站：`/new` 指令分支 + 渠道控制命令（/stop /help）+ 话题分支 + 现有逻辑。话题消息优先路由到话题会话；映射未命中降级走现有群逻辑。 */
  private async onGroupMessage(context: FeishuInboundContext): Promise<FeishuReply | null> {
    // 群 `/new` 指令：不进入会话消息流、不触发 Agent，只切换指针并回复确认。
    // 未装配 groupSessionControl（测试直调/旧调用方）时按普通消息走现有群逻辑。
    if (isGroupNewSessionCommand(context) && this.options.groupSessionControl != null) {
      return this.handleGroupNewSessionCommand(context);
    }
    // 渠道控制命令（/stop /help，技术方案 2026-11-22）：@ 剥名后全等命中即拦截。
    // 话题内（映射已存在免 @ 放行，R8）按正文直判（@ 了机器人也剥名后判定）；
    // 只认 STOP / HELP——/new 话题内维持既有不命中口径，/tasks 不做群聊版（§2.2）。
    const groupCommand = this.groupChannelCommand(context);
    if (groupCommand.kind === 'STOP') {
      return this.handleGroupStopCommand(context);
    }
    if (groupCommand.kind === 'HELP') {
      await this.options.onReply?.(context, GROUP_HELP_TEXT);
      return null;
    }
    // 话题路径：threadId 存在且话题会话控制已配置。
    if (context.threadId != null && this.options.threadSessionControl != null) {
      try {
        const threadSession = await this.options.threadSessionControl.getOrCreateSession(context.accountId, context);
        if (threadSession != null) {
          const session = { id: threadSession.sessionId, workspace: threadSession.workspace ?? null, executionUserId: threadSession.executionUserId ?? context.maoUserId ?? null };
          // 首条消息命名：新建话题会话标记了 awaitingFirstMessageTitle，此处异步生成 LLM 短标题重命名。
          this.scheduleNewSessionTitle(session.id, context);
          return this.executeWithSession(session, context);
        }
        // 映射未命中且非话题根消息（上线前话题的回复）→ 降级走现有群逻辑。
      } catch (error) {
        console.error(`飞书话题会话获取失败, accountId=${context.accountId}, threadId=${context.threadId}`, error);
        // 降级走现有群逻辑。
      }
    }
    // 钉会话：buildGroupContext 当时的活跃指针（跨发送者窗口并发时，onMessage 执行前指针可能被并发的 /new 拨走）。
    // 适配器副作用（机器人热切换/标题补写/executionUserId）由 pinnedSession 保留。
    if (context.pinnedSessionId != null && this.options.sessionService.pinnedSession != null) {
      const session = await this.options.sessionService.pinnedSession(context.accountId, context, context.pinnedSessionId, context.pinnedWorkspace ?? null);
      this.scheduleNewSessionTitle(session.id, context);
      return this.executeWithSession(session, context);
    }
    // 现有逻辑：群级单会话。
    const session = await this.options.sessionService.getOrCreateSession(context.accountId, context);
    // 非指令群消息也调度短标题：/new 新建的会话（待命名标志=1）的首条 @ 在这里拿到 LLM 短标题；
    // 旧会话待命名标志为 0，门禁内直接返回。
    this.scheduleNewSessionTitle(session.id, context);
    return this.executeWithSession(session, context);
  }

  /** 群 `/new` 指令处理：切换已由 processor 在 chat-order 内完成时只回复；未切换时在此完成。
   *  确认/失败文案经 onReply 发出（带返回的 sessionId，便于以后出站映射），本消息不返回 reply。 */
  private async handleGroupNewSessionCommand(context: FeishuInboundContext): Promise<FeishuReply | null> {
    const control = this.options.groupSessionControl!;
    try {
      // groupSessionSwitch：{…}=processor 已切换；null=processor 已尝试但失败（回失败文案，不重试——
      // 重试会落到 chat-order 之外，与上下文读取失去保序）；undefined=处理器未处理，由 handler 自己调。
      let result: { sessionId: number; created: boolean } | null;
      if (context.groupSessionSwitch === undefined) {
        result = await control.createGroupSession(context.accountId, context);
      } else {
        result = context.groupSessionSwitch;
      }
      if (result == null) {
        await this.options.onReply?.(context, NEW_SESSION_FAILED_TEXT);
        return null;
      }
      await this.options.onReply?.(context, GROUP_NEW_SESSION_CONFIRM_TEXT, result.sessionId);
      return null;
    } catch (error) {
      console.error(`飞书群新建会话失败, accountId=${context.accountId}, messageId=${context.messageId}`, error);
      await this.options.onReply?.(context, NEW_SESSION_FAILED_TEXT);
      return null;
    }
  }

  /** 群聊（含话题内）渠道控制命令识别：非群返回 NONE；话题内正文直判（@ 名剥除后判定），普通群走剥名口径。 */
  private groupChannelCommand(context: FeishuInboundContext): ChannelCommand {
    if (context.chatType !== 'group') return { kind: 'NONE' };
    if (context.threadId != null && context.threadId !== '') {
      return parseChannelCommand(stripFeishuMentionNames(context.text ?? '', context.botMentionNames));
    }
    const text = groupCommandTextOf(context);
    return text == null ? { kind: 'NONE' } : parseChannelCommand(text);
  }

  /**
   * 群命令 `/stop`（技术方案 2026-11-22 D7/D11）：目标按话题优先——话题映射命中停话题会话，
   * 未命中落回群级指针；两者都没有回「本群还没有会话。」。不校验触发成员（群会话是共享决策面）。
   */
  private async handleGroupStopCommand(context: FeishuInboundContext): Promise<FeishuReply | null> {
    const stopRunning = this.options.stopRunning;
    if (stopRunning == null) {
      await this.options.onReply?.(context, CHANNEL_COMMAND_UNSUPPORTED_TEXT);
      return null;
    }
    try {
      let target: number | null = null;
      if (context.threadId != null && context.threadId !== '') {
        const threadSession = await this.options.threadSessionControl?.findSession?.(context.accountId, context) ?? null;
        target = threadSession?.sessionId ?? null;
      }
      if (target == null && context.chatId != null) {
        const conversation = await this.options.findGroupSession?.(context.accountId, context.chatId) ?? null;
        target = conversation?.sessionId ?? null;
      }
      if (target == null) {
        await this.options.onReply?.(context, GROUP_NO_SESSION_TEXT);
        return null;
      }
      const ok = await stopRunning(target);
      await this.options.onReply?.(context, ok ? STOP_CONFIRM_TEXT : STOP_IDLE_TEXT);
    } catch (error) {
      console.error(`飞书群 /stop 处理失败, accountId=${context.accountId}, chatId=${context.chatId}`, error);
      await this.options.onReply?.(context, CHANNEL_COMMAND_FAILED_TEXT);
    }
    return null;
  }

  /** 共享执行路径：buildMessage → busy 检查/入队/执行（按 sessionId 粒度互斥）。 */
  private async executeWithSession(
    session: { id: number; workspace?: string | null; executionUserId?: number | null },
    context: FeishuInboundContext,
  ): Promise<FeishuReply | null> {
    const sessionId = session.id;
    if (isInboundAttachmentOnly(context)) {
      await this.ingestFileWithoutExecute(session, context);
      return null;
    }
    await this.awaitFileIngest(sessionId);
    // 已经判忙持久化的消息重投时不能重新获得首次准入。
    if (sessionDispatch() && context.messageId && await this.options.queueService?.hasMessage?.(
      this.options.resolveBotId?.(context.accountId) ?? Number(context.accountId), context.messageId,
    )) return null;
    const message = await this.buildMessage(context, session.workspace ?? null);

    // 忙时立即入队（不等待锁）：同一会话执行中（含崩溃恢复中的 RUNNING/RESUMING），
    // 新消息直接排队并返回，避免持有 inbound claim 阻塞或与恢复任务并发执行。
    if (await this.isBusyOrRecovering(sessionId)) {
      await this.enqueueMessage(sessionId, context, message, session);
      return null;
    }
    // 空闲路径：加锁 + 双重校验后执行；执行期间持有锁，保证 claim 语义与消息保序。
    let executed = false;
    let phase: ImSettlePhase = 'FAILED';
    await this.withLock(sessionId, async () => {
      if (await this.isBusyOrRecovering(sessionId)) {
        await this.enqueueMessage(sessionId, context, message, session);
        return;
      }
      // 与 reserve 同一同步段复检 WS 占位：两套簿记的「检查-占位」必须是原子的，
      // 否则 WS 恰在 isBusyOrRecovering 的 await 期间占位时会双跑。
      if (this.options.isSessionExecuting?.(sessionId) === true) {
        await this.enqueueMessage(sessionId, context, message, session);
        return;
      }
      const finish = await this.busy.reserve(sessionId, 'FRESH_USER');
      if (finish == null) {
        await this.enqueueMessage(sessionId, context, message, session);
        return;
      }
      try {
        executed = true;
        phase = await this.executeDirect(sessionId, context, message, session);
      } finally {
        this.interrupted.delete(sessionId);
        await finish(phase);
      }
    });
    // 本消息执行结束（或入队后队列需推进）时，先把忙碌期间收到的文件落库，再接力消费队列；
    // 上一任务 FAILED 时不再自动消费下一条（延续失败上下文执行会产生不可信结果），
    // 但附件落库与上一轮成败无关，FAILED 也必须落，否则用户发的文件只留在内存里、
    // 后续提问在会话历史中看不到文件路径。
    if (executed) {
      void this.flushAttachmentsAndDrain(sessionId, session.executionUserId ?? context.maoUserId ?? null, continuesImQueue(phase))
        .catch((error) => {
          console.error(`飞书队列消费接力异常, sessionId=${sessionId}`, error);
        });
    }
    return null;
  }

  /** 供 CrashRecoveryRunner 恢复后接力消费：检查是否有排队消息待执行。 */
  async drainNextIfPending(sessionId: number): Promise<void> {
    void this.flushAttachmentsAndDrain(sessionId, null).catch((error) => {
      console.error(`飞书队列消费异常, sessionId=${sessionId}`, error);
    });
  }

  // ─── 内部：执行路径 ───────────────────────────────────────────────

  private async executeDirect(
    sessionId: number, context: FeishuInboundContext, message: unknown,
    session: { id: number; executionUserId?: number | null },
  ): Promise<ImSettlePhase> {
    const cancelFlag = this.options.createCancelFlag?.(sessionId) ?? NOOP_CANCEL_FLAG;
    this.cancelFlags.set(sessionId, cancelFlag);
    try {
      const result = await this.runExecution(sessionId, context, message, session.executionUserId ?? context.maoUserId ?? null, cancelFlag);
      if (result.deployResume) return 'RELEASED';
      // 回复发送失败不影响执行终态：任务已完成，队列仍应按 result.phase 决策是否接力。
      if (result.text) {
        await this.replyTerminalFallback(context, result.text, result.phase, sessionId, result.round);
      }
      return result.phase;
    } finally {
      this.removeCancelFlag(sessionId, cancelFlag);
    }
  }

  /** drain=false 时只落暂存附件、不接力消费队列（上一轮 FAILED 的收尾路径）。 */
  private async flushAttachmentsAndDrain(sessionId: number, executionUserId: number | null, drain = true): Promise<void> {
    const ingest = this.fileIngestGates.get(sessionId);
    if (ingest != null) await ingest;
    if (drain) {
      await this.drainNext(sessionId, executionUserId);
      return;
    }
    if (!this.hasPendingAttachments(sessionId)) return;
    await this.withLock(sessionId, async () => {
      // 会话又忙起来则留给下一次收尾，与 drainNext 的判定保持一致
      if (await this.isBusyOrRecovering(sessionId)) return;
      if (this.hasPendingAttachments(sessionId)) {
        await this.persistPendingAttachments(sessionId, executionUserId);
      }
    });
  }

  private async drainNext(sessionId: number, executionUserId: number | null = null): Promise<void> {
    const queueService = this.options.queueService;
    // 本次排空链确认「队列为空且会话空闲」时置位：链尾接力消费平台排队消息（message_queue）。
    let drainedIdle = false;
    const phase = await this.withLock(sessionId, async () => {
      if (await this.isBusyOrRecovering(sessionId)) return null;
      // 忙碌期间暂存的文件必须在会话锁内落库，避免与 execute / 下一次 ingest 交错丢附件或插进执行中的消息流。
      if (this.hasPendingAttachments(sessionId)) {
        await this.persistPendingAttachments(sessionId, executionUserId);
      }
      const result = await this.busy.drain(sessionId, queueService,
        () => this.options.isSessionExecuting?.(sessionId) === true,
        async (item) => {
          try { return await this.executeQueued(sessionId, item); }
          finally { this.interrupted.delete(sessionId); }
        });
      if (result !== 'EMPTY') return result;
      drainedIdle = await canRelayImQueue(sessionId);
      return null;
    });
    // 仅当认领到任务且本轮执行未失败时继续接力（队列空则停止，避免无限递归；
    // 失败则停止自动消费下一条，避免基于失败上下文继续执行）。
    if (continuesImQueue(phase)) {
      void this.drainNext(sessionId).catch((error) => {
        console.error(`飞书队列消费接力异常, sessionId=${sessionId}`, error);
      });
    } else if (drainedIdle) {
      // 飞书队列排空且会话空闲：接力消费平台排队消息（定时任务/Webhook/插队），
      // 否则「会话忙时入队、之后只有飞书执行」的消息会永远停在 QUEUED。
      this.relayPlatformQueues(sessionId);
    }
  }

  /** 飞书队列排空且会话空闲：接力消费平台排队消息（message_queue）。失败不外抛。 */
  private relayPlatformQueues(sessionId: number): void {
    try {
      this.options.onQueuesDrained?.(sessionId);
    } catch (e) {
      console.warn(`飞书队列排空后接力消费平台队列失败, sessionId=${sessionId}`, e);
    }
  }

  /** 排空已把本会话标成 RESUMING。停循环即可，不改卡片、不落取消终态。 */
  private isDeployResuming(sessionId: number): Promise<boolean> {
    const read = this.options.sessionService.getPhase;
    if (read == null) return Promise.resolve(false);
    return isDeployResumingPhase(read, sessionId);
  }

  /** 判断会话是否繁忙（内存 busy、WS 侧执行占用、或 DB phase 活跃——口径与 isActivePhase 统一，含崩溃恢复中）。 */
  private async isBusyOrRecovering(sessionId: number): Promise<boolean> {
    if (this.busy.has(sessionId)) return true;
    // WS 侧执行（含 autoConsume 消费 message_queue）占用会话时同样视为忙：
    // 两套执行簿记互不可见，必须靠本检查让 IM 通道让行。
    if (this.options.isSessionExecuting?.(sessionId) === true) return true;
    const phase = this.options.sessionService.getPhase == null
      ? null
      : await this.options.sessionService.getPhase(sessionId).catch(() => null);
    return isActivePhase(phase);
  }

  private async executeQueued(sessionId: number, row: FeishuInboundQueueRow): Promise<ImSettlePhase> {
    const cancelFlag = this.options.createCancelFlag?.(sessionId) ?? NOOP_CANCEL_FLAG;
    this.cancelFlags.set(sessionId, cancelFlag);
    let phase: ImSettlePhase = 'FAILED';
    try {
      // reconstructFromQueue 内 JSON.parse 可能抛错：必须置于 try 内，确保 finally 清理队列行。
      const { context, message } = reconstructFromQueue(row);
      const result = await this.runExecution(sessionId, context, message, row.maoUserId, cancelFlag, row);
      if (result.deployResume) {
        phase = 'RELEASED';
        return phase;
      }
      phase = result.phase;
      // 回复发送失败不影响执行终态：queueRow 仍会清理，且不把执行成功误判为 FAILED 而暂停队列。
      if (result.text) {
        try {
          await this.replyTerminalFallback(context, result.text, result.phase, sessionId, result.round);
        } catch (error) {
          console.error(`飞书队列回复发送失败, queueId=${row.id}`, error);
        }
      }
    } catch (error) {
      console.error(`飞书队列消息执行失败, queueId=${row.id}`, error);
      await this.options.sessionService.cleanupIncompleteTail?.(sessionId);
      phase = 'FAILED';
    } finally {
      this.removeCancelFlag(sessionId, cancelFlag);
      try {
        await this.options.queueService?.complete(row.id, sessionId);
      } catch (error) {
        console.error(`飞书队列行清理失败, queueId=${row.id}`, error);
      }
    }
    return phase;
  }

  /** 标记「消息已由某条队列行消费」的 metadata 键（写入 message.metadata JSON）。 */
  private static readonly QUEUE_METADATA_KEY = 'feishuQueueId';

  /** 共享执行逻辑：进度卡片 → phase 重置 → 保存消息 → prepare → execute → 结果处理。
   *  返回 `{ text, phase }`：text = 待发送的文本回复（null 表示已通过进度卡片呈现，无需再发文本）；
   *  phase = 本次执行的终态，供调用方决定队列是否接力消费（FAILED 时不消费下一条）。
   *  @param queueRow 若为队列消费执行，传入队列行，用于在保存用户消息时写入「消息已被该队列行消费」的标记，
   *                  供启动恢复时判断该消息是否已落库（已落库→删除行由崩溃恢复重放；未落库→复位排队重新消费）。 */
  private async runExecution(
    sessionId: number, context: FeishuInboundContext, message: unknown,
    executionUserId: number | null, cancelFlag: CancelFlag, queueRow?: FeishuInboundQueueRow | null,
  ): Promise<{ text: string | null; phase: 'COMPLETED' | 'CANCELLED' | 'FAILED'; round: number | undefined; deployResume?: boolean }> {
    let executionId = '';
    let cardListener: FeishuCardProgressListener | null = null;
    try {
      if (this.options.applyBotConfig != null) {
        const botId = this.options.resolveBotId?.(context.accountId) ?? Number(context.accountId);
        if (Number.isFinite(botId)) {
          await this.options.applyBotConfig(sessionId, botId, executionUserId);
        }
      }
      // 图片/文件 reply 锚点：本轮开始记录触发消息、finally 清空。两处各自吞错——finally 里直接
      // await 一旦 reject 会顶掉 try 块的原返回值，begin 抛错则会把整轮误标 FAILED（不依赖端口实现自觉吞错）。
      try {
        await this.options.replyAnchor?.begin(sessionId, context.messageId);
      } catch (error) {
        console.warn(`记录飞书触发消息锚点失败, sessionId=${sessionId}: ${errorText(error)}`);
      }
      try {
        const progress = await this.options.createProgressCard?.(context, sessionId) ?? null;
        if (progress != null) cardListener = new FeishuCardProgressListener(progress, 0, this.options.cardToolTickMs);
      } catch (error) {
        console.warn(`飞书进度卡片创建失败，继续执行 Agent: ${errorText(error)}`);
      }
      await this.options.sessionService.updatePhase?.(sessionId, 'RUNNING');
      const metadataParts: Record<string, unknown> = {};
      if (queueRow != null) metadataParts[AgentFeishuInboundHandler.QUEUE_METADATA_KEY] = queueRow.id;
      if (context.pendingBindingState != null && context.pendingBindingState !== '') {
        metadataParts[PENDING_BINDING_STATE_METADATA_KEY] = context.pendingBindingState;
      }
      const metadata = Object.keys(metadataParts).length > 0 ? JSON.stringify(metadataParts) : null;
      const messageForEcho = message;
      const saved = await this.options.sessionService.saveUserMessage(sessionId, message, metadata);
      if (context.pendingBindingState != null && context.pendingBindingState !== '' && typeof saved === 'number') {
        try {
          await this.options.markPendingBindingReplayed?.(context.pendingBindingState, saved);
        } catch (error) {
          console.warn(`飞书记录待绑定补投幂等标记失败, sessionId=${sessionId}: ${errorText(error)}`);
        }
      }
      this.echoUserMessageSaved(sessionId, executionUserId, messageForEcho);
      const eventId = await this.options.harnessService.prepareMessage(sessionId, message);
      executionId = eventId || '';
      // 先于 execute：已打开的网页在上一轮 COMPLETED 后会丢弃流式事件，直到这条 RUNNING。
      await this.broadcastRunning(sessionId, executionId, executionUserId);
      const listener = await this.options.listenerFactory?.(sessionId, context, executionId);
      if (listener == null) throw new Error('Feishu listenerFactory is required to execute a harness session');
      this.busy.started(sessionId);
      await this.options.harnessService.execute(
        sessionId, eventId || null,
        cardListener == null ? listener : CompositeAgentEventListener.of(listener, cardListener),
        cancelFlag,
        executionUserId,
      );
      if (cancelFlag.get()) {
        if (await this.isDeployResuming(sessionId)) {
          return { text: null, phase: 'CANCELLED', round: cardListener?.currentRound, deployResume: true };
        }
        const wasInterrupted = this.interrupted.has(sessionId);
        await this.options.sessionService.cleanupIncompleteTail?.(sessionId);
        await cardListener?.cancel(wasInterrupted);
        await this.options.onExecutionFinished?.(sessionId, context, executionId, 'CANCELLED');
        const text = cardListener == null ? (wasInterrupted ? '任务已被下一条消息中断。' : '任务已取消。') : null;
        return { text, phase: 'CANCELLED', round: cardListener?.currentRound };
      }
      await this.options.onExecutionFinished?.(sessionId, context, executionId, 'COMPLETED');
      const reply = await this.options.sessionService.getLatestAssistantReplyWithId(sessionId);
      const cardUpdated = await cardListener?.complete(reply.text, reply.messageId ?? undefined);
      const replyText = cardListener == null || cardUpdated === false ? reply.text : null;
      return { text: replyText, phase: 'COMPLETED', round: cardListener?.currentRound };
    } catch (error) {
      console.error(`飞书 Agent 执行失败, sessionId=${sessionId}`, error);
      await this.options.sessionService.cleanupIncompleteTail?.(sessionId);
      // 与客户端 ExecutionErrorBanner 一致：透传具体 error.message，便于在会话详情里定位根因。
      const failText = feishuFailureText(error);
      const cardUpdated = await cardListener?.fail(failText);
      await this.options.onExecutionFinished?.(sessionId, context, executionId, 'FAILED', failText);
      const replyText = cardListener == null || cardUpdated === false ? failText : null;
      return { text: replyText, phase: 'FAILED', round: cardListener?.currentRound };
    } finally {
      // 轮次结束清空锚点（CANCELLED / COMPLETED / FAILED 三条路径都经过）：主动推送回到「最新入站」口径。
      try {
        await this.options.replyAnchor?.end(sessionId);
      } catch (error) {
        console.warn(`清除飞书触发消息锚点失败, sessionId=${sessionId}: ${errorText(error)}`);
      }
    }
  }

  // ─── 内部：入队 ───────────────────────────────────────────────────

  private async enqueueMessage(
    sessionId: number, context: FeishuInboundContext, message: unknown,
    session: { id: number; executionUserId?: number | null },
  ): Promise<void> {
    const queueService = this.options.queueService;
    if (queueService == null) {
      // 队列未配置：无法排队，回退为文本提示。
      await this.reply(context, '当前任务正在执行中，请稍后再发消息。', sessionId);
      return;
    }
    const botId = this.options.resolveBotId?.(context.accountId) ?? Number(context.accountId);
    const payload = buildQueuePayload(botId, context, message);
    // 面板展示列：入队时一次算好（web 端读取不再解析 MEDIUMTEXT payload）。
    const viewColumns = buildQueueViewColumns(context, message);
    let queueId: number;
    try {
      queueId = await queueService.enqueue({
        sessionId, botId, messageId: context.messageId ?? `no-id-${Date.now()}-${randomUUID()}`,
        senderOpenId: context.senderId ?? '', maoUserId: session.executionUserId ?? context.maoUserId ?? null, payload,
        summary: viewColumns.summary,
        senderLabel: viewColumns.senderLabel,
        imageCount: viewColumns.imageCount,
        fileCount: viewColumns.fileCount,
      });
    } catch (error) {
      console.error(`飞书消息入队失败, sessionId=${sessionId}`, error);
      await this.reply(context, '当前任务正在执行中，消息排队失败，请稍后重试。', sessionId);
      return;
    }
    try {
      const cardMessageId = await this.options.createQueueCard?.(context, queueId, sessionId) ?? null;
      if (cardMessageId != null) {
        await queueService.setCardMessageId(queueId, cardMessageId);
      } else {
        // 卡片发送失败：降级文本提示。
        await this.reply(context, '当前任务执行中，你的消息已排队等待处理。', sessionId);
      }
    } catch (error) {
      console.error(`飞书排队卡片发送失败, sessionId=${sessionId}, queueId=${queueId}`, error);
      // 卡片失败不影响入队成功，用户至少有文本提示。
      await this.reply(context, '当前任务执行中，你的消息已排队等待处理。', sessionId);
    }
  }

  // ─── 内部：消息构建（不变） ───────────────────────────────────────

  private async buildMessage(context: FeishuInboundContext, workspace: string | null): Promise<string | FeishuContentPart[]> {
    const text = composePromptText(context);
    const media = await this.options.downloadMedia?.(context, workspace) ?? null;
    if (media == null) return text;
    return this.composeContent(text, media, workspace);
  }

  /** 纯文件入站：下载并写入会话（或忙碌时暂存），不 execute / 不入队 / 不发进度卡。 */
  private ingestFileWithoutExecute(
    session: { id: number; workspace?: string | null; executionUserId?: number | null },
    context: FeishuInboundContext,
  ): Promise<void> {
    return this.runFileIngest(session.id, () => this.doIngestFile(session, context));
  }

  private async doIngestFile(
    session: { id: number; workspace?: string | null; executionUserId?: number | null },
    context: FeishuInboundContext,
  ): Promise<void> {
    const sessionId = session.id;
    const media = await this.options.downloadMedia?.(context, session.workspace ?? null)
      ?? { images: [], imagePaths: [], filePaths: [], errors: [] };
    const content = await this.fileAttachmentContent(context, media, session.workspace ?? null);
    if (await this.isBusyOrRecovering(sessionId)) {
      this.stashPendingAttachment(sessionId, content);
      return;
    }
    await this.withLock(sessionId, async () => {
      if (await this.isBusyOrRecovering(sessionId)) {
        this.stashPendingAttachment(sessionId, content);
        return;
      }
      await this.saveAttachmentMessage(sessionId, content, session.executionUserId ?? context.maoUserId ?? null);
    });
  }

  private async fileAttachmentContent(context: FeishuInboundContext, media: FeishuMediaDownload, workspace: string | null): Promise<string> {
    const named = context.fileName?.trim();
    // 单文件消息优先用顶层文件名；多文件消息（post.files）没有单值文件名，按文件清单逐行标注。
    const items = inboundFileItems(context);
    const label = named != null && named !== ''
      ? `[文件:${named}]`
      : items.length > 0
        ? items.map((item) => `[文件:${item.fileName ?? '未知文件'}]`).join('\n')
        : (context.text?.trim() || '[文件]');
    const composed = await this.composeContent(label, media, workspace);
    return typeof composed === 'string' ? composed : label;
  }

  private stashPendingAttachment(sessionId: number, content: string): void {
    const trimmed = content.trim();
    if (trimmed === '') return;
    const existing = this.pendingAttachments.get(sessionId) ?? [];
    existing.push(trimmed);
    this.pendingAttachments.set(sessionId, existing);
  }

  private hasPendingAttachments(sessionId: number): boolean {
    const lines = this.pendingAttachments.get(sessionId);
    return lines != null && lines.length > 0;
  }

  /** 将暂存附件写入会话。调用方必须已持有该 sessionId 的 withLock。 */
  private async persistPendingAttachments(sessionId: number, executionUserId: number | null): Promise<void> {
    const lines = this.pendingAttachments.get(sessionId);
    if (lines == null || lines.length === 0) return;
    this.pendingAttachments.delete(sessionId);
    const content = lines.join('\n');
    await this.saveAttachmentMessage(sessionId, content, executionUserId);
  }

  private async saveAttachmentMessage(sessionId: number, content: string, executionUserId: number | null): Promise<void> {
    if (content.trim() === '') return;
    await this.options.sessionService.saveUserMessage(sessionId, content, null);
    this.echoUserMessageSaved(sessionId, executionUserId, content);
  }

  private runFileIngest<T>(sessionId: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.fileIngestGates.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.fileIngestGates.set(sessionId, queued);
    return previous.then(fn).finally(() => {
      release();
      if (this.fileIngestGates.get(sessionId) === queued) this.fileIngestGates.delete(sessionId);
    });
  }

  private async awaitFileIngest(sessionId: number): Promise<void> {
    const gate = this.fileIngestGates.get(sessionId);
    if (gate != null) await gate;
  }

  /**
   * 通知已连接客户端新一轮执行开始。优先发给会话 owner（与流式事件、终态同一用户），
   * 解析失败时回退到本次执行归属用户。
   */
  private async broadcastRunning(sessionId: number, executionId: string, fallbackUserId: number | null): Promise<void> {
    const registry = this.options.registry;
    if (registry == null || executionId.trim() === '') return;
    let userId = fallbackUserId;
    if (this.options.resolveStreamUserId != null) {
      try {
        const resolved = await this.options.resolveStreamUserId(sessionId);
        if (resolved != null) userId = resolved;
      } catch (error) {
        console.warn(`飞书执行开始广播解析用户失败, sessionId=${sessionId}: ${errorText(error)}`);
      }
    }
    if (userId == null) return;
    registry.send(userId, wsEvent('session_status', sessionId, { phase: 'RUNNING', executionId }));
    registry.send(userId, wsEvent('session_list_update', sessionId, { phase: 'RUNNING' }));
  }

  private echoUserMessageSaved(sessionId: number, executionUserId: number | null, message: unknown): void {
    if (executionUserId == null) return;
    const payload = userMessagePayloadOf(message);
    this.options.registry?.send(executionUserId, wsEvent('user_message_saved', sessionId, {
      messageId: null,
      source: 'feishu',
      tempEventId: '',
      content: payload.content,
      ...(payload.images.length > 0 ? { images: payload.images } : {}),
    }));
  }

  private async composeContent(text: string, media: FeishuMediaDownload, workspace: string | null): Promise<string | FeishuContentPart[]> {
    let body = text;
    if (media.errors.length > 0) {
      const notice = `[以下文件接收失败：${media.errors.join('、')}]`;
      body = body.trim() === '' ? notice : `${body}\n${notice}`;
    }
    if (media.filePaths.length > 0) {
      const refs = media.filePaths.map((path) => `@{${path}}@`).join('\n');
      body = body.trim() === '' ? refs : `${body}\n${refs}`;
    }
    // 图片已 data URI 直传模型，落盘路径仅作提示，供 Agent 后续用工具二次读取（同微信）。
    // 提示用工作区相对路径：工具与 Shell 均按会话工作区解析，绝对路径冗长且无额外信息。
    if (media.imagePaths.length > 0) {
      const hint = `图片已保存到会话工作区：${media.imagePaths.map((path) => toWorkspaceRelative(workspace, path)).join('、')}`;
      body = body.trim() === '' ? hint : `${body}\n${hint}`;
    }
    if (media.images.length === 0) return body;
    const parts: FeishuContentPart[] = [{ type: 'text', text: body.trim() === '' ? '请查看图片' : body }];
    // 入站图片写入前压一次：落盘原图不变，消息内 data URI 控制在 1.2MB 级（技术方案 2026-10-22 §7.1）。
    // 有界并发（2）压缩，避免串行推迟入库、也避免多张大图同时解码顶爆内存。
    const uris = await mapWithConcurrency(
      media.images.filter((uri) => uri != null && uri.trim() !== ''),
      INBOUND_IMAGE_COMPRESS_CONCURRENCY,
      (uri) => PromptImageResizer.compressDataUriForStore(uri),
    );
    for (const url of uris) parts.push({ type: 'image_url', imageUrl: { url } });
    return parts;
  }

  // ─── 内部：互斥 ───────────────────────────────────────────────────

  private async withLock<T>(sessionId: number, fn: () => Promise<T>): Promise<T> {
    const previous = this.mutex.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.mutex.set(sessionId, current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.mutex.get(sessionId) === current) this.mutex.delete(sessionId);
    }
  }

  /** p2p chat 级互斥：同一用户的指令判定与归属确定串行（key 与 p2pChatIdOf 的 union 优先策略一致）。 */
  private async withP2pChatLock<T>(context: FeishuInboundContext, fn: () => Promise<T>): Promise<T> {
    const key = `${context.accountId}:${context.senderUnionId ?? context.senderId ?? ''}`;
    const previous = this.p2pChatMutex.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const queued = previous.then(() => current);
    this.p2pChatMutex.set(key, queued);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.p2pChatMutex.get(key) === queued) this.p2pChatMutex.delete(key);
    }
  }

  /** 统一文本回复：容错发送（失败仅记日志，不影响执行终态）；p2p 出站成功消息记录归属映射。 */
  private async reply(context: FeishuInboundContext, text: string, sessionId?: number): Promise<void> {
    let messageId: string | null = null;
    try {
      messageId = (await this.options.onReply?.(context, text, sessionId)) ?? null;
    } catch (error) {
      console.error(`飞书回复发送失败, sessionId=${sessionId ?? '-'}`, error);
      return;
    }
    if (messageId != null && sessionId != null && context.chatType === 'p2p') {
      await this.options.p2pSessionControl?.recordMessageMapping(context.accountId, messageId, sessionId, 'OUT');
    }
  }

  /**
   * 终态降级回复（进度卡终态更新失败时）：
   * 优先补发一张完成/失败卡片（markdown 正常渲染 + 会话详情按钮），卡片不可用或发送失败再退回纯文本——
   * 纯文本是最后兜底（不渲染 markdown），保证结果一定送达。
   * CANCELLED 不走卡片：取消场景没有富文本结果，文本一行就够。
   */
  private async replyTerminalFallback(
    context: FeishuInboundContext, text: string, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED',
    sessionId?: number, round?: number,
  ): Promise<void> {
    if ((phase === 'COMPLETED' || phase === 'FAILED') && this.options.onReplyCard != null) {
      try {
        if (await this.options.onReplyCard(context, phase, text, sessionId, round)) return;
      } catch (error) {
        console.error(`飞书降级卡片发送失败, 退回文本, sessionId=${sessionId ?? '-'}`, error);
      }
    }
    await this.reply(context, text, sessionId);
  }

  private removeCancelFlag(sessionId: number, cancelFlag: CancelFlag): void {
    if (this.cancelFlags.get(sessionId) === cancelFlag) {
      this.cancelFlags.delete(sessionId);
      this.options.releaseCancelFlag?.(sessionId);
    }
  }
}

/** 失败终态文案：优先透传 Error.message（与客户端对话页一致），无信息时回退固定安抚文案。 */
function feishuFailureText(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message !== '') return message;
  }
  return '抱歉，处理您的消息时出现了错误，请稍后再试。';
}
