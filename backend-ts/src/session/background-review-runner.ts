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
import { resolveRuntimeUserId, type RuntimeIdentityMode } from '../harness/core/runtime-identity.js';
import { harnessLog } from '../harness/log.js';
import { MessageRepository } from './session.repository.js';
import { SessionActivityRepository } from './activity.repository.js';
import type { Session } from './types.js';
import { stripCitationMarkers } from './util/citation-markers.js';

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
}

/** 只执行已预约的 RESULT_WAKE。领取/标记由 AgentLoop 做，确认/释放由调度器做。 */
export class BackgroundReviewRunner {
  constructor(private readonly deps: BackgroundReviewDeps) {}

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

      // 审批等现有路径依赖 RUNNING。只推进本次持有者的相位，不申请/释放执行权。
      const changed = await db.execute(`UPDATE session SET phase='RUNNING', started_at=NOW(3), last_activity_at=NOW(3)
        WHERE id=? AND active_run_id=? AND task_epoch=? AND deleted=0 AND dispatch_paused=0
          AND dispatch_lease_until>NOW(3) AND subagent_hold_reason IS NULL AND phase=?`,
      [sid, runId, parent.taskEpoch, parent.phase]);
      if (!changed.affectedRows) return 'CANCELLED';
      started = true;
      stage = 'context';
      const listener = new NoopAgentEventListener();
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
        await this.deps.deliverIm({ ...target, messageId: saved.messageId, text: stripCitationMarkers(text) });
      }
      return outcome;
    } catch (err) {
      if (!failureReason && err instanceof Error && err.message.trim()) {
        failureReason = err.message.trim();
      }
      // 决定已持久化后，网络异常不可变成一次新的模型执行。不记录正文/渠道凭据。
      harnessLog('warn', `background_review_error session=${sid} run=${runId} stage=${stage}`);
      return flag.get() && started ? 'CANCELLED' : outcome;
    } finally {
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
