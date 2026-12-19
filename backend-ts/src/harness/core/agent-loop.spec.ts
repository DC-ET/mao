import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentLoop } from './agent-loop.js';
import { AgentExecutionContext } from './agent-execution-context.js';
import { CompactionConfig } from './compaction-config.js';
import { CompactionSignalBus } from './compaction-signal-bus.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import type { AgentEventListener } from './agent-event-listener.js';
import { PromptEngine } from './prompt-engine.js';
import type { ContextManager } from './context-manager.js';
import type { BackgroundTaskManager } from './background-task-manager.js';
import type { SessionCompactionOrchestrator } from './session-compaction-orchestrator.js';
import type { ActiveContextCalculator } from './active-context-calculator.js';
import type { ToolDispatcher } from '../tool/tool-dispatcher.js';
import type { ChatRequest, LlmAdapter, StreamCallback, StreamChunk, ToolCall } from '../llm/chat-request.js';
import type { ShellSessionManager } from '../shell/shell-session-manager.js';

import type { SessionService } from '../deps.js';
import type { McpClientManager } from '../mcp/mcp-client-manager.js';
import type { Tool } from '../tool/tool.js';
import { ToolCallContext } from '../tool/tool-call-context.js';
import { NoProgressLoopException } from './no-progress-guard.js';
import { roundSignature, type NoProgressCall } from './no-progress-notice.js';
import { RuntimeDataResolver } from '../runtime/runtime-data-resolver.js';
import { resetPrefixMonitorForTest } from './prompt-prefix-monitor.js';

describe('AgentLoop', () => {
  const llmAdapter = { stream: vi.fn(), chat: vi.fn() } as unknown as LlmAdapter & { stream: ReturnType<typeof vi.fn> };
  const promptEngine = { buildRequest: vi.fn() } as unknown as PromptEngine & { buildRequest: ReturnType<typeof vi.fn> };
  const contextManager = {} as ContextManager;
  const toolDispatcher = { dispatchInvocation: vi.fn() } as unknown as ToolDispatcher & { dispatchInvocation: ReturnType<typeof vi.fn> };
  const backgroundTaskManager = {
    consumeCompletedResults: vi.fn(),
  } as unknown as BackgroundTaskManager & { consumeCompletedResults: ReturnType<typeof vi.fn> };
  const shellSessionManager = {
    closeByConversation: vi.fn(),
  } as unknown as ShellSessionManager & { closeByConversation: ReturnType<typeof vi.fn> };
  const activityHeartbeat = { touch: vi.fn(), start: vi.fn(), stop: vi.fn(), clear: vi.fn() };
  const sessionService = {
    loadContextAnchor: vi.fn(),
    getMaxMessageId: vi.fn(),
    getSession: vi.fn(),
    updateContextAnchor: vi.fn(),
    updateContextTokens: vi.fn(async () => undefined),
  } as unknown as SessionService & {
    loadContextAnchor: ReturnType<typeof vi.fn>;
    getMaxMessageId: ReturnType<typeof vi.fn>;
    getSession: ReturnType<typeof vi.fn>;
  };
  const sessionCompactionOrchestrator = {
    compact: vi.fn(),
  } as unknown as SessionCompactionOrchestrator & { compact: ReturnType<typeof vi.fn> };
  const activeContextCalculator = {
    activeFromMessageSuffix: vi.fn(),
  } as unknown as ActiveContextCalculator & { activeFromMessageSuffix: ReturnType<typeof vi.fn> };
  const mcpClientManager = { closeSession: vi.fn() } as unknown as McpClientManager;
  const agentLoop = new AgentLoop(
    llmAdapter, promptEngine, contextManager, toolDispatcher, backgroundTaskManager,
    shellSessionManager, activityHeartbeat, sessionService, sessionCompactionOrchestrator,
    activeContextCalculator, mcpClientManager,
  );

  beforeEach(() => {
    vi.clearAllMocks();
  });

  function stubActiveContext(tokens: number): void {
    activeContextCalculator.activeFromMessageSuffix.mockReturnValue(tokens);
    sessionService.loadContextAnchor.mockResolvedValue({ lastPromptTokens: 0, contextAnchorMsgId: 0 });
    sessionService.getMaxMessageId.mockResolvedValue(1);
    sessionService.getSession.mockResolvedValue({ phase: 'RUNNING' });
  }

  function toolResult(content: string, status: 'success' | 'error' = 'success') {
    return { callId: 'call', status, content };
  }

  function listener(): AgentEventListener & Record<string, ReturnType<typeof vi.fn>> {
    return {
      onContentDelta: vi.fn(),
      onToolCallStart: vi.fn(),
      onToolCallResult: vi.fn(),
      onToolCallArgsDelta: vi.fn(),
      onMessageEnd: vi.fn(),
      onError: vi.fn(),
      onThinkingDelta: vi.fn(),
      onLlmStreamReset: vi.fn(),
      onContextWindow: vi.fn(),
      onThinkingStart: vi.fn(),
      onThinkingEnd: vi.fn(),
      onRoundStart: vi.fn(),
      onRoundEnd: vi.fn(),
    };
  }

  function persistence() {
    return { onSaveAssistantMessage: vi.fn(), onSaveToolMessage: vi.fn() };
  }

  function namedTool(name: string): Tool {
    return { getName: () => name, getDescription: () => name, getInputSchema: () => ({}), getOutputSchema: () => ({}), execute: () => '' };
  }

  function context(): AgentExecutionContext {
    const ctx = new AgentExecutionContext();
    ctx.sessionId = 11;
    ctx.userId = 7;
    ctx.executionMode = 'CLOUD';
    ctx.workspace = '/repo';
    ctx.permissionLevel = 'READ_ONLY';
    ctx.addUserMessage('hi');
    ctx.tools = [namedTool('read_file')];
    return ctx;
  }

  function contextWithMidLoopConfig(window: number, triggerRatio: number): AgentExecutionContext {
    const ctx = context();
    const cfg = new CompactionConfig();
    cfg.enabled = true;
    cfg.loopMidwayCompact = true;
    cfg.contextWindowTokens = window;
    cfg.triggerRatio = triggerRatio;
    ctx.compactionConfig = cfg;
    ctx.modelConfig = { contextWindowTokens: window };
    return ctx;
  }

  function contentChunk(reasoning: string | null, content: string | null): StreamChunk {
    return { choices: [{ delta: { reasoningContent: reasoning ?? undefined, content: content ?? undefined } }] };
  }

  function toolChunk(toolCall: ToolCall): StreamChunk {
    return { choices: [{ delta: { toolCalls: [toolCall] } }] };
  }

  function stubToolThenDone(): void {
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({
          id: 'call-1',
          function: { name: 'read_file', arguments: '{"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });
  }

  it.each([
    'LLM API returned 400: invalid summary',
    'LLM call failed: timeout',
  ])('preserves the original LLM error across repeated callbacks: %s', async (message) => {
    const failure = new Error(message);
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(42);
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      try {
        callback.onError(failure);
      } catch (error) {
        callback.onError(error);
      }
    });

    await expect(agentLoop.execute(context(), listener(), persistence())).rejects.toBe(failure);
    expect(failure.message).toBe(message);
  });

  it('executeStreamsPlainAssistantMessageAndPersistsIt', async () => {
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValueOnce({ 'task-1': 'done' }).mockReturnValue({});
    stubActiveContext(42);
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      callback.onChunk(contentChunk('thinking', null));
      callback.onChunk(contentChunk(null, 'hello'));
      callback.onComplete({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
    });

    await agentLoop.execute(ctx, l, p);

    expect(ctx.messages.map((m) => m.role)).toEqual(expect.arrayContaining(['user', 'assistant']));
    expect(l.onThinkingDelta).toHaveBeenCalledWith('thinking');
    expect(l.onContentDelta).toHaveBeenCalledWith('hello');
    expect(l.onMessageEnd).toHaveBeenCalled();
    expect(p.onSaveAssistantMessage).toHaveBeenCalledWith('hello', 'thinking', [], expect.objectContaining({ totalTokens: 12 }));
    expect(shellSessionManager.closeByConversation).toHaveBeenCalledWith(11);
  });

  it('executeAwaitsAssistantPersistBeforeReturning', async () => {
    const ctx = context();
    const l = listener();
    let persistFinished = false;
    const p = {
      onSaveAssistantMessage: vi.fn(async () => {
        await new Promise((r) => setTimeout(r, 30));
        persistFinished = true;
      }),
      onSaveToolMessage: vi.fn(),
    };
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(42);
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      callback.onChunk(contentChunk(null, 'hello'));
      callback.onComplete({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
    });

    await agentLoop.execute(ctx, l, p);
    expect(persistFinished).toBe(true);
  });

  it('keeps after-stream persistence failures from becoming unhandled rejections', async () => {
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(42);
    // 直接返回原生 rejected promise：vi.fn 的 mockRejectedValue 会被 tinyspy 挂 then，
    // 在测试进程里不会产生 unhandledRejection，复现不了生产崩溃路径。
    const originalUpdateAnchor = sessionService.updateContextAnchor;
    (sessionService as unknown as { updateContextAnchor: () => Promise<void> }).updateContextAnchor =
      () => Promise.reject(new Error('read ECONNRESET'));
    // 流先正常结束（触发 afterStream），随后适配器抛错（跳过 Promise.all）
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      callback.onChunk(contentChunk(null, 'hello'));
      callback.onComplete({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
      throw new Error('read ECONNRESET');
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await expect(agentLoop.execute(ctx, l, p)).rejects.toThrow();
      // 给微任务一个窗口，让潜在 unhandledRejection 浮出来
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
      (sessionService as unknown as { updateContextAnchor: unknown }).updateContextAnchor = originalUpdateAnchor;
    }
    expect(unhandled).toEqual([]);
  });

  it('executeDiscardsPartialOutputWhenStreamIsRetried', async () => {
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(42);
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      callback.onChunk(contentChunk('old thinking', null));
      callback.onChunk(contentChunk(null, 'partial'));
      callback.onStreamReset?.();
      callback.onChunk(contentChunk('new thinking', null));
      callback.onChunk(contentChunk(null, 'replacement'));
      callback.onComplete({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
    });

    await agentLoop.execute(ctx, l, p);

    expect(l.onLlmStreamReset).toHaveBeenCalled();
    expect(p.onSaveAssistantMessage).toHaveBeenCalledWith('replacement', 'new thinking', [], expect.anything());
  });

  it('executeRunsToolCallThenContinuesToSynthesisRound', async () => {
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true,"_private_diff":{"diff_mode":"PATCH"}}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({
          id: 'call-1',
          function: { name: 'read_file', arguments: '{' },
        }));
        callback.onChunk(toolChunk({
          function: { arguments: '"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(p.onSaveAssistantMessage.mock.calls[0][3]).toEqual(expect.objectContaining({ 'call-1': expect.any(String) }));
    expect(p.onSaveToolMessage).toHaveBeenCalledWith('call-1', '{"ok":true,"_private_diff":{"diff_mode":"PATCH"}}', null);
    expect(p.onSaveAssistantMessage).toHaveBeenCalledWith('done', null, [], expect.anything());
    expect(l.onToolCallStart).toHaveBeenCalledTimes(2);
    expect(l.onToolCallStart).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'call-1',
      function: expect.objectContaining({ arguments: '{"path":"a"}' }),
    }));
    expect(l.onToolCallResult).toHaveBeenCalledWith('call-1', expect.any(String), expect.objectContaining({ status: 'success' }));
    expect(ctx.messages.map((m) => m.role)).toEqual(expect.arrayContaining(['assistant', 'tool', 'assistant']));
  });

  it('sniffsBackendTruncationIntoBothMetadataAndLiveMeta', async () => {
    // 技术方案 5.6：结果 JSON 顶层 truncated===true → 落库 metadataJson（历史回放）+ meta 通道（实时事件）双写。
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(
      { ...toolResult('{"content":"xxxxx","truncated":true}'), approvalMark: { mode: 'llm', approved: true, reason: '符合用户指令' } },
    );
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ id: 'call-1', function: { name: 'read_file', arguments: '{"path":"a"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(l.onToolCallResult).toHaveBeenCalledWith(
      'call-1', expect.any(String), expect.objectContaining({ status: 'success', resultTruncated: true }),
    );
    const saved = p.onSaveToolMessage.mock.calls[0];
    expect(saved[0]).toBe('call-1');
    const meta = JSON.parse(saved[2] as string);
    // 与 approvalMark 共存、互不覆盖。
    expect(meta.resultTruncated).toBe(true);
    expect(meta.approvalMark).toEqual({ mode: 'llm', approved: true, reason: '符合用户指令' });
  });

  it('doesNotMarkTruncationForNonJsonOrFlaglessResults', async () => {
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('plain text, not json'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ id: 'call-2', function: { name: 'read_file', arguments: '{"path":"a"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    const [, , meta] = (l.onToolCallResult.mock.calls[0] ?? []) as [string, string, Record<string, unknown> | undefined];
    expect(meta?.resultTruncated ?? undefined).toBeUndefined();
    expect(p.onSaveToolMessage.mock.calls[0][2]).toBeNull();
  });

  it('merges repeated tool-call chunks that carry the same id instead of starting each chunk', async () => {
    const ctx = context();
    ctx.tools = [namedTool('write_file')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({
          id: 'call_80eb756f08f94773b4f97c60',
          function: { name: 'write_file', arguments: '{"path":' },
        }));
        callback.onChunk(toolChunk({
          id: 'call_80eb756f08f94773b4f97c60',
          function: { name: 'write_file', arguments: '"a.html",' },
        }));
        callback.onChunk(toolChunk({
          id: 'call_80eb756f08f94773b4f97c60',
          function: { name: 'write_file', arguments: '"content":"x"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(l.onToolCallStart).toHaveBeenCalledTimes(2);
    expect(l.onToolCallStart).toHaveBeenLastCalledWith(expect.objectContaining({
      id: 'call_80eb756f08f94773b4f97c60',
      function: expect.objectContaining({ name: 'write_file', arguments: '{"path":"a.html","content":"x"}' }),
    }));
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(1);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      callId: 'call_80eb756f08f94773b4f97c60',
      toolName: 'write_file',
      argumentsJson: '{"path":"a.html","content":"x"}',
      executionMode: 'CLOUD',
      sessionId: 11,
      userId: 7,
      executionUserId: ctx.executionUserId ?? null,
      workspace: '/repo',
      permissionLevel: 'READ_ONLY',
      sessionTools: ctx.tools,
    }));
    expect(p.onSaveAssistantMessage.mock.calls[0][2]).toHaveLength(1);
    expect(p.onSaveAssistantMessage.mock.calls[0][2][0]).toEqual(expect.objectContaining({
      id: 'call_80eb756f08f94773b4f97c60',
      summary: '写入 a.html',
    }));
  });

  it('keeps parallel tool_call_id isolated after awaits', async () => {
    const ctx = context();
    ctx.tools = [namedTool('read_file'), namedTool('shell')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    const seen: string[] = [];
    toolDispatcher.dispatchInvocation.mockImplementation(async (inv: { toolName: string }) => {
      const name = inv.toolName;
      await new Promise((r) => setTimeout(r, name === 'read_file' ? 25 : 5));
      seen.push(`${name}:${ToolCallContext.getToolCallId() ?? ''}`);
      return toolResult('{"ok":true}');
    });
    llmAdapter.stream.mockImplementationOnce(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      callback.onChunk(toolChunk({ id: 'call-read', index: 0, function: { name: 'read_file', arguments: '{"path":"a"}' } }));
      callback.onChunk(toolChunk({ id: 'call-shell', index: 1, function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
      callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    });

    await agentLoop.execute(ctx, l, p);

    expect(seen.sort()).toEqual(['read_file:call-read', 'shell:call-shell']);
  });

  it('does not process or persist parallel tool results after cancellation wins the race', async () => {
    const ctx = context();
    ctx.tools = [namedTool('read_file'), namedTool('shell')];
    const l = listener();
    const p = persistence();
    const cancelFlag = agentLoop.registerCancelFlag(11);
    // 停机收尾据此枚举本实例全部在途执行（含飞书/钉钉/微信入站，它们不经 wsHandler 登记）。
    expect(agentLoop.listActiveSessionIds()).toContain(11);
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    let dispatchCount = 0;
    toolDispatcher.dispatchInvocation.mockImplementation(async () => {
      dispatchCount++;
      if (dispatchCount === 2) cancelFlag.set(true);
      return toolResult(dispatchCount === 1 ? '{"total_lines":2}' : '{"exit_code":0}');
    });
    llmAdapter.stream.mockImplementationOnce(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      callback.onChunk(toolChunk({ id: 'call-read', index: 0, function: { name: 'read_file', arguments: '{"path":"a"}' } }));
      callback.onChunk(toolChunk({ id: 'call-shell', index: 1, function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
      callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    });

    await agentLoop.execute(ctx, l, p);

    expect(l.onToolCallResult).not.toHaveBeenCalled();
    expect(p.onSaveAssistantMessage).not.toHaveBeenCalled();
    expect(p.onSaveToolMessage).not.toHaveBeenCalled();
    expect(ctx.messages.some((m) => m.role === 'assistant' || m.role === 'tool')).toBe(false);
    expect(l.onMessageEnd).toHaveBeenCalledTimes(1);
    // 执行结束（无论正常收尾还是被取消）必须摘除标志：否则停机收尾会一直以为该会话在跑，
    // 每次部署都白等满 grace，孤儿巡检也会永久跳过它。
    expect(agentLoop.listActiveSessionIds()).not.toContain(11);
    expect(activityHeartbeat.stop).toHaveBeenCalledWith(11);
  });

  it('keeps interleaved tool-call argument chunks bound to their index', async () => {
    const ctx = context();
    ctx.tools = [namedTool('shell'), namedTool('read_file')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({
          index: 0,
          id: 'call-shell',
          function: { name: 'shell', arguments: '{"command":' },
        }));
        callback.onChunk(toolChunk({
          index: 1,
          id: 'call-read',
          function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
        }));
        callback.onChunk(toolChunk({
          index: 0,
          function: { arguments: '"pwd"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(l.onToolCallArgsDelta).toHaveBeenCalledWith('call-shell', '{"command":"pwd"}');
    expect(l.onToolCallArgsDelta).toHaveBeenCalledWith('call-read', '{"path":"a.ts"}');
    expect(l.onToolCallStart).toHaveBeenCalledWith(expect.objectContaining({
      id: 'call-shell',
      function: expect.objectContaining({ arguments: '{"command":"pwd"}' }),
    }));
    expect(l.onToolCallStart).toHaveBeenCalledWith(expect.objectContaining({
      id: 'call-read',
      function: expect.objectContaining({ arguments: '{"path":"a.ts"}' }),
    }));
    expect(vi.mocked(l.onToolCallStart).mock.calls.filter(([tc]) => tc.id === 'call-shell')).toHaveLength(2);
    expect(vi.mocked(l.onToolCallStart).mock.calls.filter(([tc]) => tc.id === 'call-read')).toHaveLength(2);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'shell',
      argumentsJson: '{"command":"pwd"}',
      executionMode: 'CLOUD',
      sessionId: 11,
      userId: 7,
      executionUserId: ctx.executionUserId ?? null,
      workspace: '/repo',
      permissionLevel: 'READ_ONLY',
      sessionTools: ctx.tools,
    }));
  });

  it('creates tool calls from index-only deltas whose gateway never sends ids', async () => {
    // 部分 OpenAI 兼容网关只按 index 分片、从不回传 id：mergeToolCall 必须把这类
    // 分片当新 tool call 追加，否则整段调用被静默丢弃（连第一个都进不了 toolCalls）。
    const ctx = context();
    ctx.tools = [namedTool('shell'), namedTool('read_file')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ index: 0, function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
        callback.onChunk(toolChunk({ index: 1, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(2);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'shell',
      argumentsJson: '{"command":"pwd"}',
    }));
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'read_file',
      argumentsJson: '{"path":"a.ts"}',
    }));
    // 派发时必须带上合成 id：缺 id 时 tool 消息的 toolCallId 为空，normalizeChatMessages
    // 会把第 2 轮起的 tool 结果整体剥掉，严格网关还会因 tool_calls[].id 缺失 400
    for (const [invocation] of vi.mocked(toolDispatcher.dispatchInvocation).mock.calls) {
      expect(invocation.callId).toMatch(/^call-/);
    }
    // 助手 tool_calls 与 tool 消息必须按 id 一一配对（历史归一化与持久化的前提）
    const assistant = ctx.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
    expect(assistant).toBeDefined();
    const callIds = assistant!.toolCalls!.map((tc) => tc.id);
    expect(callIds.every((id) => typeof id === 'string' && id !== '')).toBe(true);
    expect(new Set(callIds).size).toBe(2);
    expect(ctx.messages.filter((m) => m.role === 'tool').map((m) => m.toolCallId).sort())
      .toEqual([...callIds].sort());
    expect(vi.mocked(p.onSaveToolMessage).mock.calls.map(([toolCallId]) => toolCallId).sort())
      .toEqual([...callIds].sort());
    // 首片即派发开始事件（early start 也依赖 id 去重）
    expect(vi.mocked(l.onToolCallStart).mock.calls.every(([tc]) => typeof tc.id === 'string' && tc.id !== '')).toBe(true);
  });

  it('keeps synthesized ids distinct when index-only calls repeat in later rounds', async () => {
    // 同一 index 会在后续轮次复用：按 index 推导 id 会让 normalizeChatMessages 的配对表
    // 跨轮错并（两轮的 tool 消息都被当成同一调用的结果），必须按调用唯一。
    const ctx = context();
    ctx.tools = [namedTool('shell'), namedTool('read_file')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call === 0) {
        call++;
        callback.onChunk(toolChunk({ index: 0, function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else if (call === 1) {
        call++;
        callback.onChunk(toolChunk({ index: 0, function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }));
        callback.onComplete({ promptTokens: 4, completionTokens: 2, totalTokens: 6 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 5, completionTokens: 1, totalTokens: 6 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(2);
    const [assistant1, tool1, assistant2, tool2] = ctx.messages.filter(
      (m) => m.role === 'assistant' || m.role === 'tool',
    );
    const id1 = assistant1.toolCalls![0].id;
    const id2 = assistant2.toolCalls![0].id;
    expect(id1).toMatch(/^call-/);
    expect(id2).toMatch(/^call-/);
    expect(id2).not.toBe(id1);
    expect(tool1.toolCallId).toBe(id1);
    expect(tool2.toolCallId).toBe(id2);
  });

  it('merges a late id-bearing delta into an id-less first chunk without duplicating dispatch', async () => {
    // 首片无 id、后续分片才带回 id 的网关：合成占位后按 index 归并，整条调用只派发一次。
    const ctx = context();
    ctx.tools = [namedTool('shell')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ index: 0, function: { name: 'shell', arguments: '{"command":' } }));
        callback.onChunk(toolChunk({ index: 0, id: 'call-real', function: { arguments: '"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    const announced: string[] = [];
    l.onToolCallStart.mockImplementation((tc: { id?: string }) => { announced.push(tc.id ?? ''); });

    await agentLoop.execute(ctx, l, p);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(1);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'shell',
      argumentsJson: '{"command":"pwd"}',
    }));
    const assistant = ctx.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
    expect(assistant!.toolCalls).toHaveLength(1);
    expect(assistant!.toolCalls![0].id).toBe('call-real');
    // 合成占位 id 不能下发：注册表会留下永不完成的调用。完成时的参数刷新仍是同一个真实 id。
    expect(announced.length).toBeGreaterThan(0);
    expect(announced.every((id) => id === 'call-real')).toBe(true);
    expect(vi.mocked(l.onToolCallArgsDelta).mock.calls.every(([id]) => id === 'call-real')).toBe(true);
    expect(l.onToolCallResult).toHaveBeenCalledWith('call-real', expect.any(String), expect.anything());
  });

  it('merges a first id-bearing delta without index into the id-less first chunk', async () => {
    // 部分网关的参数分片连 index 一起省略：byId/byIndex 都落空时必须归并到唯一占位调用，
    // 否则同一调用被拆成两条重复派发（占位参数截断 + 无名尾巴），用户命令实际未被完整执行。
    const ctx = context();
    ctx.tools = [namedTool('shell')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ index: 0, function: { name: 'shell', arguments: '{"command":' } }));
        callback.onChunk(toolChunk({ id: 'call-real', function: { arguments: '"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(1);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'shell',
      argumentsJson: '{"command":"pwd"}',
    }));
    const assistant = ctx.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
    expect(assistant!.toolCalls).toHaveLength(1);
    expect(assistant!.toolCalls![0].id).toBe('call-real');
  });

  it('findMergeTarget 兜底：带 index 且 byIndex 落空的 id 首片必须追加为新调用，不得并入占位调用（2026-11-22 审查 BUG-1，已修复转正）', async () => {
    // 缺陷史：兜底曾缺 index 前置条件，带 index 且 byIndex 落空的 id 首片被并进占位调用——
    // read_file 的 name 被丢弃、arguments 拼成非法 JSON、第二条调用整条丢失。

    // 首片无 id 的调用被合成占位后，同一轮流里另一条「带真实 id 且 index 不匹配任何现有调用」
    // 的 tool call 是新调用——按流式协议必然如此；当前实现却把它并进唯一占位（index 0），
    // read_file 的 name 被丢弃、arguments 拼成非法 JSON，第二条调用整条丢失。
    const ctx = context();
    ctx.tools = [namedTool('shell'), namedTool('read_file')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ index: 0, function: { name: 'shell', arguments: '{"command":' } }));
        // index=1 不匹配任何现有调用：新 tool call（带真实 id），必须 push
        callback.onChunk(toolChunk({ index: 1, id: 'call-read', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }));
        callback.onChunk(toolChunk({ index: 0, function: { arguments: '"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(2);
    const dispatches = vi.mocked(toolDispatcher.dispatchInvocation).mock.calls.map((c) => c[0]);
    expect(dispatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolName: 'shell', argumentsJson: '{"command":"pwd"}' }),
      expect.objectContaining({ toolName: 'read_file', argumentsJson: '{"path":"a.ts"}' }),
    ]));
  });

  it('appends a later id-only arguments chunk onto the same tool call', async () => {
    const ctx = context();
    ctx.tools = [namedTool('shell')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({ index: 0, function: { name: 'shell', arguments: '{"command":' } }));
        callback.onChunk(toolChunk({ index: 0, id: 'call-real', function: { arguments: '"pw' } }));
        callback.onChunk(toolChunk({ id: 'call-real', function: { arguments: 'd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(1);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'shell',
      argumentsJson: '{"command":"pwd"}',
    }));
    const assistant = ctx.messages.find((m) => m.role === 'assistant' && m.toolCalls?.length);
    expect(assistant!.toolCalls).toHaveLength(1);
    expect(assistant!.toolCalls![0].id).toBe('call-real');
  });

  it('executeStripsImageDataUriFromPersistedToolMessage', async () => {
    const ctx = context();
    ctx.modelConfig = { supportsVision: true };
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    const imageResult = '{"content":"图片读取成功：a.png","total_lines":0,"media_type":"image","mime":"image/png","path":"a.png","size_bytes":10,"data_uri":"data:image/png;base64,abc"}';
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(imageResult));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({
          id: 'call-img',
          function: { name: 'read_file', arguments: '{"path":"a.png"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'seen'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });

    await agentLoop.execute(ctx, l, p);

    const save = p.onSaveToolMessage.mock.calls[0];
    const persistedAssistantToolCalls = p.onSaveAssistantMessage.mock.calls[0][2] as ToolCall[];
    expect(persistedAssistantToolCalls[0]).toEqual(expect.objectContaining({
      id: 'call-img',
      summary: '读取 a.png (图片)',
    }));
    expect(save[0]).toBe('call-img');
    expect(save[1]).toContain('图片读取成功');
    expect(save[1]).not.toContain('data_uri');
    expect(save[2]).toContain('data_uri');
    expect(ctx.toolAttachments.get('call-img')?.dataUri).toMatch(/^data:image\/png;base64,/);
  });

  it('executeStopsWhenInheritedParentCancelFlagIsSet', async () => {
    const ctx = context();
    ctx.sessionId = 99;
    ctx.cancelFlag = new AtomicBoolean(true);
    const l = listener();
    await agentLoop.execute(ctx, l, null);
    expect(llmAdapter.stream).not.toHaveBeenCalled();
    expect(shellSessionManager.closeByConversation).toHaveBeenCalledWith(99);
    expect(l.onRoundEnd).toHaveBeenCalledTimes(1);
    expect(l.onMessageEnd).toHaveBeenCalledTimes(1);
  });

  it('requestCancelSetsRegisteredFlag', () => {
    const flag = agentLoop.registerCancelFlag(42);
    expect(flag.get()).toBe(false);
    agentLoop.requestCancel(42);
    expect(flag.get()).toBe(true);
    expect(agentLoop.getCancelFlag(42)).toBe(flag);
    agentLoop.removeCancelFlag(42);
    expect(agentLoop.getCancelFlag(42)).toBeUndefined();
  });

  it('executeStopsBeforeLlmWhenCancelFlagIsSet', async () => {
    const ctx = context();
    const l = listener();
    const cancelFlag = agentLoop.registerCancelFlag(11);
    cancelFlag.set(true);
    await agentLoop.execute(ctx, l, null);
    expect(llmAdapter.stream).not.toHaveBeenCalled();
    expect(shellSessionManager.closeByConversation).toHaveBeenCalledWith(11);
    // 取消路径也必须成对收尾，否则监听器回合状态悬挂
    expect(l.onRoundStart).toHaveBeenCalled();
    expect(l.onRoundEnd).toHaveBeenCalledTimes(1);
    expect(l.onMessageEnd).toHaveBeenCalledTimes(1);
    expect(l.onRoundEnd.mock.calls[0][0]).toBe(l.onRoundStart.mock.calls[0][0]);
  });

  it('cancelBeforeLlmDoesNotReportCancelledRoundUsage', async () => {
    const ctx = context();
    ctx.totalUsage = { promptTokens: 10, completionTokens: 5, totalTokens: 15 };
    const l = listener();
    const cancelFlag = agentLoop.registerCancelFlag(11);
    cancelFlag.set(true);
    await agentLoop.execute(ctx, l, null);
    // 轮首取消：本轮无增量用量，onMessageEnd 只带既有累计
    expect(l.onMessageEnd).toHaveBeenCalledWith({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
  });

  it('midLoopCompactionTriggersWhenRequestNearWindow', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(true);
    stubToolThenDone();
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact).toHaveBeenCalled();
    expect(sessionCompactionOrchestrator.compact.mock.calls[0][0]).toBe(11);
    expect(sessionCompactionOrchestrator.compact.mock.calls[0][5]).toBe(true);
  });

  it('context capacity stays on model usage when the manifest estimate is smaller', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    const manifest = {
      sections: [
        { key: 'messages', label: '会话消息', tokens: 64000 },
        { key: 'tool-definitions', label: '系统工具', tokens: 8800 },
        { key: 'handoff', label: '压缩摘要', tokens: 5000 },
      ],
      memoryIds: [],
      estimatedWindowTokens: 256000,
    };
    promptEngine.buildRequest.mockImplementation(async (c: AgentExecutionContext) => {
      c.contextManifest = manifest;
      return { messages: [], stream: true };
    });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(true);
    const l = listener();
    stubToolThenDone();

    await agentLoop.execute(ctx, l, persistence());

    // 容量是模型/锚点占用，不能改成偏小的构成合计。构成对齐放在展示层分摊。
    expect(sessionCompactionOrchestrator.compact.mock.calls[0][7]).toBe(80);
    const published = l.onContextWindow.mock.calls.map((call) => call[0] as number);
    expect(published.length).toBeGreaterThan(0);
    expect(published.every((tokens) => tokens !== 72800)).toBe(true);
    expect(l.onContextWindow.mock.calls.at(-1)![0]).toBe(4);
    expect(sessionService.updateContextTokens).not.toHaveBeenCalledWith(11, 72800, expect.anything());
  });

  it('midLoopCompactionSkippedWithoutPersistenceCallback', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    const l = listener();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    stubToolThenDone();
    await agentLoop.execute(ctx, l, null);
    expect(sessionCompactionOrchestrator.compact).not.toHaveBeenCalled();
  });

  it('midLoopCompactionMayRetryAfterNoProgressOnLaterToolRound', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(false);
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ < 2) {
        callback.onChunk(toolChunk({
          id: 'call-' + call,
          function: { name: 'read_file', arguments: '{"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact).toHaveBeenCalled();
  });

  it('midLoopCompactionNotTriggeredBelowThreshold', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.9);
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(50);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    stubToolThenDone();
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact).not.toHaveBeenCalled();
  });

  it('midLoopPayloadCompactionRetriesOnLaterRoundWhenCompactionDidNotRun', async () => {
    // compact() 返回 false（空历史/摘要未过校验/CAS 未推进）时不能占用「本次执行一次」的名额，
    // 否则后续工具轮不再尝试，超大请求原样发出去仍然 413。
    const ctx = contextWithMidLoopConfig(100, 0.9);
    ctx.compactionConfig!.triggerPayloadBytes = 1000;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockImplementation(async (c: AgentExecutionContext) => {
      c.lastRequestBytes = 2000;
      return { messages: [], stream: true };
    });
    stubActiveContext(50);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(false);
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ < 2) {
        callback.onChunk(toolChunk({
          id: 'call-' + call,
          function: { name: 'read_file', arguments: '{"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('midLoopPayloadCompactionStopsRetryingAfterAttemptCap', async () => {
    // 摘要一直不合规 / CAS 不推进时不能每个工具轮都烧一次全量历史压缩（40MB × 轮数）。
    const ctx = contextWithMidLoopConfig(100, 0.9);
    ctx.compactionConfig!.triggerPayloadBytes = 1000;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockImplementation(async (c: AgentExecutionContext) => {
      c.lastRequestBytes = 2000;
      return { messages: [], stream: true };
    });
    stubActiveContext(50);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(false);
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ < 4) {
        callback.onChunk(toolChunk({
          id: 'call-' + call,
          function: { name: 'read_file', arguments: '{"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact.mock.calls.length).toBe(2);
  });

  it('midLoopPayloadCompactionCountsFailedAttemptsThatThrow', async () => {
    // 413/5xx/超时是抛异常路径：计数必须在调用前自增，否则每个工具轮都会重试。
    const ctx = contextWithMidLoopConfig(100, 0.9);
    ctx.compactionConfig!.triggerPayloadBytes = 1000;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockImplementation(async (c: AgentExecutionContext) => {
      c.lastRequestBytes = 2000;
      return { messages: [], stream: true };
    });
    stubActiveContext(50);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockRejectedValue(new Error('LLM API returned 413'));
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ < 4) {
        callback.onChunk(toolChunk({
          id: 'call-' + call,
          function: { name: 'read_file', arguments: '{"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact.mock.calls.length).toBe(2);
  });

  it('midLoopPayloadCheckSkipsSnapshotAndContextWindowWhenTokenCheckDisabled', async () => {
    // loopMidwayCompact=false 只关 token 水位与快照/事件，体积硬保护仍要执行。
    const ctx = contextWithMidLoopConfig(100, 0.9);
    ctx.compactionConfig!.loopMidwayCompact = false;
    ctx.compactionConfig!.triggerPayloadBytes = 1000;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockImplementation(async (c: AgentExecutionContext) => {
      c.lastRequestBytes = 2000;
      return { messages: [], stream: true };
    });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(true);
    stubToolThenDone();
    await agentLoop.execute(ctx, l, p);
    expect(sessionCompactionOrchestrator.compact).toHaveBeenCalled();
    // 体积仍然按 lastRequestBytes 传入（硬保护生效）
    expect(sessionCompactionOrchestrator.compact.mock.calls[0][10]).toBe(2000);
    // 关掉 token 检查后 mid-loop 的 token 数为 0：不应再出现以 0 为水位的快照/事件
    // （改造前这里会照常落库并推送，等于开关关不掉写库与 WS 开销）。
    expect(sessionService.updateContextTokens).not.toHaveBeenCalledWith(11, 0, expect.anything());
    expect(l.onContextWindow).not.toHaveBeenCalledWith(0, expect.anything(), expect.anything());
  });

  it('retriesOnEmptyLlmResponseAndSucceedsOnSecondAttempt', async () => {
    const ctx = context();
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(42);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      call++;
      if (call === 1) {
        // 第 1 次：空响应（无 content、无 tool_calls）
        callback.onComplete({ promptTokens: 10, completionTokens: 0, totalTokens: 10 });
      } else {
        // 第 2 次：正常响应
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 10, completionTokens: 2, totalTokens: 12 });
      }
    });
    await agentLoop.execute(ctx, l, p);
    expect(l.onMessageEnd).toHaveBeenCalled();
    expect(l.onError).not.toHaveBeenCalled();
    expect(call).toBe(2);
    // 空响应后应重试，不再注入系统提示（addSystemMessage 现在使用 user role）
    expect(promptEngine.buildRequest).toHaveBeenCalled();
    const secondCallMessages = promptEngine.buildRequest.mock.calls[0][0]?.messages;
    const allMsgs = secondCallMessages ?? [];
    expect(allMsgs.some((m: { content: string }) => String(m.content).includes('上一轮模型未产生有效输出'))).toBe(false);
  });

  it('throwsFriendlyErrorAfterTenConsecutiveEmptyResponses', async () => {
    vi.useFakeTimers();
    try {
      const ctx = context();
      const l = listener();
      const p = persistence();
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      stubActiveContext(42);
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      let call = 0;
      llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
        call++;
        callback.onComplete({ promptTokens: 10, completionTokens: 0, totalTokens: 10 });
      });
      const promise = agentLoop.execute(ctx, l, p);
      // 防止 unhandled rejection：立即捕获
      const assertion = promise.then(
        () => { throw new Error('expected rejection but resolved'); },
        (e: Error) => e,
      );
      // 指数退避：1+2+4+8+16+30+30+30+30 = 151s，快进定时器
      await vi.advanceTimersByTimeAsync(200_000);
      const err = await assertion;
      expect(err.message).toBe('LLM 连续返回空响应，自动重试已耗尽，请重试');
      expect(call).toBe(10);
    } finally {
      vi.useRealTimers();
    }
  });

  // —— 手动压缩 loop 边界消费（技术方案 5.4 / 决策 6、11）——
  function loopWithBus(bus: CompactionSignalBus): AgentLoop {
    return new AgentLoop(
      llmAdapter, promptEngine, contextManager, toolDispatcher, backgroundTaskManager,
      shellSessionManager, activityHeartbeat, sessionService, sessionCompactionOrchestrator,
      activeContextCalculator, mcpClientManager, null, bus,
    );
  }

  it('手动信号在工具轮边界执行压缩，即使自动整理 enabled=false（决策 6：关闭自动≠禁止手动）', async () => {
    const bus = new CompactionSignalBus();
    const loop = loopWithBus(bus);
    const ctx = context();
    // enabled=false + loopMidwayCompact=false：自动路径全程关闭，手动仍必须运行。
    const cfg = new CompactionConfig();
    cfg.enabled = false;
    cfg.loopMidwayCompact = false;
    cfg.contextWindowTokens = 100;
    cfg.triggerRatio = 0.9;
    ctx.compactionConfig = cfg;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    // 低于阈值：自动 mid_loop 不会触发，唯一能解释 compact 被调的就是手动信号消费。
    stubActiveContext(5);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockImplementation(async () => {
      bus.signal(11); // 模拟执行中 handleCompactNow 置位（运行中路径）
      return toolResult('{"ok":true}');
    });
    sessionCompactionOrchestrator.compact.mockResolvedValue(true);
    stubToolThenDone();

    await loop.execute(ctx, l, p);

    const manualCall = vi.mocked(sessionCompactionOrchestrator.compact).mock.calls
      .find((args) => args[8] === 'manual');
    expect(manualCall).toBeDefined();
    expect(manualCall![0]).toBe(11);
    expect(manualCall![5]).toBe(true);   // compactCurrentTurn=true（loop 边界）
    expect(manualCall![8]).toBe('manual');
    expect(manualCall![9]).toBe(true);   // force=true
  });

  it('纯文本收尾轮期间置位的手动信号在退出前执行压缩，不被 finally 静默丢弃', async () => {
    const bus = new CompactionSignalBus();
    const loop = loopWithBus(bus);
    const ctx = context();
    const cfg = new CompactionConfig();
    cfg.enabled = false;
    cfg.loopMidwayCompact = false;
    cfg.contextWindowTokens = 100;
    cfg.triggerRatio = 0.9;
    ctx.compactionConfig = cfg;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(5);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    sessionCompactionOrchestrator.compact.mockResolvedValue(true);
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call++ === 0) {
        callback.onChunk(toolChunk({
          id: 'call-1',
          function: { name: 'read_file', arguments: '{"path":"a"}' },
        }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
        return;
      }
      // 最后一轮工具已经结束，模型正在以纯文本收尾；此时用户点击「立即整理」。
      bus.signal(11);
      callback.onChunk(contentChunk(null, 'done'));
      callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
    });

    await loop.execute(ctx, l, p);

    const manualCall = vi.mocked(sessionCompactionOrchestrator.compact).mock.calls
      .find((args) => args[8] === 'manual');
    expect(manualCall).toBeDefined();
    expect(manualCall![0]).toBe(11);
    expect(manualCall![8]).toBe('manual');
    expect(manualCall![9]).toBe(true);
    expect(l.onError).not.toHaveBeenCalled();
    expect(bus.has(11)).toBe(false);
  });

  it('执行启动丢弃陈旧信号：上一轮残留的置位不在本轮触发压缩', async () => {
    const bus = new CompactionSignalBus();
    const loop = loopWithBus(bus);
    const ctx = context();
    const cfg = new CompactionConfig();
    cfg.enabled = true;
    cfg.loopMidwayCompact = true;
    cfg.contextWindowTokens = 100;
    cfg.triggerRatio = 0.9;
    ctx.compactionConfig = cfg;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(5);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
    stubToolThenDone();

    bus.signal(11); // 陈旧信号：execute() 启动时应 clear 掉
    await loop.execute(ctx, l, p);

    // 既无手动（信号被启动清理丢弃），也未达阈值（自动也不触发）
    expect(sessionCompactionOrchestrator.compact).not.toHaveBeenCalled();
    expect(bus.has(11)).toBe(false);
  });

  it('finally 随执行收尾清理信号：本轮未消费的置位不残留给下次执行', async () => {
    const bus = new CompactionSignalBus();
    const loop = loopWithBus(bus);
    const ctx = context();
    const cfg = new CompactionConfig();
    cfg.enabled = false; // 关闭自动：手动块前提 persistenceCallback!=null 不满足时 consume 被短路，信号留到 finally
    ctx.compactionConfig = cfg;
    const l = listener();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(5);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockImplementation(async () => {
      bus.signal(11);
      return toolResult('{"ok":true}');
    });
    stubToolThenDone();

    // persistence 为 null：手动块 guard 短路，consume 不被调用 → 信号本轮未被消费
    await loop.execute(ctx, l, null);

    expect(sessionCompactionOrchestrator.compact).not.toHaveBeenCalled();
    // finally 必须清掉未消费信号，否则下次执行首个工具轮边界会误压缩
    expect(bus.has(11)).toBe(false);
  });

  // ---- 无进展工具循环止损（技术方案 2026-10-21 §6.4） ----

  const NO_PROGRESS_ARGS = '{"path":"backend-ts/src/feishu","pattern":"群名"}';
  const NO_PROGRESS_RESULT = '{"total_matches":0,"matches":[]}';

  function noProgressCall(result = NO_PROGRESS_RESULT): NoProgressCall {
    return { toolName: 'grep_search', argumentsJson: NO_PROGRESS_ARGS, resultContent: result };
  }

  /** 前 rounds 轮返回同一工具调用，之后返回纯文本收尾。 */
  function stubRepeatedToolRounds(rounds: number, toolName = 'grep_search', args = NO_PROGRESS_ARGS): void {
    let call = 0;
    llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
      if (call < rounds) {
        call += 1;
        callback.onChunk(toolChunk({ id: `call-${call}`, function: { name: toolName, arguments: args } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      } else {
        callback.onChunk(contentChunk(null, 'done'));
        callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
      }
    });
  }

  it('injects a no-progress nudge after five identical tool rounds without persisting it', async () => {
    const ctx = context();
    ctx.tools = [namedTool('grep_search')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(NO_PROGRESS_RESULT));
    stubRepeatedToolRounds(5);

    await agentLoop.execute(ctx, l, p);

    expect(ctx.noProgressNotices).toHaveLength(1);
    expect(ctx.noProgressNotices[0].afterToolCallId).toBe('call-5');
    expect(ctx.noProgressNotices[0].text).toContain('最近 5 轮');
    // 提醒只作用于请求副本：不落 context.messages、不落库
    expect(JSON.stringify(ctx.messages)).not.toContain('检测到重复调用');
    expect(JSON.stringify(p.onSaveToolMessage.mock.calls)).not.toContain('检测到重复调用');
    expect(ctx.preparedRequest).toBeNull();
  });

  it('aborts after fifteen identical tool rounds and keeps round callbacks paired', async () => {
    const ctx = context();
    ctx.tools = [namedTool('grep_search')];
    const l = listener();
    let savedRounds = 0;
    const p = {
      onSaveAssistantMessage: vi.fn(),
      onSaveToolMessage: vi.fn(),
      onSaveToolRound: vi.fn(async () => { savedRounds += 1; }),
    };
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(NO_PROGRESS_RESULT));
    stubRepeatedToolRounds(15);

    await expect(agentLoop.execute(ctx, l, p)).rejects.toBeInstanceOf(NoProgressLoopException);

    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(15);
    expect(l.onRoundStart).toHaveBeenCalledTimes(15);
    expect(l.onRoundEnd).toHaveBeenCalledTimes(15);
    expect(l.onError).not.toHaveBeenCalled();
    expect(ctx.noProgressNotices.map((notice) => notice.afterToolCallId)).toEqual(['call-5', 'call-10']);
    // 第 15 轮消息已落库，便于复盘最后一次重复调用
    expect(savedRounds).toBe(15);
  });

  it('does not trigger when results keep changing', async () => {
    const ctx = context();
    ctx.tools = [namedTool('grep_search')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    let matches = 0;
    toolDispatcher.dispatchInvocation.mockImplementation(async () => toolResult(`{"total_matches":${matches++},"matches":[]}`));
    stubRepeatedToolRounds(6);

    await agentLoop.execute(ctx, l, p);

    expect(ctx.noProgressNotices).toEqual([]);
  });

  it('does not abort long shell waits that report completed=false', async () => {
    const ctx = context();
    ctx.tools = [namedTool('shell')];
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"completed":false,"session_id":"sh-1","output":""}'));
    stubRepeatedToolRounds(17, 'shell', '{"action":"await_async","session_id":"sh-1"}');

    await agentLoop.execute(ctx, l, p);

    expect(ctx.noProgressNotices).toEqual([]);
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(17);
  });

  it('honours a user cancel that lands before the abort check', async () => {
    const ctx = context();
    ctx.tools = [namedTool('grep_search')];
    const l = listener();
    const flag = agentLoop.registerCancelFlag(11);
    let savedRounds = 0;
    const p = {
      onSaveAssistantMessage: vi.fn(),
      onSaveToolMessage: vi.fn(),
      onSaveToolRound: vi.fn(async () => {
        savedRounds += 1;
        if (savedRounds === 15) flag.set(true);
      }),
    };
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    stubActiveContext(5);
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(NO_PROGRESS_RESULT));
    stubRepeatedToolRounds(15);

    await agentLoop.execute(ctx, l, p);

    expect(flag.get()).toBe(true);
    expect(l.onMessageEnd).toHaveBeenCalledTimes(1);
    // 消息与用量已落库，不因取消回滚
    expect(savedRounds).toBe(15);
  });

  it('re-seeds the guard from the rescanned tail after mid-loop compaction', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    ctx.tools = [namedTool('grep_search')];
    const key = roundSignature([noProgressCall()]);
    ctx.noProgressTail = { streak: 2, lastRoundKey: key, nudgedAt: [] };
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(NO_PROGRESS_RESULT));
    sessionCompactionOrchestrator.compact.mockImplementation(async (_sid: number, compacted: AgentExecutionContext) => {
      // 压缩重载会重写窗口并重算 tail（epoch 自增）：从 14 续算，下一轮即中止
      compacted.noProgressTail = { streak: 14, lastRoundKey: key, nudgedAt: [5, 10] };
      compacted.noProgressEpoch += 1;
      return true;
    });
    stubRepeatedToolRounds(2);

    await expect(agentLoop.execute(ctx, l, p)).rejects.toBeInstanceOf(NoProgressLoopException);
    expect(sessionCompactionOrchestrator.compact).toHaveBeenCalledTimes(1);
  });

  it('keeps the runtime streak when mid-loop compaction did not reload history', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    ctx.tools = [namedTool('grep_search')];
    const key = roundSignature([noProgressCall()]);
    ctx.noProgressTail = { streak: 3, lastRoundKey: key, nudgedAt: [] };
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(NO_PROGRESS_RESULT));
    sessionCompactionOrchestrator.compact.mockResolvedValue(false);
    stubRepeatedToolRounds(2);

    await agentLoop.execute(ctx, l, p);

    // seed 3 → 第 1 轮 4 → 第 2 轮 5：若压缩后被误重置回 3，这里不会有提醒
    expect(ctx.noProgressNotices).toHaveLength(1);
    expect(ctx.noProgressNotices[0].afterToolCallId).toBe('call-2');
  });

  it('resets the guard when compaction reloads a tail that is still null', async () => {
    const ctx = contextWithMidLoopConfig(100, 0.5);
    ctx.tools = [namedTool('grep_search')];
    ctx.noProgressTail = null;
    const l = listener();
    const p = persistence();
    promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
    stubActiveContext(80);
    backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
    toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(NO_PROGRESS_RESULT));
    sessionCompactionOrchestrator.compact.mockImplementation(async (_sid: number, compacted: AgentExecutionContext) => {
      // 窗口内没有完整工具轮：重放结果仍是 null，但 applyHistory 已执行，epoch 必须自增
      compacted.noProgressTail = null;
      compacted.noProgressEpoch += 1;
      return true;
    });
    stubRepeatedToolRounds(16);

    await agentLoop.execute(ctx, l, p);

    // 每轮压缩后 streak 都按重放结果归零，不会在第 15 轮误中止
    expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(16);
    expect(ctx.noProgressNotices).toEqual([]);
  });

  describe('任务台账 notice（技术方案 2026-11-25 §3.2.3 刷新点 2）', () => {
    /** 真实 PromptEngine：让请求副本的尾部 notice 真实渲染，而非 mock 直通。 */
    function makeRealLoop(): AgentLoop {
      const engine = new PromptEngine(
        { hasSkill: () => false, getAllNames: () => [], getAllDocuments: () => [] } as never,
        { getWorkspaceRoot: () => '/repo' } as never,
        RuntimeDataResolver.forTest('/tmp/rt', '/tmp/home'),
        { getByUserIdAndName: async () => null } as never,
        { getUserSkillDocuments: () => [] } as never,
      );
      return new AgentLoop(
        llmAdapter, engine, contextManager, toolDispatcher, backgroundTaskManager,
        shellSessionManager, activityHeartbeat, sessionService, sessionCompactionOrchestrator,
        activeContextCalculator, mcpClientManager,
      );
    }

    /** 捕获第二个 LLM 请求（工具轮之后的下一请求副本）。 */
    function stubToolThenCaptureRequest(toolName: string, args: string): ChatRequest[] {
      const captured: ChatRequest[] = [];
      let call = 0;
      llmAdapter.stream.mockImplementation(async (request: unknown, _c: unknown, cb: StreamCallback) => {
        call += 1;
        if (call === 1) {
          cb.onChunk(toolChunk({ id: 'call-1', function: { name: toolName, arguments: args } }));
          cb.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
        } else {
          captured.push(request as ChatRequest);
          cb.onChunk(contentChunk(null, 'done'));
          cb.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
        }
      });
      return captured;
    }

    it('task_update 执行后下一请求副本尾部出现 <system-notice> 台账（含 id/status）', async () => {
      resetPrefixMonitorForTest();
      const realLoop = makeRealLoop();
      const l = listener();
      const p = persistence();
      stubActiveContext(42);
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(JSON.stringify({
        todos: [
          { id: 1, sessionId: 11, content: '任务 A', status: 'completed', sortOrder: 0 },
          { id: 2, sessionId: 11, content: '任务 B', status: 'in_progress', sortOrder: 1 },
        ],
      })));
      const captured = stubToolThenCaptureRequest(
        'task_update', '{"items":[{"id":1,"status":"completed"}]}',
      );
      const ctx = context();
      ctx.tools = [namedTool('task_update')];

      await realLoop.execute(ctx, l, p);

      expect(ctx.todoStateNotice).toContain('#2 in_progress 任务 B');
      expect(captured).toHaveLength(1);
      const last = captured[0]!.messages[captured[0]!.messages.length - 1];
      expect(last.role).toBe('user');
      expect(String(last.content)).toContain('<system-notice>');
      expect(String(last.content)).toContain('#2 in_progress 任务 B');
      // 台账只在请求尾部出现一次（请求副本逐轮重建，不随轮累积）
      const ledgerMessages = captured[0]!.messages
        .filter((m) => typeof m.content === 'string' && (m.content as string).includes('任务台账'));
      expect(ledgerMessages).toHaveLength(1);
    });

    it('非 task 工具轮 notice 保持不变', async () => {
      const l = listener();
      const p = persistence();
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      stubActiveContext(42);
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
      let call = 0;
      llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, cb: StreamCallback) => {
        call += 1;
        if (call === 1) {
          cb.onChunk(toolChunk({ id: 'call-1', function: { name: 'read_file', arguments: '{"path":"a"}' } }));
          cb.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
        } else {
          cb.onChunk(contentChunk(null, 'done'));
          cb.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
        }
      });
      const ctx = context();
      ctx.todoStateNotice = '旧台账（不受非 task 工具影响）';

      await agentLoop.execute(ctx, l, p);

      expect(ctx.todoStateNotice).toBe('旧台账（不受非 task 工具影响）');
    });

    it('task_delete 删光全部待办后 notice 清空（解析成功一律覆盖，勿留幽灵台账）', async () => {
      const l = listener();
      const p = persistence();
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      stubActiveContext(42);
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      toolDispatcher.dispatchInvocation.mockResolvedValue(
        toolResult(JSON.stringify({ todos: [], message: '已删除 2 个事项' })),
      );
      let call = 0;
      llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, cb: StreamCallback) => {
        call += 1;
        if (call === 1) {
          cb.onChunk(toolChunk({ id: 'call-1', function: { name: 'task_delete', arguments: '{"items":[{"id":1},{"id":2}]}' } }));
          cb.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
        } else {
          cb.onChunk(contentChunk(null, 'done'));
          cb.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
        }
      });
      const ctx = context();
      ctx.tools = [namedTool('task_delete')];
      ctx.todoStateNotice = '旧台账（将被删光）';

      await agentLoop.execute(ctx, l, p);

      expect(ctx.todoStateNotice).toBeNull();
    });

    it('mid-loop 压缩重建的请求携带刷新后的台账 notice（applyHistory 以 DB 为权威）', async () => {
      resetPrefixMonitorForTest();
      const realLoop = makeRealLoop();
      const ctx = contextWithMidLoopConfig(100, 0.5);
      ctx.tools = [namedTool('task_update')];
      const l = listener();
      const p = persistence();
      stubActiveContext(80);
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult(JSON.stringify({
        todos: [{ id: 9, sessionId: 11, content: '旧任务', status: 'pending', sortOrder: 0 }],
      })));
      sessionCompactionOrchestrator.compact.mockImplementation(
        async (_sid: number, compacted: AgentExecutionContext) => {
          // 模拟压缩重载路径的 applyHistory：以 DB 为权威重建 notice（评审 P1 语义：一律覆盖）
          compacted.todoStateNotice = '压缩后重建的台账（DB 权威）';
          return true;
        },
      );
      const captured = stubToolThenCaptureRequest(
        'task_update', '{"items":[{"id":9,"status":"completed"}]}',
      );

      await realLoop.execute(ctx, l, p);

      expect(sessionCompactionOrchestrator.compact).toHaveBeenCalled();
      // 第二轮请求用的是压缩后重建的 preparedRequest：notice 是刷新值，不是工具轮的旧值
      expect(captured).toHaveLength(1);
      const last = captured[0]!.messages[captured[0]!.messages.length - 1];
      expect(String(last.content)).toContain('压缩后重建的台账（DB 权威）');
      expect(String(last.content)).not.toContain('#9 pending 旧任务');
    });
  });

  describe('执行进展播报（技术方案 2026-11-30 §3.2）', () => {
    /** 带旁路服务的 AgentLoop：前三项位置参数之后按构造顺序补 null 占位。 */
    function makeNoteLoop(generate: ReturnType<typeof vi.fn>): AgentLoop {
      return new AgentLoop(
        llmAdapter, promptEngine, contextManager, toolDispatcher, backgroundTaskManager,
        shellSessionManager, activityHeartbeat, sessionService, sessionCompactionOrchestrator,
        activeContextCalculator, mcpClientManager,
        null, null, null,
        { generate } as never,
      );
    }

    function noteContext(silentRounds = 2): AgentExecutionContext {
      const ctx = context();
      // 冷却 3 轮：3 个静默轮的夹具里只在第 2 轮触发一次（冷却 1 会每轮都放行）
      ctx.progressNote = { enabled: true, silentRounds, cooldownRounds: 3, maxPerExecution: 5 };
      return ctx;
    }

    /** 前 silentToolRounds 轮只调工具（静默轮），最后一轮出正文收尾。 */
    function stubSilentToolRounds(silentToolRounds: number): void {
      let call = 0;
      llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, cb: StreamCallback) => {
        call += 1;
        if (call <= silentToolRounds) {
          cb.onChunk(toolChunk({ id: `call-${call}`, function: { name: 'read_file', arguments: '{"path":"a"}' } }));
        } else {
          cb.onChunk(contentChunk(null, 'done'));
        }
        cb.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      });
    }

    function stubNoteRun(silentToolRounds: number, silentRounds: number): ReturnType<typeof vi.fn> {
      const generate = vi.fn(async () => undefined);
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(42);
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('ok'));
      sessionService.getLastAssistantMessageId = vi.fn(async () => 555) as never;
      stubSilentToolRounds(silentToolRounds);
      return generate;
    }

    it('静默轮达到阈值时触发一次旁路播报，锚点取该轮 assistant 消息 id', async () => {
      const generate = stubNoteRun(3, 2);
      const loop = makeNoteLoop(generate);
      const ctx = noteContext(2);

      await loop.execute(ctx, listener(), persistence());

      expect(generate).toHaveBeenCalledTimes(1);
      const input = generate.mock.calls[0][0] as Record<string, unknown>;
      expect(input.sessionId).toBe(11);
      expect(input.round).toBe(2);
      expect(input.anchorMsgId).toBe(555);
      // 快照取本轮 buildRequest 的产物（未发生压缩时即 preparedRequest）
      expect(input.request).toEqual({ messages: [], stream: true });
      expect(sessionService.getLastAssistantMessageId).toHaveBeenCalledWith(11);
    });

    it('未达到静默轮阈值不触发；有正文的轮不计入静默', async () => {
      const generate = stubNoteRun(2, 5);
      const loop = makeNoteLoop(generate);

      await loop.execute(noteContext(5), listener(), persistence());

      expect(generate).not.toHaveBeenCalled();
    });

    it('纯文本收尾的执行不触发（工具轮路径才观察）', async () => {
      const generate = stubNoteRun(0, 1);
      const loop = makeNoteLoop(generate);

      await loop.execute(noteContext(1), listener(), persistence());

      expect(generate).not.toHaveBeenCalled();
    });

    it('全局关闭（enabled=false）与渠道门禁（progressNote=null）都不触发', async () => {
      const generate = stubNoteRun(3, 1);
      const loop = makeNoteLoop(generate);

      const off = noteContext(1);
      off.progressNote = { enabled: false, silentRounds: 1, cooldownRounds: 1, maxPerExecution: 5 };
      await loop.execute(off, listener(), persistence());
      expect(generate).not.toHaveBeenCalled();

      const gated = context();
      gated.progressNote = null;
      await loop.execute(gated, listener(), persistence());
      expect(generate).not.toHaveBeenCalled();
    });

    it('上一枚播报仍在途时不重复触发（45s 超时有界，不会永久堵住后续轮）', async () => {
      let release: (() => void) | undefined;
      const generate = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(42);
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('ok'));
      sessionService.getLastAssistantMessageId = vi.fn(async () => 555) as never;
      stubSilentToolRounds(3);
      const loop = makeNoteLoop(generate);

      await loop.execute(noteContext(1), listener(), persistence());

      // 每轮阈值都满足、冷却都满足，但在途标志挡住后两轮
      expect(generate).toHaveBeenCalledTimes(1);
      release?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });

    it('锚点查询失败降级为 null，不炸掉执行', async () => {
      const generate = stubNoteRun(3, 1);
      const loop = makeNoteLoop(generate);
      sessionService.getLastAssistantMessageId = vi.fn(async () => { throw new Error('db down'); }) as never;

      await expect(loop.execute(noteContext(1), listener(), persistence())).resolves.toBeUndefined();

      expect(generate).toHaveBeenCalledTimes(1);
      expect((generate.mock.calls[0][0] as Record<string, unknown>).anchorMsgId).toBeNull();
    });

    it('未装配旁路服务时主循环照常跑完（机制整体短路）', async () => {
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(42);
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('ok'));
      sessionService.getLastAssistantMessageId = vi.fn(async () => 555) as never;
      stubSilentToolRounds(2);

      await expect(agentLoop.execute(noteContext(1), listener(), persistence())).resolves.toBeUndefined();
      expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(2);
    });

    it('压缩成功后播报取压缩后重建的 preparedRequest 快照', async () => {
      // 每轮 buildRequest 给不同前缀，便于断言播报到底拿了哪一次产物
      const builds: ChatRequest[] = [];
      promptEngine.buildRequest.mockImplementation(async () => {
        const req = { messages: [`prefix-${builds.length + 1}`], stream: true } as ChatRequest;
        builds.push(req);
        return req;
      });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(80);
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('ok'));
      sessionService.getLastAssistantMessageId = vi.fn(async () => 555) as never;
      stubSilentToolRounds(3);
      sessionCompactionOrchestrator.compact.mockResolvedValue(true);
      const generate = vi.fn(async () => undefined);
      const loop = makeNoteLoop(generate);
      const ctx = contextWithMidLoopConfig(100, 0.5);
      ctx.progressNote = { enabled: true, silentRounds: 1, cooldownRounds: 3, maxPerExecution: 5 };
      // 记录 compact 首次返回时已建好的前缀数：此刻「压缩前 nextRequest」刚建完，
      // 「压缩后 preparedRequest」是紧接着的下一次 buildRequest（:617）。
      let buildsAtFirstCompact = -1;
      sessionCompactionOrchestrator.compact.mockImplementation(async () => {
        if (buildsAtFirstCompact < 0) buildsAtFirstCompact = builds.length;
        return true;
      });

      await loop.execute(ctx, listener(), persistence());

      expect(sessionCompactionOrchestrator.compact).toHaveBeenCalled();
      // 主请求 → 压缩前 nextRequest → 压缩后 preparedRequest：播报必须取压缩后那次，
      // 用主请求会把压缩前的陈旧前缀喂给旁路调用（缓存命中错段、摘要丢失）。
      expect(buildsAtFirstCompact).toBe(2);
      const noteRequest = (generate.mock.calls[0][0] as Record<string, unknown>).request;
      expect(noteRequest).toBe(builds[buildsAtFirstCompact]);
      expect(noteRequest).not.toBe(llmAdapter.stream.mock.calls[0][0]);
    });

    it('阈值 / 冷却 / 上限按执行开始时快照生效，下一次执行按新值触发', async () => {
      // 第一次执行：阈值 2、冷却 3 → 3 个静默轮里只在第 2 轮触发一次（第 3 轮被冷却挡住）
      const first = stubNoteRun(3, 2);
      await makeNoteLoop(first).execute(noteContext(2), listener(), persistence());
      expect(first).toHaveBeenCalledTimes(1);
      expect((first.mock.calls[0][0] as Record<string, unknown>).round).toBe(2);

      // 第二次执行：后台把阈值改到 4（冷却仍 3）→ 4 个静默轮里只在第 4 轮触发一次。
      // 触发器每次执行都按 context.progressNote 现取配置重建，旧执行的计数不会带过来。
      const second = stubNoteRun(4, 4);
      await makeNoteLoop(second).execute(noteContext(4), listener(), persistence());
      expect(second).toHaveBeenCalledTimes(1);
      expect((second.mock.calls[0][0] as Record<string, unknown>).round).toBe(4);
    });

    it('第二条播报只带上次成功播报的文本与轮次区间（增量口径）', async () => {
      const generated = ['第 1 条播报', '第 2 条播报', '第 3 条播报'];
      let call = 0;
      const generate = vi.fn(async () => generated[call++] ?? '后续进展');
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(42);
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('ok'));
      sessionService.getLastAssistantMessageId = vi.fn(async () => 555) as never;
      stubSilentToolRounds(5);
      const loop = makeNoteLoop(generate);
      const ctx = noteContext(1);
      ctx.progressNote = { enabled: true, silentRounds: 1, cooldownRounds: 1, maxPerExecution: 3 };

      await loop.execute(ctx, listener(), persistence());
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(generate.mock.calls.length).toBeGreaterThanOrEqual(2);
      const first = generate.mock.calls[0][0] as Record<string, unknown>;
      const second = generate.mock.calls[1][0] as Record<string, unknown>;
      // 首条：没有上一次播报，整体概述
      expect(first.previousNote).toBeNull();
      expect(first.previousRound).toBeNull();
      expect(first.roundFrom).toBeNull();
      // 后续：带上上次真正展示的文本，区间从上次播报的下一轮开始
      expect(second.previousNote).toBe('第 1 条播报');
      expect(second.previousRound).toBe(first.round);
      expect(second.roundFrom).toBe((first.round as number) + 1);
      expect(second.roundTo).toBe(second.round);
      expect((second.round as number) > (first.round as number)).toBe(true);
    });

    it('条数上限按执行实例重置：下一次执行重新计数', async () => {
      const cfg = () => ({ enabled: true, silentRounds: 1, cooldownRounds: 1, maxPerExecution: 1 });
      // 第一次执行：阈值 / 冷却都是 1，每轮都够；上限 1 挡住后 3 轮
      const first = stubNoteRun(4, 1);
      const firstCtx = noteContext(1);
      firstCtx.progressNote = cfg();
      await makeNoteLoop(first).execute(firstCtx, listener(), persistence());
      expect(first).toHaveBeenCalledTimes(1);

      // 第二次执行：上限没变，但计数器随新执行重置，仍能播一次
      const second = stubNoteRun(2, 1);
      const secondCtx = noteContext(1);
      secondCtx.progressNote = cfg();
      await makeNoteLoop(second).execute(secondCtx, listener(), persistence());
      expect(second).toHaveBeenCalledTimes(1);
    });
  });

  // 工具轮两段式落库（技术方案 2026-12-19 §3.2.1/§6.1）：事务①执行前落 ASSISTANT，
  // 事务②回写带 summary 的 toolCalls；取消路径按 reason 落取消占位。
  describe('两段式落库与取消占位（技术方案 2026-12-19）', () => {
    function twoPhasePersistence() {
      return {
        onSaveAssistantMessage: vi.fn(),
        onSaveToolMessage: vi.fn(),
        onSaveToolRound: vi.fn(),
        onSaveAssistantRound: vi.fn(async () => 101),
        onSaveToolResults: vi.fn(),
        onSaveCancelPlaceholders: vi.fn(),
      };
    }

    function stubOneToolRound(): void {
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(5);
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
      llmAdapter.stream.mockImplementation(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
        if (llmAdapter.stream.mock.calls.length === 1) {
          callback.onChunk(toolChunk({ id: 'call-1', function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
          callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
        } else {
          callback.onChunk(contentChunk(null, 'done'));
          callback.onComplete({ promptTokens: 4, completionTokens: 1, totalTokens: 5 });
        }
      });
    }

    it('事务①在 executeToolCalls 之前落库且 toolCalls 无 summary；事务②回写带 summary 副本', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = twoPhasePersistence();
      stubOneToolRound();

      await agentLoop.execute(ctx, listener(), p);

      // 事务①先于工具执行，toolCalls 尚无 summary
      expect(p.onSaveAssistantRound).toHaveBeenCalledTimes(1);
      const preCalls = p.onSaveAssistantRound.mock.calls[0][2] as ToolCall[];
      expect(preCalls[0]).toEqual(expect.objectContaining({ id: 'call-1', function: expect.objectContaining({ name: 'shell' }) }));
      expect(preCalls[0].summary).toBeUndefined();
      // 事务②拿到带 summary 的最终副本（ToolResultSummarizer 产物）
      expect(p.onSaveToolResults).toHaveBeenCalledTimes(1);
      expect(p.onSaveToolResults.mock.calls[0][0]).toBe(101);
      const finalCalls = p.onSaveToolResults.mock.calls[0][1] as ToolCall[];
      expect(finalCalls[0].summary).toEqual(expect.any(String));
      // 降级口径未走（最终文本轮的 onSaveAssistantMessage 与工具轮落库无关，不计）
      expect(p.onSaveToolRound).not.toHaveBeenCalled();
    });

    it('事务①抛错时执行不中断，事务②降级走单事务旧口径', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = twoPhasePersistence();
      p.onSaveAssistantRound.mockRejectedValue(new Error('db down'));
      stubOneToolRound();

      await agentLoop.execute(ctx, listener(), p);

      expect(toolDispatcher.dispatchInvocation).toHaveBeenCalledTimes(1);
      expect(p.onSaveToolResults).not.toHaveBeenCalled();
      expect(p.onSaveToolRound).toHaveBeenCalledTimes(1);
      expect(p.onSaveToolRound.mock.calls[0][2]).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'call-1', summary: expect.any(String) }),
      ]));
    });

    it('onSaveAssistantRound 返回 null 时事务②降级走单事务旧口径', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = twoPhasePersistence();
      p.onSaveAssistantRound.mockResolvedValue(null);
      stubOneToolRound();

      await agentLoop.execute(ctx, listener(), p);

      expect(p.onSaveToolResults).not.toHaveBeenCalled();
      expect(p.onSaveToolRound).toHaveBeenCalledTimes(1);
    });

    it('回调未装配两段式方法时保持旧 onSaveToolRound 口径', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = { onSaveAssistantMessage: vi.fn(), onSaveToolMessage: vi.fn(), onSaveToolRound: vi.fn() };
      stubOneToolRound();

      await agentLoop.execute(ctx, listener(), p);

      expect(p.onSaveToolRound).toHaveBeenCalledTimes(1);
    });

    it('执行中取消（USER）：内存回滚 + 事务①行保留 + 取消占位（用户停止文案）', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const l1 = listener();
      const p = twoPhasePersistence();
      agentLoop.registerCancelFlag(11);
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(5);
      toolDispatcher.dispatchInvocation.mockImplementation(async () => {
        agentLoop.requestCancel(11, 'USER');
        return toolResult('{"ok":true}');
      });
      llmAdapter.stream.mockImplementationOnce(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
        callback.onChunk(toolChunk({ id: 'call-1', function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      });

      await agentLoop.execute(ctx, l1, p);

      expect(p.onSaveAssistantRound).toHaveBeenCalledTimes(1);
      expect(p.onSaveToolResults).not.toHaveBeenCalled();
      // 取消占位：USER 档文案 + 内存同步补占位（历史如实呈现该轮被停止）
      expect(p.onSaveCancelPlaceholders).toHaveBeenCalledTimes(1);
      expect(p.onSaveCancelPlaceholders.mock.calls[0][0]).toEqual([{ toolCallId: 'call-1', toolName: 'shell' }]);
      expect(p.onSaveCancelPlaceholders.mock.calls[0][1]).toBe(true);
      expect(ctx.messages.some((m) => m.role === 'tool' && m.toolCallId === 'call-1' && m.content.includes('已被用户主动停止'))).toBe(true);
      expect(ctx.messages.some((m) => m.role === 'assistant' && m.toolCalls?.length)).toBe(true);
      agentLoop.removeCancelFlag(11);
    });

    it('执行中取消（DRAIN）：占位为通用中断文案，不写用户字样', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = twoPhasePersistence();
      agentLoop.registerCancelFlag(11);
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(5);
      // 排空取消在工具执行中到达：requestCancel 带 DRAIN 原因（app-shutdown → deploy-interrupt）
      toolDispatcher.dispatchInvocation.mockImplementation(async () => {
        agentLoop.requestCancel(11, 'DRAIN');
        return toolResult('{"ok":true}');
      });
      llmAdapter.stream.mockImplementationOnce(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
        callback.onChunk(toolChunk({ id: 'call-1', function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      });

      await agentLoop.execute(ctx, listener(), p);

      // 中断在结果产生前：走取消占位分支，DRAIN → 通用中断文案（非「用户停止」）
      expect(p.onSaveCancelPlaceholders).toHaveBeenCalledTimes(1);
      expect(p.onSaveCancelPlaceholders.mock.calls[0][0]).toEqual([{ toolCallId: 'call-1', toolName: 'shell' }]);
      expect(p.onSaveCancelPlaceholders.mock.calls[0][1]).toBe(false);
      expect(ctx.messages.some((m) => m.role === 'tool' && m.content.includes('没有对应输出'))).toBe(true);
      expect(JSON.stringify(ctx.messages)).not.toContain('已被用户主动停止');
      // 事务②未执行（无真实结果）
      expect(p.onSaveToolResults).not.toHaveBeenCalled();
      agentLoop.removeCancelFlag(11);
    });

    it('执行中取消（SIGNAL 插队）：占位为通用中断文案，不写用户字样', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = twoPhasePersistence();
      agentLoop.registerCancelFlag(11);
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(5);
      // 哨兵插队打断（V244）：requestCancel 带 SIGNAL 原因，不得谎称用户主动停止
      toolDispatcher.dispatchInvocation.mockImplementation(async () => {
        agentLoop.requestCancel(11, 'SIGNAL');
        return toolResult('{"ok":true}');
      });
      llmAdapter.stream.mockImplementationOnce(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
        callback.onChunk(toolChunk({ id: 'call-1', function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      });

      await agentLoop.execute(ctx, listener(), p);

      expect(p.onSaveCancelPlaceholders).toHaveBeenCalledTimes(1);
      expect(p.onSaveCancelPlaceholders.mock.calls[0][1]).toBe(false);
      expect(ctx.messages.some((m) => m.role === 'tool' && m.content.includes('执行被中断或结果未保存'))).toBe(true);
      expect(JSON.stringify(ctx.messages)).not.toContain('已被用户主动停止');
      expect(p.onSaveToolResults).not.toHaveBeenCalled();
      agentLoop.removeCancelFlag(11);
    });

    it('工具全部完成后取消信号才到：真实结果正常落库，不补「未产生结果」占位', async () => {
      const ctx = context();
      ctx.tools = [namedTool('shell')];
      const p = twoPhasePersistence();
      agentLoop.registerCancelFlag(11);
      promptEngine.buildRequest.mockResolvedValue({ messages: [], stream: true });
      backgroundTaskManager.consumeCompletedResults.mockReturnValue({});
      stubActiveContext(5);
      // 循环开头 isCancelled（getSession 第 1 次）= RUNNING；工具完整执行（不在派发时置 flag）；
      // 工具后 :577 isCancelled（getSession 第 2 次）读到 CANCELLED——模拟取消竞态窗口：
      // 工具结果已真实产生（pendingToolSaves 已 push），取消在 executeToolCalls 返回后才生效。
      sessionService.getSession
        .mockResolvedValueOnce({ phase: 'RUNNING' })
        .mockResolvedValueOnce({ phase: 'CANCELLED' });
      toolDispatcher.dispatchInvocation.mockResolvedValue(toolResult('{"ok":true}'));
      llmAdapter.stream.mockImplementationOnce(async (_r: unknown, _c: unknown, callback: StreamCallback) => {
        callback.onChunk(toolChunk({ id: 'call-1', function: { name: 'shell', arguments: '{"command":"pwd"}' } }));
        callback.onComplete({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
      });

      await agentLoop.execute(ctx, listener(), p);

      // 结果真实：事务②落库，绝不写取消占位（否则成功操作被误标未执行，恢复后可能重复重发）
      expect(p.onSaveToolResults).toHaveBeenCalledTimes(1);
      expect(p.onSaveCancelPlaceholders).not.toHaveBeenCalled();
      expect(ctx.messages.some((m) => m.role === 'tool' && m.toolCallId === 'call-1' && m.content.includes('{"ok":true}'))).toBe(true);
      expect(JSON.stringify(ctx.messages)).not.toContain('未产生结果');
      agentLoop.removeCancelFlag(11);
    });

    it('requestCancel 记录原因，removeCancelFlag 一并清理', () => {
      agentLoop.registerCancelFlag(77);
      agentLoop.requestCancel(77, 'USER');
      expect(agentLoop.getCancelFlag(77)?.get()).toBe(true);
      expect(agentLoop.getCancelReason(77)).toBe('USER');
      agentLoop.removeCancelFlag(77);
      expect(agentLoop.getCancelReason(77)).toBeUndefined();
    });
  });
});
