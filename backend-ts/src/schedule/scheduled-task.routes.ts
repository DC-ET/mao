import type { FastifyInstance } from 'fastify';
import { requireUserId } from '../common/auth.js';
import { sendJson } from '../common/http-error.js';
import { failCode, ok } from '../common/result.js';
import { ErrorCode } from '../common/error-code.js';
import { queryInt, queryOptBool, queryOptInt, queryOptStr } from '../common/request.js';
import type { JwtService } from '../crypto/jwt.service.js';
import type { PermissionService } from '../permission/permission.service.js';
import { BusinessException } from '../common/business-exception.js';
import type { ScheduledTask, ScheduledTaskService } from './scheduled-task.service.js';
import type { SessionService } from '../session/session.service.js';

export interface ScheduledTaskRouteDeps {
  jwt: JwtService;
  service: ScheduledTaskService;
  permission?: PermissionService;
  /** 创建任务时校验所选执行会话（只读「不存在即 null」路径）。 */
  sessionService: Pick<SessionService, 'findSession'>;
}

/** 读门槛：跨用户列表/详情/预览。 */
const READ_PERMISSION = 'scheduled-task:read';
/** 写门槛：编辑、启停、删除他人任务。 */
const WRITE_PERMISSION = 'scheduled-task:write';
/** 跨用户列表单页上限（管理端「全部任务」）：与 usage 列表同口径。 */
const SCHEDULED_TASK_PAGE_SIZE_MAX = 100;

export function registerScheduledTaskRoutes(app: FastifyInstance, deps: ScheduledTaskRouteDeps): void {
  /** 未接 permission 时视为无管理旁路（本人任务仍可操作）。 */
  async function hasPermission(userId: number, code: string): Promise<boolean> {
    return deps.permission ? await deps.permission.hasPermission(userId, code) : false;
  }

  /**
   * 创建请求体白名单解析：只读 8 个字段，其余（userId / agentId / status / id 等）一律忽略。
   * 名称 / 提示词 / Cron / 可靠性范围等业务校验仍交给 service.createTask，不复制第二套规则。
   */
  function parseCreateTaskBody(raw: unknown): {
    sessionId: number;
    name: string;
    prompt: string;
    cronExpression: string;
    once?: boolean;
    reliability: { retryMax?: number; retryIntervalMinutes?: number; missedPolicy?: string };
  } {
    const body = (raw != null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    if (typeof body.sessionId !== 'number' || !Number.isInteger(body.sessionId) || body.sessionId <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'sessionId 必须为正整数');
    }
    if (typeof body.name !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'name 必须为字符串');
    }
    if (typeof body.prompt !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'prompt 必须为字符串');
    }
    if (typeof body.cronExpression !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'cronExpression 必须为字符串');
    }
    let once: boolean | undefined;
    if (body.once != null) {
      if (typeof body.once !== 'boolean') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'once 必须为布尔值');
      }
      once = body.once;
    }
    const reliability: { retryMax?: number; retryIntervalMinutes?: number; missedPolicy?: string } = {};
    if (body.retryMax != null) {
      if (typeof body.retryMax !== 'number') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'retryMax 必须为数字');
      }
      reliability.retryMax = body.retryMax;
    }
    if (body.retryIntervalMinutes != null) {
      if (typeof body.retryIntervalMinutes !== 'number') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'retryIntervalMinutes 必须为数字');
      }
      reliability.retryIntervalMinutes = body.retryIntervalMinutes;
    }
    if (body.missedPolicy != null) {
      if (typeof body.missedPolicy !== 'string') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'missedPolicy 必须为字符串');
      }
      reliability.missedPolicy = body.missedPolicy;
    }
    return { sessionId: body.sessionId, name: body.name, prompt: body.prompt, cronExpression: body.cronExpression, once, reliability };
  }

  /**
   * 会话可执行性校验（D1）：本人、未归档主会话、agentId 非空；允许 LOCAL（设备在线时执行）。
   * 归属不匹配与不存在统一按「指定的会话不存在」，不泄露会话存在性。
   */
  async function requireCreatableSession(sessionId: number, userId: number): Promise<{ agentId: number }> {
    const session = await deps.sessionService.findSession(sessionId);
    if (session == null || session.userId !== userId) {
      throw new BusinessException(ErrorCode.SESSION_NOT_FOUND, '指定的会话不存在');
    }
    if (session.sharedWorkspaceId != null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '共享会话不支持绑定定时任务');
    }
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '定时任务仅支持主会话');
    }
    if (session.status === 'ARCHIVED') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '定时任务不支持绑定已归档会话，请先恢复或重新选择');
    }
    if (session.agentId == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '所选会话未绑定智能体，无法创建定时任务');
    }
    return { agentId: session.agentId };
  }

  // 登录用户为本人创建定时任务：归属取 JWT，agentId 取所选会话，创建即 ACTIVE。
  // 不要求 scheduled-task:write（该权限只用于跨用户编辑 / 启停 / 删除 / 立即执行）。
  app.post('/v1/scheduled-tasks', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const payload = parseCreateTaskBody(req.body);
    const { agentId } = await requireCreatableSession(payload.sessionId, userId);
    const hasReliability = Object.keys(payload.reliability).length > 0;
    const task = hasReliability
      ? await deps.service.createTask(
        userId, agentId, payload.sessionId, payload.name, payload.prompt, payload.cronExpression, payload.once, payload.reliability,
      )
      : await deps.service.createTask(
        userId, agentId, payload.sessionId, payload.name, payload.prompt, payload.cronExpression, payload.once,
      );
    // createTask 返回的是内存构造对象，不含 DB 默认回填的 finished / createdAt / 可靠性默认值等；
    // 回读一次拿到与 GET /v1/scheduled-tasks 列表行同形的完整行。
    // 回读失败不能把「已创建成功」渲染成失败（否则用户会重试产生重复任务）：null / 异常一律回退内存对象。
    let full: ScheduledTask | null = null;
    if (task.id != null) {
      try {
        full = await deps.service.getById(task.id);
        if (full == null) {
          console.warn(`定时任务已创建但回读为空，回退内存对象: id=${task.id}`);
        }
      } catch (error) {
        console.warn(`定时任务已创建但回读失败，回退内存对象: id=${task.id}`, error);
      }
    }
    sendJson(reply, 200, ok(full ?? task));
  });

  app.get('/v1/scheduled-tasks', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const rawSessionId = queryOptStr(req, 'sessionId');
    if (rawSessionId != null) {
      const sessionId = Number(rawSessionId);
      if (!Number.isInteger(sessionId) || sessionId <= 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'sessionId 必须为正整数');
      }
      sendJson(reply, 200, ok(await deps.service.listByUserAndSession(userId, sessionId)));
      return;
    }
    sendJson(reply, 200, ok(await deps.service.listByUser(userId)));
  });

  app.get('/v1/scheduled-tasks/all', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    if (deps.permission && !(await hasPermission(userId, READ_PERMISSION))) {
      throw new BusinessException(ErrorCode.FORBIDDEN);
    }
    const page = queryInt(req, 'pageNum', 1);
    // 与 signal（200）/ usage（100）同口径补上限：此前 pageSize 无钳制可一次拉全表。
    const size = Math.min(queryInt(req, 'pageSize', 20), SCHEDULED_TASK_PAGE_SIZE_MAX);
    const status = queryOptStr(req, 'status');
    if (status != null && status !== 'ACTIVE' && status !== 'PAUSED') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'status 只能为 ACTIVE 或 PAUSED');
    }
    sendJson(reply, 200, ok(await deps.service.listAll(page, size, {
      keyword: queryOptStr(req, 'keyword'),
      userId: queryOptInt(req, 'userId') ?? null,
      agentId: queryOptInt(req, 'agentId') ?? null,
      status,
      finished: queryOptBool(req, 'finished') ?? null,
    })));
  });

  /**
   * Cron 表达式预览：只读语义，用同一套解析（含 Spring `?` 兼容）与同一时区算未来触发时间。
   * 非法表达式返回 ok + valid:false，不抛异常——编辑过程中输到一半属预期状态，不该弹全局错误。
   * 纯计算端点（不触碰任何数据）：登录即可用。原 scheduled-task:read 门是「跨用户读」语义，
   * 会把默认角色用户挡在桌面端编辑预览之外（该端点本就为「编辑过程中输到一半」设计）。
   */
  app.post('/v1/scheduled-tasks/cron-preview', async (req, reply) => {
    requireUserId(req, deps.jwt);
    const body = (req.body ?? {}) as { expression?: unknown; count?: unknown };
    if (typeof body.expression !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'expression 必须为字符串');
    }
    const count = body.count == null ? 3 : Number(body.count);
    if (!Number.isFinite(count)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'count 必须为数字');
    }
    sendJson(reply, 200, ok(deps.service.previewCron(body.expression, count)));
  });

  app.get('/v1/scheduled-tasks/:id', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const id = Number((req.params as { id: string }).id);
    const task = await deps.service.getById(id);
    if (task == null) {
      sendJson(reply, 200, failCode(ErrorCode.SCHEDULED_TASK_NOT_FOUND));
      return;
    }
    if (task.userId !== userId && !(await hasPermission(userId, READ_PERMISSION))) {
      sendJson(reply, 200, failCode(ErrorCode.SCHEDULED_TASK_ACCESS_DENIED));
      return;
    }
    sendJson(reply, 200, ok(task));
  });

  app.put('/v1/scheduled-tasks/:id', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const id = Number((req.params as { id: string }).id);
    const body = (req.body ?? {}) as {
      name?: string;
      prompt?: string;
      cronExpression?: string;
      status?: string;
      once?: boolean;
      retryMax?: number;
      retryIntervalMinutes?: number;
      missedPolicy?: string;
    };
    const allowNonOwner = await hasPermission(userId, WRITE_PERMISSION);
    sendJson(reply, 200, ok(await deps.service.updateTask(id, userId, body.name, body.prompt, body.cronExpression, body.status, body.once, {
      allowNonOwner,
      retryMax: body.retryMax,
      retryIntervalMinutes: body.retryIntervalMinutes,
      missedPolicy: body.missedPolicy,
    })));
  });

  // 手动「立即执行」：属主或 scheduled-task:write（与 PUT/DELETE 同门）。执行异步进行，
  // 同步返回触发凭据 { taskId, sessionId, fireTime }；不改写计划档期 / 不完结一次性任务 / 不计连续失败，
  // 详见 docs/plan/2026-11/2026-11-03-scheduled-task-run-now-technical-design.md。
  app.post('/v1/scheduled-tasks/:id/run', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const id = Number((req.params as { id: string }).id);
    const allowNonOwner = await hasPermission(userId, WRITE_PERMISSION);
    sendJson(reply, 200, ok(await deps.service.runNow(id, userId, { allowNonOwner })));
  });

  app.get('/v1/scheduled-tasks/:id/runs', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const id = Number((req.params as { id: string }).id);
    const task = await deps.service.getById(id);
    if (task == null) {
      sendJson(reply, 200, failCode(ErrorCode.SCHEDULED_TASK_NOT_FOUND));
      return;
    }
    if (task.userId !== userId && !(await hasPermission(userId, READ_PERMISSION))) {
      sendJson(reply, 200, failCode(ErrorCode.SCHEDULED_TASK_ACCESS_DENIED));
      return;
    }
    const rawLimit = queryInt(req, 'limit', 20);
    sendJson(reply, 200, ok(await deps.service.listRuns(id, userId, rawLimit, {
      allowNonOwner: task.userId !== userId,
    })));
  });

  app.delete('/v1/scheduled-tasks/:id', async (req, reply) => {
    const userId = requireUserId(req, deps.jwt);
    const id = Number((req.params as { id: string }).id);
    const allowNonOwner = await hasPermission(userId, WRITE_PERMISSION);
    await deps.service.deleteTask(id, userId, { allowNonOwner });
    sendJson(reply, 200, ok(null));
  });
}
