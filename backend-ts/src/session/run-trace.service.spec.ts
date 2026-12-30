import { describe, expect, it, vi } from 'vitest';
import { RunTraceService } from './run-trace.service.js';
import type { MessageRepository } from './session.repository.js';
import type { LlmCallRepository, LlmCallRow } from '../usage/llm-call.repository.js';
import type { SessionActivityRepository } from './activity.repository.js';
import type { SessionCompactionEventRepository } from './session-compaction.repository.js';
import type { Message, SessionActivity, SessionCompactionEvent } from './types.js';

interface Stamp {
  id: number;
  createdAt: string;
  updatedAt: string;
}

interface Fixture {
  messages: Array<Message & { id: number }>;
  calls: Array<LlmCallRow & { id: number }>;
  activities: Array<SessionActivity & { id: number }>;
  events: SessionCompactionEvent[];
}

function user(id: number, createdAt: string, content = `u${id}`, updatedAt?: string): Message & { id: number } {
  return { id, sessionId: 1, role: 'USER', content, createdAt, updatedAt: updatedAt ?? createdAt };
}

function assistant(id: number, createdAt: string, toolCalls: Array<{ id: string; name: string; args?: string }>): Message & { id: number } {
  return {
    id,
    sessionId: 1,
    role: 'ASSISTANT',
    content: toolCalls.length === 0 ? 'done' : null,
    createdAt,
    updatedAt: createdAt,
    toolCalls: JSON.stringify(toolCalls.map((tc) => ({ id: tc.id, function: { name: tc.name, arguments: tc.args ?? '{}' } }))),
  };
}

function toolMessage(id: number, createdAt: string, toolCallId: string, content: string, metadata?: string): Message & { id: number } {
  return { id, sessionId: 1, role: 'TOOL', content, toolCallId, metadata, createdAt, updatedAt: createdAt };
}

function call(id: number, over: Partial<LlmCallRow> = {}): LlmCallRow & { id: number } {
  return {
    id,
    sessionId: 1,
    scene: 'agent',
    modelName: 'gpt',
    promptTokens: 100,
    completionTokens: 50,
    cachedTokens: 10,
    cacheCreationTokens: 0,
    totalTokens: 160,
    costMicros: 1000,
    success: 1,
    durationMs: 1000,
    retryCount: 0,
    firstTokenMs: 100,
    createdAt: '2026-10-09 10:00:00',
    ...over,
  };
}

function activity(id: number, over: Partial<SessionActivity> = {}): SessionActivity & { id: number } {
  return {
    id,
    sessionId: 1,
    type: 'RUN',
    target: 'ls',
    summary: '执行 ls',
    detailJson: JSON.stringify({ toolCallId: `tc${id}` }),
    status: 'SUCCESS',
    durationMs: 500,
    createdAt: '2026-10-09 10:00:01',
    ...over,
  };
}

function makeService(fixture: Fixture) {
  const userStamps = fixture.messages
    .filter((m) => m.role === 'USER')
    .map((m) => ({ id: m.id, createdAt: m.createdAt ?? null, updatedAt: m.updatedAt ?? null }))
    .sort((a, b) => a.id - b.id);
  const sessionDeclaredIds = new Set<string>();
  for (const m of fixture.messages) {
    if (m.role !== 'ASSISTANT' || m.toolCalls == null || m.deleted === 1) continue;
    try {
      const parsed = JSON.parse(m.toolCalls) as Array<{ id?: unknown }>;
      for (const entry of parsed) {
        if (typeof entry?.id === 'string' && entry.id !== '') sessionDeclaredIds.add(entry.id);
      }
    } catch { /* invalid fixture toolCalls ignored */ }
  }
  const messageRepo = {
    findById: vi.fn(async (id: number) => {
      const row = fixture.messages.find((m) => m.id === id && m.deleted !== 1);
      return row ?? null;
    }),
    selectUserStarts: vi.fn(async (_sid: number, beforeId: number | null, limit: number) => {
      const rows = fixture.messages
        .filter((m) => m.role === 'USER' && (beforeId == null || m.id < beforeId))
        .sort((a, b) => b.id - a.id)
        .slice(0, limit);
      return rows;
    }),
    // 与 SQL 同口径过滤 deleted：软删消息不进 run，编辑重发被截断的旧消息同理
    selectRange: vi.fn(async (_sid: number, startId: number, beforeId: number | null) => {
      return fixture.messages
        .filter((m) => m.deleted !== 1 && m.id >= startId && (beforeId == null || m.id < beforeId))
        .sort((a, b) => a.id - b.id);
    }),
    selectFirstUserStamp: vi.fn(async () => userStamps[0] ?? null),
    selectNextUserStamp: vi.fn(async (_sid: number, afterId: number) =>
      userStamps.find((stamp) => stamp.id > afterId) ?? null),
    // 只对候选未匹配 id 精确回查会话现存助手消息声明。软删声明不进索引（与 SQL 同口径）。
    selectDeclaredToolCallIds: vi.fn(async (_sid: number, ids: string[]) =>
      ids.filter((id) => sessionDeclaredIds.has(id))),
  } as unknown as MessageRepository;
  const llmCallRepo = {
    selectBySessionWindow: vi.fn(async (_sid: number, startAt: string | null, endAt: string | null) => {
      return fixture.calls
        .filter((c) => (startAt == null || (c.createdAt ?? '') >= startAt) && (endAt == null || (c.createdAt ?? '') < endAt))
        .sort((a, b) => ((a.createdAt ?? '') < (b.createdAt ?? '') ? -1 : (a.createdAt ?? '') > (b.createdAt ?? '') ? 1 : a.id - b.id));
    }),
  } as unknown as LlmCallRepository;
  const activityToolCallId = (item: SessionActivity): string | null => {
    if (item.detailJson == null) return null;
    try {
      const value = (JSON.parse(item.detailJson) as { toolCallId?: unknown }).toolCallId;
      return typeof value === 'string' && value !== '' ? value : null;
    } catch {
      return null;
    }
  };
  const activityRepo = {
    selectBySessionWindow: vi.fn(async (_sid: number, startAt: string | null, endAt: string | null) =>
      fixture.activities
        .filter((a) => (startAt == null || (a.createdAt != null && a.createdAt >= startAt))
          && (endAt == null || (a.createdAt != null && a.createdAt < endAt)))
        .sort((a, b) => a.id - b.id)),
    selectBySessionAndToolCallIds: vi.fn(async (_sid: number, ids: string[]) => {
      const wanted = new Set(ids);
      return fixture.activities
        .filter((a) => {
          const callId = activityToolCallId(a);
          return callId != null && wanted.has(callId);
        })
        .sort((a, b) => a.id - b.id);
    }),
  } as unknown as SessionActivityRepository;
  const compactionEventRepo = {
    selectBySessionId: vi.fn(async () => fixture.events),
  } as unknown as SessionCompactionEventRepository;
  return new RunTraceService(messageRepo, llmCallRepo, activityRepo, compactionEventRepo);
}
const QUERY = {
  beforeRunId: null,
  limit: 5,
  slowMs: 60_000,
  expensiveCost: 0.5,
  expensiveCostMicros: 500_000,
};

describe('RunTraceService', () => {
  it('groups parallel tools of one assistant message into the same round', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '查一下'),
        assistant(2, '2026-10-09 10:00:05', [
          { id: 'tc1', name: 'read_file', args: '{"path":"a.ts"}' },
          { id: 'tc2', name: 'read_file', args: '{"path":"b.ts"}' },
        ]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"content":"a"}'),
        toolMessage(4, '2026-10-09 10:00:06', 'tc2', '{"content":"b"}'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02', durationMs: 2000 })],
      activities: [activity(1, { type: 'READ', target: 'a.ts', detailJson: JSON.stringify({ toolCallId: 'tc1' }), durationMs: 400, createdAt: '2026-10-09 10:00:06' }), activity(2, { type: 'READ', target: 'b.ts', detailJson: JSON.stringify({ toolCallId: 'tc2' }), durationMs: 600, createdAt: '2026-10-09 10:00:06' })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs).toHaveLength(1);
    const run = page.runs[0];
    expect(run.runId).toBe(1);
    expect(run.segments).toHaveLength(1);
    expect(run.segments[0].kind).toBe('current');
    expect(run.segments[0].rounds).toHaveLength(1);
    const round = run.segments[0].rounds[0];
    expect(round.tools.map((t) => t.toolCallId)).toEqual(['tc1', 'tc2']);
    expect(round.tools[0].name).toBe('read_file');
    expect(round.tools[0].target).toBe('a.ts');
    expect(round.tools[0].durationMs).toBe(400);
    expect(run.segments[0].unplacedTools).toHaveLength(0);
    // 墙钟 = 最晚结束 − 最早起点（10:00:06 − (10:00:02 − 2s)）
    expect(run.totals.wallClockMs).toBe(6000);
    expect(run.totals.toolSuccess).toBe(2);
    expect(run.totals.toolError).toBe(0);
  });

  it('attributes late-inserted activity to the original run by tool_call_id', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '第一轮'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}'),
        user(4, '2026-10-09 10:00:30', '第二轮'),
        assistant(5, '2026-10-09 10:00:35', [{ id: 'tc2', name: 'shell', args: '{"command":"pwd"}' }]),
        toolMessage(6, '2026-10-09 10:00:36', 'tc2', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02' }),
        call(2, { createdAt: '2026-10-09 10:00:32' }),
      ],
      // tc1 的活动异步晚插入：created_at 落入下一条用户消息之后
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:00:31' }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc2' }), createdAt: '2026-10-09 10:00:36' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs.map((r) => r.runId)).toEqual([4, 1]);
    const first = page.runs[1];
    expect(first.segments[0].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(first.segments[0].unplacedTools).toHaveLength(0);
    const second = page.runs[0];
    expect(second.segments[0].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc2']);
    expect(second.segments[0].unplacedTools).toHaveLength(0);
  });

  it('keeps a late-inserted activity out of the page whose time window it lands in', async () => {
    // tc1 归属的 run 在第二页，但活动异步晚插入，created_at 落进第一页新 run 的时间窗。
    // 归属以 tool_call_id 对准的消息为准：第一页不按时间窗改挂（否则同一行活动两页各出现
    // 一次、toolSuccess/toolError 跨页重复计数），第二页才按消息正确归属。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '第一轮'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}'),
        user(5, '2026-10-09 10:05:00', '第二轮'),
        assistant(6, '2026-10-09 10:05:05', []),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:04' }),
        call(2, { id: 2, createdAt: '2026-10-09 10:05:06' }),
      ],
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:05:07' }),
      ],
      events: [],
    });
    const page1 = await service.buildTrace(1, { ...QUERY, limit: 1 });
    expect(page1.runs.map((r) => r.runId)).toEqual([5]);
    // 第一页的 run 不出现 tc1，也不把它计入成败
    expect(page1.runs[0].segments.flatMap((s) => s.rounds.flatMap((r) => r.tools))).toHaveLength(0);
    expect(page1.runs[0].segments.flatMap((s) => s.unplacedTools)).toHaveLength(0);
    expect(page1.runs[0].totals.toolSuccess + page1.runs[0].totals.toolError).toBe(0);

    // 翻到归属页：按消息归到第一轮
    const page2 = await service.buildTrace(1, { ...QUERY, limit: 1, beforeRunId: 5 });
    expect(page2.runs.map((r) => r.runId)).toEqual([1]);
    expect(page2.runs[0].segments[0].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(page2.runs[0].totals.toolSuccess).toBe(1);
  });

  it('still routes activities of soft-deleted declaring messages through the time window', async () => {
    // 编辑重发后旧助手消息被逻辑删除：tool_call_id 在全会话索引里不存在，跨页守卫不生效，
    // 活动仍按 created_at < updated_at 进 before_edit.unplacedTools（编辑前的历史工具）。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '改需求', '2026-10-09 10:02:00'),
        { ...assistant(2, '2026-10-09 10:00:05', [{ id: 'old-tc', name: 'shell', args: '{"command":"ls"}' }]), deleted: 1 },
        assistant(7, '2026-10-09 10:02:05', [{ id: 'tc2', name: 'shell', args: '{"command":"pwd"}' }]),
        toolMessage(8, '2026-10-09 10:02:06', 'tc2', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02' }),
        call(2, { id: 2, createdAt: '2026-10-09 10:02:04' }),
      ],
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'old-tc' }), createdAt: '2026-10-09 10:00:30', summary: '执行旧命令', type: 'RUN' }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc2' }), createdAt: '2026-10-09 10:02:06' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs.map((r) => r.runId)).toEqual([1]);
    const segments = page.runs[0].segments;
    expect(segments.map((s) => s.kind)).toEqual(['before_edit', 'current']);
    // 声明消息已软删 → 不进全会话索引 → 不被跨页守卫拦掉，按编辑切点归 before_edit
    expect(segments[0].unplacedTools.map((t) => t.toolCallId)).toEqual(['old-tc']);
    // 现存的 tc2 仍按消息归到当前段的轮上
    expect(segments[1].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc2']);
  });

  it('leaves tool groups in unplacedTools when same-second candidates are ambiguous', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '开始'),
        // 空响应重试：同一秒两条 agent 调用，助手消息晚于它们
        assistant(2, '2026-10-09 10:00:09', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:10', 'tc1', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:03' }),
        call(2, { createdAt: '2026-10-09 10:00:03' }),
      ],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }) })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments[0].rounds).toHaveLength(2);
    expect(run.segments[0].rounds[0].tools).toHaveLength(0);
    expect(run.segments[0].rounds[1].tools).toHaveLength(0);
    expect(run.segments[0].unplacedTools.map((t) => t.toolCallId)).toEqual(['tc1']);
    // 未挂到轮的活动仍计入工具成败
    expect(run.totals.toolSuccess).toBe(1);
  });

  it('resolves same-second tool rounds by millisecond precision (V142 DATETIME(3))', async () => {
    // V142 之后 llm_call / message 的 created_at 都是 DATETIME(3)。同一秒内的两条
    // agent 调用现在带毫秒可区分：工具组挂到毫秒上不晚于助手消息的那一条，
    // 不再因为「同秒多候选」而整体留 unplacedTools。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00.000', '连跑'),
        assistant(2, '2026-10-09 10:00:08.450', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:08.500', 'tc1', '{"ok":true}'),
        assistant(4, '2026-10-09 10:00:08.900', [{ id: 'tc2', name: 'shell', args: '{"command":"pwd"}' }]),
        toolMessage(5, '2026-10-09 10:00:08.950', 'tc2', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:08.200' }),
        call(2, { createdAt: '2026-10-09 10:00:08.700' }),
      ],
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:00:08.500' }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc2' }), createdAt: '2026-10-09 10:00:08.950' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds).toHaveLength(2);
    // 毫秒可区分后两条工具组各归其轮，无未挂到轮
    expect(rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(rounds[1].tools.map((t) => t.toolCallId)).toEqual(['tc2']);
    expect(page.runs[0].segments[0].unplacedTools).toHaveLength(0);
    expect(page.runs[0].totals.toolSuccess).toBe(2);
  });

  it('still refuses to guess when millisecond timestamps are exactly equal', async () => {
    // 极端情形：毫秒也完全相同（时钟回拨 / 同批重试）时依然不猜，保守口径不变。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00.000', '跑'),
        assistant(2, '2026-10-09 10:00:08.500', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:08.600', 'tc1', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:08.500' }),
        call(2, { createdAt: '2026-10-09 10:00:08.500' }),
      ],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }) })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments[0].rounds).toHaveLength(2);
    expect(run.segments[0].rounds.flatMap((r) => r.tools)).toHaveLength(0);
    expect(run.segments[0].unplacedTools.map((t) => t.toolCallId)).toEqual(['tc1']);
    // 未挂到轮仍计入成败
    expect(run.totals.toolSuccess).toBe(1);
  });

  it('mixes millisecond new rows with legacy second-precision rows', async () => {
    // 升级后同一会话里新旧行并存：历史行（秒）补 .000，新行带真实毫秒，
    // 字典序比较继续成立，历史工具组仍按秒级候选挂上。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '混跑'),
        // 升级前写入的助手消息：秒级
        assistant(2, '2026-10-09 10:00:08', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:08', 'tc1', '{"ok":true}'),
        // 升级后写入的助手消息：毫秒
        assistant(4, '2026-10-09 10:00:20.300', [{ id: 'tc2', name: 'shell', args: '{"command":"pwd"}' }]),
        toolMessage(5, '2026-10-09 10:00:20.400', 'tc2', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:08' }),
        call(2, { createdAt: '2026-10-09 10:00:20.100' }),
      ],
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:00:08' }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc2' }), createdAt: '2026-10-09 10:00:20.400' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds).toHaveLength(2);
    expect(rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(rounds[1].tools.map((t) => t.toolCallId)).toEqual(['tc2']);
    expect(page.runs[0].segments[0].unplacedTools).toHaveLength(0);
  });

  it('splits the before_edit boundary with millisecond precision', async () => {
    // updated_at 也是 DATETIME(3)：编辑与重发落在同一秒时，毫秒切点能把重发的调用
    // 正确留在「当前」段，不会因为秒级相等被误划进「编辑前」。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00.000', '改需求', '2026-10-09 10:00:30.400'),
        assistant(2, '2026-10-09 10:00:30.600', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:30.700', 'tc1', '{"ok":true}'),
      ],
      calls: [
        // 编辑前的调用：毫秒早于 updated_at
        call(1, { createdAt: '2026-10-09 10:00:30.100' }),
        // 重发后的调用：同一秒但毫秒晚于 updated_at → 必须留在 current
        call(2, { createdAt: '2026-10-09 10:00:30.500' }),
      ],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:00:30.700' })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments).toHaveLength(2);
    expect(run.segments[0].kind).toBe('before_edit');
    expect(run.segments[0].rounds.map((r) => r.createdAt)).toEqual(['2026-10-09 10:00:30.100']);
    expect(run.segments[1].kind).toBe('current');
    expect(run.segments[1].rounds.map((r) => r.createdAt)).toEqual(['2026-10-09 10:00:30.500']);
    // 对得上现存消息的工具永远归当前段
    expect(run.segments[1].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(run.segments[1].unplacedTools).toHaveLength(0);
  });

  it('computes wall clock from millisecond timestamps without second-level rounding', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00.000', '跑')],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02.250', durationMs: 2000 }),
        call(2, { id: 2, createdAt: '2026-10-09 10:00:08.750', durationMs: 1000 }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    // 最早起点 10:00:00.250，最晚结束 10:00:08.750 → 8500ms
    expect(page.runs[0].totals.wallClockMs).toBe(8500);
  });

  it('places a tool group by the only same-second call', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '看一下'),
        assistant(2, '2026-10-09 10:00:08', [{ id: 'tc1', name: 'read_file', args: '{"path":"a.ts"}' }]),
        toolMessage(3, '2026-10-09 10:00:08', 'tc1', '{"content":"a"}'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:08', durationMs: 6000 })],
      activities: [activity(1, { type: 'READ', target: 'a.ts', detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:00:08' })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments[0].rounds).toHaveLength(1);
    expect(run.segments[0].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(run.segments[0].unplacedTools).toHaveLength(0);
    expect(run.totals.toolSuccess).toBe(1);
  });

  it('does not attach a tool group to a call from a later second', async () => {
    // 放宽只到同秒：晚于助手消息落库时刻的调用不是这轮的输出，必须排除
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '跑'),
        assistant(2, '2026-10-09 10:00:08', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:09', 'tc1', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:05' }),
        // 下一条用户消息后的新 run 调用：不能反过来挂到本 run 的工具组上
        call(2, { createdAt: '2026-10-09 10:00:09' }),
      ],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }) })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments[0].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    // 同秒有两条候选（10:00:08 的调用与 10:00:09 的不算同秒，这里只验晚于的不入选）
    expect(run.segments[0].unplacedTools).toHaveLength(0);
  });

  it('keeps claiming rounds in order across same-second tool rounds', async () => {
    // 两条同秒 agent 调用：每条助手消息都看到「同秒有两条未占用候选」→ 歧义不猜。
    // 这正是保守口径要的结果：宁可留 unplacedTools，也不把 tc1/tc2 猜错到另一条轮上。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '连跑'),
        assistant(2, '2026-10-09 10:00:08', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:08', 'tc1', '{"ok":true}'),
        assistant(4, '2026-10-09 10:00:08', [{ id: 'tc2', name: 'shell', args: '{"command":"pwd"}' }]),
        toolMessage(5, '2026-10-09 10:00:08', 'tc2', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:08' }),
        call(2, { createdAt: '2026-10-09 10:00:08' }),
      ],
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }) }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc2' }) }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds).toHaveLength(2);
    // 同秒多候选 → 两条轮都不挂工具，工具组整体留 unplacedTools，成败照常计数
    expect(rounds.flatMap((r) => r.tools)).toHaveLength(0);
    expect(page.runs[0].segments[0].unplacedTools.map((t) => t.toolCallId)).toEqual(['tc1', 'tc2']);
    expect(page.runs[0].totals.toolSuccess).toBe(2);
  });

  it('claims distinct rounds in order when each second has a single candidate', async () => {
    // 对照上一条：两条调用错开秒级时，每条助手消息同秒只有一条候选，
    // 各自挂到对应轮上，且后一条不得重复占用前一条已被领走的调用。
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '连跑'),
        assistant(2, '2026-10-09 10:00:08', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:09', 'tc1', '{"ok":true}'),
        assistant(4, '2026-10-09 10:00:14', [{ id: 'tc2', name: 'shell', args: '{"command":"pwd"}' }]),
        toolMessage(5, '2026-10-09 10:00:15', 'tc2', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:08' }),
        call(2, { createdAt: '2026-10-09 10:00:14' }),
      ],
      activities: [
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:00:09' }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc2' }), createdAt: '2026-10-09 10:00:15' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds).toHaveLength(2);
    expect(rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
    expect(rounds[1].tools.map((t) => t.toolCallId)).toEqual(['tc2']);
    expect(page.runs[0].segments[0].unplacedTools).toHaveLength(0);
  });

  it('marks Cancelled by user rounds as interrupted and not failed', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '跑')],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02', success: 0, errorMessage: 'Cancelled by user' }),
        call(2, { createdAt: '2026-10-09 10:00:10', success: 0, errorMessage: 'boom' }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds).toHaveLength(2);
    expect(rounds[0].interrupted).toBe(true);
    expect(rounds[0].success).toBe(false);
    expect(rounds[1].interrupted).toBe(false);
    expect(rounds[1].errorMessage).toBe('boom');
  });

  it('keeps empty-response retries as consecutive successful rounds without retry badge', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '在吗')],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02', retryCount: 0 }),
        call(2, { createdAt: '2026-10-09 10:00:12', retryCount: 0 }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds.map((r) => r.seq)).toEqual([1, 2]);
    expect(rounds.every((r) => r.success && r.retryCount === 0 && !r.interrupted)).toBe(true);
  });

  it('keeps side scene calls out of seq but inside run totals', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [
        call(1, { id: 1, scene: 'agent', createdAt: '2026-10-09 10:00:02', costMicros: 1000 }),
        call(2, { id: 2, scene: 'compaction', createdAt: '2026-10-09 10:00:20', promptTokens: 900, completionTokens: 100, cachedTokens: 0, cacheCreationTokens: 0, costMicros: 500, durationMs: 3000 }),
        call(3, { id: 3, scene: 'session_title', createdAt: '2026-10-09 10:00:25', promptTokens: 20, completionTokens: 5, cachedTokens: 0, cacheCreationTokens: 0, costMicros: 10 }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments[0].rounds).toHaveLength(1);
    expect(run.sideCalls.map((s) => s.scene)).toEqual(['compaction', 'session_title']);
    expect(run.totals.promptTokens).toBe(1020);
    expect(run.totals.completionTokens).toBe(155);
    expect(run.totals.costMicros).toBe(1510);
    // 墙钟含旁路调用：10:00:25 − (10:00:02 − 1s)
    expect(run.totals.wallClockMs).toBe(24000);
  });

  it('nulls run cost when any call in the window is unpriced', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02', costMicros: 1000 }),
        call(2, { id: 2, scene: 'compaction', createdAt: '2026-10-09 10:00:20', costMicros: null }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].totals.costMicros).toBeNull();
    expect(page.runs[0].sideCalls[0].costMicros).toBeNull();
  });

  it('splits before_edit segment by anchor updated_at', async () => {
    const service = makeService({
      messages: [
        // 编辑过一次：updated_at 之后的调用归 current，之前的归 before_edit
        user(1, '2026-10-09 10:00:00', '改需求', '2026-10-09 10:01:00'),
        assistant(2, '2026-10-09 10:01:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:01:06', 'tc1', '{"ok":true}'),
      ],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02' }),
        call(2, { id: 2, createdAt: '2026-10-09 10:01:02' }),
      ],
      activities: [
        // 编辑前被截断的旧工具：tool_call_id 对不上任何现存消息
        activity(1, { detailJson: JSON.stringify({ toolCallId: 'old-tc' }), createdAt: '2026-10-09 10:00:30', summary: '执行旧命令', type: 'RUN' }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-09 10:01:06' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments).toHaveLength(2);
    expect(run.segments[0].kind).toBe('before_edit');
    expect(run.segments[0].rounds).toHaveLength(1);
    expect(run.segments[0].unplacedTools.map((t) => t.toolCallId)).toEqual(['old-tc']);
    expect(run.segments[1].kind).toBe('current');
    expect(run.segments[1].rounds).toHaveLength(1);
    // 对得上现存消息的工具永远归当前段
    expect(run.segments[1].rounds[0].tools.map((t) => t.toolCallId)).toEqual(['tc1']);
  });

  it('does not fabricate an empty before_edit segment when never edited', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].segments).toHaveLength(1);
    expect(page.runs[0].segments[0].kind).toBe('current');
  });

  it('keeps a cancelled run in the current segment when the anchor USER message was never edited', async () => {
    // 取消命中工具阶段时助手消息未落库，最后一条就是锚点 USER 消息；
    // markLastMessageFinished 跳过 USER（updated_at 仅编辑时填充），锚点时间戳不变，
    // 这一轮必须留在「当前」段，不能被误判成编辑重发。
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '跑个长命令')],
      calls: [call(1, { createdAt: '2026-10-09 10:00:30', durationMs: 5000 })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.segments).toHaveLength(1);
    expect(run.segments[0].kind).toBe('current');
    expect(run.segments[0].rounds).toHaveLength(1);
    expect(run.segments[0].rounds[0].createdAt).toBe('2026-10-09 10:00:30');
  });

  it('attaches compaction marker by boundary_msg_id only', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '第一轮'),
        assistant(2, '2026-10-09 10:00:05', []),
        user(3, '2026-10-09 10:01:00', '第二轮'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' }), call(2, { id: 2, createdAt: '2026-10-09 10:01:02' })],
      activities: [],
      events: [
        { id: 1, sessionId: 1, triggerMode: 'mid_loop', prevBoundaryMsgId: 0, boundaryMsgId: 2, compactedMessageCount: 8, summaryTokens: 100, savedTokens: 2000, durationMs: 1500 },
        { id: 2, sessionId: 1, triggerMode: 'manual', prevBoundaryMsgId: 2, boundaryMsgId: 3, compactedMessageCount: 3, summaryTokens: 50, savedTokens: 800, durationMs: 900 },
      ],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs.map((r) => r.runId)).toEqual([3, 1]);
    expect(page.runs[1].markers).toEqual([{ kind: 'compaction', atMessageId: 2, detail: 'mid_loop · 压缩 8 条消息 · 节省 2000 tokens' }]);
    expect(page.runs[0].markers).toEqual([{ kind: 'compaction', atMessageId: 3, detail: 'manual · 压缩 3 条消息 · 节省 800 tokens' }]);
  });

  it('collects subagent links from delegate results including failures', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '派个活'),
        assistant(2, '2026-10-09 10:00:05', [
          { id: 'tc1', name: 'delegate', args: '{"agent_type":"reviewer","task":"审查 diff"}' },
          { id: 'tc2', name: 'delegate_followup', args: '{"child_session_id":88,"task":"继续核查"}' },
          { id: 'tc3', name: 'shell', args: '{"command":"ls"}' },
        ]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', JSON.stringify({ success: true, child_session_id: 42 })),
        toolMessage(4, '2026-10-09 10:00:06', 'tc2', JSON.stringify({ error: 'x', child_session_id: 88 })),
        toolMessage(5, '2026-10-09 10:00:06', 'tc3', '{"ok":true}'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].subagentLinks).toEqual([
      { sessionId: 42, title: '审查 diff' },
      { sessionId: 88, title: '继续核查' },
    ]);
  });

  it('omits subagent link when result has no child_session_id', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '派个活'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'delegate', args: '{"task":"x"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', 'not-json'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].subagentLinks).toEqual([]);
  });

  it('puts pre-first-user-message calls into unattributed on the first page only', async () => {
    const service = makeService({
      messages: [user(5, '2026-10-09 10:00:00', '第一条')],
      calls: [
        call(1, { scene: 'session_title', createdAt: '2026-10-09 09:00:00', costMicros: 5 }),
        call(2, { createdAt: '2026-10-09 09:30:00' }),
        call(3, { id: 3, createdAt: '2026-10-09 10:00:02' }),
      ],
      activities: [
        activity(1, { createdAt: '2026-10-09 09:10:00', detailJson: null, summary: '早于会话的活动' }),
        activity(2, { createdAt: '2026-10-09 10:00:03', detailJson: null, summary: 'run 内活动' }),
      ],
      events: [],
    });
    const first = await service.buildTrace(1, QUERY);
    expect(first.unattributed).not.toBeNull();
    expect(first.unattributed!.rounds).toHaveLength(2);
    expect(first.unattributed!.rounds.map((r) => r.scene)).toEqual(['session_title', 'agent']);
    expect(first.unattributed!.tools.map((t) => t.name)).toEqual(['早于会话的活动']);
    expect(first.unattributed!.startedAt).toBe('2026-10-09T09:00');
    expect(first.unattributed!.endedAt).toBe('2026-10-09T09:30');
    // 最后一条用户消息之后的调用属于该 run，不是未归属
    expect(first.runs[0].segments[0].rounds).toHaveLength(1);
    expect(first.runs[0].segments[0].unplacedTools.map((t) => t.name)).toEqual(['run 内活动']);

    const second = await service.buildTrace(1, { ...QUERY, beforeRunId: 5 });
    expect(second.unattributed).toBeNull();
    expect(second.runs).toEqual([]);
    expect(second.hasMore).toBe(false);
  });

  it('returns null unattributed for sessions without stray calls', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.unattributed).toBeNull();
  });

  it('treats everything as unattributed when the session has no user message', async () => {
    const service = makeService({
      messages: [],
      calls: [call(1, { createdAt: '2026-10-09 09:00:00' })],
      activities: [activity(1, { createdAt: '2026-10-09 09:00:05', detailJson: null })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs).toEqual([]);
    expect(page.unattributed?.rounds).toHaveLength(1);
    expect(page.unattributed?.tools).toHaveLength(1);
  });

  it('pages runs without overlap and reports hasMore per page', async () => {
    const messages: Array<Message & { id: number }> = [];
    const calls: Array<LlmCallRow & { id: number }> = [];
    for (let i = 1; i <= 7; i++) {
      const id = i * 10;
      messages.push(user(id, `2026-10-09 10:0${i}:00`, `第${i}条`));
      calls.push(call(i, { createdAt: `2026-10-09 10:0${i}:05` }));
    }
    const service = makeService({ messages, calls, activities: [], events: [] });
    const page1 = await service.buildTrace(1, { ...QUERY, limit: 3 });
    expect(page1.runs.map((r) => r.runId)).toEqual([70, 60, 50]);
    expect(page1.hasMore).toBe(true);
    const page2 = await service.buildTrace(1, { ...QUERY, limit: 3, beforeRunId: 50 });
    expect(page2.runs.map((r) => r.runId)).toEqual([40, 30, 20]);
    expect(page2.hasMore).toBe(true);
    const page3 = await service.buildTrace(1, { ...QUERY, limit: 3, beforeRunId: 20 });
    expect(page3.runs.map((r) => r.runId)).toEqual([10]);
    expect(page3.hasMore).toBe(false);
    // 第二页起不再返回未归属
    expect(page2.unattributed).toBeNull();
  });

  it('marks slow and expensive at the exact cost threshold boundaries', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02', durationMs: 60_000, costMicros: 500_000 }),
        call(2, { id: 2, createdAt: '2026-10-09 10:01:00', durationMs: 59_999, costMicros: 499_999 }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds[0].slow).toBe(true);
    expect(rounds[0].expensive).toBe(true);
    expect(rounds[1].slow).toBe(false);
    // 成本差 1 micros 即不标「贵」——判定单位是整数微元，不是 token 估算
    expect(rounds[1].expensive).toBe(false);
  });

  it('never marks a round expensive when the model has no configured price', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [call(1, {
        createdAt: '2026-10-09 10:00:02',
        // token 远超旧口径 50k，但该轮模型未配价：按约定一律不算贵
        promptTokens: 900_000,
        completionTokens: 100_000,
        costMicros: null,
      })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].segments[0].rounds[0].expensive).toBe(false);
  });

  it('judges expensive by cost only; cached tokens do not affect it', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '你好')],
      calls: [
        call(1, { createdAt: '2026-10-09 10:00:02', promptTokens: 50_000, cachedTokens: 30_000, cacheCreationTokens: 20_000, costMicros: 500_000 }),
        call(2, { id: 2, createdAt: '2026-10-09 10:01:00', promptTokens: 800_000, completionTokens: 200_000, costMicros: 0 }),
      ],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    expect(run.totals.cacheCreationTokens).toBe(20_000);
    const rounds = run.segments[0].rounds;
    expect(rounds[0].expensive).toBe(true);
    // 百万 token 但成本为 0：仍然不标贵（token 不再是判定量）
    expect(rounds[1].expensive).toBe(false);
  });

  it('prefers approval mark from tool message metadata over activity detail', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '跑'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}', JSON.stringify({ approvalMark: { mode: 'rule', approved: true, reason: 'r' } })),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1', approvalMark: { mode: 'llm', approved: false } }) })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].segments[0].rounds[0].tools[0].approvalMark).toBe('规则放行');
  });

  it('labels the local executor yolo approval mark as 自动放行', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '跑'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}', JSON.stringify({ approvalMark: { mode: 'yolo', approved: true, reason: '执行端自动放行（--yolo）' } })),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].segments[0].rounds[0].tools[0].approvalMark).toBe('自动放行');
  });

  it('falls back to activity detail approval mark when metadata has none', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '跑'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1', approvalMark: { mode: 'llm', approved: false } }) })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].segments[0].rounds[0].tools[0].approvalMark).toBe('AI 已拒绝');
  });

  it('keeps null duration for historical activities', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '跑'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}'),
      ],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), durationMs: null, status: 'ERROR' })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const tool = page.runs[0].segments[0].rounds[0].tools[0];
    expect(tool.durationMs).toBeNull();
    expect(tool.status).toBe('ERROR');
    // null duration 不影响成败计数
    expect(page.runs[0].totals.toolError).toBe(1);
    expect(page.runs[0].totals.toolSuccess).toBe(0);
  });

  it('exposes user message preview and run start time', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '  帮我\n看看  这个问题 ')],
      calls: [],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].userMessagePreview).toBe('帮我 看看 这个问题');
    expect(page.runs[0].startedAt).toBe('2026-10-09T10:00');
  });

  it('truncates long previews and flattens multimodal content', async () => {
    const long = 'x'.repeat(120);
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', JSON.stringify([{ type: 'text', text: long }, { type: 'image_url', image_url: { url: 'u' } }])),
      ],
      calls: [],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].userMessagePreview).toHaveLength(81);
    expect(page.runs[0].userMessagePreview.endsWith('…')).toBe(true);
  });

  it('places a user file write in unplaced tools with actor=user', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '整理一下')],
      calls: [call(1, { createdAt: '2026-10-09 10:00:02' })],
      activities: [
        activity(1, {
          type: 'file_user_write',
          target: 'a.txt',
          summary: '用户删除',
          detailJson: JSON.stringify({ actor: 'user', op: 'delete' }),
          createdAt: '2026-10-09 10:00:03',
        }),
        activity(2, { detailJson: JSON.stringify({ toolCallId: 'missing' }), createdAt: '2026-10-09 10:00:04' }),
      ],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const unplaced = page.runs[0].segments[0].unplacedTools;
    const userRow = unplaced.find((tool) => tool.name === '用户删除');
    expect(userRow?.actor).toBe('user');
    expect(userRow?.target).toBe('a.txt');
    expect(page.runs[0].segments[0].rounds.flatMap((round) => round.tools).some((tool) => tool.actor === 'user')).toBe(false);
    const gitLike = unplaced.find((tool) => tool.name !== '用户删除');
    expect(gitLike?.actor ?? null).toBeNull();
  });
});

// 时间条带与下钻的 VO 增量（技术方案 2026-10-22-run-trace-deep-dive §5.1 / §5.2）：
// startedAtMs 是「结束时刻 − duration」的估算起点，必须与墙钟同一口径；
// 任一侧缺失一律 null，不补 0、不用 createdAt 冒充起点。
describe('RunTraceService VO 增量（startedAtMs / provider / llmCallId）', () => {
  it('轮次 / 工具 / 旁路都带估算起点、provider 与主键', async () => {
    const service = makeService({
      messages: [
        user(1, '2026-10-09 10:00:00', '查一下'),
        assistant(2, '2026-10-09 10:00:05', [{ id: 'tc1', name: 'shell', args: '{"command":"ls"}' }]),
        toolMessage(3, '2026-10-09 10:00:06', 'tc1', '{"ok":true}'),
      ],
      calls: [
        call(1, { id: 31, createdAt: '2026-10-09 10:00:02.000', durationMs: 2000, provider: 'anthropic' }),
        call(2, { id: 32, scene: 'session_title', createdAt: '2026-10-09 10:00:04.000', durationMs: 500, provider: 'openai' }),
      ],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), durationMs: 400, createdAt: '2026-10-09 10:00:06.000' })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const run = page.runs[0];
    const round = run.segments[0].rounds[0];
    // 2026-10-09 10:00:02.000 − 2000ms = 10:00:00.000
    expect(round.llmCallId).toBe(31);
    expect(round.provider).toBe('anthropic');
    expect(round.startedAtMs).toBe(Date.parse('2026-10-09T10:00:00.000'));
    expect(round.tools[0].startedAtMs).toBe(Date.parse('2026-10-09T10:00:05.600'));
    const side = run.sideCalls[0];
    expect(side.provider).toBe('openai');
    expect(side.startedAtMs).toBe(Date.parse('2026-10-09T10:00:03.500'));
  });

  it('durationMs 缺失 → startedAtMs 为 null（不补 0、不用 createdAt 冒充）', async () => {
    // 调用行 durationMs 缺失、活动行 durationMs 缺失（历史行未回填行为）都算「起止不可估算」：
    // 有 createdAt 也不冒充起点。createdAt 为 null 的活动根本归不进 run（时间窗不可比），
    // 与真实 SQL 的 created_at >= ? 过滤行为一致，所以那一侧不在本用例覆盖。
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '查一下')],
      calls: [
        call(1, { durationMs: null }),
        call(2, { id: 2, createdAt: '2026-10-09 10:00:05.000', durationMs: null }),
      ],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'missing' }), durationMs: null })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const rounds = page.runs[0].segments[0].rounds;
    expect(rounds.map((r) => r.startedAtMs)).toEqual([null, null]);
    expect(page.runs[0].segments[0].unplacedTools.map((t) => t.startedAtMs)).toEqual([null]);
  });

  it('历史秒级行（无毫秒）换算不 NaN', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-01 10:00:00', '旧会话')],
      calls: [call(1, { createdAt: '2026-10-01 10:00:03', durationMs: 2500 })],
      activities: [activity(1, { detailJson: JSON.stringify({ toolCallId: 'tc1' }), createdAt: '2026-10-01 10:00:05', durationMs: 300 })],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const round = page.runs[0].segments[0].rounds[0];
    expect(round.startedAtMs).toBe(Date.parse('2026-10-01T10:00:00.500'));
    expect(Number.isNaN(round.startedAtMs!)).toBe(false);
  });

  it('provider 缺失 → null；llmCallId 恒等于行 id', async () => {
    const service = makeService({
      messages: [user(1, '2026-10-09 10:00:00', '查一下')],
      calls: [call(1, { id: 77, provider: null })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0].segments[0].rounds[0].provider).toBeNull();
    expect(page.runs[0].segments[0].rounds[0].llmCallId).toBe(77);
  });

  it('未归属组的轮同样带新字段（sessionId 归属外也能下钻定位）', async () => {
    const service = makeService({
      messages: [],
      calls: [call(1, { id: 5, createdAt: '2026-10-09 09:00:00.000', durationMs: 1000, provider: 'deepseek' })],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    const round = page.unattributed!.rounds[0];
    expect(round.llmCallId).toBe(5);
    expect(round.startedAtMs).toBe(Date.parse('2026-10-09T08:59:59.000'));
    expect(round.provider).toBe('deepseek');
  });
});

// 普通 JSON 数组文本与多模态分片的权威口径见 src/testing/plain-json-array.ts
import { MULTIMODAL_CONTENT_JSON, PLAIN_TEXT_JSON_ARRAYS } from '../testing/plain-json-array.js';

describe('回归（RunTraceService 用户消息预览）', () => {
  it('普通 JSON 数组文本按原文展示', async () => {
    for (const raw of PLAIN_TEXT_JSON_ARRAYS) {
      const service = makeService({
        messages: [user(10, '2026-10-21 10:00:00', raw)],
        calls: [],
        activities: [],
        events: [],
      });
      const page = await service.buildTrace(1, QUERY);
      expect(page.runs[0]?.userMessagePreview, raw).toBe(raw);
    }
  });

  it('对照：真正的多模态数组抽取文本分片', async () => {
    const service = makeService({
      messages: [user(10, '2026-10-21 10:00:00', MULTIMODAL_CONTENT_JSON)],
      calls: [],
      activities: [],
      events: [],
    });
    const page = await service.buildTrace(1, QUERY);
    expect(page.runs[0]?.userMessagePreview).toBe('看这张图');
  });
});
