import type { SubagentResultTriggerItem, SubagentResultWakeupTrigger } from '@mao/contracts';
import type { Db } from '../db/db.js';
import type { AgentLoop } from '../harness/core/agent-loop.js';
import type { HarnessService } from '../harness/core/harness-service.js';
import type { AgentExecutionContext } from '../harness/core/agent-execution-context.js';
import {
  buildSubagentWakeupMetadata,
  loadPendingSubagentTriggers,
  loadSeenSubagentTriggers,
  type SubagentWakeupMessageMetadata,
} from '../harness/core/background-review.js';
import { NoopAgentEventListener, type AgentEventListener } from '../harness/core/agent-event-listener.js';
import { CompositeAgentEventListener } from '../harness/core/composite-agent-event-listener.js';
import { resolveRuntimeUserId, type RuntimeIdentityMode } from '../harness/core/runtime-identity.js';
import { harnessLog } from '../harness/log.js';
import { MessageRepository } from './session.repository.js';
import { SessionActivityRepository } from './activity.repository.js';
import type { Session } from './types.js';
import { stripCitationMarkers } from './util/citation-markers.js';
import type {
  ProgressTerminalOutcome,
  TriggeredProgressHandle,
  TriggeredRunContext,
} from './channel-run-progress.js';

export type ReviewOutcome = 'COMPLETED' | 'FAILED' | 'CANCELLED';
type Parent = Session & { activeRunId: string; dispatchPaused: number };
export interface ReviewTarget {
  sessionId: number;
  runId: string;
  runtimeUserId: number;
  source: 'feishu' | 'dingtalk' | 'weixin';
}

export interface BackgroundReviewSavedEvent {
  owner: number;
  sessionId: number;
  messageId: number;
  content: string;
  thinkingContent?: string | null;
  metadata: SubagentWakeupMessageMetadata;
  hasToolRounds?: boolean;
  /**
   * 共享工作区会话：assistant_message_saved 按订阅受众 fanout（非仅属主），使非属主在线成员
   * 也能收到并走同一「实时气泡→REST 接管」路径；个人/IM 会话为 false（仅属主，等同旧行为）。
   */
  fanout?: boolean;
}

export interface BackgroundReviewFailedEvent {
  owner: number;
  sessionId: number;
  message: string;
  runId: string;
  sessionType: string;
}

/**
 * 站内（非 IM）唤醒 run 的实时 WS 能力（方案 2026-12-26 §3.1）。由 StreamingWsHandler 实现，
 * create-app 注入；未注入（测试/无 WS）或 IM/weixin 会话时退化为旧 Noop/onFailed 行为。
 * 结构化类型避免 runner 反向依赖 handler 具体类。
 */
/** 站内实时 listener：AgentEventListener 事件面 + dispose（flush 尾部 delta/清定时器）。 */
export type BackgroundReviewWsListener = AgentEventListener & { dispose(): void };

export interface BackgroundReviewWsDeps {
  /** 构造站内实时 listener（handler 内部自取 session、复用 registry/activity/vision/fanout 口径）。 */
  createListener(sessionId: number, ownerId: number, executionId: string): Promise<BackgroundReviewWsListener>;
  /** RUNNING/终态状态帧 + list_update + 树信号；FAILED 先发 fanout error；best-effort。 */
  broadcastStatus(params: {
    sessionId: number;
    ownerId: number;
    executionId: string;
    phase: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
    sessionType: string;
    fanout: boolean;
    wakeupTrigger?: SubagentResultWakeupTrigger | null;
    errorMessage?: string | null;
  }): Promise<void>;
  /** 终态/取消后的流关联清理（按 executionId 归属守卫，覆盖 TTS 先清 execution 路径）。 */
  releaseExecution(sessionId: number, runId: string): void;
}

export interface BackgroundReviewDeps {
  db: Db;
  harness: Pick<HarnessService, 'buildContext' | 'executePrepared'>;
  agentLoop: Pick<AgentLoop, 'getCancelFlag' | 'registerCancelFlag' | 'removeCancelFlag'>;
  /** 站内实时 WS 能力；仅 target===null（非 IM/weixin）且本字段存在时启用。 */
  ws?: BackgroundReviewWsDeps;
  runtimeIdentityMode: RuntimeIdentityMode;
  budgetService: { checkAdmission(target: { userId: number; agentId: number }): Promise<unknown | null> };
  localToolSessions: { isConnected(sid: number): Promise<boolean> };
  routingMcpClient: { closeSession(sid: number): Promise<void> };
  onSaved?(event: BackgroundReviewSavedEvent): void;
  onFailed?(event: BackgroundReviewFailedEvent): void;
  /** 仅允许原会话/话题及原主体。不得从最近一条入站消息推断收件人。 */
  authorizeIm(target: ReviewTarget): Promise<boolean>;
  /** 仅写待投递记录，与可见回复、模型决定共用同一事务。 */
  enqueueIm(tx: Db, reply: ReviewTarget & { messageId: number; text: string }): Promise<void>;
  /** 按 runId + 原目标幂等投递；失败由渠道重试，不得重新执行模型。 */
  deliverIm(reply: ReviewTarget & { messageId: number; text: string }): Promise<void>;
  /**
   * 进度卡已呈现最终结果时把 delivery 行收敛为 SENT（评审 P0-2）：persist 事务已把行置
   * PENDING，跳过 deliverIm 会留下 30s 后重发的待投递记录。按 (sessionId, runId) 定位。
   */
  markDeliverySent?(reply: ReviewTarget & { messageId: number }): Promise<void>;
  /**
   * 触发进度卡（方案 2026-12-19 §5.3，可选注入）：authorizeIm 通过后、执行前建卡。
   * 返回 null（通道不可用/建卡失败）时走旧 deliverIm 路径，等于旧逻辑。
   */
  progressBegin?(ctx: TriggeredRunContext): Promise<TriggeredProgressHandle | null>;
  /** 进度卡终态收口：卡片承担结果返回 cardOwnsResult=true（调用方跳过 deliverIm）。 */
  progressTerminal?(phase: 'COMPLETED' | 'FAILED' | 'CANCELLED', ctx: {
    sessionId: number; executionId: string; source: 'feishu' | 'dingtalk';
  }, text?: string, messageId?: number): Promise<ProgressTerminalOutcome>;
  /**
   * 文本兜底成功后推进账本终态（评审 P1-4）：卡片终态失败（账本 FALLBACK_REQUIRED）但
   * deliverIm 已送达同一条结果时调用，防止恢复扫描再 claim 重推。
   */
  progressSettleFallback?(ctx: { sessionId: number; executionId: string; source: 'feishu' | 'dingtalk' }): Promise<void>;
}

/**
 * 唤醒 run 的轮次 token 基准记录器：作为 CompositeAgentEventListener 的一个内层 listener，
 * 在每轮 onRoundStart 回调外部记录累计 token。独立成 Noop 子类（而非 Object.assign 到
 * Composite 实例）是为了避免在 Composite 上建 own onRoundStart、遮蔽其原型多播——那会让
 * 进度卡 / ws 内层收不到 round_start（却仍经原型收到 round_end）。
 */
class RoundStartTokenRecorder extends NoopAgentEventListener {
  constructor(private readonly recordRoundStart: () => void) {
    super();
  }
  onRoundStart(): void {
    this.recordRoundStart();
  }
}

/** 只执行已预约的 RESULT_WAKE。领取/标记由 AgentLoop 做，确认/释放由调度器做。 */
export class BackgroundReviewRunner {
  constructor(private readonly deps: BackgroundReviewDeps) {}

  /** 本 run 已领取结果的子代理名称（展示用，方案 §4.2）：去重、失败退化为空（通用文案）。 */
  private static async loadNames(db: Db, sid: number, epoch: number, uid: number, runId: string): Promise<string[]> {
    try {
      const rows = await db.query<{ child_title: string | null; task_description: string | null }>(
        `SELECT cs.title AS child_title, e.task_description FROM subagent_result_event r
         LEFT JOIN subagent_execution e ON e.id=r.execution_id AND e.parent_session_id=r.parent_session_id
         LEFT JOIN session cs ON cs.id=r.child_session_id
         WHERE r.parent_session_id=? AND r.parent_epoch=? AND r.runtime_user_id=? AND r.state='CLAIMED'
           AND r.claimed_run_id=? LIMIT 20`,
        [sid, epoch, uid, runId],
      );
      const names = new Set<string>();
      for (const row of rows) {
        const name = String(row.child_title ?? row.task_description ?? '').trim();
        if (name !== '') names.add(name);
      }
      return [...names];
    } catch {
      return [];
    }
  }

  async run(sid: number, runId: string): Promise<ReviewOutcome> {
    const { db, agentLoop, harness, budgetService, localToolSessions } = this.deps;
    const parent = await this.loadParent(db, sid, runId).catch(() => undefined);
    if (parent === undefined) return 'FAILED';
    if (!parent || parent.phase === 'CANCELLING' || parent.phase === 'CANCELLED') return 'CANCELLED';
    if (parent.phase !== 'COMPLETED' && parent.phase !== 'IDLE') return 'FAILED';
    if (agentLoop.getCancelFlag(sid)) return 'FAILED';
    const flag = agentLoop.registerCancelFlag(sid);
    let started = false;
    let stage = 'authorization';
    let outcome: ReviewOutcome = 'FAILED';
    let failureReason: string | null = null;
    // 触发进度卡（声明在 try 外：catch/finally 收口也依赖）。begin 成功才有句柄。
    let progressHandle: TriggeredProgressHandle | null = null;
    let progressSource: 'feishu' | 'dingtalk' | null = null;
    // 站内实时 WS 准入（方案 2026-12-26 §3.1，2026-12-27 三轮修订）：仅非 IM/weixin
    // （target===null）且注入 ws deps 时启用；feishu/dingtalk/weixin 走进度卡/onFailed 旧路径，
    // 即使该会话在桌面端被打开也不建 WS listener。这些值在 try 外算好，供 finally 终态收口访问。
    const wsDeps = this.deps.ws;
    const isImSource = parent.source === 'feishu' || parent.source === 'dingtalk' || parent.source === 'weixin';
    const streamEnabled = !isImSource && wsDeps != null;
    const wakeFanout = parent.sharedWorkspaceId != null;
    const wakeSessionType = parent.sessionType ?? 'NORMAL';
    let wsListener: BackgroundReviewWsListener | null = null;
    try {
      // 已保存、尚未 finishRun 的同一 run 重入：只补外层确认，绝不再发一遍。
      if (await db.queryOne(`SELECT id FROM session_activity WHERE session_id=? AND type='background_review'
        AND target=? AND status='SUCCESS' LIMIT 1`, [sid, runId])) return 'COMPLETED';
      const source = parent.source;
      const im = source === 'feishu' || source === 'dingtalk' || source === 'weixin';
      const uid = parent.lastRuntimeUserId ?? (im ? null : parent.userId);
      const mode = parent.executionMode;
      if (!uid || !parent.userId || !parent.agentId || parent.sessionType === 'SUBAGENT'
        || parent.status !== 'ACTIVE' || parent.dispatchPaused || parent.subagentHoldReason
        || (mode !== 'CLOUD' && mode !== 'LOCAL') || (!im && uid !== parent.userId)
        || resolveRuntimeUserId(parent, uid, this.deps.runtimeIdentityMode) !== uid) return 'FAILED';
      const target: ReviewTarget | null = im ? { sessionId: sid, runId, runtimeUserId: uid, source } : null;
      if (!await this.authorized(parent, uid) || (target && !await this.deps.authorizeIm(target))) return 'FAILED';
      stage = 'budget';
      if (await budgetService.checkAdmission({ userId: uid, agentId: parent.agentId }) != null) return 'FAILED';
      stage = 'environment';
      if (mode === 'LOCAL' && !await localToolSessions.isConnected(sid)) return 'FAILED';
      if (flag.get()) return 'CANCELLED';

      // 触发进度卡（方案 §5.3.2）：授权通过、进入执行前建卡；begin 返回 null（通道不可用
      // /建卡失败/已 CARD_FINAL）走旧 deliverIm 路径。仅 feishu/dingtalk；weixin 不建卡。
      let progressNames: string[] = [];
      if (target && (source === 'feishu' || source === 'dingtalk') && this.deps.progressBegin != null) {
        progressNames = await BackgroundReviewRunner.loadNames(db, sid, parent.taskEpoch ?? 0, uid, runId);
        for (const candidate of ['feishu', 'dingtalk'] as const) {
          if (candidate !== source) continue;
          try {
            const handle = await this.deps.progressBegin({
              sessionId: sid, executionId: runId, userId: parent.userId, runtimeUserId: uid,
              source: candidate, trigger: { kind: 'BACKGROUND_REVIEW', refId: runId, names: progressNames },
            });
            if (handle != null) {
              progressHandle = handle;
              progressSource = candidate;
              break;
            }
          } catch (e) {
            harnessLog('warn', `background_review_progress_begin_failed session=${sid} run=${runId} channel=${candidate}`);
          }
        }
      }

      // 审批等现有路径依赖 RUNNING。只推进本次持有者的相位，不申请/释放执行权。
      const changed = await db.execute(`UPDATE session SET phase='RUNNING', started_at=NOW(3), last_activity_at=NOW(3)
        WHERE id=? AND active_run_id=? AND task_epoch=? AND deleted=0 AND dispatch_paused=0
          AND dispatch_lease_until>NOW(3) AND subagent_hold_reason IS NULL AND phase=?`,
      [sid, runId, parent.taskEpoch, parent.phase]);
      if (!changed.affectedRows) return 'CANCELLED';
      started = true;
      stage = 'context';
      // 轮次 token 基准记录器作为 Composite 的一个内层 listener 多播。不能 Object.assign 到
      // Composite 实例：那会建 own onRoundStart 遮蔽其原型多播，使进度卡 / ws 内层收不到
      // round_start（却仍经原型收到 round_end）。context 在 buildContext 后才就绪，用 holder 延迟取。
      const execHolder: { context: AgentExecutionContext | null } = { context: null };
      let beforeRound = 0;
      const tokenRecorder = new RoundStartTokenRecorder(() => {
        if (execHolder.context) beforeRound = execHolder.context.totalUsage.totalTokens;
      });
      // 站内实时进度（方案 §3.1/§3.2）：仅非 IM/weixin 且注入 ws deps。启动顺序——
      // ①预览 trigger（尽力近似，失败/空退化空 subagents）→ ②构造 ws listener（构造即
      // setSessionExecution）→ ③RUNNING 广播（内聚 setWakeupTrigger，先于 buildContext/执行，
      // 前端 rebind 解除 suppressed）。listener 构造或广播失败均 best-effort，不阻断唤醒执行。
      let wakeupTrigger: SubagentResultWakeupTrigger | null = null;
      if (streamEnabled && wsDeps) {
        let previewItems: SubagentResultTriggerItem[] = [];
        try {
          previewItems = await loadPendingSubagentTriggers(db, {
            parentSessionId: sid,
            parentEpoch: parent.taskEpoch ?? 0,
            runtimeUserId: uid,
          });
        } catch {
          previewItems = [];
        }
        wakeupTrigger = buildSubagentWakeupMetadata(runId, previewItems).triggerSource;
        try {
          wsListener = await wsDeps.createListener(sid, parent.userId, runId);
        } catch (e) {
          harnessLog('warn', `background_review_ws_listener_failed session=${sid} run=${runId}`);
          wsListener = null;
        }
        try {
          await wsDeps.broadcastStatus({
            sessionId: sid, ownerId: parent.userId, executionId: runId,
            phase: 'RUNNING', sessionType: wakeSessionType, fanout: wakeFanout,
            wakeupTrigger,
          });
        } catch (e) {
          harnessLog('warn', `background_review_running_broadcast_failed session=${sid} run=${runId}`);
        }
      }
      // 触发卡 listener 挂载（方案 §5.3）：Composite 多写；站内 ws listener 在 streamEnabled
      // 时加入同一 Composite；无额外 listener 时 recorder 经 Noop 空方法兜底其余事件。
      const listener = CompositeAgentEventListener.of(
        tokenRecorder,
        progressHandle?.listener,
        wsListener,
      );
      const context = await harness.buildContext(sid, listener, flag, false, uid);
      execHolder.context = context;
      let executed = false;
      try {
        const queued = await db.queryOne<{ n: number }>(`SELECT
          (SELECT COUNT(*) FROM message_queue WHERE session_id=? AND deleted=0 AND status='PENDING') +
          (SELECT COUNT(*) FROM feishu_inbound_queue WHERE session_id=? AND status='QUEUED') +
          (SELECT COUNT(*) FROM dingtalk_inbound_queue WHERE session_id=? AND status='QUEUED') AS n`, [sid, sid, sid]);
        if (queued) context.backgroundQueuedCount = Number(queued.n);
        if (!await this.stillCurrent(db, parent) || flag.get()) {
          flag.set(true);
          return 'CANCELLED';
        }
        if (context.sessionId !== sid || context.userId !== parent.userId || context.runtimeUserId !== uid
          || context.agentId !== parent.agentId || context.executionMode !== mode
          || context.permissionLevel !== parent.permissionLevel || context.workspace !== parent.workspace
          || (parent.modelId != null && context.modelConfig?.id !== parent.modelId)) {
          failureReason = '会话配置在执行前发生变化，后台子代理结果处理已中止，请重试';
          return 'FAILED';
        }
        context.executionUserId = uid;
        context.backgroundReview = true;
        context.preparedRequest = null;
        // 工具轮由正常 persistence callback 保存，最终回复只计终止轮的增量。
        // onRoundStart 的 token 基准由 Composite 内层 tokenRecorder 记录（不再覆盖 listener）。
        stage = 'execute';
        executed = true;
        await harness.executePrepared(context, listener);
      } finally {
        // 进入 AgentLoop 后由它关闭；构建完成却未进入时由本入口清理。
        if (!executed && mode === 'CLOUD') await this.deps.routingMcpClient.closeSession(sid);
      }
      if (flag.get()) return 'CANCELLED';
      const text = context.backgroundReviewReply;
      if (typeof text !== 'string' || !text.trim()) {
        failureReason = '主代理处理子代理结果未生成有效回复，请重试';
        return 'FAILED';
      }
      stage = 'persist';
      if (target && !await this.deps.authorizeIm(target)) {
        failureReason = '通道授权已变更，后台回复未发送，请检查后重试';
        return 'FAILED';
      }
      const saved = await this.persist(parent, context, text, beforeRound, target);
      if (!saved) {
        flag.set(true);
        return 'CANCELLED';
      }
      started = false;
      outcome = 'COMPLETED';
      try {
        this.deps.onSaved?.({
          owner: parent.userId,
          sessionId: sid,
          messageId: saved.messageId,
          content: text,
          thinkingContent: context.backgroundReviewThinking ?? null,
          metadata: saved.metadata,
          hasToolRounds: context.backgroundReviewHasToolRounds === true,
          fanout: wakeFanout,
        });
      } catch {
        harnessLog('warn', `background_review_broadcast_failed session=${sid}`);
      }
      // 站内实时收口（方案 §3.1 成功行）：persist 已提交、onSaved 已发；先按归属清理
      // execution/trigger/流关联，再广播 COMPLETED（终态不带 unread）。终态广播 best-effort，
      // 失败不改写已落库的 COMPLETED outcome。IM/weixin（target!=null）不走 WS listener/广播。
      if (streamEnabled && wsDeps) {
        try {
          wsDeps.releaseExecution(sid, runId);
        } catch {
          harnessLog('warn', `background_review_release_failed session=${sid} run=${runId}`);
        }
        try {
          await wsDeps.broadcastStatus({
            sessionId: sid, ownerId: parent.userId, executionId: runId,
            phase: 'COMPLETED', sessionType: wakeSessionType, fanout: wakeFanout,
          });
        } catch {
          harnessLog('warn', `background_review_completed_broadcast_failed session=${sid} run=${runId}`);
        }
      }
      if (target) {
        stage = 'delivery';
        // 触发卡接管终态（方案 §5.3.3）：进度卡在 authorizeIm 建卡成功时，终态先更新卡片，
        // 成功（cardOwnsResult）则跳过 deliverIm 文本兜底；卡片失败走旧文本投递。
        if (progressHandle != null && progressSource != null && this.deps.progressTerminal != null) {
          try {
            const terminal = await this.deps.progressTerminal('COMPLETED',
              { sessionId: sid, executionId: runId, source: progressSource }, stripCitationMarkers(text), saved.messageId);
            if (terminal.cardOwnsResult) {
              // 卡片已呈现结果：delivery 行仍停留 persist 事务写入的 PENDING，30s 后
              // retryDeliveries 会把同一文本再发一遍（评审 P0-2）——必须显式收敛为 SENT。
              await this.deps.markDeliverySent?.({ ...target, messageId: saved.messageId });
              return outcome;
            }
          } catch (e) {
            harnessLog('warn', `background_review_progress_terminal_failed session=${sid} run=${runId}`);
          }
        }
        await this.deps.deliverIm({ ...target, messageId: saved.messageId, text: stripCitationMarkers(text) });
        // 文本兜底已送达同一条结果：推进账本终态，防止恢复扫描对 FALLBACK_REQUIRED 行重推（评审 P1-4）。
        if (progressSource != null && this.deps.progressSettleFallback != null) {
          await this.deps.progressSettleFallback({ sessionId: sid, executionId: runId, source: progressSource }).catch(() => undefined);
        }
      }
      return outcome;
    } catch (err) {
      if (!failureReason && err instanceof Error && err.message.trim()) {
        failureReason = err.message.trim();
      }
      // 决定已持久化后，网络异常不可变成一次新的模型执行。不记录正文/渠道凭据。
      harnessLog('warn', `background_review_error session=${sid} run=${runId} stage=${stage}`);
      // 执行异常收口（方案 §5.3.5）：卡片 FAILED，不产生 PENDING 最终投递。
      if (progressHandle != null && progressSource != null && this.deps.progressTerminal != null) {
        await this.deps.progressTerminal('FAILED',
          { sessionId: sid, executionId: runId, source: progressSource }, failureReason ?? undefined)
          .catch(() => undefined);
        progressHandle = null;
      }
      return flag.get() && started ? 'CANCELLED' : outcome;
    } finally {
      // 卡片终态按实际出口收口（评审 P2-6）：取消→CANCELLED；非 throw 的 FAILED 早退
      // （配置变化/空回复/授权变更：failureReason 已置、flag 未置）→FAILED；成功已在 try 内
      // 收口为 CARD_FINAL，不再补发 CANCELLED（账本非 RUNNING 时 terminal 本就空转，仅多一次错误语义调用）。
      // throw 异常分支由 catch 发 FAILED 并置空 progressHandle，不会走到这里。
      if (progressHandle != null && progressSource != null && this.deps.progressTerminal != null) {
        if (flag.get()) {
          await this.deps.progressTerminal('CANCELLED',
            { sessionId: sid, executionId: runId, source: progressSource })
            .catch(() => undefined);
        } else if (failureReason) {
          await this.deps.progressTerminal('FAILED',
            { sessionId: sid, executionId: runId, source: progressSource }, failureReason)
            .catch(() => undefined);
        }
        progressHandle = null;
      }
      // 站内 listener 收尾：flush 尾部 delta、清定时器（buildContext 抛错也执行）。
      // 成功路径已在 try 内 release+广播，这里 dispose 仅兜底；dispose 幂等。
      if (wsListener) {
        try { wsListener.dispose(); } catch { /* ignore */ }
        wsListener = null;
      }
      if (agentLoop.getCancelFlag(sid) === flag) agentLoop.removeCancelFlag(sid);
      if (started) {
        const cancelled = flag.get();
        const reason = failureReason ?? '后台子代理结果处理失败，请重试';
        const runtimeStatusJson = cancelled
          ? null
          : JSON.stringify({ executionError: reason, failedKind: 'background_review' });
        const cleaned = await db.execute(`UPDATE session SET phase=?, started_at=NULL, last_activity_at=NOW(3),
          runtime_status_json=?
          WHERE id=? AND active_run_id=? AND task_epoch=? AND deleted=0 AND phase IN ('RUNNING','WAITING_APPROVAL')`,
        [cancelled ? 'CANCELLED' : 'FAILED', runtimeStatusJson, sid, runId, parent.taskEpoch]).catch(() => {
          harnessLog('error', `background_review_cleanup_failed session=${sid} run=${runId}`);
          return null;
        });
        const affectedRows = cleaned?.affectedRows ?? 0;
        if (streamEnabled && wsDeps) {
          // 站内 WS 路径（方案 §3.1 终态表）：release 幂等且按 executionId 归属守卫——
          // current===runId 清 execution+残留；current===undefined（用户取消已由 TTS 先
          // clearSessionExecution）仍清 tool/thinking/heartbeat/按 runId trigger，仅不重复
          // clearSessionExecution；current 为更新 runId 时整体 no-op。成功路径 started 已在
          // persist 后置 false、不会进此块，故不与 try 内成功 release 重复。
          try {
            wsDeps.releaseExecution(sid, runId);
          } catch {
            harnessLog('warn', `background_review_release_failed session=${sid} run=${runId}`);
          }
          if (affectedRows > 0) {
            // runner 自己把相位从 RUNNING/WAITING_APPROVAL 转到终态：发对应广播。
            // affectedRows=0 表示终态已由 handleCancel/TTS 等他路径写好并发帧，不重复广播。
            try {
              if (cancelled) {
                await wsDeps.broadcastStatus({
                  sessionId: sid, ownerId: parent.userId, executionId: runId,
                  phase: 'CANCELLED', sessionType: wakeSessionType, fanout: wakeFanout,
                });
              } else {
                // FAILED：broadcastStatus 内部先发唯一 error 帧（同 executionId、fanout 受众），
                // 再发 session_list_update + session_status FAILED 与树信号。
                await wsDeps.broadcastStatus({
                  sessionId: sid, ownerId: parent.userId, executionId: runId,
                  phase: 'FAILED', sessionType: wakeSessionType, fanout: wakeFanout,
                  errorMessage: reason,
                });
              }
            } catch {
              harnessLog('warn', `background_review_terminal_broadcast_failed session=${sid} run=${runId}`);
            }
          }
          // streamEnabled 不调用 onFailed：error/状态帧统一由 broadcastStatus 发，避免属主双收。
        } else if (!cancelled && affectedRows > 0 && parent.userId != null) {
          // IM/weixin/未注入 WS（!streamEnabled）：保留现有 owner 级 onFailed 三帧
          // （error + session_status FAILED + session_list_update FAILED），不改。
          // 取消现状不发帧（用户取消由 handleCancel/TTS 发；IM 取消另由进度卡收口）。
          try {
            this.deps.onFailed?.({
              owner: parent.userId,
              sessionId: sid,
              message: reason,
              runId,
              sessionType: wakeSessionType,
            });
          } catch {
            harnessLog('warn', `background_review_failure_broadcast_failed session=${sid}`);
          }
        }
      }
    }
  }

  private loadParent(db: Db, sid: number, runId: string, lock = false) {
    return db.queryOne<Parent>(`SELECT * FROM session WHERE id=? AND active_run_id=? AND deleted=0
      AND dispatch_lease_until>NOW(3)${lock ? ' FOR UPDATE' : ''}`, [sid, runId]);
  }

  private async stillCurrent(db: Db, parent: Parent, lock = false): Promise<boolean> {
    const fresh = await this.loadParent(db, parent.id!, parent.activeRunId, lock);
    return !!fresh && fresh.phase === 'RUNNING' && fresh.status === 'ACTIVE'
      && !fresh.dispatchPaused && !fresh.subagentHoldReason && fresh.taskEpoch === parent.taskEpoch
      && fresh.userId === parent.userId && fresh.lastRuntimeUserId === parent.lastRuntimeUserId
      && fresh.agentId === parent.agentId && fresh.source === parent.source && fresh.modelId === parent.modelId
      && fresh.permissionLevel === parent.permissionLevel && fresh.executionMode === parent.executionMode
      && fresh.targetDeviceId === parent.targetDeviceId && fresh.workspace === parent.workspace;
  }

  /** 账本按相同 runtime_user_id 领取；这里只做只读预检，绝不从历史/最近发言人取授权。 */
  private async authorized(parent: Parent, uid: number): Promise<boolean> {
    return !!await this.deps.db.queryOne(`SELECT r.id FROM subagent_result_event r
      JOIN agent a ON a.id=? AND a.enabled=1 AND a.deleted=0
      JOIN \`user\` u ON u.id=r.runtime_user_id AND u.status=1 AND u.deleted=0
      JOIN \`user\` owner ON owner.id=? AND owner.status=1 AND owner.deleted=0
      WHERE r.parent_session_id=? AND r.parent_epoch=? AND r.runtime_user_id=? AND r.state='PENDING'
        AND (r.next_retry_at IS NULL OR r.next_retry_at<=NOW(3))
        AND (? IS NULL OR EXISTS (SELECT 1 FROM llm_model WHERE id=? AND status=1 AND deleted=0)) LIMIT 1`,
    [parent.agentId, parent.userId, parent.id, parent.taskEpoch, uid, parent.modelId ?? null, parent.modelId ?? null]);
  }

  /** 将最终自然语言答复、触发来源元数据与 IM 待投递原子保存，不走会置未读/发任务通知的通用终态服务。 */
  private persist(parent: Parent, context: AgentExecutionContext, text: string, beforeRound: number,
    target: ReviewTarget | null) {
    const sid = parent.id!;
    const runId = parent.activeRunId;
    return this.deps.db.transaction(async tx => {
      if (!await this.stillCurrent(tx, parent, true) || context.cancelFlag?.get()) return null;
      const subagents = await loadSeenSubagentTriggers(tx, {
        parentSessionId: sid,
        parentEpoch: parent.taskEpoch ?? 0,
        runtimeUserId: context.runtimeUserId!,
        runId,
      });
      if (!subagents.length) throw new Error('No reviewed result');
      const metadata = buildSubagentWakeupMetadata(runId, subagents);
      const messageId = await new MessageRepository(tx).insert({
        sessionId: sid,
        role: 'ASSISTANT',
        content: text,
        thinkingContent: context.backgroundReviewThinking ?? null,
        modelId: context.modelConfig?.id,
        tokenCount: context.totalUsage.totalTokens - beforeRound,
        metadata: JSON.stringify(metadata),
      });
      if (target) {
        await this.deps.enqueueIm(tx, { ...target, messageId, text: stripCitationMarkers(text) });
      }
      await new SessionActivityRepository(tx).insert({
        sessionId: sid, type: 'background_review', target: runId, status: 'SUCCESS',
        summary: 'reply',
        detailJson: JSON.stringify({
          messageId,
          usage: context.totalUsage,
          runtimeUserId: context.runtimeUserId,
          triggerSource: metadata.triggerSource,
        }),
      });
      const changed = await tx.execute(`UPDATE session SET phase='COMPLETED', runtime_status_json=NULL,
        elapsed_ms=COALESCE(elapsed_ms,0)+GREATEST(0,TIMESTAMPDIFF(MICROSECOND,started_at,NOW(3)) DIV 1000),
        started_at=NULL, last_activity_at=NOW(3), updated_at=NOW(3)
        WHERE id=? AND active_run_id=? AND task_epoch=? AND dispatch_lease_until>NOW(3)`, [sid, runId, parent.taskEpoch]);
      if (!changed.affectedRows || context.cancelFlag?.get()) throw new Error('Review cancelled');
      return { messageId, metadata };
    });
  }
}
