import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerSignalWatcherRoutes, toInput } from './watcher.routes.js';
import { WatcherService } from './watcher.service.js';
import { SignalSecretCipher } from './signal-cipher.js';
import { executeProbe } from './probe-client.js';
import { handleError } from '../common/http-error.js';
import type { SignalWatcher, SignalWatcherCheck } from './types.js';
import type { MysqlSignalCheckRepository, MysqlSignalWatcherRepository } from './signal.repository.js';

/**
 * 路由层回归（第 2 轮 BUG-H/BUG-A/BUG-B）。
 *
 * 直接调 service.update 的 spec 绕过了 toInput 的键存在性判定，覆盖不到真实 HTTP 入口，
 * 因此这里用真实 Fastify + app.inject 打通「前端 payload → 路由 → service」全链路。
 */

const SECRET = 'test-signal-secret';

function watcher(overrides: Partial<SignalWatcher> = {}): SignalWatcher {
  return {
    id: 1,
    userId: 7,
    agentId: 3,
    name: 'w',
    url: 'https://example.com/api',
    method: 'GET',
    headersJson: null,
    body: null,
    intervalMinutes: 15,
    compareMode: 'HASH',
    jsonPath: null,
    promptTemplate: 'changed {diff}',
    status: 'ACTIVE',
    lastValueHash: null,
    lastValueSnippet: null,
    lastChangeOldSnippet: null,
    lastChangeNewSnippet: null,
    lastCheckedAt: null,
    lastChangedAt: null,
    consecutiveFailures: 0,
    triggerMode: 'NEW_SESSION',
    reuseSessionId: null,
    createdAt: null,
    updatedAt: null,
    ...overrides,
  };
}

function makeHarness(seed: SignalWatcher, extra: SignalWatcher[] = [], sessions: Array<{ id: number; userId: number; sessionType?: string | null; executionMode?: string | null; agentId?: number | null; status?: string | null }> = []) {
  const watchers = new Map<number, SignalWatcher>([[seed.id!, seed], ...extra.map((w) => [w.id!, w] as [number, SignalWatcher])]);
  const sessionMap = new Map(sessions.map((s) => [s.id, s]));
  const checks: SignalWatcherCheck[] = [];
  const cipher = new SignalSecretCipher(SECRET);
  const watcherRepo = {
    insert: vi.fn(async (row: Omit<SignalWatcher, 'id'>) => {
      const id = watchers.size + 1;
      watchers.set(id, { ...row, id } as SignalWatcher);
      return id;
    }),
    findById: vi.fn(async (id: number) => watchers.get(id) ?? null),
    findOwned: vi.fn(async (id: number, userId: number) => {
      const row = watchers.get(id);
      return row != null && row.userId === userId ? row : null;
    }),
    listByUser: vi.fn(async (userId: number) => [...watchers.values()].filter((w) => w.userId === userId)),
    listForAdmin: vi.fn(async () => ({ rows: [...watchers.values()], total: watchers.size })),
    update: vi.fn(async (id: number, _userId: number, patch: Partial<SignalWatcher>) => {
      const row = watchers.get(id);
      if (row == null) return false;
      Object.assign(row, patch);
      return true;
    }),
    listDue: vi.fn(async () => []),
    markChecked: vi.fn(async () => undefined),
    recordFailure: vi.fn(async () => null),
    delete: vi.fn(async (id: number) => { watchers.delete(id); return true; }),
  };
  const checkRepo = {
    insert: vi.fn(async () => 1),
    markTriggered: vi.fn(async () => undefined),
    updateHash: vi.fn(async () => undefined),
    updateValue: vi.fn(async () => undefined),
    markChanged: vi.fn(async () => undefined),
    markWarning: vi.fn(async () => undefined),
    markError: vi.fn(async () => undefined),
    remove: vi.fn(async () => undefined),
    listByWatcher: vi.fn(async () => checks),
    countByWatcher: vi.fn(async () => checks.length),
    countRecentTriggers: vi.fn(async () => 0),
    deleteByWatcher: vi.fn(async () => 0),
    deleteBatch: vi.fn(async () => 0),
  };
  const service = new WatcherService({
    watcherRepo: watcherRepo as unknown as MysqlSignalWatcherRepository,
    checkRepo: checkRepo as unknown as MysqlSignalCheckRepository,
    cipher,
    openRun: { run: vi.fn(async () => ({ sessionId: 9, messageId: 1, queued: false })) } as never,
    probe: { execute: executeProbe },
    getSession: vi.fn(async (id: number) => sessionMap.get(id) ?? null),
  });
  const app = Fastify();
  // 与生产同款错误处理：业务失败（BusinessException）按仓库约定返回 HTTP 200，
  // 错误码/原因在响应体 code/message 上。不挂就是裸 500，断言不出真实口径。
  app.setErrorHandler(handleError);
  // 登录态守卫注入 userId（requireJwtIdentity 读 req.userId）
  app.addHook('onRequest', async (req) => { (req as { userId?: number }).userId = 7; });
  registerSignalWatcherRoutes(app, { service });
  return { app, watchers, cipher, service };
}

/** 只改名称的编辑 payload（不含 headers/body/jsonPath 键，模拟桌面端按条件下发）。 */
function renameOnly(overrides: Record<string, unknown> = {}) {
  return {
    name: 'renamed',
    agentId: 3,
    url: 'https://example.com/api',
    method: 'GET',
    intervalMinutes: 15,
    compareMode: 'HASH',
    promptTemplate: 'changed {diff}',
    ...overrides,
  };
}

describe('toInput 键存在性判定', () => {
  it('未带 headers/body/jsonPath 键时均为 undefined（未下发）', () => {
    const input = toInput({ name: 'x' });
    expect('headers' in input).toBe(true);
    expect(input.headers).toBeUndefined();
    expect(input.body).toBeUndefined();
    expect(input.jsonPath).toBeUndefined();
  });

  it('显式 null 表示清空', () => {
    const input = toInput({ headers: null, body: null, jsonPath: null });
    expect(input.headers).toBeNull();
    expect(input.body).toBeNull();
    expect(input.jsonPath).toBeNull();
  });

  it('headers 为非对象时报参数错误', () => {
    expect(() => toInput({ headers: 'x' as unknown })).toThrow(/headers 必须为对象/);
    expect(() => toInput({ headers: [] as unknown })).toThrow(/headers 必须为对象/);
  });

  it('解析 triggerMode；缺省为 undefined（服务层归一化为 NEW_SESSION）', () => {
    expect(toInput({ triggerMode: 'REUSE_SESSION' }).triggerMode).toBe('REUSE_SESSION');
    expect(toInput({ triggerMode: 'new_session' }).triggerMode).toBe('new_session');
    expect(toInput({}).triggerMode).toBeUndefined();
  });

  it('解析 copyFrom：正整数放行，0/负数/小数/非数字拒绝', () => {
    expect(toInput({ copyFrom: 5 }).copyFrom).toBe(5);
    expect(toInput({ copyFrom: '7' }).copyFrom).toBe(7);
    expect(toInput({}).copyFrom).toBeUndefined();
    expect(() => toInput({ copyFrom: 0 })).toThrow(/copyFrom 必须为正整数/);
    expect(() => toInput({ copyFrom: -1 })).toThrow(/copyFrom 必须为正整数/);
    expect(() => toInput({ copyFrom: 1.5 })).toThrow(/copyFrom 必须为正整数/);
    expect(() => toInput({ copyFrom: 'abc' })).toThrow(/copyFrom 必须为正整数/);
  });

  it('reuseSessionId 刻意不解析（指针系统维护，防伪造指向他人生效中的会话）', () => {
    const input = toInput({ reuseSessionId: 42 });
    expect('reuseSessionId' in input).toBe(false);
  });

  it('specifiedSessionId 三态：未下发 undefined / null 清空 / 正整数指定（V197）', () => {
    expect(toInput({}).specifiedSessionId).toBeUndefined();
    expect(toInput({ specifiedSessionId: null }).specifiedSessionId).toBeNull();
    expect(toInput({ specifiedSessionId: 42 }).specifiedSessionId).toBe(42);
  });

  it('specifiedSessionId 非法值拒绝（0/负数/小数/非数字）', () => {
    expect(() => toInput({ specifiedSessionId: 0 })).toThrow(/specifiedSessionId 必须为正整数或 null/);
    expect(() => toInput({ specifiedSessionId: -1 })).toThrow(/specifiedSessionId 必须为正整数或 null/);
    expect(() => toInput({ specifiedSessionId: 1.5 })).toThrow(/specifiedSessionId 必须为正整数或 null/);
    expect(() => toInput({ specifiedSessionId: 'abc' as unknown })).toThrow(/specifiedSessionId 必须为正整数或 null/);
  });

  it('autoPauseThreshold 三态：未下发 undefined / null 关闭 / 数值开启（V243）', () => {
    expect(toInput({}).autoPauseThreshold).toBeUndefined();
    expect(toInput({ autoPauseThreshold: null }).autoPauseThreshold).toBeNull();
    expect(toInput({ autoPauseThreshold: 5 }).autoPauseThreshold).toBe(5);
    expect(toInput({ autoPauseThreshold: '7' }).autoPauseThreshold).toBe(7);
  });

  it('autoPauseThreshold 非数字垃圾值拒绝（范围校验在 service 层）', () => {
    expect(() => toInput({ autoPauseThreshold: 'abc' })).toThrow(/autoPauseThreshold 必须为/);
  });

  it('busyMode 三态与类型校验（V244）：缺省/null 未下发、字符串透传、其它类型拒绝', () => {
    expect(toInput({}).busyMode).toBeUndefined();
    expect(toInput({ busyMode: null }).busyMode).toBeUndefined();
    expect(toInput({ busyMode: 'QUEUE' }).busyMode).toBe('QUEUE');
    expect(toInput({ busyMode: 'interrupt' }).busyMode).toBe('interrupt');
    expect(() => toInput({ busyMode: 123 })).toThrow(/忙时行为仅支持 QUEUE\/INTERRUPT/);
    expect(() => toInput({ busyMode: true })).toThrow(/忙时行为仅支持 QUEUE\/INTERRUPT/);
    expect(() => toInput({ busyMode: { mode: 'QUEUE' } })).toThrow(/忙时行为仅支持 QUEUE\/INTERRUPT/);
  });
});

/** 仓库约定：业务失败返回 HTTP 200，错误码/原因在响应体上。 */
function failureOf(res: { json: () => unknown }): { code: number; message: string } {
  const body = res.json() as { code: number; message: string };
  expect(body.code).not.toBe(0);
  return body;
}

describe('POST /v1/signal-watchers 复制（copyFrom）链路', () => {
  const copyPayload = {
    name: 'src 副本',
    agentId: 3,
    url: 'https://example.com/api',
    method: 'POST',
    promptTemplate: 'changed {diff}',
    intervalMinutes: 15,
    compareMode: 'HASH',
    headers: { Authorization: '******' },
  };

  it('copyFrom 非本人 → 拒绝，不落库', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher(), [
      watcher({
        id: 2, userId: 999, method: 'POST',
        headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer OTHER' })),
        body: cipher.encrypt('{"a":1}'),
      }),
    ]);
    const res = await h.app.inject({ method: 'POST', url: '/v1/signal-watchers', payload: { ...copyPayload, copyFrom: 2 } });
    expect(failureOf(res).message).toContain('哨兵不存在');
    expect(h.watchers.size).toBe(2);
  });

  it('copyFrom 不存在 → 拒绝，不落库', async () => {
    const h = makeHarness(watcher());
    const res = await h.app.inject({ method: 'POST', url: '/v1/signal-watchers', payload: { ...copyPayload, copyFrom: 777 } });
    expect(failureOf(res).message).toContain('哨兵不存在');
    expect(h.watchers.size).toBe(1);
  });

  it('copyFrom 本人：掩码敏感头与 body 从源行解密继承，副本 ACTIVE、基线空、指针空', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher(), [
      watcher({
        id: 2, method: 'POST',
        headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })),
        body: cipher.encrypt('{"k":"v"}'),
        triggerMode: 'REUSE_SESSION',
        reuseSessionId: 42,
      }),
    ]);
    // 刻意不带 body 键：空=沿用源体（技术方案 §3.6.3）
    const res = await h.app.inject({ method: 'POST', url: '/v1/signal-watchers', payload: { ...copyPayload, copyFrom: 2 } });
    expect(res.statusCode).toBe(200);
    const created = h.watchers.get(3)!;
    expect(created.name).toBe('src 副本');
    expect(JSON.parse(h.cipher.decrypt(created.headersJson!))).toEqual({ Authorization: 'Bearer SECRET' });
    expect(h.cipher.decrypt(created.body!)).toBe('{"k":"v"}');
    expect(created.status).toBe('ACTIVE');
    expect(created.lastValueHash).toBeNull();
    expect(created.triggerMode).toBe('NEW_SESSION');
    expect(created.reuseSessionId).toBeNull();
    // 响应视图也不得泄露明文
    expect(JSON.stringify(res.json())).not.toContain('Bearer SECRET');
  });

  it('copyFrom 本人 + 删光请求头行（headers: {}）→ 无请求头', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher(), [
      watcher({
        id: 2, method: 'POST',
        headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })),
        body: cipher.encrypt('{"k":"v"}'),
      }),
    ]);
    const res = await h.app.inject({
      method: 'POST', url: '/v1/signal-watchers',
      payload: { ...copyPayload, headers: {}, body: '{"k":"v"}', copyFrom: 2 },
    });
    expect(res.statusCode).toBe(200);
    expect(h.watchers.get(3)!.headersJson).toBeNull();
  });

  it('掩码键被改名后保存被拒并提示重填（不把 ****** 当凭据落库）', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher(), [
      watcher({
        id: 2, method: 'POST',
        headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })),
        body: cipher.encrypt('{"k":"v"}'),
      }),
    ]);
    const res = await h.app.inject({
      method: 'POST', url: '/v1/signal-watchers',
      payload: { ...copyPayload, headers: { 'X-Api-Key': '******' }, copyFrom: 2 },
    });
    expect(failureOf(res).message).toContain('需要填写新的值');
    expect(h.watchers.size).toBe(2);
  });

  it('POST 复制态 body 留空（键未下发）但源行也无 body → 拒绝（请求体必填）', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher(), [
      watcher({
        id: 2, method: 'POST',
        headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })),
        body: null,
      }),
    ]);
    const res = await h.app.inject({ method: 'POST', url: '/v1/signal-watchers', payload: { ...copyPayload, copyFrom: 2 } });
    expect(failureOf(res).message).toContain('请求体');
  });
});

describe('PUT /v1/signal-watchers/:id 编辑链路（BUG-H/BUG-A/BUG-B 回归）', () => {
  it('只改名称且未下发 headers 时，保留请求头与基线三项', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher({
      headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })),
      lastValueHash: 'abc',
      lastValueSnippet: 'OLD',
      lastChangedAt: '2026-10-11 10:00:00',
    }));
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly() });
    expect(res.statusCode).toBe(200);
    const stored = h.watchers.get(1)!;
    expect(stored.name).toBe('renamed');
    expect(JSON.parse(h.cipher.decrypt(stored.headersJson!))).toEqual({ Authorization: 'Bearer SECRET' });
    expect(stored.lastValueHash).toBe('abc');
    expect(stored.lastValueSnippet).toBe('OLD');
    expect(stored.lastChangedAt).toBe('2026-10-11 10:00:00');
  });

  it('POST 哨兵只改名称且未下发 body 时不报错，body 原样保留', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher({
      method: 'POST',
      body: cipher.encrypt('{"q":"x"}'),
      lastValueHash: 'abc',
    }));
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly({ method: 'POST' }) });
    expect(res.statusCode).toBe(200);
    expect(h.cipher.decrypt(h.watchers.get(1)!.body!)).toBe('{"q":"x"}');
    expect(h.watchers.get(1)!.lastValueHash).toBe('abc');
  });

  it('显式 headers: null 可清空请求头（与 body 语义一致）', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher({ headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })) }));
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly({ headers: null }) });
    expect(res.statusCode).toBe(200);
    expect(h.watchers.get(1)!.headersJson).toBeNull();
  });

  it('显式 headers: {} 同样可清空', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher({ headersJson: cipher.encrypt(JSON.stringify({ Authorization: 'Bearer SECRET' })) }));
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly({ headers: {} }) });
    expect(res.statusCode).toBe(200);
    expect(h.watchers.get(1)!.headersJson).toBeNull();
  });

  it('POST 改成 GET 时清掉库里残留的请求体（BUG-E）', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher({ method: 'POST', body: cipher.encrypt('{"q":"x"}') }));
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly() });
    expect(res.statusCode).toBe(200);
    expect(h.watchers.get(1)!.body).toBeNull();
  });

  it('掩码值按小写归一还原为库内原值（BUG-F）', async () => {
    const cipher = new SignalSecretCipher(SECRET);
    const h = makeHarness(watcher({ headersJson: cipher.encrypt(JSON.stringify({ authorization: 'Bearer SECRET' })) }));
    // 非前端来源按大写头名回传掩码值
    const res = await h.app.inject({
      method: 'PUT', url: '/v1/signal-watchers/1',
      payload: renameOnly({ headers: { Authorization: '******' } }),
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(h.cipher.decrypt(h.watchers.get(1)!.headersJson!))).toEqual({ Authorization: 'Bearer SECRET' });
  });
});

// ── 指定执行会话（V197）端到端：toInput → service → repo 组合链 ──────────────
describe('POST/PUT /v1/signal-watchers 指定执行会话（V197）', () => {
  const seed = watcher();
  const validSessions = [{ id: 42, userId: 7, sessionType: null, executionMode: 'CLOUD', agentId: 3 }];

  it('POST SPECIFIED_SESSION：合法会话落库 specifiedSessionId，视图透出', async () => {
    const h = makeHarness(seed, [], validSessions);
    const res = await h.app.inject({
      method: 'POST', url: '/v1/signal-watchers',
      payload: { name: '盯发布', agentId: 3, url: 'https://example.com/api', method: 'GET', intervalMinutes: 15, compareMode: 'HASH', promptTemplate: 'changed {diff}', triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 42 },
    });
    expect(res.statusCode).toBe(200);
    const created = h.watchers.get(2)!;
    expect(created.triggerMode).toBe('SPECIFIED_SESSION');
    expect(created.specifiedSessionId).toBe(42);
    expect((res.json() as { data: { specifiedSessionId: number | null } }).data.specifiedSessionId).toBe(42);
  });

  it('POST SPECIFIED_SESSION：会话不存在（getSession null）→ 拒绝，不落库', async () => {
    const h = makeHarness(seed);
    const res = await h.app.inject({
      method: 'POST', url: '/v1/signal-watchers',
      payload: { name: '盯发布', agentId: 3, url: 'https://example.com/api', method: 'GET', intervalMinutes: 15, compareMode: 'HASH', promptTemplate: 'changed {diff}', triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 42 },
    });
    expect(failureOf(res).message).toContain('指定的会话不存在');
    expect(h.watchers.size).toBe(1);
  });

  it('PUT 切出指定模式：specifiedSessionId 键不下发也清列（服务端单侧归空）', async () => {
    const h = makeHarness(watcher({ triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 42 }), [], validSessions);
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly({ triggerMode: 'NEW_SESSION' }) });
    expect(res.statusCode).toBe(200);
    expect(h.watchers.get(1)!.triggerMode).toBe('NEW_SESSION');
    expect(h.watchers.get(1)!.specifiedSessionId).toBeNull();
  });

  it('PUT 指定模式下未下发 specifiedSessionId：沿用库值并重校验（会话有效则保存）', async () => {
    const h = makeHarness(watcher({ triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 42 }), [], validSessions);
    const res = await h.app.inject({ method: 'PUT', url: '/v1/signal-watchers/1', payload: renameOnly({ triggerMode: 'SPECIFIED_SESSION' }) });
    expect(res.statusCode).toBe(200);
    expect(h.watchers.get(1)!.specifiedSessionId).toBe(42);
    expect((res.json() as { data: { specifiedSessionId: number | null } }).data.specifiedSessionId).toBe(42);
  });
});

describe('GET /v1/signal-watchers?sessionId= 会话关联筛选', () => {
  it('按 sessionId 筛选指定会话与复用会话哨兵', async () => {
    const h = makeHarness(
      watcher({ id: 1, name: '指定42', triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 42 }),
      [
        watcher({ id: 2, name: '复用42', triggerMode: 'REUSE_SESSION', reuseSessionId: 42 }),
        watcher({ id: 3, name: '其他会话', triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 99 }),
      ],
    );
    const res = await h.app.inject({ method: 'GET', url: '/v1/signal-watchers?sessionId=42' });
    expect(res.statusCode).toBe(200);
    const data = (res.json() as { data: Array<{ id: number; name: string }> }).data;
    expect(data.map((w) => w.id)).toEqual([1, 2]);
  });

  it('sessionId 非正整数时拒绝并返回参数错误', async () => {
    const h = makeHarness(watcher());
    const res = await h.app.inject({ method: 'GET', url: '/v1/signal-watchers?sessionId=abc' });
    expect(failureOf(res).message).toContain('sessionId 必须为正整数');
  });
});
