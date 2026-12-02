import type { FastifyInstance } from 'fastify';
import { requireAnyRequestPermission, requireRequestPermission, sendOk } from '../common/http-error.js';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { collectEntityIds, parseEntityId, pathId, queryInt, queryOptBool, queryOptInt, queryOptStr } from '../common/request.js';
import { javaLocalDateTimeString } from '../common/datetime.js';
import type { SessionService } from './session.service.js';
import type { ActivityService } from './activity.service.js';
import type { SessionTodoRepository, SubagentExecutionRepository } from './activity.repository.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';
import type {
  AgentLookup,
  AgentRef,
  ApprovalRegistry,
  AskUserQuestionsRegistry,
  LlmModelLookup,
  Session,
  UserLookup,
} from './types.js';
import { emptyQuestionRegistry } from './types.js';
import { compactAdminTranscript } from './admin-message-compact.js';
import {
  indexSubagentExecutions,
  toAdminSessionVO,
  toCompactionEventVO,
  toInFlightToolCallsMessageVOs,
  toMessageVOList,
  toPendingAskUserQuestionsMessageVOs,
  toProgressNoteVO,
  toTodoVO,
} from './session-vo.js';
import type { InFlightToolRegistry } from '../harness/core/in-flight-tool-registry.js';
import type {
  FailedSessionRecoveryPreview,
  FailedSessionRecoveryRunResult,
} from './failed-session-recovery.service.js';

export interface AdminSessionRouteDeps {
  sessionService: SessionService;
  userLookup: UserLookup;
  agentLookup: AgentLookup;
  modelLookup: LlmModelLookup;
  activityService: ActivityService;
  todoRepo: SessionTodoRepository;
  subagentExecutionRepo: SubagentExecutionRepository;
  approvalRegistry: ApprovalRegistry;
  sessionCompactionEventService: SessionCompactionEventService;
  permissionService: { hasPermission(userId: number, code: string): Promise<boolean> };
  askUserQuestionsRegistry?: AskUserQuestionsRegistry;
  inFlightToolRegistry?: InFlightToolRegistry;
  /**
   * 失败会话批量恢复：可选依赖，未注入时预览返回空清单、执行返回业务错误。
   * 历史请求里的 scope（QUOTA / ALL_402_403）已忽略，不再按错误类型收窄。
   */
  failedSessionRecovery?: {
    preview(windowHours: number): Promise<FailedSessionRecoveryPreview>;
    run(sessionIds: number[]): Promise<FailedSessionRecoveryRunResult>;
  };
}

/** windowHours 合法范围（§4.5.1）：1–168 小时，越界收紧到边界而不是报错（界面只发预设档）。 */
const RECOVERY_WINDOW_DEFAULT = 24;
const RECOVERY_WINDOW_MIN = 1;
const RECOVERY_WINDOW_MAX = 168;

function parseSessionIds(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'sessionIds 必须是数组');
  }
  const ids = raw.map((item) => Number(item));
  if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'sessionIds 必须是正整数');
  }
  return ids;
}

export function registerAdminSessionRoutes(app: FastifyInstance, deps: AdminSessionRouteDeps): void {
  const { sessionService, userLookup, agentLookup, modelLookup, permissionService } = deps;
  const questionRegistry = deps.askUserQuestionsRegistry ?? emptyQuestionRegistry();
  const requireRead = (request: Parameters<typeof requireRequestPermission>[1]) =>
    requireRequestPermission(permissionService, request, 'session:read');
  const requireWrite = (request: Parameters<typeof requireRequestPermission>[1]) =>
    requireRequestPermission(permissionService, request, 'session:write');
  // 用户/Agent 下拉被会话、定时任务、调用流水、审计共用，只认 session:read 会让其他页面筛选器为空。
  const requireUserOptions = (request: Parameters<typeof requireAnyRequestPermission>[1]) =>
    requireAnyRequestPermission(permissionService, request, ['session:read', 'scheduled-task:read', 'llm-call:read', 'audit:read']);
  const requireAgentOptions = (request: Parameters<typeof requireAnyRequestPermission>[1]) =>
    requireAnyRequestPermission(permissionService, request, ['session:read', 'scheduled-task:read', 'llm-call:read']);

  async function batchLoadUsers(sessions: Session[]) {
    const ids = collectEntityIds(sessions.map((s) => s.userId));
    if (ids.length === 0) return new Map<number, Awaited<ReturnType<UserLookup['findByIds']>>[number]>();
    const users = await userLookup.findByIds(ids);
    return new Map(users.map((u) => [parseEntityId(u.id) ?? u.id, u]));
  }

  async function batchLoadAgents(sessions: Session[]) {
    const ids = collectEntityIds(sessions.map((s) => s.agentId));
    if (ids.length === 0) return new Map<number, AgentRef>();
    const agents = await agentLookup.findByIds(ids);
    return new Map(agents.map((a) => [parseEntityId(a.id) ?? a.id, a]));
  }

  async function batchLoadModels(sessions: Session[], agentMap: Map<number, AgentRef>) {
    const map = new Map<number, NonNullable<Awaited<ReturnType<LlmModelLookup['findById']>>>>();
    // 会话显式模型 + Agent 默认模型一并加载（VO 展示回退链需要）
    const agentModelIds = [...agentMap.values()]
      .map((a) => a.defaultModelId)
      .filter((id): id is number => id != null);
    const ids = collectEntityIds([...sessions.map((s) => s.modelId), ...agentModelIds]);
    if (ids.length > 0) {
      for (const m of await modelLookup.findByIds(ids)) map.set(parseEntityId(m.id) ?? m.id, m);
    }
    const defaultModel = await modelLookup.findDefault();
    if (defaultModel != null) map.set(0, defaultModel);
    return map;
  }

  /** 等待用户回答（ask_user_questions）的会话计数：内存态，phase 仍为 RUNNING，需单独透出给管理端展示。 */
  function countPendingQuestions(sessions: Session[]): Map<number, number> {
    return questionRegistry.countPendingBySessionIds(collectEntityIds(sessions.map((s) => s.id)));
  }

  app.get('/v1/admin/sessions/options/users', async (request, reply) => {
    await requireUserOptions(request);
    const users = await userLookup.listOptions();
    return sendOk(reply, users.map((u) => ({
      id: u.id,
      username: u.username,
      displayName: u.displayName,
    })));
  });

  app.get('/v1/admin/sessions/options/agents', async (request, reply) => {
    await requireAgentOptions(request);
    const agents = await agentLookup.listOptions();
    return sendOk(reply, agents.map((a) => ({ id: a.id, name: a.name })));
  });

  app.get('/v1/admin/sessions', async (request, reply) => {
    await requireRead(request);
    const page = queryInt(request, 'page', 1);
    const size = queryInt(request, 'size', 20);
    const pageResult = await sessionService.listSessionsForAdmin(
      page,
      size,
      queryOptInt(request, 'userId'),
      queryOptInt(request, 'agentId'),
      queryOptStr(request, 'executionMode'),
      queryOptStr(request, 'phase'),
      queryOptStr(request, 'keyword'),
      queryOptStr(request, 'status'),
      queryOptStr(request, 'messageScope'),
      queryOptStr(request, 'source'),
      {
        // 活跃时间窗：默认最近 7 天（后端兜底），range=ALL 显式放宽到全部时间
        range: queryOptStr(request, 'range'),
        dateFrom: queryOptStr(request, 'dateFrom'),
        dateTo: queryOptStr(request, 'dateTo'),
      },
    );
    const records = pageResult.records;
    const userMap = await batchLoadUsers(records);
    const agentMap = await batchLoadAgents(records);
    const modelMap = await batchLoadModels(records, agentMap);
    const voList = records.map((s) => toAdminSessionVO(
      s,
      userMap,
      agentMap,
      modelMap,
      s.id != null ? pageResult.matchSnippets?.[s.id] : undefined,
    ));
    const questionCounts = countPendingQuestions(records);
    for (const vo of voList) {
      vo.pendingQuestionCount = questionCounts.get(vo.id!) ?? 0;
    }
    return sendOk(reply, {
      records: voList,
      total: pageResult.total,
      page: pageResult.current,
      size: pageResult.size,
    });
  });

  app.get('/v1/admin/sessions/:id', async (request, reply) => {
    await requireRead(request);
    const session = await sessionService.getSession(pathId(request));
    const single = [session];
    const agentMap = await batchLoadAgents(single);
    const vo = toAdminSessionVO(
      session,
      await batchLoadUsers(single),
      agentMap,
      await batchLoadModels(single, agentMap),
    );
    vo.pendingQuestionCount = countPendingQuestions(single).get(parseEntityId(session.id) ?? 0) ?? 0;
    return sendOk(reply, vo);
  });

  app.get('/v1/admin/sessions/:id/messages', async (request, reply) => {
    await requireRead(request);
    const id = pathId(request);
    const roundLimit = queryOptInt(request, 'roundLimit') ?? 5;
    const beforeMessageId = queryOptInt(request, 'beforeMessageId') ?? null;
    // compact：详情页不展示 diff，工具卡片也只画出截断后的输出；图片附件同样不内联，
    // 由 /messages/:messageId/attachments/:index 按需取。导出仍走完整载荷。
    const compact = queryOptBool(request, 'compact') === true;
    const page = await sessionService.getMessagesByRounds(id, roundLimit, beforeMessageId, {
      compactMedia: compact,
    });
    const messageIds = page.messages.map((m) => m.id!);
    const changesByMsg = compact
      ? await sessionService.getFileChangeSummariesByMessageIds(id, messageIds)
      : await sessionService.getFileChangesByMessageIds(id, messageIds);
    const messages = compact ? compactAdminTranscript(page.messages) : page.messages;
    const vos = toMessageVOList(messages, changesByMsg);
    // 等待回复中的 ask_user_questions 与正在执行的工具调用都尚未随整轮落库，
    // 从内存注册表补进行中卡片（仅最新一页）
    if (beforeMessageId == null) {
      vos.push(...toPendingAskUserQuestionsMessageVOs(questionRegistry.getPendingForSession(id)));
      vos.push(...toInFlightToolCallsMessageVOs(deps.inFlightToolRegistry?.listForSession(id) ?? []));
    }
    const vo: {
      messages: ReturnType<typeof toMessageVOList>;
      hasMore: boolean;
      nextBeforeMessageId: number | null;
      compactionEvents?: ReturnType<typeof toCompactionEventVO>[];
      progressNotes?: ReturnType<typeof toProgressNoteVO>[];
    } = {
      messages: vos,
      hasMore: page.hasMore,
      nextBeforeMessageId: page.nextBeforeMessageId,
    };
    // 与用户端一致：压缩标记和进展播报只随首屏下发，翻更早轮次时不重复携带。
    if (beforeMessageId == null) {
      vo.compactionEvents = (await deps.sessionCompactionEventService.listBySessionId(id)).map(toCompactionEventVO);
      vo.progressNotes = (await deps.activityService.listProgressNotes(id))
        .slice()
        .reverse()
        .map(toProgressNoteVO);
    }
    return sendOk(reply, vo);
  });

  app.get('/v1/admin/sessions/:id/todos', async (request, reply) => {
    await requireRead(request);
    const todos = await deps.todoRepo.listBySession(pathId(request));
    return sendOk(reply, todos.map(toTodoVO));
  });

  // 完整播报审计历史：records 按 id 倒序；nextBeforeId 非空时作为下一页 beforeId，空串/null 表示读完。
  app.get('/v1/admin/sessions/:id/progress-notes', async (request, reply) => {
    await requireRead(request);
    const id = pathId(request);
    const beforeId = queryOptInt(request, 'beforeId') ?? null;
    if (beforeId != null && (!Number.isSafeInteger(beforeId) || beforeId <= 0)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'beforeId 必须为正整数');
    }
    const limit = Math.max(1, Math.min(queryInt(request, 'limit', 50), 200));
    const page = await deps.activityService.listProgressNotesPage(id, beforeId, limit);
    return sendOk(reply, {
      records: page.records.map(toProgressNoteVO),
      nextBeforeId: page.nextBeforeId,
    });
  });

  app.get('/v1/admin/sessions/:id/side-tasks', async (request, reply) => {
    await requireRead(request);
    const id = pathId(request);
    const session = await sessionService.getSession(id);
    const userId = session.userId!;
    // recursive=1：平铺根主会话树下的全部后代边路任务（updated_at 降序）；缺省保持直接子级口径。
    const sideTasks = queryOptBool(request, 'recursive') === true
      ? await sessionService.listDescendantSideTaskSessions(id, userId)
      : await sessionService.listSideTaskSessions(id, userId);
    const sideIds = sideTasks.map((s) => s.id!);
    const approvalCounts = deps.approvalRegistry.countForSessionIds(sideIds);
    const questionCounts = questionRegistry.countPendingBySessionIds(sideIds);
    return sendOk(reply, sideTasks.map((s) => ({
      id: s.id,
      title: s.title,
      agentId: s.agentId ?? null,
      modelId: s.modelId,
      parentSessionId: s.parentSessionId,
      permissionLevel: s.permissionLevel,
      phase: s.phase != null ? s.phase : 'IDLE',
      createdAt: javaLocalDateTimeString(s.createdAt),
      updatedAt: javaLocalDateTimeString(s.updatedAt),
      startedAt: javaLocalDateTimeString(s.startedAt),
      unread: s.unread === 1,
      pendingApprovalCount: approvalCounts.get(s.id!) ?? 0,
      pendingQuestionCount: questionCounts.get(s.id!) ?? 0,
    })));
  });

  app.get('/v1/admin/sessions/:id/subagents', async (request, reply) => {
    await requireRead(request);
    const id = pathId(request);
    const session = await sessionService.getSession(id);
    const subagents = await sessionService.listSubagentSessionsWithSideTasks(id, session.userId!);
    const executions = await deps.subagentExecutionRepo.findByChildSessionIds(subagents.map((s) => s.id!));
    const executionByChild = indexSubagentExecutions(executions);
    return sendOk(reply, subagents.map((s) => {
      const exec = executionByChild.get(s.id!);
      let phase = s.phase != null ? s.phase : 'IDLE';
      if (exec?.status != null && (s.phase == null || s.phase.length === 0 || s.phase === 'IDLE')) {
        phase = exec.status;
      }
      return {
        id: s.id,
        title: s.title,
        phase,
        createdAt: javaLocalDateTimeString(s.createdAt),
        agentType: exec?.agentType,
        taskDescription: exec?.taskDescription,
      };
    }));
  });

  /**
   * 工具附件按需下载（管理端）：compact 列表不再内联图片 base64，
   * 前端展开工具卡片时才请求这一张图，并带上可缓存的私有头。
   */
  app.get('/v1/admin/sessions/:id/messages/:messageId/attachments/:index', async (request, reply) => {
    await requireRead(request);
    const sessionId = pathId(request);
    const params = request.params as { messageId?: string; index?: string };
    const messageId = Number(params.messageId);
    const index = Number(params.index);
    if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(index) || index < 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    const attachment = await sessionService.getMessageAttachment(sessionId, messageId, index);
    // 附件随消息写入后不再变化：允许浏览器私有缓存一天，翻页/切 Tab 不重复下载。
    return reply
      .header('Content-Type', attachment.mime)
      .header('Content-Length', String(attachment.bytes.length))
      .header('Cache-Control', 'private, max-age=86400')
      .send(attachment.bytes);
  });

  app.delete('/v1/admin/sessions/:id', async (request, reply) => {
    await requireWrite(request);
    await sessionService.deleteSession(pathId(request));
    return sendOk(reply);
  });

  app.put('/v1/admin/sessions/:id/archive', async (request, reply) => {
    await requireWrite(request);
    await sessionService.archiveSession(pathId(request));
    return sendOk(reply);
  });

  // ---- 失败会话批量恢复 ----
  // 与 /v1/admin/sessions/:id 同前缀：Fastify（find-my-way）静态段优先，不会被 :id 吞掉。
  // 恢复属于写操作（会改变会话状态并重新执行），预览虽只读也统一走 session:write——
  // 预览返回用户消息内容，口径与「入口按钮仅 session:write 可见」一致。
  // 查询参数 / 请求体里的 scope 是旧口径（QUOTA / ALL_402_403），现已忽略。
  app.get('/v1/admin/sessions/recover-failed/preview', async (request, reply) => {
    await requireWrite(request);
    const rawWindow = queryInt(request, 'windowHours', RECOVERY_WINDOW_DEFAULT);
    const windowHours = Math.max(RECOVERY_WINDOW_MIN, Math.min(rawWindow, RECOVERY_WINDOW_MAX));
    if (deps.failedSessionRecovery == null) {
      return sendOk(reply, {
        windowHours,
        total: 0,
        recoverableCount: 0,
        truncated: false,
        items: [],
      } satisfies FailedSessionRecoveryPreview);
    }
    return sendOk(reply, await deps.failedSessionRecovery.preview(windowHours));
  });

  app.post('/v1/admin/sessions/recover-failed/run', async (request, reply) => {
    await requireWrite(request);
    const body = (request.body ?? {}) as { sessionIds?: unknown };
    if (deps.failedSessionRecovery == null) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '批量恢复功能未启用');
    }
    return sendOk(reply, await deps.failedSessionRecovery.run(parseSessionIds(body.sessionIds)));
  });
}
