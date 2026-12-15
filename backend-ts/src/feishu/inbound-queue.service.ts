import type { FeishuInboundQueueRow, FeishuTaskQueuePort, FeishuCardActionPort } from './types.js';
import type { FeishuInboundQueueRepository } from './inbound-queue.repository.js';
import { errorText } from '../common/errors.js';

/**
 * 队列变化钩子：用于向 web/桌面端推送 `inbound_queue_updated`。
 * 通过对象属性晚绑定（装配时先构造 service，handler 就绪后再赋值 onChanged），避免构造顺序死锁。
 */
export interface FeishuQueueChangeHooks {
  onChanged?: (sessionId: number) => void;
}

/**
 * 飞书入站任务队列服务：FIFO 排队 + CAS 认领 + 跳队首 + 取消 + 启动恢复。
 * 实现 FeishuTaskQueuePort（handler 消费）与 FeishuCardActionPort（卡片按钮回调）两个端口。
 */
export class FeishuTaskQueueService implements FeishuTaskQueuePort, FeishuCardActionPort {
  constructor(
    private readonly repo: FeishuInboundQueueRepository,
    private readonly hooks: FeishuQueueChangeHooks = {},
  ) {}

  /** 队列变化通知（尽力而为：不阻塞队列主流程，异常只记日志）。 */
  private notify(sessionId: number | null | undefined): void {
    if (sessionId == null) return;
    try {
      this.hooks.onChanged?.(sessionId);
    } catch (error) {
      console.warn(`飞书队列变化通知失败, sessionId=${sessionId}: ${errorText(error)}`);
    }
  }

  async enqueue(params: {
    sessionId: number;
    botId: number;
    messageId: string;
    senderOpenId: string;
    maoUserId: number | null;
    payload: string;
    summary?: string | null;
    senderLabel?: string | null;
    imageCount?: number;
    fileCount?: number;
  }): Promise<number> {
    try {
      const id = await this.repo.transaction(async (tx) => {
        // 负 rank 专用于已授权的「立即发送」，普通项不得继承。
        const maxRank = Math.max(0, await tx.findMaxRankForUpdate(params.sessionId));
        const existing = await tx.findByBotAndMessage(params.botId, params.messageId);
        if (existing != null) return existing.id;
        return tx.insert({
          botId: params.botId,
          sessionId: params.sessionId,
          messageId: params.messageId,
          cardMessageId: null,
          senderOpenId: params.senderOpenId,
          maoUserId: params.maoUserId,
          rankNo: maxRank + 1,
          status: 'QUEUED',
          payload: params.payload,
          summary: params.summary ?? null,
          senderLabel: params.senderLabel ?? null,
          imageCount: params.imageCount ?? 0,
          fileCount: params.fileCount ?? 0,
        });
      });
      this.notify(params.sessionId);
      return id;
    } catch (error) {
      // 唯一键冲突等并发重复入队（事件重投 / 双实例竞争）：查询已有行，视为已入队（幂等）。
      console.warn(`飞书消息入队冲突，回退查找已有行, botId=${params.botId}, messageId=${params.messageId}`, error);
      const existing = await this.repo.findByBotAndMessage(params.botId, params.messageId);
      if (existing != null) {
        this.notify(existing.sessionId);
        return existing.id;
      }
      throw error;
    }
  }

  async setCardMessageId(id: number, cardMessageId: string): Promise<void> {
    await this.repo.setCardMessageId(id, cardMessageId);
  }

  async hasMessage(botId: number, messageId: string): Promise<boolean> {
    return (await this.repo.findByBotAndMessage(botId, messageId)) != null;
  }

  peekNext(sessionId: number) { return this.repo.peekNext(sessionId); }

  async claimNext(sessionId: number, expectedId?: number): Promise<FeishuInboundQueueRow | null> {
    const row = await this.repo.claimNextQueued(sessionId, expectedId);
    // 认领成功后该行从「排队」消失，面板需要刷新（与随后 user_message_saved 的顺序不作保证）。
    if (row != null) this.notify(sessionId);
    return row;
  }

  async complete(id: number, sessionId?: number): Promise<void> {
    // 调用方（executeQueued）手里有 row.sessionId，正常路径不需要额外查询；
    // 未透传时在删行前补查一次，否则删完就取不到 sessionId 了。
    let resolved = sessionId ?? null;
    if (resolved == null) {
      const row = await this.repo.findById(id).catch(() => null);
      resolved = row?.sessionId ?? null;
    }
    await this.repo.deleteById(id);
    this.notify(resolved);
  }

  hasPending(sessionId: number): Promise<boolean> {
    return this.repo.countPending(sessionId).then((n) => n > 0);
  }

  findByCardMessageId(cardMessageId: string): Promise<FeishuInboundQueueRow | null> {
    return this.repo.findByCardMessageId(cardMessageId);
  }

  async jumpToFront(id: number): Promise<boolean> {
    const result = await this.repo.jumpToFront(id);
    if (result.ok) this.notify(result.sessionId);
    return result.ok;
  }

  async cancel(id: number): Promise<'CANCELLED' | 'ALREADY_STARTED' | 'NOT_FOUND'> {
    const row = await this.repo.findById(id);
    if (row == null) return 'NOT_FOUND';
    if (row.status === 'RUNNING') return 'ALREADY_STARTED';
    if (row.status !== 'QUEUED') return 'NOT_FOUND';
    const ok = await this.repo.cancelQueued(id);
    if (!ok) return 'ALREADY_STARTED';
    await this.repo.deleteById(id);
    this.notify(row.sessionId);
    return 'CANCELLED';
  }

  /** 启动恢复：对每条 RUNNING 行按「消息是否已写入会话历史」分支——
   *  已落库 → 删除行（该消息由 CrashRecovery 从历史重放，删除避免恢复后再重复消费）；
   *  未落库 → 复位为 QUEUED（消息从未持久化，无法恢复，由队列重新消费，保证不丢）。
   *  再清理终态行，返回有待消费 QUEUED 行的 sessionId 集合。 */
  async hydrate(): Promise<number[]> {
    const running = await this.repo.listRunning();
    for (const row of running) {
      const persisted = await this.repo.findPersistedMessageByQueueId(row.sessionId, row.id);
      if (persisted != null) {
        await this.repo.deleteById(row.id);
      } else {
        await this.repo.resetRunningToQueued(row.id);
      }
    }
    await this.repo.deleteTerminal();
    const rows = await this.repo.listRecoverable();
    return [...new Set(rows.map((r) => r.sessionId))];
  }
}
