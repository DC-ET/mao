import type { MessageQueue, MessageQueueSource } from './types.js';
import type { MessageQueueRepository } from './message-queue.repository.js';
import { OPEN_RUN_MESSAGE_MAX_LENGTH } from '../common/limits.js';

/**
 * 哨兵排队消息的入队模式（技术方案 2026-12-15 §4.1）：
 * - always：命中可合并队尾就追加，否则插入新的一条；
 * - onlyIfMatching：只在命中可合并队尾时写入，否则不写任何数据（空闲探测用）。
 */
export type SignalEnqueueMode = 'always' | 'onlyIfMatching';
export type SignalEnqueueOutcome = 'merged' | 'inserted' | 'miss';

export interface SignalQueueInput {
  sessionId: number;
  userId: number;
  content: string;
  /** 稳定的哨兵主键：同名、同模板、同 Agent 都不能代替它 */
  watcherId: number;
  /** 本次触发时间（上海时间、秒精度），仅在合并时作为正文时间头 */
  triggeredAt: string;
  /**
   * 触发种类（V243）：缺省/'CHANGE'=普通变化触发（可合并）；'CHECK'=自动停用排查触发，
   * 恒独立成条（kind 不落库，独立成条靠插入分支不写 signal_watcher_id 合并身份保证：
   * 合并判定要求双方都有身份，身份缺失的行双向不可合并，恢复回补也保持 null）。
   */
  kind?: 'CHANGE' | 'CHECK';
}

/** 合并后的段首时间头：单条排队保持原文，第一次合并才把两段时间都写进正文。 */
export function signalTriggerHeader(triggeredAt: string): string {
  return `--- 哨兵触发 ${triggeredAt} ---`;
}

/** 队尾是否可与本次触发合并：同用户、同会话、同哨兵的 SIGNAL 纯文本且仍在排队。 */
function isMergeableSignalTail(tail: MessageQueue, input: SignalQueueInput): boolean {
  return tail.status === 'PENDING'
    && tail.sourceType === 'SIGNAL'
    && tail.signalWatcherId != null
    && tail.signalWatcherId === input.watcherId
    && tail.userId != null
    && tail.userId === input.userId
    && (tail.images == null || tail.images === '')
    // 插队行（V244）永不被合并：独立成条，也不与排队的变化触发拼接
    && (tail.signalInterrupt ?? 0) === 0
    // 排查触发（CHECK，V243）不参与合并：独立成条，也不与排队的变化触发拼接
    && input.kind !== 'CHECK';
}

/**
 * 构造追加后的候选正文（技术方案 2026-12-15 §3.2）：首条只在第一次合并时补时间头，
 * 之后每次追加「空行 + 时间头 + 完整 prompt」；不重排、不去重、不做摘要。
 */
export function mergeSignalPrompt(tail: MessageQueue, triggeredAt: string, prompt: string): string {
  const existing = tail.content ?? '';
  const head = tail.signalSingleTriggeredAt != null
    ? `${signalTriggerHeader(tail.signalSingleTriggeredAt)}\n${existing}`
    : existing;
  return `${head}\n\n${signalTriggerHeader(triggeredAt)}\n${prompt}`;
}
export class MessageQueueService {
  constructor(private readonly repo: MessageQueueRepository) {}

  async enqueue(
    sessionId: number,
    userId: number,
    content: string,
    images: string | null,
    scheduledTaskId?: number | null,
    source?: MessageQueueSource | null,
    openTriggerId?: number | null,
    openCallLogId?: number | null,
  ): Promise<MessageQueue> {
    // 事务 + FOR UPDATE 锁住队尾，避免并发 enqueue 读到相同 max(sort_order) 产生重复排序值
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(sessionId)) throw new Error('会话不存在');
      await tx.bumpRevision(sessionId);
      const last = await tx.findLastPendingForUpdate(sessionId);
      const maxOrder = last?.sortOrder ?? 0;
      const item: MessageQueue = {
        sessionId,
        userId,
        content,
        images,
        sortOrder: maxOrder + 1,
        status: 'PENDING',
        scheduledTaskId: scheduledTaskId ?? null,
        // 未显式给 source 的定时任务入队按 SCHEDULED 落列（新写入全量盖来源，NULL 仅存量行）
        sourceType: source ?? (scheduledTaskId != null ? 'SCHEDULED' : null),
        openTriggerId: openTriggerId ?? null,
        openCallLogId: openCallLogId ?? null,
      };
      await tx.insert(item);
      return item;
    });
  }

  /**
   * 哨兵触发入队（技术方案 2026-12-15 §4.1）：同一事务内锁会话、锁队尾，决定「追加到
   * 队尾」还是「另插一条」。锁序与出队/删除/拖动一致；锁内不发 WS、不调用 Agent。
   * 返回 merged/inserted 时数据已提交，调用方提交后再刷新队列；miss 表示未写入任何数据。
   */
  async enqueueSignal(input: SignalQueueInput, mode: SignalEnqueueMode): Promise<SignalEnqueueOutcome> {
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(input.sessionId)) throw new Error('会话不存在');
      const tail = await tx.findLastPendingForUpdate(input.sessionId);
      if (tail != null && isMergeableSignalTail(tail, input)) {
        const merged = mergeSignalPrompt(tail, input.triggeredAt, input.content);
        // 用最终拼好的字符串判长：含首段时间头、分隔线与换行；等于上限可合并。
        if (merged.length <= OPEN_RUN_MESSAGE_MAX_LENGTH) {
          const affected = await tx.updateSignalContent(
            tail.id!, input.sessionId, input.userId, input.watcherId, merged, null,
          );
          // 条件更新被并发认领/删除挡下时受影响行数为 0：回滚本次触发，不盲目再插一条。
          if (affected !== 1) throw new Error('队列消息已被消费或删除');
          await tx.bumpRevision(input.sessionId);
          return 'merged';
        }
      } else if (mode === 'onlyIfMatching') {
        return 'miss';
      }
      // 队列仍按 max(sort_order)+1 追加，与通用 enqueue 同口径。
      // CHECK 排查触发（V243）不写 signal_watcher_id 合并身份：排队中或恢复回补后
      // 都不可被后续变化触发合并、也不会吞并别条（合并判定要求双方身份相同且非空）。
      const isCheck = input.kind === 'CHECK';
      await tx.insert({
        sessionId: input.sessionId,
        userId: input.userId,
        content: input.content,
        images: null,
        sortOrder: (tail?.sortOrder ?? 0) + 1,
        status: 'PENDING',
        scheduledTaskId: null,
        sourceType: 'SIGNAL',
        openTriggerId: null,
        openCallLogId: null,
        signalWatcherId: isCheck ? null : input.watcherId,
        signalSingleTriggeredAt: isCheck ? null : input.triggeredAt,
      });
      await tx.bumpRevision(input.sessionId);
      return 'inserted';
    });
  }

  /**
   * 哨兵插队消息入队（V244）：插到「已有插队带（signal_interrupt=1）末尾之后、第一条普通
   * 消息之前」，并把全部待处理行 sort_order 重排为 1..n。全量行锁与 moveToIndex 同口径，
   * 死锁有限重试；不参与合并，也不修改任何已有行的正文/来源/标记。
   * CHECK 排查触发不写合并身份（与 enqueueSignal 同口径），回补后也不会变成可合并项。
   */
  async enqueueSignalInterrupt(input: SignalQueueInput): Promise<{ queueId: number }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.enqueueSignalInterruptOnce(input);
      } catch (e) {
        if (attempt < 2 && isLockConflictError(e)) continue;
        throw e;
      }
    }
  }

  private async enqueueSignalInterruptOnce(input: SignalQueueInput): Promise<{ queueId: number }> {
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(input.sessionId)) throw new Error('会话不存在');
      const items = await tx.listPendingForUpdate(input.sessionId);
      // 插队带 = 队首连续 signalInterrupt=1 的行：新项插到带末尾、第一条普通消息之前。
      // 用户拖动可能把普通行排到插队行前面；此时按「队首连续段」口径插到最前，不排到普通消息之后。
      let insertIndex = 0;
      while (insertIndex < items.length && (items[insertIndex].signalInterrupt ?? 0) !== 0) {
        insertIndex += 1;
      }
      const isCheck = input.kind === 'CHECK';
      const newItem: MessageQueue = {
        sessionId: input.sessionId,
        userId: input.userId,
        content: input.content,
        images: null,
        sortOrder: insertIndex + 1,
        status: 'PENDING',
        scheduledTaskId: null,
        sourceType: 'SIGNAL',
        openTriggerId: null,
        openCallLogId: null,
        signalWatcherId: isCheck ? null : input.watcherId,
        signalSingleTriggeredAt: isCheck ? null : input.triggeredAt,
        signalInterrupt: 1,
      };
      const queueId = await tx.insert(newItem);
      const ordered = items.slice();
      ordered.splice(insertIndex, 0, newItem);
      for (let i = 0; i < ordered.length; i++) {
        if (ordered[i].sortOrder !== i + 1) {
          ordered[i].sortOrder = i + 1;
          await tx.updateById(ordered[i]);
        }
      }
      await tx.bumpRevision(input.sessionId);
      return { queueId };
    });
  }

  /** 将消息插回队头（用于 auto-consume 失败补偿），取队首 order-1 保证排在所有现存消息之前。 */
  async enqueueHead(
    sessionId: number,
    userId: number,
    content: string,
    images: string | null,
    scheduledTaskId?: number | null,
    source?: MessageQueueSource | null,
    openTriggerId?: number | null,
    openCallLogId?: number | null,
    // 哨兵身份与单条时间原样回补（技术方案 2026-12-15 §4.2）：回补不重新合并、不重算触发。
    signalWatcherId?: number | null,
    signalSingleTriggeredAt?: string | null,
    // 插队标记原样回补（V244）：回补后的插队项仍不参与合并。
    signalInterrupt?: number | null,
  ): Promise<void> {
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(sessionId)) throw new Error('会话不存在');
      await tx.bumpRevision(sessionId);
      const first = await tx.findFirstPendingForUpdate(sessionId);
      const minOrder = first?.sortOrder ?? 1;
      await tx.insert({
        sessionId,
        userId,
        content,
        images,
        sortOrder: minOrder - 1,
        status: 'PENDING',
        scheduledTaskId: scheduledTaskId ?? null,
        sourceType: source ?? (scheduledTaskId != null ? 'SCHEDULED' : null),
        openTriggerId: openTriggerId ?? null,
        openCallLogId: openCallLogId ?? null,
        signalWatcherId: signalWatcherId ?? null,
        signalSingleTriggeredAt: signalSingleTriggeredAt ?? null,
        signalInterrupt: signalInterrupt ?? 0,
      });
    });
  }

  /** 预约成功后再取队头。在同一父锁下复核 run 和队头，竞争失败不能顺带取下一条。 */
  async dequeue(sessionId: number, reservation?: { runId: string; headId: number }): Promise<MessageQueue | null> {
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(sessionId, reservation?.runId)) return null;
      const head = await tx.findFirstPendingForUpdate(sessionId);
      if (!head || (reservation && head.id !== reservation.headId)) return null;
      if (reservation) await tx.claim(head, reservation.runId);
      else {
        head.status = 'DELETED';
        await tx.updateById(head);
      }
      await tx.bumpRevision(sessionId);
      return head;
    });
  }

  /** 用户删除和手动提升竞争时只允许一个调用方结算这条消息。 */
  async delete(queueId: number, runId?: string): Promise<boolean> {
    return this.repo.transaction(async (tx) => {
      const sessionId = (await tx.findById(queueId))?.sessionId;
      if (sessionId == null || !await tx.lockSession(sessionId, runId)) return false;
      const item = await tx.findByIdForUpdate(queueId);
      if (!item || item.sessionId !== sessionId || item.status !== 'PENDING') return false;
      if (runId != null) await tx.claim(item, runId);
      else {
        item.status = 'DELETED';
        await tx.updateById(item);
      }
      await tx.bumpRevision(sessionId);
      return true;
    });
  }

  /**
   * 手动发送：锁内取最新正文并认领（技术方案 2026-12-15 §4.2）。预读只用于判断能否发起
   * 操作；真正交给 Agent 的正文必须来自同一次读取与认领，避免漏掉预读之后提交的追加段。
   */
  async takeById(sessionId: number, queueId: number, runId?: string): Promise<MessageQueue | null> {
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(sessionId, runId)) return null;
      const item = await tx.takeById(sessionId, queueId, runId);
      if (item == null) return null;
      await tx.bumpRevision(sessionId);
      return item;
    });
  }

  async saveClaimedMessage(sessionId: number, queueId: number, runId: string, content: unknown) {
    return this.repo.transaction(async tx => {
      if (!await tx.lockSession(sessionId, runId)) throw new Error('队列预约已失效');
      return tx.saveClaimedMessage(sessionId, queueId, runId, content);
    });
  }

  async startClaimedMessage(sessionId: number, runId: string): Promise<void> {
    await this.repo.transaction(async tx => {
      if (!await tx.lockSession(sessionId, runId)) throw new Error('队列预约已失效');
      await tx.startClaimedMessage(sessionId, runId);
    });
  }

  /** 提交失败时恢复原行与撤销 USER 在同一事务，不以正文或时间推断归属。 */
  async restore(sessionId: number, queueId: number, runId: string): Promise<void> {
    await this.repo.transaction(async tx => {
      if (!await tx.lockSession(sessionId, runId, true)) throw new Error('队列预约已失效');
      const item = await tx.findByIdForUpdate(queueId);
      if (item?.sessionId === sessionId && item.status === 'CLAIMED') await tx.recoverClaim(sessionId, runId);
    });
  }

  /** 将消息移动到目标下标（0 = 队首），越界下标收敛到边界，队列规模小可全量重排。 */
  async moveToIndex(queueId: number, targetIndex: number): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.moveToIndexOnce(queueId, targetIndex);
        return;
      } catch (e) {
        // 并发移动/入队与全量行锁交叉时可能触发 InnoDB 死锁；
        // 死锁由 InnoDB 即时检测并回滚一侧，基于最新状态有限重试，避免 WS 层表现为静默失败。
        // 锁等待超时不重试：等待本身已耗时 innodb_lock_wait_timeout，立即重试会进一步挂起请求。
        if (attempt < 2 && isLockConflictError(e)) continue;
        throw e;
      }
    }
  }

  private async moveToIndexOnce(queueId: number, targetIndex: number): Promise<void> {
    // 事务内用单条 SELECT ... FOR UPDATE 锁定会话全部 pending 行：移动会区间改写多行
    // sort_order，仅锁两行挡不住并发 enqueue/reorder 产生重复排序值；固定排序加锁也
    // 让并发 moveToIndex 之间不再死锁。队列长度为用户可见量级，全量锁定开销可忽略。
    await this.repo.transaction(async (tx) => {
      const located = await tx.findById(queueId);
      if (located == null || located.sessionId == null) {
        return;
      }
      if (!await tx.lockSession(located.sessionId)) return;
      const items = await tx.listPendingForUpdate(located.sessionId);
      const from = items.findIndex((item) => item.id === queueId);
      // 不在 pending 集合内：已被消费或删除，静默忽略
      if (from < 0) {
        return;
      }
      const to = Math.max(0, Math.min(items.length - 1, targetIndex));
      if (from === to) {
        return;
      }
      await tx.bumpRevision(located.sessionId);
      const [moved] = items.splice(from, 1);
      items.splice(to, 0, moved);
      for (let i = 0; i < items.length; i++) {
        if (items[i].sortOrder !== i + 1) {
          items[i].sortOrder = i + 1;
          await tx.updateById(items[i]);
        }
      }
    });
  }

  listPending(sessionId: number): Promise<MessageQueue[]> {
    return this.repo.listPending(sessionId);
  }

  getById(queueId: number): Promise<MessageQueue | null> {
    return this.repo.findById(queueId);
  }

  clear(sessionId: number): Promise<void> {
    return this.repo.transaction(async (tx) => {
      if (!await tx.lockSession(sessionId)) return;
      await tx.clearPending(sessionId);
      await tx.bumpRevision(sessionId);
    });
  }
}

/** MySQL 死锁错误码：InnoDB 即时检测并自动回滚一侧，可基于最新状态立即重试。 */
function isLockConflictError(e: unknown): boolean {
  if (typeof e !== 'object' || e == null || !('code' in e)) {
    return false;
  }
  return (e as { code?: unknown }).code === 'ER_LOCK_DEADLOCK';
}
