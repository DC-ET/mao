import type { DingtalkCardActionPort, DingtalkInboundQueueRow, DingtalkTaskQueuePort } from './types.js';
import type { DingtalkInboundQueueRepository } from './inbound-queue.repository.js';

export class DingtalkTaskQueueService implements DingtalkTaskQueuePort, DingtalkCardActionPort {
  constructor(private readonly repo: DingtalkInboundQueueRepository) {}

  async enqueue(params: {
    sessionId: number;
    botId: number;
    messageId: string;
    senderUserid: string;
    maoUserId: number | null;
    payload: string;
  }): Promise<{ id: number; rankNo: number | null }> {
    try {
      return await this.repo.transaction(async (tx) => {
        // 负 rank 专用于已授权的「立即发送」，普通项不得继承。
        const maxRank = Math.max(0, await tx.findMaxRankForUpdate(params.sessionId));
        const existing = await tx.findByBotAndMessage(params.botId, params.messageId);
        if (existing != null) return { id: existing.id, rankNo: existing.rankNo };
        return { id: await tx.insert({
          botId: params.botId,
          sessionId: params.sessionId,
          messageId: params.messageId,
          outTrackId: null,
          senderUserid: params.senderUserid,
          maoUserId: params.maoUserId,
          rankNo: maxRank + 1,
          status: 'QUEUED',
          payload: params.payload,
        }), rankNo: maxRank + 1 };
      });
    } catch (error) {
      console.warn(`钉钉消息入队冲突，回退查找已有行, botId=${params.botId}, messageId=${params.messageId}`, error);
      const existing = await this.repo.findByBotAndMessage(params.botId, params.messageId);
      if (existing != null) return { id: existing.id, rankNo: existing.rankNo };
      throw error;
    }
  }

  setOutTrackId(id: number, outTrackId: string): Promise<void> {
    return this.repo.setOutTrackId(id, outTrackId);
  }

  async hasMessage(botId: number, messageId: string): Promise<boolean> {
    return (await this.repo.findByBotAndMessage(botId, messageId)) != null;
  }

  peekNext(sessionId: number) { return this.repo.peekNext(sessionId); }

  discardQueued(sessionId: number) { return this.repo.discardQueued(sessionId); }

  claimNext(sessionId: number, expectedId?: number): Promise<DingtalkInboundQueueRow | null> {
    return this.repo.claimNextQueued(sessionId, expectedId);
  }

  async complete(id: number): Promise<void> {
    await this.repo.deleteById(id);
  }

  hasPending(sessionId: number): Promise<boolean> {
    return this.repo.countPending(sessionId).then((n) => n > 0);
  }

  findByOutTrackId(outTrackId: string): Promise<DingtalkInboundQueueRow | null> {
    return this.repo.findByOutTrackId(outTrackId);
  }

  findById(id: number): Promise<DingtalkInboundQueueRow | null> {
    return this.repo.findById(id);
  }

  jumpToFront(id: number): Promise<boolean> {
    return this.repo.jumpToFront(id);
  }

  async cancel(id: number): Promise<'CANCELLED' | 'ALREADY_STARTED' | 'NOT_FOUND'> {
    const row = await this.repo.findById(id);
    if (row == null) return 'NOT_FOUND';
    if (row.status === 'RUNNING') return 'ALREADY_STARTED';
    if (row.status !== 'QUEUED') return 'NOT_FOUND';
    const ok = await this.repo.cancelQueued(id);
    if (!ok) return 'ALREADY_STARTED';
    await this.repo.deleteById(id);
    return 'CANCELLED';
  }

  async hydrate(): Promise<number[]> {
    const running = await this.repo.listRunning();
    for (const row of running) {
      const persisted = await this.repo.findPersistedMessageByQueueId(row.sessionId, row.id);
      if (persisted != null) await this.repo.deleteById(row.id);
      else await this.repo.resetRunningToQueued(row.id);
    }
    await this.repo.deleteTerminal();
    const rows = await this.repo.listRecoverable();
    return [...new Set(rows.map((r) => r.sessionId))];
  }
}
