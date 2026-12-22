import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { ErrorCode } from '../common/error-code.js';
import { BusinessException } from '../common/business-exception.js';
import { registerScheduledTaskRoutes } from './scheduled-task.routes.js';
import type { Session } from '../domain/types.js';
import type { ScheduledTask } from './scheduled-task.service.js';

const USER_ID = 7;
const TOKEN = 't';
const VALID_BODY = {
  sessionId: 12,
  name: '每日汇总',
  prompt: '汇总昨天的销售数据',
  cronExpression: '0 0 9 * * ?',
};

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 12, userId: USER_ID, agentId: 9, title: '每日汇总', status: 'ACTIVE',
    sessionType: 'NORMAL', executionMode: 'CLOUD', ...overrides,
  };
}

const CREATED_TASK: ScheduledTask = {
  id: 42, userId: USER_ID, agentId: 9, sessionId: 12,
  name: '每日汇总', prompt: '汇总昨天的销售数据', cronExpression: '0 0 9 * * ?',
  once: 0, status: 'ACTIVE', fireCount: 0, nextFireTime: '2026-12-23 09:00:00',
};

const FULL_TASK: ScheduledTask = {
  ...CREATED_TASK,
  lastFireTime: null, lastExecutionStatus: null, finished: 0, finishedAt: null,
  consecutiveFailures: 0, retryMax: 2, retryIntervalMinutes: 5, missedPolicy: 'RUN_ONCE',
  createdAt: '2026-12-22 09:30:00', updatedAt: '2026-12-22 09:30:00',
};

function buildApp(opts: {
  session?: Session | null;
  createTask?: ReturnType<typeof vi.fn>;
  getById?: ReturnType<typeof vi.fn>;
} = {}) {
  const app = Fastify();
  app.setErrorHandler(handleError);
  const createTask = opts.createTask ?? vi.fn(async () => ({ ...CREATED_TASK }));
  const findSession = vi.fn(async () => (opts.session === undefined ? session() : opts.session));
  const getById = opts.getById ?? vi.fn(async () => ({ ...FULL_TASK }));
  registerScheduledTaskRoutes(app, {
    jwt: { validateAccessToken: () => true, getUserIdFromToken: () => USER_ID } as never,
    service: { createTask, getById } as never,
    sessionService: { findSession } as never,
  });
  return { app, createTask, findSession, getById };
}

async function postCreate(
  app: ReturnType<typeof Fastify>,
  payload: unknown = VALID_BODY,
  token: string | null = TOKEN,
): Promise<{ code: number; message?: string; data?: ScheduledTask }> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/scheduled-tasks',
    headers: token == null ? {} : { authorization: `Bearer ${token}` },
    payload: payload as Record<string, unknown>,
  });
  return JSON.parse(res.body) as { code: number; message?: string; data?: ScheduledTask };
}

describe('POST /v1/scheduled-tasks', () => {
  it('成功创建：归属取 JWT、agentId 取会话、回读完整行返回', async () => {
    const { app, createTask, getById } = buildApp();
    const res = await postCreate(app);
    expect(res.code).toBe(0);
    // sendJson 走 toJacksonJson，null 字段不输出（与列表接口同口径）
    expect(res.data).toEqual({
      ...FULL_TASK,
      lastFireTime: undefined,
      lastExecutionStatus: undefined,
      finishedAt: undefined,
    });
    expect(createTask).toHaveBeenCalledTimes(1);
    const args = createTask.mock.calls[0];
    expect(args.slice(0, 7)).toEqual([USER_ID, 9, 12, '每日汇总', '汇总昨天的销售数据', '0 0 9 * * ?', undefined]);
    expect(args).toHaveLength(7);
    expect(getById).toHaveBeenCalledWith(42);
    await app.close();
  });

  it('显式 once 与可靠性字段透传为第 7 / 第 8 参', async () => {
    const { app, createTask } = buildApp();
    const res = await postCreate(app, {
      ...VALID_BODY,
      once: true,
      retryMax: 3,
      retryIntervalMinutes: 10,
      missedPolicy: 'SKIP',
    });
    expect(res.code).toBe(0);
    const args = createTask.mock.calls[0];
    expect(args[6]).toBe(true);
    expect(args[7]).toEqual({ retryMax: 3, retryIntervalMinutes: 10, missedPolicy: 'SKIP' });
    await app.close();
  });

  it('getById 返回 null 时回退返回 createTask 的内存对象', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { app } = buildApp({ getById: vi.fn(async () => null) });
      const res = await postCreate(app);
      expect(res.code).toBe(0);
      expect(res.data).toEqual(CREATED_TASK);
      await app.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('getById 抛异常时仍返回成功（回退内存对象，避免已落库却提示失败）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { app } = buildApp({ getById: vi.fn(async () => { throw new Error('db down'); }) });
      const res = await postCreate(app);
      expect(res.code).toBe(0);
      expect(res.data).toEqual(CREATED_TASK);
      await app.close();
    } finally {
      warn.mockRestore();
    }
  });

  it('显式 once=false 透传且不附带可靠性参数', async () => {
    const { app, createTask } = buildApp();
    const res = await postCreate(app, { ...VALID_BODY, once: false });
    expect(res.code).toBe(0);
    const args = createTask.mock.calls[0];
    expect(args[6]).toBe(false);
    expect(args).toHaveLength(7);
    await app.close();
  });

  it('只传部分可靠性字段时只透传已传字段', async () => {
    const { app, createTask } = buildApp();
    const res = await postCreate(app, { ...VALID_BODY, retryMax: 0 });
    expect(res.code).toBe(0);
    const args = createTask.mock.calls[0];
    expect(args[6]).toBeUndefined();
    expect(args[7]).toEqual({ retryMax: 0 });
    await app.close();
  });

  it('请求体为数组 / 非对象时按缺失必填字段拒绝', async () => {
    const { app, createTask, findSession } = buildApp();
    const res = await postCreate(app, []);
    expect(res.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(findSession).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
    await app.close();
  });

  it('请求体夹带 userId / agentId / status / id 等字段被忽略', async () => {
    const { app, createTask } = buildApp();
    const res = await postCreate(app, {
      ...VALID_BODY,
      userId: 999, agentId: 1, status: 'PAUSED', id: 555, finished: 1, fireCount: 99,
    });
    expect(res.code).toBe(0);
    const args = createTask.mock.calls[0];
    expect(args[0]).toBe(USER_ID);
    expect(args[1]).toBe(9);
    expect(args[2]).toBe(12);
    await app.close();
  });

  it.each<[string, Session]>([
    ['LOCAL 主会话', session({ executionMode: 'LOCAL' })],
    ['历史缺失 sessionType 的主会话', session({ sessionType: undefined })],
  ])('%s 允许创建', async (_name, s) => {
    const { app, createTask } = buildApp({ session: s });
    const res = await postCreate(app);
    expect(res.code).toBe(0);
    expect(createTask).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it.each([
    ['不存在', null, ErrorCode.SESSION_NOT_FOUND],
    ['他人会话', session({ userId: USER_ID + 1 }), ErrorCode.SESSION_NOT_FOUND],
    ['子代理会话', session({ sessionType: 'SUBAGENT' }), ErrorCode.PARAM_INVALID],
    ['边路任务', session({ sessionType: 'SIDE_TASK' }), ErrorCode.PARAM_INVALID],
    ['已归档', session({ status: 'ARCHIVED' }), ErrorCode.PARAM_INVALID],
    ['未绑定 Agent', session({ agentId: null }), ErrorCode.PARAM_INVALID],
  ])('会话校验 %s 拒绝且不创建任务', async (_name, s, errorCode) => {
    const { app, createTask } = buildApp({ session: s });
    const res = await postCreate(app);
    expect(res.code).toBe(errorCode.code);
    expect(createTask).not.toHaveBeenCalled();
    await app.close();
  });

  it('他人会话与不存在统一文案「指定的会话不存在」', async () => {
    const { app } = buildApp({ session: session({ userId: USER_ID + 1 }) });
    const res = await postCreate(app);
    expect(res.message).toBe('指定的会话不存在');
    await app.close();
  });

  it.each([
    ['sessionId 缺失', { ...VALID_BODY, sessionId: undefined }],
    ['sessionId 为 0', { ...VALID_BODY, sessionId: 0 }],
    ['sessionId 为负数', { ...VALID_BODY, sessionId: -1 }],
    ['sessionId 为小数', { ...VALID_BODY, sessionId: 1.5 }],
    ['sessionId 为字符串', { ...VALID_BODY, sessionId: '12' }],
    ['name 非字符串', { ...VALID_BODY, name: 123 }],
    ['prompt 非字符串', { ...VALID_BODY, prompt: null }],
    ['cronExpression 非字符串', { ...VALID_BODY, cronExpression: 9 }],
    ['once 非布尔', { ...VALID_BODY, once: 'true' }],
    ['retryMax 非数字', { ...VALID_BODY, retryMax: '3' }],
    ['retryIntervalMinutes 非数字', { ...VALID_BODY, retryIntervalMinutes: '5' }],
    ['missedPolicy 非字符串', { ...VALID_BODY, missedPolicy: 1 }],
  ])('请求体非法（%s）→ PARAM_INVALID 且不查会话、不创建', async (_name, payload) => {
    const { app, createTask, findSession } = buildApp();
    const res = await postCreate(app, payload);
    expect(res.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(findSession).not.toHaveBeenCalled();
    expect(createTask).not.toHaveBeenCalled();
    await app.close();
  });

  it('服务层业务异常原样透传且不触发回读', async () => {
    const createTask = vi.fn(async () => {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '无效的 cron 表达式: bad');
    });
    const { app, getById } = buildApp({ createTask });
    const res = await postCreate(app);
    expect(res.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(res.message).toBe('无效的 cron 表达式: bad');
    expect(getById).not.toHaveBeenCalled();
    await app.close();
  });

  it('未登录 → 1001', async () => {
    const { app, createTask } = buildApp();
    const res = await postCreate(app, VALID_BODY, null);
    expect(res.code).toBe(ErrorCode.UNAUTHORIZED.code);
    expect(createTask).not.toHaveBeenCalled();
    await app.close();
  });
});
