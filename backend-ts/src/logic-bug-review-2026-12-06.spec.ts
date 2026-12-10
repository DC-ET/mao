import { describe, expect, it, vi } from 'vitest';

/**
 * 2026-12-06 全仓逻辑 BUG 审查（第七轮）后端锚点。
 *
 * BUG-1 偏好首存：行不存在时 expectedVersion 被完全忽略（CAS 绕过），
 *        并发首存还可能双双走 INSERT，靠 user_id 唯一键才不丢数据，但无任何版本语义，
 *        且第二路 INSERT 撞唯一键未转 3032 冲突、直接 500。
 * BUG-2 REST PATCH todo：status=in_progress 时无条件先 resetInProgressExcept，
 *        再 updateFields；当目标 todoId 不存在（或已被删）时，当前真实 in_progress
 *        的那条会被无条件降级为 pending，运行中标记被抹掉，而本次 PATCH 本身
 *        因为目标不存在还会静默成功（接口返回成功）。
 * BUG-3 shell yield_time_ms 无界钳制：后端 asInt 透传，本地执行端
 *        resolveYieldTimeMs 同样透传；waitForOutput/wait 循环对负数安全
 *        （立即返回），但对超大值（如 2^31）setTimeout 会溢出回绕成 1ms。
 * BUG-4 父任务别名按码元截断攒坏孤代理存入 JSON 列。
 * BUG-5 BackgroundTaskManager.normalizeResult 截断破坏合法 JSON 承诺。
 * BUG-6 session-title JSON 解析失败回退纯文本产出垃圾标题。
 * 另 BUG-7：parseEntityId 只判 isFinite，0/负数/小数透传（与同文件 pathId 口径漂移）。
 *
 * 本文件每条主证已先以普通 it 实跑捕获真实失败（2026-12-06：8 failed | 9 passed），
 * 修复后转普通 it 固化；BUG-5 于 2026-12-10 修复（非 output 大字段改为逐字段裁剪）。
 */

import { UserTaskPanelPreferenceService, TaskPanelPreferenceConflictException, isGroupRenameable } from './preference/task-panel-preference.service.js';
import type { UserTaskPanelPreferenceRepository } from './preference/types.js';
import { parseEntityId, collectEntityIds, idMapGet } from './common/request.js';
import { parseTitleResponse, cleanModelTitle } from './session/session-title.service.js';
import { BackgroundTaskManager } from './harness/core/background-task-manager.js';
import { clipByCodePoints } from './common/utf8.js';

describe('BUG-1 preference 首存乐观锁', () => {
  function makeService(mapper: UserTaskPanelPreferenceRepository) {
    return new UserTaskPanelPreferenceService(mapper);
  }

  it('首存带 expectedVersion 且行不存在时应抛冲突而不是直接 INSERT（2026-12-06 BUG-1）', async () => {
    const mapper: UserTaskPanelPreferenceRepository = {
      findByUserId: vi.fn(async () => null),
      insert: vi.fn(async () => undefined),
      updateByUserId: vi.fn(async () => true),
    };
    const service = makeService(mapper);
    await expect(service.save(7, { groupAliases: { 'CLOUD:a': 'x' }, expectedVersion: 3 }))
      .rejects.toBeInstanceOf(TaskPanelPreferenceConflictException);
    expect(mapper.insert).not.toHaveBeenCalled();
  });

  it('首存不带 expectedVersion 应正常插入（对照组）', async () => {
    const mapper: UserTaskPanelPreferenceRepository = {
      findByUserId: vi.fn(async () => null),
      insert: vi.fn(async () => undefined),
      updateByUserId: vi.fn(async () => true),
    };
    const service = makeService(mapper);
    const saved = await service.save(7, { groupAliases: { 'CLOUD:a': 'x' } });
    expect(saved.groupAliases).toEqual({ 'CLOUD:a': 'x' });
    expect(mapper.insert).toHaveBeenCalledTimes(1);
  });

  it('已有行且版本匹配时应正常更新（对照组）', async () => {
    const mapper: UserTaskPanelPreferenceRepository = {
      findByUserId: vi.fn(async () => ({ userId: 7, groupAliases: '{}', groupAvatars: '{}', foldedGroups: '[]', version: 3 })),
      insert: vi.fn(async () => undefined),
      updateByUserId: vi.fn(async () => true),
    };
    const service = makeService(mapper);
    const saved = await service.save(7, { groupAliases: { 'CLOUD:a': 'y' }, expectedVersion: 3 });
    expect(saved.version).toBe(4);
    expect(mapper.updateByUserId).toHaveBeenCalledTimes(1);
  });
});

describe('parseEntityId 整数口径（同文件既有约定延伸）', () => {
  it('非整数/非正整数应归一为 null，与 pathId 口径一致（parseEntityId 口径漂移）', () => {
    expect(parseEntityId(0)).toBeNull();
    expect(parseEntityId(-3)).toBeNull();
    expect(parseEntityId(1.5)).toBeNull();
    expect(parseEntityId('1.5')).toBeNull();
    expect(parseEntityId('9')).toBe(9);
    expect(parseEntityId(9)).toBe(9);
  });

  it('collectEntityIds 只收集正整数 id（parseEntityId 口径漂移）', () => {
    expect(collectEntityIds([9, '9', 0, -1, 1.5, null, 'x'])).toEqual([9]);
  });

  it('idMapGet 对非法 id 返回 undefined', () => {
    const map = new Map([[9, { name: 'Coder' }]]);
    expect(idMapGet(map, 0)).toBeUndefined();
    expect(idMapGet(map, 1.5)).toBeUndefined();
    expect(idMapGet(map, '9')?.name).toBe('Coder');
  });
});

describe('cleanModelTitle 委托链（无截断，回归对照）', () => {
  it('cleanModelTitle 对超长纯文本标题原样返回（本轮确认无截断，不构成截断点）', () => {
    const long = 'a'.repeat(200);
    expect(cleanModelTitle(long)).toBe(long);
  });
});

describe('BUG-4 别名按码元截断不得切断代理对', () => {
  it('50 码元上限下第 50 位落在 emoji 高代理时不得留下孤立代理（2026-12-06 BUG-4）', async () => {
    const alias = 'x'.repeat(49) + '🎉' + 'y'.repeat(10);
    const mapper: UserTaskPanelPreferenceRepository = {
      findByUserId: vi.fn(async () => null),
      insert: vi.fn(async () => undefined),
      updateByUserId: vi.fn(async () => true),
    };
    const service = new UserTaskPanelPreferenceService(mapper);
    const saved = await service.save(7, { groupAliases: { 'CLOUD:a': alias } });
    const stored = saved.groupAliases['CLOUD:a'];
    // 正确行为：无孤立代理（与 common/utf8.clipByCodePoints 同口径），且不超过 50 码元
    const hasLone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(stored ?? '');
    expect(hasLone).toBe(false);
    expect((stored ?? '').length).toBeLessThanOrEqual(50);
  });

  it('对照组：clipByCodePoints 对同样输入无孤立代理', () => {
    const alias = 'x'.repeat(49) + '🎉' + 'y'.repeat(10);
    const clipped = clipByCodePoints(alias, 50);
    const hasLone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clipped);
    expect(hasLone).toBe(false);
  });
});

describe('BUG-5 BackgroundTaskManager.normalizeResult 合法 JSON', () => {
  it('非 output 字段体积超限时不得切出非法 JSON（源码注释承诺恒为合法 JSON）（2026-12-06 BUG-5）', async () => {
    const manager = new BackgroundTaskManager({} as never, {} as never) as unknown as {
      normalizeResult(raw: string): string;
    };
    // 触发路径：output 与任意其他长字段同时超限，budget halving 收敛不到总长时
    // 末尾兜底从对象中部 slice(0, MAX_RESULT_LENGTH)，承诺的合法 JSON 被切坏。
    const huge = {
      output: 'x'.repeat(20000),
      extra: 'y'.repeat(20000),
    };
    const raw = JSON.stringify(huge);
    const out = (manager as { normalizeResult(r: string): string }).normalizeResult(raw);
    let parsed: unknown = null;
    let parseOk = true;
    try { parsed = JSON.parse(out); } catch { parseOk = false; }
    expect(parseOk).toBe(true);
    expect(typeof parsed).toBe('object');
    // 且不得无上限放大：总长应在 MAX_RESULT_LENGTH=10000 附近（允许截断标记尾巴）
    expect(out.length).toBeLessThanOrEqual(10000 + 32);
  });
});

describe('BUG-6 session-title 坏 JSON 回退', () => {
  it('模型输出截断 JSON 时不得把 JSON 片段当标题（2026-12-06 BUG-6）', () => {
    const raw = '{"title":"整理需求文';
    const { title } = parseTitleResponse(raw);
    // 正确行为：JSON 解析失败应走本地兜底（title 为 null），而不是产出含 {/" 的垃圾标题
    expect(title).toBeNull();
  });

  it('正常 JSON 输出标题与关键词（对照组）', () => {
    const raw = '{"title":"整理需求文档","mark":"需求"}';
    const parsed = parseTitleResponse(raw);
    expect(parsed.title).toBe('整理需求文档');
    expect(parsed.titleMark).toBe('需求');
  });

  it('纯文本两行兼容路径仍工作（对照组）', () => {
    const raw = '整理需求文档\n需求';
    const parsed = parseTitleResponse(raw);
    expect(parsed.title).toBe('整理需求文档');
    expect(parsed.titleMark).toBe('需求');
  });
});

describe('isGroupRenameable 边界（对照）', () => {
  it('仅空白 key 拒绝（本轮方案 A 口径，不复述）', () => {
    expect(isGroupRenameable('  ')).toBe(false);
    expect(isGroupRenameable('CLOUD:a')).toBe(true);
  });
});

describe('BUG-2 REST PATCH todo 假 id 降级', () => {
  it('PATCH 不存在的 todo 为 in_progress 时不得降级真实运行中任务（2026-12-06 BUG-2）', async () => {
    const { default: Fastify } = await import('fastify');
    const { registerSessionRoutes } = await import('./session/session.routes.js');
    const { handleError } = await import('./common/http-error.js');
    const fastify = Fastify();
    fastify.setErrorHandler(handleError);
    fastify.addHook('preHandler', (req, _r, done) => { (req as unknown as { userId: number }).userId = 7; done(); });
    const todoRepo = {
      listBySession: vi.fn(async () => []),
      existsById: vi.fn(async () => false),
      resetInProgressExcept: vi.fn(async () => undefined),
      updateFields: vi.fn(async () => undefined),
      logicalDelete: vi.fn(async () => undefined),
    };
    const sessionService = {
      getSession: vi.fn(async () => ({ id: 1, userId: 7 })),
      listSessions: vi.fn(async () => []),
      listFocusCandidates: vi.fn(async () => []),
      listSessionsByIds: vi.fn(async () => []),
      listLocalWorkspaceSummaries: vi.fn(async () => []),
      listSessionGroups: vi.fn(async () => []),
      listSessionsByGroup: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 20, hasMore: false })),
      listSessionsByFilter: vi.fn(async () => ({ items: [], total: 0, offset: 0, limit: 20, hasMore: false })),
      markSessionSource: vi.fn(async () => ({ id: 1, userId: 7 })),
      searchMessages: vi.fn(async () => ({ items: [], truncated: false })),
      listSessionsForDashboard: vi.fn(async () => ({ running: [], recent: [] })),
      listSideTaskSessions: vi.fn(async () => []),
      listDescendantSideTaskSessions: vi.fn(async () => []),
      listDescendantSideTaskSessionsByRoots: vi.fn(async () => new Map()),
      listLastUserMessagePreviews: vi.fn(async () => new Map()),
      listSubagentSessionsWithSideTasks: vi.fn(async () => []),
      getMessagesByRounds: vi.fn(async () => ({ messages: [], hasMore: false, nextBeforeMessageId: null })),
      getFileChangesByMessageIds: vi.fn(async () => new Map()),
      getFileChangeSummariesByMessageIds: vi.fn(async () => new Map()),
      getForkPreview: vi.fn(async () => ({})),
      getMessageAttachment: vi.fn(async () => null),
      findOwnedMessage: vi.fn(async () => null),
      editMessageAndTruncate: vi.fn(async () => ({ id: 2, sessionId: 1, role: 'USER', content: 'edited' })),
      listWorkspacesByUser: vi.fn(async () => []),
    };
    registerSessionRoutes(fastify, {
      sessionService: sessionService as never,
      agentLookup: {
        findById: vi.fn(async () => ({ id: 9, name: 'Agent' })),
        findByIds: vi.fn(async () => [{ id: 9, name: 'Coder' }]),
        requireDefaultAgent: vi.fn(async () => ({ id: 9, name: 'Coder' })),
        listOptions: vi.fn(async () => [{ id: 9, name: 'Agent' }]),
      } as never,
      modelLookup: {
        findById: vi.fn(async () => null),
        findByIds: vi.fn(async () => []),
        findDefault: vi.fn(async () => null),
      } as never,
      activityService: { listBySession: vi.fn(async () => []), listProgressNotes: vi.fn(async () => []) } as never,
      todoRepo: todoRepo as never,
      messageQueueService: { listPending: vi.fn(async () => []) } as never,
      pathSandbox: { getWorkspaceRoot: () => '/tmp/root' } as never,
      subagentExecutionRepo: { findByChildSessionIds: vi.fn(async () => []) } as never,
      sessionCompactionEventService: { listBySessionId: vi.fn(async () => []) } as never,
      sessionCompactionService: { findBySessionId: vi.fn(async () => null) } as never,
      runTraceService: { buildTrace: vi.fn(async () => ({ runs: [], hasMore: false, unattributed: null })) } as never,
      runTraceRecordService: {
        buildToolRecord: vi.fn(async () => ({ toolCallId: 'x', toolName: null, argumentsJson: null, resultContent: null, resultMetadata: null, call: null })),
        buildCallRecord: vi.fn(async () => ({ call: null, tools: [] as unknown[], messages: [] })),
        buildMessageRecord: vi.fn(async () => ({ messageId: 1, role: 'USER', content: 'c', thinkingContent: null, tokenCount: 1, createdAt: '', updatedAt: '', edited: false })),
      } as never,
    });
    const res = await fastify.inject({ method: 'PATCH', url: '/v1/sessions/1/todos/999999', payload: { status: 'in_progress' } });
    const body = JSON.parse(res.body) as { code: number };
    // 正确行为：目标不存在时要么先校验存在性要么不执行降级；接口不应静默成功掩盖降级。
    // 当前实现必先无条件 resetInProgressExcept 再 updateFields（影响 0 行也返回成功）。
    expect(todoRepo.resetInProgressExcept).not.toHaveBeenCalled();
    expect(body.code).not.toBe(0);
    await fastify.close();
  });
});

describe('BUG-3 shell yield_time_ms 无界', () => {
  it('超大 yield_time_ms 必须被钳制（不得把 2^31+ 透传给 setTimeout 溢出回绕）（2026-12-06 BUG-3）', async () => {
    const { ShellSessionTool } = await import('./harness/tool/impl/shell-session-tool.js');
    const seen: number[] = [];
    const pathSandbox = {
      resolve: (_p: string, ws: string | null) => ws ?? '/tmp',
      resolveLenient: (p: string, ws: string | null) => (p.startsWith('/') ? p : `${ws ?? '/tmp'}/${p}`),
    };
    const session = {
      sessionId: 'sh-1', conversationId: 11, writeStdin: vi.fn(), incrementCommandCount: vi.fn(),
      touch: vi.fn(), currentWorkdir: '/tmp', outputFile: '/tmp/out.log', isAlive: () => true,
      pendingCommand: null as unknown as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        session.pendingCommand = { marker, keepSession, persist, taskId };
      },
      peekBuffer: () => '',
    };
    const sessionManager = {
      getOrCreate: () => session, getSession: () => session, close: vi.fn(),
      listByConversation: () => [session], refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: async () => null, resolveEnvVarsForSession: async () => null,
    };
    const outputManager = {
      readUntilMarker: async (_s: unknown, _m: string, timeoutMs: number) => {
        seen.push(timeoutMs);
        session.pendingCommand = null;
        return { output: 'hello\n', truncated: false, completed: true, exitCode: null, matched: null };
      },
    };
    const background = { submit: () => 'task-1', awaitResult: async () => ({ status: 'pending' }) };
    const git = { resolveForSession: async () => ({}), resolveForAgent: async () => ({}) };
    const tool = new ShellSessionTool(pathSandbox as never, sessionManager as never, outputManager as never, background as never, git as never);
    await tool.execute(JSON.stringify({ command: 'echo hi', yield_time_ms: 2 ** 31 + 5000 }), 11, 7, '/tmp');
    expect(seen[0]).toBeLessThanOrEqual(2 ** 31 - 1);
    expect(seen[0]).toBeGreaterThan(0);
  });

  it('负 yield_time_ms 必须钳到非负（2026-12-06 BUG-3）', async () => {
    const { ShellSessionTool } = await import('./harness/tool/impl/shell-session-tool.js');
    const seen: number[] = [];
    const pathSandbox = {
      resolve: (_p: string, ws: string | null) => ws ?? '/tmp',
      resolveLenient: (p: string, ws: string | null) => (p.startsWith('/') ? p : `${ws ?? '/tmp'}/${p}`),
    };
    const session = {
      sessionId: 'sh-1', conversationId: 11, writeStdin: vi.fn(), incrementCommandCount: vi.fn(),
      touch: vi.fn(), currentWorkdir: '/tmp', outputFile: '/tmp/out.log', isAlive: () => true,
      pendingCommand: null as unknown as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        session.pendingCommand = { marker, keepSession, persist, taskId };
      },
      peekBuffer: () => '',
    };
    const sessionManager = {
      getOrCreate: () => session, getSession: () => session, close: vi.fn(),
      listByConversation: () => [session], refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: async () => null, resolveEnvVarsForSession: async () => null,
    };
    const outputManager = {
      readUntilMarker: async (_s: unknown, _m: string, timeoutMs: number) => {
        seen.push(timeoutMs);
        session.pendingCommand = null;
        return { output: 'hello\n', truncated: false, completed: true, exitCode: null, matched: null };
      },
    };
    const background = { submit: () => 'task-1', awaitResult: async () => ({ status: 'pending' }) };
    const git = { resolveForSession: async () => ({}), resolveForAgent: async () => ({}) };
    const tool = new ShellSessionTool(pathSandbox as never, sessionManager as never, outputManager as never, background as never, git as never);
    await tool.execute(JSON.stringify({ command: 'echo hi', yield_time_ms: -5000 }), 11, 7, '/tmp');
    expect(seen[0]).toBeGreaterThanOrEqual(0);
  });
});

describe('BUG-12 分页参数浮点与无上限', () => {
  function req(query: Record<string, string>) {
    return { query } as never;
  }

  it('queryInt/queryOptInt 不得放行浮点分页参数（2026-12-06 BUG-12）', async () => {
    const { queryInt, queryOptInt } = await import('./common/request.js');
    const r = req({ page: '1.9', size: '20.5' });
    const page = queryInt(r as never, 'page', 1);
    const size = queryOptInt(r as never, 'size');
    // 正确行为：要么回落缺省要么取整，二者皆须为整数；当前 1.9/20.5 原样透传
    expect(Number.isInteger(page)).toBe(true);
    expect(size === undefined || Number.isInteger(size)).toBe(true);
    expect(page).toBe(1);
    expect(size).toBe(20);
  });

  it('对照组：整数分页参数正常透传', async () => {
    const { queryInt, queryOptInt } = await import('./common/request.js');
    const r = req({ page: '2', size: '20' });
    expect(queryInt(r as never, 'page', 1)).toBe(2);
    expect(queryOptInt(r as never, 'size')).toBe(20);
    expect(queryOptInt(req({}) as never, 'size')).toBeUndefined();
  });
});

describe('BUG-13 连通性测试行 user_id 契约', () => {
  it('connectivity_test 记录行 userId 必须为 NULL（契约口径）（2026-12-06 BUG-13）', async () => {
    const { LlmCallContext } = await import('./usage/llm-call-context.js');
    const captured: Array<Record<string, unknown>> = [];
    const repo = {
      insert: vi.fn(async (row: Record<string, unknown>) => { captured.push(row); return 1; }),
    };
    const { LlmCallService } = await import('./usage/llm-call.service.js');
    const svc = new LlmCallService(repo as never, {} as never, {} as never, {} as never);
    await LlmCallContext.runAsync(
      { scene: 'connectivity_test', userId: 7, sessionId: null, agentId: null } as never,
      async () => svc.record({ modelConfig: { id: 1 }, stream: false, success: true, durationMs: 1 } as never),
    );
    expect(captured).toHaveLength(1);
    expect(captured[0]?.userId).toBeNull();
  });
});

describe('BUG-14 哨兵探针 DNS 解析后 IP 未校验（SSRF）', () => {
  it('域名解析到环回 IP 时探针不得连接（须解析后逐 IP 判定，与 http-api-executor 同口径）（2026-12-06 BUG-14）', async () => {
    const http = await import('node:http');
    const { assertProbeUrl } = await import('./signal/probe-validate.js');
    const { executeProbe } = await import('./signal/probe-client.js');
    const { isPrivateOrReservedHostname } = await import('./common/ssrf.js');

    let hits = 0;
    const server = http.createServer((_req, res) => { hits++; res.end('secret'); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    try {
      // nip.io 公开通配 DNS：127.0.0.1.nip.io 解析到 127.0.0.1
      const url = `http://127.0.0.1.nip.io:${port}/admin`;
      let saved: string | null = null;
      let saveRejected = false;
      try { saved = assertProbeUrl(url); } catch { saveRejected = true; }
      // 对照（机制直证）：字面量判定对该域名放行
      expect(isPrivateOrReservedHostname('127.0.0.1.nip.io')).toBe(false);
      // 正确行为：保存期应拒绝（解析后 IP 在私网/环回段）；离线无 DNS 时退化为执行期拒绝亦可接受，
      // 但绝不能出现「保存通过且本机服务被命中」。
      const probe = await executeProbe({ url: saved ?? url, method: 'GET', headers: {}, body: null });
      expect(hits).toBe(0);
      expect(saveRejected || probe.ok === false).toBe(true);
    } finally {
      server.close();
    }
  }, 30_000);

  it('对照组：字面量环回 URL 被 assertProbeUrl 拒绝（既有字面量防线正确）', async () => {
    const { assertProbeUrl } = await import('./signal/probe-validate.js');
    expect(() => assertProbeUrl('http://127.0.0.1:8080/admin')).toThrow();
    expect(() => assertProbeUrl('http://192.168.1.1/admin')).toThrow();
    expect(() => assertProbeUrl('https://example.com/')).not.toThrow();
  });
});

describe('BUG-15 哨兵在途回写吞掉基线重置', () => {
  it('探针在途期间编辑判定字段后，旧快照回写不得覆盖已重置的基线（2026-12-06 BUG-15）', async () => {
    const { WatcherService } = await import('./signal/watcher.service.js');
    const { SignalSecretCipher } = await import('./signal/signal-cipher.js');

    // 内存单行库 + 与真实仓库语义一致的 markChecked/update（无基线 CAS）
    const row = {
      id: 1, userId: 7, agentId: 3, name: 'w', url: 'https://example.com/api', method: 'GET',
      headersJson: null, body: null, intervalMinutes: 15, compareMode: 'JSON_FIELD',
      jsonPath: 'data.price', promptTemplate: 'changed {url} {name} {diff}',
      status: 'ACTIVE', lastValueHash: 'H-price-1', lastValueSnippet: '{"price":10}',
      lastChangeOldSnippet: null, lastChangeNewSnippet: null,
      lastCheckedAt: null, lastChangedAt: null, consecutiveFailures: 0,
      triggerMode: 'NEW_SESSION', reuseSessionId: null, specifiedSessionId: null,
      probeType: 'HTTP', scriptPath: null, scriptTimeoutSeconds: null,
      createdAt: null, updatedAt: null,
    } as never;
    const store = new Map<number, Record<string, unknown>>([[1, row as unknown as Record<string, unknown>]]);
    let releaseProbe: (v: unknown) => void = () => {};
    const probeGate = new Promise<unknown>((resolve) => { releaseProbe = resolve; });
    const watcherRepo = {
      findById: vi.fn(async (id: number) => { const r = store.get(id); return r == null ? null : { ...r }; }),
      findOwned: vi.fn(async (id: number, userId: number) => { const r = store.get(id); return r != null && r.userId === userId ? { ...r } : null; }),
      update: vi.fn(async (id: number, _u: number, patch: Record<string, unknown>) => {
        const r = store.get(id); if (r == null) return false; Object.assign(r, patch); return true;
      }),
      markChecked: vi.fn(async (id: number, patch: { lastValueHash: string | null; lastValueSnippet: string | null; lastChangedAt: string | null; consecutiveFailures: number; expectedLastValueHash?: string | null }) => {
        const r = store.get(id); if (r == null) return;
        // 与修复后的真实仓库同语义：带基线 CAS 键时，库内 hash 不等于快照则放弃回写
        if ('expectedLastValueHash' in patch && ((r.lastValueHash as string | null) ?? null) !== (patch.expectedLastValueHash ?? null)) return;
        r.lastValueHash = patch.lastValueHash; r.lastValueSnippet = patch.lastValueSnippet; r.lastChangedAt = patch.lastChangedAt;
      }),
      recordFailure: vi.fn(async () => null),
      listByUser: vi.fn(async () => [...store.values()]),
      listForAdmin: vi.fn(async () => ({ rows: [...store.values()], total: store.size })),
      listDue: vi.fn(async () => [...store.values()]),
      insert: vi.fn(async () => 1),
      touchChecked: vi.fn(async () => true),
      delete: vi.fn(async () => true),
    };
    let nextCheck = 100;
    const checks: Array<Record<string, unknown>> = [];
    const checkRepo = {
      insert: vi.fn(async (r: Record<string, unknown>) => { const id = nextCheck++; checks.push({ ...r, id }); return id; }),
      updateValue: vi.fn(async () => undefined), markChanged: vi.fn(async () => undefined),
      markWarning: vi.fn(async () => undefined), markError: vi.fn(async () => undefined),
      markTriggered: vi.fn(async () => undefined), updateHash: vi.fn(async () => undefined),
      countRecentTriggers: vi.fn(async () => 0), listByWatcher: vi.fn(async () => checks),
      countByWatcher: vi.fn(async () => checks.length), deleteByWatcher: vi.fn(async () => 0), deleteBatch: vi.fn(async () => 0), remove: vi.fn(async () => undefined),
    };
    const probeBody = JSON.stringify({ data: { price: 10, stock: 99 } });
    const service = new WatcherService({
      watcherRepo: watcherRepo as never, checkRepo: checkRepo as never,
      cipher: new SignalSecretCipher('test-secret-1234567890'),
      openRun: { run: vi.fn(async () => ({ sessionId: 42, messageId: 1, queued: false, terminalPhase: 'COMPLETED' })) } as never,
      probe: { execute: vi.fn(async () => probeGate) } as never,
      disableNotifier: { notifyWatcherDisabled: vi.fn(async () => undefined) } as never,
    } as never);

    const running = service.runCheck(1);
    // 探针在途：等 execute 被调（deferred 已挂起）
    for (let i = 0; i < 50 && (watcherRepo as { findById: ReturnType<typeof vi.fn> }).findById.mock.calls.length < 1; i++) {
      await Promise.resolve();
    }
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
    // 用户编辑判定字段：基线被重置
    await service.update(7, 1, { jsonPath: 'data.stock' });
    expect((store.get(1) as { lastValueHash: unknown }).lastValueHash).toBeNull();
    // 在途探针返回（按旧路径提取 price）
    releaseProbe({ ok: true, httpStatus: 200, body: probeBody, bodyBytes: Buffer.from(probeBody, 'utf8'), error: null, durationMs: 5 });
    await running;
    // 正确行为：基线仍为已重置状态（null），等待下一轮按新路径建基线；当前实现被旧 hash 覆盖回写
    expect((store.get(1) as { lastValueHash: unknown }).lastValueHash).toBeNull();
  });
});

describe('BUG-16 signal 域码元硬切三处', () => {
  it('truncateSnippet/renderWatcherPrompt/仓储片段切点落在 emoji 中间时不得留孤立代理（2026-12-06 BUG-16）', async () => {
    const { truncateSnippet, renderWatcherPrompt } = await import('./signal/watcher.logic.js');
    const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    const s1 = 'a'.repeat(499) + '😀' + 'b'.repeat(50);
    expect(LONE.test(truncateSnippet(s1))).toBe(false);
    const out = renderWatcherPrompt('{diff}', { name: 'n', url: 'u', diff: 'y'.repeat(31999) + '😀' + 'z'.repeat(100) } as never);
    expect(LONE.test(out)).toBe(false);
  });

  it('对照组：纯 ASCII 截断行为不变', async () => {
    const { truncateSnippet } = await import('./signal/watcher.logic.js');
    const out = truncateSnippet('x'.repeat(600));
    expect(out.endsWith('…（已截断）')).toBe(true);
    expect(out.length).toBe(506);
  });
});
