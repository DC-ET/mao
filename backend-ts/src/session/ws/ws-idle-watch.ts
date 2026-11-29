/**
 * /ws/stream 空闲看护（2026-11-29 修复「App 关闭后浏览器 Tab 显示未正常结束/灰点」）：
 * 此前服务端从不发协议层 ping，连接保活全靠客户端应用层心跳——用户端有
 * （useStreamWS 周期 ping），sidecar 没有。sidecar 在零观看挂起采集期间（按需推流
 * §4.3，观看归零 8s 后 suspend=true）零帧零入站，~90s 即被空闲关闭 → afterConnectionClosed
 * 合成 runner_exit 并清空 browserLiveStates；重连后 started 依赖「下一帧」补发（host.mjs
 * connected 处仅复位闩锁），挂起中永远没有下一帧 → 直播状态永久空窗：客户端订阅只收
 * absent（chip 灰点、Tab 死态），回放场次录制不结算（endedAt=null →「未正常结束」），
 * 而浏览器与 Agent 的登录轮询其实都活着。
 * 修复：每 tick 先发协议层 ping——浏览器 / Node(ws) 的 WebSocket 自动回 pong，
 * 'pong' 刷新 lastActivity，健康连接（含挂起中的 runner）不再被空闲掐断；真正的死连接
 * （半开 TCP、进程消失）收不到 pong，仍按 idleTimeoutMs 回收，死连接清扫语义不变。
 */

/** 最小接口：raw ws WebSocket（@fastify/websocket 直传）+ 测试桩都可满足。 */
export interface WsIdleWatchSocket {
  ping?: () => void;
  close: (code?: number, reason?: string) => void;
  on: (event: 'pong', cb: () => void) => unknown;
  off?: (event: 'pong', cb: () => void) => unknown;
}

export interface WsIdleWatchOptions {
  /** 空闲判定阈值：距最近一次入站/pong 超过该值即关闭连接。 */
  idleTimeoutMs: number;
  /** 协议层 ping 周期，缺省 15s（与历史上的空闲检查 tick 同周期）。 */
  pingEveryMs?: number;
}

/**
 * 启动空闲看护，返回停止函数与活跃度回执。
 * ping 是出站帧，不刷新 lastActivity；只有入站消息（路由 message 回调调 noteActivity）
 * 与 pong 刷新——与提取前的行为完全一致。
 */
export function startWsIdleWatch(
  socket: WsIdleWatchSocket,
  opts: WsIdleWatchOptions,
): { stop: () => void; noteActivity: () => void } {
  let lastActivity = Date.now();
  const onPong = () => { lastActivity = Date.now(); };
  socket.on('pong', onPong);
  const timer = setInterval(() => {
    try {
      socket.ping?.();
    } catch {
      // 连接已在关闭流程：ws 库对非 OPEN 态 ping 会抛错，吞掉即可，下轮 close 判定兜底
    }
    if (Date.now() - lastActivity > opts.idleTimeoutMs) socket.close(1001, 'idle timeout');
  }, opts.pingEveryMs ?? 15_000);
  return {
    stop: () => {
      clearInterval(timer);
      socket.off?.('pong', onPong);
    },
    noteActivity: () => { lastActivity = Date.now(); },
  };
}
