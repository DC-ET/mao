import { describe, expect, it, vi } from 'vitest';
import { AgentExecutionContext } from './agent-execution-context.js';
import { CompactionConfig } from './compaction-config.js';
import { HarnessService } from './harness-service.js';
import type { Tool } from '../tool/tool.js';
import type { AgentLoop } from './agent-loop.js';
import type { ToolRegistry } from '../tool/tool-registry.js';

function fakeTool(name: string): Tool {
  return {
    getName: () => name,
    getDescription: () => name,
    getInputSchema: () => ({}),
    getOutputSchema: () => ({}),
    execute: () => '',
  };
}

const SESSION = {
  id: 11,
  userId: 7,
  agentId: 2,
  modelId: 5,
  title: '任务',
  executionMode: 'LOCAL',
  status: 'ACTIVE',
  phase: 'RUNNING',
  sessionType: 'NORMAL',
  projectKey: 'mao',
  workspace: '/Users/me/mao',
};

const AGENT = { id: 2, name: 'coder', systemPrompt: 'you code', skillNames: null };

const MODEL = {
  id: 5,
  name: 'flash',
  provider: 'openai',
  baseUrl: 'https://api.example.com',
  apiKey: 'sk-test',
  modelId: 'flash-1',
  contextWindowTokens: 128000,
  supportsVision: 0,
};

/** 组装 buildContext 可运行的最小依赖（LOCAL 模式，关闭压缩）。 */
function buildHarness(
  memoryInjection: { listForInjection: (...args: never[]) => Promise<unknown> } | null,
  memorySnapshot: {
    resolve: (sessionId: number, identity: { userId: number; projectKey: string | null },
      load: () => Promise<unknown>) => Promise<unknown>;
  } | null = null,
  channelGroupTitle: { titleOf(workspace: string): Promise<string | null> } | null = null,
) {
  const sessionMapper = {
    selectById: vi.fn(async () => SESSION),
  };
  const agentMapper = {
    selectById: vi.fn(async () => AGENT),
  };
  const llmModelMapper = {
    selectById: vi.fn(async () => MODEL),
    selectDefault: vi.fn(async () => MODEL),
  };
  const experienceService = { listEnabledContents: vi.fn(async () => ['经验一']) };
  const sessionService = {
    cleanupIncompleteTailAfterId: vi.fn(async () => undefined),
    loadContextAnchor: vi.fn(async () => ({ lastPromptTokens: 0, contextAnchorMsgId: 0 })),
  };
  const sessionCompactionService = {
    loadValidated: vi.fn(async () => null),
    boundaryOf: vi.fn(() => 0),
  };
  const sessionHistoryLoader = {
    loadHistoryAfterBoundary: vi.fn(async () => ({ persistedMessages: [], messages: [] })),
    applyHistory: vi.fn(async () => undefined),
  };
  const skillSyncService = {
    syncToSession: vi.fn(async () => ({ failed: [] })),
    getUserSkillNames: vi.fn(() => [] as string[]),
    getUserSkillDocuments: vi.fn(() => []),
    resolveSystemSkillNames: vi.fn(async () => [] as string[]),
  };
  const localSkillRegistry = { get: vi.fn(() => []) };
  const localAgentsMdRegistry = { get: vi.fn(() => null) };
  const toolRegistry = { getAllTools: vi.fn(() => [fakeTool('read_file')]) as () => Tool[] };
  const promptEngine = { buildRequest: vi.fn(async () => ({ messages: [] })) };
  const environmentInfoProvider = {
    fromSessionOrDetect: vi.fn(async () => ({ isGit: true, platform: 'darwin', shell: 'bash', osVersion: 'macOS' })),
  };
  const compactionConfig = { enabled: false } as CompactionConfig;

  const harness = new HarnessService(
    {} as never as AgentLoop,
    toolRegistry as never as ToolRegistry,
    { hasSkill: vi.fn(() => false), getAllDocuments: vi.fn(() => []) } as never,
    skillSyncService as never,
    localSkillRegistry as never,
    localAgentsMdRegistry as never,
    sessionMapper as never,
    agentMapper as never,
    experienceService as never,
    llmModelMapper as never,
    {} as never,
    sessionService as never,
    sessionCompactionService as never,
    sessionHistoryLoader as never,
    {} as never,
    promptEngine as never,
    {} as never,
    compactionConfig,
    environmentInfoProvider as never,
    null,
    null,
    null,
    null,
    memoryInjection as never,
    null,
    null,
    null,
    'execution',
    null,
    null,
    null,
    null,
    memorySnapshot as never,
    channelGroupTitle as never,
  );
  return { harness, experienceService, memoryInjection, memorySnapshot };
}

describe('HarnessService buildContext memory injection', () => {
  it('loadsMemoriesIntoContext', async () => {
    const memoryInjection = {
      listForInjection: vi.fn(async () => [
        { scope: 'PROJECT', projectKey: 'mao', content: '该仓库测试用 Vitest' },
        { scope: 'USER', projectKey: null, content: '输出报告用中文' },
      ]),
    };
    const { harness } = buildHarness(memoryInjection);
    const context = await harness.buildContext(11, null, null);
    expect(memoryInjection.listForInjection).toHaveBeenCalledWith(7, 'mao', '/Users/me/mao');
    expect(context.memories).toEqual([
      { scope: 'PROJECT', projectKey: 'mao', content: '该仓库测试用 Vitest' },
      { scope: 'USER', projectKey: null, content: '输出报告用中文' },
    ]);
  });

  it('loadsMemoriesByRuntimeIdentity（注入与抽取同源 D5）', async () => {
    const memoryInjection = { listForInjection: vi.fn(async () => []) };
    const { harness } = buildHarness(memoryInjection);
    // 群聊里发言者 67 ≠ 归属者 7：记忆注入必须跟运行身份走，否则「注入按 owner、抽取按发言者」再次错位。
    await harness.buildContext(11, null, null, false, 67);
    expect(memoryInjection.listForInjection).toHaveBeenCalledWith(67, 'mao', '/Users/me/mao');
  });

  it('memoryQueryFailureDegradesToNullAndSessionStillStarts', async () => {
    const memoryInjection = {
      listForInjection: vi.fn(async () => {
        throw new Error('memory db down');
      }),
    };
    const { harness } = buildHarness(memoryInjection);
    const context = await harness.buildContext(11, null, null);
    expect(context).toBeInstanceOf(AgentExecutionContext);
    expect(context.memories).toBeNull();
    expect(context.experiences).toEqual(['经验一']);
    expect(context.modelConfig?.modelId).toBe('flash-1');
  });

  it('skipsMemoryLookupWithoutInjectionDependency', async () => {
    const { harness, memoryInjection } = buildHarness(null);
    const context = await harness.buildContext(11, null, null);
    expect(context.memories).toBeNull();
    expect(memoryInjection).toBeNull();
  });

  it('resolvesMemoriesThroughSessionSnapshotWithRuntimeIdentity', async () => {
    const pinned = [{ scope: 'PROJECT', projectKey: 'mao', content: '快照里的记忆' }];
    const memoryInjection = { listForInjection: vi.fn(async () => [{ scope: 'USER', projectKey: null, content: '库里的新记忆' }]) };
    const memorySnapshot = { resolve: vi.fn(async () => pinned) };
    const { harness } = buildHarness(memoryInjection, memorySnapshot);

    const context = await harness.buildContext(11, null, null, false, 67);

    // 快照按「会话 + 运行身份」解析；命中快照时不再查库
    expect(memorySnapshot.resolve).toHaveBeenCalledWith(11, { userId: 67, projectKey: 'mao' }, expect.any(Function));
    expect(context.memories).toEqual(pinned);
    expect(memoryInjection.listForInjection).not.toHaveBeenCalled();
  });

  it('snapshotResolveFailureFallsBackToLiveLookup', async () => {
    const live = [{ scope: 'USER', projectKey: null, content: '实时查库记忆' }];
    const memoryInjection = { listForInjection: vi.fn(async () => live) };
    const memorySnapshot = { resolve: vi.fn(async () => { throw new Error('snapshot db down'); }) };
    const { harness } = buildHarness(memoryInjection, memorySnapshot);

    const context = await harness.buildContext(11, null, null);

    expect(memoryInjection.listForInjection).toHaveBeenCalledWith(7, 'mao', '/Users/me/mao');
    expect(context.memories).toEqual(live);
  });

  it('memoryInjectionDisabledShortCircuitsSnapshot', async () => {
    const disabledSession = { ...SESSION, memoryInjectionDisabled: 1 };
    const memorySnapshot = { resolve: vi.fn(async () => []) };
    const memoryInjection = { listForInjection: vi.fn(async () => []) };
    const { harness } = buildHarness(memoryInjection, memorySnapshot);
    // buildHarness 内 sessionMapper 固定返回 SESSION；覆写其返回值模拟关闭开关
    const mapper = (harness as unknown as { sessionMapper: { selectById: ReturnType<typeof vi.fn> } }).sessionMapper;
    mapper.selectById.mockImplementation(async () => disabledSession);

    const context = await harness.buildContext(11, null, null);

    expect(context.memories).toBeNull();
    expect(memorySnapshot.resolve).not.toHaveBeenCalled();
    expect(memoryInjection.listForInjection).not.toHaveBeenCalled();
  });

  it('loadsChannelGroupTitleIntoContext', async () => {
    const channelGroupTitle = { titleOf: vi.fn(async () => '飞书测试群') };
    const { harness } = buildHarness({ listForInjection: vi.fn(async () => []) }, null, channelGroupTitle);
    const context = await harness.buildContext(11, null, null);
    expect(channelGroupTitle.titleOf).toHaveBeenCalledWith('/Users/me/mao');
    expect(context.channelGroupTitle).toBe('飞书测试群');
  });

  it('channelGroupTitleLookupFailureDegradesToNull', async () => {
    const channelGroupTitle = { titleOf: vi.fn(async () => { throw new Error('lookup down'); }) };
    const { harness } = buildHarness({ listForInjection: vi.fn(async () => []) }, null, channelGroupTitle);
    const context = await harness.buildContext(11, null, null);
    expect(context.channelGroupTitle).toBeNull();
    expect(context.experiences).toEqual(['经验一']);
  });
});
