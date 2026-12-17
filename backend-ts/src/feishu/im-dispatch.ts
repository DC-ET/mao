import { sessionDispatch } from '../session/session-dispatch-coordinator.js';

type Phase = 'COMPLETED' | 'FAILED' | 'CANCELLED';

/** 执行收尾交给调度器的相位。RELEASED 只释放占用，不把任务收成完成、失败或取消。 */
export type ImSettlePhase = Phase | 'RELEASED';

/** COMPLETED / CANCELLED 继续消费下一条；FAILED 与部署排空的 RELEASED 停住。 */
export function continuesImQueue(phase: string | null | undefined): boolean {
  return phase === 'COMPLETED' || phase === 'CANCELLED';
}

interface ImQueue<Row> {
  // 只读探测，既避免空队列反复预约，也用于精确绑定「立即发送」授权。
  peekNext?(sessionId: number): Promise<{ id: number; rankNo: number } | null>;
  claimNext(sessionId: number, expectedId?: number): Promise<Row | null>;
}

/** 飞书、钉钉共用。进程内占位与 WS 同步互斥，持久占位跨实例互斥。 */
export class ImDispatch {
  private readonly active = new Map<number, { started: boolean }>();

  has(sessionId: number): boolean { return this.active.has(sessionId); }

  /** 只有真正交给 harness 执行，收尾才允许改变调度终态。 */
  started(sessionId: number): void {
    const state = this.active.get(sessionId);
    if (state != null) state.started = true;
  }

  async reserve(sessionId: number, kind: 'FRESH_USER' | 'MANUAL_PROMOTE' | 'AUTO_DRAIN') {
    if (this.has(sessionId)) return null;
    const state = { started: false };
    this.active.set(sessionId, state);
    const dispatch = sessionDispatch();
    let runId: string | undefined | null;
    try {
      if (dispatch != null) {
        runId = await dispatch.tryStart(sessionId, kind);
        if (runId == null) return null;
      }
    } finally {
      if (dispatch != null && runId == null) this.active.delete(sessionId);
    }
    return async (phase: ImSettlePhase = 'FAILED') => {
      this.active.delete(sessionId);
      if (runId != null) {
        const outcome = state.started && phase !== 'RELEASED' ? phase : 'RELEASED';
        await dispatch!.finish(sessionId, runId, outcome);
      }
    };
  }

  async drain<Row>(sessionId: number, queue: ImQueue<Row> | undefined, executing: (() => boolean),
    execute: (item: Row) => Promise<ImSettlePhase>): Promise<ImSettlePhase | 'EMPTY' | null> {
    if (queue == null) return 'EMPTY';
    const dispatch = sessionDispatch();
    let missedId: number | undefined;
    for (;;) {
      const head = dispatch && queue.peekNext ? await queue.peekNext(sessionId) : undefined;
      if (head && head.id === missedId) return null;
      if (head === null) return 'EMPTY';
      if (executing()) return null;
      // 负排序号仅由卡片鉴权后的 jumpToFront 写入。普通入队永远是正数。
      const finish = await this.reserve(sessionId, head && head.rankNo < 0 ? 'MANUAL_PROMOTE' : 'AUTO_DRAIN');
      if (finish == null) return null;
      let phase: ImSettlePhase = 'FAILED';
      try {
        const row = head ? await queue.claimNext(sessionId, head.id) : await queue.claimNext(sessionId);
        // 指定行被取消/换头时不能把授权转交下一条。释放后重新仲裁。
        if (row == null) {
          if (head) {
            missedId = head.id;
            continue;
          }
          return 'EMPTY';
        }
        phase = await execute(row);
        return phase;
      } finally {
        await finish(phase);
      }
    }
  }
}

export async function canRelayImQueue(sessionId: number): Promise<boolean> {
  const dispatch = sessionDispatch();
  return dispatch == null || dispatch.canAutoDrain(sessionId);
}
