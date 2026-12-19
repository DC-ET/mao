import type { Db } from '../db/db.js';
import type { AgentLoop } from '../harness/core/agent-loop.js';
import type { HarnessService } from '../harness/core/harness-service.js';
import type { AgentExecutionContext } from '../harness/core/agent-execution-context.js';
import {
  buildSubagentWakeupMetadata,
  loadSeenSubagentTriggers,
  type SubagentWakeupMessageMetadata,
} from '../harness/core/background-review.js';
import { NoopAgentEventListener } from '../harness/core/agent-event-listener.js';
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
}

export interface BackgroundReviewFailedEvent {
  owner: number;
  sessionId: number;
  message: string;
  runId: string;
  sessionType: string;
}

export interface BackgroundReviewDeps {
  db: Db;
  harness: Pick<HarnessService, 'buildContext' | 'executePrepared'>;
  agentLoop: Pick<AgentLoop, 'getCancelFlag' | 'registerCancelFlag' | 'removeCancelFlag'>;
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
      const noopListener = new NoopAgentEventListener();
      // 触发卡 listener 挂载（方案 §5.3）：Composite 双写；无卡时保持 Noop。
      const listener = progressHandle != null
        ? CompositeAgentEventListener.of(noopListener, progressHandle.listener)
        : noopListener;
      const context = await harness.buildContext(sid, listener, flag, false, uid);
      let executed = false;
      let beforeRound = 0;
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
        const events = Object.assign(listener, { onRoundStart: () => { beforeRound = context.totalUsage.totalTokens; } });
        stage = 'execute';
        executed = true;
        await harness.executePrepared(context, events);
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
        });
      } catch {
        harnessLog('warn', `background_review_broadcast_failed session=${sid}`);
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
        if (!cancelled && cleaned?.affectedRows && parent.userId != null) {
          try {
            this.deps.onFailed?.({
              owner: parent.userId,
              sessionId: sid,
              message: reason,
              runId,
              sessionType: parent.sessionType ?? 'NORMAL',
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
