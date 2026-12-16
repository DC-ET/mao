import { describe, expect, it, vi } from 'vitest';
import { CloudApprovalAssessor } from './cloud-approval-assessor.js';

const cfg = {
  modelRowId: 7,
  endpoint: 'https://decisions.example.com/v1',
  model: 'jev-latest',
  apiKey: 'sk',
};

const input = (over: Partial<Parameters<CloudApprovalAssessor['assess']>[1]> = {}) => ({
  toolName: 'shell',
  arguments: { action: 'exec', command: 'ls' },
  recentCalls: [],
  userId: 1,
  sessionId: 10,
  agentId: null,
  threshold: 80,
  criteria: { highRiskCriteria: 'H', lowRiskCriteria: 'L' },
  ...over,
});

/** 构造带 text() 的伪 Response。 */
function res(status: number, body: string): Response {
  return { status, text: async () => body } as unknown as Response;
}

const okResponse = (p: number) => res(200, JSON.stringify({
  model: 'jev-latest',
  answers: { high_risk: { type: 'noul', noul: p } },
  usage: { input_tokens: 10, output_tokens: 5 },
}));

/** 顺序注入 fetch 响应；用尽后抛错。 */
function installFetch(queue: Array<Response | Error>): void {
  const impls = [...queue];
  (globalThis as { fetch: unknown }).fetch = vi.fn(async () => {
    const next = impls.shift();
    if (!next) throw new Error('no more responses queued');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
}

function restoreFetch(): void {
  delete (globalThis as { fetch?: unknown }).fetch;
}

function prototypeState(assessor: CloudApprovalAssessor): string {
  return (assessor as unknown as { circuit: { snapshot(): { state: string } } }).circuit.snapshot().state;
}

describe('云端审批评估器（熔断联动与记账）', () => {
  it('p>=threshold/100 判高危拒绝；有效拒绝清零连败', async () => {
    const assessor = new CloudApprovalAssessor(null);
    installFetch([okResponse(0.9)]);
    try {
      const acquire = assessor.tryAcquire('model-7');
      const result = await assessor.assess(cfg, input({ threshold: 80 }), acquire.generation);
      expect(result.ok).toBe(true);
      expect(result.highRisk).toBe(true);
      expect(prototypeState(assessor)).toBe('closed'); // 拒绝也是成功，不清熔断
    } finally {
      restoreFetch();
    }
  });

  it('上游 500 计失败，3 次后本实例熔断（tryAcquire 拒绝）', async () => {
    const assessor = new CloudApprovalAssessor(null);
    installFetch([res(500, 'boom'), res(500, 'boom'), res(500, 'boom')]);
    try {
      for (let i = 0; i < 3; i++) {
        const g = assessor.tryAcquire('model-7');
        const r = await assessor.assess(cfg, input(), g.generation);
        expect(r.ok).toBe(false);
      }
      expect(assessor.tryAcquire('model-7').allowed).toBe(false);
    } finally {
      restoreFetch();
    }
  });

  it('模型配置版本变化重置熔断状态', async () => {
    const assessor = new CloudApprovalAssessor(null);
    installFetch([res(500, 'boom'), res(500, 'boom'), res(500, 'boom')]);
    try {
      for (let i = 0; i < 3; i++) {
        const g = assessor.tryAcquire('model-7');
        await assessor.assess(cfg, input(), g.generation);
      }
      expect(assessor.tryAcquire('model-7').allowed).toBe(false);
      // 换模型：新状态
      expect(assessor.tryAcquire('model-8').allowed).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it('成功/失败均尝试记账；记账抛错不影响结论', async () => {
    const recorded: Array<{ success: boolean; errorMessage: string | null }> = [];
    let callCount = 0;
    const recorder = {
      record: vi.fn(async (recordInput: { success: boolean; errorMessage?: string | null }) => {
        callCount += 1;
        recorded.push({ success: recordInput.success, errorMessage: recordInput.errorMessage ?? null });
        if (callCount === 1) throw new Error('db down');
      }),
    };
    const assessor = new CloudApprovalAssessor(recorder as never);
    installFetch([okResponse(0.1), res(401, 'bad key')]);
    try {
      const g = assessor.tryAcquire('model-7');
      await assessor.assess(cfg, input(), g.generation);
      expect(recorded[0]).toEqual({ success: true, errorMessage: null });

      const g2 = assessor.tryAcquire('model-7');
      await assessor.assess(cfg, input(), g2.generation);
      expect(recorded[1]!.success).toBe(false);
      expect(recorded[1]!.errorMessage).toContain('401');
    } finally {
      restoreFetch();
    }
  });

  it('无效概率响应降级为失败', async () => {
    const assessor = new CloudApprovalAssessor(null);
    installFetch([res(200, JSON.stringify({ answers: { high_risk: { type: 'noul', noul: 1.2 } } }))]);
    try {
      const g = assessor.tryAcquire('model-7');
      const r = await assessor.assess(cfg, input(), g.generation);
      expect(r.ok).toBe(false);
      expect(r.reason).toBe('invalid_response');
    } finally {
      restoreFetch();
    }
  });
});
