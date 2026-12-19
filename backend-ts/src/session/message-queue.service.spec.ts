import { describe, expect, it, vi } from 'vitest';
import { MessageQueueService, mergeSignalPrompt } from './message-queue.service.js';
import type { MessageQueueRepository } from './message-queue.repository.js';
import type { MessageQueue } from './types.js';
import { OPEN_RUN_MESSAGE_MAX_LENGTH } from '../common/limits.js';

function queue(id: number, sessionId: number, order: number, status: string): MessageQueue {
  return { id, sessionId, sortOrder: order, status };
}

describe('MessageQueueService', () => {
  const repo = {
    claim: vi.fn(async (item: MessageQueue) => { item.status = 'CLAIMED'; }),
    recoverClaim: vi.fn(),
    lockSession: vi.fn(async () => true),
    bumpRevision: vi.fn(),
    findByIdForUpdate: vi.fn(),
    findById: vi.fn(),
    insert: vi.fn(async (item) => {
      item.id = 99;
      return 99;
    }),
    updateById: vi.fn(),
    findLastPending: vi.fn(),
    findHeadPending: vi.fn(),
    listPending: vi.fn(),
    listPendingForUpdate: vi.fn(),
    clearPending: vi.fn(),
    findLastPendingForUpdate: vi.fn(),
    findFirstPendingForUpdate: vi.fn(),
    updateSignalContent: vi.fn(async () => 1),
    takeById: vi.fn(),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(repo)),
  };
  const service = new MessageQueueService(repo as unknown as MessageQueueRepository);

  it('enqueueAppendsAfterLastPendingItem', async () => {
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(queue(1, 10, 4, 'PENDING'));
    const item = await service.enqueue(10, 20, 'hello', '[img]');
    expect(item.sessionId).toBe(10);
    expect(item.userId).toBe(20);
    expect(item.content).toBe('hello');
    expect(item.images).toBe('[img]');
    expect(item.sortOrder).toBe(5);
    expect(item.status).toBe('PENDING');
    expect(repo.insert).toHaveBeenCalledWith(item);
  });

  it('enqueueHeadInsertsBeforeCurrentHead', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findFirstPendingForUpdate).mockResolvedValue(queue(2, 10, 1, 'PENDING'));
    await service.enqueueHead(10, 20, 'urgent', null);
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({ sortOrder: 0, content: 'urgent' }));
  });

  it('dequeueMarksHeadDeletedWhenPresent', async () => {
    const head = queue(2, 10, 1, 'PENDING');
    vi.mocked(repo.findFirstPendingForUpdate).mockResolvedValue(head);
    const result = await service.dequeue(10);
    expect(result).toBe(head);
    expect(head.status).toBe('DELETED');
    expect(repo.updateById).toHaveBeenCalledWith(head);
  });

  it('does not advance past a moved head or a lost reservation', async () => {
    const head = queue(2, 10, 1, 'PENDING');
    repo.updateById.mockClear();
    repo.findFirstPendingForUpdate.mockResolvedValueOnce(head);
    expect(await service.dequeue(10, { headId: 3, runId: 'r' })).toBeNull();
    expect(repo.lockSession).toHaveBeenCalledWith(10, 'r');
    repo.lockSession.mockResolvedValueOnce(false);
    expect(await service.dequeue(10, { headId: 2, runId: 'r' })).toBeNull();
    expect(repo.updateById).not.toHaveBeenCalled();
  });

  it('claims a selected row at most once and restores the same row on failed submission', async () => {
    const item = { ...queue(2, 10, 4, 'PENDING'), userId: 7, sourceType: 'SCHEDULED', scheduledTaskId: 8 };
    repo.findById.mockResolvedValue(item);
    repo.findByIdForUpdate.mockResolvedValue(item);
    expect(await service.delete(2, 'r')).toBe(true);
    expect(await service.delete(2, 'r')).toBe(false);
    expect(item.status).toBe('CLAIMED');
    await service.restore(10, 2, 'r');
    expect(repo.recoverClaim).toHaveBeenCalledWith(10, 'r');
  });

  it('deleteIgnoresMissingItemAndDeletesExistingItem', async () => {
    vi.mocked(repo.updateById).mockClear();
    vi.mocked(repo.findById).mockResolvedValueOnce(null);
    await service.delete(1);
    expect(repo.updateById).not.toHaveBeenCalled();

    const item = queue(2, 10, 1, 'PENDING');
    vi.mocked(repo.findById).mockResolvedValueOnce(item);
    vi.mocked(repo.findByIdForUpdate).mockResolvedValueOnce(item);
    expect(await service.delete(2)).toBe(true);
    expect(item.status).toBe('DELETED');
    expect(repo.updateById).toHaveBeenCalledWith(item);
  });

  it('moveToIndexRewritesSortOrderForAllShiftedRows', async () => {
    const a = queue(1, 10, 1, 'PENDING');
    const b = queue(2, 10, 2, 'PENDING');
    const c = queue(3, 10, 3, 'PENDING');
    vi.mocked(repo.findById).mockResolvedValue(b);
    vi.mocked(repo.listPendingForUpdate).mockResolvedValue([a, b, c]);
    await service.moveToIndex(2, 2);
    // b 从下标 1 移到队尾：a 位置未变且 sort_order 已规范，不应重写
    expect(a.sortOrder).toBe(1);
    expect(b.sortOrder).toBe(3);
    expect(c.sortOrder).toBe(2);
    expect(repo.updateById).toHaveBeenCalledWith(b);
    expect(repo.updateById).toHaveBeenCalledWith(c);
    expect(repo.updateById).not.toHaveBeenCalledWith(a);
  });

  it('moveToIndexClampsOutOfRangeIndexToBoundary', async () => {
    const a = queue(1, 10, 1, 'PENDING');
    const b = queue(2, 10, 2, 'PENDING');
    vi.mocked(repo.findById).mockResolvedValue(a);
    vi.mocked(repo.listPendingForUpdate).mockResolvedValue([a, b]);
    await service.moveToIndex(1, 99);
    expect(a.sortOrder).toBe(2);
    expect(b.sortOrder).toBe(1);
  });

  it('moveToIndexIgnoresMissingDeletedOrConsumedItem', async () => {
    vi.mocked(repo.updateById).mockClear();
    vi.mocked(repo.findById).mockResolvedValueOnce(null);
    await service.moveToIndex(10, 0);

    // 行还在但已非 PENDING（被消费/删除）：不在锁定列表内，静默忽略
    vi.mocked(repo.findById).mockResolvedValueOnce(queue(11, 10, 2, 'DELETED'));
    vi.mocked(repo.listPendingForUpdate).mockResolvedValueOnce([queue(12, 10, 1, 'PENDING')]);
    await service.moveToIndex(11, 0);

    vi.mocked(repo.findById).mockResolvedValueOnce(queue(13, 10, 3, 'PENDING'));
    vi.mocked(repo.listPendingForUpdate).mockResolvedValueOnce([queue(12, 10, 1, 'PENDING')]);
    await service.moveToIndex(13, 0);
    expect(repo.updateById).not.toHaveBeenCalled();
  });

  it('moveToIndexNoopWhenAlreadyAtTargetIndex', async () => {
    vi.mocked(repo.updateById).mockClear();
    const a = queue(1, 10, 1, 'PENDING');
    const b = queue(2, 10, 2, 'PENDING');
    vi.mocked(repo.findById).mockResolvedValue(b);
    vi.mocked(repo.listPendingForUpdate).mockResolvedValue([a, b]);
    await service.moveToIndex(2, 1);
    expect(repo.updateById).not.toHaveBeenCalled();
  });

  it('moveToIndexRetriesOnLockDeadlockAndSucceeds', async () => {
    const deadlock = Object.assign(new Error('Deadlock'), { code: 'ER_LOCK_DEADLOCK' });
    vi.mocked(repo.transaction).mockClear();
    vi.mocked(repo.transaction).mockImplementationOnce(async () => { throw deadlock; });
    const a = queue(1, 10, 1, 'PENDING');
    const b = queue(2, 10, 2, 'PENDING');
    vi.mocked(repo.findById).mockResolvedValue(a);
    vi.mocked(repo.listPendingForUpdate).mockResolvedValue([a, b]);
    await service.moveToIndex(1, 1);
    expect(a.sortOrder).toBe(2);
    expect(repo.transaction).toHaveBeenCalledTimes(2);
  });

  it('moveToIndexRethrowsAfterRetriesExhausted', async () => {
    const deadlock = Object.assign(new Error('Deadlock'), { code: 'ER_LOCK_DEADLOCK' });
    vi.mocked(repo.transaction).mockClear();
    vi.mocked(repo.transaction).mockImplementationOnce(async () => { throw deadlock; });
    vi.mocked(repo.transaction).mockImplementationOnce(async () => { throw deadlock; });
    vi.mocked(repo.transaction).mockImplementationOnce(async () => { throw deadlock; });
    await expect(service.moveToIndex(1, 0)).rejects.toBe(deadlock);
    expect(repo.transaction).toHaveBeenCalledTimes(3);
  });

  it('moveToIndexDoesNotRetryOnNonLockErrors', async () => {
    const boom = new Error('boom');
    vi.mocked(repo.transaction).mockClear();
    vi.mocked(repo.transaction).mockImplementationOnce(async () => { throw boom; });
    await expect(service.moveToIndex(1, 0)).rejects.toBe(boom);
    expect(repo.transaction).toHaveBeenCalledTimes(1);
  });

  it('listGetAndClearDelegateToMapper', async () => {
    const rows = [queue(5, 10, 1, 'PENDING')];
    const byId = queue(6, 10, 2, 'PENDING');
    vi.mocked(repo.listPending).mockResolvedValue(rows);
    vi.mocked(repo.findById).mockResolvedValue(byId);
    expect(await service.listPending(10)).toEqual(rows);
    expect(await service.getById(6)).toBe(byId);
    await service.clear(10);
    expect(repo.clearPending).toHaveBeenCalledWith(10);
  });

  // ---------- 哨兵相邻排队消息追加合并（技术方案 2026-12-15 §3 / §4） ----------

  const signalInput = {
    sessionId: 10, userId: 20, content: '检测结果：服务 A 异常。',
    watcherId: 5, triggeredAt: '2026-12-15 10:00:00',
  };

  function signalTail(overrides: Partial<MessageQueue> = {}): MessageQueue {
    return {
      id: 3, sessionId: 10, userId: 20, content: '请检查服务状态并记录变化。',
      sortOrder: 2, status: 'PENDING', sourceType: 'SIGNAL',
      signalWatcherId: 5, signalSingleTriggeredAt: '2026-12-15 09:55:00',
      ...overrides,
    };
  }

  it('第一次合并：两段都加时间头，首条单条时间清空，沿用首条 ID 与位置', async () => {
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail());
    expect(await service.enqueueSignal(signalInput, 'always')).toBe('merged');
    expect(vi.mocked(repo.updateSignalContent).mock.calls.at(-1)).toEqual([
      3, 10, 20, 5,
      '--- 哨兵触发 2026-12-15 09:55:00 ---\n请检查服务状态并记录变化。\n\n--- 哨兵触发 2026-12-15 10:00:00 ---\n检测结果：服务 A 异常。',
      null,
    ]);
    expect(repo.insert).not.toHaveBeenCalled();
    expect(repo.bumpRevision).toHaveBeenCalledWith(10);
  });

  it('后续追加：只补新段时间头与完整 prompt，不动已有段落', async () => {
    const merged = '--- 哨兵触发 2026-12-15 09:55:00 ---\n第一段\n\n--- 哨兵触发 2026-12-15 09:59:00 ---\n第二段';
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(
      signalTail({ content: merged, signalSingleTriggeredAt: null }),
    );
    expect(await service.enqueueSignal({ ...signalInput, content: '第三段' }, 'always')).toBe('merged');
    expect(vi.mocked(repo.updateSignalContent).mock.calls.at(-1)![4])
      .toBe(`${merged}\n\n--- 哨兵触发 2026-12-15 10:00:00 ---\n第三段`);
  });

  it.each([
    ['不同哨兵（同名同模板也不能代替 ID）', { signalWatcherId: 6 }],
    ['不同用户', { userId: 21 }],
    ['非 SIGNAL 来源', { sourceType: 'API' }],
    ['带图片的队尾', { images: '["a.png"]' }],
    ['已认领的队尾', { status: 'CLAIMED' }],
    ['历史行的空哨兵 ID', { signalWatcherId: null }],
  ])('%s：不合并，另插一条带哨兵身份的单条消息', async (_label, overrides) => {
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail(overrides));
    expect(await service.enqueueSignal(signalInput, 'always')).toBe('inserted');
    expect(repo.updateSignalContent).not.toHaveBeenCalled();
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: signalInput.content,
      sortOrder: 3,
      sourceType: 'SIGNAL',
      signalWatcherId: 5,
      signalSingleTriggeredAt: signalInput.triggeredAt,
    }));
  });

  it('onlyIfMatching 未命中：不写任何数据（队列与版本都不动）', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.bumpRevision).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail({ signalWatcherId: 6 }));
    expect(await service.enqueueSignal(signalInput, 'onlyIfMatching')).toBe('miss');
    expect(repo.insert).not.toHaveBeenCalled();
    expect(repo.updateSignalContent).not.toHaveBeenCalled();
    expect(repo.bumpRevision).not.toHaveBeenCalled();
  });

  it('CHECK 排查触发（V243）：可合并队尾也恒独立插入，不拼接', async () => {
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail());
    expect(await service.enqueueSignal({ ...signalInput, kind: 'CHECK' }, 'always')).toBe('inserted');
    expect(repo.updateSignalContent).not.toHaveBeenCalled();
    // CHECK 不写合并身份：双向不可合并，恢复回补也保持 null（方案 §4.1）
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: signalInput.content,
      sourceType: 'SIGNAL',
      signalWatcherId: null,
      signalSingleTriggeredAt: null,
    }));
  });

  it('CHECK 排查触发走 onlyIfMatching：即使命中同源队尾也返回 miss 不写入', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail());
    expect(await service.enqueueSignal({ ...signalInput, kind: 'CHECK' }, 'onlyIfMatching')).toBe('miss');
    expect(repo.insert).not.toHaveBeenCalled();
    expect(repo.updateSignalContent).not.toHaveBeenCalled();
  });

  it('onlyIfMatching 命中但超长：仍按队尾另插一条，记录自己的触发时间', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail());
    const long = { ...signalInput, content: 'x'.repeat(OPEN_RUN_MESSAGE_MAX_LENGTH) };
    expect(await service.enqueueSignal(long, 'onlyIfMatching')).toBe('inserted');
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      content: long.content, signalSingleTriggeredAt: long.triggeredAt,
    }));
  });

  it.each([
    [OPEN_RUN_MESSAGE_MAX_LENGTH - 1, 'merged'],
    [OPEN_RUN_MESSAGE_MAX_LENGTH, 'merged'],
    [OPEN_RUN_MESSAGE_MAX_LENGTH + 1, 'inserted'],
  ])('按最终拼好的字符串判长（含时间头与换行）：%i → %s', async (total, expected) => {
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.insert).mockClear();
    const tail = signalTail();
    const base = mergeSignalPrompt(tail, signalInput.triggeredAt, '').length;
    const content = 'x'.repeat(total - base);
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(tail);
    expect(await service.enqueueSignal({ ...signalInput, content }, 'always')).toBe(expected);
    if (expected === 'merged') {
      expect(vi.mocked(repo.updateSignalContent).mock.calls.at(-1)![4]!.length).toBe(total);
    } else {
      // 超长时原行完全不动，新提示词原样另排一条
      expect(repo.updateSignalContent).not.toHaveBeenCalled();
      expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({ content }));
    }
  });

  it('保留 emoji、原文自带分隔线与重复指令，不去重不改写', async () => {
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(
      signalTail({ content: '--- 用户自己的分隔线 ---\n重复指令 🚀' }),
    );
    await service.enqueueSignal({ ...signalInput, content: '重复指令 🚀' }, 'always');
    expect(vi.mocked(repo.updateSignalContent).mock.calls.at(-1)![4]).toBe(
      '--- 哨兵触发 2026-12-15 09:55:00 ---\n--- 用户自己的分隔线 ---\n重复指令 🚀'
      + '\n\n--- 哨兵触发 2026-12-15 10:00:00 ---\n重复指令 🚀',
    );
  });

  it('条件更新受影响行数不为 1：回滚并抛出，不盲目再插一条', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail());
    vi.mocked(repo.updateSignalContent).mockResolvedValueOnce(0);
    await expect(service.enqueueSignal(signalInput, 'always')).rejects.toThrow('队列消息已被消费或删除');
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('enqueueHead 回补透传哨兵身份与单条时间，不重新合并', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findFirstPendingForUpdate).mockResolvedValue(queue(2, 10, 1, 'PENDING'));
    await service.enqueueHead(10, 20, '合并后的正文', null, null, 'SIGNAL', null, null, 5, '2026-12-15 10:00:00');
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      sortOrder: 0, sourceType: 'SIGNAL', signalWatcherId: 5, signalSingleTriggeredAt: '2026-12-15 10:00:00',
    }));
  });

  it('enqueueHead 回补透传插队标记（缺省 0）', async () => {
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findFirstPendingForUpdate).mockResolvedValue(queue(2, 10, 1, 'PENDING'));
    await service.enqueueHead(10, 20, '插队正文', null, null, 'SIGNAL', null, null, 5, '2026-12-15 10:00:00', 1);
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({ signalInterrupt: 1 }));
    vi.mocked(repo.insert).mockClear();
    await service.enqueueHead(10, 20, '普通正文', null);
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({ signalInterrupt: 0 }));
  });

  it('插队行（signalInterrupt=1）不参与同源合并', async () => {
    vi.mocked(repo.updateSignalContent).mockClear();
    vi.mocked(repo.insert).mockClear();
    vi.mocked(repo.findLastPendingForUpdate).mockResolvedValue(signalTail({ signalInterrupt: 1 }));
    expect(await service.enqueueSignal(signalInput, 'always')).toBe('inserted');
    expect(repo.updateSignalContent).not.toHaveBeenCalled();
  });

  it('enqueueSignalInterrupt 遇到死锁有限重试并成功', async () => {
    const deadlock = Object.assign(new Error('Deadlock'), { code: 'ER_LOCK_DEADLOCK' });
    vi.mocked(repo.transaction).mockClear();
    vi.mocked(repo.transaction).mockImplementationOnce(async () => { throw deadlock; });
    vi.mocked(repo.listPendingForUpdate).mockResolvedValue([]);
    vi.mocked(repo.insert).mockClear();
    const result = await service.enqueueSignalInterrupt({
      sessionId: 10, userId: 20, content: '插队', watcherId: 5, triggeredAt: '2026-12-19 10:00:00',
    });
    expect(result).toEqual({ queueId: 99 });
    expect(repo.transaction).toHaveBeenCalledTimes(2);
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({
      sortOrder: 1, signalInterrupt: 1, sourceType: 'SIGNAL', signalWatcherId: 5,
    }));
  });

  it('takeById：锁会话后取锁内最新行并认领；行不存在或预约失效返回 null', async () => {
    const item = queue(2, 10, 1, 'PENDING');
    vi.mocked(repo.takeById).mockResolvedValue(item);
    expect(await service.takeById(10, 2, 'r')).toBe(item);
    expect(repo.lockSession).toHaveBeenCalledWith(10, 'r');
    vi.mocked(repo.takeById).mockResolvedValueOnce(null);
    expect(await service.takeById(10, 2, 'r')).toBeNull();
    vi.mocked(repo.lockSession).mockResolvedValueOnce(false);
    expect(await service.takeById(10, 2, 'r')).toBeNull();
  });
});

describe('哨兵队列合并的排序语义（技术方案 2026-12-15 §1）', () => {
  /** 只实现 enqueueSignal 用到的仓储方法：按 sort_order, id 排序的 pending 行。 */
  function fakeStore() {
    const rows: MessageQueue[] = [];
    let nextId = 1;
    const pending = () => rows
      .filter((r) => r.status === 'PENDING')
      .sort((a, b) => (a.sortOrder! - b.sortOrder!) || (a.id! - b.id!));
    const repo = {
      lockSession: async () => true,
      bumpRevision: async () => undefined,
      findLastPendingForUpdate: async () => pending().at(-1) ?? null,
      listPendingForUpdate: async () => pending(),
      updateById: async (item: MessageQueue) => {
        const row = rows.find((r) => r.id === item.id);
        if (!row) return;
        row.content = item.content;
        row.images = item.images;
        row.sortOrder = item.sortOrder;
        row.status = item.status;
      },
      updateSignalContent: async (
        id: number, sessionId: number, userId: number | null, watcherId: number, content: string, at: string | null,
      ) => {
        const row = rows.find((r) => r.id === id);
        if (!row || row.status !== 'PENDING' || row.sessionId !== sessionId || row.userId !== userId
          || row.sourceType !== 'SIGNAL' || row.signalWatcherId !== watcherId || (row.signalInterrupt ?? 0) !== 0) return 0;
        row.content = content;
        row.signalSingleTriggeredAt = at;
        return 1;
      },
      insert: async (item: MessageQueue) => {
        item.id = nextId++;
        rows.push({ ...item });
        return item.id;
      },
      transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(repo),
    };
    return {
      service: new MessageQueueService(repo as unknown as MessageQueueRepository),
      pending,
      pushUserMessage: (content: string) => {
        rows.push({
          id: nextId++, sessionId: 1, userId: 7, content, sortOrder: (pending().at(-1)?.sortOrder ?? 0) + 1,
          status: 'PENDING', sourceType: null, signalWatcherId: null,
        });
      },
    };
  }
  const trigger = (watcherId: number, content: string, triggeredAt: string) =>
    ({ sessionId: 1, userId: 7, content, watcherId, triggeredAt });

  it('A₁、A₂、A₃：三条合并成一条，正常消费时只执行一轮', async () => {
    const { service, pending } = fakeStore();
    await service.enqueueSignal(trigger(5, 'A1', '10:00:00'), 'always');
    await service.enqueueSignal(trigger(5, 'A2', '10:01:00'), 'always');
    await service.enqueueSignal(trigger(5, 'A3', '10:02:00'), 'always');
    expect(pending()).toHaveLength(1);
    expect(pending()[0]!.content).toBe(
      '--- 哨兵触发 10:00:00 ---\nA1\n\n--- 哨兵触发 10:01:00 ---\nA2\n\n--- 哨兵触发 10:02:00 ---\nA3',
    );
  });

  it('A₁、U、A₂：不跨越用户消息合并', async () => {
    const { service, pending, pushUserMessage } = fakeStore();
    await service.enqueueSignal(trigger(5, 'A1', '10:00:00'), 'always');
    pushUserMessage('U');
    await service.enqueueSignal(trigger(5, 'A2', '10:01:00'), 'always');
    expect(pending().map((r) => r.content)).toEqual(['A1', 'U', 'A2']);
  });

  it('A₁、B₁、A₂、A₃：只看当前队尾，不向前找 A', async () => {
    const { service, pending } = fakeStore();
    await service.enqueueSignal(trigger(5, 'A1', '10:00:00'), 'always');
    await service.enqueueSignal(trigger(6, 'B1', '10:01:00'), 'always');
    await service.enqueueSignal(trigger(5, 'A2', '10:02:00'), 'always');
    await service.enqueueSignal(trigger(5, 'A3', '10:03:00'), 'always');
    expect(pending().map((r) => r.content)).toEqual([
      'A1',
      'B1',
      '--- 哨兵触发 10:02:00 ---\nA2\n\n--- 哨兵触发 10:03:00 ---\nA3',
    ]);
    expect(pending().map((r) => r.signalWatcherId)).toEqual([5, 6, 5]);
  });

  it('A₁、A₂、A₃ 且前两次合并超长：A₂ 另起一条，A₃ 追加到 A₂', async () => {
    const { service, pending } = fakeStore();
    const filler = 'x'.repeat(20000);
    await service.enqueueSignal(trigger(5, `A1${filler}`, '10:00:00'), 'always');
    // 首次合并超过 32000 → A₂ 另起一条（记录自己的时间），原行完全不动
    await service.enqueueSignal(trigger(5, `A2${filler}`, '10:01:00'), 'always');
    expect(pending()).toHaveLength(2);
    expect(pending()[1]!.content).toBe(`A2${filler}`);
    expect(pending()[1]!.signalSingleTriggeredAt).toBe('10:01:00');
    // 容量允许时 A₃ 追加到 A₂
    await service.enqueueSignal(trigger(5, 'A3', '10:02:00'), 'always');
    expect(pending()).toHaveLength(2);
    expect(pending()[1]!.content).toBe(`--- 哨兵触发 10:01:00 ---\nA2${filler}\n\n--- 哨兵触发 10:02:00 ---\nA3`);
  });

  it('插队入队：插到队首（普通消息之前）并全量重排 sort_order', async () => {
    const { service, pending, pushUserMessage } = fakeStore();
    pushUserMessage('U1');
    pushUserMessage('U2');
    const { queueId } = await service.enqueueSignalInterrupt(trigger(5, 'I1', '10:00:00'));
    expect(queueId).toBeGreaterThan(0);
    expect(pending().map((r) => r.content)).toEqual(['I1', 'U1', 'U2']);
    expect(pending().map((r) => r.sortOrder)).toEqual([1, 2, 3]);
    expect(pending()[0]).toMatchObject({
      sourceType: 'SIGNAL', signalWatcherId: 5, signalSingleTriggeredAt: '10:00:00', signalInterrupt: 1,
    });
  });

  it('两条插队按到达顺序排在普通队列之前；已有插队带时新项接在带末尾', async () => {
    const { service, pending, pushUserMessage } = fakeStore();
    pushUserMessage('U1');
    await service.enqueueSignalInterrupt(trigger(5, 'I1', '10:00:00'));
    pushUserMessage('U2');
    await service.enqueueSignalInterrupt(trigger(6, 'I2', '10:01:00'));
    expect(pending().map((r) => r.content)).toEqual(['I1', 'I2', 'U1', 'U2']);
    expect(pending().map((r) => r.sortOrder)).toEqual([1, 2, 3, 4]);
  });

  it('插队行不参与同源合并：后续 QUEUE 触发另插一条在普通队尾', async () => {
    const { service, pending } = fakeStore();
    await service.enqueueSignalInterrupt(trigger(5, 'I1', '10:00:00'));
    await service.enqueueSignal(trigger(5, 'A1', '10:01:00'), 'always');
    expect(pending().map((r) => r.content)).toEqual(['I1', 'A1']);
    expect(pending().map((r) => r.signalInterrupt ?? 0)).toEqual([1, 0]);
  });

  it('CHECK 插队不写合并身份（与 enqueueSignal 同口径）', async () => {
    const { service, pending } = fakeStore();
    await service.enqueueSignalInterrupt({ ...trigger(5, '排查', '10:00:00'), kind: 'CHECK' });
    expect(pending()[0]).toMatchObject({
      signalInterrupt: 1, signalWatcherId: null, signalSingleTriggeredAt: null,
    });
  });

  it('插队带被拖动打散后：新插队项仍插到队首（第一条普通消息之前）', async () => {
    const { service, pending, pushUserMessage } = fakeStore();
    pushUserMessage('U1');
    await service.enqueueSignalInterrupt(trigger(5, 'I1', '10:00:00'));
    // 模拟用户把 U1 拖到 I1 前面（[U1, I1]）
    const [i1, u1] = pending();
    i1!.sortOrder = 2;
    u1!.sortOrder = 1;
    await service.enqueueSignalInterrupt(trigger(6, 'I2', '10:01:00'));
    expect(pending().map((r) => r.content)).toEqual(['I2', 'U1', 'I1']);
    expect(pending().map((r) => r.sortOrder)).toEqual([1, 2, 3]);
  });
});
