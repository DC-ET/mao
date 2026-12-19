/**
 * 触发类任务通道进度卡统一调度（方案 2026-12-19）。
 *
 * 定时任务 / 信号哨兵 / 子代理结果回传三类触发在真正开始执行时，经由本服务在原通道
 * 会话发一张「执行中」进度卡，执行期间持续更新，终态原地收口。通道 SDK 细节由
 * feishu/dingtalk 各自的 adapter 实现，schedule/signal 域只感知本文件定义的
 * 通道无关接口，不写死任何通道卡片代码。
 *
 * 账本表 channel_run_progress（V242）承担三件事：
 * 1. `UNIQUE(channel, session_id, execution_id)` 杜绝同一执行重复建卡；
 * 2. 状态机 CAS 保证「卡片已呈现最终结果」与「旧结果推送兜底」互斥，不双发；
 * 3. CREATING 超时 / RUNNING 中断的恢复扫描，把孤儿卡收敛到终态或文本兜底。
 */

import type { Db } from '../db/db.js';
import { errorText } from '../common/errors.js';
import type { AgentEventListener } from '../harness/core/agent-event-listener.js';

export type TriggerKind = 'SCHEDULED' | 'SIGNAL' | 'BACKGROUND_REVIEW';
export type ProgressChannel = 'feishu' | 'dingtalk';

/** 账本状态机（V242 state 列）。 */
export type ChannelRunProgressState =
  | 'CREATING'
  | 'RUNNING'
  | 'CARD_FINAL'
  | 'FALLBACK_REQUIRED'
  | 'FALLBACK_SENDING'
  | 'FALLBACK_SENT'
  | 'FAILED'
  | 'CANCELLED';

const TERMINAL_CARD_STATES = new Set<ChannelRunProgressState>(['CARD_FINAL', 'FAILED', 'CANCELLED']);

/** 触发元数据：三类触发各自的展示名与引用 id。 */
export interface TriggerMeta {
  kind: TriggerKind;
  /** 定时任务 id / 哨兵 id / 子代理回传 runId。 */
  refId?: number | string | null;
  /** 展示名称：任务名 / 哨兵名 / 子代理任务名列表。缺失时用通用文案。 */
  names?: string[];
}

/** 触发执行的通道进度上下文：由执行入口（runExecution / BackgroundReviewRunner）构造。 */
export interface TriggeredRunContext {
  sessionId: number;
  /** runExecution 的 executionId；后台唤醒用 runId。 */
  executionId: string;
  /** 授权主体（会话归属或运行身份）。 */
  userId: number;
  runtimeUserId: number;
  source: ProgressChannel;
  trigger: TriggerMeta;
  /** 已有排队卡 id（钉钉 outTrackId / 飞书 message_id），非空时原位升级不新建。 */
  queuedCardId?: string | null;
}

/** 触发来源展示文案（方案 §6.4）：名称缺失时退化为通用文案，不阻塞执行。 */
export function triggerLabelOf(trigger: TriggerMeta): string {
  const names = (trigger.names ?? []).map((name) => name.trim()).filter((name) => name !== '');
  switch (trigger.kind) {
    case 'SCHEDULED':
      return names.length > 0 ? `定时任务「${names[0]}」触发` : '定时任务触发';
    case 'SIGNAL':
      return names.length > 0 ? `信号哨兵「${names[0]}」触发` : '信号哨兵触发';
    case 'BACKGROUND_REVIEW':
      if (names.length === 1) return `子代理「${names[0]}」结果回传触发`;
      if (names.length > 1) {
        const listed = names.map((name) => `「${name}」`).join('');
        return `子代理${listed}结果回传触发`;
      }
      return '子代理结果回传触发';
  }
}

/** 通道适配器：目标解析、建卡、更新、终态全部由通道实现，本域不触碰 SDK。 */
export interface ChannelProgressAdapter {
  channel: ProgressChannel;
  /** 目标解析失败（bot 停用 / 绑定失效 / 会话删除）返回 null，调用方继续执行并走原结果推送。 */
  create(ctx: TriggeredRunContext, cardId: string | null): Promise<TriggeredProgressHandle | null>;
  /** 账本行 + 目标重算：不匹配或已终结时返回 null，不绑旧卡。 */
  resolveTargetHash(ctx: TriggeredRunContext): Promise<string | null>;
}

/**
 * 通道进度卡句柄：更新与终态全部委托通道实现，listener 供执行路径合成 Composite。
 * complete/fail/cancel 返回 false 表示卡片未承担可见结果，调用方必须走旧结果推送兜底。
 */
export interface TriggeredProgressHandle {
  channel: ProgressChannel;
  cardId: string;
  /** 发卡 bot 主键（账本 bot_id 列）；适配器未提供时为 null。 */
  botId?: number | null;
  listener: AgentEventListener;
  /** 正常完成：卡片更新为 COMPLETED（含最终回复）时返回 true。 */
  complete(finalText: string, messageId?: number): Promise<boolean>;
  /** 失败终态。 */
  fail(reason: string): Promise<boolean>;
  /** 取消终态；interrupted 表示被下一条指令打断。 */
  cancel(interrupted?: boolean): Promise<boolean>;
  /** 释放进程内句柄（定时器等），不触达通道 API。 */
  dispose(): void;
}

/** 账本行（camelCase 读出口）。 */
export interface ChannelRunProgressRow {
  id: number;
  channel: ProgressChannel;
  sessionId: number;
  executionId: string;
  triggerKind: TriggerKind;
  triggerRef: string | null;
  triggerLabel: string;
  botId: number | null;
  cardId: string | null;
  targetHash: string;
  ownerUserId: number | null;
  state: ChannelRunProgressState;
  messageId: number | null;
  error: string | null;
  attempts: number;
  startedAt: string | null;
}

/** 执行入口在终态分支调用：把卡片收口并记录账本，返回是否仍需旧结果推送。 */
export interface ProgressTerminalOutcome {
  /** true = 卡片已呈现最终结果，调用方跳过旧结果推送。 */
  cardOwnsResult: boolean;
}

/** 旧结果推送回退发送回调：由装配层注入（最终文本推送 + 目标重算），失败可重试。 */
export interface ProgressFallbackSender {
  send(sessionId: number, channel: ProgressChannel): Promise<void>;
  /**
   * 重算目标指纹；解析不到目标或与建卡指纹不一致时返回 null/不匹配，防止改绑后把结果推到旧目标。
   * ownerUserId 为账本行属主（建卡时的 ctx.userId）：通道按属主查绑定，重算必须透传，
   * 不能用占位 0——钉钉私聊会查不到绑定而误判目标漂移，把兜底文本静默拦截（评审 P0）。
   */
  targetHash(sessionId: number, channel: ProgressChannel, ownerUserId?: number | null): Promise<string | null>;
}

/** 无限回退防护：兜底最多重试次数，超过直接 FAIL_OUT 并告警。 */
const FALLBACK_MAX_ATTEMPTS = 6;
/** CREATING 超时：卡片 API 无响应/进程中断的判定窗口。 */
const CREATING_STALE_MS = 60_000;
/** RUNNING 恢复扫描：会话无活跃执行且本行处于 RUNNING 的最短时长，避免误扫并发窗口。 */
const RUNNING_STALE_MS = 5 * 60_000;

function rowOf(raw: Record<string, unknown> | null): ChannelRunProgressRow | null {
  if (raw == null) return null;
  const id = Number(raw.id);
  const sessionId = Number(raw.sessionId ?? raw.session_id);
  const executionId = String(raw.executionId ?? raw.execution_id ?? '');
  const kind = String(raw.triggerKind ?? raw.trigger_kind ?? '');
  if (!Number.isFinite(id) || !Number.isFinite(sessionId) || executionId === '' || kind === '') return null;
  const cardRaw = raw.cardId ?? raw.card_id;
  const botRaw = raw.botId ?? raw.bot_id;
  const messageRaw = raw.messageId ?? raw.message_id;
  const ownerRaw = raw.ownerUserId ?? raw.owner_user_id;
  return {
    id,
    channel: String(raw.channel ?? '') as ProgressChannel,
    sessionId,
    executionId,
    triggerKind: kind as TriggerKind,
    triggerRef: raw.triggerRef != null || raw.trigger_ref != null
      ? String(raw.triggerRef ?? raw.trigger_ref)
      : null,
    triggerLabel: String(raw.triggerLabel ?? raw.trigger_label ?? ''),
    botId: Number.isFinite(Number(botRaw)) && Number(botRaw) > 0 ? Number(botRaw) : null,
    cardId: cardRaw == null || cardRaw === '' ? null : String(cardRaw),
    targetHash: String(raw.targetHash ?? raw.target_hash ?? ''),
    ownerUserId: Number.isFinite(Number(ownerRaw)) && Number(ownerRaw) > 0 ? Number(ownerRaw) : null,
    state: String(raw.state ?? 'CREATING') as ChannelRunProgressState,
    messageId: Number.isFinite(Number(messageRaw)) && Number(messageRaw) > 0 ? Number(messageRaw) : null,
    error: raw.error == null ? null : String(raw.error),
    attempts: Number(raw.attempts ?? 0),
    startedAt: raw.startedAt != null || raw.started_at != null
      ? String(raw.startedAt ?? raw.started_at)
      : null,
  };
}

/** 目标指纹（方案 §8 target_hash）：绑定 id + 会话 + 通道组合快照，防止改绑后结果漂移。 */
export function progressTargetHash(botId: number | null, sessionId: number, channel: string): string {
  return `${channel}:${sessionId}:${botId ?? 'unknown'}`;
}

/**
 * 通道进度卡统一服务。
 * 通过 deps 注入通道 adapter 与兜底发送回调，本类自身不 import 任何通道模块。
 */
export class ChannelRunProgressService {
  private readonly adapters = new Map<ProgressChannel, ChannelProgressAdapter>();
  /** 进程内活跃句柄：终态/取消时同步清理，避免 dispose 泄漏。 */
  private readonly handles = new Map<string, TriggeredProgressHandle>();
  private recoverTimer: ReturnType<typeof setInterval> | null = null;

  private fallbackSender: ProgressFallbackSender | null = null;

  constructor(
    private readonly db: Db,
    fallback?: ProgressFallbackSender | null,
    private readonly options: { recoverIntervalMs?: number; now?: () => number } = {},
  ) {
    this.fallbackSender = fallback ?? null;
  }

  registerAdapter(adapter: ChannelProgressAdapter): void {
    this.adapters.set(adapter.channel, adapter);
  }

  /** 晚绑定兜底发送回调（装配顺序：pusher 在本服务构造后才齐备）。 */
  setFallbackSender(sender: ProgressFallbackSender | null): void {
    this.fallbackSender = sender;
  }

  /**
   * 卡片外路径已成功送达同一条结果（如 BackgroundReviewRunner 的 deliverIm 文本兜底）时，
   * 把账本行推进到终态，防止恢复扫描再 claim 重推（双发防护）。
   * 仅挂起态（CREATING/RUNNING/FALLBACK_*）生效；CARD_FINAL/FAILED/CANCELLED 不动。
   */
  async settleFallbackSent(sessionId: number, executionId: string, channel: ProgressChannel): Promise<void> {
    await this.db.execute(
      `UPDATE channel_run_progress SET state='FALLBACK_SENT', finished_at=NOW(3)
       WHERE channel=? AND session_id=? AND execution_id=?
         AND state IN ('CREATING','RUNNING','FALLBACK_REQUIRED','FALLBACK_SENDING')`,
      [channel, sessionId, executionId],
    ).catch((e) => console.warn(`触发进度卡账本终态推进失败, sessionId=${sessionId}: ${errorText(e)}`));
  }

  adapterOf(channel: ProgressChannel): ChannelProgressAdapter | null {
    return this.adapters.get(channel) ?? null;
  }

  /**
   * 触发执行开始时调用：登记账本并经 adapter 建卡。
   * 失败全部吞掉转 FALLBACK_REQUIRED（任务照常执行，最终结果走旧推送），不阻塞、不抛出。
   */
  async begin(ctx: TriggeredRunContext): Promise<TriggeredProgressHandle | null> {
    const adapter = this.adapters.get(ctx.source);
    if (adapter == null) return null;
    const key = progressKey(ctx.source, ctx.sessionId, ctx.executionId);
    // trigger_label 列为 VARCHAR(255)，多子代理名拼接可能超长：入库前截断，避免 ER_DATA_TOO_LONG 静默建卡失败。
    const label = triggerLabelOf(ctx.trigger).slice(0, 255);
    const existing = await this.findRow(ctx.source, ctx.sessionId, ctx.executionId);
    // 同一执行重入（重试已 CARD_FINAL 等）：不重复建卡，返回 null 让调用方走旧收尾口径。
    // FALLBACK_SENT 表示旧文本已兜底送达，同 executionId 重入也不得重置重建（否则旧文本+新卡双发，评审 P2-3）。
    if (existing != null && (TERMINAL_CARD_STATES.has(existing.state) || existing.state === 'FALLBACK_SENT')) return null;
    let targetHash: string | null = null;
    try {
      targetHash = await adapter.resolveTargetHash(ctx);
    } catch (e) {
      console.warn(`触发进度卡目标解析失败, sessionId=${ctx.sessionId} channel=${ctx.source}: ${errorText(e)}`);
    }
    if (targetHash == null) return null;
    try {
      if (existing == null) {
        await this.db.insert('channel_run_progress', {
          channel: ctx.source,
          sessionId: ctx.sessionId,
          executionId: ctx.executionId,
          triggerKind: ctx.trigger.kind,
          triggerRef: ctx.trigger.refId == null ? null : String(ctx.trigger.refId),
          triggerLabel: label,
          targetHash,
          ownerUserId: ctx.userId,
          state: 'CREATING',
          startedAt: new Date(),
        });
      } else if (existing.state === 'CREATING' || existing.state === 'FALLBACK_REQUIRED') {
        // 重试/重入复用本执行已有行：回到 CREATING 等待建卡结果。FALLBACK_SENT 已在上方按终态返回 null，不重置。
        await this.db.execute(
          `UPDATE channel_run_progress SET state='CREATING', trigger_label=?, error=NULL, finished_at=NULL
           WHERE id=? AND state IN ('CREATING','FALLBACK_REQUIRED')`,
          [label, existing.id],
        );
      } else {
        // RUNNING：已有活跃卡（同执行并发 begin），直接复用进程内句柄。
        const handle = this.handles.get(key);
        return handle ?? null;
      }
      const handle = await adapter.create(ctx, ctx.queuedCardId ?? null);
      if (handle == null) {
        await this.markFallbackRequired(ctx.source, ctx.sessionId, ctx.executionId, '适配器未创建进度卡');
        return null;
      }
      this.handles.set(key, handle);
      await this.db.execute(
        `UPDATE channel_run_progress SET state='RUNNING', card_id=?, bot_id=? WHERE channel=? AND session_id=? AND execution_id=?`,
        [handle.cardId, handle.botId ?? null, ctx.source, ctx.sessionId, ctx.executionId],
      );
      return handle;
    } catch (e) {
      console.warn(`触发进度卡创建失败, sessionId=${ctx.sessionId} channel=${ctx.source}: ${errorText(e)}`);
      await this.markFallbackRequired(ctx.source, ctx.sessionId, ctx.executionId, errorText(e)).catch(() => undefined);
      return null;
    }
  }

  /** 正常完成收口：卡片承担最终结果时账本 CARD_FINAL，返回 true 表示调用方跳过旧推送。 */
  async complete(
    ctx: Pick<TriggeredRunContext, 'sessionId' | 'executionId' | 'source'>, finalText: string, messageId?: number,
  ): Promise<ProgressTerminalOutcome> {
    return this.terminal(ctx, async (handle) => handle.complete(finalText, messageId), 'CARD_FINAL', null);
  }

  /** 失败收口：卡片呈现 FAILED；卡片失败时账本 FALLBACK_REQUIRED 让旧推送补发原因。 */
  async fail(
    ctx: Pick<TriggeredRunContext, 'sessionId' | 'executionId' | 'source'>, reason: string,
  ): Promise<ProgressTerminalOutcome> {
    return this.terminal(ctx, (handle) => handle.fail(reason), 'FAILED', reason);
  }

  /** 取消收口：不发送成功结果。 */
  async cancel(
    ctx: Pick<TriggeredRunContext, 'sessionId' | 'executionId' | 'source'>, interrupted = false,
  ): Promise<ProgressTerminalOutcome> {
    return this.terminal(ctx, (handle) => handle.cancel(interrupted), 'CANCELLED', null);
  }

  /**
   * 旧结果推送出口的去重闸门（方案 §5.2）：按 executionId 判定。
   * executionId 缺失时返回 passthrough（保持原行为，兼容日志由调用方记录）。
   */
  async claimFinalFallback(
    sessionId: number, executionId: string | null | undefined, channel: ProgressChannel,
  ): Promise<'skip' | 'sent' | 'defer' | 'passthrough' | 'released'> {
    if (executionId == null || executionId.trim() === '') return 'passthrough';
    const row = await this.findRow(channel, sessionId, executionId);
    return row == null ? 'passthrough' : this.claimRowFinalFallback(row);
  }

  /**
   * 按「会话最新账本行」判定的去重闸门：旧 pusher 只有 sessionId（无 executionId）。
   * 同会话执行串行（sessionLocks），最新行即本次执行；无行（普通用户消息）passthrough。
   * 注意：latest 行不属于本次触发执行时会错误跳过——但触发执行串行占用会话锁，
   * pusher 在其终态后立刻调用，此时最新行必然属于该执行（下一执行尚未开始）。
   */
  async claimFinalFallbackBySession(
    sessionId: number, channel: ProgressChannel,
  ): Promise<'skip' | 'sent' | 'defer' | 'passthrough' | 'released'> {
    const raw = await this.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM channel_run_progress WHERE channel=? AND session_id=? ORDER BY id DESC LIMIT 1',
      [channel, sessionId],
    ).catch(() => null);
    const row = rowOf(raw);
    return row == null ? 'passthrough' : this.claimRowFinalFallback(row);
  }

  private async claimRowFinalFallback(row: ChannelRunProgressRow): Promise<'skip' | 'sent' | 'defer' | 'passthrough' | 'released'> {
    if (row.state === 'CARD_FINAL') return 'skip';
    if (row.state === 'FAILED' || row.state === 'CANCELLED') return 'passthrough';
    if (row.state === 'RUNNING' || row.state === 'CREATING') return 'defer';
    if (row.state === 'FALLBACK_SENT') return 'skip';
    if (row.state === 'FALLBACK_SENDING') return 'defer';
    if (row.state !== 'FALLBACK_REQUIRED') return 'passthrough';
    if (this.fallbackSender == null) return 'passthrough';
    const { sessionId, channel } = row;
    // 兜底前重算目标指纹：改绑后不得把结果推回旧目标（方案 §8）。
    let hash: string | null = null;
    try {
      hash = await this.fallbackSender.targetHash(sessionId, channel, row.ownerUserId);
    } catch (e) {
      console.warn(`触发进度卡兜底目标重算失败, sessionId=${sessionId} channel=${channel}: ${errorText(e)}`);
    }
    if (hash == null || hash !== row.targetHash) {
      console.warn(`触发进度卡兜底目标漂移，跳过兜底推送, sessionId=${sessionId} channel=${channel}`);
      return 'released';
    }
    const claimed = await this.db.execute(
      `UPDATE channel_run_progress SET state='FALLBACK_SENDING', attempts=attempts+1
       WHERE id=? AND state='FALLBACK_REQUIRED' AND attempts < ?`,
      [row.id, FALLBACK_MAX_ATTEMPTS],
    );
    if (!claimed.affectedRows) return 'defer';
    try {
      await this.fallbackSender.send(sessionId, channel);
    } catch (e) {
      await this.db.execute(
        `UPDATE channel_run_progress SET state='FALLBACK_REQUIRED', error=?, finished_at=NULL WHERE id=? AND state='FALLBACK_SENDING'`,
        [errorText(e), row.id],
      ).catch(() => undefined);
      console.warn(`触发进度卡兜底推送失败, sessionId=${sessionId} channel=${channel}: ${errorText(e)}`);
      return 'released';
    }
    await this.db.execute(
      `UPDATE channel_run_progress SET state='FALLBACK_SENT', finished_at=NOW(3) WHERE id=? AND state='FALLBACK_SENDING'`,
      [row.id],
    ).catch(() => undefined);
    return 'sent';
  }

  /** 启动 + 周期恢复扫描（方案 §9.1）：只补可见状态，不重跑模型。 */
  async recover(): Promise<void> {
    const nowMs = (this.options.now ?? (() => Date.now()))();
    // CREATING 超时：卡片 API 无响应/进程中断，转兜底（active 映射无 cardId，不生成新卡）。
    await this.db.execute(
      `UPDATE channel_run_progress SET state='FALLBACK_REQUIRED', error='创建超时'
       WHERE state='CREATING' AND started_at < NOW(3) - INTERVAL ? SECOND`,
      [Math.floor(CREATING_STALE_MS / 1000)],
    ).catch((e) => console.warn(`channel_run_progress CREATING 超时扫描失败: ${errorText(e)}`));
    // RUNNING 且账本无进程内句柄超过窗口：执行已随进程中断结束，卡片停在「执行中」。
    // 恢复动作：直接把卡补成 FAILED（不重跑模型），旧推送按 FAILED 口径接手（attempts 有限）。
    const stale = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM channel_run_progress WHERE state='RUNNING' AND started_at < NOW(3) - INTERVAL ? SECOND LIMIT 32`,
      [Math.floor(RUNNING_STALE_MS / 1000)],
    ).catch(() => []);
    for (const raw of stale) {
      const row = rowOf(raw);
      if (row == null) continue;
      const key = progressKey(row.channel, row.sessionId, row.executionId);
      if (this.handles.has(key)) continue; // 进程内仍活着：跳过
      // 长任务（> RUNNING_STALE_MS）但会话仍在 RUNNING 相位：不是孤儿，跳过等终态。
      const sessionPhase = await this.db.queryOne<{ phase: string }>(
        'SELECT phase FROM session WHERE id=? LIMIT 1', [row.sessionId],
      ).catch((e) => {
        // 查询异常保守跳过（评审 P2-8）：误标活跃执行的账本会让卡片永久停在「执行中」。
        console.warn(`触发进度卡恢复会话相位查询失败, sessionId=${row.sessionId}: ${errorText(e)}`);
        return { phase: 'RUNNING' };
      });
      if (sessionPhase?.phase === 'RUNNING' || sessionPhase?.phase === 'RESUMING' || sessionPhase?.phase === 'WAITING_APPROVAL') continue;
      await this.db.execute(
        `UPDATE channel_run_progress SET state='FALLBACK_REQUIRED', error='执行中断，卡片未收口' WHERE id=? AND state='RUNNING'`,
        [row.id],
      ).catch(() => undefined);
      console.warn(`触发进度卡恢复：执行中断未收口, sessionId=${row.sessionId} channel=${row.channel} executionId=${row.executionId}`);
    }
    // FALLBACK_REQUIRED 到期：由注入的兜底回调接手（CAS 防并发）。
    if (this.fallbackSender == null) return;
    const due = await this.db.query<Record<string, unknown>>(
      `SELECT * FROM channel_run_progress WHERE state='FALLBACK_REQUIRED' AND attempts < ? AND started_at < NOW(3) LIMIT 16`,
      [FALLBACK_MAX_ATTEMPTS],
    ).catch(() => []);
    for (const raw of due) {
      const row = rowOf(raw);
      if (row == null) continue;
      await this.claimFinalFallback(row.sessionId, row.executionId, row.channel).catch(() => undefined);
    }
    void nowMs;
  }

  /** 启动周期扫描（对齐 SessionDispatchCoordinator.sweep 的节流口径）。 */
  startRecovery(): void {
    if (this.recoverTimer != null) return;
    this.recoverTimer = setInterval(() => void this.recover().catch(() => undefined), this.options.recoverIntervalMs ?? 60_000).unref?.();
    void this.recover().catch(() => undefined);
  }

  stopRecovery(): void {
    if (this.recoverTimer == null) return;
    clearInterval(this.recoverTimer);
    this.recoverTimer = null;
  }

  /** 释放进程内句柄（终态后调用）；不清账本。 */
  disposeHandle(channel: ProgressChannel, sessionId: number, executionId: string): void {
    const key = progressKey(channel, sessionId, executionId);
    const handle = this.handles.get(key);
    if (handle == null) return;
    this.handles.delete(key);
    try {
      handle.dispose();
    } catch { /* dispose 只影响进程内状态 */ }
  }

  private async terminal(
    ctx: Pick<TriggeredRunContext, 'sessionId' | 'executionId' | 'source'>,
    action: (handle: TriggeredProgressHandle) => Promise<boolean>,
    successState: ChannelRunProgressState,
    error: string | null,
  ): Promise<ProgressTerminalOutcome> {
    const row = await this.findRow(ctx.source, ctx.sessionId, ctx.executionId);
    if (row == null || row.state !== 'RUNNING') return { cardOwnsResult: false };
    const key = progressKey(ctx.source, ctx.sessionId, ctx.executionId);
    const handle = this.handles.get(key);
    let ok = false;
    if (handle != null) {
      try {
        ok = await action(handle);
      } catch (e) {
        console.warn(`触发进度卡终态更新失败, sessionId=${ctx.sessionId} channel=${ctx.source}: ${errorText(e)}`);
      }
    }
    this.disposeHandle(ctx.source, ctx.sessionId, ctx.executionId);
    if (ok) {
      await this.db.execute(
        `UPDATE channel_run_progress SET state=?, message_id=COALESCE(?, message_id), error=?, finished_at=NOW(3)
         WHERE id=? AND state='RUNNING'`,
        [successState, null, error, row.id],
      ).catch(() => undefined);
      return { cardOwnsResult: true };
    }
    await this.markFallbackRequired(ctx.source, ctx.sessionId, ctx.executionId, error ?? '终态卡更新失败');
    return { cardOwnsResult: false };
  }

  /** 终态/建卡失败转兜底：卡片更新失败但结果未呈现，旧推送出口可以接手。 */
  async markFallbackRequired(channel: ProgressChannel, sessionId: number, executionId: string, error: string | null): Promise<void> {
    await this.db.execute(
      `UPDATE channel_run_progress SET state='FALLBACK_REQUIRED', error=?
       WHERE channel=? AND session_id=? AND execution_id=? AND state IN ('CREATING','RUNNING')`,
      [error == null || error.trim() === '' ? null : error.slice(0, 500), channel, sessionId, executionId],
    ).catch((e) => console.warn(`触发进度卡兜底标记失败, sessionId=${sessionId}: ${errorText(e)}`));
  }

  private async findRow(channel: ProgressChannel, sessionId: number, executionId: string): Promise<ChannelRunProgressRow | null> {
    const raw = await this.db.queryOne<Record<string, unknown>>(
      'SELECT * FROM channel_run_progress WHERE channel=? AND session_id=? AND execution_id=? LIMIT 1',
      [channel, sessionId, executionId],
    ).catch(() => null);
    return rowOf(raw);
  }
}

function progressKey(channel: ProgressChannel, sessionId: number, executionId: string): string {
  return `${channel}:${sessionId}:${executionId}`;
}
