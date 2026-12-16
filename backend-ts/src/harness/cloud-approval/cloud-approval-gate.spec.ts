import { describe, expect, it, vi } from 'vitest';
import { CloudApprovalGate, denyKeyOf, matchShellCommandOrInput, MAX_RECENT_CALLS } from './cloud-approval-gate.js';
import { CloudApprovalAssessor } from './cloud-approval-assessor.js';
import { defaultCloudApprovalPolicy } from './cloud-approval-policy.js';
import type { CloudApprovalRecentCall } from './cloud-approval-assessor.js';

const usableModel = {
  id: 7,
  modelType: 'decision',
  status: 1,
  authType: 'api_key',
  deleted: 0,
  baseUrl: 'https://decisions.example.com/v1',
  modelId: 'jev-latest',
  apiKey: 'sk-test',
};

interface GateHarness {
  gate: CloudApprovalGate;
  policy: (policyJson: string) => void;
  userMode: (mode: string | null) => void;
  assessResults: Array<{ ok: boolean; highRisk: boolean; probability: number }>;
  recentCallsSeen: Array<CloudApprovalRecentCall[] | null>;
  deniedKeysSeen: Array<ReadonlySet<string> | null>;
}

function makeGate(opts: { policy?: string; userMode?: string | null } = {}): GateHarness {
  let policyRaw = opts.policy ?? JSON.stringify({ enabled: true, decisionModelId: 7, threshold: 80 });
  let mode = opts.userMode ?? 'INHERIT';
  const assessResults: Array<{ ok: boolean; highRisk: boolean; probability: number }> = [];
  const recentCallsSeen: Array<CloudApprovalRecentCall[] | null> = [];
  const deniedKeysSeen: Array<ReadonlySet<string> | null> = [];
  const assessor = {
    tryAcquire: vi.fn(() => ({ allowed: true, generation: 1, probe: false })),
    assess: vi.fn(async (_cfg: unknown, input: { recentCalls: CloudApprovalRecentCall[] }) => {
      recentCallsSeen.push(input.recentCalls);
      const next = assessResults.shift() ?? { ok: true, highRisk: false, probability: 0.1 };
      return { ...next, reason: next.ok ? '' : 'timeout', attempted: true };
    }),
  } as unknown as CloudApprovalAssessor;
  const gate = new CloudApprovalGate({
    settings: { getValue: vi.fn(async () => policyRaw) },
    userRepo: {
      findById: vi.fn(async () => ({ cloudApprovalMode: mode })),
      findOwnerIdBySessionId: vi.fn(async () => null),
    },
    modelLookup: vi.fn(async () => usableModel),
    assessor,
  });
  return {
    gate,
    policy: (p: string) => { policyRaw = p; },
    userMode: (m: string | null) => { mode = m ?? 'INHERIT'; },
    assessResults,
    recentCallsSeen,
    deniedKeysSeen,
  };
}

const invocation = (over: Partial<Parameters<CloudApprovalGate['check']>[0]> = {}) => ({
  toolName: 'shell',
  argumentsJson: JSON.stringify({ action: 'exec', command: 'redis-cli INFO keyspace' }),
  userId: 1,
  sessionId: 10,
  agentId: null,
  recentCalls: null,
  deniedKeys: null,
  ...over,
});

describe('云端审批门（阈值/免审/黑名单/短路/降级）', () => {
  it('p=0.8 达到阈值 80 拒绝；0.7999 放行（不取整）', async () => {
    const h = makeGate();
    h.assessResults.push({ ok: true, highRisk: true, probability: 0.8 });
    const denied = await h.gate.check(invocation());
    expect(denied.outcome).toBe('denied');
    expect(denied.raw).toContain('危险评分 80 分');
    expect(denied.raw).toContain('拦截阈值 80 分');

    h.assessResults.push({ ok: true, highRisk: false, probability: 0.7999 });
    const allowed = await h.gate.check(invocation());
    expect(allowed.outcome).toBe('allowed');
  });

  it('全局关闭 / 用户强制关闭：不查模型不发请求', async () => {
    const h = makeGate({ policy: JSON.stringify({ enabled: false }) });
    const result = await h.gate.check(invocation());
    expect(result.outcome).toBe('allowed');
    expect(result.debug?.assessed).toBe(false);

    const h2 = makeGate({ userMode: 'FORCE_OFF' });
    const r2 = await h2.gate.check(invocation());
    expect(r2.outcome).toBe('allowed');
    expect(r2.debug?.assessed).toBe(false);
  });

  it('强制开启覆盖全局关闭', async () => {
    const h = makeGate({ policy: JSON.stringify({ enabled: false, decisionModelId: 7, threshold: 80 }), userMode: 'FORCE_ON' });
    h.assessResults.push({ ok: true, highRisk: true, probability: 0.95 });
    const r = await h.gate.check(invocation());
    expect(r.outcome).toBe('denied');
  });

  it('免审清单零评分', async () => {
    const h = makeGate();
    for (const [tool, args] of [
      ['read_file', '{"path":"a"}'],
      ['write_file', '{"path":"a","content":"x"}'],
      ['shell', '{"action":"await_async","session_id":"s"}'],
      ['shell', '{"action":"list"}'],
      ['wait_subagents', '{}'],
    ] as const) {
      const r = await h.gate.check(invocation({ toolName: tool, argumentsJson: args }));
      expect(r.outcome).toBe('allowed');
      expect(r.debug?.assessed).toBe(false);
    }
  });

  it('黑名单先于 Jev 且不受开关影响', async () => {
    const h = makeGate({ policy: JSON.stringify({ enabled: false }) });
    const r = await h.gate.check(invocation({
      argumentsJson: JSON.stringify({ action: 'exec', command: 'pkill -f node' }),
    }));
    expect(r.outcome).toBe('error');
    expect(r.raw).toContain('命令被拒绝');
    const h2 = makeGate();
    const r2 = await h2.gate.check(invocation({
      argumentsJson: JSON.stringify({ action: 'write_stdin', input: 'killall node' }),
    }));
    expect(r2.outcome).toBe('error');
  });

  it('精确短路：与被拒调用完全一致不再评分；参数变化仍评分', async () => {
    const sameArgs = JSON.stringify({ action: 'exec', command: 'redis-cli MONITOR' });
    // 命中：不请求 Jev，直接返回同内容拒绝
    const h2 = makeGate();
    const r = await h2.gate.check(invocation({
      argumentsJson: sameArgs,
      deniedKeys: new Set([denyKeyOf('shell', sameArgs)]),
    }));
    expect(r.outcome).toBe('denied');
    expect(r.debug?.assessed).toBe(false);
    expect(r.raw).toContain('与先前被拒调用一致');

    // 参数有变化：不命中，仍独立评分
    const h3 = makeGate();
    h3.assessResults.push({ ok: true, highRisk: false, probability: 0.1 });
    const changed = await h3.gate.check(invocation({
      argumentsJson: JSON.stringify({ action: 'exec', command: 'redis-cli MONITOR -n 2' }),
      deniedKeys: new Set([denyKeyOf('shell', sameArgs)]),
    }));
    expect(changed.outcome).toBe('allowed');
    expect(changed.debug?.assessed).toBe(true);

    // 未命中键：正常评分
    const h4 = makeGate();
    h4.assessResults.push({ ok: true, highRisk: false, probability: 0.1 });
    const normal = await h4.gate.check(invocation({
      argumentsJson: sameArgs,
      deniedKeys: new Set([denyKeyOf('read_file', sameArgs)]),
    }));
    expect(normal.outcome).toBe('allowed');
    expect(normal.debug?.assessed).toBe(true);
  });

  it('评分失败降级放行：超时/无效响应不计入拒绝', async () => {
    const h = makeGate();
    h.assessResults.push({ ok: false, highRisk: false, probability: 0 });
    const r = await h.gate.check(invocation());
    expect(r.outcome).toBe('allowed');
    expect(r.debug?.reason).toBe('timeout');
  });

  it('模型不可用 / 策略读取失败：放行并标注原因', async () => {
    const h = makeGate({ policy: JSON.stringify({ enabled: true, decisionModelId: 99, threshold: 80 }) });
    // modelLookup 返回停用模型
    (h.gate as unknown as { deps: { modelLookup: ReturnType<typeof vi.fn> } }).deps.modelLookup
      .mockResolvedValue({ ...usableModel, status: 0 });
    const r = await h.gate.check(invocation());
    expect(r.outcome).toBe('allowed');
    expect(r.debug?.reason).toBe('model_unavailable');
  });

  it('userId 缺失按 sessionId 回查归属；无法确定回落全局', async () => {
    const h = makeGate();
    h.assessResults.push({ ok: true, highRisk: false, probability: 0.1 });
    await h.gate.check(invocation({ userId: null }));
    const repo = (h.gate as unknown as { deps: { userRepo: { findOwnerIdBySessionId: ReturnType<typeof vi.fn> } } }).deps.userRepo;
    expect(repo.findOwnerIdBySessionId).toHaveBeenCalledWith(10);
  });

  it('历史样本截到上限 5 条', async () => {
    const h = makeGate();
    h.assessResults.push({ ok: true, highRisk: false, probability: 0.1 });
    const history = Array.from({ length: 8 }, (_, i) => ({
      tool: 'shell',
      arguments: { action: 'exec', command: `cmd-${i}` },
    }));
    await h.gate.check(invocation({ recentCalls: history }));
    expect(h.recentCallsSeen[0]!.length).toBe(MAX_RECENT_CALLS);
  });

  it('熔断开启时跳过评分直接放行', async () => {
    const assessor = {
      tryAcquire: vi.fn(() => ({ allowed: false, generation: 1, probe: false })),
      assess: vi.fn(),
    } as unknown as CloudApprovalAssessor;
    const gate = new CloudApprovalGate({
      settings: { getValue: vi.fn(async () => JSON.stringify({ enabled: true, decisionModelId: 7, threshold: 80 })) },
      userRepo: { findById: vi.fn(async () => ({ cloudApprovalMode: 'INHERIT' })), findOwnerIdBySessionId: vi.fn(async () => null) },
      modelLookup: vi.fn(async () => usableModel),
      assessor,
    });
    const r = await gate.check(invocation());
    expect(r.outcome).toBe('allowed');
    expect(r.debug?.reason).toBe('circuit_open');
    expect(assessor.assess).not.toHaveBeenCalled();
  });
});

describe('matchShellCommandOrInput（黑名单前置范围）', () => {
  it('exec 查 command、write_stdin 查 input、其他动作不查', () => {
    expect(matchShellCommandOrInput('shell', JSON.stringify({ action: 'exec', command: 'pkill node' }))?.id).toBe('pkill-node');
    expect(matchShellCommandOrInput('shell', JSON.stringify({ action: 'write_stdin', input: 'killall node' }))?.id).toBe('killall');
    expect(matchShellCommandOrInput('shell', JSON.stringify({ action: 'list' }))).toBeNull();
    expect(matchShellCommandOrInput('shell', 'bad-json')).toBeNull();
    expect(matchShellCommandOrInput('read_file', '{}')).toBeNull();
  });

  it('denyKeyOf：工具名与参数共同决定键', () => {
    expect(denyKeyOf('shell', 'a')).not.toBe(denyKeyOf('shell', 'b'));
    expect(denyKeyOf('shell', 'a')).not.toBe(denyKeyOf('read_file', 'a'));
  });
});
