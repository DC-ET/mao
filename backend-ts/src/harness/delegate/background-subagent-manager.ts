import type { Db } from '../../db/db.js';
import type { FileChange, RunningSubagentExecutionRow, SubagentExecution } from '../../session/types.js';
import type { AtomicBoolean } from '../atomic-boolean.js';
import type { AgentExecutionContext } from '../core/agent-execution-context.js';
import type { AgentLoop } from '../core/agent-loop.js';
import type { HarnessService } from '../core/harness-service.js';
import type { Session, SessionMapper, SessionService } from '../deps.js';
import { harnessLog } from '../log.js';
import type { LocalToolSessionRegistry } from '../local/local-tool-session-registry.js';
import { normalizeAgentType, type AgentDefinition, type AgentDefinitionRegistry } from './agent-definition-registry.js';
import { SubAgentResultCollector } from './subagent-result-collector.js';
import type { ChildLease } from './subagent-execution-lease.js';
import type { SubagentExecutionMapper } from './subagent-execution.mapper.js';
import type { SubagentInvocationService } from './subagent-invocation.service.js';
import { SubagentResultDeliveryService, type SubagentDeliveryInboxRecorder } from './subagent-result-delivery.service.js';
import { background, current, sameAttempt, type Counts, type Outcome } from './subagent-result-ledger.js';
import type { SubAgentVisibilityService } from './subagent-visibility-service.js';

export const BACKGROUND_SUBAGENT_TOOLS = [
  'spawn_subagent', 'subagent_followup', 'check_subagent', 'cancel_subagent', 'wait_subagents',
] as const;

/** 提问与对外交付仅由父会话发起；TTS 也依赖 send_file。 */
export const SUBAGENT_EXCLUDED_TOOLS = ['ask_user_questions', 'send_image', 'send_file', 'text_to_speech'] as const;
const WAIT_PROGRESS_TICK_MS = 10_000;

export interface BackgroundSpawnResult {
  ok: boolean;
  taskId?: number;
  attemptNo?: number;
  childSessionId?: number;
  error?: string;
}

export interface BackgroundProgress {
  taskId: number;
  childSessionId: number | null;
  agentType: string | null;
  status: string | null;
  totalRounds: number | null;
  totalToolCalls: number | null;
  totalPromptTokens: number | null;
  totalCompletionTokens: number | null;
  recentOutput: string | null;
}

export interface RunningSubagentSummary {
  taskId: number;
  childSessionId: number | null;
  agentType: string | null;
  title: string;
  status: string;
  round: number;
}

export interface BackgroundSubagentManagerDeps {
  definitionRegistry: AgentDefinitionRegistry;
  harnessService: () => HarnessService;
  agentLoop: () => AgentLoop;
  sessionMapper: SessionMapper;
  sessionService: SessionService;
  subagentExecutionMapper: SubagentExecutionMapper;
  subagentInvocationService: SubagentInvocationService;
  localToolSessionRegistry: LocalToolSessionRegistry;
  visibilityService: SubAgentVisibilityService;
  agentExecutor: { submit(fn: () => void | Promise<void>): void };
  fileChangeRepo?: {
    listBySession(sessionId: number): Promise<FileChange[]>;
    insert(change: FileChange): Promise<number>;
  };
  inboxRecorder?: SubagentInboxRecorder | null;
  completionNoticeBroadcaster?: BackgroundCompletionNoticeBroadcaster | null;
  waitProgressNotifier?: ((parentSessionId: number) => void | Promise<void>) | null;
}

export type SubagentInboxRecorder = SubagentDeliveryInboxRecorder;
export interface BackgroundCompletionNoticeBroadcaster {
  broadcastCompletionNotice(
    userId: number | null | undefined,
    event: { sessionId: number; data: Record<string, unknown> },
  ): void;
}

export class BackgroundSubagentManager {
  // 仅用于进度与同机纠偏的清理屏障；计数、等待、结果均以持久化账本为准。
  private readonly runningRefsByTask = new Map<number, {
    context: AgentExecutionContext; collector: SubAgentResultCollector; recoveryToken?: string | null;
  }>();
  private readonly localTasks = new Set<number>();
  private readonly retries = new Map<number, { row: SubagentExecution; lease: ChildLease }>();

  constructor(private readonly deps: BackgroundSubagentManagerDeps) {}

  private get ledger() { return this.deps.subagentExecutionMapper.ledger; }
  setWakeHandler(fn: (sid: number) => void): void { this.ledger.setWakeHandler(fn); }
  counts(sid: number, tx?: Db): Promise<Counts> { return this.ledger.counts(sid, tx); }
  async hasOutstanding(sid: number, tx?: Db): Promise<boolean> {
    const { activeChildren, unhandledResults } = await this.counts(sid, tx);
    return activeChildren > 0 || unhandledResults > 0;
  }
  pendingWake(sid: number, tx?: Db): Promise<boolean> { return this.ledger.pendingWake(sid, tx); }
  listWakeable(): Promise<number[]> { return this.ledger.listWakeable(); }
  markResultsSeen(sid: number, ids: string[]): Promise<void> { return this.ledger.markSeen(sid, ids); }
  listSeenTriggers(sid: number, runId: string) { return this.ledger.listSeenTriggers(sid, runId); }
  finishRun(sid: number, status: Outcome | 'RELEASED', tx?: Db, runId?: string): Promise<void> {
    return this.ledger.finish(sid, status, tx, runId);
  }
  resumeHeld(sid: number, tx?: Db): Promise<void> { return this.ledger.resume(sid, tx); }
  async consumeResults(sid: number | null | undefined): Promise<Record<string, string>> {
    return sid == null ? {} : this.ledger.consume(sid);
  }

  async spawn(sid: number, agentType: string, task: string, callId: string, customTitle?: string | null): Promise<BackgroundSpawnResult> {
    const parent = await this.deps.sessionMapper.selectById(sid);
    if (!parent) return { ok: false, error: `父会话不存在: ${sid}` };
    const type = normalizeAgentType(agentType);
    const definition = this.deps.definitionRegistry.getDefinition(type);
    if (!definition) return { ok: false, error: `未知的子代理类型: ${agentType}` };
    const title = cleanTitle(customTitle) ?? `后台子代理(${type}): ${truncate(task, 40)}`;
    const { child, execution } = await this.deps.subagentInvocationService.createBackground(parent, type, task, title, callId);
    return this.submit(parent, child, execution, definition, () => {
      this.deps.visibilityService.notifySubagentCreated(parent, child, type, task, callId);
    });
  }

  async followup(sid: number, childId: number, task: string, callId: string): Promise<BackgroundSpawnResult & { corrected?: boolean }> {
    const parent = await this.deps.sessionMapper.selectById(sid);
    const previous = await this.deps.subagentExecutionMapper.findByChildSessionId(childId);
    if (!previous || !current(parent, previous) || !previous.agentType || !previous.id
      || previous.runtimeUserId == null || previous.runtimeUserId !== (parent.lastRuntimeUserId ?? parent.userId)) {
      return { ok: false, error: `子代理会话 ${childId} 不属于当前任务，无法追问` };
    }
    const type = normalizeAgentType(previous.agentType);
    const definition = this.deps.definitionRegistry.getDefinition(type);
    if (!definition) return { ok: false, error: `未知的子代理类型: ${type}` };
    const corrected = !isTerminal(previous.status);
    if (corrected && !await this.interrupt(previous)) {
      return { ok: false, error: '纠偏请求已发出，但子代理未在宽限期内结束，未创建新的追问任务' };
    }
    const created = await this.deps.subagentInvocationService.createFollowupWithOptions(
      parent, childId, type, task, callId,
      corrected ? '上一轮子代理执行已因新的追问/纠偏消息中断，以下是新的纠偏要求。' : null,
      corrected ? previous : undefined,
    );
    if (!created) return { ok: false, error: `子代理会话 ${childId} 不可用或正在执行中，无法追问` };
    const result = await this.submit(parent, created.child, created.execution, definition, () => {
      this.deps.visibilityService.notifySubagentFollowup(parent, created.child, type, task, created.execution.executionStartMessageId, corrected);
    });
    return { ...result, corrected };
  }

  private async submit(parent: Session, child: Session, row: SubagentExecution, definition: AgentDefinition, notify: () => void): Promise<BackgroundSpawnResult> {
    if (row.id == null || child.id == null) return { ok: false, error: '后台子代理执行记录创建失败' };
    this.localTasks.add(row.id);
    const lease = this.deps.subagentExecutionMapper.keepAlive(row);
    try {
      notify();
      if (parent.executionMode?.toUpperCase() === 'LOCAL' && parent.userId != null) {
        this.deps.localToolSessionRegistry.setTargetForSession(child.id, parent.userId, parent.targetDeviceId ?? null);
      }
      this.deps.agentExecutor.submit(async () => {
        try { await this.runBackground(row, child, definition, lease); }
        finally { lease.close(); this.localTasks.delete(row.id!); }
      });
      return { ok: true, taskId: row.id, childSessionId: child.id };
    } catch (err) {
      try {
        await this.complete(row, { status: 'FAILED', result: `后台子代理执行提交失败: ${(err as Error).message}` }, child);
      } finally {
        lease.close();
        this.localTasks.delete(row.id);
        this.deps.localToolSessionRegistry.removeSession?.(child.id);
      }
      return { ok: false, error: '后台子代理执行提交失败，请稍后重试' };
    }
  }

  /** WS 单子取消：只等持久化，不等执行器退出；远端持有者通过续租感知。 */
  async cancelForChild(parentSid: number, childSid: number): Promise<boolean> {
    const row = await this.deps.subagentExecutionMapper.findRunningByChildSessionId(childSid);
    if (!row || row.parentSessionId !== parentSid || row.childSessionId !== childSid || !background(row)) return false;
    return this.signalCancel(row);
  }

  private async signalCancel(row: SubagentExecution): Promise<boolean> {
    // 在事务前捕获本地标记，不能在提交后误取消刚启动的新尝试。
    const flag = this.deps.agentLoop().getCancelFlag(row.childSessionId!);
    if (!await this.ledger.requestCancel(row)) return false;
    flag?.set(true);
    return true;
  }

  private async interrupt(row: SubagentExecution): Promise<boolean> {
    if (!await this.signalCancel(row)) return false;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const latest = await this.deps.subagentExecutionMapper.findById(row.id!);
      if (!latest || !sameAttempt(row, latest)) return false;
      if (isTerminal(latest.status) && !this.localTasks.has(row.id!)) return true;
      await sleep(300);
    }
    return false;
  }

  async cancel(sid: number, taskId: number): Promise<Record<string, unknown>> {
    const [visible] = await this.deps.subagentExecutionMapper.visibleProgress(sid, taskId);
    const row = visible && await this.deps.subagentExecutionMapper.findById(taskId);
    if (!row || row.parentSessionId !== sid || !background(row) || row.recoveryToken !== visible.recoveryToken) {
      return { success: false, error: `后台子代理不存在或不属于当前会话: ${taskId}` };
    }
    const settled = isTerminal(row.status) || await this.interrupt(row);
    const latest = await this.deps.subagentExecutionMapper.findById(taskId);
    const cancelled = latest?.status === 'CANCELLED' && sameAttempt(row, latest);
    return { success: cancelled, cancelled, task_id: taskId, status: latest?.status,
      ...(!settled && !cancelled ? { error: '取消请求已发出，但子代理未在宽限期内结束' } : {}) };
  }

  async cancelAllForParent(sid: number): Promise<void> {
    const rows = await this.ledger.stop(sid);
    for (const row of rows) {
      if (row.childSessionId != null) this.deps.agentLoop().getCancelFlag(row.childSessionId)?.set(true);
    }
    await Promise.all(rows.map(async row => {
      if (row.childSessionId == null) return;
      const child = await this.deps.sessionMapper.selectById(row.childSessionId);
      await this.deps.visibilityService.finishSubagent(row.childSessionId, child?.userId, 'CANCELLED', '');
    }));
  }

  async beginRetry(sid: number, childId: number): Promise<BackgroundSpawnResult> {
    const child = await this.deps.sessionMapper.selectById(childId);
    const row = await this.deps.subagentExecutionMapper.findByChildSessionId(childId);
    if (child?.sessionType !== 'SUBAGENT' || child.parentSessionId !== sid || !row?.id
      || row.parentSessionId !== sid || !background(row) || !isTerminal(row.status) || this.localTasks.has(row.id)) {
      return { ok: false, error: '子代理不属于当前任务或执行尚未结束，无法重试' };
    }
    const next = await this.ledger.retry(row);
    if (!next) return { ok: false, error: '任务已停止或执行已变更，无法重试' };
    this.retries.get(row.id)?.lease.close();
    this.retries.set(row.id, { row: next, lease: this.deps.subagentExecutionMapper.keepAlive(next) });
    return { ok: true, taskId: row.id, childSessionId: childId, attemptNo: next.attemptNo };
  }

  async completeRetry(sid: number, taskId: number, status: Outcome, attemptNo?: number): Promise<void> {
    // 必须使用 beginRetry 时捕获的快照，不能用最新行替旧回调补 attempt_no。
    const entry = this.retries.get(taskId);
    if (!entry || entry.row.parentSessionId !== sid || (attemptNo != null && entry.row.attemptNo !== attemptNo)) return;
    const { row, lease } = entry;
    try {
      if (!await lease.check()) return;
      const result = status === 'COMPLETED'
        ? await this.lastAssistantOutput(row.childSessionId, row.executionStartMessageId) ?? '(子代理未产生文本输出)'
        : status === 'CANCELLED' ? '后台子代理已取消' : '后台子代理重试执行失败';
      await this.complete(row, { status, result });
    } finally {
      lease.close();
      if (this.retries.get(taskId) === entry) this.retries.delete(taskId);
    }
  }

  private async complete(row: SubagentExecution, data: Partial<SubagentExecution>, child?: Session, runId = ''): Promise<void> {
    const mapper = this.deps.subagentExecutionMapper;
    if (!await mapper.updateTerminal(row, data)) return;
    // 先提交事实，再广播。任一通知失败均不覆盖终态，delivery_status=PENDING 可独立恢复。
    if (child) {
      try {
        const latest = await mapper.findById(row.id!);
        if (!latest || !sameAttempt(row, latest)) return;
        await this.deps.visibilityService.finishSubagent(child.id!, child.userId, latest.status!, runId,
          latest.status === 'FAILED' ? latest.result ?? undefined : undefined);
      } catch (err) { harnessLog('warn', `subagent_phase_failed executionId=${row.id}`, err); }
    }
    try {
      const delivery = new SubagentResultDeliveryService(this.ledger.db, this.deps.fileChangeRepo,
        this.deps.inboxRecorder, this.deps.completionNoticeBroadcaster);
      await delivery.deliver(row.id!, row);
    } catch (err) { harnessLog('warn', `subagent_notice_failed executionId=${row.id}`, err); }
  }

  private async runBackground(row: SubagentExecution, child: Session, definition: AgentDefinition, lease: ChildLease): Promise<void> {
    const childId = child.id!;
    const loop = this.deps.agentLoop();
    let cancel: AtomicBoolean | undefined;
    let runId = '';
    let fields: Partial<SubagentExecution>;
    // 蓝绿排空复用取消标记停循环（DRAIN），语义是「中断、由新实例续跑」而非取消。
    // 台账一旦落 CANCELLED 终态，恢复链路（recover 只认 RUNNING/RECOVERING）会永久跳过，
    // 结果还会以「已取消」投递父会话。保持 RUNNING，租约随进程退出失效后由恢复协调器接管。
    let drainInterrupted = false;
    try {
      const parent = await this.deps.sessionMapper.selectById(row.parentSessionId!);
      if (!await lease.check()) return;
      if (!current(parent, row)) {
        await this.deps.subagentExecutionMapper.updateTerminal(row, { status: 'CANCELLED', result: '父任务已停止' });
        return;
      }
      cancel = loop.registerCancelFlag(childId);
      lease.bind(cancel);
      if (cancel.get()) {
        drainInterrupted = loop.getCancelReason(childId) === 'DRAIN';
        fields = { status: 'CANCELLED', result: '后台子代理已取消' };
      } else {
        const context = await this.buildSubContext(child, definition);
        context.cancelFlag = cancel;
        if (!await lease.check()) return;
        const collector = new SubAgentResultCollector();
        this.runningRefsByTask.set(row.id!, { context, collector, recoveryToken: row.recoveryToken });
        const run = await this.deps.visibilityService.executeVisible(child, context, cancel.get(), collector);
        if (!await lease.check()) return;
        runId = run.executionId;
        const status = cancel.get() ? 'CANCELLED' : collector.error ? 'FAILED' : 'COMPLETED';
        drainInterrupted = status === 'CANCELLED' && loop.getCancelReason(childId) === 'DRAIN';
        let result = status === 'CANCELLED' ? '后台子代理已取消' : collector.getResult();
        if (!result || status === 'FAILED') {
          result = status === 'FAILED' ? `后台子代理执行失败: ${(collector.error as Error)?.message ?? '子代理执行异常'}` : '(子代理未产生文本输出)';
          await this.deps.sessionService.saveMessage(childId, 'ASSISTANT', result, collector.getThinkingContent(), null, null,
            collector.totalUsage?.totalTokens ?? 0, context.modelConfig?.id ?? null,
            status === 'FAILED' ? JSON.stringify({ subagentTerminalStatus: status }) : null);
        }
        fields = { status, result, totalRounds: context.currentRound, totalToolCalls: collector.toolCallCount,
          totalPromptTokens: collector.totalUsage?.promptTokens ?? 0, totalCompletionTokens: collector.totalUsage?.completionTokens ?? 0 };
      }
    } catch (err) {
      if (!await lease.check()) return;
      drainInterrupted = !!cancel?.get() && loop.getCancelReason(childId) === 'DRAIN';
      fields = cancel?.get() ? { status: 'CANCELLED', result: '后台子代理已取消' }
        : { status: 'FAILED', result: `后台子代理执行失败: ${(err as Error).message}` };
    } finally {
      const active = loop.getCancelFlag(childId);
      if (cancel && active === cancel) loop.removeCancelFlag(childId);
      if (!active || active === cancel) this.deps.localToolSessionRegistry.removeSession?.(childId);
      if (this.liveRefs(row)) this.runningRefsByTask.delete(row.id!);
    }
    // 排空中断不落终态、不投递：租约在 submit 的 finally 关闭后失效，新实例按 RUNNING 接管续跑。
    if (drainInterrupted) return;
    await this.complete(row, fields, child, runId);
  }

  async buildSubContext(child: Session, definition: AgentDefinition): Promise<AgentExecutionContext> {
    const parent = child.parentSessionId != null ? await this.deps.sessionMapper.selectById(child.parentSessionId) : null;
    const runtimeUser = child.lastRuntimeUserId ?? parent?.lastRuntimeUserId ?? parent?.userId ?? null;
    const ctx = await this.deps.harnessService().buildContext(child.id!, undefined, undefined, false, runtimeUser);
    if (definition.systemPromptOverride) ctx.systemPrompt = definition.systemPromptOverride;
    ctx.agentName = definition.name + '-agent';
    const excluded = new Set([...BACKGROUND_SUBAGENT_TOOLS, ...SUBAGENT_EXCLUDED_TOOLS, ...(definition.excludedToolNames ?? [])]);
    const allowed = definition.allowedToolNames;
    ctx.tools = ctx.tools.filter(t => !excluded.has(t.getName()) && (!allowed?.length || allowed.includes(t.getName())));
    // 技能目录/文档随上下文继承（buildContext 已按运行身份与 Agent 过滤），子代理与主代理能力一致，勿清空。
    ctx.preparedRequest = null;
    return ctx;
  }

  async buildRetryContext(childId: number): Promise<AgentExecutionContext> {
    const child = await this.deps.sessionMapper.selectById(childId);
    const row = await this.deps.subagentExecutionMapper.findByChildSessionId(childId);
    const expected = row?.id != null ? this.retries.get(row.id) : null;
    if (!child || child.sessionType !== 'SUBAGENT' || !row || !expected || !sameAttempt(row, expected.row)
      || row.status !== 'RUNNING' || !await expected.lease.check()
      || !current(await this.deps.sessionMapper.selectById(row.parentSessionId!), row)) {
      throw new Error(`子代理重试已失效: ${childId}`);
    }
    const flag = this.deps.agentLoop().getCancelFlag(childId);
    if (!flag) throw new Error(`子代理重试未注册取消标记: ${childId}`);
    expected.lease.bind(flag);
    const definition = this.deps.definitionRegistry.getDefinition(normalizeAgentType(row.agentType ?? ''));
    if (!definition) throw new Error('子代理定义不存在，无法构建重试上下文: ' + row.agentType);
    const context = await this.buildSubContext(child, definition);
    if (!await expected.lease.check()) throw new Error(`子代理重试已失效: ${childId}`);
    context.cancelFlag = flag;
    return context;
  }

  async listRunning(sid: number): Promise<RunningSubagentSummary[]> {
    let rows: RunningSubagentExecutionRow[];
    try {
      rows = await this.deps.subagentExecutionMapper.listRunningByParent(sid);
    } catch (err) {
      harnessLog('warn', `Failed to list running subagents for parent ${sid}`, err);
      return [];
    }
    return rows.map(row => ({
      taskId: row.id, childSessionId: row.childSessionId, agentType: row.agentType, status: row.status,
      title: cleanTitle(row.childTitle?.replace(/^后台子代理\([^)]*\):\s*/, '')) ?? cleanTitle(row.taskDescription)
        ?? `子代理 #${row.childSessionId ?? row.id}`,
      round: Math.max(0, this.liveRefs(row)?.context.currentRound ?? row.totalRounds ?? 0),
    }));
  }

  async progress(sid: number, taskId: number | null): Promise<BackgroundProgress[] | BackgroundProgress | null> {
    const rows = await this.deps.subagentExecutionMapper.visibleProgress(sid, taskId);
    if (taskId != null) return rows[0] ? this.snapshot(rows[0]) : null;
    return rows.map(row => this.snapshot(row));
  }

  private liveRefs(row: { id?: number; recoveryToken?: string | null }) {
    const refs = this.runningRefsByTask.get(row.id!);
    return refs?.recoveryToken === row.recoveryToken ? refs : undefined;
  }

  private snapshot(row: SubagentExecution): BackgroundProgress {
    const refs = isTerminal(row.status) ? undefined : this.liveRefs(row);
    const output = row.result;
    return {
      taskId: row.id!, childSessionId: row.childSessionId ?? null, agentType: row.agentType ?? null,
      status: row.status ?? null, recentOutput: output ? truncate(output, 2000) : null,
      totalRounds: refs ? refs.context.currentRound : row.totalRounds ?? null,
      totalToolCalls: refs ? refs.collector.toolCallCount : row.totalToolCalls ?? null,
      totalPromptTokens: refs ? refs.context.totalUsage?.promptTokens ?? 0 : row.totalPromptTokens ?? null,
      totalCompletionTokens: refs ? refs.context.totalUsage?.completionTokens ?? 0 : row.totalCompletionTokens ?? null,
    };
  }

  private async lastAssistantOutput(childId?: number | null, after?: number | null): Promise<string | null> {
    if (childId == null || after == null) return null;
    try {
      const messages = await this.deps.sessionService.getMessagesAfterId(childId, after);
      return [...messages].reverse().find(m => m.role === 'ASSISTANT' && m.content?.trim())?.content ?? null;
    } catch (err) {
      harnessLog('warn', `Failed to load recent subagent output for session ${childId}`, err);
      return null;
    }
  }

  async waitForAll(
    sid: number | null | undefined, cancelFlag?: AtomicBoolean | null, timeoutMs?: number | null,
  ): Promise<{ completed: boolean; timedOut: boolean }> {
    if (sid == null) return { completed: true, timedOut: false };
    const deadline = timeoutMs == null ? Infinity : Date.now() + timeoutMs;
    let lastTickAt = Date.now();
    while (!cancelFlag?.get()) {
      if (!(await this.counts(sid)).activeChildren) return { completed: true, timedOut: false };
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { completed: false, timedOut: true };
      await sleep(Math.min(300, remaining));
      if (Date.now() - lastTickAt >= WAIT_PROGRESS_TICK_MS) {
        lastTickAt = Date.now();
        void Promise.resolve().then(() => this.deps.waitProgressNotifier?.(sid)).catch(err => {
          harnessLog('warn', `Wait progress notify failed for parent ${sid}`, err);
        });
      }
    }
    return { completed: false, timedOut: false };
  }
}

function isTerminal(status?: string | null): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED';
}

function cleanTitle(raw?: string | null): string | null {
  const normalized = raw?.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  return normalized ? truncate(normalized, 40) : null;
}

function truncate(text: string, maxLen: number): string {
  return text.length <= maxLen ? text : text.slice(0, maxLen) + '...';
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
