import { describe, expect, it, vi } from 'vitest';
import { startWsIdleWatch, type WsIdleWatchSocket } from './ws-idle-watch.js';

/**
 * /ws/stream 空闲看护回归（2026-11-29）：服务端此前从不发协议层 ping，sidecar runner
 * 在零观看挂起采集期间零入站，~90s 必被空闲掐断 → 合成 runner_exit + 清空直播状态
 * （重连后 started 只能靠下一帧补发，挂起中无帧）→ 客户端灰点/「未正常结束」而浏览器
 * 其实还活着。修复后每 tick 先 ping 保活健康连接，死连接（无 pong）仍按阈值回收。
 */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 桩与生产同口径：close 触发即停表（路由 close/error → watch.stop）。 */
function rig() {
  const pings: number[] = [];
  let pongHandler: (() => void) | null = null;
  const closes: Array<{ code?: number; reason?: string }> = [];
  let stopRef: (() => void) | null = null;
  const socket: WsIdleWatchSocket & { emitPong: () => void } = {
    ping: () => { pings.push(Date.now()); },
    close: (code, reason) => {
      closes.push({ code, reason });
      stopRef?.();
    },
    on: (_event, cb) => { pongHandler = cb; },
    off: () => { pongHandler = null; },
    emitPong: () => { pongHandler?.(); },
  };
  return { socket, pings, closes, setStop: (fn: () => void) => { stopRef = fn; } };
}

describe('startWsIdleWatch（挂起断连回归 2026-11-29）', () => {
  it('零入站连接被周期 ping 保活：pong 正常就不空闲关闭（sidecar 挂起场景）', async () => {
    const { socket, pings, closes, setStop } = rig();
    // ping 周期 10ms，空闲阈值 80ms：靠 pong 刷新活跃度，观察 200ms 不应被关
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 80, pingEveryMs: 10 });
    setStop(watch.stop);
    const until = Date.now() + 200;
    while (Date.now() < until && closes.length === 0) {
      socket.emitPong(); // 模拟 ws 库收到协议层 ping 后的自动 pong
      await sleep(10);
    }
    watch.stop();
    expect(closes).toEqual([]);
    expect(pings.length).toBeGreaterThanOrEqual(5);
  });

  it('死连接（不回 pong）仍按空闲阈值回收（半开 TCP 清扫语义不变）', async () => {
    const { socket, closes, setStop } = rig();
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 60, pingEveryMs: 10 });
    setStop(watch.stop);
    await sleep(160);
    watch.stop();
    expect(closes).toEqual([{ code: 1001, reason: 'idle timeout' }]);
  });

  it('ping 抛错（连接关闭流程中）不炸看护，回收判定照常', async () => {
    const { socket, closes, setStop } = rig();
    socket.ping = () => { throw new Error('WebSocket is not open'); };
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 60, pingEveryMs: 10 });
    setStop(watch.stop);
    await sleep(160);
    watch.stop();
    expect(closes).toEqual([{ code: 1001, reason: 'idle timeout' }]);
  });

  it('stop 后不再 ping 也不再判定（close/error 清理路径）', async () => {
    const { socket, pings, closes } = rig();
    // 阈值远大于观察窗：排除「先空闲关闭再停表」的干扰，纯看 stop 效果
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 300, pingEveryMs: 10 });
    await sleep(40);
    const pingsAtStop = pings.length;
    expect(pingsAtStop).toBeGreaterThanOrEqual(2);
    watch.stop();
    await sleep(60);
    expect(pings.length).toBe(pingsAtStop);
    expect(closes).toEqual([]);
  });

  it('入站活跃度经 noteActivity 刷新（路由 message 回调接线），等价提取前行为', async () => {
    const { socket, closes, setStop } = rig();
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 80, pingEveryMs: 10 });
    setStop(watch.stop);
    // 每 30ms 模拟一次入站帧（不回 pong），持续 200ms：不应被空闲关闭
    const until = Date.now() + 200;
    while (Date.now() < until && closes.length === 0) {
      watch.noteActivity();
      await sleep(30);
    }
    watch.stop();
    expect(closes).toEqual([]);
  });

  it('无 ping 能力的载体（测试桩/旧封装）不炸：ping?.() 容错', async () => {
    const closes: Array<{ code?: number; reason?: string }> = [];
    let pongHandler: (() => void) | null = null;
    let stopRef: (() => void) | null = null;
    const socket = {
      close: (code?: number, reason?: string) => {
        closes.push({ code, reason });
        stopRef?.();
      },
      on: (_event: 'pong', cb: () => void) => { pongHandler = cb; },
    };
    void pongHandler;
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 60, pingEveryMs: 10 });
    stopRef = watch.stop;
    await sleep(160);
    watch.stop();
    expect(closes).toEqual([{ code: 1001, reason: 'idle timeout' }]);
  });

  it('stop 解绑 pong 监听（off 可用时）', async () => {
    const { socket } = rig();
    const offSpy = vi.fn();
    socket.off = offSpy as unknown as WsIdleWatchSocket['off'];
    const watch = startWsIdleWatch(socket, { idleTimeoutMs: 60, pingEveryMs: 10 });
    watch.stop();
    expect(offSpy).toHaveBeenCalled();
  });
});
