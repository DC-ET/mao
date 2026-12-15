import type { MessageQueue, MessageQueueSource } from './types.js';
import type { MessageQueueRepository } from './message-queue.repository.js';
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
