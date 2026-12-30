import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AskUserQuestionsRegistry } from './ask-user-questions-registry.js';
import { DangerAssessor } from './danger-assessor.js';
import { ToolDispatcher } from './tool-dispatcher.js';
import { ToolRegistry } from './tool-registry.js';
import type { Tool } from './tool.js';
import type { LocalToolExecutor } from '../local/local-tool-executor.js';
import type { LocalToolSessionRegistry } from '../local/local-tool-session-registry.js';
import type { SessionMapper, StreamingWsRegistry } from '../deps.js';
import type { SessionTreeSignalPublisher } from '../approval/session-tree-signal-publisher.js';
import type { LlmAdapter } from '../llm/chat-request.js';
import { CloudApprovalGate, CLOUD_APPROVAL_DENIED_CODE } from '../cloud-approval/cloud-approval-gate.js';
import type { CloudApprovalInvocationContext, CloudApprovalGateResult } from '../cloud-approval/cloud-approval-gate.js';

function mockTool(name: string): Tool & { execute: ReturnType<typeof vi.fn> } {
  return {
    getName: () => name,
    getDescription: () => name,
    getInputSchema: () => ({}),
    getOutputSchema: () => ({}),
    execute: vi.fn(),
  };
}

/** 可编程桩：按 invocations 顺序返回 gate 结论。 */
function stubGate(responses: Array<Partial<CloudApprovalGateResult>>) {
  let call = 0;
  return {
    check: vi.fn(async (invocation: CloudApprovalInvocationContext): Promise<CloudApprovalGateResult> => {
      const next = responses[Math.min(call, responses.length - 1)] ?? { outcome: 'allowed' as const };
      call += 1;
      return { outcome: 'allowed', debug: { assessed: false }, ...next, ...(next.outcome === 'denied' ? { raw: JSON.stringify({ error: 'denied', code: CLOUD_APPROVAL_DENIED_CODE }) } : {}) };
    }),
    calls: () => call,
  };
}

describe('ToolDispatcher × CloudApprovalGate（插桩位置与 LOCAL 零差异）', () => {
  const registryTool = mockTool('web_search');
  const registry = new ToolRegistry([registryTool]);
  const localToolExecutor = { execute: vi.fn(), executeWithMeta: vi.fn(async (...args: unknown[]) => ({ raw: await (localToolExecutor.execute as (...a: unknown[]) => unknown)(...args), approvalMark: null })) } as unknown as LocalToolExecutor & { execute: ReturnType<typeof vi.fn> };
  const dangerAssessor = new DangerAssessor({ chat: vi.fn(), stream: vi.fn() } as unknown as LlmAdapter);
  const sessionMapper = { selectById: vi.fn() } as unknown as SessionMapper;
  const streamingWsRegistry = { hasConnection: vi.fn(), send: vi.fn() } as unknown as StreamingWsRegistry;
  const askUserQuestionsRegistry = { register: vi.fn(), waitForAnswer: vi.fn() } as unknown as AskUserQuestionsRegistry;
  const localToolSessionRegistry = { getUserIdForSession: vi.fn(), isConnected: vi.fn() } as unknown as LocalToolSessionRegistry;
  const treeSignalPublisher = { publishForSession: vi.fn() } as unknown as SessionTreeSignalPublisher;

  beforeEach(() => {
    registryTool.execute.mockReset();
    localToolExecutor.execute.mockReset();
    sessionMapper.selectById.mockReset();
  });

  function makeDispatcher(gate: unknown): ToolDispatcher {
    return new ToolDispatcher(
      registry, localToolExecutor, dangerAssessor, sessionMapper, streamingWsRegistry,
      askUserQuestionsRegistry, localToolSessionRegistry, treeSignalPublisher,
      null, null, null, null, null, null, null, null, null, null, gate as never,
    );
  }

  it('CLOUD：gate 拒绝时工具零执行，结果为带码错误 JSON', async () => {
    const gate = stubGate([{ outcome: 'denied' }]);
    const dispatcher = makeDispatcher(gate);
    const result = await dispatcher.dispatchInvocation({
      callId: 'c1', toolName: 'web_search', argumentsJson: '{}', executionMode: 'CLOUD',
      sessionId: 1, userId: 1, executionUserId: null, workspace: null,
      permissionLevel: null, modelConfig: null, sessionTools: null,
    });
    expect(result.status).toBe('error');
    expect(result.content).toContain(CLOUD_APPROVAL_DENIED_CODE);
    expect(registryTool.execute).not.toHaveBeenCalled();
    expect(gate.calls()).toBe(1);
  });

  it('CLOUD：gate 放行时正常执行', async () => {
    const gate = stubGate([{ outcome: 'allowed' }]);
    const dispatcher = makeDispatcher(gate);
    registryTool.execute.mockResolvedValue('search-ok');
    const result = await dispatcher.dispatchInvocation({
      callId: 'c2', toolName: 'web_search', argumentsJson: '{}', executionMode: 'CLOUD',
      sessionId: 1, userId: 1, executionUserId: null, workspace: null,
      permissionLevel: null, modelConfig: null, sessionTools: null,
    });
    expect(result.status).toBe('success');
    expect(result.content).toBe('search-ok');
    expect(registryTool.execute).toHaveBeenCalledTimes(1);
  });

  it('LOCAL：gate 不被调用，执行链零差异', async () => {
    const gate = stubGate([{ outcome: 'denied' }]);
    const dispatcher = makeDispatcher(gate);
    registryTool.execute.mockResolvedValue('local-ok');
    const result = await dispatcher.dispatchInvocation({
      callId: 'c3', toolName: 'web_search', argumentsJson: '{}', executionMode: 'LOCAL',
      sessionId: 1, userId: 1, executionUserId: null, workspace: null,
      permissionLevel: 'FULL', modelConfig: null, sessionTools: null,
    });
    expect(gate.calls()).toBe(0);
    // web_search 属 SERVER_ONLY：LOCAL 下也服务端执行（既有行为），结果不受 gate 拒绝影响
    expect(registryTool.execute).toHaveBeenCalledTimes(1);
    expect(result.content).toBe('local-ok');
  });

  it('未注入 gate：行为与旧版完全一致', async () => {
    const dispatcher = makeDispatcher(null);
    registryTool.execute.mockResolvedValue('legacy-ok');
    const result = await dispatcher.dispatchInvocation({
      callId: 'c4', toolName: 'web_search', argumentsJson: '{}', executionMode: 'CLOUD',
      sessionId: 1, userId: 1, executionUserId: null, workspace: null,
      permissionLevel: null, modelConfig: null, sessionTools: null,
    });
    expect(result.content).toBe('legacy-ok');
    expect(registryTool.execute).toHaveBeenCalledTimes(1);
  });

  it('invocation 携带 recentCalls / deniedApprovalKeys 透传给 gate', async () => {
    const gate = stubGate([{ outcome: 'allowed' }]);
    const dispatcher = makeDispatcher(gate);
    registryTool.execute.mockResolvedValue('ok');
    await dispatcher.dispatchInvocation({
      callId: 'c5', toolName: 'web_search', argumentsJson: '{}', executionMode: 'CLOUD',
      sessionId: 1, userId: 1, executionUserId: null, workspace: null,
      permissionLevel: null, modelConfig: null, sessionTools: null,
      recentCalls: [{ tool: 'shell', arguments: { action: 'exec' } }],
      deniedApprovalKeys: new Set(['shell\u0000{}']),
    });
    const passed = (gate.check as ReturnType<typeof vi.fn>).mock.calls[0][0] as CloudApprovalInvocationContext;
    expect(passed.recentCalls).toEqual([{ tool: 'shell', arguments: { action: 'exec' } }]);
    expect(passed.deniedKeys?.has('shell\u0000{}')).toBe(true);
  });
});
