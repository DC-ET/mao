import { describe, expect, it, vi } from 'vitest';
import { AgentExecutionContext } from '../core/agent-execution-context.js';
import type { Tool } from '../tool/tool.js';
import { BackgroundSubagentManager, type BackgroundProgress } from './background-subagent-manager.js';
import { SubAgentResultCollector } from './subagent-result-collector.js';

function buildManager(execution: Record<string, unknown>, messages: unknown[] = [], extraDeps: Record<string, unknown> = {}) {
  const subagentExecutionMapper = {
    findById: vi.fn(async () => execution),
    listByParent: vi.fn(async () => [execution]),
  };
  const sessionService = {
    getMessages: vi.fn(async () => messages),
  };
  const deps = { subagentExecutionMapper, sessionService, ...extraDeps } as never;
  return new BackgroundSubagentManager(deps);
}

describe('BackgroundSubagentManager.progress snapshot', () => {
  it('reads live refs from memory while running', async () => {
    const execution = {
      id: 7,
      parentSessionId: 1,
      childSessionId: 42,
      agentType: 'reviewer',
      status: 'RUNNING',
      invocationType: 'BACKGROUND',
      totalRounds: 0,
      totalToolCalls: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
    };
    const manager = buildManager(execution);

    const collector = new SubAgentResultCollector();
    collector.toolCallCount = 3;
    // 运行中 token 统计读 context.totalUsage（AgentLoop 每轮 addUsage 实时累计）
    const context = {
      currentRound: 4,
      totalUsage: { promptTokens: 120, completionTokens: 45, totalTokens: 165 },
    } as never;
    (manager as unknown as { runningRefsByTask: Map<number, unknown> }).runningRefsByTask.set(7, {
      context,
      collector,
    });

    const snap = (await manager.progress(1, 7)) as BackgroundProgress;
    expect(snap.status).toBe('RUNNING');
    expect(snap.totalRounds).toBe(4);
    expect(snap.totalToolCalls).toBe(3);
    expect(snap.totalPromptTokens).toBe(120);
    expect(snap.totalCompletionTokens).toBe(45);
  });

  it('falls back to db values when no live refs (not yet tracked)', async () => {
    const execution = {
      id: 7,
      parentSessionId: 1,
      childSessionId: 42,
      agentType: 'reviewer',
      status: 'RUNNING',
      invocationType: 'BACKGROUND',
      totalRounds: 0,
      totalToolCalls: 0,
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
    };
    const manager = buildManager(execution);

    const snap = (await manager.progress(1, 7)) as BackgroundProgress;
    expect(snap.totalRounds).toBe(0);
    expect(snap.totalToolCalls).toBe(0);
  });

  it('recentOutput picks last assistant message even when it carries tool calls', async () => {
    const execution = {
      id: 7,
      parentSessionId: 1,
      childSessionId: 42,
      agentType: 'reviewer',
      status: 'RUNNING',
      invocationType: 'BACKGROUND',
    };
    const messages = [
      { role: 'USER', content: 'hi' },
      { role: 'ASSISTANT', content: '', toolCalls: '[{"id":"a"}]' },
      { role: 'ASSISTANT', content: '正在读取文件', toolCalls: '[{"id":"b"}]' },
      { role: 'ASSISTANT', content: null, toolCalls: '[{"id":"c"}]' },
    ];
    const manager = buildManager(execution, messages);

    const snap = (await manager.progress(1, 7)) as BackgroundProgress;
    expect(snap.recentOutput).toBe('正在读取文件');
  });

  it('reads persisted db values when terminal, ignoring stale refs', async () => {
    const execution = {
      id: 7,
      parentSessionId: 1,
      childSessionId: 42,
      agentType: 'reviewer',
      status: 'COMPLETED',
      invocationType: 'BACKGROUND',
      result: 'done',
      totalRounds: 9,
      totalToolCalls: 12,
      totalPromptTokens: 500,
      totalCompletionTokens: 200,
    };
    const manager = buildManager(execution);

    // 即使内存里残留引用，终态也应以 DB 落库值为准
    const collector = new SubAgentResultCollector();
    collector.toolCallCount = 999;
    (manager as unknown as { runningRefsByTask: Map<number, unknown> }).runningRefsByTask.set(7, {
      context: { currentRound: 999 } as never,
      collector,
    });

    const snap = (await manager.progress(1, 7)) as BackgroundProgress;
    expect(snap.status).toBe('COMPLETED');
    expect(snap.totalRounds).toBe(9);
    expect(snap.totalToolCalls).toBe(12);
    expect(snap.totalPromptTokens).toBe(500);
    expect(snap.totalCompletionTokens).toBe(200);
    expect(snap.recentOutput).toBe('done');
  });
});

describe('BackgroundSubagentManager.waitForAll progress notify', () => {
  /** 直接置运行中集合，绕过真实子代理执行。 */
  function markRunning(manager: BackgroundSubagentManager, parentSessionId: number): void {
    (manager as unknown as { runningByParent: Map<number, Set<number>> }).runningByParent.set(parentSessionId, new Set([7]));
  }

  function clearRunning(manager: BackgroundSubagentManager): void {
    (manager as unknown as { runningByParent: Map<number, Set<number>> }).runningByParent.clear();
  }

  it('notifies periodically while blocked waiting', async () => {
    vi.useFakeTimers();
    try {
      const notifier = vi.fn();
      const manager = buildManager({}, [], { waitProgressNotifier: notifier });
      markRunning(manager, 1);

      const waiting = manager.waitForAll(1, null, 60_000);
      // 不足一个 tick 间隔不通知
      await vi.advanceTimersByTimeAsync(9_000);
      expect(notifier).not.toHaveBeenCalled();
      // 跨过 10s 间隔通知一次，带父会话 ID
      await vi.advanceTimersByTimeAsync(1_500);
      expect(notifier).toHaveBeenCalledTimes(1);
      expect(notifier).toHaveBeenCalledWith(1);
      // 再跨一个间隔第二次
      await vi.advanceTimersByTimeAsync(10_000);
      expect(notifier).toHaveBeenCalledTimes(2);

      // 子代理结束后等待退出，不再通知
      clearRunning(manager);
      await vi.advanceTimersByTimeAsync(300);
      expect(await waiting).toEqual({ completed: true, timedOut: false });
      expect(notifier).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting when the notifier rejects', async () => {
    vi.useFakeTimers();
    try {
      const notifier = vi.fn().mockRejectedValue(new Error('card patch failed'));
      const manager = buildManager({}, [], { waitProgressNotifier: notifier });
      markRunning(manager, 1);

      const waiting = manager.waitForAll(1, null, 60_000);
      await vi.advanceTimersByTimeAsync(10_500);
      expect(notifier).toHaveBeenCalledTimes(1);

      clearRunning(manager);
      await vi.advanceTimersByTimeAsync(300);
      expect(await waiting).toEqual({ completed: true, timedOut: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits normally when no notifier is injected', async () => {
    const manager = buildManager({});
    markRunning(manager, 1);
    expect(await manager.waitForAll(1, null, 20)).toEqual({ completed: false, timedOut: true });
  });
});

function buildRetryManager(execution: Record<string, unknown>, opts?: {
  child?: Record<string, unknown>;
  parent?: Record<string, unknown>;
  assistantContent?: string;
}) {
  const child = opts?.child ?? { id: 42, sessionType: 'SUBAGENT', parentSessionId: 1 };
  const parent = opts?.parent ?? { id: 1, phase: 'RUNNING' };
  const updateById = vi.fn(async (_id: number, data: Record<string, unknown>) => {
    Object.assign(execution, data);
  });
  const updateTerminal = vi.fn(async (_id: number, data: Record<string, unknown>) => {
    if (execution.status !== 'RUNNING' && execution.status !== 'RECOVERING') return false;
    Object.assign(execution, data);
    return true;
  });
  const findById = vi.fn(async () => execution);
  const subagentExecutionMapper = {
    findById,
    findByChildSessionId: vi.fn(async () => execution),
    listByParent: vi.fn(async () => [execution]),
    updateById,
    updateTerminal,
  };
  const sessionMapper = { selectById: vi.fn(async (id: number) => (id === 42 ? child : parent)) };
  const sessionService = {
    getMessages: vi.fn(async () => [
      { role: 'ASSISTANT', content: opts?.assistantContent ?? '子代理重试后的输出' },
    ]),
    saveMessage: vi.fn(async () => ({ id: 901 })),
  };
  const deps = { subagentExecutionMapper, sessionMapper, sessionService } as never;
  return { manager: new BackgroundSubagentManager(deps), mocks: { updateById, updateTerminal, findById } };
}

describe('BackgroundSubagentManager retry bookkeeping', () => {
  it('beginRetry resets the terminal execution to RUNNING and check_subagent sees it', async () => {
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'FAILED', invocationType: 'BACKGROUND', result: '后台子代理执行失败: boom',
      deliveryStatus: 'DELIVERED',
    };
    const { manager } = buildRetryManager(execution);

    const result = await manager.beginRetry(1, 42);

    expect(result).toMatchObject({ ok: true, taskId: 7, childSessionId: 42 });
    expect(execution.status).toBe('RUNNING');
    expect(execution.result).toBeNull();
    expect(execution.completedAt).toBeNull();
    expect(execution.deliveryStatus).toBe('PENDING');
    const snap = (await manager.progress(1, 7)) as BackgroundProgress;
    expect(snap.status).toBe('RUNNING');
  });

  it('beginRetry discards stale undelivered failure results for the same task', async () => {
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'FAILED', invocationType: 'BACKGROUND', deliveryStatus: 'DELIVERED',
    };
    const { manager } = buildRetryManager(execution);
    // 模拟主代理尚未消费的旧失败结果
    (manager as unknown as { resultsByParent: Map<number, Array<{ executionId: number; resultJson: string }>> })
      .resultsByParent.set(1, [{ executionId: 7, resultJson: '{"status":"FAILED"}' }]);

    await manager.beginRetry(1, 42);

    const pending = (manager as unknown as { resultsByParent: Map<number, unknown[]> }).resultsByParent.get(1);
    expect(pending ?? []).toHaveLength(0);
  });

  it('beginRetry rejects non-subagent sessions and still-running executions', async () => {
    const running = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'RUNNING', invocationType: 'BACKGROUND',
    };
    const { manager } = buildRetryManager(running);
    expect((await manager.beginRetry(1, 42)).ok).toBe(false);

    const foreignChild = buildRetryManager({ ...running, status: 'FAILED' }, {
      child: { id: 42, sessionType: 'SUBAGENT', parentSessionId: 999 },
    });
    expect((await foreignChild.manager.beginRetry(1, 42)).ok).toBe(false);

    const plainChild = buildRetryManager({ ...running, status: 'FAILED' }, {
      child: { id: 42, sessionType: 'SIDE_TASK', parentSessionId: 1 },
    });
    expect((await plainChild.manager.beginRetry(1, 42)).ok).toBe(false);
  });

  it('completeRetry converges to terminal status and delivers result to an active parent', async () => {
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'FAILED', invocationType: 'BACKGROUND', deliveryStatus: 'DELIVERED',
      taskDescription: '分析问题',
    };
    const { manager } = buildRetryManager(execution, { parent: { id: 1, phase: 'RUNNING' } });
    await manager.beginRetry(1, 42);

    await manager.completeRetry(1, 7, 'COMPLETED');

    expect(execution.status).toBe('COMPLETED');
    expect(execution.result).toBe('子代理重试后的输出');
    expect(execution.deliveryStatus).toBe('DELIVERED');
    const results = await manager.consumeResults(1);
    const payload = JSON.parse(results['7']) as Record<string, unknown>;
    expect(payload).toMatchObject({ success: true, status: 'COMPLETED', task_id: 7, child_session_id: 42 });
  });

  it('completeRetry suppresses delivery when the parent session is terminal', async () => {
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'FAILED', invocationType: 'BACKGROUND', deliveryStatus: 'PENDING',
    };
    const { manager, mocks } = buildRetryManager(execution, { parent: { id: 1, phase: 'COMPLETED' } });
    await manager.beginRetry(1, 42);

    await manager.completeRetry(1, 7, 'COMPLETED');

    expect(execution.status).toBe('COMPLETED');
    expect(execution.deliveryStatus).toBe('SUPPRESSED');
    expect(await manager.consumeResults(1)).toEqual({});
  });

  it('completeRetry keeps db state when a concurrent cancel already converged the execution', async () => {
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'CANCELLED', invocationType: 'BACKGROUND', deliveryStatus: 'SUPPRESSED',
      result: '后台子代理已随父会话取消',
    };
    const { manager, mocks } = buildRetryManager(execution);
    // 模拟 cancelAllForParent 已把记录收敛为 CANCELLED：updateTerminal 条件不满足
    mocks.updateTerminal.mockResolvedValue(false);

    await manager.completeRetry(1, 7, 'COMPLETED');

    expect(execution.status).toBe('CANCELLED');
    expect(execution.result).toBe('后台子代理已随父会话取消');
    expect(await manager.consumeResults(1)).toEqual({});
  });

  it('completeRetry keeps running track until the result is queued', async () => {
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'FAILED', invocationType: 'BACKGROUND', deliveryStatus: 'DELIVERED',
    };
    const { manager, mocks } = buildRetryManager(execution, { parent: { id: 1, phase: 'RUNNING' } });
    await manager.beginRetry(1, 42);
    expect(manager.hasRunning(1)).toBe(true);

    let releaseFind!: (value: unknown) => void;
    mocks.findById.mockImplementationOnce(() => new Promise((resolve) => {
      releaseFind = resolve;
    }));

    const completing = manager.completeRetry(1, 7, 'COMPLETED');
    await Promise.resolve();
    expect(manager.hasRunning(1)).toBe(true);
    expect(manager.hasPendingResults(1)).toBe(false);
    expect(await manager.waitForAll(1, null, 20)).toEqual({ completed: false, timedOut: true });

    releaseFind(execution);
    await completing;
    expect(manager.hasRunning(1)).toBe(false);
    expect(manager.hasPendingResults(1)).toBe(true);
    const payload = JSON.parse((await manager.consumeResults(1))['7']) as Record<string, unknown>;
    expect(payload.result).toBe('子代理重试后的输出');
  });

  it('completeRetry delivers the full assistant output instead of the 2000-char preview', async () => {
    const conclusion = '【结论】关键修复已完成';
    const full = `${'前部预览'.repeat(600)}${conclusion}`;
    expect(full.length).toBeGreaterThan(2000);
    const execution = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'FAILED', invocationType: 'BACKGROUND', deliveryStatus: 'DELIVERED',
    };
    const { manager } = buildRetryManager(execution, {
      parent: { id: 1, phase: 'RUNNING' },
      assistantContent: full,
    });
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'COMPLETED');

    expect(execution.result).toBe(full);
    const payload = JSON.parse((await manager.consumeResults(1))['7']) as Record<string, unknown>;
    expect(payload.result).toBe(full);
    const snap = (await manager.progress(1, 7)) as BackgroundProgress;
    expect(snap.recentOutput).toBe(`${full.slice(0, 2000)}...`);
    expect(snap.recentOutput).not.toContain(conclusion);
  });
});

describe('BackgroundSubagentManager.spawn child title', () => {
  function buildSpawnManager(captured: { title?: string }) {
    const manager = new BackgroundSubagentManager({
      sessionMapper: { selectById: vi.fn(async () => ({ id: 1, phase: 'RUNNING', userId: 7 })) },
      definitionRegistry: {
        getDefinition: vi.fn(() => ({ name: 'explorer' })),
        getAllDefinitions: vi.fn(() => []),
      },
      subagentInvocationService: {
        createBackground: vi.fn(async (_parent: unknown, _type: string, _task: string, title: string) => {
          captured.title = title;
          return { child: { id: 42, userId: 7 }, execution: { id: 7, parentSessionId: 1 } };
        }),
      },
      visibilityService: { notifySubagentCreated: vi.fn() },
      localToolSessionRegistry: { setTargetForSession: vi.fn(), removeSession: vi.fn() },
      agentLoop: () => ({ registerCancelFlag: () => ({ get: () => false, set: () => undefined }) }),
      agentExecutor: { submit: vi.fn() },
      subagentExecutionMapper: {},
    } as never);
    return manager;
  }

  it('uses the custom title as-is when provided', async () => {
    const captured: { title?: string } = {};
    const manager = buildSpawnManager(captured);
    const result = await manager.spawn(1, 'explorer', '调研登录模块的鉴权链路并输出报告', 'tc-1', '梳理登录鉴权链路');
    expect(result.ok).toBe(true);
    expect(captured.title).toBe('梳理登录鉴权链路');
  });

  it('truncates a custom title longer than 40 chars', async () => {
    const captured: { title?: string } = {};
    const manager = buildSpawnManager(captured);
    const longTitle = 'a'.repeat(45);
    await manager.spawn(1, 'explorer', '任务描述', 'tc-1', longTitle);
    expect(captured.title).toBe('a'.repeat(40) + '...');
  });

  it('falls back to the generated title when the custom title is blank after cleaning', async () => {
    const captured: { title?: string } = {};
    const manager = buildSpawnManager(captured);
    await manager.spawn(1, 'explorer', '短任务', 'tc-1', '  \n\t  ');
    expect(captured.title).toBe('后台子代理(explorer): 短任务');
  });

  it('keeps the existing generated title when title is not provided', async () => {
    const captured: { title?: string } = {};
    const manager = buildSpawnManager(captured);
    const task = 'b'.repeat(50);
    await manager.spawn(1, 'worker', task, 'tc-1');
    expect(captured.title).toBe('后台子代理(worker): ' + 'b'.repeat(40) + '...');
  });

  it('normalizes control characters and newlines in the custom title', async () => {
    const captured: { title?: string } = {};
    const manager = buildSpawnManager(captured);
    await manager.spawn(1, 'explorer', '任务', 'tc-1', '  调研\n登录\t模块  ');
    expect(captured.title).toBe('调研 登录 模块');
  });
});

describe('BackgroundSubagentManager terminal write', () => {
  it('does not overwrite a cancel that landed while the child was finishing', async () => {
    const execution: Record<string, unknown> = {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status: 'RUNNING', invocationType: 'BACKGROUND', deliveryStatus: 'PENDING',
    };
    const updateTerminal = vi.fn(async (_id: number, data: Record<string, unknown>) => {
      if (execution.status !== 'RUNNING' && execution.status !== 'RECOVERING') return false;
      Object.assign(execution, data);
      return true;
    });
    const finishSubagent = vi.fn(async () => undefined);
    const manager = new BackgroundSubagentManager({
      harnessService: () => ({
        buildContext: async () => ({
          tools: [] as Array<{ getName(): string }>,
          availableSkillDocs: new Map<string, string>(),
          currentRound: 1,
        }),
      }),
      subagentExecutionMapper: {
        findById: vi.fn(async () => execution),
        updateTerminal,
        updateById: vi.fn(async (_id: number, data: Record<string, unknown>) => { Object.assign(execution, data); }),
      },
      sessionMapper: { selectById: vi.fn(async () => ({ id: 1, phase: 'RUNNING', userId: 7 })) },
      sessionService: { saveMessage: vi.fn(async () => ({ id: 1 })), getMessages: vi.fn(async () => []) },
      agentLoop: () => ({
        getCancelFlag: () => undefined,
        registerCancelFlag: () => ({ get: () => false, set: () => undefined }),
        removeCancelFlag: () => undefined,
      }),
      visibilityService: {
        executeVisible: vi.fn(async () => {
          execution.status = 'CANCELLED';
          execution.deliveryStatus = 'SUPPRESSED';
          execution.result = '后台子代理已随父会话取消';
          return { collector: new SubAgentResultCollector(), executionId: 'e1' };
        }),
        finishSubagent,
      },
      localToolSessionRegistry: { removeSession: vi.fn() },
    } as never);

    await (manager as unknown as {
      runBackground: (execution: unknown, child: unknown, definition: unknown) => Promise<void>;
    }).runBackground(execution, { id: 42, userId: 7 }, { name: 'reviewer' });

    expect(updateTerminal).toHaveBeenCalled();
    expect(execution.status).toBe('CANCELLED');
    expect(execution.result).toBe('后台子代理已随父会话取消');
    expect(finishSubagent).not.toHaveBeenCalled();
  });
});

describe('BackgroundSubagentManager.buildSubContext', () => {
  it('removes ask_user_questions from every subagent', async () => {
    const ctx = new AgentExecutionContext();
    ctx.tools = [
      { getName: () => 'read_file' } as Tool,
      { getName: () => 'ask_user_questions' } as Tool,
      { getName: () => 'send_image' } as Tool,
      { getName: () => 'send_file' } as Tool,
      { getName: () => 'text_to_speech' } as Tool,
      { getName: () => 'spawn_subagent' } as Tool,
    ];
    const manager = new BackgroundSubagentManager({
      harnessService: () => ({ buildContext: async () => ctx }),
    } as never);
    const subCtx = await manager.buildSubContext({ id: 42 } as never, { name: 'default' });
    const names = subCtx.tools.map((tool) => tool.getName());
    expect(names).toEqual(['read_file']);
  });

  it('passes runtime identity to buildContext（child 缺失回落父会话）', async () => {
    const calls: unknown[][] = [];
    const manager = new BackgroundSubagentManager({
      harnessService: () => ({
        buildContext: async (...args: unknown[]) => {
          calls.push(args);
          return new AgentExecutionContext();
        },
      }),
      sessionMapper: {
        selectById: vi.fn(async () => ({ id: 1, userId: 17, lastRuntimeUserId: 67 })),
      },
    } as never);
    // child 已有身份（spawn/追问时落值）：直接用 child 的
    await manager.buildSubContext(
      { id: 42, parentSessionId: 1, lastRuntimeUserId: 67 } as never, { name: 'default' },
    );
    expect(calls[0][0]).toBe(42);
    expect(calls[0][4]).toBe(67);
    // 升级前存量子会话（无身份）：回落父会话 lastRuntimeUserId，而非静默落到 owner
    await manager.buildSubContext({ id: 43, parentSessionId: 1 } as never, { name: 'default' });
    expect(calls[1][4]).toBe(67);
  });
});

describe('BackgroundSubagentManager 收件箱写入（SUBAGENT_DONE）', () => {
  function buildRetryManagerWithInbox(execution: Record<string, unknown>, opts?: {
    parent?: Record<string, unknown>;
    status?: 'COMPLETED' | 'FAILED' | 'CANCELLED';
  }) {
    const child = { id: 42, sessionType: 'SUBAGENT', parentSessionId: 1, userId: 7 };
    const parent = opts?.parent ?? { id: 1, phase: 'RUNNING', userId: 7 };
    const updateById = vi.fn(async (_id: number, data: Record<string, unknown>) => {
      Object.assign(execution, data);
    });
    const updateTerminal = vi.fn(async (_id: number, data: Record<string, unknown>) => {
      if (execution.status !== 'RUNNING' && execution.status !== 'RECOVERING') return false;
      Object.assign(execution, data);
      return true;
    });
    const recordSubagentDone = vi.fn(async () => undefined);
    const inboxRecorder = { recordSubagentDone };
    const subagentExecutionMapper = {
      findById: vi.fn(async () => execution),
      findByChildSessionId: vi.fn(async () => execution),
      listByParent: vi.fn(async () => [execution]),
      updateById,
      updateTerminal,
    };
    const sessionMapper = { selectById: vi.fn(async (id: number) => (id === 42 ? child : parent)) };
    const sessionService = {
      getMessages: vi.fn(async () => [{ role: 'ASSISTANT', content: '子代理结论' }]),
      saveMessage: vi.fn(async () => ({ id: 901 })),
    };
    const manager = new BackgroundSubagentManager({
      subagentExecutionMapper, sessionMapper, sessionService, inboxRecorder,
    } as never);
    return { manager, inboxRecorder, recordSubagentDone };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  function execution(status: string) {
    return {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status, invocationType: 'BACKGROUND', deliveryStatus: 'DELIVERED', taskDescription: '分析问题',
    };
  }

  it('completeRetry DELIVERED 后写入 SUBAGENT_DONE（COMPLETED）', async () => {
    const exec = execution('FAILED');
    const { manager, recordSubagentDone } = buildRetryManagerWithInbox(exec);
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'COMPLETED');
    await settle();
    expect(recordSubagentDone).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionId: 1,
      childSessionId: 42,
      executionId: 7,
      status: 'COMPLETED',
      result: '子代理结论',
    }));
  });

  it('completeRetry 覆盖 FAILED 终态（标题/摘要按 status 分流）', async () => {
    const exec = execution('FAILED');
    const { manager, recordSubagentDone } = buildRetryManagerWithInbox(exec);
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'FAILED');
    await settle();
    expect(recordSubagentDone).toHaveBeenCalledWith(expect.objectContaining({
      status: 'FAILED',
      result: '后台子代理重试执行失败',
    }));
  });

  it('completeRetry 父会话终态 → SUPPRESSED 分支不写入', async () => {
    const exec = execution('FAILED');
    const { manager, recordSubagentDone } = buildRetryManagerWithInbox(exec, {
      parent: { id: 1, phase: 'COMPLETED', userId: 7 },
    });
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'COMPLETED');
    await settle();
    expect(exec.deliveryStatus).toBe('SUPPRESSED');
    expect(recordSubagentDone).not.toHaveBeenCalled();
  });

  it('completeRetry 并发取消已收敛（updateTerminal 未生效）时不写入', async () => {
    const exec = execution('CANCELLED');
    const { manager, recordSubagentDone } = buildRetryManagerWithInbox(exec);
    await manager.beginRetry(1, 42);
    // 并发 cancel 已把记录收敛为 CANCELLED：updateTerminal 条件不满足
    (manager as unknown as { deps: { subagentExecutionMapper: { updateTerminal: ReturnType<typeof vi.fn> } } })
      .deps.subagentExecutionMapper.updateTerminal.mockResolvedValue(false);
    await manager.completeRetry(1, 7, 'COMPLETED');
    await settle();
    expect(recordSubagentDone).not.toHaveBeenCalled();
  });

  it('runBackground 正常完成 → onCompleted 的 DELIVERED 后写入', async () => {
    const exec = execution('RUNNING');
    exec.deliveryStatus = 'PENDING';
    const finishSubagent = vi.fn(async () => undefined);
    const recordSubagentDone = vi.fn(async () => undefined);
    const manager = new BackgroundSubagentManager({
      harnessService: () => ({
        buildContext: async () => ({ tools: [], availableSkillDocs: new Map<string, string>(), currentRound: 1 }),
      }),
      subagentExecutionMapper: {
        findById: vi.fn(async () => exec),
        updateTerminal: vi.fn(async (_id: number, data: Record<string, unknown>) => {
          Object.assign(exec, data);
          return true;
        }),
        updateById: vi.fn(async (_id: number, data: Record<string, unknown>) => { Object.assign(exec, data); }),
      },
      sessionMapper: { selectById: vi.fn(async () => ({ id: 1, phase: 'RUNNING', userId: 7 })) },
      sessionService: { saveMessage: vi.fn(async () => ({ id: 1 })), getMessages: vi.fn(async () => []) },
      agentLoop: () => ({
        getCancelFlag: () => ({ get: () => false, set: () => undefined }),
        registerCancelFlag: () => ({ get: () => false, set: () => undefined }),
        removeCancelFlag: () => undefined,
      }),
      visibilityService: {
        // 取消标记为 false、无 error → 正常完成路径
        executeVisible: vi.fn(async () => {
          exec.status = 'COMPLETED';
          exec.result = '子代理结论';
          return { collector: { getResult: () => '子代理结论', getThinkingContent: () => null, totalUsage: null, toolCallCount: 0, error: null }, executionId: 'e1' };
        }),
        finishSubagent,
      },
      localToolSessionRegistry: { removeSession: vi.fn() },
      inboxRecorder: { recordSubagentDone },
    } as never);

    await (manager as unknown as {
      runBackground: (execution: unknown, child: unknown, definition: unknown) => Promise<void>;
    }).runBackground(exec, { id: 42, userId: 7 }, { name: 'reviewer' });
    await settle();

    expect(finishSubagent).toHaveBeenCalled();
    expect(exec.deliveryStatus).toBe('DELIVERED');
    expect(recordSubagentDone).toHaveBeenCalledWith(expect.objectContaining({
      parentSessionId: 1,
      childSessionId: 42,
      executionId: 7,
      status: 'COMPLETED',
      result: '(子代理未产生文本输出)',
    }));
  });

  it('deliveryStatus 已是 SUPPRESSED → onCompleted 早退，不写入', async () => {
    const exec = execution('RUNNING');
    exec.deliveryStatus = 'SUPPRESSED';
    const recordSubagentDone = vi.fn(async () => undefined);
    const manager = new BackgroundSubagentManager({
      harnessService: () => ({
        buildContext: async () => ({ tools: [], availableSkillDocs: new Map<string, string>(), currentRound: 1 }),
      }),
      subagentExecutionMapper: {
        findById: vi.fn(async () => exec),
        updateTerminal: vi.fn(async (_id: number, data: Record<string, unknown>) => {
          Object.assign(exec, data);
          return true;
        }),
        updateById: vi.fn(async (_id: number, data: Record<string, unknown>) => { Object.assign(exec, data); }),
      },
      sessionMapper: { selectById: vi.fn(async () => ({ id: 1, phase: 'RUNNING', userId: 7 })) },
      sessionService: { saveMessage: vi.fn(async () => ({ id: 1 })), getMessages: vi.fn(async () => []) },
      agentLoop: () => ({
        getCancelFlag: () => ({ get: () => false, set: () => undefined }),
        registerCancelFlag: () => ({ get: () => false, set: () => undefined }),
        removeCancelFlag: () => undefined,
      }),
      visibilityService: {
        executeVisible: vi.fn(async () => {
          exec.status = 'COMPLETED';
          return { collector: { getResult: () => '结论', getThinkingContent: () => null, totalUsage: null, toolCallCount: 0, error: null }, executionId: 'e1' };
        }),
        finishSubagent: vi.fn(async () => undefined),
      },
      localToolSessionRegistry: { removeSession: vi.fn() },
      inboxRecorder: { recordSubagentDone },
    } as never);

    await (manager as unknown as {
      runBackground: (execution: unknown, child: unknown, definition: unknown) => Promise<void>;
    }).runBackground(exec, { id: 42, userId: 7 }, { name: 'reviewer' });
    await settle();

    expect(recordSubagentDone).not.toHaveBeenCalled();
  });

  it('未注入 inboxRecorder 时行为与改造前一致（零影响）', async () => {
    const exec = execution('FAILED');
    const { manager } = buildRetryManagerWithInbox(exec);
    (manager as unknown as { deps: { inboxRecorder: null } }).deps.inboxRecorder = null;
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'COMPLETED');
    await settle();
    expect(exec.deliveryStatus).toBe('DELIVERED');
  });
});

describe('BackgroundSubagentManager 完成通知广播（assistant_message_saved）', () => {
  function buildBroadcastManager(exec: Record<string, unknown>, parentPhase = 'RUNNING') {
    const broadcastCompletionNotice = vi.fn();
    const saveMessage = vi.fn(async () => ({ id: 901 }));
    const child = { id: 42, sessionType: 'SUBAGENT', parentSessionId: 1, userId: 7 };
    const parent = { id: 1, phase: parentPhase, userId: 7 };
    const sessionService = {
      getMessages: vi.fn(async () => [{ role: 'ASSISTANT', content: '子代理结论' }]),
      saveMessage,
    };
    const subagentExecutionMapper = {
      findById: vi.fn(async () => exec),
      findByChildSessionId: vi.fn(async () => exec),
      listByParent: vi.fn(async () => [exec]),
      updateById: vi.fn(async (_id: number, data: Record<string, unknown>) => { Object.assign(exec, data); }),
      updateTerminal: vi.fn(async (_id: number, data: Record<string, unknown>) => {
        if (exec.status !== 'RUNNING' && exec.status !== 'RECOVERING') return false;
        Object.assign(exec, data);
        return true;
      }),
    };
    const sessionMapper = { selectById: vi.fn(async (id: number) => (id === 42 ? child : parent)) };
    const manager = new BackgroundSubagentManager({
      subagentExecutionMapper, sessionMapper, sessionService,
      completionNoticeBroadcaster: { broadcastCompletionNotice },
    } as never);
    return { manager, broadcastCompletionNotice, saveMessage };
  }

  function execution(status: string) {
    return {
      id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer',
      status, invocationType: 'BACKGROUND', deliveryStatus: 'DELIVERED',
    };
  }

  it('completeRetry DELIVERED 后广播 assistant_message_saved（含 messageId 与 metadata）', async () => {
    const exec = execution('FAILED');
    const { manager, broadcastCompletionNotice, saveMessage } = buildBroadcastManager(exec);
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'COMPLETED');

    expect(saveMessage).toHaveBeenCalled();
    expect(broadcastCompletionNotice).toHaveBeenCalledTimes(1);
    const [userId, event] = broadcastCompletionNotice.mock.calls[0] as [number, { sessionId: number; data: Record<string, unknown> }];
    expect(userId).toBe(7);
    expect(event.sessionId).toBe(1);
    expect(event.data.messageId).toBe(901);
    expect(String(event.data.content)).toContain('后台子代理（reviewer）已完成');
    expect(String(event.data.metadata)).toContain('backgroundSubagentCompletion');
    expect(event.data.status).toBe('COMPLETED');
  });

  it('结果被抑制（父会话终态）时不落库也不广播', async () => {
    const exec = execution('FAILED');
    const { manager, broadcastCompletionNotice, saveMessage } = buildBroadcastManager(exec, 'COMPLETED');
    await manager.beginRetry(1, 42);
    await manager.completeRetry(1, 7, 'COMPLETED');

    expect(exec.deliveryStatus).toBe('SUPPRESSED');
    expect(saveMessage).not.toHaveBeenCalled();
    expect(broadcastCompletionNotice).not.toHaveBeenCalled();
  });

  it('广播抛异常不影响收敛簿记（不向上抛、execution 仍为 DELIVERED）', async () => {
    const exec = execution('FAILED');
    const { manager, broadcastCompletionNotice } = buildBroadcastManager(exec);
    broadcastCompletionNotice.mockImplementation(() => { throw new Error('ws closed'); });
    await manager.beginRetry(1, 42);
    await expect(manager.completeRetry(1, 7, 'COMPLETED')).resolves.toBeUndefined();
    expect(exec.deliveryStatus).toBe('DELIVERED');
  });
});

describe('BackgroundSubagentManager.listRunning', () => {
  function managerWith(
    rows: Array<Record<string, unknown>>,
    opts: { fail?: boolean; refs?: Array<{ id: number; round: number }> } = {},
  ): BackgroundSubagentManager {
    const listRunningByParent = vi.fn(async () => {
      if (opts.fail) throw new Error('db down');
      return rows;
    });
    const manager = new BackgroundSubagentManager({
      subagentExecutionMapper: { listRunningByParent },
    } as never);
    for (const ref of opts.refs ?? []) {
      (manager as unknown as { runningRefsByTask: Map<number, unknown> }).runningRefsByTask.set(ref.id, {
        context: { currentRound: ref.round } as never,
        collector: new SubAgentResultCollector(),
      });
    }
    return manager;
  }

  const rows = [
    {
      id: 1, childSessionId: 11, agentType: 'explorer', taskDescription: '排查 X',
      status: 'RUNNING', totalRounds: 0, childTitle: '后台子代理(explorer): 排查任务标题',
    },
    {
      id: 2, childSessionId: 12, agentType: 'worker', taskDescription: '修复 Y',
      status: 'RECOVERING', totalRounds: 3, childTitle: '自定义标题',
    },
    {
      id: 3, childSessionId: 13, agentType: 'reviewer', taskDescription: '审查 Z',
      status: 'RUNNING', totalRounds: 0, childTitle: '',
    },
  ];

  it('映射行、去自动标题前缀、空标题回退任务描述', async () => {
    const manager = managerWith(rows);
    await expect(manager.listRunning(1)).resolves.toEqual([
      { taskId: 1, childSessionId: 11, agentType: 'explorer', title: '排查任务标题', status: 'RUNNING', round: 0 },
      { taskId: 2, childSessionId: 12, agentType: 'worker', title: '自定义标题', status: 'RECOVERING', round: 3 },
      { taskId: 3, childSessionId: 13, agentType: 'reviewer', title: '审查 Z', status: 'RUNNING', round: 0 },
    ]);
  });

  it('内存实时轮次优先于 DB totalRounds', async () => {
    const manager = managerWith(rows, { refs: [{ id: 1, round: 5 }] });
    const result = await manager.listRunning(1);
    expect(result[0].round).toBe(5);
    expect(result[1].round).toBe(3);
  });

  it('标题与任务描述都为空时回退会话 ID', async () => {
    const manager = managerWith([
      {
        id: 9, childSessionId: 99, agentType: null, taskDescription: '',
        status: 'RUNNING', totalRounds: 0, childTitle: '   ',
      },
    ]);
    const result = await manager.listRunning(1);
    expect(result[0].title).toBe('子代理 #99');
  });

  it('查询失败返回空列表，不向上抛', async () => {
    const manager = managerWith([], { fail: true });
    await expect(manager.listRunning(1)).resolves.toEqual([]);
  });
});

// ===== 合并自 background-subagent-manager.bugcheck.spec.ts =====


describe('回归（background-subagent-manager）', () => {
  function buildRetryManager(execution: Record<string, unknown>, opts?: {
    child?: Record<string, unknown>;
    parent?: Record<string, unknown>;
  }) {
    const child = opts?.child ?? { id: 42, sessionType: 'SUBAGENT', parentSessionId: 1 };
    const parent = opts?.parent ?? { id: 1, phase: 'RUNNING' };
    const updateById = vi.fn(async (_id: number, data: Record<string, unknown>) => {
      Object.assign(execution, data);
    });
    const subagentExecutionMapper = {
      findById: vi.fn(async () => execution),
      findByChildSessionId: vi.fn(async () => execution),
      listByParent: vi.fn(async () => [execution]),
      updateById,
      updateTerminal: vi.fn(async () => true),
    };
    const sessionMapper = { selectById: vi.fn(async (id: number) => (id === 42 ? child : parent)) };
    const sessionService = {
      getMessages: vi.fn(async () => []),
      saveMessage: vi.fn(async () => ({ id: 901 })),
    };
    const deps = { subagentExecutionMapper, sessionMapper, sessionService } as never;
    return { manager: new BackgroundSubagentManager(deps), updateById };
  }

  /** 一轮已失败的后台执行：finalMessageId 与统计计数均为上一轮尝试的落库值。 */
  function failedExecutionWithStats() {
    return {
      id: 7,
      parentSessionId: 1,
      childSessionId: 42,
      agentType: 'reviewer',
      status: 'FAILED',
      invocationType: 'BACKGROUND',
      result: '后台子代理执行失败: boom',
      deliveryStatus: 'DELIVERED',
      completedAt: '2026-10-14 10:00:00',
      finalMessageId: 500,
      totalRounds: 3,
      totalToolCalls: 5,
      totalPromptTokens: 1200,
      totalCompletionTokens: 300,
    };
  }

  describe('beginRetry per-attempt state reset (bugcheck)', () => {
    it('clears the previous attempt finalMessageId so recovery cannot adopt a stale conclusion', async () => {
      const execution = failedExecutionWithStats();
      const { manager } = buildRetryManager(execution);

      const result = await manager.beginRetry(1, 42);

      expect(result).toMatchObject({ ok: true, taskId: 7 });
      // 新一轮重试开始后，上一轮尝试的结论文档 id 必须作废；
      // 否则重试期间崩溃，恢复链路会把 message 500（上一轮结论）当作本轮终态。
      expect(execution.finalMessageId).toBeNull();
    });

    it('resets the per-attempt counters so check_subagent does not report the previous attempt stats', async () => {
      const execution = failedExecutionWithStats();
      const { manager } = buildRetryManager(execution);

      await manager.beginRetry(1, 42);

      // 与 result / completedAt 同口径：统计字段也是一次尝试的语义，必须归零，
      // 不能把上一轮失败尝试的 3 轮 / 5 次工具调用 / 1500 token 当作新重试的进度。
      expect(execution.totalRounds).toBe(0);
      expect(execution.totalToolCalls).toBe(0);
      expect(execution.totalPromptTokens).toBe(0);
      expect(execution.totalCompletionTokens).toBe(0);

      const snap = (await manager.progress(1, 7)) as BackgroundProgress;
      expect(snap.status).toBe('RUNNING');
      expect(snap.totalRounds).toBe(0);
      expect(snap.totalToolCalls).toBe(0);
      expect(snap.totalPromptTokens).toBe(0);
      expect(snap.totalCompletionTokens).toBe(0);
    });
  });
});
