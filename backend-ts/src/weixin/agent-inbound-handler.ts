import { sessionDispatch, type SessionDispatchCoordinator } from '../session/session-dispatch-coordinator.js';
import { isDeployResumingPhase } from '../harness/core/deploy-interrupt.js';
import type { ContentPart, Message, Session } from '../domain/types.js';
import { isActivePhase } from '../session/session-vo.js';
import { channelAssistantReply } from '../session/util/citation-markers.js';
import type { StreamingWsRegistry } from '../session/ws/streaming-ws-registry.js';
import { userMessagePayloadOf } from '../session/ws/streaming-ws-handler.js';
import { wsEvent } from '../session/ws/ws-event.js';
import { WsStreamingEventListener, type AgentEventListener, type WsListenerDeps } from '../session/ws/ws-streaming-event-listener.js';
import type { WeixinAccountRepository } from './account.repository.js';
import { StorageException, type WeixinFileStorageService } from './file-storage.service.js';
import type { WeixinSessionService } from './session.service.js';
import { bindWeixinSessionPeer } from './session-peer.js';
import { toWorkspaceRelative } from '../common/workspace-path.js';
import { mapWithConcurrency } from '../common/concurrency.js';
import { INBOUND_IMAGE_COMPRESS_CONCURRENCY, PromptImageResizer } from '../harness/tool/prompt-image-resizer.js';
import type { InboundFile, WeixinInboundHandler, WeixinInboundMessageContext, WeixinReply } from './types.js';
import { parseChannelCommand, renderChannelSessionList, type ChannelCommand } from '../common/channel-command.js';
import { errorText } from '../common/errors.js';

const DEFAULT_IMAGE_PROMPT = '请查看这张图片';

// 渠道控制命令文案（技术方案 2026-11-22 §4.6 文案表；中英混合禁用、emoji 禁用）。
const NEW_SESSION_CONFIRM_TEXT = '已开启新会话，后续消息将在新的上下文中处理。';
const CHANNEL_COMMAND_FAILED_TEXT = '命令处理失败，请稍后再试。';
const STOP_CONFIRM_TEXT = '已停止当前任务。';
const STOP_IDLE_TEXT = '当前没有进行中的任务。';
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

export interface WeixinHarnessService {
  prepareMessage(sessionId: number, content: unknown): Promise<string> | string;
  execute(
    sessionId: number,
    eventId: string | null,
    listener: AgentEventListener,
    cancelFlag: { get(): boolean; set(v: boolean): void },
  ): Promise<void>;
}

export interface WeixinHandlerSessionService {
  saveMessage(sessionId: number, role: string, content: unknown, a: null, b: null, c: null, d: number, e: null): Promise<Message>;
  updatePhase(sessionId: number, phase: string): Promise<void>;
  getMessages(sessionId: number): Promise<Message[]>;
  /** 最近一条 ASSISTANT 回复文本（单条查询；未提供时回落 getMessages）。 */
  getLatestAssistantReply?(sessionId: number, fallback: string): Promise<string>;
  cleanupIncompleteTail(sessionId: number): Promise<number>;
  updateContextTokens(sessionId: number, tokens: number): Promise<void>;
  /** 按会话范围回滚单条消息（消息被更新消息取代时清理孤立 USER，可选）。 */
  deleteMessageById?(sessionId: number, messageId: number): Promise<void>;
  getSession?(sessionId: number): Promise<{ phase?: string | null } | null>;
}

const FOREIGN_LOOP_WAIT_MS = 60_000;
/**
 * 桌面收尾先改阶段、再摘旗标，然后才可能排 500ms 的队列自动消费。
 * 旗标消失后还要安静超过这段延迟，才算 finally 已经开始消费或明确放弃。
 */
const FOREIGN_LOOP_QUIET_MS = 800;
/**
 * 忙时纠偏取代等待旧执行交还执行权的窗口（同 V244 信号哨兵「插队纠偏」30 秒口径）。
 * 超时仍未拿到准入槽则放弃打断，回退为「请稍后再发」提示。
 */
const BUSY_INTERRUPT_WAIT_MS = 30_000;
const BUSY_INTERRUPT_POLL_MS = 150;

type CancelFlag = { get(): boolean; set(v: boolean): void };

export interface AgentWeixinInboundHandlerDeps {
  weixinSessionService: WeixinSessionService;
  harnessService: WeixinHarnessService;
  sessionService: WeixinHandlerSessionService;
  accountRepository: WeixinAccountRepository;
  agentLoop: {
    registerCancelFlag(sessionId: number): CancelFlag;
    getCancelFlag?(sessionId: number): CancelFlag | undefined;
    requestCancel?(sessionId: number): void;
    removeCancelFlag?(sessionId: number): void;
  };
  shellSessionManager: { closeByConversation(sessionId: number): void };
  registry: StreamingWsRegistry;
  taskTerminalService: { finishExecution(sessionId: number, userId: number, phase: string, executionId: string, reason?: string): Promise<void> };
  activityService: WsListenerDeps['activityService'];
  activityHeartbeat: { touch(sessionId: number): void };
  sessionTodoMapper: {
    deleteBySessionId(sessionId: number): Promise<void>;
    selectBySessionId(sessionId: number): Promise<Array<{ id?: number; content?: string | null; status?: string | null }>>;
  };
  modelService: { getModel(id: number): Promise<{ supportsVision?: number | null } | null> };
  weixinFileStorageService: WeixinFileStorageService;
  agentExecutor?: (fn: () => Promise<void>) => void;
  /**
   * 本轮执行成功/取消、会话空闲后，接力消费平台排队消息（message_queue：定时任务/Webhook/插队）。
   * 覆盖「定时任务在会话忙时入队 → 该会话后续只有微信执行」导致的永久排队。
   */
  onQueuesDrained?: (sessionId: number) => void;
  /**
   * 跨通道忙判定：WS/桌面端（含 autoConsume 消费 message_queue）正在执行本会话时，
   * 微信入站必须等它收尾（waitForForeignLoop）并在占位前复检——两套执行簿记互不可见。
   */
  isSessionExecuting?: (sessionId: number) => boolean;
  /** 忙时纠偏取代的等待窗口上限（毫秒）；仅测试缩窗用，缺省 30 秒。 */
  busyInterruptWaitMs?: number;
}

export function appendDownloadErrorNotice(body: string | null | undefined, failedNames: string[] | null | undefined): string {
  let sb = '';
  if (body != null && body.trim() !== '') sb += body;
  if (failedNames != null && failedNames.length > 0) {
    if (sb !== '') sb += '\n';
    sb += `[以下文件接收失败：${failedNames.join('、')}]`;
  }
  return sb;
}

export class AgentWeixinInboundHandler implements WeixinInboundHandler {
  static appendDownloadErrorNotice = appendDownloadErrorNotice;

  private readonly cancelFlags = new Map<number, CancelFlag>();
  private readonly generations = new Map<number, number>();
  private readonly sessionLocks = new Map<number, Promise<void>>();
  private readonly agentExecutor: (fn: () => Promise<void>) => void;
  /** 平台队列接力出口：微信装配早于 wsHandler，由装配层在 wsHandler 就绪后 set 注入。 */
  private onQueuesDrained: ((sessionId: number) => void) | null = null;
  /** 跨通道忙判定（WS 侧执行占用）；装配层在 wsHandler 就绪后 set 注入。 */
  private isSessionExecuting: ((sessionId: number) => boolean) | null = null;
  /** 忙时纠偏取代等待窗口（可经 deps 缩窗，测试用）。 */
  private readonly busyInterruptWaitMs: number;
  private stopped = false;

  constructor(private readonly deps: Partial<AgentWeixinInboundHandlerDeps> = {}) {
    this.agentExecutor = deps.agentExecutor ?? ((fn) => { void fn(); });
    this.onQueuesDrained = deps.onQueuesDrained ?? null;
    this.isSessionExecuting = deps.isSessionExecuting ?? null;
    this.busyInterruptWaitMs = deps.busyInterruptWaitMs ?? BUSY_INTERRUPT_WAIT_MS;
  }

  /** 装配层在 wsHandler 就绪后注入平台队列接力出口（微信装配顺序早于 wsHandler）。 */
  setOnQueuesDrained(fn: ((sessionId: number) => void) | null): void {
    this.onQueuesDrained = fn;
  }

  /** 装配层在 wsHandler 就绪后注入跨通道忙判定（会话是否被 WS 侧执行占用）。 */
  setIsSessionExecuting(fn: ((sessionId: number) => boolean) | null): void {
    this.isSessionExecuting = fn;
  }

  /** IM 侧是否正在执行（供 WS 跨通道忙检查；同步、无副作用）。 */
  hasRunningSession(sessionId: number): boolean {
    return this.cancelFlags.has(sessionId);
  }

  shutdown(): void {
    this.stopped = true;
  }

  authorizeDirectMessage(_accountId: string, _fromUserId: string, _text: string): boolean {
    return true;
  }

  async onMessage(context: WeixinInboundMessageContext): Promise<WeixinReply | null> {
    const userId = await this.getUserIdFromAccountId(context.accountId);
    if (userId == null) {
      console.error(`无法获取用户ID, accountId=${context.accountId}`);
      return { text: '抱歉，系统处理出现错误，请稍后再试。' };
    }
    let session: Session;
    try {
      session = await this.deps.weixinSessionService!.getOrCreateWeixinSession(userId) as Session;
    } catch (e) {
      console.error(`获取微信会话失败, userId=${userId}`, e);
      return { text: '抱歉，处理您的消息时出现了错误，请稍后再试。' };
    }
    const sessionId = session.id!;
    const dispatch = sessionDispatch();
    if (!dispatch) bindWeixinSessionPeer(sessionId, context.fromUserId);
    // 渠道控制命令（技术方案 2026-11-22 §4.5）：命中即拦截回复——不 bump generation、不落库、不开新执行，
    // 未命中文本逐字节走原链路（含下方 abortRunningExecution 在内的既有行为完全不变）。
    const command = parseChannelCommand(context.body);
    if (command.kind !== 'NONE') {
      return this.handleChannelCommand(session, userId, command);
    }
    // 准入先行：协调器在场时 tryStart 抢槽，忙则走下方纠偏取代；协调器缺席沿用
    // 「bump generation + 直接打断」的旧路径（runAgent 内的 waitForForeignLoop 负责等待）。
    const generation = dispatch == null ? this.nextGeneration(sessionId) : null;
    if (dispatch == null) this.abortRunningExecution(sessionId, userId);

    const downloadErrors = [...(context.imageDownloadErrors ?? []), ...(context.fileDownloadErrors ?? [])];
    const files = context.files ?? [];
    const storageErrors: string[] = [];
    const saved = this.saveInboundFiles(session.workspace ?? null, files, context.imageFileNames ?? [], storageErrors);
    const savedFilePaths = saved.paths;
    const savedImagePaths = saved.imagePaths;
    const allErrors = [...downloadErrors, ...storageErrors];
    const hasSavedFiles = savedFilePaths.length > 0;
    const hasBody = context.body != null && context.body.trim() !== '';
    const hasImages = context.imageDataUris != null && context.imageDataUris.length > 0;

    if (!hasSavedFiles && !hasBody && !hasImages && allErrors.length > 0) {
      console.warn(`微信入站文件处理失败且无其他内容, sessionId=${sessionId}, errors=${allErrors.join(',')}`);
      return this.replyFileError(sessionId, allErrors, context);
    }
    if (allErrors.length > 0) {
      context.body = appendDownloadErrorNotice(context.body, allErrors);
    }

    const messageContent = await this.buildMessageContent(context, savedFilePaths, savedImagePaths, session.workspace ?? null);
    let runId: string | null | undefined = dispatch == null
      ? undefined
      : await dispatch.tryStart(sessionId, 'FRESH_USER');
    if (dispatch != null && runId === null) {
      // 忙时纠偏取代（changelog 2026/08：连发消息取代语义）：打断在跑执行，等它交还执行权后
      // 重新准入，仅最新一条消息执行并回复。此时尚未 saveMessage，超时拒绝不产生孤立 USER。
      runId = await this.interruptBusyForReplace(sessionId, userId, dispatch);
      if (runId === null) return { text: '当前会话仍在执行，请稍后再发。' };
    }
    const state: { phase: 'RELEASED' | 'COMPLETED' | 'CANCELLED' | 'FAILED' } = { phase: 'RELEASED' };
    try {
      // 拒绝的消息不能覆盖正在运行的会话的微信收件人。
      if (dispatch) bindWeixinSessionPeer(sessionId, context.fromUserId);
      const current = generation ?? this.nextGeneration(sessionId);
      let savedMessage: Message;
      try {
        savedMessage = await this.deps.sessionService!.saveMessage(sessionId, 'USER', messageContent, null, null, null, 0, null);
      } catch (e) {
        console.error(`保存微信用户消息失败, sessionId=${sessionId}`, e);
        return { text: '抱歉，处理您的消息时出现了错误，请稍后再试。' };
      }
      this.deps.registry?.send(userId, wsEvent('user_message_saved', sessionId, this.buildRemoteUserMessageEvent(savedMessage, messageContent)));
      const executionId = await this.deps.harnessService!.prepareMessage(sessionId, messageContent);
      return await new Promise<WeixinReply | null>((resolve, reject) => {
        this.agentExecutor(async () => {
          try {
            resolve(await this.runAgent(session, userId, current, executionId, savedMessage.id ?? null, state));
          } catch (e) { reject(e); }
        });
      });
    } finally {
      if (runId != null) await dispatch!.finish(sessionId, runId, state.phase);
      if ((state.phase === 'COMPLETED' || state.phase === 'CANCELLED') && !this.stopped) {
        try {
          if (!dispatch || await dispatch.canAutoDrain(sessionId)) this.relayPlatformQueues(sessionId);
        } catch (error) { console.warn(`微信接力判定失败, sessionId=${sessionId}`, error); }
      }
    }
  }

  /**
   * 微信渠道控制命令（技术方案 2026-11-22 §4.5）：
   * - STOP：忙判定复用 abortRunningExecution 的双旗标口径；不 bump generation、不打断自己；
   * - NEW：归档旧 + 建新，不 abort（旧会话在跑则并行跑完写回旧会话）；
   * - TASKS / TASKS_SELECT / HELP：同构飞书私聊；切换先 abort 再翻转 status（D5「新会话打断旧执行」）。
   * 命令消息不 saveMessage，自然不进会话消息流。
   */
  private async handleChannelCommand(session: Session, userId: number, command: ChannelCommand): Promise<WeixinReply | null> {
    const sessionId = session.id!;
    try {
      if (command.kind === 'STOP') {
        // 忙判定：双旗标（本 handler + AgentLoop）之外再查 WS/桌面跨通道占位——
        // autoConsume 500ms 启动占位窗内旗标尚未注册，漏查会把执行中的任务误报「空闲」（评审 P2-1）。
        const busy = this.cancelFlags.has(sessionId)
          || this.deps.agentLoop?.getCancelFlag?.(sessionId) != null
          || this.isSessionExecuting?.(sessionId) === true;
        if (!busy) return { text: STOP_IDLE_TEXT };
        this.abortRunningExecution(sessionId, userId);
        return { text: STOP_CONFIRM_TEXT };
      }
      if (command.kind === 'NEW') {
        await this.deps.weixinSessionService!.createNewSession(userId);
        return { text: NEW_SESSION_CONFIRM_TEXT };
      }
      if (command.kind === 'TASKS' || command.kind === 'TASKS_SELECT') {
        const briefs = await this.deps.weixinSessionService!.listRecentSessions(userId, 5);
        const listText = (): string => (briefs.length === 0 ? TASKS_EMPTY_TEXT : renderChannelSessionList(briefs, isActivePhase));
        if (command.kind === 'TASKS' || command.index > briefs.length) {
          // 裸 /tasks、空列表、越界序号：一律回列表（越界回退是 D8 定案）。
          return { text: listText() };
        }
        const target = briefs[command.index - 1]!;
        if (target.id === sessionId) return { text: ALREADY_CURRENT_TEXT };
        // D5：先 abort 当前会话在跑执行，再翻转 status（切换失败罕见；abort 先行与「新消息打断」一致）。
        this.abortRunningExecution(sessionId, userId);
        const switched = await this.deps.weixinSessionService!.switchSession(userId, target.id);
        if (switched.outcome === 'REJECTED') return { text: listText() };
        if (switched.outcome === 'CURRENT') return { text: ALREADY_CURRENT_TEXT };
        const title = (target.title ?? '').trim() === '' ? '未命名会话' : target.title!;
        return { text: SWITCH_TASKS_CONFIRM_TEXT.replace('{标题}', title) };
      }
      return { text: CHANNEL_HELP_TEXT };
    } catch (error) {
      console.error(`微信渠道命令处理失败, userId=${userId}, sessionId=${sessionId}`, error);
      return { text: CHANNEL_COMMAND_FAILED_TEXT };
    }
  }

  /**
   * 忙时纠偏取代（恢复 0.0.4xx 微信连发取代语义，打断口径同 V244 信号哨兵「插队纠偏」）：
   * 置取消旗标打断当前主执行（本渠道上一条、桌面/WS 循环或结果唤醒 run），等执行权交还
   * （协调器槽位释放 + WS 占位清空）后重新准入。被取消的旧执行由其属主 handler 收尾，
   * 结果唤醒已认领的未处理结果由 ledger 重置为 PENDING，收尾后重判重醒不丢失；
   * 后台子代理子任务不在打断范围（同 V244）。每轮迭代重复 abort 以覆盖「打断时旗标尚未
   * 注册」的启动占位窗口；超时仍未拿到槽位则放弃打断，由调用方按忙提示拒绝。
   */
  private async interruptBusyForReplace(
    sessionId: number, userId: number, dispatch: SessionDispatchCoordinator,
  ): Promise<string | null> {
    this.nextGeneration(sessionId);
    const deadline = Date.now() + this.busyInterruptWaitMs;
    while (!this.stopped && Date.now() < deadline) {
      this.abortRunningExecution(sessionId, userId);
      if (!(await dispatch.isReserved(sessionId)) && this.isSessionExecuting?.(sessionId) !== true) {
        const runId = await dispatch.tryStart(sessionId, 'FRESH_USER');
        if (runId !== null) return runId;
        // 槽位刚释放即被其他入口抢占：继续循环对新占用者重新打断（最新一条微信消息仍然取胜）。
      }
      await new Promise((resolve) => setTimeout(resolve, BUSY_INTERRUPT_POLL_MS));
    }
    console.warn(`微信忙时纠偏等待旧执行交还执行权超时, sessionId=${sessionId}`);
    return null;
  }

  private async runAgent(
    session: Session,
    userId: number,
    generation: number,
    executionId: string,
    savedMessageId: number | null,
    state: { phase: 'RELEASED' | 'COMPLETED' | 'CANCELLED' | 'FAILED' },
  ): Promise<WeixinReply | null> {
    const sessionId = session.id!;
    return this.withSessionLock(sessionId, async () => {
      if (this.stopped || !this.isCurrentGeneration(sessionId, generation)) {
        console.info(`微信消息已被更新消息取代, sessionId=${sessionId}, gen=${generation}`);
        // 本条消息已被更新的消息取代且不会被执行：回滚刚落库的 USER 消息，
        // 否则历史中留下没有回复的孤立 USER，持续污染后续 LLM 上下文。
        await this.rollbackSupersededUserMessage(sessionId, savedMessageId);
        return null;
      }
      const released = await this.waitForForeignLoop(sessionId, generation);
      if (this.stopped || !this.isCurrentGeneration(sessionId, generation)) {
        await this.rollbackSupersededUserMessage(sessionId, savedMessageId);
        return null;
      }
      if (!released) {
        console.warn(`微信消息放弃执行：桌面端循环未在等待期内结束, sessionId=${sessionId}`);
        await this.rollbackSupersededUserMessage(sessionId, savedMessageId);
        return { text: '当前会话仍在执行，请稍后再发。' };
      }
      // 同步复检 WS 占位（同飞书/钉钉）：waitForForeignLoop 最后一个 await 之后、注册旗标之前，
      // 关闭「WS 消费刚占位、phase/旗标尚未就绪」的窗口。
      if (this.isSessionExecuting?.(sessionId) === true) {
        await this.rollbackSupersededUserMessage(sessionId, savedMessageId);
        return { text: '当前会话仍在执行，请稍后再发。' };
      }
      const cancelFlag = this.deps.agentLoop!.registerCancelFlag(sessionId);
      this.cancelFlags.set(sessionId, cancelFlag);
      try {
        await this.deps.sessionService!.updatePhase(sessionId, 'RUNNING');
        this.deps.registry?.send(userId, wsEvent('session_status', sessionId, { phase: 'RUNNING', executionId }));
        this.deps.registry?.send(userId, wsEvent('session_list_update', sessionId, { phase: 'RUNNING' }));
        await this.deps.sessionTodoMapper?.deleteBySessionId(sessionId);
        this.deps.registry?.send(userId, wsEvent('todo_updated', sessionId, { todos: [] }));
        const listener = new WsStreamingEventListener(
          {
            registry: this.deps.registry!,
            activityService: this.deps.activityService!,
            activityHeartbeat: this.deps.activityHeartbeat!,
            sessionTodoMapper: this.deps.sessionTodoMapper!,
            sessionService: this.deps.sessionService!,
          },
          sessionId,
          userId,
          executionId,
          await this.resolveSupportsVision(session),
        );
        state.phase = 'FAILED';
        await this.deps.harnessService!.execute(sessionId, null, listener, cancelFlag);
        if (cancelFlag.get() || !this.isCurrentGeneration(sessionId, generation)) {
          if (cancelFlag.get() && this.isCurrentGeneration(sessionId, generation) && await this.isDeployResuming(sessionId)) {
            state.phase = 'RELEASED';
            return null;
          }
          console.info(`微信 Agent 执行已取消, sessionId=${sessionId}, gen=${generation}`);
          await this.finishCancelledSession(sessionId, userId, executionId);
          // 会话已空闲：置接力标记，锁与旗标释放后消费平台排队消息
          // （定时任务/Webhook/插队），否则「会话忙时入队、之后只有微信执行」的消息会永远停在 QUEUED。
          state.phase = 'CANCELLED';
          return null;
        }
        await this.deps.taskTerminalService!.finishExecution(sessionId, userId, 'COMPLETED', executionId);
        state.phase = 'COMPLETED';
        return { text: await this.latestAssistantReplyText(sessionId) };
      } catch (e) {
        if (cancelFlag.get() || !this.isCurrentGeneration(sessionId, generation)) {
          if (cancelFlag.get() && this.isCurrentGeneration(sessionId, generation) && await this.isDeployResuming(sessionId)) {
            state.phase = 'RELEASED';
            return null;
          }
          console.info(`微信 Agent 执行异常但已取消, sessionId=${sessionId}, gen=${generation}`);
          try { await this.finishCancelledSession(sessionId, userId, executionId); } catch { /* ignore */ }
          state.phase = 'CANCELLED';
          return null;
        }
        console.error(`处理微信消息失败, sessionId=${sessionId}`, e);
        try {
          this.deps.registry?.send(userId, wsEvent('error', sessionId, {
            message: e instanceof Error ? e.message : 'Agent 执行异常',
            executionId,
          }));
        } catch { /* ignore */ }
        try {
          await this.deps.taskTerminalService?.finishExecution(
            sessionId, userId, 'FAILED', executionId,
            e instanceof Error ? e.message : 'Agent 执行异常',
          );
        } catch { /* ignore */ }
        return { text: '抱歉，处理您的消息时出现了错误，请稍后再试。' };
      } finally {
        if (this.cancelFlags.get(sessionId) === cancelFlag) {
          this.cancelFlags.delete(sessionId);
        }
        // buildContext 在 AgentLoop.execute 之前抛出时，循环的 finally 不会摘旗标。
        // 只摘仍是本次注册的那一把，避免删掉桌面或自动消费刚换上的新旗标。
        this.releaseOwnLoopFlag(sessionId, cancelFlag);
      }
    });
  }

  private abortRunningExecution(sessionId: number, userId: number): void {
    const local = this.cancelFlags.get(sessionId);
    const loopFlag = this.deps.agentLoop?.getCancelFlag?.(sessionId);
    const flag = local ?? loopFlag;
    if (flag != null) {
      // 忙时纠偏会反复 abort（覆盖旗标未注册的启动窗口）：只在 false→true 的沿上广播一次。
      const firstCancel = !flag.get();
      flag.set(true);
      if (firstCancel) this.deps.registry?.send(userId, wsEvent('session_status', sessionId, { phase: 'CANCELLING' }));
    }
    // 桌面端循环持有的是 AgentLoop 上那把旗标，不在本 handler 的 Map 里。
    // 必须在 registerCancelFlag 换旗之前先置位，否则旧循环看不到取消。
    if (loopFlag != null && loopFlag !== local) loopFlag.set(true);
    this.deps.agentLoop?.requestCancel?.(sessionId);
    try {
      this.deps.shellSessionManager?.closeByConversation(sessionId);
    } catch (e) {
      console.debug(`关闭微信会话 Shell 失败, sessionId=${sessionId}: ${errorText(e)}`);
    }
  }

  /**
   * 桌面端（或其他非本 handler）正在跑同一会话时，先等它退出再注册新旗标。
   * 代理循环从 execute 返回时就会摘掉旗标，阶段改写和 500ms 队列自动消费都在这之后。
   * 所以「Map 里没有旗标」不算退出：阶段仍活跃、读阶段失败、或刚空闲但还没过安静窗口，都不开跑。
   */
  private async waitForForeignLoop(sessionId: number, generation: number): Promise<boolean> {
    const loop = this.deps.agentLoop;
    if (loop?.getCancelFlag == null) return true;
    const own = this.cancelFlags.get(sessionId);
    const foreign = loop.getCancelFlag(sessionId);
    if (foreign === own && foreign != null) return true;
    if (foreign != null) {
      if (sessionDispatch()) return false;
      foreign.set(true);
      loop.requestCancel?.(sessionId);
    }
    const deadline = Date.now() + FOREIGN_LOOP_WAIT_MS;
    let quietSince: number | null = null;
    while (Date.now() < deadline) {
      // 已被更新的微信消息取代（忙时纠偏）：立即让位，不再等外部循环。
      if (this.stopped || !this.isCurrentGeneration(sessionId, generation)) return false;
      const current = loop.getCancelFlag(sessionId);
      const phase = await this.readPhase(sessionId);
      // 仍有别人的旗标、阶段仍活跃、或 WS 侧执行占位（含 autoConsume 的 500ms 启动窗口）：
      // 继续等。读失败不算空闲。
      if ((current != null && current !== own) || phase === 'active' || phase === 'unknown'
        || this.isSessionExecuting?.(sessionId) === true) {
        quietSince = null;
        await new Promise((resolve) => setTimeout(resolve, 50));
        continue;
      }
      if (quietSince == null) quietSince = Date.now();
      if (Date.now() - quietSince >= FOREIGN_LOOP_QUIET_MS) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // 空闲阶段上挂着一把到点还没人摘的旗标，不会再被收尾清掉。留下它的话，后面每条微信都要再空等一轮。
    const stuckPhase = await this.readPhase(sessionId);
    if (stuckPhase === 'idle') this.releaseForeignFlag(sessionId, own);
    return false;
  }

  private releaseOwnLoopFlag(sessionId: number, cancelFlag: CancelFlag): void {
    const loop = this.deps.agentLoop;
    if (loop?.removeCancelFlag == null) return;
    if (loop.getCancelFlag != null && loop.getCancelFlag(sessionId) !== cancelFlag) return;
    loop.removeCancelFlag(sessionId);
  }

  private releaseForeignFlag(sessionId: number, own: CancelFlag | undefined): void {
    const loop = this.deps.agentLoop;
    if (loop?.removeCancelFlag == null || loop.getCancelFlag == null) return;
    const stuck = loop.getCancelFlag(sessionId);
    if (stuck == null || stuck === own) return;
    loop.removeCancelFlag(sessionId);
  }

  private async readPhase(sessionId: number): Promise<'active' | 'idle' | 'unknown'> {
    const sessionService = this.deps.sessionService;
    if (sessionService?.getSession == null) return 'unknown';
    try {
      const session = await sessionService.getSession(sessionId);
      if (session == null) return 'idle';
      return isActivePhase(session.phase) ? 'active' : 'idle';
    } catch {
      return 'unknown';
    }
  }

  private async rollbackSupersededUserMessage(sessionId: number, savedMessageId: number | null): Promise<void> {
    if (savedMessageId == null) return;
    try {
      await this.deps.sessionService?.deleteMessageById?.(sessionId, savedMessageId);
    } catch (e) {
      console.warn(`回滚被取代的微信用户消息失败, sessionId=${sessionId}, messageId=${savedMessageId}`, e);
    }
  }

  /** 本轮执行成功/取消、会话已空闲：接力消费平台排队消息（message_queue）。失败不外抛。 */
  private relayPlatformQueues(sessionId: number): void {
    try {
      this.onQueuesDrained?.(sessionId);
    } catch (e) {
      console.warn(`微信执行收尾后接力消费平台队列失败, sessionId=${sessionId}`, e);
    }
  }

  /** 排空已把本会话标成 RESUMING。只释放调度占用，不落取消终态。 */
  private isDeployResuming(sessionId: number): Promise<boolean> {
    const read = this.deps.sessionService?.getSession;
    if (read == null) return Promise.resolve(false);
    return isDeployResumingPhase(async (id) => (await read(id))?.phase, sessionId);
  }

  private async finishCancelledSession(sessionId: number, userId: number, executionId: string): Promise<void> {
    const deleted = await this.deps.sessionService!.cleanupIncompleteTail(sessionId);
    if (deleted > 0) {
      console.info(`微信会话 ${sessionId}: 取消后清理 ${deleted} 条不完整消息`);
    }
    await this.deps.taskTerminalService!.finishExecution(sessionId, userId, 'CANCELLED', executionId);
  }

  private async resolveSupportsVision(session: Session): Promise<boolean> {
    if (session.modelId == null) return false;
    try {
      const model = await this.deps.modelService!.getModel(session.modelId);
      return model != null && model.supportsVision != null && model.supportsVision === 1;
    } catch {
      return false;
    }
  }

  private buildRemoteUserMessageEvent(saved: Message, messageContent: unknown): Record<string, unknown> {
    const payload = userMessagePayloadOf(messageContent);
    return {
      messageId: saved.id,
      source: 'weixin',
      tempEventId: '',
      content: payload.content,
      ...(payload.images.length > 0 ? { images: payload.images } : {}),
    };
  }

  private nextGeneration(sessionId: number): number {
    const next = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, next);
    return next;
  }

  private isCurrentGeneration(sessionId: number, generation: number): boolean {
    return this.generations.get(sessionId) === generation;
  }

  private async withSessionLock<T>(sessionId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.sessionLocks.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((r) => { release = r; });
    // Map 中存链式 Promise（同 scheduled-task.service / git-write-operation.withRepoLock），
    // 清理时按同一引用比较；若与 current 比较，条件永假导致 Map 条目按 sessionId 泄漏。
    const chained = prev.then(() => current, () => current);
    this.sessionLocks.set(sessionId, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === chained) this.sessionLocks.delete(sessionId);
    }
  }

  async buildMessageContent(context: WeixinInboundMessageContext, filePaths: string[], imagePaths: string[], workspace: string | null): Promise<unknown> {
    const imageDataUris = context.imageDataUris;
    const hasImages = imageDataUris != null && imageDataUris.length > 0;
    const hasFiles = filePaths != null && filePaths.length > 0;
    let text = context.body != null ? context.body.trim() : '';
    if (hasImages) {
      if (text === '' && !hasFiles) text = DEFAULT_IMAGE_PROMPT;
      const parts: ContentPart[] = [];
      const textParts: string[] = [];
      if (text !== '') textParts.push(text);
      if (hasFiles) {
        textParts.push(this.buildMixedText('', filePaths));
      }
      if (imagePaths != null && imagePaths.length > 0) {
        // 落盘路径提示用工作区相对路径：工具与 Shell 均按会话工作区解析，绝对路径冗长且无额外信息。
        textParts.push(`图片已保存到会话工作区：${imagePaths.map((path) => toWorkspaceRelative(workspace, path)).join('、')}`);
      }
      parts.push({ type: 'text', text: textParts.join('\n') });
      await this.appendImageParts(parts, imageDataUris!);
      return parts;
    }
    if (hasFiles) return this.buildFileText(text, filePaths);
    return text;
  }

  private buildFileText(text: string, filePaths: string[]): string {
    let sb = '';
    if (text !== '') sb += `${text}\n`;
    for (const p of filePaths) sb += `@{${p}}@\n`;
    return sb.replace(/\n+$/, '');
  }

  private buildMixedText(text: string, filePaths: string[]): string {
    let sb = '';
    if (text !== '') sb += `${text}\n`;
    for (const p of filePaths) sb += `${p}\n`;
    return sb.replace(/\n+$/, '');
  }

  private async appendImageParts(parts: ContentPart[], imageDataUris: string[]): Promise<void> {
    // 入站图片写入前压一次：落盘原图不变，消息内 data URI 控制在 1.2MB 级（技术方案 2026-10-22 §7.1）。
    // 有界并发（2）压缩，避免串行推迟入库、也避免多张大图同时解码顶爆内存。
    const uris = await mapWithConcurrency(
      imageDataUris.filter((dataUri) => dataUri != null && dataUri.trim() !== ''),
      INBOUND_IMAGE_COMPRESS_CONCURRENCY,
      (dataUri) => PromptImageResizer.compressDataUriForStore(dataUri),
    );
    for (const url of uris) parts.push({ type: 'image_url', imageUrl: { url } });
  }

  private saveInboundFiles(
    workspace: string | null,
    files: InboundFile[],
    imageFileNames: string[],
    storageErrors: string[],
  ): { paths: string[]; imagePaths: string[] } {
    const paths: string[] = [];
    const imagePaths: string[] = [];
    const imageNameSet = new Set(imageFileNames);
    for (const file of files) {
      try {
        const saved = this.deps.weixinFileStorageService!.saveFile(workspace, file.fileName, file.bytes);
        console.info(`微信入站文件已保存, workspace=${workspace}, file=${saved}`);
        paths.push(saved);
        if (imageNameSet.has(file.fileName)) imagePaths.push(saved);
      } catch (e) {
        if (e instanceof StorageException) {
          console.warn(`微信入站文件保存失败, workspace=${workspace}, file=${file.fileName}: ${e.message}`);
          storageErrors.push(`${file.fileName}（${e.message}）`);
        } else {
          throw e;
        }
      }
    }
    return { paths, imagePaths };
  }

  private async replyFileError(
    sessionId: number,
    errorItems: string[],
    context: WeixinInboundMessageContext,
  ): Promise<WeixinReply> {
    const errorText = `文件接收失败：${errorItems.join('、')}，请重试`;
    try {
      await this.deps.sessionService!.saveMessage(
        sessionId, 'USER', this.buildFileMessageText(context.body, context.files),
        null, null, null, 0, null,
      );
      await this.deps.sessionService!.saveMessage(sessionId, 'ASSISTANT', errorText, null, null, null, 0, null);
    } catch (e) {
      console.warn(`记录微信文件处理失败消息失败, sessionId=${sessionId}`, e);
    }
    return { text: errorText };
  }

  private buildFileMessageText(body: string | null | undefined, files: InboundFile[] | null | undefined): string {
    let sb = '';
    if (body != null && body.trim() !== '') sb += body;
    if (files != null && files.length > 0) {
      const names = files.map((f) => f.fileName);
      if (sb !== '') sb += ' ';
      sb += `(文件: ${names.join('、')})`;
    }
    return sb;
  }

  private async getUserIdFromAccountId(accountId: string): Promise<number | null> {
    const account = await this.deps.accountRepository!.findByAccountId(accountId);
    return account?.userId ?? null;
  }

  /** 最近一条 ASSISTANT 回复文本：优先单条查询（长会话不再全量加载），端口未提供时回落 getMessages。 */
  private async latestAssistantReplyText(sessionId: number): Promise<string> {
    const svc = this.deps.sessionService!;
    const fallback = '抱歉，暂时无法生成回复。';
    return svc.getLatestAssistantReply != null
      ? svc.getLatestAssistantReply(sessionId, fallback)
      : this.getLatestAssistantReply(await svc.getMessages(sessionId));
  }

  private getLatestAssistantReply(messages: Message[] | null | undefined): string {
    // 渠道不发桌面来源区，[^n^] 标记原样露出会像没渲染干净的模板变量，统一剥掉
    return channelAssistantReply(messages, '抱歉，暂时无法生成回复。');
  }
}
