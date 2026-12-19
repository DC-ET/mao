import type { CancelReason } from './agent-loop.js';

/** 拆通道前留给在途循环退出的时间。模型流约 50ms 看到取消标记；长工具在通道关闭后失败返回，结果不再落库。 */
export const DRAIN_CANCEL_WAIT_MS = 5_000;

export interface InterruptDrainingExecutionsOpts {
  sessionIds: number[];
  /** 仅当会话仍是 RUNNING / RESUMING 时返回 true。没标上的不取消。 */
  markInterrupted: (sessionId: number) => Promise<boolean>;
  /** 排空取消走 DRAIN 原因（技术方案 2026-12-19 §3.2.1-4）：恢复占位用通用中断文案，不写「用户已取消」。 */
  requestCancel: (sessionId: number, reason?: CancelReason) => void;
  stillActive: () => number[];
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onMarkError?: (sessionId: number, error: unknown) => void;
}

/**
 * 蓝绿排空 / 停机：先把仍在执行的会话标成 RESUMING，再置取消标记让循环停在下一次工具落库之前。
 * 返回实际标上的会话。调用方必须在此之后再停容器通道。
 */
export async function interruptDrainingExecutions(opts: InterruptDrainingExecutionsOpts): Promise<number[]> {
  const marked: number[] = [];
  for (const sessionId of opts.sessionIds) {
    try {
      if (await opts.markInterrupted(sessionId)) marked.push(sessionId);
    } catch (error) {
      opts.onMarkError?.(sessionId, error);
    }
  }
  for (const sessionId of marked) opts.requestCancel(sessionId, 'DRAIN');
  if (marked.length === 0) return marked;
  const waitMs = opts.waitMs ?? DRAIN_CANCEL_WAIT_MS;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const deadline = now() + waitMs;
  while (opts.stillActive().length > 0 && now() < deadline) {
    const slice = Math.min(200, deadline - now());
    if (slice <= 0) break;
    await sleep(slice);
  }
  return marked;
}

/** 排空已经把会话标成 RESUMING。取消标记只负责停循环，收尾不得改写成终态。读失败按未排空处理。 */
export async function isDeployResumingPhase(
  readPhase: (sessionId: number) => Promise<string | null | undefined>,
  sessionId: number,
): Promise<boolean> {
  try {
    return (await readPhase(sessionId)) === 'RESUMING';
  } catch {
    return false;
  }
}
