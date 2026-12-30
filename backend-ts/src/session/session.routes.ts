import { existsSync, readdirSync, statSync } from 'node:fs';
import type { SessionDispatchSnapshot, TerminalHostAvailability, WorkspaceChannel, WorkspaceChatType } from '@mao/contracts';
import { join, resolve, sep } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { isSafeAskRequestId } from '../common/ask-request-id.js';
import { requireUserId, sendOk } from '../common/http-error.js';
import {
  bodyOf, collectEntityIds, idMapGet, parseEntityId, pathId, pathParam, queryOptBool, queryOptFloat, queryOptInt, queryOptStr,
} from '../common/request.js';
import { isClientDeclarableSessionSource, isSessionMarkSource, isSessionSource, type SessionSource } from './session.repository.js';
import { javaLocalDateTimeString } from '../common/datetime.js';
import type { PathSandbox } from '../harness/safety/path-sandbox.js';
import { channelWorkspaceProjectKey, listVisibleChannelWorkspaceDirs, parseChannelWorkspace } from '../harness/container/channel-workspace.js';
import type { SessionService } from './session.service.js';
import { requireAccessibleSessionCompat, requireLifecycleSessionCompat } from './session-access.js';
import type { DeviceService } from '../device/device.service.js';
import type { ActivityService } from './activity.service.js';
import type { MessageQueueService } from './message-queue.service.js';
import type { FeishuInboundQueueViewPort } from '../feishu/types.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';
import type { SessionCompactionService } from './session-compaction.service.js';
import type { RunTraceService } from './run-trace.service.js';
import type { RunTraceRecordService } from './run-trace-record.service.js';
import {
  DEFAULT_EXPENSIVE_COST, EXPENSIVE_COST_MAX, EXPENSIVE_COST_MIN, expensiveCostToMicros,
} from './run-trace.service.js';
import type { SessionTodoRepository, SubagentExecutionRepository } from './activity.repository.js';
import type {
  AgentLookup,
  AgentRef,
  ApprovalRegistry,
  AskUserQuestionsRegistry,
  LlmModelLookup,
  Session,
  SessionTreeSignalPublisher,
} from './types.js';
import { emptyApprovalRegistry, emptyQuestionRegistry, noopTreePublisher } from './types.js';
import {
  applySessionListSignals,
  applyPendingAskUserQuestionsToMessageVOs,
  indexSubagentExecutions,
  toActivityVO,
  toCompactionEventVO,
  toFileChangeVO,
  toMessageVO,
  toMessageVOList,
  toProgressNoteVO,
  toQueueMessageVO,
  latestActivityTime,
  sessionActivityRaw,
  toSessionVO,
  toTodoVO,
  type SessionVO,
} from './session-vo.js';
import { filterUserHiddenToolMessages } from './util/hidden-tool-filter.js';
import { compactUserMessagesForOwner } from './user-message-compact.js';
import { splitFocusBuckets, type FocusBucketRow } from './util/focus-bucket.js';

export interface SessionRouteDeps {
  sessionService: SessionService;
  /**
   * 调度协调器（只读批量快照）：列表 / 详情首屏回填 dispatch，刷新后不订阅也能恢复
   * 「后台执行中」等状态。缺省（旧装配 / 路由单测）时 VO 不带 dispatch，行为保持原样。
   */
  dispatch?: Pick<import('./session-dispatch-coordinator.js').SessionDispatchCoordinator, 'snapshotsFor'> | null;
  agentLookup: AgentLookup;
  modelLookup: LlmModelLookup;
  activityService: ActivityService;
  todoRepo: SessionTodoRepository;
  messageQueueService: MessageQueueService;
  /**
   * 飞书入站排队视图（只读 + 受控取消）。缺省（测试直调/旧装配）时接口返回空列表，
   * 取消一律 NOT_FOUND——HTTP 层不直接依赖飞书域实现。
   */
  feishuInboundQueueView?: FeishuInboundQueueViewPort;
  pathSandbox: PathSandbox;
  subagentExecutionRepo: SubagentExecutionRepository;
  sessionCompactionEventService: SessionCompactionEventService;
  sessionCompactionService: SessionCompactionService;
  runTraceService: RunTraceService;
  runTraceRecordService: RunTraceRecordService;
  approvalRegistry?: ApprovalRegistry;
  askUserQuestionsRegistry?: AskUserQuestionsRegistry;
  treeSignalPublisher?: SessionTreeSignalPublisher;
  /**
   * 群聊通道工作区参与性判定（建会话守卫，技术方案 2026-11-02）：
   * 用户自建会话允许落在参与过的飞书/钉钉群工作区；缺省时群工作区一律拒绝（fail-closed）。
   */
  existsSessionUnderWorkspace?: (userId: number, path: string) => Promise<boolean>;
  /**
   * LOCAL 会话目标设备在线判定（技术方案 2026-11-05 §4.1-7）：用于会话 VO 的 targetDeviceOnline 快照。
   * 注入回调而非 WS registry，HTTP 层不依赖 WS 细节；缺省视为未知（不展示在线态）。
   */
  hasDeviceConnection?: (userId: number, deviceId: string) => boolean;
  /**
   * 当前执行连接的 clientType（electron / cli）。与 hasDeviceConnection 一样用回调注入，
   * 不把 WS registry 塞进 HTTP 层；缺省为 null。
   */
  getExecutorClientType?: (userId: number, deviceId: string) => string | null;
  /**
   * 当前执行连接是否整体自动放行（auth approvalPolicy === 'yolo'，2026-12-30）：
   * 会话 VO 的 executorAutoApprove 快照用；缺省 / 未绑定 / 离线为 null。
   */
  getExecutorAutoApprove?: (userId: number, deviceId: string) => boolean | null;
  /**
   * 绑定设备的终端主机可用性（技术方案 2026-11-18 §4.5）。与 hasDeviceConnection 一样
   * 回调注入；缺省 / 未绑定 / 离线 / 宽限中为 null（前端不据此禁用，点击由 REST 给具体文案）。
   */
  getTerminalHost?: (userId: number, deviceId: string) => TerminalHostAvailability | null;
  /**
   * 用户 HTTP 创建 LOCAL 主会话的设备校验（技术方案 2026-12-23 D13–D16）。
   * 缺省（路由单测）时跳过，保持旧惰性认领口径。
   */
  deviceService?: DeviceService;
  /** REST 发送消息：不依赖 WS 连接；缺省时新路由返回未装配错误。 */
  sendSessionMessage?: (input: {
    userId: number;
    sessionId: number;
    data: Record<string, unknown>;
    clearTodos?: boolean;
  }) => Promise<
    | { ok: true; sessionId: number; eventId: string | null; messageId: number | null; executionId: string | null; queued: boolean; queueId?: number }
    | { ok: false; code: string; message: string; details?: Record<string, unknown> }
  >;
  /** REST 提交提问回答：内部与 WS 共用完成路径；缺省时新路由返回未装配错误。 */
  answerSessionQuestion?: (userId: number, sessionId: number, requestId: string, answers: unknown[]) => Promise<'answered' | 'not_pending'>;
  userLookup?: { findByIds(ids: number[]): Promise<Array<{ id: number; username?: string | null; displayName?: string | null; avatarUrl?: string | null }>> };
  /**
   * PATCH 改标题后按用户广播 `session_title_updated`（与 SessionTitleService 同名同载荷口径），
   * 让已打开该会话的其它端即时同步，不等重新拉列表。缺省（路由单测 / 旧装配）不推送。
   */
  notifySessionTitleUpdated?: (userId: number, sessionId: number, data: Record<string, unknown>) => void;
}

interface CreateSessionRequest {
  agentId?: number | null;
  title?: string | null;
  executionMode?: string | null;
  workspace?: string | null;
  cloudProjectKey?: string | null;
  workspaceMode?: string | null;
  gitCloneUrl?: string | null;
  gitBranch?: string | null;
  permissionLevel?: string | null;
  modelId?: number | null;
  isGit?: boolean | null;
  platform?: string | null;
  shell?: string | null;
  osVersion?: string | null;
  source?: string | null;
  /** LOCAL 执行端绑定（创建即定）：deviceId 长度 ≤64 且仅字母数字 / 下划线 / 连字符；deviceName ≤128 去首尾空白。 */
  targetDeviceId?: string | null;
  targetDeviceName?: string | null;
  /** 发起端本机设备（技术方案 2026-12-23 D15）：用于区分本机新建与给其他设备远程新建。 */
  currentDeviceId?: string | null;
  sharedWorkspaceId?: number | null;
}

interface UpdateSessionRequest {
  title?: string | null;
  summary?: string | null;
  projectKey?: string | null;
  permissionLevel?: string | null;
  memoryInjectionDisabled?: boolean | null;
  modelId?: number | null;
  agentId?: number | null;
  avatarUrl?: string | null;
  favorite?: boolean | null;
}

/** targetDeviceId 校验：长度 ≤64、字符集白名单（不锁 UUID 形状，防脏值即可）；空值归 null。 */
function normalizeTargetDeviceId(value: unknown): string | null {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 64 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'targetDeviceId 非法（长度 ≤64，仅允许字母 / 数字 / 下划线 / 连字符）');
  }
  return value;
}

/** targetDeviceName 校验：去首尾空白，≤128；空串归 null（视为未提供）。 */
function normalizeTargetDeviceName(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'targetDeviceName 非法');
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > 128) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'targetDeviceName 超长（≤128）');
  }
  return trimmed;
}

/** LOCAL 工作区聚合条目（技术方案 2026-11-17）：GET /v1/sessions/local-workspaces 的响应结构。 */
export interface LocalWorkspaceSummaryVO {
  /** 存储原样路径（创建时原样回传 workspace）。 */
  workspace: string;
  /** 路径尾段（服务端算好，前端免拆；兼容 \ 与 / 分隔）。 */
  name: string;
  sessionCount: number;
  activeSessions: number;
  archivedSessions: number;
  lastActiveAt: string | null;
  /** 代表会话（优先已绑定、再最近活跃）的设备绑定；工作区无任何绑定为 null。 */
  targetDeviceId: string | null;
  targetDeviceName: string | null;
  /** 绑定设备的实时在线快照；未绑定为 null（请求时快照，权威判定在发送校验）。 */
  targetDeviceOnline: boolean | null;
  /** 绑定设备的执行连接类型；未绑定或类型不明为 null。 */
  executorClientType: 'electron' | 'cli' | null;
  /** 代表会话的环境快照（创建回显沿用；platform 是惰性认领平台校验的输入）。 */
  platform: string | null;
  shell: string | null;
  osVersion: string | null;
  isGit: boolean | null;
}

/** 工作区路径尾段：兼容 \ 与 / 分隔（Windows 本机路径与存储变体），空段过滤后取末段。 */
function workspaceTailName(workspace: string): string {
  const parts = workspace.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] || workspace;
}

/** 历史消息文件变更模式（2026-12-23 慢查询优化）：缺省 full 兼容旧客户端；summary 只发元数据 + contentOmitted。 */
type FileChangeMode = 'full' | 'summary';

function fileChangeModeOf(request: FastifyRequest): FileChangeMode {
  const raw = queryOptStr(request, 'fileChangeMode');
  if (raw == null) return 'full';
  // ?fileChangeMode=summary&fileChangeMode=full 会让 queryOptStr 返回数组：按非法参数处理
  if (typeof raw !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'fileChangeMode 仅支持 summary | full');
  }
  if (raw === 'full' || raw === 'summary') return raw;
  throw new BusinessException(ErrorCode.PARAM_INVALID, 'fileChangeMode 仅支持 summary | full');
}

const FILE_CHANGE_DETAIL_MAX_IDS = 50;

/** 文件变更详情接口 ids 参数：英文逗号分隔的正整数，去重保序，去重后 1~50 个。 */
function parseFileChangeIds(request: FastifyRequest): number[] {
  const raw = queryOptStr(request, 'ids');
  // ?ids=1&ids=2 会让 queryOptStr 返回数组：统一按非法参数处理，避免 raw.split 抛 TypeError 落成 500
  if (typeof raw !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'ids 必须为逗号分隔的正整数');
  }
  const seen = new Set<number>();
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    const id = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(id) || id <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'ids 必须为逗号分隔的正整数');
    }
    seen.add(id);
  }
  if (seen.size > FILE_CHANGE_DETAIL_MAX_IDS) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `ids 最多 ${FILE_CHANGE_DETAIL_MAX_IDS} 个`);
  }
  return [...seen];
}

export function registerSessionRoutes(app: FastifyInstance, deps: SessionRouteDeps): void {
  const approvalRegistry = deps.approvalRegistry ?? emptyApprovalRegistry();
  const questionRegistry = deps.askUserQuestionsRegistry ?? emptyQuestionRegistry();
  const treeSignalPublisher = deps.treeSignalPublisher ?? noopTreePublisher();
  const { sessionService, agentLookup, modelLookup } = deps;

  async function requireSessionOwner(userId: number, sessionId: number): Promise<Session> {
    return requireAccessibleSessionCompat(sessionService, sessionId, userId);
  }

  async function requireSessionLifecycle(userId: number, sessionId: number): Promise<Session> {
    return requireLifecycleSessionCompat(sessionService, sessionId, userId);
  }

  async function batchLoadAgents(sessions: Session[]): Promise<Map<number, AgentRef>> {
    const ids = collectEntityIds(sessions.map((s) => s.agentId));
    if (ids.length === 0) return new Map();
    const agents = await agentLookup.findByIds(ids);
    return new Map(agents.map((a) => [parseEntityId(a.id) ?? a.id, a]));
  }

  async function batchLoadModels(sessions: Session[], agentMap: Map<number, AgentRef>): Promise<Map<number, Awaited<ReturnType<LlmModelLookup['findById']>> & object>> {
    const map = new Map<number, NonNullable<Awaited<ReturnType<LlmModelLookup['findById']>>>>();
    // 会话显式模型 + Agent 默认模型一并加载（VO 展示回退链需要）
    const agentModelIds = [...agentMap.values()]
      .map((a) => a.defaultModelId)
      .filter((id): id is number => id != null);
    const ids = collectEntityIds([...sessions.map((s) => s.modelId), ...agentModelIds]);
    if (ids.length > 0) {
      const models = await modelLookup.findByIds(ids);
      for (const m of models) map.set(parseEntityId(m.id) ?? m.id, m);
    }
    const defaultModel = await modelLookup.findDefault();
    if (defaultModel != null) {
      map.set(0, defaultModel);
    }
    return map;
  }

  async function enrichSessions(
    sessions: Session[],
    viewerUserId: number,
    dispatchById?: ReadonlyMap<number, SessionDispatchSnapshot>,
  ): Promise<SessionVO[]> {
    if (typeof sessionService.applyUserState === 'function') {
      await sessionService.applyUserState(viewerUserId, sessions);
    }
    const agentMap = await batchLoadAgents(sessions);
    const modelMap = await batchLoadModels(sessions, agentMap);
    const vos = sessions.map((s) => toSessionVO(s, agentMap, modelMap));
    // 调度快照随列表 / 详情首屏下发（只读批量）：刷新后无需订阅即可恢复「后台执行中」等状态。
    // 调用方已为整页候选算过时可复用同一份 map（聚焦首包）。
    const dispatchMap = dispatchById
      ?? (deps.dispatch ? await deps.dispatch.snapshotsFor(sessions) : undefined);
    if (dispatchMap) {
      vos.forEach((vo) => {
        const snapshot = vo.id != null ? dispatchMap.get(Number(vo.id)) : undefined;
        if (snapshot) vo.dispatch = snapshot;
      });
    }
    const creatorIds = collectEntityIds(sessions.filter((s) => s.sharedWorkspaceId != null).map((s) => s.userId));
    if (creatorIds.length > 0 && deps.userLookup != null) {
      const users = await deps.userLookup.findByIds(creatorIds);
      const userMap = new Map(users.map((u) => [u.id, u]));
      vos.forEach((vo, i) => {
        const session = sessions[i];
        if (session?.sharedWorkspaceId == null || session.userId == null) return;
        const user = userMap.get(session.userId);
        vo.creator = {
          id: session.userId,
          displayName: user?.displayName ?? user?.username ?? null,
          avatarUrl: user?.avatarUrl ?? null,
        };
      });
    }
    // LOCAL 设备在线态（技术方案 2026-11-05 §4.1-7）：请求时快照，权威判定在服务端发送校验；
    // 未绑定 / 未注入判定函数时为 null（前端不展示在线态）。
    const hasDeviceConnection = deps.hasDeviceConnection;
    vos.forEach((vo, i) => {
      const session = sessions[i];
      const deviceId = session?.targetDeviceId;
      const ownerId = session?.userId;
      if (hasDeviceConnection == null || deviceId == null || deviceId === '' || ownerId == null) {
        vo.targetDeviceOnline = null;
      } else {
        vo.targetDeviceOnline = hasDeviceConnection(ownerId, deviceId);
      }
      const readExecutor = deps.getExecutorClientType;
      if (readExecutor == null || deviceId == null || deviceId === '' || ownerId == null) {
        vo.executorClientType = null;
      } else {
        const type = readExecutor(ownerId, deviceId);
        vo.executorClientType = type === 'electron' || type === 'cli' ? type : null;
      }
      const readAutoApprove = deps.getExecutorAutoApprove;
      if (readAutoApprove == null || deviceId == null || deviceId === '' || ownerId == null) {
        vo.executorAutoApprove = null;
      } else {
        // 回调返回 boolean | null：设备离线 / 无执行连接即 null（与 session_created 同口径，
        // 序列化时省略），不要把它压成 false
        vo.executorAutoApprove = readAutoApprove(ownerId, deviceId);
      }
      const readHost = deps.getTerminalHost;
      if (readHost == null || deviceId == null || deviceId === '' || ownerId == null
        || vo.targetDeviceOnline !== true) {
        vo.terminalHost = null;
      } else {
        vo.terminalHost = readHost(ownerId, deviceId);
      }
    });
    const mainIds = sessions.map((s) => s.id!).filter((id) => id != null);
    // tree* 首刷口径与 WS 信号 / recursive 列表一致：聚合并发树下的全部后代边路任务。
    // 列表 / dashboard 查询本就排除 SIDE_TASK / SUBAGENT，这里的主会话集合全部是树根。
    const descendantsByRoot = await sessionService.listDescendantSideTaskSessionsByRoots(mainIds);
    const sidesByParent = new Map<number, Session[]>();
    const descendantSessions: Session[] = [];
    for (const [rootId, list] of descendantsByRoot) {
      if (list.length > 0) sidesByParent.set(rootId, list);
      descendantSessions.push(...list);
    }
    if (typeof sessionService.applyUserState === 'function') {
      await sessionService.applyUserState(viewerUserId, descendantSessions);
    }
    applySessionListSignals(sessions, vos, sidesByParent, approvalRegistry, questionRegistry);
    for (let i = 0; i < sessions.length; i++) {
      const session = sessions[i];
      const vo = vos[i];
      if (session == null || vo == null) continue;
      const descendants = session.id != null ? (sidesByParent.get(session.id) ?? []) : [];
      const latest = latestActivityTime([
        sessionActivityRaw(session),
        ...descendants.map((child) => sessionActivityRaw(child)),
      ]);
      if (latest) vo.treeLastActivityAt = latest;
    }
    const previews = mainIds.length > 0
      ? await sessionService.listLastUserMessagePreviews(mainIds, sidesByParent)
      : new Map<number, string>();
    for (const vo of vos) {
      const text = vo.id != null ? previews.get(vo.id) : undefined;
      if (text) vo.lastUserText = text;
    }
    return vos;
  }

  async function enrichMessageSenders(vos: ReturnType<typeof toMessageVOList>, messages: Array<{ senderUserId?: number | null }>) {
    const ids = collectEntityIds(messages.map((m) => m.senderUserId));
    if (ids.length === 0 || deps.userLookup == null) return vos;
    const users = await deps.userLookup.findByIds(ids);
    const userMap = new Map(users.map((u) => [u.id, u]));
    vos.forEach((vo, i) => {
      const senderId = messages[i]?.senderUserId;
      if (senderId == null) return;
      const user = userMap.get(senderId);
      vo.sender = {
        id: senderId,
        displayName: user?.displayName ?? user?.username ?? null,
        avatarUrl: user?.avatarUrl ?? null,
      };
    });
    return vos;
  }

  app.post('/v1/sessions', async (request, reply) => {
    const userId = requireUserId(request);
    const body = bodyOf<CreateSessionRequest>(request);
    // 客户端可自报的来源：web/embed/desktop/cli/android（显式白名单，不跟 SESSION_SOURCE_VALUES
    // 联动——'signal' 等系统来源只能由哨兵触发经 openRun 产生，防伪造分组归属，技术方案 §3.3.1）。
    if (body.source != null && !isClientDeclarableSessionSource(body.source)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, "source 仅允许 'web' / 'embed' / 'desktop' / 'cli' / 'android'");
    }
    const targetDeviceId = normalizeTargetDeviceId(body.targetDeviceId);
    const currentDeviceId = normalizeTargetDeviceId(body.currentDeviceId);
    let targetDeviceName = normalizeTargetDeviceName(body.targetDeviceName);
    const sharedWorkspaceId = body.sharedWorkspaceId != null ? Number(body.sharedWorkspaceId) : null;
    if (sharedWorkspaceId != null) {
      if (body.source === 'embed') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '嵌入会话不能使用共享工作区');
      }
      if ((body.executionMode ?? 'CLOUD') !== 'CLOUD') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '共享工作区仅支持云端模式');
      }
    } else {
      await assertOwnedSessionWorkspace(deps.pathSandbox, userId, body.executionMode, body.workspace, deps.existsSessionUnderWorkspace);
    }
    let workspace = sharedWorkspaceId != null ? null : body.workspace;
    let isGit = body.isGit;
    let platform = body.platform;
    let shell = body.shell;
    let osVersion = body.osVersion;
    if (body.executionMode === 'LOCAL' && deps.deviceService != null) {
      const snapshot = await deps.deviceService.assertHttpLocalCreate({
        userId,
        source: body.source,
        targetDeviceId,
        currentDeviceId,
        workspace: body.workspace,
      });
      if (snapshot != null) {
        workspace = snapshot.workspace;
        isGit = snapshot.isGit;
        platform = snapshot.platform;
        shell = snapshot.shell;
        osVersion = snapshot.osVersion;
        targetDeviceName = snapshot.targetDeviceName;
      }
    }
    // agentId/modelId 由 service.createSession 统一 parseEntityId（内部渠道传原始值也走同一入口），route 不预解析。
    const session = await sessionService.createSession(
      userId, body.agentId, body.title, body.executionMode, workspace,
      body.permissionLevel, isGit, platform, shell, osVersion,
      body.modelId, sharedWorkspaceId != null ? null : body.cloudProjectKey, sharedWorkspaceId != null ? null : body.workspaceMode, sharedWorkspaceId != null ? null : body.gitCloneUrl, body.gitBranch,
      body.source as SessionSource | null, targetDeviceId, targetDeviceName,
      // 客户端选择模型的可选性校验只在这里开启；内部通道（飞书/钉钉等）共用 createSession 但不受限。
      { enforceClientModel: true, enforceClientAgent: true, sharedWorkspaceId },
    );
    const vos = await enrichSessions([session], userId);
    return sendOk(reply, vos[0]);
  });

  app.get('/v1/sessions/cloud-projects', async (request, reply) => {
    const userId = requireUserId(request);
    const userRoot = resolve(deps.pathSandbox.getWorkspaceRoot(), String(userId));
    const projectsDir = join(userRoot, 'projects');
    const projects: Array<{
      name: string;
      path: string;
      isGit: boolean;
      /** 工作区来源：projects 下的共享项目 / 受管机器人通道工作区（新建会话下拉共用）。 */
      kind: 'project' | 'channel';
      channel?: WorkspaceChannel;
      chatType?: WorkspaceChatType;
      accountId?: string;
    }> = [];
    if (existsSync(projectsDir)) {
      try {
        for (const name of readdirSync(projectsDir)) {
          const dir = join(projectsDir, name);
          if (!statSync(dir).isDirectory()) continue;
          projects.push({
            name,
            path: dir,
            isGit: existsSync(join(dir, '.git')),
            kind: 'project',
          });
        }
        projects.sort((a, b) => a.name.localeCompare(b.name));
      } catch (e) {
        console.warn(`Failed to list cloud projects for user ${userId}: ${(e as Error).message}`);
      }
    }
    // 通道工作区（技术方案 2026-11-02）：飞书/钉钉群聊与私聊不在 projects/ 下，但同样可作为
    // 新建会话的落点（后端 assertOwnedSessionWorkspace 放行本人参与过的群 / 本人私聊）。
    // 可见性与工作区总览共用同一口径；name 用通道 projectKey，创建会话时原样回传即可。
    try {
      const userWorkspaces = await deps.sessionService.listWorkspacesByUser(userId);
      const userWorkspaceSet = new Set(userWorkspaces);
      const channelDirs = listVisibleChannelWorkspaceDirs(deps.pathSandbox.getWorkspaceRoot(), userId, userWorkspaces);
      // 异常/人工落盘的双前缀私聊目录（private-7 与 p2p-7 并存）会生成同一个 key：
      // 去重前先确定性排序——已有历史会话 > 规范前缀（飞书 private- / 钉钉 p2p-）> 路径字典序，
      // 避免保留哪条取决于 readdir 顺序。
      channelDirs.sort((a, b) => {
        const aHasSession = userWorkspaceSet.has(a.path) ? 0 : 1;
        const bHasSession = userWorkspaceSet.has(b.path) ? 0 : 1;
        if (aHasSession !== bHasSession) return aHasSession - bHasSession;
        const aCanonical = a.ref.chatType === 'group'
          || (a.ref.channel === 'feishu' ? a.leaf.startsWith('private-') : a.leaf.startsWith('p2p-')) ? 0 : 1;
        const bCanonical = b.ref.chatType === 'group'
          || (b.ref.channel === 'feishu' ? b.leaf.startsWith('private-') : b.leaf.startsWith('p2p-')) ? 0 : 1;
        if (aCanonical !== bCanonical) return aCanonical - bCanonical;
        return a.path.localeCompare(b.path);
      });
      const seenChannelNames = new Set<string>();
      for (const dir of channelDirs) {
        const name = channelWorkspaceProjectKey(dir.ref, dir.leaf);
        if (seenChannelNames.has(name)) continue;
        seenChannelNames.add(name);
        projects.push({
          name,
          path: dir.path,
          isGit: existsSync(join(dir.path, '.git')),
          kind: 'channel',
          channel: dir.ref.channel,
          chatType: dir.ref.chatType,
          accountId: dir.ref.accountId,
        });
      }
      projects.sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) {
      console.warn(`Failed to list channel workspaces for user ${userId}: ${(e as Error).message}`);
    }
    return sendOk(reply, projects);
  });

  // 浏览器端在已有本地工作区新建本地任务（技术方案 2026-11-17 §4.1-2）：该用户 LOCAL 主会话
  // 的工作区聚合，作为新建下拉与创建回显的数据源。注册在 /v1/sessions/:id 之前（find-my-way
  // 静态段本就恒先于参数段，此处沿惯例），防回归见 session.routes.spec.ts。
  app.get('/v1/sessions/local-workspaces', async (request, reply) => {
    const userId = requireUserId(request);
    const rows = await sessionService.listLocalWorkspaceSummaries(userId);
    const hasDeviceConnection = deps.hasDeviceConnection;
    const readExecutor = deps.getExecutorClientType;
    const vos: LocalWorkspaceSummaryVO[] = rows.map((row) => {
      const deviceId = row.targetDeviceId != null && row.targetDeviceId !== '' ? row.targetDeviceId : null;
      const online = hasDeviceConnection != null && deviceId != null
        ? hasDeviceConnection(userId, deviceId)
        : null;
      const type = readExecutor != null && deviceId != null
        ? readExecutor(userId, deviceId)
        : null;
      return {
        workspace: row.workspace,
        name: workspaceTailName(row.workspace),
        sessionCount: Number(row.sessionCount),
        activeSessions: Number(row.activeSessions),
        archivedSessions: Number(row.archivedSessions),
        lastActiveAt: row.lastActiveAt,
        targetDeviceId: deviceId,
        targetDeviceName: row.targetDeviceName,
        targetDeviceOnline: online,
        executorClientType: type === 'electron' || type === 'cli' ? type : null,
        platform: row.platform,
        shell: row.shellPath,
        osVersion: row.osVersion,
        isGit: row.isGit == null ? null : Number(row.isGit) === 1,
      };
    });
    return sendOk(reply, vos);
  });

  app.get('/v1/sessions/groups', async (request, reply) => {
    const userId = requireUserId(request);
    const keyword = queryOptStr(request, 'keyword');
    const status = queryOptStr(request, 'status');
    const previewLimit = queryOptInt(request, 'previewLimit') ?? 5;
    const buckets = await sessionService.listSessionGroups(userId, keyword, status, previewLimit);
    const previewSessions = buckets.flatMap((b) => b.sessions);
    const previewVos = await enrichSessions(previewSessions, userId);
    const voById = new Map<number, SessionVO>();
    for (let i = 0; i < previewSessions.length; i++) {
      voById.set(previewSessions[i].id!, previewVos[i]);
    }
    return sendOk(reply, {
      groups: buckets.map((b) => ({
        key: b.key,
        label: b.label,
        total: b.total,
        hasMore: b.hasMore,
        sessions: b.sessions.map((s) => voById.get(s.id!)),
      })),
    });
  });

  app.get('/v1/sessions/search', async (request, reply) => {
    const userId = requireUserId(request);
    const keyword = queryOptStr(request, 'keyword') ?? '';
    const agentId = queryOptInt(request, 'agentId');
    const dateFrom = queryOptStr(request, 'dateFrom');
    const dateTo = queryOptStr(request, 'dateTo');
    const sessionType = queryOptStr(request, 'sessionType');
    const result = await sessionService.searchMessages(userId, keyword, { agentId, dateFrom, dateTo, sessionType });
    return sendOk(reply, result);
  });

  /**
   * 会话搜索阈值（技术方案 2026-12-20 §5.4）：只透出客户端做校验与文案需要的两项，
   * 不暴露超时与并发。仅要求登录——桌面端普通用户也要按它限制日期范围；
   * 放在 /v1/sessions 下而非 /v1/system-settings 下，避免每次读取都留一条审计记录。
   */
  app.get('/v1/sessions/search-limits', async (request, reply) => {
    requireUserId(request);
    const limits = await sessionService.getSearchLimits();
    return sendOk(reply, { maxDays: limits.maxDays, scanSessions: limits.scanSessions });
  });

  /**
   * 左侧任务栏列表内过滤（技术方案 2026-12-20 §5.3）：返回命中的完整会话行（与列表接口同一套富化）
   * 加逐会话的匹配信息。groupKey 有值 = 只搜该工作区，没有 = 全部工作区。
   */
  app.get('/v1/sessions/filter', async (request, reply) => {
    const userId = requireUserId(request);
    const keyword = queryOptStr(request, 'keyword');
    const groupKey = queryOptStr(request, 'groupKey');
    const status = queryOptStr(request, 'status');
    const result = status != null
      ? await sessionService.filterSessions(userId, keyword, groupKey, status)
      : await sessionService.filterSessions(userId, keyword, groupKey);
    if (result.ids.length === 0) {
      return sendOk(reply, { items: [], matches: {}, partial: result.partial, scannedSessions: result.scannedSessions });
    }
    const sessions = await sessionService.listSessionsByIds(result.ids);
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const ordered = result.ids
      .map((id) => byId.get(id))
      .filter((session): session is Session => session != null);
    const vos = await enrichSessions(ordered, userId);
    const matches: Record<string, { titleHit: boolean; snippet: string | null }> = {};
    for (const vo of vos) {
      const match = result.matches.get(Number(vo.id));
      if (match != null) matches[String(vo.id)] = { titleHit: match.titleHit, snippet: match.snippet };
    }
    return sendOk(reply, {
      items: vos,
      matches,
      partial: result.partial,
      scannedSessions: result.scannedSessions,
    });
  });

  app.get('/v1/sessions/dashboard', async (request, reply) => {
    const userId = requireUserId(request);
    const grouped = await sessionService.listSessionsForDashboard(userId);
    const runningSessions = grouped.running ?? [];
    const recentSessions = grouped.recent ?? [];
    const runningVos = await enrichSessions(runningSessions, userId);
    const recentVos = await enrichSessions(recentSessions, userId);
    return sendOk(reply, { running: runningVos, recent: recentVos });
  });

  /**
   * 聚焦模式首包 + 「已完成任务」分页（技术方案 2026-12-05）。
   * 服务端按与桌面端一致的口径分桶：需要你处理 / 执行中 / 待查看一次全量返回（通常很少），
   * 已完成区只返回一页（默认 20、最多 50）。历史任务攒到几百条时，首屏不再为它们付
   * VO 富化与整包传输成本；滚动到底再按 doneOffset 取下一页。
   */
  app.get('/v1/sessions/focus', async (request, reply) => {
    const userId = requireUserId(request);
    const doneOffset = Math.max(0, queryOptInt(request, 'doneOffset') ?? 0);
    const doneLimit = Math.min(Math.max(1, queryOptInt(request, 'doneLimit') ?? 20), 50);

    const candidates = await sessionService.listFocusCandidates(userId);
    if (typeof sessionService.applyUserState === 'function') {
      await sessionService.applyUserState(userId, candidates as unknown as Session[]);
    }
    const rootIds = candidates.map((row) => row.id);
    const descendantsByRoot = await sessionService.listDescendantSideTaskSessionsByRoots(rootIds);
    const descendantSessions = [...descendantsByRoot.values()].flat();
    if (typeof sessionService.applyUserState === 'function') {
      await sessionService.applyUserState(userId, descendantSessions);
    }
    const sidesByRoot = new Map<number, FocusBucketRow[]>();
    const signalIds = [...rootIds];
    for (const [rootId, list] of descendantsByRoot) {
      const rows: FocusBucketRow[] = [];
      for (const side of list) {
        if (side.id == null) continue;
        signalIds.push(side.id);
        rows.push({
          id: side.id,
          phase: side.phase,
          unread: side.unread,
          lastActivityAt: side.lastActivityAt,
          updatedAt: side.updatedAt,
          createdAt: side.createdAt,
        });
      }
      sidesByRoot.set(rootId, rows);
    }
    const approvalCounts = approvalRegistry.countForSessionIds(signalIds);
    const questionCounts = questionRegistry.countPendingBySessionIds(signalIds);
    // 分桶前先算候选的调度快照：主轮次已完成但后台子代理仍在跑 / 结果待处理 / 唤醒占位的会话
    // 必须进非已完成区，不能落进已完成分页首屏看不到「后台执行中」。
    const dispatchById = deps.dispatch ? await deps.dispatch.snapshotsFor(candidates) : undefined;
    const buckets = splitFocusBuckets(candidates, sidesByRoot, approvalCounts, questionCounts, dispatchById);

    const donePage = buckets.done.slice(doneOffset, doneOffset + doneLimit);
    const pageIds = [...buckets.activeIds, ...donePage.map((entry) => entry.id)];
    const sessions = await sessionService.listSessionsByIds(pageIds);
    const byId = new Map(sessions.map((session) => [session.id, session]));
    const ordered = pageIds
      .map((id) => byId.get(id))
      .filter((session): session is Session => session != null);
    const vos = await enrichSessions(ordered, userId, dispatchById);
    const voById = new Map(vos.map((vo) => [Number(vo.id), vo]));
    const pick = (id: number): SessionVO | null => voById.get(id) ?? null;

    return sendOk(reply, {
      active: buckets.activeIds.map(pick).filter((vo): vo is SessionVO => vo != null),
      done: {
        items: donePage.map((entry) => pick(entry.id)).filter((vo): vo is SessionVO => vo != null),
        total: buckets.done.length,
        offset: doneOffset,
        limit: doneLimit,
        hasMore: doneOffset + donePage.length < buckets.done.length,
      },
    });
  });

  /**
   * 收藏视图（技术方案 2026-12-23）：当前用户全部已收藏 ACTIVE 主会话，跨工作区平铺，
   * 按 updated_at 倒序。必须在 /v1/sessions/:id 之前注册，避免被动态段吞掉。
   */
  app.get('/v1/sessions/favorites', async (request, reply) => {
    const userId = requireUserId(request);
    const sessions = await sessionService.listFavoriteSessions(userId);
    return sendOk(reply, { items: await enrichSessions(sessions, userId) });
  });

  app.get('/v1/sessions', async (request, reply) => {
    const userId = requireUserId(request);
    const groupKey = queryOptStr(request, 'groupKey');
    const keyword = queryOptStr(request, 'keyword');
    const status = queryOptStr(request, 'status');
    const source = queryOptStr(request, 'source');
    const rawAgentId = queryOptStr(request, 'agentId');
    if (source != null || rawAgentId != null) {
      // Embed SDK 历史列表分支：仅 source / agentId 过滤 + 独立分页，不参与 groupKey/keyword/status
      if (source == null || !isSessionSource(source)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '过滤查询需提供合法的 source（web 或 embed）');
      }
      let agentId: number | null = null;
      if (rawAgentId != null) {
        const n = Number(rawAgentId);
        if (!Number.isInteger(n) || n <= 0) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, 'agentId 必须为正整数');
        }
        agentId = n;
      }
      const offset = queryOptInt(request, 'offset') ?? 0;
      const limit = queryOptInt(request, 'limit') ?? 20;
      const page = await sessionService.listSessionsByFilter(userId, agentId, source, offset, limit);
      const items = await enrichSessions(page.items, userId);
      return sendOk(reply, {
        items,
        total: page.total,
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
      });
    }
    if (groupKey != null && groupKey.trim().length > 0) {
      const offset = queryOptInt(request, 'offset') ?? 0;
      const limit = queryOptInt(request, 'limit') ?? 20;
      const page = await sessionService.listSessionsByGroup(userId, groupKey, keyword, status, offset, limit);
      const items = await enrichSessions(page.items, userId);
      return sendOk(reply, {
        items,
        total: page.total,
        offset: page.offset,
        limit: page.limit,
        hasMore: page.hasMore,
      });
    }
    const sessions = await sessionService.listSessions(userId, keyword, status);
    return sendOk(reply, await enrichSessions(sessions, userId));
  });

  app.get('/v1/sessions/:id', async (request, reply) => {
    const userId = requireUserId(request);
    const session = await requireSessionOwner(userId, pathId(request));
    const vos = await enrichSessions([session], userId);
    if (vos[0]) {
      vos[0].pendingQuestions = questionRegistry.getPendingForSession(session.id ?? null);
    }
    return sendOk(reply, vos[0]);
  });

  app.post('/v1/sessions/:id/messages', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request);
    await requireSessionOwner(userId, sessionId);
    const body = bodyOf<Record<string, unknown>>(request);
    const content = body.content;
    const imagesRaw = body.images;
    const images = Array.isArray(imagesRaw) ? imagesRaw.map(String) : [];
    if (imagesRaw != null && !Array.isArray(imagesRaw)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'images 必须为字符串数组');
    }
    if (typeof content !== 'string' || (content.trim() === '' && images.length === 0)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '消息内容不能为空');
    }
    if (body.eventId != null && typeof body.eventId !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'eventId 必须为字符串');
    }
    let modelId: number | undefined;
    if (body.modelId != null) {
      const raw = body.modelId;
      const parsed = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'modelId 必须为正整数');
      }
      modelId = parsed;
    }
    if (deps.sendSessionMessage == null) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '会话发送能力未装配');
    }
    if (Object.prototype.hasOwnProperty.call(body, 'agentsMdContent')
      && body.agentsMdContent !== null
      && typeof body.agentsMdContent !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'agentsMdContent 必须为字符串或 null');
    }
    const data: Record<string, unknown> = {
      content,
      ...(images.length > 0 ? { images } : {}),
      ...(typeof body.eventId === 'string' ? { eventId: body.eventId } : {}),
      ...(modelId != null ? { modelId } : {}),
      ...(body.localSkills !== undefined ? { localSkills: body.localSkills } : {}),
      ...(Object.prototype.hasOwnProperty.call(body, 'agentsMdContent')
        ? { agentsMdContent: body.agentsMdContent }
        : {}),
    };
    const result = await deps.sendSessionMessage({ userId, sessionId, data, clearTodos: true });
    if (!result.ok) {
      const code = result.code === 'SESSION_ALREADY_RUNNING'
        ? ErrorCode.SESSION_ALREADY_RUNNING
        : result.code === 'SESSION_BUSY'
          ? ErrorCode.SESSION_SEND_BUSY
          : result.code === 'BUDGET_EXCEEDED'
            ? ErrorCode.BUDGET_EXCEEDED
            : result.code === 'FORBIDDEN'
              ? ErrorCode.FORBIDDEN
              : ErrorCode.PARAM_INVALID;
      throw new BusinessException(code, result.message);
    }
    return sendOk(reply, {
      sessionId: result.sessionId,
      eventId: result.eventId,
      messageId: result.messageId,
      executionId: result.executionId,
      queued: result.queued,
      ...(result.queueId !== undefined ? { queueId: result.queueId } : {}),
    });
  });

  app.delete('/v1/sessions/:id', async (request, reply) => {
    const userId = requireUserId(request);
    const target = await requireSessionLifecycle(userId, pathId(request));
    await sessionService.deleteSession(target.id!);
    // 删除中间层边路任务会让后代成为孤儿（从树上不可达，其后续终态信号也会断链）：
    // 沿删除前的父链向根补发一次树信号，驱动前端刷新列表、按递归口径重算聚合（孤儿天然剔除）
    treeSignalPublisher.publishAtRoot(target.parentSessionId ?? target.id!);
    return sendOk(reply);
  });

  app.post('/v1/sessions/:id/promote-side-task', async (request, reply) => {
    const userId = requireUserId(request);
    const source = await requireSessionOwner(userId, pathId(request));
    const promoted = await sessionService.promoteSideTaskToMainSession(source.id!, userId);
    const vos = await enrichSessions([promoted], userId);
    if (source.parentSessionId != null) {
      // 提升后旧树（可能隔着多层边路）失去该子树：信号沿旧父链上溯到旧根，重算聚合口径
      treeSignalPublisher.publishAtRoot(source.parentSessionId);
    }
    return sendOk(reply, vos[0]);
  });

  app.put('/v1/sessions/:id/source', async (request, reply) => {
    const userId = requireUserId(request);
    await requireSessionOwner(userId, pathId(request));
    const body = bodyOf<{ source?: string | null }>(request);
    // PUT 仅用于 Embed SDK 惰性接管（source=embed 单向标记）：桌面/CLI/安卓没有
    // 「把会话改判成某形态建的」合法流程，系统来源更不可设置。文案与 markSessionSource 一致。
    if (body.source == null || !isSessionMarkSource(body.source)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, "source 仅允许 'embed'");
    }
    const session = await sessionService.markSessionSource(pathId(request), userId, body.source);
    const vos = await enrichSessions([session], userId);
    return sendOk(reply, vos[0]);
  });

  app.put('/v1/sessions/:id/archive', async (request, reply) => {
    const userId = requireUserId(request);
    await requireSessionLifecycle(userId, pathId(request));
    await sessionService.archiveSession(pathId(request));
    return sendOk(reply);
  });

  app.put('/v1/sessions/:id/unarchive', async (request, reply) => {
    const userId = requireUserId(request);
    await requireSessionLifecycle(userId, pathId(request));
    await sessionService.unarchiveSession(pathId(request));
    return sendOk(reply);
  });

  app.put('/v1/sessions/read', async (request, reply) => {
    const userId = requireUserId(request);
    const body = bodyOf<{ ids?: unknown }>(request);
    const ids = Array.isArray(body.ids) ? collectEntityIds(body.ids) : [];
    if (ids.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'ids 不能为空');
    }
    const marked = await sessionService.markOwnedTreesRead(userId, ids);
    for (const id of marked) treeSignalPublisher.publish(id);
    return sendOk(reply, { ids: marked });
  });

  app.put('/v1/sessions/:id/read', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    await sessionService.markAsRead(id, userId);
    const s = await sessionService.getSession(id);
    if (s.sessionType === 'SIDE_TASK' && s.parentSessionId != null) {
      // 深层边路已读也要刷新树信号：沿父链上溯到根，唯一信号键与消费方口径一致
      treeSignalPublisher.publishAtRoot(id);
    } else {
      treeSignalPublisher.publish(id);
    }
    return sendOk(reply);
  });

  app.patch('/v1/sessions/:id', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const body = bodyOf<UpdateSessionRequest>(request);
    if (body.title != null) await sessionService.updateTitle(id, body.title);
    if (body.summary != null) await sessionService.updateSummary(id, body.summary);
    if (body.favorite != null) {
      if (typeof body.favorite !== 'boolean') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'favorite 必须为布尔值');
      }
      await sessionService.updateFavoriteForUser(id, userId, body.favorite);
    }
    if (body.projectKey != null) await sessionService.updateProjectKey(id, body.projectKey);
    if (body.permissionLevel != null) await sessionService.updatePermissionLevel(id, body.permissionLevel);
    if (body.memoryInjectionDisabled != null) await sessionService.updateMemoryInjectionDisabled(id, body.memoryInjectionDisabled);
    // 头像与其它分支不同：显式 null = 恢复默认磁贴，必须区分「没传」和「传 null」
    if (body.avatarUrl !== undefined) {
      const avatarUrl = body.avatarUrl;
      if (avatarUrl != null && (typeof avatarUrl !== 'string' || avatarUrl.length === 0 || avatarUrl.length > 500)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'avatarUrl 非法（非空字符串，长度 ≤500）');
      }
      await sessionService.updateAvatar(id, avatarUrl ?? null);
    }
    // 先切 Agent 再切模型：模型可见性按「切换后的 Agent」的默认模型放行（技术方案 2026-11-24 §6.3）。
    // 反过来会用旧 Agent 的默认模型判定，留下「隐藏模型 ≠ 当前 Agent 默认模型」的会话。
    const agentId = parseEntityId(body.agentId);
    if (agentId != null) await sessionService.updateSessionAgent(id, agentId);
    const modelId = parseEntityId(body.modelId);
    if (modelId != null) await sessionService.updateModelId(id, modelId);
    const updated = await sessionService.getSession(id);
    if (body.title != null) {
      deps.notifySessionTitleUpdated?.(userId, id, {
        title: updated.title ?? body.title,
        parentSessionId: updated.parentSessionId ?? null,
        sessionType: updated.sessionType ?? 'NORMAL',
      });
    }
    const vos = await enrichSessions([updated], userId);
    return sendOk(reply, vos[0]);
  });

  app.get('/v1/sessions/:id/side-tasks', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    // recursive=1：平铺根主会话树下的全部后代边路任务（updated_at 降序）；缺省保持直接子级口径
    const sideTasks = queryOptBool(request, 'recursive') === true
      ? await sessionService.listDescendantSideTaskSessions(id, userId)
      : await sessionService.listSideTaskSessions(id, userId);
    if (typeof sessionService.applyUserState === 'function') {
      await sessionService.applyUserState(userId, sideTasks);
    }
    const sideIds = sideTasks.map((s) => s.id!);
    const approvalCounts = approvalRegistry.countForSessionIds(sideIds);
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

  app.get('/v1/sessions/:id/subagents', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const subagents = await sessionService.listSubagentSessionsWithSideTasks(id, userId);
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

  app.get('/v1/sessions/:id/messages', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const roundLimit = queryOptInt(request, 'roundLimit') ?? 5;
    const beforeMessageId = queryOptInt(request, 'beforeMessageId') ?? null;
    const aroundMessageId = queryOptInt(request, 'aroundMessageId') ?? null;
    const afterMessageId = queryOptInt(request, 'afterMessageId') ?? null;
    if (afterMessageId != null && (beforeMessageId != null || aroundMessageId != null)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'afterMessageId 不能与 beforeMessageId / aroundMessageId 同时使用');
    }
    const fileChangeMode = fileChangeModeOf(request);
    const page = await sessionService.getMessagesByRounds(id, roundLimit, beforeMessageId, {
      aroundMessageId,
      afterMessageId,
      // 与管理端 compact 同口径：SQL 投影先剥离前 5 个附件 data_uri，避免截图 base64 把首屏历史撑到十余 MB。
      compactMedia: true,
    });
    // JS 兜底剥离第 6+ 个附件 data_uri，并为每个附件注入属主按需下载地址（不截断工具文本 / diff / 思考）。
    const compactedMessages = compactUserMessagesForOwner(page.messages, id);
    // 用户隐藏工具（report_issue，2026-11-27 §6.3 #5）：剥掉 toolCalls 条目与 TOOL 行后再出 VO
    const visibleMessages = filterUserHiddenToolMessages(compactedMessages);
    // 摘要模式只查元数据（不读三个 MEDIUMTEXT），内容由前端点击时按 id 调详情接口懒加载
    const messageIds = visibleMessages.map((m) => m.id!);
    const changesByMsg = fileChangeMode === 'summary'
      ? await sessionService.getFileChangeVoSummariesByMessageIds(id, messageIds)
      : await sessionService.getFileChangesByMessageIds(id, messageIds);
    const messageVos = await enrichMessageSenders(
      toMessageVOList(visibleMessages, changesByMsg, { contentOmitted: fileChangeMode === 'summary' }),
      visibleMessages,
    );
    if (beforeMessageId == null && aroundMessageId == null && afterMessageId == null) {
      applyPendingAskUserQuestionsToMessageVOs(messageVos, questionRegistry.getPendingForSession(id));
    }
    const vo: {
      messages: ReturnType<typeof toMessageVOList>;
      hasMore: boolean;
      nextBeforeMessageId: number | null;
      hasNewer?: boolean;
      nextAfterMessageId?: number | null;
      compactionEvents?: ReturnType<typeof toCompactionEventVO>[];
      progressNotes?: ReturnType<typeof toProgressNoteVO>[];
    } = {
      messages: messageVos,
      hasMore: page.hasMore,
      nextBeforeMessageId: page.nextBeforeMessageId,
    };
    if (aroundMessageId != null || afterMessageId != null) {
      vo.hasNewer = page.hasNewer === true;
      vo.nextAfterMessageId = page.nextAfterMessageId ?? null;
    }
    if (beforeMessageId == null && aroundMessageId == null && afterMessageId == null) {
      vo.compactionEvents = (await deps.sessionCompactionEventService.listBySessionId(id)).map(toCompactionEventVO);
      // 执行进展播报历史（2026-11-30 §3.7）：与 compactionEvents 同款只随首屏下发
      // （分页翻更早轮次时不重复带）。仓库按 id 倒序取最近 N 条，这里反转成时间升序
      // 给客户端——前端按 anchorMsgId 内联，顺序只影响同锚点多条的自然阅读方向。
      vo.progressNotes = (await deps.activityService.listProgressNotes(id))
        .slice()
        .reverse()
        .map(toProgressNoteVO);
    }
    return sendOk(reply, vo);
  });

  app.post('/v1/sessions/:id/questions/:requestId/answer', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request);
    await requireSessionOwner(userId, sessionId);
    const requestId = pathParam(request, 'requestId');
    if (!isSafeAskRequestId(requestId)) {
      throw new BusinessException(ErrorCode.QUESTION_NOT_PENDING);
    }
    const body = bodyOf<{ answers?: unknown }>(request);
    if (!Array.isArray(body.answers)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'answers 必须为数组');
    }
    for (const item of body.answers) {
      if (item == null || typeof item !== 'object' || Array.isArray(item)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'answers 元素必须为对象');
      }
      const record = item as Record<string, unknown>;
      if (record.question != null && typeof record.question !== 'string') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'answers[].question 必须为字符串');
      }
      if (record.selectedLabels != null) {
        if (!Array.isArray(record.selectedLabels) || record.selectedLabels.some((label) => typeof label !== 'string')) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, 'answers[].selectedLabels 必须为字符串数组');
        }
      }
      if (record.customInput != null && typeof record.customInput !== 'string') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'answers[].customInput 必须为字符串或 null');
      }
    }
    if (deps.answerSessionQuestion == null) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '提问回答能力未装配');
    }
    const outcome = await deps.answerSessionQuestion(userId, sessionId, requestId, body.answers);
    if (outcome !== 'answered') {
      throw new BusinessException(ErrorCode.QUESTION_NOT_PENDING);
    }
    return sendOk(reply, { requestId, answered: true });
  });

  /**
   * 用户端工具附件按需下载：历史消息列表（compactMedia）不再内联图片 base64，
   * 桌面 / Web 展开工具卡片或渲染图片时才按附件下标请求这一张。属主校验与管理端同口径，
   * 字节仍取自 message.metadata.attachments[index].data_uri（列表剥离不删 DB）。
   * <img> 无法带 Authorization 头，走 query token（jwt-hook 已支持，与 /files/workspace-download 同通道）。
   */
  app.get('/v1/sessions/:id/messages/:messageId/attachments/:index', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request);
    await requireSessionOwner(userId, sessionId);
    const params = request.params as { messageId?: string; index?: string };
    const messageId = Number(params.messageId);
    const index = Number(params.index);
    if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(index) || index < 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    const attachment = await sessionService.getMessageAttachment(sessionId, messageId, index);
    // 附件随消息写入后不再变化：允许浏览器私有缓存一天，翻页 / 切会话不重复下载。
    return reply
      .header('Content-Type', attachment.mime)
      .header('Content-Length', String(attachment.bytes.length))
      .header('Cache-Control', 'private, max-age=86400')
      .send(attachment.bytes);
  });

  // 压缩摘要读取端点（技术方案 5.5）：只读 session_compaction 现值，不回填、不触发校验删除。
  // 无压缩记录时 data 为 null（不算错）。摘要继承站内脱敏视角（含 $MAO_REDACTED 即原样返回，不二次脱敏）。
  app.get('/v1/sessions/:id/compaction', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const record = await deps.sessionCompactionService.findBySessionId(id);
    if (record == null) return sendOk(reply, null);
    return sendOk(reply, {
      summaryText: record.summaryText ?? null,
      lastCompactedMsgId: record.lastCompactedMsgId ?? null,
      compactCount: record.compactCount ?? null,
      compactModel: record.compactModel ?? null,
      updatedAt: javaLocalDateTimeString(record.updatedAt),
    });
  });

  // Fork 预览：边路任务发出前预演「这条边路会话会看到哪些历史消息」。
  // 轮次分页口径与 GET /messages 完全一致（roundLimit / hasMore / nextBeforeMessageId），
  // 只把上界换成切点（forkFromMessageId = 被点击那一轮的助手最终回复；不传 = 全量分叉）。
  // 只读，不落任何状态。
  app.get('/v1/sessions/:id/fork-preview', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const roundLimit = queryOptInt(request, 'roundLimit') ?? 5;
    const cutMessageId = queryOptInt(request, 'forkFromMessageId') ?? null;
    if (cutMessageId != null && cutMessageId <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    if (cutMessageId != null && (await sessionService.findOwnedMessage(id, cutMessageId)) == null) {
      throw new BusinessException(ErrorCode.MESSAGE_NOT_FOUND);
    }
    const fileChangeMode = fileChangeModeOf(request);
    const page = await sessionService.getForkPreview(id, cutMessageId, roundLimit, queryOptInt(request, 'beforeMessageId') ?? null);
    // 用户隐藏工具（report_issue，2026-11-27 §6.3 #5）：与 messages 端点同口径过滤
    const visibleMessages = filterUserHiddenToolMessages(page.messages);
    const messageIds = visibleMessages.map((m) => m.id!);
    const changesByMsg = fileChangeMode === 'summary'
      ? await sessionService.getFileChangeVoSummariesByMessageIds(id, messageIds)
      : await sessionService.getFileChangesByMessageIds(id, messageIds);
    return sendOk(reply, {
      messages: await enrichMessageSenders(toMessageVOList(visibleMessages, changesByMsg, { contentOmitted: fileChangeMode === 'summary' }), visibleMessages),
      hasMore: page.hasMore,
      nextBeforeMessageId: page.nextBeforeMessageId,
      compactionEvents: (await deps.sessionCompactionEventService.listBySessionId(id))
        .filter((ev) => cutMessageId == null || ev.boundaryMsgId == null || ev.boundaryMsgId <= cutMessageId)
        .map(toCompactionEventVO),
    });
  });

  app.patch('/v1/sessions/:sessionId/messages/:messageId', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request, 'sessionId');
    await requireSessionOwner(userId, sessionId);
    const body = bodyOf<{ content?: string | null; images?: string[] | null }>(request);
    const edited = await sessionService.editMessageAndTruncate(
      sessionId, pathId(request, 'messageId'), body.content ?? null, body.images ?? null, userId,
    );
    return sendOk(reply, toMessageVO(edited));
  });

  /**
   * 文件变更按 id 按需详情（2026-12-23 message_file_change 慢查询优化）：
   * 历史消息摘要只下发元数据，点击某条变更时再按 id 拉完整 diff。
   * 只返回属于该会话的行，跨会话 / 不存在的 id 静默忽略（不泄露其他会话存在性）。
   */
  app.get('/v1/sessions/:sessionId/file-changes', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request, 'sessionId');
    await requireSessionOwner(userId, sessionId);
    const ids = parseFileChangeIds(request);
    const changes = await sessionService.getFileChangesByIds(sessionId, ids);
    return sendOk(reply, changes.map((fc) => toFileChangeVO(fc)));
  });

  app.get('/v1/sessions/:id/activities', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const limit = queryOptInt(request, 'limit') ?? 50;
    const activities = await deps.activityService.listBySession(id, limit);
    return sendOk(reply, activities.map(toActivityVO));
  });

  // run 轨迹（技术方案 2026-10-09-run-trace）：读时聚合，回答「这一轮到底发生了什么」。
  // run = 一条现存用户消息到下一条更新的用户消息；慢 / 贵阈值是展示参数，由 query 钳制后传入。
  app.get('/v1/sessions/:id/trace', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    // limit 上下界都钳：0/负值会让 service 把「本页被裁空」误判成「会话没有用户消息」，
    // 整会话调用倒进未归属且 hasMore=false，分页语义断裂
    const limit = clamp(queryOptInt(request, 'limit') ?? 5, 1, 50);
    const slowMs = clamp(queryOptInt(request, 'slowMs') ?? 60_000, 1_000, 3_600_000);
    // 「贵」阈值是价格填写口径的金额（元），允许小数；clamp 用整数语义，这里单独保留小数。
    const expensiveCost = clampCost(
      queryOptFloat(request, 'expensiveCost') ?? DEFAULT_EXPENSIVE_COST,
      EXPENSIVE_COST_MIN, EXPENSIVE_COST_MAX,
    );
    return sendOk(reply, await deps.runTraceService.buildTrace(id, {
      beforeRunId: queryOptInt(request, 'beforeRunId') ?? null,
      limit,
      slowMs,
      expensiveCost,
      expensiveCostMicros: expensiveCostToMicros(expensiveCost),
    }));
  });

  // run 轨迹记录详情（技术方案 2026-10-22-run-trace-deep-dive §5.3 / §5.4）：按需拉取，
  // 轨迹主 VO 不带正文，防载荷膨胀。权限复用 requireSessionOwner（只读本会话轨迹）。
  // 路径参数非法（空串 / 超长 / 非正整数）返回空态 VO（200），不抛 404/500——
  // 前端据此提示「记录不存在或已删除」，静默忽略会让用户以为按钮坏了。
  app.get('/v1/sessions/:id/trace/records/tool/:toolCallId', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const toolCallId = pathParam(request, 'toolCallId');
    if (toolCallId === '' || toolCallId.length > TOOL_CALL_ID_MAX_LENGTH) {
      return sendOk(reply, await deps.runTraceRecordService.buildToolRecord(id, ''));
    }
    return sendOk(reply, await deps.runTraceRecordService.buildToolRecord(id, toolCallId));
  });

  app.get('/v1/sessions/:id/trace/records/call/:llmCallId', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const llmCallId = Number(pathParam(request, 'llmCallId'));
    // NaN / 小数 / 非正整数由 service 判定并落空态 VO，route 不预钳制（OD-3）。
    return sendOk(reply, await deps.runTraceRecordService.buildCallRecord(id, llmCallId));
  });

  // run 轨迹单条消息详情（技术方案 2026-10-25-run-trace-content-and-prompt §5.4）：
  // 用户消息抽屉按 messageId（= run 锚点 id）主键直查，空态口径与上面两个端点一致。
  app.get('/v1/sessions/:id/trace/records/message/:messageId', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const messageId = Number(pathParam(request, 'messageId'));
    return sendOk(reply, await deps.runTraceRecordService.buildMessageRecord(id, messageId));
  });

  app.get('/v1/sessions/:id/todos', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const todos = await deps.todoRepo.listBySession(id);
    return sendOk(reply, todos.map(toTodoVO));
  });

  app.patch('/v1/sessions/:sessionId/todos/:todoId', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request, 'sessionId');
    await requireSessionOwner(userId, sessionId);
    const todoId = pathId(request, 'todoId');
    const body = bodyOf<{ status?: string | null; content?: string | null }>(request);
    // 与 mao-cli TODO_STATUS 对齐的枚举校验：任意字符串直接写库会让列表渲染/筛选凭空多出未知状态。
    if (body.status != null && !TODO_STATUSES.has(body.status)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `status 只能为 ${[...TODO_STATUSES].join('|')}`);
    }
    const fields: Record<string, unknown> = {};
    if (body.status != null) fields.status = body.status;
    if (body.content != null) fields.content = body.content;
    if (Object.keys(fields).length === 0) {
      return sendOk(reply);
    }
    // 先确认目标存在再降级：假 id 无条件 resetInProgressExcept 会把真实 in_progress 抹成 pending
    // （TaskUpdateTool 走 resetInProgressIfExists 同口径，REST 路径此前漏了这层守卫）。
    if (!(await deps.todoRepo.existsById(todoId, sessionId))) {
      throw new BusinessException(ErrorCode.TODO_NOT_FOUND);
    }
    if (body.status === 'in_progress') {
      await deps.todoRepo.resetInProgressExcept(sessionId, todoId);
    }
    if (!(await deps.todoRepo.updateFields(todoId, sessionId, fields))) {
      // SELECT 与 UPDATE 之间被并发删除：同样按不存在处理，不得恒 200 假成功。
      throw new BusinessException(ErrorCode.TODO_NOT_FOUND);
    }
    return sendOk(reply);
  });

  app.delete('/v1/sessions/:sessionId/todos/:todoId', async (request, reply) => {
    const userId = requireUserId(request);
    const sessionId = pathId(request, 'sessionId');
    await requireSessionOwner(userId, sessionId);
    await deps.todoRepo.logicalDelete(pathId(request, 'todoId'), sessionId);
    return sendOk(reply);
  });

  app.get('/v1/sessions/:id/queue', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    await requireSessionOwner(userId, id);
    const queue = await deps.messageQueueService.listPending(id);
    const vos = queue.map(toQueueMessageVO);
    const ids = collectEntityIds(vos.map((v) => v.userId));
    if (ids.length > 0 && deps.userLookup != null) {
      const users = await deps.userLookup.findByIds(ids);
      const userMap = new Map(users.map((u) => [u.id, u]));
      for (const vo of vos) {
        if (vo.userId == null) continue;
        const user = userMap.get(vo.userId);
        vo.userName = user?.displayName ?? user?.username ?? null;
      }
    }
    return sendOk(reply, vos);
  });

  /**
   * 飞书入站排队列表（web/桌面端 QueuePanel）：只读，含队列内位次与本人可取消标记。
   * 与 /queue（本地 message_queue）并列展示，互不影响消费语义。
   */
  app.get('/v1/sessions/:id/inbound-queue', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    const session = await requireSessionOwner(userId, id);
    const view = deps.feishuInboundQueueView;
    if (view == null) return sendOk(reply, { runningChannel: null, lastRunFailed: false, items: [] });
    const payload = await view.list(
      { id: session.id!, userId: session.userId ?? null, phase: session.phase ?? null },
      userId,
    );
    return sendOk(reply, payload);
  });

  /**
   * 取消一条飞书排队消息（仅本人；发送者未绑定 mao 账号时由会话 owner 放行）。
   * 结果统一 HTTP 200 + result（仓库 BusinessException 约定：除 401/403/413 外一律 200）：
   * CANCELLED / ALREADY_STARTED / NOT_FOUND。403 仍走既有 FORBIDDEN 通道。
   */
  app.delete('/v1/sessions/:id/inbound-queue/:queueId', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request);
    const queueId = pathId(request, 'queueId');
    const session = await requireSessionOwner(userId, id);
    const view = deps.feishuInboundQueueView;
    if (view == null) return sendOk(reply, { result: 'NOT_FOUND' });
    const result = await view.cancel({ id: session.id!, userId: session.userId ?? null }, queueId, userId);
    return sendOk(reply, { result });
  });
}

/** 轨迹阈值钳制：非法 query 回落默认区间，避免越界值把整个会话都标成慢 / 贵。 */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

/** 金额阈值钳制：保留小数，不做取整（0.5 这类值必须原样落进比较口径）。 */
function clampCost(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/** tool_call_id 路径参数长度上限（各 provider 的 call id 都远小于此）：超长按空态 VO 处理。 */
const TOOL_CALL_ID_MAX_LENGTH = 128;

/** REST PATCH 待办的状态全集：与 mao-cli `TODO_STATUS` 及库内语义一致。 */
const TODO_STATUSES = new Set(['pending', 'in_progress', 'completed', 'cancelled']);

/**
 * 建会话时 CLOUD 工作区的归属校验（N-5）：用户自建会话的工作区必须位于本人每用户
 * 工作区根之下，或是受管机器人通道工作区（技术方案 2026-11-02）——本人私聊
 * （private-{userId} / p2p-{userId}），或本人有会话参与过的群工作区。
 * 飞书/钉钉入站通道会话仍由消息上下文在内部创建（可信调用方直接调 SessionService），
 * 本函数只管用户经 HTTP 自建的场景。docker 模式下会话工作区会以 rw 挂进该用户的
 * 运行时容器，缺少这道校验可把其他用户的通道工作区（如飞书私聊 private-{userId}）
 * 挂进本人容器，构成跨用户读写；群工作区按设计多用户共享，参与性由调用方判定
 * （与容器挂载侧 planSessionWorkspace 的私聊归属校验同口径）。LOCAL 模式的工作区
 * 是宿主机本机项目目录，与此无关。
 */
async function assertOwnedSessionWorkspace(
  pathSandbox: PathSandbox,
  userId: number,
  executionMode: string | null | undefined,
  workspace: string | null | undefined,
  existsSessionUnderWorkspace?: (userId: number, path: string) => Promise<boolean>,
): Promise<void> {
  if (workspace == null || workspace.length === 0) return;
  // createSession 对 executionMode 的默认值是 CLOUD：未显式传时按 CLOUD 口径校验
  if ((executionMode ?? 'CLOUD') !== 'CLOUD') return;
  const userRoot = resolve(pathSandbox.getWorkspaceRoot(), String(userId));
  const target = resolve(workspace);
  if (target === userRoot || target.startsWith(userRoot + sep)) return;
  if (target.replace(/\\/g, '/').includes('/shared-workspaces/')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '共享工作区会话必须指定 sharedWorkspaceId');
  }
  const channel = parseChannelWorkspace(target, pathSandbox.getWorkspaceRoot());
  if (channel == null) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'workspace 必须位于本人工作区根目录之下');
  }
  if (channel.chatType === 'private') {
    if (channel.ownerUserId !== userId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'workspace 必须位于本人工作区根目录之下');
    }
    return;
  }
  // 群工作区：按设计多人共享（容器挂载侧同款不按 userId 拒绝），但用户自建入口
  // 要求本人参与过；缺省判定函数时拒绝（fail-closed）
  const participated = existsSessionUnderWorkspace == null ? false : await existsSessionUnderWorkspace(userId, target);
  if (!participated) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'workspace 必须位于本人工作区根目录或本人参与过的机器人通道工作区之下');
  }
}
