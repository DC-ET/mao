/**
 * per-session 令牌桶限速（技术方案 2026-11-20 v2 D9）：browser-use 技能直播帧从 runner
 * 进入 /api/ws/stream，失控的 sidecar（或恶意客户端伪装 runner）不能用帧流量挤占会话流。
 * 令牌按时间连续补充（不按 tick），超限返回 false 由调用方丢弃并计数。
 *
 * 容量护栏（审计 2026-11-28 问题 40）：per-session 桶有断开清理兜底，但 per-user 的桶
 * （属主查库限速）无对应清理事件——桶 Map 只增不删会随 distinct key 无界增长。与
 * handler 侧属主缓存 1024 整清同口径：新建桶前超上限即整清（长期空闲 key 本就
 * 恢复满桶，整清只损失一次令牌补充，无公平性问题）。
 */
const WS_RATE_LIMITER_MAX_BUCKETS = 1024;

export class WsRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; last: number }>();

  constructor(
    private readonly ratePerSecond: number,
    private readonly burst: number,
  ) {}

  /** 取走一个令牌；桶空则拒绝。key 一般为 sessionId 字符串。 */
  allow(key: string, now: number = Date.now()): boolean {
    if (!this.buckets.has(key) && this.buckets.size >= WS_RATE_LIMITER_MAX_BUCKETS) {
      this.buckets.clear();
    }
    const bucket = this.buckets.get(key) ?? { tokens: this.burst, last: now };
    const elapsed = Math.max(0, now - bucket.last);
    // 补充量与耗时成正比，封顶 burst；长期空闲的 key 恢复满桶
    bucket.tokens = Math.min(this.burst, bucket.tokens + (elapsed / 1000) * this.ratePerSecond);
    bucket.last = now;
    if (bucket.tokens < 1) {
      this.buckets.set(key, bucket);
      return false;
    }
    bucket.tokens -= 1;
    this.buckets.set(key, bucket);
    return true;
  }

  clear(key: string): void {
    this.buckets.delete(key);
  }

  clearAll(): void {
    this.buckets.clear();
  }
}
