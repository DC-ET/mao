import { describe, expect, it, vi } from 'vitest';
import { SessionCompactionOrchestrator } from './session-compaction-orchestrator.js';
import { PersistedChatMessage } from './persisted-chat-message.js';
import { AgentExecutionContext } from './agent-execution-context.js';
import type { Message, SessionCompaction } from '../deps.js';

function record(boundary: number, count: number): SessionCompaction {
  return { id: 1, sessionId: 42, lastCompactedMsgId: boundary, compactCount: count, summaryText: 'old' };
}

function entityMessages(): Message[] {
  return [
    { id: 11, sessionId: 42, role: 'USER', content: 'a' },
    { id: 15, sessionId: 42, role: 'ASSISTANT', content: 'b', thinkingContent: 't' },
    { id: 20, sessionId: 42, role: 'ASSISTANT', content: 'c' },
    { id: 25, sessionId: 42, role: 'TOOL', content: 'after-new-boundary' },
  ];
}

function history(messages: Message[]) {
  return {
    snapshotMessageIds: messages.map((m) => m.id!),
    normalizedEntities: messages,
    persistedMessages: messages.map((m) => PersistedChatMessage.from(m.id!, m.content ?? '', { role: m.role!.toLowerCase(), content: m.content ?? '' })),
  };
}

function compactionResult() {
  return {
    summaryText: 'new-summary',
    expectedOldBoundary: 10,
    newLastCompactedMessageId: 20,
    boundaryContentSnapshot: 'c',
    compactedCount: 3,
    promptTokens: 100,
    cachedTokens: null,
    completionTokens: 50,
    summaryTokens: 30,
    savedTokens: 0,
    beforeRequestTokens: 900,
    durationMs: 5,
  };
}

function setup(deps: {
  loadValidatedCalls: Array<SessionCompaction | null>;
  histories: ReturnType<typeof history>[];
  persisted: boolean;
  compactResult: ReturnType<typeof compactionResult> | null;
  workspaceRulesSnapshot?: { invalidate: ReturnType<typeof vi.fn> } | null;
  memorySnapshot?: { invalidate: ReturnType<typeof vi.fn> } | null;
}) {
  const sessionCompactionService = {
    loadValidated: vi.fn(),
    boundaryOf: (r: SessionCompaction | null | undefined) => (r == null || r.lastCompactedMsgId == null ? 0 : Number(r.lastCompactedMsgId)),
    persist: vi.fn(async () => deps.persisted),
  };
  const sessionCompactionEventService = { record: vi.fn(async () => ({ id: 9 })) };
  const sessionHistoryLoader = {
    loadHistoryAfterBoundary: vi.fn(),
    applyHistory: vi.fn(),
  };
  const contextManager = { compactSession: vi.fn(async () => deps.compactResult) };
  const sessionService = { clearContextAnchor: vi.fn(async () => {}), updateContextTokens: vi.fn(async () => {}) };
  const activeContextCalculator = { estimateRequestTokens: vi.fn(() => 100) };
  const promptEngine = { buildRequest: vi.fn(async () => ({ messages: [] })) };
  const compactionArchiveService = { writeArchive: vi.fn() };
  const workspaceRulesSnapshot = deps.workspaceRulesSnapshot === undefined
    ? { invalidate: vi.fn(async () => {}) }
    : deps.workspaceRulesSnapshot;
  const memorySnapshot = deps.memorySnapshot === undefined
    ? { invalidate: vi.fn(async () => {}) }
    : deps.memorySnapshot;
  const orchestrator = new SessionCompactionOrchestrator(
    sessionCompactionService as never,
    sessionCompactionEventService as never,
    sessionHistoryLoader as never,
    contextManager as never,
    sessionService as never,
    activeContextCalculator as never,
    promptEngine as never,
    compactionArchiveService as never,
    null,
    workspaceRulesSnapshot as never,
    memorySnapshot as never,
  );
  sessionCompactionService.loadValidated.mockImplementation(async () => deps.loadValidatedCalls.shift() ?? null);
  sessionHistoryLoader.loadHistoryAfterBoundary.mockImplementation(async () => deps.histories.shift() ?? history([]));
  const context = new AgentExecutionContext();
  context.sessionId = 42;
  context.userId = 7;
  context.executionMode = 'CLOUD';
  const listener = { onCompactionEnd: vi.fn(), onCompactionPersisted: vi.fn(), onContextWindow: vi.fn() };
  return {
    orchestrator, context, listener, compactionArchiveService,
    sessionCompactionEventService, sessionHistoryLoader, workspaceRulesSnapshot, memorySnapshot,
  };
}

function runCompact(setupResult: ReturnType<typeof setup>) {
  return setupResult.orchestrator.compact(
    42,
    setupResult.context,
    { messages: [] },
    setupResult.listener as never,
    { enabled: true } as never,
    false,
    null,
    900,
  );
}

describe('SessionCompactionOrchestrator compaction archive', () => {
  it('writesArchiveWithDbSeqAndBoundaryRangeAfterAdvanced', async () => {
    const messages = entityMessages().filter((m) => m.id! <= 20);
    const s = setup({
      loadValidatedCalls: [record(10, 1), record(20, 2)],
      histories: [history(messages), history([])],
      persisted: true,
      compactResult: compactionResult(),
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(s.compactionArchiveService.writeArchive).toHaveBeenCalledOnce();
    const [mode, userId, sessionId, seq, archived] = s.compactionArchiveService.writeArchive.mock.calls[0];
    expect(mode).toBe('CLOUD');
    expect(userId).toBe(7);
    expect(sessionId).toBe(42);
    expect(seq).toBe(2);
    expect(archived.map((m: Message) => m.id)).toEqual([11, 15, 20]);
    // 归档必须先于 applyHistory：首次压缩时 hint 构建依赖归档目录已非空
    expect(s.compactionArchiveService.writeArchive.mock.invocationCallOrder[0])
      .toBeLessThan((s.sessionHistoryLoader.applyHistory as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]);
    expect(s.sessionCompactionEventService.record).toHaveBeenCalledOnce();
    expect(s.listener.onCompactionPersisted).toHaveBeenCalledOnce();
  });

  it('usesRecordBasedSeqForFirstCompactionWithoutPriorRecord', async () => {
    // 首次压缩：无既有记录 record=null，序号应为 1（而非依赖 latest 重载值）
    const messages = entityMessages().filter((m) => m.id! <= 20);
    const s = setup({
      loadValidatedCalls: [null, record(20, 1)],
      histories: [history(messages), history([])],
      persisted: true,
      compactResult: { ...compactionResult(), expectedOldBoundary: 0 },
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    const [, , , seq, archived] = s.compactionArchiveService.writeArchive.mock.calls[0];
    expect(seq).toBe(1);
    expect(archived.map((m: Message) => m.id)).toEqual([11, 15, 20]);
  });

  it('doesNotWriteArchiveWhenCasPersistFails', async () => {
    const s = setup({
      loadValidatedCalls: [record(10, 1), record(10, 1)],
      histories: [history(entityMessages()), history([])],
      persisted: false,
      compactResult: compactionResult(),
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(false);
    expect(s.compactionArchiveService.writeArchive).not.toHaveBeenCalled();
    expect(s.sessionCompactionEventService.record).not.toHaveBeenCalled();
    expect(s.listener.onCompactionEnd).toHaveBeenCalledWith('session', 0, 0, 5);
  });

  it('writesArchiveByPersistedEvenWhenAnotherThreadAdvancedBeyondCandidate', async () => {
    // 本线程 CAS 获胜（persisted=true）但他人随后推进到更大边界：advanced=false 不记事件，
    // 但本线程的压缩区间 (10,20] 已真实落库，归档仍须写入（判据=persisted，避免区间缺口）。
    // 他人线程基于 record(20,2) 推进 20→30，落库后 count=3
    const s = setup({
      loadValidatedCalls: [record(10, 1), record(30, 3)],
      histories: [history(entityMessages()), history([])],
      persisted: true,
      compactResult: compactionResult(),
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(false);
    expect(s.compactionArchiveService.writeArchive).toHaveBeenCalledOnce();
    const [mode, userId, sessionId, seq, archived] = s.compactionArchiveService.writeArchive.mock.calls[0];
    expect(mode).toBe('CLOUD');
    expect(seq).toBe(2);
    expect(archived.map((m: Message) => m.id)).toEqual([11, 15, 20]);
    expect(s.sessionCompactionEventService.record).not.toHaveBeenCalled();
  });
});

describe('SessionCompactionOrchestrator workspace rules invalidation', () => {
  function base(persisted: boolean) {
    return {
      loadValidatedCalls: [record(10, 1), record(20, 2)] as Array<SessionCompaction | null>,
      histories: [history(entityMessages()), history([])] as ReturnType<typeof history>[],
      persisted,
      compactResult: compactionResult(),
    };
  }

  it('压缩提交成功后解冻工作区规则快照', async () => {
    const s = setup(base(true));
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(s.workspaceRulesSnapshot.invalidate).toHaveBeenCalledOnce();
    expect(s.workspaceRulesSnapshot.invalidate).toHaveBeenCalledWith(42);
    // 失效只发生在压缩请求发出之后，不污染本次 afterRequest 的 token 估算
    expect(s.compactionArchiveService.writeArchive).toHaveBeenCalledOnce();
  });

  it('CAS 冲突（persisted=false）不解冻，避免白刷一次前缀', async () => {
    const s = setup(base(false));
    await runCompact(s);
    expect(s.workspaceRulesSnapshot.invalidate).not.toHaveBeenCalled();
  });

  it('未注入快照服务时不影响压缩', async () => {
    const s = setup({ ...base(true), workspaceRulesSnapshot: null });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
  });

  it('解冻失败不外抛：已成功的压缩不能被伪装成 CompactionStateReloadException', async () => {
    const invalidate = vi.fn(async () => {
      throw new Error('db down');
    });
    const s = setup({ ...base(true), workspaceRulesSnapshot: { invalidate } });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(invalidate).toHaveBeenCalledOnce();
    // 压缩事件照常记录，说明 compact() 正常走完而非被外层 catch 改写
    expect(s.sessionCompactionEventService.record).toHaveBeenCalledOnce();
    expect(s.listener.onCompactionPersisted).toHaveBeenCalledOnce();
  });
  it('压缩提交成功后解冻长期记忆快照', async () => {
    const s = setup(base(true));
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(s.memorySnapshot.invalidate).toHaveBeenCalledOnce();
    expect(s.memorySnapshot.invalidate).toHaveBeenCalledWith(42);
  });

  it('CAS 冲突（persisted=false）不解冻记忆快照', async () => {
    const s = setup(base(false));
    await runCompact(s);
    expect(s.memorySnapshot.invalidate).not.toHaveBeenCalled();
  });

  it('未注入记忆快照服务时不影响压缩', async () => {
    const s = setup({ ...base(true), memorySnapshot: null });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
  });

  it('记忆快照解冻失败不外抛，压缩照常完成', async () => {
    const invalidate = vi.fn(async () => {
      throw new Error('db down');
    });
    const s = setup({ ...base(true), memorySnapshot: { invalidate } });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(invalidate).toHaveBeenCalledOnce();
    expect(s.sessionCompactionEventService.record).toHaveBeenCalledOnce();
  });
});

describe('SessionCompactionOrchestrator 边界实时锚点', () => {
  it('边界是 TOOL 行时 onCompactionPersisted 携带 tool_call_id', async () => {
    const messages = entityMessages().filter((m) => m.id! <= 25).map((m) =>
      m.id === 25 ? { ...m, toolCallId: 'tc-9' } : m);
    const s = setup({
      loadValidatedCalls: [record(10, 1), record(25, 2)],
      histories: [history(messages), history([])],
      persisted: true,
      compactResult: { ...compactionResult(), newLastCompactedMessageId: 25 },
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(s.listener.onCompactionPersisted).toHaveBeenCalledOnce();
    // 第 9 参：实时锚点 toolCallId（执行中气泡没有落库 id，分隔线靠它认领）
    expect(s.listener.onCompactionPersisted.mock.calls[0][8]).toBe('tc-9');
  });

  it('边界是 ASSISTANT 时取最后一个工具调用 id', async () => {
    const messages = entityMessages().filter((m) => m.id! <= 20).map((m) =>
      m.id === 20
        ? { ...m, toolCalls: JSON.stringify([
            { id: 'call-1', function: { name: 'a', arguments: '{}' } },
            { id: 'call-2', function: { name: 'b', arguments: '{}' } },
          ]) }
        : m);
    const s = setup({
      loadValidatedCalls: [record(10, 1), record(20, 2)],
      histories: [history(messages), history([])],
      persisted: true,
      compactResult: compactionResult(),
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(s.listener.onCompactionPersisted.mock.calls[0][8]).toBe('call-2');
  });

  it('边界是 USER 时锚点为 null', async () => {
    const s = setup({
      loadValidatedCalls: [record(10, 1), record(11, 2)],
      histories: [history(entityMessages().filter((m) => m.id! <= 20)), history([])],
      persisted: true,
      compactResult: { ...compactionResult(), newLastCompactedMessageId: 11 },
    });
    const advanced = await runCompact(s);
    expect(advanced).toBe(true);
    expect(s.listener.onCompactionPersisted.mock.calls[0][8]).toBeNull();
  });
});
