/**
 * 进程级兜底：后台任务（定时器、fire-and-forget Promise）里的异常不能让整个
 * 后端退出。2026-11-30 线上 MySQL 瞬断时，定时任务扫描的 rejection 未被捕获，
 * Node 22 默认按 unhandledRejection 终止进程，整站随即不可用。
 *
 * 策略：
 * - unhandledRejection：记录日志后继续运行。这类异常多来自后台任务，丢的只是
 *   单次任务；进程退出会连带所有在线会话与 WebSocket。
 * - uncaughtException：同步代码 / 事件回调里的异常可能已破坏内部状态，记录后
 *   退出，交给 systemd 的 Restart=on-failure 重新拉起（蓝绿 transient unit）。
 */

export interface ProcessSafetyNetTarget {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  exit(code?: number): void;
}

export function installProcessSafetyNet(proc: ProcessSafetyNetTarget = process): void {
  proc.on('unhandledRejection', (reason: unknown) => {
    console.error('[process] Unhandled promise rejection (process kept alive)', reason);
  });
  proc.on('uncaughtException', (error: unknown) => {
    console.error('[process] Uncaught exception, exiting for supervisor restart', error);
    setTimeout(() => proc.exit(1), 100);
  });
}
