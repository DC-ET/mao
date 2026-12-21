import { describe, expect, it, vi } from 'vitest';
import { AgentExecutionContext } from '../core/agent-execution-context.js';
import type { Tool } from '../tool/tool.js';
import { BackgroundSubagentManager } from './background-subagent-manager.js';
import { SubAgentResultCollector } from './subagent-result-collector.js';

// 重试、并发取消、收件箱和通知广播的回归见 subagent-result-ledger.spec.ts；
// 通过实际 SQL 及事务断言，而非读写 manager 私有结果集合。
function buildManager(execution: Record<string, unknown>, messages: { role: string; content?: string | null; toolCalls?: string }[] = [], extraDeps: Record<string, unknown> = {}) {
  const recent = [...messages].reverse().find(m => m.role === 'ASSISTANT' && m.content?.trim())?.content;
  return new BackgroundSubagentManager({
    subagentExecutionMapper: {
      visibleProgress: async (sid: number) => execution.parentSessionId === sid ? [{ ...execution, result: execution.result ?? recent }] : [],
      keepAlive: () => ({ close: vi.fn() }),
    },
    ...extraDeps,
  } as never);
}

function live(manager: BackgroundSubagentManager, id: number, round: number) {
  const collector = new SubAgentResultCollector();
  collector.toolCallCount = 3;
  const context = { currentRound: round, totalUsage: { promptTokens: 120, completionTokens: 45 } };
  (manager as unknown as { runningRefsByTask: Map<number, unknown> }).runningRefsByTask.set(id, { context, collector });
}

describe('BackgroundSubagentManager.progress snapshot', () => {
  const row = { id: 7, parentSessionId: 1, childSessionId: 42, agentType: 'reviewer', status: 'RUNNING',
    invocationType: 'BACKGROUND', totalRounds: 9, totalToolCalls: 12, totalPromptTokens: 500, totalCompletionTokens: 200 };

  it('运行时读实时轮次、工具和 usage，无内存引用回落到持久值', async () => {
    const manager = buildManager(row);
    expect(await manager.progress(1, 7)).toMatchObject({ totalRounds: 9, totalToolCalls: 12, totalPromptTokens: 500, totalCompletionTokens: 200 });
    live(manager, 7, 4);
    expect(await manager.progress(1, 7)).toMatchObject({ totalRounds: 4, totalToolCalls: 3, totalPromptTokens: 120, totalCompletionTokens: 45 });
    expect(await manager.progress(2, 7)).toBeNull();
  });

  it('运行中显示携带工具调用的最近文本', async () => {
    const manager = buildManager(row, [
      { role: 'USER', content: 'hi' }, { role: 'ASSISTANT', content: '正在读取文件', toolCalls: '[{"id":"b"}]' },
      { role: 'ASSISTANT', content: null, toolCalls: '[{"id":"c"}]' },
    ]);
    expect(await manager.progress(1, 7)).toMatchObject({ recentOutput: '正在读取文件' });
  });

  it('终态忽略残留实时引用，进度不展开长结果', async () => {
    const manager = buildManager({ ...row, status: 'COMPLETED', result: 'a'.repeat(2500) });
    live(manager, 7, 999);
    expect(await manager.progress(1, 7)).toMatchObject({ totalRounds: 9, totalToolCalls: 12, totalPromptTokens: 500,
      totalCompletionTokens: 200, recentOutput: 'a'.repeat(2000) + '...' });
  });
});

describe('BackgroundSubagentManager.waitForAll', () => {
  it.each([true, false])('依据持久化计数等待，周期刷新，通知异常不中断等待（reject=%s）', async reject => {
    vi.useFakeTimers();
    try {
      const notifier = vi.fn(async () => { if (reject) throw new Error('card patch failed'); });
      const manager = buildManager({}, [], { waitProgressNotifier: notifier });
      const counts = vi.spyOn(manager, 'counts').mockResolvedValue({ activeChildren: 1, unhandledResults: 0, held: false });
      const waiting = manager.waitForAll(1, null, 60_000);
      await vi.advanceTimersByTimeAsync(9000);
      expect(notifier).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1500);
      expect(notifier).toHaveBeenCalledWith(1);
      await vi.advanceTimersByTimeAsync(10000);
      expect(notifier).toHaveBeenCalledTimes(2);
      counts.mockResolvedValue({ activeChildren: 0, unhandledResults: 1, held: false });
      await vi.advanceTimersByTimeAsync(300);
      expect(await waiting).toEqual({ completed: true, timedOut: false });
    } finally { vi.useRealTimers(); }
  });

  it('启动前取消立即返回，计数失败不得当作已完成', async () => {
    const manager = buildManager({});
    vi.spyOn(manager, 'counts').mockRejectedValue(new Error('db down'));
    expect(await manager.waitForAll(1, { get: () => true } as never)).toEqual({ completed: false, timedOut: false });
    await expect(manager.waitForAll(1)).rejects.toThrow('db down');
  });
});

describe('BackgroundSubagentManager.buildSubContext', () => {
  it('子代理与重试均排除嵌套委派、提问、发送和语音工具', async () => {
    const ctx = new AgentExecutionContext();
    ctx.tools = ['read_file','ask_user_questions','send_image','send_file','text_to_speech','spawn_subagent']
      .map(name => ({ getName: () => name }) as Tool);
    const manager = buildManager({}, [], { harnessService: () => ({ buildContext: async () => ctx }) });
    const subCtx = await manager.buildSubContext({ id: 42 }, { name: 'default', description: '默认' });
    expect(subCtx.tools.map(tool => tool.getName())).toEqual(['read_file']);
  });

  it('继承父会话技能清单与文档，不清空（与主代理能力一致）', async () => {
    const ctx = new AgentExecutionContext();
    ctx.availableSkillNames = ['mao-cli'];
    ctx.availableSkillDocs.set('mao-cli', { name: 'mao-cli', description: '产品知识库' });
    const manager = buildManager({}, [], { harnessService: () => ({ buildContext: async () => ctx }) });
    const subCtx = await manager.buildSubContext({ id: 42 }, { name: 'default', description: '默认' });
    expect(subCtx.availableSkillNames).toEqual(['mao-cli']);
    expect(subCtx.availableSkillDocs.get('mao-cli')?.description).toBe('产品知识库');
  });

  it('优先 child 运行身份，缺失回落父运行身份而非 owner', async () => {
    const buildContext = vi.fn(async () => new AgentExecutionContext());
    const manager = buildManager({}, [], { harnessService: () => ({ buildContext }),
      sessionMapper: { selectById: async () => ({ id: 1, userId: 17, lastRuntimeUserId: 67 }) } });
    await manager.buildSubContext({ id: 42, parentSessionId: 1, lastRuntimeUserId: 88 }, { name: 'default', description: '默认' });
    await manager.buildSubContext({ id: 43, parentSessionId: 1 }, { name: 'default', description: '默认' });
    expect(buildContext).toHaveBeenCalledWith(42, undefined, undefined, false, 88);
    expect(buildContext).toHaveBeenCalledWith(43, undefined, undefined, false, 67);
  });
});

describe('BackgroundSubagentManager.listRunning', () => {
  it('剥离自动标题前缀、空标题回落任务或 ID，轮次优先取内存', async () => {
    const rows = [
      { id: 1, childSessionId: 11, childTitle: '后台子代理(explorer): 排查任务标题', totalRounds: 0 },
      { id: 2, childSessionId: 12, childTitle: '自定义标题', totalRounds: 3 },
      { id: 3, childSessionId: 13, childTitle: '', taskDescription: '审查 Z' },
      { id: 9, childSessionId: 99, childTitle: '   ', taskDescription: '' },
    ];
    const manager = buildManager({}, [], { subagentExecutionMapper: { listRunningByParent: async () => rows } });
    live(manager, 1, 5);
    const result = await manager.listRunning(1);
    expect(result.map(r => r.title)).toEqual(['排查任务标题','自定义标题','审查 Z','子代理 #99']);
    expect(result.map(r => r.round)).toEqual([5,3,0,0]);
  });

  it('进度卡查询失败时返回空列表', async () => {
    const manager = buildManager({}, [], { subagentExecutionMapper: { listRunningByParent: vi.fn().mockRejectedValue(new Error('db down')) } });
    expect(await manager.listRunning(1)).toEqual([]);
  });
});

describe('BackgroundSubagentManager.spawn child title', () => {
  it.each([
    ['梳理登录鉴权链路', '梳理登录鉴权链路'], ['a'.repeat(45), 'a'.repeat(40) + '...'],
    [' \n\t ', '后台子代理(worker): 短任务'], [' 调研\n登录\t模块 ', '调研 登录 模块'],
    [undefined, '后台子代理(worker): 短任务'],
  ])('清洗标题与自动回退 %s', async (title, expected) => {
    const createBackground = vi.fn(async () => ({ child: { id: 42 }, execution: { id: 7, parentSessionId: 1 } }));
    const manager = buildManager({}, [], {
      sessionMapper: { selectById: async () => ({ id: 1 }) }, definitionRegistry: { getDefinition: () => ({ name: 'worker' }) },
      subagentInvocationService: { createBackground }, visibilityService: { notifySubagentCreated: vi.fn() },
      agentExecutor: { submit: vi.fn() },
    });
    expect((await manager.spawn(1,'worker','短任务','tc',title)).ok).toBe(true);
    expect(createBackground).toHaveBeenCalledWith({ id: 1 }, 'worker', '短任务', expected, 'tc');
  });
});

describe('BackgroundSubagentManager.runBackground 停机排空', () => {
  const row = { id: 7, parentSessionId: 1, childSessionId: 42, parentEpoch: 0, attemptNo: 1,
    invocationType: 'BACKGROUND', recoveryToken: 'tok', agentType: 'worker' } as never;
  const child = { id: 42, parentSessionId: 1 } as never;

  function drainHarness(cancelReason: string | undefined, flag: { value: boolean }) {
    const cancelFlag = { get: () => flag.value, set: (v: boolean) => { flag.value = v; } };
    const agentLoop = {
      registerCancelFlag: vi.fn(() => cancelFlag),
      getCancelFlag: vi.fn(() => cancelFlag),
      getCancelReason: vi.fn(() => cancelReason),
      removeCancelFlag: vi.fn(),
    };
    const updateTerminal = vi.fn(async () => false);
    const saveMessage = vi.fn(async () => undefined);
    const executeVisible = vi.fn(async () => ({ executionId: 'run-1' }));
    const manager = new BackgroundSubagentManager({
      sessionMapper: { selectById: async () => ({ id: 1, deleted: 0, taskEpoch: 0, userId: 7 }) },
      agentLoop: () => agentLoop,
      harnessService: () => ({ buildContext: async () => new AgentExecutionContext() }),
      sessionService: { saveMessage },
      subagentExecutionMapper: { updateTerminal },
      visibilityService: { executeVisible },
      localToolSessionRegistry: { removeSession: vi.fn() },
      agentExecutor: { submit: vi.fn() },
    } as never);
    const lease = { check: vi.fn(async () => true), bind: vi.fn(), close: vi.fn() };
    const runBackground = (manager as unknown as {
      runBackground(row: unknown, child: unknown, definition: unknown, lease: unknown): Promise<void>;
    }).runBackground.bind(manager);
    return { runBackground, updateTerminal, executeVisible, saveMessage, lease };
  }

  it('起跑前被 DRAIN 排空：不落 CANCELLED 终态，台账保持 RUNNING 待恢复', async () => {
    const { runBackground, updateTerminal, lease } = drainHarness('DRAIN', { value: true });
    await runBackground(row, child, { name: 'worker' }, lease);
    expect(updateTerminal).not.toHaveBeenCalled();
  });

  it('执行中被 DRAIN 排空：不落终态、不补占位消息、不投递', async () => {
    const { runBackground, updateTerminal, executeVisible, saveMessage, lease } = drainHarness('DRAIN', { value: false });
    executeVisible.mockImplementationOnce(async (_c, ctx) => {
      (ctx as { cancelFlag: { set(v: boolean): void } }).cancelFlag.set(true);
      return { executionId: 'run-1' };
    });
    await runBackground(row, child, { name: 'worker' }, lease);
    expect(executeVisible).toHaveBeenCalledOnce();
    expect(updateTerminal).not.toHaveBeenCalled();
    expect(saveMessage).not.toHaveBeenCalled();
  });

  it('用户主动取消（无 DRAIN 原因）仍按取消落终态', async () => {
    const { runBackground, updateTerminal, executeVisible, lease } = drainHarness(undefined, { value: false });
    executeVisible.mockImplementationOnce(async (_c, ctx) => {
      (ctx as { cancelFlag: { set(v: boolean): void } }).cancelFlag.set(true);
      return { executionId: 'run-1' };
    });
    await runBackground(row, child, { name: 'worker' }, lease);
    expect(updateTerminal).toHaveBeenCalledWith(row, expect.objectContaining({
      status: 'CANCELLED', result: '后台子代理已取消',
    }));
  });

  it('用户主动取消（reason=USER）同样按取消落终态', async () => {
    const { runBackground, updateTerminal, executeVisible, lease } = drainHarness('USER', { value: false });
    executeVisible.mockImplementationOnce(async (_c, ctx) => {
      (ctx as { cancelFlag: { set(v: boolean): void } }).cancelFlag.set(true);
      return { executionId: 'run-1' };
    });
    await runBackground(row, child, { name: 'worker' }, lease);
    expect(updateTerminal).toHaveBeenCalledWith(row, expect.objectContaining({
      status: 'CANCELLED', result: '后台子代理已取消',
    }));
  });

  it('执行异常且为 DRAIN 排空：不落 FAILED 终态，留给新实例恢复', async () => {
    const { runBackground, updateTerminal, executeVisible, lease } = drainHarness('DRAIN', { value: false });
    // 排空先置位取消标志，通道拆除随后令执行抛错——走 catch 分支。
    executeVisible.mockImplementationOnce(async (_c, ctx) => {
      (ctx as { cancelFlag: { set(v: boolean): void } }).cancelFlag.set(true);
      throw new Error('channel closed');
    });
    await runBackground(row, child, { name: 'worker' }, lease);
    expect(updateTerminal).not.toHaveBeenCalled();
  });

  it('正常完成不受影响，仍落 COMPLETED 终态', async () => {
    const { runBackground, updateTerminal, lease } = drainHarness(undefined, { value: false });
    await runBackground(row, child, { name: 'worker' }, lease);
    expect(updateTerminal).toHaveBeenCalledWith(row, expect.objectContaining({ status: 'COMPLETED' }));
  });
});
