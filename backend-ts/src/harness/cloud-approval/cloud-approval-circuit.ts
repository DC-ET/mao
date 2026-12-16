/**
 * 云端审批评分熔断状态机（技术方案 §5.1）。
 *
 * - 正常：每次调用独立评分；超时/网络异常/非 2xx/无效概率均记失败；
 *   按完成顺序连续失败 3 次熔断；任何有效评分（含高风险拒绝）清零连败。
 * - 熔断：60 秒内跳过 Jev 直接放行；期满后的第一条需评调用取得唯一探测资格。
 * - 探测：用该次真实调用评分并正常应用结论；其余并发调用继续降级放行；
 *   成功恢复，失败放行并再次熔断 60 秒。
 *
 * 并发请求带代次（generation）：调用方发起时取当前代次，迟到的旧代次结果不改变新状态。
 * 时钟可注入（伪时钟单测）；状态按进程内存持有，重启重新计数，多实例各自判断。
 */
export type CloudApprovalCircuitState = 'closed' | 'open' | 'half_open';

export interface CloudApprovalCircuitSnapshot {
  state: CloudApprovalCircuitState;
  /** state=open 时：距熔断起点经过的毫秒；其余为 0。 */
  openElapsedMs: number;
}

const FAILURE_THRESHOLD = 3;
const OPEN_DURATION_MS = 60_000;

export class CloudApprovalCircuit {
  private state: CloudApprovalCircuitState = 'closed';
  private consecutiveFailures = 0;
  private openedAt = 0;
  private generation = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  /**
   * 本次调用是否要请求 Jev。closed → 允许；open 且未到期 → 拒绝；
   * open 到期 → 本调用取得唯一探测资格（转为 half_open 并推进代次）。
   * half_open（探测已在途）→ 拒绝：并发下只有第一条到期的调用拿到探测资格。
   */
  tryAcquire(): { allowed: boolean; generation: number; probe: boolean } {
    if (this.state === 'closed') return { allowed: true, generation: this.generation, probe: false };
    if (this.state === 'half_open') return { allowed: false, generation: this.generation, probe: false };
    const elapsed = this.clock() - this.openedAt;
    if (elapsed < OPEN_DURATION_MS) return { allowed: false, generation: this.generation, probe: false };
    // 期满后的第一条需评调用：唯一探测资格（并发下第一个 tryAcquire 抢到，其余仍拒绝）。
    this.state = 'half_open';
    this.generation += 1;
    return { allowed: true, generation: this.generation, probe: true };
  }

  /** 有效评分（无论放行还是拒绝）都算成功：清零连败、从熔断/探测恢复。 */
  recordSuccess(generation: number): void {
    if (generation !== this.generation) return;
    this.consecutiveFailures = 0;
    this.state = 'closed';
  }

  /** 失败（超时/网络/非 2xx/无效概率）：closed 下累计连败；half_open 下立即再次熔断。 */
  recordFailure(generation: number): void {
    if (generation !== this.generation) return;
    this.openedAt = this.clock();
    if (this.state === 'half_open') {
      this.state = 'open';
      return;
    }
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= FAILURE_THRESHOLD) {
      this.state = 'open';
    }
  }

  /** 当前代次：调用方在异步评分完成后回传，用于丢弃上一代迟到结果。 */
  currentGeneration(): number {
    return this.generation;
  }

  snapshot(): CloudApprovalCircuitSnapshot {
    return {
      state: this.state,
      openElapsedMs: this.state === 'open' ? Math.max(0, this.clock() - this.openedAt) : 0,
    };
  }
}
