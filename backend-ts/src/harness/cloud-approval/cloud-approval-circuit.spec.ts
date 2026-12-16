import { describe, expect, it } from 'vitest';
import { CloudApprovalCircuit } from './cloud-approval-circuit.js';

function fakeClock() {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms: number) => { now += ms; },
  };
}

describe('云端审批熔断状态机（伪时钟）', () => {
  it('连续 3 次失败熔断，期内拒绝评分', () => {
    const clock = fakeClock();
    const c = new CloudApprovalCircuit(clock.now);
    const g1 = c.tryAcquire();
    c.recordFailure(g1.generation);
    const g2 = c.tryAcquire();
    c.recordFailure(g2.generation);
    const g3 = c.tryAcquire();
    c.recordFailure(g3.generation);
    expect(c.snapshot().state).toBe('open');
    expect(c.tryAcquire().allowed).toBe(false);
  });

  it('有效评分（含高风险拒绝）清零连败', () => {
    const clock = fakeClock();
    const c = new CloudApprovalCircuit(clock.now);
    const g1 = c.tryAcquire();
    c.recordFailure(g1.generation);
    const g2 = c.tryAcquire();
    c.recordFailure(g2.generation);
    const g3 = c.tryAcquire();
    c.recordSuccess(g3.generation); // 达到阈值的高风险拒绝也算成功
    const g4 = c.tryAcquire();
    c.recordFailure(g4.generation);
    const g5 = c.tryAcquire();
    c.recordFailure(g5.generation);
    expect(c.snapshot().state).toBe('closed'); // 2 < 3
    expect(c.tryAcquire().allowed).toBe(true);
  });

  it('60 秒后第一条调用取得唯一探测资格，其余并发继续降级', () => {
    const clock = fakeClock();
    const c = new CloudApprovalCircuit(clock.now);
    for (let i = 0; i < 3; i++) {
      const g = c.tryAcquire();
      c.recordFailure(g.generation);
    }
    clock.advance(59_999);
    expect(c.tryAcquire().allowed).toBe(false);
    clock.advance(1);
    const probe = c.tryAcquire();
    expect(probe.allowed).toBe(true);
    expect(probe.probe).toBe(true);
    const concurrent = c.tryAcquire();
    expect(concurrent.allowed).toBe(false); // 探测期间其余并发不评分
  });

  it('探测成功恢复；探测失败再次熔断 60 秒', () => {
    const clock = fakeClock();
    const c = new CloudApprovalCircuit(clock.now);
    for (let i = 0; i < 3; i++) {
      const g = c.tryAcquire();
      c.recordFailure(g.generation);
    }
    clock.advance(60_000);
    const probe = c.tryAcquire();
    c.recordSuccess(probe.generation);
    expect(c.snapshot().state).toBe('closed');
    expect(c.tryAcquire().probe).toBe(false);

    // 再熔断 → 探测失败 → 再次 open
    for (let i = 0; i < 3; i++) {
      const g = c.tryAcquire();
      c.recordFailure(g.generation);
    }
    clock.advance(60_000);
    const probe2 = c.tryAcquire();
    c.recordFailure(probe2.generation);
    expect(c.snapshot().state).toBe('open');
    clock.advance(59_999);
    expect(c.tryAcquire().allowed).toBe(false);
    clock.advance(1);
    expect(c.tryAcquire().allowed).toBe(true);
  });

  it('上一代迟到的结果不改变新状态（代次隔离）', () => {
    const clock = fakeClock();
    const c = new CloudApprovalCircuit(clock.now);
    const g1 = c.tryAcquire();
    c.recordFailure(g1.generation);
    const g2 = c.tryAcquire();
    const staleGen = g2.generation;
    const g3 = c.tryAcquire(); // 触发第 2 次失败
    c.recordFailure(g3.generation);
    const g4 = c.tryAcquire();
    c.recordFailure(g4.generation); // 熔断
    clock.advance(60_000);
    const probe = c.tryAcquire(); // 新代次
    expect(probe.generation).not.toBe(staleGen);
    c.recordSuccess(staleGen); // 上一代迟到成功
    expect(c.snapshot().state).not.toBe('closed'); // 不被迟到结果改变
  });
});
