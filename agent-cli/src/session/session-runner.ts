import type { AgentVO, CreateSessionRequest, SafeModelVO, SessionVO } from '../rest/types';
import type { RestClient } from '../rest/rest-client';
import type { WsClient } from '../ws/ws-client';
import type { AskAnswer, AskQuestion, TodoItem, WsEvent } from '../ws/event-types';
import { TERMINAL_PHASES } from '../ws/event-types';
import { acceptEvent, isRunningPhase, isTerminalStatus } from '../ws/event-filter';
import { randomUUID } from '../util/uuid';
import { CliError, EXIT } from '../util/exit-codes';
import type { AskHandler, CliEvent, FileChangeRecord, Renderer, RunResult, ToolCallRecord, UsageRecord } from '../render/types';
import type { LocalExecutor } from '../local/executor';

export interface SessionRunnerOptions {
  rest: RestClient;
  ws: WsClient;
  renderer: Renderer;
  printMode: boolean;
  ifRunning: 'wait' | 'cancel' | 'fail';
  onQuestion: 'ask' | 'fail';
  askHandler?: AskHandler;
  maxDurationSec?: number;
  includeToolIo?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  localExecutor?: LocalExecutor;
  localExtras?: () => { localSkills?: unknown[]; agentsMdContent?: string };
  /** 多端审批：服务端 connected 帧声明的 approvalRelay 能力（每次连接重新判定）。 */
  onApprovalRelaySupported?: (supported: boolean) => void;
}

const QUESTION_FAIL_WAIT_MS = 2000;
const CANCEL_WAIT_MS = 5000;
/**
 * WS 没能把消息发出去时的 RunResult.error 文案。runOne 据此区分「发送失败（服务端没收到，
 * 附件可以回填）」与「已送达之后的失败终态（附件不回填）」。
 */
export const SEND_FAILED_ERROR = '发送失败';

export class SessionRunner {
  private sessionId = 0;
  private renderer: Renderer;
  private executionId: string | null = null;
  private seenRunning = false;
  private busyRejectedEid: string | null = null;
  private reconnected = false;
  private currentText = '';
  private lastAssistantText = '';
  /**
   * 本轮 `error` 帧的文案。打印 / JSON 模式原先只从状态推 FAILED、把 error 帧的内容丢掉，
   * 用户只能看到「执行失败」四个字，排障时必须回平台看日志——这里保留原文供 RunResult.error 输出。
   */
  private lastErrorMessage: string | null = null;
  private usage: UsageRecord = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  private toolCalls = new Map<string, ToolCallRecord>();
  private fileChanges: FileChangeRecord[] = [];
  private todos: TodoItem[] = [];
  private lastContext: { estimated?: number; actual?: number } = {};
  private startedAt = 0;
  private terminal: { phase: string } | null = null;
  /** 本轮结束时已通知 TUI 关闭审批模态（每轮只发一次）。 */
  private approvalAbortedEmitted = false;
  private waiters: Array<() => void> = [];
  private asked = new Set<string>();
  private unsub: (() => void) | null = null;
  private durationTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelledByUserFlag = false;
  private timedOutFlag = false;
  private questionFailedFlag = false;
  private approvalFailedFlag = false;
  private session: SessionVO | null = null;
  private snapshotPhase: string | null = null;
  private snapshotWaiters: Array<() => void> = [];
  private busy = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(private readonly opts: SessionRunnerOptions) {
    this.renderer = opts.renderer;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => Date.now());
  }

  /** 交互模式挂载 Ink 后替换渲染链（trace + TUI）。 */
  setRenderer(renderer: Renderer): void {
    this.renderer = renderer;
  }

  getSession(): SessionVO | null {
    return this.session;
  }

  getTodos(): TodoItem[] {
    return this.todos;
  }

  getContext(): { estimated?: number; actual?: number } {
    return this.lastContext;
  }

  isRunning(): boolean {
    return this.busy;
  }

  get questionFailed(): boolean {
    return this.questionFailedFlag;
  }

  get approvalFailed(): boolean {
    return this.approvalFailedFlag;
  }

  get timedOut(): boolean {
    return this.timedOutFlag;
  }

  get cancelledByUser(): boolean {
    return this.cancelledByUserFlag;
  }

  get snapshotIsActive(): boolean {
    return isRunningPhase(this.snapshotPhase ?? this.session?.phase);
  }

  async attach(session: SessionVO): Promise<void> {
    if (session.id == null) throw new CliError('会话缺少 id');
    this.session = session;
    this.sessionId = session.id;
    this.resetRound();
    this.unsub?.();
    this.unsub = this.opts.ws.on((evt) => this.handleWs(evt));
    await this.opts.ws.connect();
    this.opts.ws.subscribe(this.sessionId);
    await this.waitForSnapshot(2000);
  }

  async createAndAttach(req: CreateSessionRequest): Promise<SessionVO> {
    const session = await this.opts.rest.createSession({
      executionMode: 'CLOUD',
      permissionLevel: 'READ_WRITE',
      ...req,
      // CLI 只有一种客户端形态：在默认值与调用方入参之后统一覆写来源（技术方案 D11）。
      source: 'cli',
    });
    await this.attach(session);
    return session;
  }

  async runPrompt(content: string, modelId?: number): Promise<RunResult> {
    if (this.busy) {
      throw new CliError('上一条还在跑。请等待结束或 /cancel。');
    }
    this.busy = true;
    try {
      const wasActive = isRunningPhase(this.snapshotPhase ?? this.session?.phase);
      const activeEid = this.executionId;
      this.resetRound();
      this.timedOutFlag = false;
      this.startedAt = this.now();
      // 等占用方期间不武装 --max-duration：超时不应取消他人执行。
      // 自己的 execution 在 send 成功后再 arm。

      if (wasActive) {
        this.executionId = activeEid;
        this.seenRunning = true;
        await this.handleAlreadyActive(this.snapshotPhase ?? this.session?.phase);
        if (this.cancelledByUserFlag || this.timedOutFlag) {
          return this.buildResult();
        }
      }

      // 服务端可能以 session_already_running 拒收（会话被别的客户端占用）。
      // 此时等占用方结束再重发一次，重试只做一次以免死循环。
      for (let attempt = 0; ; attempt++) {
        this.resetRound();
        this.executionId = randomUUID();
        this.emit({ type: 'session_started', sessionId: this.sessionId, executionId: this.executionId });
        const sent = await this.sendMessage(content, modelId);
        if (!sent) {
          return this.finishWith('FAILED', SEND_FAILED_ERROR);
        }
        this.startedAt = this.now();
        this.armMaxDuration();
        await this.waitUntilSettled();
        this.disarmMaxDuration();
        if (attempt > 0 || this.terminal?.phase !== 'ALREADY_RUNNING' || !this.busyRetryMode()) {
          return this.buildResult();
        }
        await this.awaitBusyRun(this.busyRejectedEid, this.busyRetryMode() === 'cancel');
        if (this.cancelledByUserFlag || this.timedOutFlag) {
          return this.buildResult();
        }
      }
    } finally {
      this.disarmMaxDuration();
      this.busy = false;
    }
  }

  /** 被拒后是否重发：REPL 一律重发；-p 由 --if-running 决定。 */
  private busyRetryMode(): 'wait' | 'cancel' | null {
    if (!this.opts.printMode) return 'wait';
    return this.opts.ifRunning === 'fail' ? null : this.opts.ifRunning;
  }

  /** 盯住占用方的执行直到它落终态（cancel 模式先发取消）。 */
  private async awaitBusyRun(busyEid: string | null, cancelFirst: boolean): Promise<void> {
    this.terminal = null;
    this.executionId = busyEid;
    this.seenRunning = true;
    if (cancelFirst) {
      await this.sendCancel();
      await this.waitUntilSettled(CANCEL_WAIT_MS);
      return;
    }
    await this.waitOccupantWithOptionalTimeout();
  }

  async waitForCurrentRun(): Promise<RunResult> {
    if (this.busy) {
      throw new CliError('当前任务仍在执行，请等待结束或 /cancel');
    }
    this.busy = true;
    try {
      this.startedAt = this.now();
      this.timedOutFlag = false;
      // 等占用方期间不武装 --max-duration：超时只结束本地等待，不 cancel 对方
      //（与 awaitBusyRun 的 waitOccupantWithOptionalTimeout 同一约定）
      this.emit({ type: 'session_started', sessionId: this.sessionId, executionId: this.executionId ?? undefined });
      await this.waitOccupantWithOptionalTimeout();
      return this.buildResult();
    } finally {
      this.disarmMaxDuration();
      this.busy = false;
    }
  }

  async cancel(): Promise<void> {
    this.cancelledByUserFlag = true;
    await this.sendCancel();
  }

  markApprovalDenied(): void {
    this.approvalFailedFlag = true;
    void this.cancel();
  }

  async shutdown(): Promise<void> {
    if (this.durationTimer) {
      clearTimeout(this.durationTimer);
      this.durationTimer = null;
    }
    if (this.sessionId) {
      this.opts.ws.unsubscribe(this.sessionId);
      try {
        await this.opts.rest.markRead(this.sessionId);
      } catch {
        // ignore
      }
    }
    this.unsub?.();
    this.unsub = null;
    if (this.opts.localExecutor) {
      await this.opts.localExecutor.close(this.sessionId || undefined);
    }
    this.opts.ws.close();
  }

  /**
   * 只换会话、不关进程：退订旧会话并把旧会话标记已读，然后挂载新会话。
   * 与 shutdown() 的区别：不断 WS、不关本地执行器、不解除事件监听。
   * 新会话挂载失败时 best-effort 回挂原会话（保留其 todo / context 等数据）；
   * 回挂也失败则解除挂载，由调用方提示退出重开，避免半挂载状态。
   */
  async switchTo(session: SessionVO): Promise<void> {
    if (session.id == null) throw new CliError('会话缺少 id');
    if (this.busy) throw new CliError('当前任务仍在执行。请等待结束或 /cancel 再切换会话。');

    const prev = this.session;
    const prevId = this.sessionId;

    this.disarmMaxDuration();
    // 必须清空：否则 attach 内的 waitForSnapshot 会因旧会话快照立即返回，
    // snapshotIsActive 等判断会继续沿用旧会话的相位。
    this.snapshotPhase = null;

    if (prevId && prevId !== session.id) {
      this.opts.ws.unsubscribe(prevId);
      try {
        await this.opts.rest.markRead(prevId);
      } catch {
        // 切换不因「标记已读」失败而中断
      }
    }

    try {
      await this.attach(session);
    } catch (err) {
      // 回挂原会话：成功后保留原会话的 todo / context（清空放在切换成功之后）。
      let rolledBack = false;
      if (prev?.id != null) {
        try {
          await this.attach(prev);
          rolledBack = true;
        } catch {
          // ignore
        }
      }
      if (!rolledBack) {
        // 草稿态（没有可回挂的原会话）或回挂失败：解除挂载。
        // attach() 会先把 session/sessionId 指向目标再订阅，失败时必须复位，
        // 否则会留下「声称挂在目标上、实际没订阅」的半挂载状态。
        this.session = null;
        this.sessionId = 0;
        this.snapshotPhase = null;
        if (prev?.id != null) {
          throw new CliError(
            `${err instanceof Error ? err.message : String(err)}\n会话已解除挂载，请退出后重开 mao-agent。`,
          );
        }
      }
      throw err;
    }

    // 切换成功后才清会话级聚合数据（失败回挂时保留原会话的 todo / context）。
    this.todos = [];
    this.lastContext = {};
  }

  getSentCancelPayload(): { type: string; sessionId: number } {
    return { type: 'cancel', sessionId: this.sessionId };
  }

  /**
   * 取消是关键控制帧：走可靠发送（断线时先重连再发），
   * 避免裸 send 在断线窗口静默丢弃导致服务端任务跑满全程。
   */
  private async sendCancel(): Promise<void> {
    const sent = await this.opts.ws.sendReliable({ type: 'cancel', sessionId: this.sessionId });
    if (!sent) {
      console.error('[cancel] 取消帧发送失败（连接不可用），任务可能在服务端继续执行');
    }
  }

  private resetRound(): void {
    this.executionId = null;
    this.seenRunning = false;
    this.busyRejectedEid = null;
    this.currentText = '';
    this.lastAssistantText = '';
    this.lastErrorMessage = null;
    this.usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    this.toolCalls.clear();
    this.fileChanges = [];
    this.terminal = null;
    this.approvalAbortedEmitted = false;
    this.cancelledByUserFlag = false;
    this.questionFailedFlag = false;
    this.approvalFailedFlag = false;
    this.asked.clear();
  }

  private disarmMaxDuration(): void {
    if (this.durationTimer) {
      clearTimeout(this.durationTimer);
      this.durationTimer = null;
    }
  }

  private armMaxDuration(): void {
    this.disarmMaxDuration();
    const sec = this.opts.maxDurationSec;
    if (!sec || sec <= 0) return;
    this.durationTimer = setTimeout(() => {
      this.timedOutFlag = true;
      void this.sendCancel().then(() => this.waitCancelThenSettle(CANCEL_WAIT_MS));
    }, sec * 1000);
  }

  /**
   * 等待占用方结束。若设置了 --max-duration，到期只结束本地等待，不向占用方发 cancel。
   */
  private async waitOccupantWithOptionalTimeout(): Promise<void> {
    const sec = this.opts.maxDurationSec;
    if (!sec || sec <= 0) {
      await this.waitUntilSettled();
      return;
    }
    const timer = setTimeout(() => {
      this.timedOutFlag = true;
      this.flushWaiters();
    }, sec * 1000);
    try {
      await this.waitUntilSettled();
    } finally {
      clearTimeout(timer);
    }
  }

  private async sendMessage(content: string, modelId?: number): Promise<boolean> {
    const data: Record<string, unknown> = {
      content,
      eventId: this.executionId,
      images: [],
    };
    if (modelId != null) data.modelId = modelId;
    const extras = this.opts.localExtras?.();
    if (extras?.localSkills && extras.localSkills.length > 0) data.localSkills = extras.localSkills;
    if (extras?.agentsMdContent) data.agentsMdContent = extras.agentsMdContent;
    return this.opts.ws.sendReliable({ type: 'send_message', sessionId: this.sessionId, data });
  }

  private async handleAlreadyActive(phase?: string): Promise<void> {
    if (this.opts.printMode) {
      if (this.opts.ifRunning === 'fail') {
        throw new CliError('该会话仍在执行（--if-running=fail）', EXIT.GENERAL);
      }
      if (this.opts.ifRunning === 'cancel') {
        await this.sendCancel();
        await this.waitUntilSettled(CANCEL_WAIT_MS);
        // 与下方 wait 分支同口径：等待期间用户按了 Ctrl+C（或 --max-duration 超时）时
        // 不能 resetRound——那会把 cancelledByUserFlag 清掉，令 runPrompt:160 的
        // 提前收尾判断被绕过，用户已取消的消息经重试循环照发。
        if (!this.timedOutFlag && !this.cancelledByUserFlag) {
          this.resetRound();
        }
        return;
      }
      await this.waitOccupantWithOptionalTimeout();
      if (!this.timedOutFlag && !this.cancelledByUserFlag) {
        this.resetRound();
      }
      return;
    }
    // REPL：会话忙时消息照常发送；服务端回 session_already_running 后
    // 由 runPrompt 的重试循环等占用执行结束再重发
  }

  private handleWs(evt: WsEvent): void {
    if (evt.type === 'connected') {
      // 多端审批能力位：只看本次连接（旧后端不带 → false → 投票后立即本地放行）
      this.opts.onApprovalRelaySupported?.(evt.data?.approvalRelay === true);
      return;
    }
    if (evt.type === 'pong') return;
    if (evt.sessionId == null && evt.type !== 'error') return;

    // 该事件是服务端对我们 send_message 的拒绝回执，收件人就是发送方本人，
    // 其 data.executionId 指向占用方，不能走按自身 executionId 的过滤。
    // 这里只记录并结束本次等待，重发逻辑放在 runPrompt 主流程里（避免两处并发等同一个 waiters 队列）
    if (evt.type === 'session_already_running' && (evt.sessionId == null || evt.sessionId === this.sessionId)) {
      const busyEid = evt.data?.executionId != null ? String(evt.data.executionId) : undefined;
      this.emit({
        type: 'session_already_running',
        message: String(evt.data?.message ?? '该会话仍在执行'),
        executionId: busyEid,
      });
      this.busyRejectedEid = busyEid ?? null;
      this.terminal = { phase: 'ALREADY_RUNNING' };
      this.flushWaiters();
      return;
    }

    if (!acceptEvent(evt, this.sessionId, this.executionId)) return;

    if (
      evt.type === 'tool_execute'
      || evt.type === 'file_op_request'
      || evt.type === 'file_fetch'
      || evt.type === 'delivery_read'
      || evt.type === 'skill_sync_required'
      || evt.type === 'mcp_sync_required'
      || evt.type === 'tool_approval_resolved'
    ) {
      void this.opts.localExecutor?.handleEvent(evt);
      return;
    }

    if (evt.type === 'session_snapshot') {
      const phase = String(evt.data?.phase ?? '');
      const eid = evt.data?.executionId != null ? String(evt.data.executionId) : null;
      this.snapshotPhase = phase;
      if (this.session) this.session.phase = phase;
      if (eid && !this.executionId && isRunningPhase(phase)) {
        this.executionId = eid;
        this.seenRunning = true;
      }
      // 断线期间错过结果事件时，服务端只会补发终态快照（streaming-ws-handler
      // 「即使任务已结束也必须回传终态」的设计）。终态快照必须与 session_status
      // 一样结算本轮等待，否则打印模式永久挂起、REPL 该轮永远显示「执行中」。
      // executionId 缺省或对不上当前执行时说明不是本轮的终态，不提前结算。
      if (TERMINAL_PHASES.has(phase) && (eid == null || this.executionId == null || eid === this.executionId)) {
        this.terminal = { phase };
        this.flushWaiters();
      }
      const snaps = this.snapshotWaiters.splice(0);
      for (const w of snaps) w();
      return;
    }

    if (evt.type === 'session_status') {
      const phase = String(evt.data?.phase ?? '');
      if (this.session) this.session.phase = phase;
      this.snapshotPhase = phase;
      if (phase === 'RUNNING' || phase === 'WAITING_APPROVAL') this.seenRunning = true;
      this.emit({ type: 'session_status', phase, executionId: evt.data?.executionId != null ? String(evt.data.executionId) : undefined });
      if (isTerminalStatus(evt, this.executionId, this.seenRunning)) {
        this.terminal = { phase };
        this.flushWaiters();
      }
      return;
    }

    this.routeStream(evt);
  }

  private routeStream(evt: WsEvent): void {
    const d = evt.data ?? {};
    switch (evt.type) {
      case 'user_message_saved':
        this.emit({ type: 'user_message_saved', messageId: Number(d.messageId) });
        break;
      case 'content_delta':
        this.currentText += String(d.delta ?? '');
        this.lastAssistantText = this.currentText;
        this.emit({ type: 'content_delta', delta: String(d.delta ?? '') });
        break;
      case 'thinking_start':
        this.emit({ type: 'thinking_start' });
        break;
      case 'thinking_delta':
        this.emit({ type: 'thinking_delta', delta: String(d.delta ?? '') });
        break;
      case 'thinking_end':
        this.emit({ type: 'thinking_end' });
        break;
      case 'tool_call_start': {
        const id = String(d.tool_call_id ?? '');
        const name = String(d.tool_name ?? '');
        const existing = this.toolCalls.get(id);
        const rec: ToolCallRecord = {
          toolCallId: id,
          toolName: name,
          status: 'RUNNING',
          arguments: d.arguments != null ? String(d.arguments) : existing?.arguments,
        };
        this.toolCalls.set(id, rec);
        this.currentText = '';
        this.lastAssistantText = '';
        this.emit({ type: 'tool_call_start', toolCallId: id, toolName: name, arguments: rec.arguments });
        break;
      }
      case 'tool_call_args_delta': {
        const id = String(d.tool_call_id ?? '');
        const rec = this.toolCalls.get(id);
        if (rec) rec.arguments = String(d.arguments ?? rec.arguments ?? '');
        this.emit({ type: 'tool_call_args_delta', toolCallId: id, arguments: String(d.arguments ?? '') });
        break;
      }
      case 'tool_call_result': {
        const id = String(d.tool_call_id ?? '');
        const rec = this.toolCalls.get(id) ?? {
          toolCallId: id,
          toolName: String(d.tool_name ?? ''),
          status: 'SUCCESS',
        };
        rec.status = String(d.status ?? 'SUCCESS');
        rec.result = d.result != null ? String(d.result) : rec.result;
        if (d.tool_name) rec.toolName = String(d.tool_name);
        this.toolCalls.set(id, rec);
        this.emit({
          type: 'tool_call_result',
          toolCallId: id,
          toolName: rec.toolName,
          status: rec.status,
          result: rec.result,
          preview: d.preview != null ? String(d.preview) : undefined,
          summary: d.summary != null ? String(d.summary) : undefined,
        });
        break;
      }
      case 'file_change': {
        const fc: FileChangeRecord = {
          path: String(d.path ?? ''),
          type: String(d.type ?? 'MODIFY'),
          linesAdded: Number(d.lines_added ?? 0),
          linesDeleted: Number(d.lines_deleted ?? 0),
        };
        this.fileChanges.push(fc);
        this.emit({ type: 'file_change', path: fc.path, changeType: fc.type, linesAdded: fc.linesAdded, linesDeleted: fc.linesDeleted });
        break;
      }
      case 'message_end':
        this.usage.promptTokens += Number(d.prompt_tokens ?? 0);
        this.usage.completionTokens += Number(d.completion_tokens ?? 0);
        this.usage.totalTokens += Number(d.total_tokens ?? 0);
        this.emit({
          type: 'message_end',
          promptTokens: Number(d.prompt_tokens ?? 0),
          completionTokens: Number(d.completion_tokens ?? 0),
          totalTokens: Number(d.total_tokens ?? 0),
        });
        break;
      case 'context_window':
        this.lastContext = {
          estimated: d.estimated != null ? Number(d.estimated) : undefined,
          actual: d.actual != null ? Number(d.actual) : undefined,
        };
        this.emit({ type: 'context_window', ...this.lastContext });
        break;
      case 'compaction_start':
        this.emit({
          type: 'compaction_start',
          messageCount: d.messageCount != null ? Number(d.messageCount) : undefined,
          estimatedTokens: d.estimatedTokens != null ? Number(d.estimatedTokens) : undefined,
        });
        break;
      case 'compaction_end':
        this.emit({
          type: 'compaction_end',
          savedTokens: d.savedTokens != null ? Number(d.savedTokens) : undefined,
          durationMs: d.durationMs != null ? Number(d.durationMs) : undefined,
        });
        break;
      case 'progress_note':
        this.emit({
          type: 'progress_note',
          id: d.id != null ? Number(d.id) : null,
          text: String(d.text ?? ''),
          round: d.round != null ? Number(d.round) : 0,
          anchorMsgId: d.anchorMsgId != null ? Number(d.anchorMsgId) : null,
        });
        break;
      case 'llm_waiting':
        this.emit({
          type: 'llm_waiting',
          phase: d.phase != null ? String(d.phase) : undefined,
          elapsedSeconds: d.elapsedSeconds != null ? Number(d.elapsedSeconds) : undefined,
        });
        break;
      case 'llm_retry':
        this.emit({
          type: 'llm_retry',
          reason: d.reason != null ? String(d.reason) : undefined,
          attempt: d.attempt != null ? Number(d.attempt) : undefined,
          maxRetries: d.maxRetries != null ? Number(d.maxRetries) : undefined,
          delaySeconds: d.delaySeconds != null ? Number(d.delaySeconds) : undefined,
        });
        break;
      case 'llm_stream_reset':
        this.currentText = '';
        this.lastAssistantText = '';
        this.emit({ type: 'llm_stream_reset' });
        break;
      case 'ask_user_questions': {
        const requestId = String(d.requestId ?? '');
        if (!requestId || this.asked.has(requestId)) return;
        this.asked.add(requestId);
        const questions = (Array.isArray(d.questions) ? d.questions : []) as AskQuestion[];
        this.emit({ type: 'ask_user_questions', requestId, questions });
        void this.handleQuestions(requestId, questions);
        break;
      }
      case 'ask_user_questions_cancelled':
        this.emit({ type: 'ask_user_questions_cancelled', requestId: String(d.requestId ?? '') });
        break;
      case 'todo_updated':
        this.todos = (Array.isArray(d.todos) ? d.todos : []) as TodoItem[];
        this.emit({ type: 'todo_updated', todos: this.todos });
        break;
      case 'activity':
        this.emit({ type: 'activity', summary: d.summary != null ? String(d.summary) : undefined, status: d.status != null ? String(d.status) : undefined });
        break;
      case 'error':
        // 文案必须留到 buildResult：打印 / JSON 模式只看终态 status 会把错误原因整个丢掉。
        this.lastErrorMessage = String(d.message ?? 'Agent 执行异常');
        this.emit({ type: 'error', message: this.lastErrorMessage });
        this.terminal = { phase: 'FAILED' };
        this.flushWaiters();
        break;
      case 'side_session_created':
        this.emit({
          type: 'side_session_created',
          sideSessionId: Number(d.sideSessionId),
          title: d.title != null ? String(d.title) : undefined,
        });
        break;
      case 'subagent_session_created':
        this.emit({
          type: 'subagent_session_created',
          childSessionId: Number(d.childSessionId),
          title: d.title != null ? String(d.title) : undefined,
        });
        break;
      default:
        break;
    }
  }

  private async handleQuestions(requestId: string, questions: AskQuestion[]): Promise<void> {
    if (this.opts.onQuestion === 'fail' || !this.opts.askHandler) {
      this.questionFailedFlag = true;
      await this.sendCancel();
      await this.waitCancelThenSettle(QUESTION_FAIL_WAIT_MS);
      return;
    }
    const answers = await this.opts.askHandler(requestId, questions);
    if (answers === 'cancelled') {
      // 服务端已取消问答：静默收尾，不置 questionFailedFlag、不发 cancel/result
      return;
    }
    if (answers === 'fail') {
      this.questionFailedFlag = true;
      await this.sendCancel();
      await this.waitCancelThenSettle(QUESTION_FAIL_WAIT_MS);
      return;
    }
    await this.opts.ws.sendReliable({
      type: 'ask_user_questions_result',
      sessionId: this.sessionId,
      data: { requestId, answers },
    });
  }

  markReconnected(): void {
    this.reconnected = true;
    this.emit({ type: 'reconnected' });
  }

  private emit(evt: CliEvent): void {
    this.renderer.onEvent(evt);
  }

  private waitUntilSettled(timeoutMs?: number): Promise<void> {
    if (this.terminal) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        if (timer) clearTimeout(timer);
        resolve();
      };
      this.waiters.push(done);
      const timer = timeoutMs
        ? setTimeout(() => {
            if (!this.terminal) this.terminal = { phase: this.timedOutFlag ? 'CANCELLED' : 'FAILED' };
            this.flushWaiters();
          }, timeoutMs)
        : null;
    });
  }

  private async waitCancelThenSettle(timeoutMs: number): Promise<void> {
    if (!this.terminal) await this.waitUntilSettled(timeoutMs);
    if (!this.terminal) {
      this.terminal = { phase: 'CANCELLED' };
      this.flushWaiters();
    }
  }

  private flushWaiters(): void {
    const list = this.waiters.splice(0);
    for (const w of list) w();
    // 本轮已结束：审批模态不能继续挂着（多端审批 §4.5-7）；只在终态时发一次
    if (this.terminal != null && !this.approvalAbortedEmitted) {
      this.approvalAbortedEmitted = true;
      this.emit({ type: 'approval_aborted' });
    }
  }

  private waitForSnapshot(timeoutMs: number): Promise<void> {
    if (this.snapshotPhase != null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.snapshotWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private finishWith(phase: string, error?: string): RunResult {
    this.terminal = { phase };
    this.flushWaiters();
    const result = this.buildResult();
    if (error) result.error = error;
    return result;
  }

  private buildResult(): RunResult {
    let status = this.terminal?.phase ?? 'FAILED';
    if (this.approvalFailedFlag) status = 'CANCELLED';
    else if (this.questionFailedFlag) status = 'CANCELLED';
    else if (this.timedOutFlag) status = 'CANCELLED';
    else if (this.cancelledByUserFlag && status !== 'COMPLETED') status = 'CANCELLED';
    const result: RunResult = {
      type: 'result',
      sessionId: this.sessionId,
      executionId: this.executionId ?? '',
      status,
      result: this.lastAssistantText,
      usage: { ...this.usage },
      toolCalls: [...this.toolCalls.values()].map((t) => {
        const copy: ToolCallRecord = { toolCallId: t.toolCallId, toolName: t.toolName, status: t.status };
        if (this.opts.includeToolIo) {
          copy.arguments = t.arguments;
          copy.result = t.result;
        }
        return copy;
      }),
      fileChanges: [...this.fileChanges],
      durationMs: Math.max(0, this.now() - this.startedAt),
    };
    if (this.reconnected) result.reconnected = true;
    // error 帧兜底：finishWith 的显式 error（发送失败等）在调用处覆盖本字段，语义不变。
    if (this.lastErrorMessage != null) result.error = this.lastErrorMessage;
    this.renderer.finish?.(result);
    return result;
  }
}

export function exitCodeFor(result: RunResult, flags: { questionFailed: boolean; timedOut: boolean; interrupted: boolean; approvalFailed?: boolean }): number {
  if (flags.approvalFailed) return EXIT.APPROVAL;
  if (flags.questionFailed) return EXIT.QUESTION;
  if (flags.timedOut) return EXIT.TIMEOUT;
  if (flags.interrupted || result.status === 'CANCELLED') return EXIT.CANCELLED;
  if (result.status === 'COMPLETED') return EXIT.SUCCESS;
  if (result.status === 'FAILED') return EXIT.FAILED;
  if (result.status === 'ALREADY_RUNNING') return EXIT.GENERAL;
  return EXIT.GENERAL;
}

export async function resolveAgent(rest: RestClient, spec?: string, fallbackId?: number): Promise<AgentVO> {
  const agents = await rest.listAgents(spec && !/^\d+$/.test(spec) ? spec : undefined);
  if (spec) {
    if (/^\d+$/.test(spec)) {
      const byId = agents.find((a) => Number(a.id) === Number(spec));
      if (!byId) {
        const all = spec && /^\d+$/.test(spec) ? await rest.listAgents() : agents;
        const found = all.find((a) => Number(a.id) === Number(spec));
        if (found) return found;
        throw new CliError(`找不到 Agent id=${spec}`);
      }
      return byId;
    }
    const exact = agents.filter((a) => a.name === spec);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) throw new CliError(`多个 Agent 名为「${spec}」，请改用 --agent <id>`);
    throw new CliError(`找不到名为「${spec}」的 Agent`);
  }
  if (fallbackId != null) {
    const byId = (await rest.listAgents()).find((a) => Number(a.id) === fallbackId);
    if (byId) return byId;
  }
  const defaults = (agents.length ? agents : await rest.listAgents()).filter((a) => a.isDefault);
  if (defaults.length === 1) return defaults[0];
  if (defaults.length > 1) throw new CliError('存在多个默认 Agent，请用 --agent 指定');
  throw new CliError('没有默认 Agent，请用 --agent <id|name> 指定');
}

/** 模型显示名/厂商串归一化：库里存在带尾随空格的显示名，用户手输与 Tab 补全都不会带。 */
function normalizeModelKey(raw: string | null | undefined): string {
  return String(raw ?? '').trim();
}

/**
 * 解析 --model / `/model` 的取值。
 *
 * 匹配优先级：纯数字按 id → 显示名 `name`（精确、再大小写不敏感）→ 厂商串 `modelId` 兜底。
 * name 是用户在管理后台看到并输入的那一个，同一 `modelId` 常对应多条配置（不同 key / 网关），
 * 因此两者不能并列比较，否则唯一的显示名会被同厂商的多条配置挤成「多个同名」而无法切换。
 */
export async function resolveModelId(rest: RestClient, spec?: string, fallbackId?: number): Promise<number | undefined> {
  if (!spec && fallbackId == null) return undefined;
  // 显式 id 不查列表、不受客户端可见性限制（技术方案 2026-11-24 D10）：
  // 该模型可能被后台配成某 Agent 的默认模型（服务端会放行），脚本里写死的 id 不应因一次配置报错。
  if (spec && /^\d+$/.test(spec)) return Number(spec);
  const models = await rest.listActiveModels({ clientVisibleOnly: true });
  if (spec) {
    const want = normalizeModelKey(spec);
    const byName = models.filter((m) => normalizeModelKey(m.name) === want);
    const nameHits = byName.length > 0
      ? byName
      : models.filter((m) => normalizeModelKey(m.name).toLowerCase() === want.toLowerCase());
    if (nameHits.length === 1) return nameHits[0].id;
    if (nameHits.length > 1) throw new CliError(`多个模型名为「${spec}」，请改用 --model <id>：${formatModelChoices(nameHits)}`);
    const byModelId = models.filter((m) => normalizeModelKey(m.modelId).toLowerCase() === want.toLowerCase());
    if (byModelId.length === 1) return byModelId[0].id;
    if (byModelId.length > 1) {
      throw new CliError(`「${spec}」是厂商模型串，对应多条模型配置，请改用显示名或 --model <id>：${formatModelChoices(byModelId)}`);
    }
    throw new CliError(`找不到名为「${spec}」的模型`);
  }
  return fallbackId;
}

/** 消歧提示：列出候选的 id 与显示名，用户可直接照抄 id。 */
function formatModelChoices(models: SafeModelVO[]): string {
  return models.map((m) => `${m.id}=${normalizeModelKey(m.name) || m.modelId || '?'}`).join('、');
}

export function pickLatestSession(sessions: SessionVO[]): SessionVO | null {
  const active = sessions.filter((s) => (s.status ?? 'ACTIVE') === 'ACTIVE');
  if (active.length === 0) return null;
  return [...active].sort((a, b) => {
    const ta = Date.parse(a.updatedAt ?? '') || 0;
    const tb = Date.parse(b.updatedAt ?? '') || 0;
    if (tb !== ta) return tb - ta;
    return (b.id ?? 0) - (a.id ?? 0);
  })[0];
}

export type { AskAnswer };
