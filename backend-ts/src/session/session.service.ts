import { mkdirSync, existsSync, rmSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { javaLocalDateTimeString, nowSql, nowSqlMs } from '../common/datetime.js';
import {
  ADMIN_KEYWORD_CACHE_MAX,
  ADMIN_KEYWORD_CACHE_TTL_MS,
  ADMIN_MATCHED_SESSION_LIMIT,
  ADMIN_SEARCH_SQL_TIMEOUT_MS,
  DEFAULT_SESSION_SEARCH_LIMITS,
  SEARCH_KEYWORD_MAX_LENGTH,
  USER_SEARCH_BATCH_SIZE,
  USER_SEARCH_MIN_BATCH_BUDGET_MS,
  buildSnippet,
  escapeLike,
  indexOfIgnoreCase,
  isSearchTimeoutError,
  validateKeywordSearchWindow,
  messageRoleClause,
  normalizeMessageScope,
  normalizeUserSearchParams,
  resolveActivityWindow,
  resolveRecentDaysWindow,
  resolveUserSearchWindow,
  type ActivityWindow,
  type MessageSearchScope,
  type SessionSearchRuntimeLimits,
} from './message-search.js';
import type {
  ChannelSessionBrief,
  MessageSearchHitRow,
  UserSearchCandidateFilter,
  UserSearchSessionRow,
} from './session.repository.js';
import { SearchConcurrencyLimiter } from './search-concurrency-limiter.js';
import type { Db } from '../db/db.js';

export { buildSnippet, indexOfIgnoreCase };
import { collectEntityIds, parseEntityId } from '../common/request.js';
import { isMultimodalContentParts } from '../common/multimodal-content.js';
import type { EnvironmentInfoProvider } from '../harness/core/environment-info.js';
import { MessageHistoryNormalizer, missingToolResultText } from '../harness/core/message-history-normalizer.js';
import { isRealUserMessage } from '../harness/core/compaction-service.js';
import type { ChatMessage } from '../harness/llm/chat-request.js';
import { CloudWorkspaceResolver } from '../harness/safety/cloud-workspace-resolver.js';
import type { PathSandbox } from '../harness/safety/path-sandbox.js';
import { channelWorkspaceProjectKey, parseChannelWorkspace } from '../harness/container/channel-workspace.js';
import type { ExperienceMountService } from '../harness/experience/experience-mount.service.js';
import { fromString as permissionFromString } from './permission-level.js';
import type { GitOperationService } from './git-operation.service.js';
import type { SessionCompactionService } from './session-compaction.service.js';
import type { SessionCompactionEventService } from './session-compaction-event.service.js';
import { FileChangeRepository, isSessionSource, MessageRepository, SessionRepository, type FocusCandidateRow, type SessionListFilter, type SessionSource } from './session.repository.js';
import { SessionTodoRepository } from './activity.repository.js';
import type {
  AgentLookup,
  AgentRef,
  ContextAnchor,
  FileChange,
  Message,
  MessagePage,
  MessageSearchGroup,
  MessageSearchHit,
  MessageSearchResult,
  LlmModelLookup,
  LocalWorkspaceSummaryRow,
  Session,
  SessionGroupBucket,
  SessionGroupPage,
  SessionTodo,
  UserCommandLookup,
} from './types.js';
import { SessionGroupKey, ACTIVE_PHASE_SQL_LIST, type GroupFilterSql } from './util/session-group-key.js';
import { GitUrlParser } from './util/git-url-parser.js';
import { toStoredContentJson, userMessagePreview } from './session-vo.js';
import { buildUserContentParts } from './util/image-url-annotation.js';
import { stripCitationMarkers } from './util/citation-markers.js';
import { stripPromptSectionsForDisplay } from './util/prompt-sections.js';
import { countsUnreadOnTerminal } from './util/terminal-unread.js';
import { errorText } from '../common/errors.js';
import {
  accessibleSessionParams,
  accessibleSessionSql,
  assertSessionAccessible,
  canManageSharedSessionLifecycle,
  isSharedWorkspaceSession,
} from './session-access.js';
import { isSharedWorkspacePath, isUnderSharedWorkspacesRoot, sharedWorkspaceProjectKey } from '../shared-workspace/shared-workspace-path.js';

/** dump_user_messages 的扫描批次：非真实用户消息被过滤时按此粒度继续向前翻。 */
const RECENT_USER_MESSAGE_SCAN_BATCH = 50;
/** 写入会话工作区的 runtime 临时目录/文件前缀，会话删除时一并清理。 */
const RUNTIME_WORKSPACE_PREFIX = 'mao-runtime-';
/** cleanupIncompleteTail 只扫最近这么多条：不完整工具输出只会在尾部，避免长会话每次全量加载。 */
const INCOMPLETE_TAIL_SCAN_LIMIT = 200;

/** 管理端关键词召回缓存条目：ids 为 LIKE 复核后的命中会话，truncated 表示命中过多、已退回 EXISTS 口径。 */
interface AdminKeywordCacheEntry {
  ids: number[];
  truncated: boolean;
  at: number;
}

/** 正文扫描结果：rows 供搜索面板直接组装结果，matchedIds / snippets 供列表过滤。 */
interface ContentScanResult {
  rows: UserSearchSessionRow[];
  matchedIds: number[];
  /** 会话 id → 最近一条命中消息的正文前缀（仅 withSnippet 时填充）。 */
  snippets: Map<number, string | null>;
  /** 正文实际覆盖的候选会话数。 */
  covered: number;
  /** false = 没扫完（时间预算耗尽或某批超时），已扫到的命中仍然有效。 */
  complete: boolean;
}

/** 管理端会话列表的「活跃时间」窗口选项，语义见 resolveActivityWindow。 */
export interface AdminSessionListOptions {
  /** 'ALL' = 不限时间；'1D' / '3D' / '7D' / '30D' / '90D' = 最近 N 天（含今天）；缺省 = 最近 7 天 */
  range?: string | null;
  /** 显式起始日（含），YYYY-MM-DD，Asia/Shanghai 日历；优先级高于 range 预设 */
  dateFrom?: string | null;
  /** 显式结束日（含整日），YYYY-MM-DD */
  dateTo?: string | null;
}

/**
 * 列表过滤的匹配信息（技术方案 2026-12-20 §5.3）：标题通道命中完整，正文通道受扫描上限与时间预算约束。
 */
export interface SessionFilterMatch {
  titleHit: boolean;
  /** 正文命中时：该会话最近一条命中的用户消息片段；仅标题命中时为 null。 */
  snippet: string | null;
}

export interface SessionFilterResult {
  /** 命中的主会话 id（ACTIVE + ARCHIVED），最近活跃倒序。 */
  ids: number[];
  matches: Map<number, SessionFilterMatch>;
  /** 正文没扫完：候选超扫描上限 / 超出时间预算 / 并发闸门拒绝。 */
  partial: boolean;
  /** 正文实际覆盖的候选会话数。 */
  scannedSessions: number;
}

export class SessionService {
  constructor(
    private readonly sessionRepo: SessionRepository,
    private readonly messageRepo: MessageRepository,
    private readonly fileChangeRepo: FileChangeRepository,
    private readonly agentLookup: AgentLookup,
    /** 模型查询：客户端选模型的合法性校验（技术方案 2026-11-24 §6.3）。 */
    private readonly modelLookup: LlmModelLookup,
    private readonly pathSandbox: PathSandbox,
    private readonly environmentInfoProvider: EnvironmentInfoProvider,
    _userCommandService: UserCommandLookup,
    private readonly gitOperationService: GitOperationService,
    private readonly sessionCompactionService: SessionCompactionService,
    private readonly sessionCompactionEventService: SessionCompactionEventService,
    private readonly todoRepo?: SessionTodoRepository,
    /** 会话删除时清理 runtime 目录（含上传的 incoming 文件）的回调，可选。 */
    private readonly cleanupRuntimeDir?: (userId: number, sessionId: number) => void,
    /** 会话删除时停止其浏览器直播（租约方案 §3.2/D7：先停浏览器、再删运行时目录）。可选。 */
    private readonly stopSessionBrowserLive?: (sessionId: number) => void,
    /** 会话删除时关闭其全部云端终端的回调，可选。 */
    private readonly closeSessionTerminals?: (sessionId: number) => void,
    /** 会话删除后清理绑定资源（如定时任务）。失败只记日志，不回滚已删除的会话。 */
    private readonly onSessionDeleted?: (sessionId: number) => Promise<void> | void,
    /** 会话删除时物理删其会话级审批放行规则（V135 级联）。 */
    private readonly deleteSessionApprovalRules?: (sessionId: number) => Promise<void>,
    /** 团队经验库挂载（技术方案 2026-10-24 §3.3）：CLOUD 会话创建时同步 团队经验 符号链接。可选注入。 */
    private readonly experienceMount?: ExperienceMountService | null,
    /** 与逻辑删同事务写入归档墓碑，避免后续清理失败留下可访问归档。 */
    private readonly onSessionLogicalDeleted?: (sessionId: number, tx: Db) => Promise<void>,
    /** 搜索并发闸门；测试可注入更小上限验证快速失败。 */
    private readonly searchLimiter: SearchConcurrencyLimiter = new SearchConcurrencyLimiter(),
    /**
     * 会话搜索阈值读取（system_setting「会话搜索」卡片，V245）：每次搜索现读，管理员改完即生效。
     * 装配时传 `() => settingService.getSessionSearchLimits()`；缺省（单测）回落代码默认值。
     */
    private readonly searchLimits?: () => Promise<SessionSearchRuntimeLimits>,
    /** 客户端选用 Agent 时的角色可见判定。渠道内部 createSession 不走这道门。 */
    private readonly agentRoleVisibility?: {
      isAgentVisibleToUser(userId: number, agent: AgentRef): Promise<boolean>;
    },
    private readonly sharedWorkspaceAccess?: import('./session-access.js').SharedWorkspaceAccessLookup | null,
    private readonly sessionUserStateRepo?: import('./session-user-state.repository.js').SessionUserStateRepository | null,
    /**
     * 主会话创建成功后的通知（多端实时同步，2026-12-25）：HTTP / 飞书 / 钉钉 / 微信 /
     * openapi / signal 都经 createSession，统一在此触发，装配层负责向该用户全部在线连接广播。
     * 通知失败只记日志，不影响创建结果。缺省（单测）时跳过。
     */
    private readonly onSessionCreated?: (session: Session) => void | Promise<void>,
  ) {}

  /** 会话搜索阈值：每次搜索现读；路由层经 /v1/sessions/search-limits 透出给客户端做校验与文案。 */
  async getSearchLimits(): Promise<SessionSearchRuntimeLimits> {
    return this.searchLimits ? this.searchLimits() : DEFAULT_SESSION_SEARCH_LIMITS;
  }

  /** 同一会话的 context token / manifest 写入按调用顺序串行，避免并发 UPDATE 把旧快照写回去。 */
  private readonly contextTokenWrites = new Map<number, Promise<void>>();

  /** 同一会话的 runtime_status 读改写按调用顺序串行，避免后写整列盖掉先写的瞬态字段。 */
  private readonly runtimeStatusWrites = new Map<number, Promise<void>>();

  /** 管理端关键词召回缓存（键含搜索范围与时间窗，见 resolveAdminKeywordSessions）。 */
  private readonly adminKeywordCache = new Map<string, AdminKeywordCacheEntry>();

  async createSession(
    userId: number,
    agentId: number | null | undefined,
    title: string | null | undefined,
    executionMode?: string | null,
    workspace?: string | null,
    permissionLevel?: string | null,
    isGit?: boolean | null,
    platform?: string | null,
    shellPath?: string | null,
    osVersion?: string | null,
    modelId?: number | null,
    cloudProjectKey?: string | null,
    workspaceMode?: string | null,
    gitCloneUrl?: string | null,
    gitBranch?: string | null,
    source?: SessionSource | null,
    targetDeviceId?: string | null,
    targetDeviceName?: string | null,
    /**
     * 客户端入口加固（技术方案 2026-11-24 §6.3）：只有 HTTP 客户端路由传 true。
     * 飞书/钉钉等内部通道用同一方法建会话、并把「机器人配置的模型」作为显式 modelId，
     * 它们不受客户端可见性限制（需求要求关掉可见性后渠道照常可用）。
     */
    opts?: { enforceClientModel?: boolean; enforceClientAgent?: boolean; sharedWorkspaceId?: number | null },
  ): Promise<Session> {
    let resolvedAgentId = parseEntityId(agentId);
    if (resolvedAgentId == null) {
      resolvedAgentId = (await this.agentLookup.requireDefaultAgent()).id;
    }
    const agent = await this.agentLookup.findById(resolvedAgentId);
    if (agent == null) {
      throw new BusinessException(ErrorCode.AGENT_NOT_FOUND);
    }
    if (agent.enabled === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 已停用');
    }
    if (opts?.enforceClientAgent === true) {
      await this.assertAgentClientUsable(agent, userId);
    }
    const resolvedModelId = parseEntityId(modelId);
    if (resolvedModelId != null && opts?.enforceClientModel === true) {
      await this.assertModelSelectableByClient(resolvedModelId, agent.defaultModelId);
    }

    const sharedWorkspaceId = parseEntityId(opts?.sharedWorkspaceId);
    if (sharedWorkspaceId != null) {
      if ((executionMode ?? 'CLOUD') !== 'CLOUD') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '共享工作区仅支持云端模式');
      }
      if (source === 'embed') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '嵌入会话不能使用共享工作区');
      }
      if (this.sharedWorkspaceAccess == null) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '共享工作区不可用');
      }
      const membership = await this.sharedWorkspaceAccess.findMembership(sharedWorkspaceId, userId);
      if (membership == null) {
        throw new BusinessException(ErrorCode.FORBIDDEN, '无权访问该共享工作区');
      }
    } else if (workspace != null && workspace.length > 0
      && typeof this.pathSandbox.getWorkspaceRoot === 'function'
      && isUnderSharedWorkspacesRoot(workspace, this.pathSandbox.getWorkspaceRoot())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '共享工作区会话必须指定 sharedWorkspaceId');
    }

    const resolvedExecutionMode = sharedWorkspaceId != null ? 'CLOUD' : (executionMode != null ? executionMode : 'CLOUD');
    // LOCAL 创建即绑定执行端设备（技术方案 2026-11-05 D5/D14）：仅 LOCAL 落库，CLOUD 忽略；
    // 创建后没有任何改写这两个字段的路径（惰性认领只补 NULL 行），即「不可改绑」。
    // 白名单/trim/长度校验由 route 的 normalizeTargetDeviceId/Name 完成；内部渠道均不传（undefined）。
    const resolvedTargetDeviceId = resolvedExecutionMode === 'LOCAL' ? targetDeviceId ?? null : null;
    const resolvedTargetDeviceName = resolvedExecutionMode === 'LOCAL' ? targetDeviceName ?? null : null;
    const session: Session = {
      userId,
      agentId: resolvedAgentId,
      title: title != null ? title : '未命名会话',
      status: 'ACTIVE',
      executionMode: resolvedExecutionMode,
      targetDeviceId: resolvedTargetDeviceId,
      targetDeviceName: resolvedTargetDeviceName,
      permissionLevel: permissionLevel != null ? permissionLevel : 'READ_ONLY',
      isGit: isGit ?? null,
      platform: platform ?? null,
      shellPath: shellPath ?? null,
      osVersion: osVersion ?? null,
      modelId: resolvedModelId,
      phase: 'IDLE',
      elapsedMs: 0,
      sessionType: 'NORMAL',
      source: source ?? 'web',
      sharedWorkspaceId: sharedWorkspaceId ?? null,
    };

    if (sharedWorkspaceId != null) {
      const shared = await this.sharedWorkspaceAccess!.findWorkspace(sharedWorkspaceId);
      if (shared == null) {
        throw new BusinessException(ErrorCode.FORBIDDEN, '无权访问该共享工作区');
      }
      session.workspace = shared.workspacePath;
      session.projectKey = sharedWorkspaceProjectKey(sharedWorkspaceId);
    } else if (session.executionMode === 'CLOUD') {
      if (workspace != null && workspace.length > 0) {
        session.workspace = workspace;
        // 显式 cloudProjectKey（如飞书通道 feishu-{botId}-private-{uid}）优先于路径尾段推导，
        // 否则 feishu-chat 工作区会因 projectKey 不匹配被误判为群聊分组。
        const explicitKey = cloudProjectKey != null && cloudProjectKey.trim().length > 0
          ? cloudProjectKey.trim()
          : null;
        if (explicitKey != null) {
          session.projectKey = explicitKey;
        } else {
          // 通道工作区只带显式 workspace（总览「用于新任务」/ 分组 +）时按通道规则生成 key：
          // 派生路径尾段会得到 private-7 / oc_xxx，丢失通道前缀后分组与 /tasks 私聊过滤都会退化。
          const channel = parseChannelWorkspace(workspace, this.pathSandbox.getWorkspaceRoot());
          session.projectKey = channel != null
            ? channelWorkspaceProjectKey(channel, channel.leaf)
            : SessionService.deriveProjectKey(workspace);
        }
      } else {
        session.workspace = null;
        session.projectKey = null;
      }
    } else {
      session.workspace = workspace ?? null;
      session.projectKey = SessionService.deriveProjectKey(workspace ?? null);
    }

    await this.sessionRepo.insert(session);
    // created_at/updated_at 由 DB DEFAULT CURRENT_TIMESTAMP 生成且 insert 不回读，内存对象
    // 拿不到。缺了它们 POST /sessions 的 VO 会少掉两个时间字段，桌面端把新会话实体直接
    // 写入列表后，组内排序（updatedAt DESC）落 0 值沉底，再被「定位当前会话」的居中滚动
    // 拉到列表中下部——即新会话发送后左侧列表跳到中间段的 bug。这里用与 VO 相同格式的
    // 本地时间回填，与 DB 生成的值同秒级、偏差可忽略。
    const nowLocal = javaLocalDateTimeString(new Date());
    if (session.createdAt == null) session.createdAt = nowLocal;
    if (session.updatedAt == null) session.updatedAt = nowLocal;

    if (session.executionMode === 'CLOUD') {
      if (sharedWorkspaceId != null) {
        const env = await this.environmentInfoProvider.detect(session.workspace);
        session.isGit = env.isGit;
        session.platform = env.platform;
        session.shellPath = env.shell;
        session.osVersion = env.osVersion;
        await this.sessionRepo.updateById(session);
      } else if (session.workspace == null || session.workspace.length === 0) {
        try {
          await this.initializeCloudWorkspace(session, userId, workspaceMode ?? null, cloudProjectKey ?? null, gitCloneUrl ?? null, gitBranch ?? null);
          const env = await this.environmentInfoProvider.detect(session.workspace);
          session.isGit = env.isGit;
          session.platform = env.platform;
          session.shellPath = env.shell;
          session.osVersion = env.osVersion;
          await this.sessionRepo.updateById(session);
        } catch (e) {
          await this.rollbackCreatedSession(session);
          throw e;
        }
      } else {
        const env = await this.environmentInfoProvider.detect(session.workspace);
        session.isGit = env.isGit;
        session.platform = env.platform;
        session.shellPath = env.shell;
        session.osVersion = env.osVersion;
        await this.sessionRepo.updateById(session);
      }
      await this.mountExperienceLibrary(session);
    }

    // 多端实时同步：主会话创建成功后通知（装配层广播给该用户全部在线连接）。通知失败
    // 只记日志，不回滚已创建的会话，也不影响创建接口返回。
    if (session.sessionType === 'NORMAL') {
      try {
        await this.onSessionCreated?.(session);
      } catch (e) {
        console.error(`会话创建通知失败 sessionId=${session.id}`, e);
      }
    }

    return session;
  }

  /**
   * 历史 LOCAL 会话惰性认领（技术方案 2026-11-05 D15）：条件更新，只在 target_device_id 为空时写入。
   * 返回生效后的绑定；影响行数为 0 表示已被其他连接认领，读回现值（不覆盖）。
   */
  async claimTargetDevice(
    sessionId: number,
    deviceId: string,
    deviceName: string | null,
  ): Promise<{ targetDeviceId: string | null; targetDeviceName: string | null } | null> {
    if (deviceId == null || deviceId === '') return null;
    await this.sessionRepo.claimTargetDevice(sessionId, deviceId, deviceName);
    const session = await this.sessionRepo.findById(sessionId);
    if (!session) return null;
    return {
      targetDeviceId: session.targetDeviceId ?? null,
      targetDeviceName: session.targetDeviceName ?? null,
    };
  }

  /** 执行端技能目录落库（客户端 skill_sync_done 自报）：仅供提示词拼技能文档路径。 */
  async updateLocalSkillsDir(sessionId: number, localSkillsDir: string | null): Promise<void> {
    await this.sessionRepo.updateLocalSkillsDir(sessionId, localSkillsDir);
  }

  /**
   * 团队经验库挂载（技术方案 2026-10-24 §3.3）：按 Agent 开关同步工作区符号链接。
   * 整体降级：挂载失败只记日志——链接缺失损失的是经验检索能力，不应阻断建会话。
   */
  private async mountExperienceLibrary(session: Session): Promise<void> {
    if (this.experienceMount == null || session.agentId == null) return;
    if (session.workspace == null || session.workspace.length === 0) return;
    try {
      const agent = await this.agentLookup.findById(session.agentId);
      if (agent == null) return;
      this.experienceMount.syncForSession(
        session.workspace,
        session.agentId,
        (agent.experienceLibraryEnabled ?? 1) === 1,
      );
    } catch (e) {
      console.error(`Failed to mount experience library for session ${session.id}:`, e);
    }
  }

  private async initializeCloudWorkspace(
    session: Session,
    userId: number,
    workspaceMode: string | null,
    cloudProjectKey: string | null,
    gitCloneUrl: string | null,
    gitBranch: string | null,
  ): Promise<void> {
    const mode = workspaceMode != null ? workspaceMode : 'new';

    if (mode === 'git' && gitCloneUrl != null && gitCloneUrl.trim().length > 0) {
      GitUrlParser.validate(gitCloneUrl);
      const slug = GitUrlParser.extractSlug(gitCloneUrl);
      const projectPath = CloudWorkspaceResolver.resolveProjectWorkspace(this.pathSandbox, userId, slug);
      // 项目工作区按 (userId, slug) 共享，不是本次会话独占：clone 失败只允许清理本次新建的目录，
      // 已有内容的目录必须原样保留（clone 进非空目录必然失败，删掉会毁掉上一条会话的整个仓库）。
      const projectExisted = existsSync(projectPath);
      this.ensureWorkspaceDirectory(projectPath);
      const result = await this.gitOperationService.clone(gitCloneUrl, gitBranch, projectPath, userId, session.id ?? null);
      if (!result.success) {
        if (!projectExisted) this.deleteWorkspaceDirectory(projectPath);
        throw new BusinessException(ErrorCode.GIT_CLONE_FAILED, result.error ?? ErrorCode.GIT_CLONE_FAILED.message);
      }
      session.workspace = projectPath;
      session.projectKey = slug;
      await this.sessionRepo.updateById(session);
    } else if (mode === 'existing' && cloudProjectKey != null && cloudProjectKey.trim().length > 0) {
      const slug = CloudWorkspaceResolver.normalizeAndValidate(cloudProjectKey);
      const projectPath = CloudWorkspaceResolver.resolveProjectWorkspace(this.pathSandbox, userId, slug);
      if (!existsSync(projectPath)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `工作区 "${slug}" 不存在`);
      }
      session.workspace = projectPath;
      session.projectKey = slug;
      await this.sessionRepo.updateById(session);
    } else if (cloudProjectKey != null && cloudProjectKey.trim().length > 0) {
      const slug = CloudWorkspaceResolver.normalizeAndValidate(cloudProjectKey);
      const projectPath = CloudWorkspaceResolver.resolveProjectWorkspace(this.pathSandbox, userId, slug);
      this.ensureWorkspaceDirectory(projectPath);
      session.workspace = projectPath;
      session.projectKey = slug;
      await this.sessionRepo.updateById(session);
    } else {
      const autoPath = resolve(this.pathSandbox.getWorkspaceRoot(), String(userId), String(session.id));
      this.ensureWorkspaceDirectory(autoPath);
      session.workspace = autoPath;
      session.projectKey = SessionService.deriveProjectKey(autoPath);
      await this.sessionRepo.updateById(session);
    }
  }

  private async rollbackCreatedSession(session: Session): Promise<void> {
    if (session.id == null) {
      return;
    }
    const workspace = session.workspace;
    await this.sessionRepo.logicalDelete(session.id);
    if (isSharedWorkspaceSession(session) || (workspace != null && isUnderSharedWorkspacesRoot(workspace, this.pathSandbox.getWorkspaceRoot()))) {
      return;
    }
    if (workspace != null && workspace.trim().length > 0) {
      this.deleteWorkspaceDirectory(workspace);
    }
  }

  async listSessions(userId: number, keyword?: string | null, status?: string | null): Promise<Session[]> {
    const { whereSql, params } = this.baseSessionListQuery(userId, keyword, status);
    const sessions = await this.sessionRepo.list(whereSql, params, 'ORDER BY updated_at DESC, id DESC');
    await this.applyUserState(userId, sessions);
    return sessions;
  }

  /**
   * 聚焦模式分桶候选（技术方案 2026-12-05）：当前用户全部 ACTIVE 主会话的轻量投影。
   * 只做服务端分桶，不整行读取；命中分页的会话再按 id 取整行。
   */
  listFocusCandidates(userId: number): Promise<FocusCandidateRow[]> {
    return this.sessionRepo.listFocusCandidates(userId);
  }

  /** 按 id 批量取整行（聚焦首包 / 分页只富化实际返回的会话）。 */
  listSessionsByIds(ids: number[]): Promise<Session[]> {
    return this.sessionRepo.listByIds(ids);
  }

  /** IM 渠道 `/tasks` 列表转发（技术方案 2026-11-22 §4.2；口径见仓库层注释）。 */
  async listRecentChannelSessionBriefs(
    userId: number,
    source: SessionSource,
    limit: number,
    excludeProjectKeyPrefixes: string[] = [],
  ): Promise<ChannelSessionBrief[]> {
    return this.sessionRepo.listRecentChannelSessionBriefs(userId, source, limit, excludeProjectKeyPrefixes);
  }

  /**
   * 浏览器端在已有本地工作区新建本地任务（技术方案 2026-11-17）：按工作区聚合该用户
   * LOCAL 主会话的设备绑定与环境快照，作为新建下拉与创建回显的数据源（见仓库层口径注释）。
   */
  async listLocalWorkspaceSummaries(userId: number): Promise<LocalWorkspaceSummaryRow[]> {
    return this.sessionRepo.listLocalWorkspaceSummaries(userId);
  }

  /** 按目标设备聚合 LOCAL 工作区（技术方案 2026-12-23 §4.3）。 */
  async listLocalWorkspaceSummariesByDevice(userId: number, deviceId: string): Promise<LocalWorkspaceSummaryRow[]> {
    return this.sessionRepo.listLocalWorkspaceSummariesByDevice(userId, deviceId);
  }

  /** 该用户全部会话（含归档）的工作区去重集合：通道工作区参与性判定（群聊可见性）共用。 */
  async listWorkspacesByUser(userId: number): Promise<string[]> {
    return this.sessionRepo.listWorkspacesByUser(userId);
  }

  async listSessionGroups(userId: number, keyword: string | null | undefined, status: string | null | undefined, previewLimit: number): Promise<SessionGroupBucket[]> {
    const limit = Math.max(0, previewLimit);
    const all = await this.listSessions(userId, keyword, status);
    const byKey = new Map<string, Session[]>();
    const keyOrder: string[] = [];
    for (const s of all) {
      const key = SessionGroupKey.of(s);
      if (!byKey.has(key)) {
        byKey.set(key, []);
        keyOrder.push(key);
      }
      byKey.get(key)!.push(s);
    }
    if (this.sharedWorkspaceAccess != null && (keyword == null || keyword.length === 0)) {
      const workspaceIds = await this.sharedWorkspaceAccess.listWorkspaceIdsByUser(userId);
      for (const workspaceId of workspaceIds) {
        const key = `SHARED:${workspaceId}`;
        if (!byKey.has(key)) {
          byKey.set(key, []);
          keyOrder.push(key);
        }
      }
    }
    const keys = [...keyOrder];
    keys.sort(SessionGroupKey.compareKeys);
    const groups: SessionGroupBucket[] = [];
    const agentMap = await this.batchLoadAgents(all);
    for (const key of keys) {
      const members = byKey.get(key)!;
      members.sort(SessionGroupKey.compareSessions);
      const total = members.length;
      const preview = limit >= total ? members : members.slice(0, limit);
      const first = members[0];
      const agentName = first?.agentId != null ? agentMap.get(first.agentId)?.name : undefined;
      let groupName = first?.title != null && first.title !== '飞书Bot会话' ? first.title : undefined;
      if (key.startsWith('SHARED:') && this.sharedWorkspaceAccess != null) {
        const workspaceId = Number(key.slice('SHARED:'.length));
        const workspace = Number.isSafeInteger(workspaceId) ? await this.sharedWorkspaceAccess.findWorkspace(workspaceId) : null;
        if (workspace?.name) groupName = workspace.name;
      }
      groups.push({ key, label: SessionGroupKey.formatLabel(key, agentName, groupName), total, hasMore: total > limit, sessions: [...preview] });
    }
    return groups;
  }

  async listSessionsByGroup(
    userId: number,
    groupKey: string,
    keyword: string | null | undefined,
    status: string | null | undefined,
    offset: number,
    limit: number,
  ): Promise<SessionGroupPage> {
    if (groupKey == null || groupKey.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_MISSING, 'groupKey is required');
    }
    const safeOffset = Math.max(0, offset);
    const safeLimit = Math.min(Math.max(1, limit), 100);
    const base = this.baseSessionListQuery(userId, keyword, status);
    let filter;
    try {
      filter = SessionGroupKey.applyFilter(groupKey);
    } catch (e) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, (e as Error).message);
    }
    const whereSql = [...base.whereSql.split(' AND '), ...filter.clauses].join(' AND ');
    const params = [...base.params, ...filter.params];
    const total = await this.sessionRepo.count(whereSql, params);
    const orderSql = status === 'ARCHIVED'
      ? 'ORDER BY updated_at DESC, id DESC'
      // 活跃相位与 ACTIVE_PHASES（isActivePhase / 侧边栏组预览 / dashboard）同一口径，含 CANCELLING；
      // 漏列会把取消中的会话当空闲排到后面，与组预览排序互相打架。
      : `ORDER BY CASE WHEN phase IN (${ACTIVE_PHASE_SQL_LIST}) THEN 0 ELSE 1 END, updated_at DESC, id DESC`;
    const items = await this.sessionRepo.list(
      whereSql,
      params,
      `${orderSql} LIMIT ${safeLimit} OFFSET ${safeOffset}`,
    );
    await this.applyUserState(userId, items);
    const hasMore = safeOffset + items.length < total;
    return { items, total, offset: safeOffset, limit: safeLimit, hasMore };
  }

  /**
   * Embed SDK 历史列表：当前用户、指定 agent、指定来源的主会话，updated_at 倒序分页。
   * limit 上限 50、默认 20（与 groupKey 分页的 100 上限独立，浮窗场景不需要更大页）。
   */
  async listSessionsByFilter(
    userId: number,
    agentId: number | null | undefined,
    source: SessionSource,
    offset: number,
    limit: number,
  ): Promise<SessionGroupPage> {
    // 非整数（1.5 / 1e21 等）截断，避免拼进 LIMIT/OFFSET 生成非法 SQL
    const safeOffset = Math.trunc(Math.max(0, offset));
    const safeLimit = Math.min(Math.max(1, Math.trunc(limit)), 50);
    const filter: SessionListFilter = {
      userId,
      agentId: parseEntityId(agentId) ?? null,
      source,
    };
    return this.sessionRepo.pageSessionsByFilter(filter, safeOffset, safeLimit);
  }

  /** 存量 SDK 常驻会话惰性标记：仅允许 web → embed 单向迁移，幂等 */
  async markSessionSource(sessionId: number, userId: number, source: SessionSource): Promise<Session> {
    const session = await this.getSession(sessionId);
    if (session.userId !== userId) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该会话');
    }
    if (source !== 'embed') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, "source 仅允许 'embed'");
    }
    if (session.source === 'embed') {
      return session;
    }
    if (session.sharedWorkspaceId != null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '共享会话不能改为嵌入来源');
    }
    await this.sessionRepo.updateFields(sessionId, { source });
    return this.getSession(sessionId);
  }

  private baseSessionListQuery(
    userId: number,
    keyword?: string | null,
    status?: string | null,
  ): { whereSql: string; params: unknown[] } {
    const access = accessibleSessionSql();
    const clauses = [access.sql, `session_type NOT IN ('SUBAGENT', 'SIDE_TASK')`];
    const params: unknown[] = [...accessibleSessionParams(userId)];
    if (keyword != null && keyword.length > 0) {
      clauses.push('title LIKE ?');
      params.push(`%${keyword}%`);
    }
    if (status != null && status.length > 0) {
      clauses.push('status = ?');
      params.push(status);
    } else {
      clauses.push('status = ?');
      params.push('ACTIVE');
    }
    return { whereSql: clauses.join(' AND '), params };
  }

  async listSideTaskSessions(parentSessionId: number, userId: number): Promise<Session[]> {
    const parent = await this.getSession(parentSessionId);
    await assertSessionAccessible(userId, parent, this.sharedWorkspaceAccess);
    if (isSharedWorkspaceSession(parent)) {
      return this.sessionRepo.list(
        `parent_session_id = ? AND session_type = 'SIDE_TASK' AND status <> 'ARCHIVED'`,
        [parentSessionId],
        'ORDER BY created_at DESC',
      );
    }
    return this.sessionRepo.list(
      `parent_session_id = ? AND user_id = ? AND session_type = 'SIDE_TASK' AND status <> 'ARCHIVED'`,
      [parentSessionId, userId],
      'ORDER BY created_at DESC',
    );
  }

  /** 递归列出根主会话树下的全部后代边路任务（updated_at 降序平铺），归档子树隐藏、孤儿不可达。 */
  async listDescendantSideTaskSessions(rootId: number, userId: number): Promise<Session[]> {
    const root = await this.findSession(rootId);
    if (root != null && isSharedWorkspaceSession(root)) {
      await assertSessionAccessible(userId, root, this.sharedWorkspaceAccess);
      return this.sessionRepo.listDescendantSideTasks(rootId);
    }
    return this.sessionRepo.listDescendantSideTasks(rootId, userId);
  }

  /** 批量递归：多个根主会话各自的全部后代边路任务（enrichSessions 首刷聚合用，按根分组）。 */
  listDescendantSideTaskSessionsByRoots(rootIds: number[]): Promise<Map<number, Session[]>> {
    return this.sessionRepo.listDescendantSideTasksByRoots(rootIds);
  }

  /**
   * 会话列表副标题。
   * 只传主会话时，各自取最近一条用户消息。
   * 传入未归档后代边路任务时，在主会话和这些边路任务之间取时间最晚的一条。
   * 主会话不过滤 source_session_id：普通主会话的用户消息本来就是自己发的；
   * 边路提升成主会话后，复制进来的历史都会带上来源 id，那就是这条主会话的正文。
   * 只有边路任务丢掉分叉复制。复制发生在边路自己发言之前，最近一条仍是复制品，
   * 就说明这条边路还没有自己的用户消息。
   */
  async listLastUserMessagePreviews(
    sessionIds: number[],
    descendantsByRoot: Map<number, Session[]> = new Map(),
  ): Promise<Map<number, string>> {
    const roots = [...new Set(sessionIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (roots.length === 0) return new Map();
    const rootSet = new Set(roots);
    const sideToRoot = new Map<number, number>();
    for (const [rootId, list] of descendantsByRoot) {
      if (!rootSet.has(rootId)) continue;
      for (const side of list) {
        const id = side.id;
        if (id == null || rootSet.has(id) || sideToRoot.has(id)) continue;
        sideToRoot.set(id, rootId);
      }
    }
    const rows = await this.messageRepo.selectLatestUserMessagePreviews([...roots, ...sideToRoot.keys()]);
    const bySession = new Map<number, UserPreviewCandidate>();
    for (const row of rows) {
      const text = userMessagePreview(row.content);
      if (!text) continue;
      bySession.set(row.sessionId, {
        messageId: row.messageId,
        createdAt: row.createdAt,
        sourceSessionId: row.sourceSessionId,
        text,
      });
    }
    const map = new Map<number, string>();
    const sidesByRoot = new Map<number, number[]>();
    for (const [sideId, rootId] of sideToRoot) {
      const list = sidesByRoot.get(rootId) ?? [];
      list.push(sideId);
      sidesByRoot.set(rootId, list);
    }
    for (const rootId of roots) {
      const candidates: UserPreviewCandidate[] = [];
      const main = bySession.get(rootId);
      if (main) candidates.push(main);
      for (const sideId of sidesByRoot.get(rootId) ?? []) {
        const side = bySession.get(sideId);
        if (side == null || side.sourceSessionId != null) continue;
        candidates.push(side);
      }
      let best: UserPreviewCandidate | undefined;
      for (const item of candidates) {
        if (best == null || isNewerUserPreview(item, best)) best = item;
      }
      if (best) map.set(rootId, best.text);
    }
    return map;
  }

  async listSubagentSessions(parentSessionId: number, userId?: number): Promise<Session[]> {
    if (userId != null) {
      const parent = await this.findSession(parentSessionId);
      if (parent != null && isSharedWorkspaceSession(parent)) {
        await assertSessionAccessible(userId, parent, this.sharedWorkspaceAccess);
        return this.sessionRepo.list(
          `parent_session_id = ? AND session_type = 'SUBAGENT' AND status <> 'ARCHIVED'`,
          [parentSessionId],
          'ORDER BY created_at DESC',
        );
      }
      return this.sessionRepo.list(
        `parent_session_id = ? AND user_id = ? AND session_type = 'SUBAGENT' AND status <> 'ARCHIVED'`,
        [parentSessionId, userId],
        'ORDER BY created_at DESC',
      );
    }
    return this.sessionRepo.list(
      `parent_session_id = ? AND session_type = 'SUBAGENT' AND status <> 'ARCHIVED'`,
      [parentSessionId],
      '',
    );
  }

  async listSubagentSessionsWithSideTasks(parentSessionId: number, userId: number): Promise<Session[]> {
    const direct = await this.listSubagentSessions(parentSessionId, userId);
    const sideTasks = await this.listSideTaskSessions(parentSessionId, userId);
    if (sideTasks.length === 0) {
      return direct;
    }
    const sideTaskIds = sideTasks.map((s) => s.id!).filter((id) => id != null);
    if (sideTaskIds.length === 0) {
      return direct;
    }
    const placeholders = sideTaskIds.map(() => '?').join(',');
    const parent = await this.findSession(parentSessionId);
    const shared = parent != null && isSharedWorkspaceSession(parent);
    const sideChildren = await this.sessionRepo.list(
      shared
        ? `parent_session_id IN (${placeholders}) AND session_type = 'SUBAGENT' AND status <> 'ARCHIVED'`
        : `parent_session_id IN (${placeholders}) AND user_id = ? AND session_type = 'SUBAGENT' AND status <> 'ARCHIVED'`,
      shared ? sideTaskIds : [...sideTaskIds, userId],
      '',
    );
    if (sideChildren.length === 0) {
      return direct;
    }
    const merged = [...direct, ...sideChildren];
    merged.sort((a, b) => {
      const au = a.createdAt ?? '';
      const bu = b.createdAt ?? '';
      return bu.localeCompare(au);
    });
    return merged;
  }

  /**
   * 管理端会话列表。`options` 承载「活跃时间」窗口（默认最近 7 天，`range=ALL` 不限）：
   * 会话按 last_activity_at、关键词消息按 created_at 同窗过滤，避免关键词搜索退化成
   * 全表消息扫描（详见 resolveActivityWindow 的说明）。
   */
  async listSessionsForAdmin(
    page: number,
    size: number,
    userId?: number | null,
    agentId?: number | null,
    executionMode?: string | null,
    phase?: string | null,
    keyword?: string | null,
    status?: string | null,
    messageScope?: string | null,
    source?: string | null,
    options: AdminSessionListOptions = {},
  ): Promise<{ records: Session[]; total: number; current: number; size: number; matchSnippets: Record<number, string> }> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    const trimmedKeyword = keyword != null ? keyword.trim() : '';
    const scope = normalizeMessageScope(messageScope);
    // 关键词搜索才读阈值（每次现读 system_setting）；非关键词浏览不必多查五行
    const limits = trimmedKeyword.length > 0 ? await this.getSearchLimits() : null;
    if (trimmedKeyword.length > 0 && ((options.dateFrom?.trim() ?? '') === '' || (options.dateTo?.trim() ?? '') === '')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `关键词搜索请选择不超过 ${limits!.maxDays} 天的时间范围`);
    }
    const requestedActivityWindow = resolveActivityWindow(options);
    const activityWindow = trimmedKeyword.length > 0
      ? validateKeywordSearchWindow(requestedActivityWindow, limits!.maxDays)
      : requestedActivityWindow;
    if (activityWindow?.from != null) {
      clauses.push('last_activity_at >= ?');
      params.push(activityWindow.from);
    }
    if (activityWindow?.toExclusive != null) {
      clauses.push('last_activity_at < ?');
      params.push(activityWindow.toExclusive);
    }
    if (userId != null) {
      clauses.push('user_id = ?');
      params.push(userId);
    }
    // admin 侧来源筛选按「创建时来源」等值过滤；闭集外的非法值宽松忽略、不过滤（§4.1-6 定案），
    // 避免 `?source=Feishu` 这类手拼值命中 0 行被误读为「该来源没有会话」
    if (source != null && isSessionSource(source)) {
      clauses.push('source = ?');
      params.push(source);
    }
    if (agentId != null) {
      clauses.push('agent_id = ?');
      params.push(agentId);
    }
    if (executionMode != null && executionMode.length > 0) {
      clauses.push('execution_mode = ?');
      params.push(executionMode);
    }
    if (phase != null && phase.length > 0) {
      if (phase.includes(',')) {
        const phases = phase.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
        clauses.push(`phase IN (${phases.map(() => '?').join(',')})`);
        params.push(...phases);
      } else {
        clauses.push('phase = ?');
        params.push(phase);
      }
    }
    // 搜索范围决定消息正文是否含工具输出/系统消息：ALL 保留旧口径，默认只看对话双方。
    // 关键词匹配分两步：先一次性找出「命中会话 id」，再让会话表按 id 过滤。
    // 早先的两种写法都要复扫：全局 ngram 全文索引（id IN (SELECT ... MATCH ...)）会把会话
    // 过滤丢掉、message 表 68 万行时 70~80s；逐会话 EXISTS 则按 (session_id, deleted) 定位，
    // created_at 只是行内过滤，长会话的窗口外历史被一起读出来。现在消息只按创建时间窗扫一遍
    // （实测 1.6s 量级），count 与分页列表都只查 3400 行的会话表；命中集合按条件缓存 60s，
    // 翻页与重复搜索不再重扫消息表。全文索引不能用于此处的原因见 message-search.ts。
    if (trimmedKeyword.length > 0) {
      const escapedKeyword = escapeLike(trimmedKeyword);
      const matchedIds = await this.withSearchBudget(
        `admin:${userId ?? 'all'}`,
        () => this.resolveAdminKeywordSessions(trimmedKeyword, escapedKeyword, scope, activityWindow),
        limits,
      );
      if (matchedIds == null) {
        // 命中会话过多（一次性列举超限）：退回逐会话 EXISTS，宁可慢也不丢命中
        let messageSql = `SELECT /*+ MAX_EXECUTION_TIME(${ADMIN_SEARCH_SQL_TIMEOUT_MS}) */ 1 FROM message m WHERE m.session_id = \`session\`.id AND m.deleted = 0${messageRoleClause(scope)}`;
        const messageParams: unknown[] = [];
        if (activityWindow?.from != null) {
          messageSql += ' AND m.created_at >= ?';
          messageParams.push(activityWindow.from);
        }
        if (activityWindow?.toExclusive != null) {
          messageSql += ' AND m.created_at < ?';
          messageParams.push(activityWindow.toExclusive);
        }
        messageSql += ` AND m.content LIKE ? ESCAPE '\\\\'`;
        messageParams.push(`%${escapedKeyword}%`);
        clauses.push(`(title LIKE ? ESCAPE '\\\\' OR summary LIKE ? ESCAPE '\\\\' OR EXISTS (${messageSql}))`);
        params.push(`%${escapedKeyword}%`, `%${escapedKeyword}%`, ...messageParams);
      } else {
        const idClause = matchedIds.length > 0 ? ` OR id IN (${matchedIds.map(() => '?').join(', ')})` : '';
        clauses.push(`(title LIKE ? ESCAPE '\\\\' OR summary LIKE ? ESCAPE '\\\\'${idClause})`);
        params.push(`%${escapedKeyword}%`, `%${escapedKeyword}%`, ...matchedIds);
      }
    }
    clauses.push('status = ?');
    params.push(status != null && status.length > 0 ? status : 'ACTIVE');
    const whereSql = clauses.length > 0 ? clauses.join(' AND ') : '1=1';
    // 按最后活动倒序（最近有动作的浮到最前；未产生过活动的 NULL 由 MySQL 归底）；
    // last_activity_at 秒级精度：并列行补唯一 tiebreaker，保证深翻页不重复/丢行
    const result = await this.sessionRepo.selectPage(page, size, whereSql, params, 'ORDER BY last_activity_at DESC, id DESC');
    const matchSnippets = trimmedKeyword.length > 0 && result.records.length > 0
      ? await this.withSearchBudget(
        `admin:${userId ?? 'all'}`,
        () => this.loadAdminMatchSnippets(result.records, trimmedKeyword, scope, activityWindow),
        limits,
      )
      : {};
    return { ...result, current: page, size, matchSnippets };
  }

  /**
   * 管理端关键词 → 命中会话 id（一次扫描 + 结果缓存）。
   *
   * 返回 `null` 表示命中会话过多、无法一次性列举，调用方退回逐会话 EXISTS 口径。
   * 缓存键含搜索范围与时间窗：同条件翻页、重复搜索直接复用，TTL 内新增消息可能延迟可见。
   */
  private async resolveAdminKeywordSessions(
    keyword: string,
    escapedKeyword: string,
    scope: MessageSearchScope,
    activityWindow: ActivityWindow | null,
  ): Promise<number[] | null> {
    const from = activityWindow?.from ?? null;
    const to = activityWindow?.toExclusive ?? null;
    const cacheKey = [scope, from ?? '', to ?? '', keyword].join('\u0000');
    const cached = this.adminKeywordCache.get(cacheKey);
    if (cached != null && Date.now() - cached.at < ADMIN_KEYWORD_CACHE_TTL_MS) {
      return cached.truncated ? null : cached.ids;
    }
    const { ids, truncated } = await this.scanAdminKeywordSessions(escapedKeyword, scope, from, to);
    this.adminKeywordCache.delete(cacheKey);
    this.adminKeywordCache.set(cacheKey, { ids, truncated, at: Date.now() });
    if (this.adminKeywordCache.size > ADMIN_KEYWORD_CACHE_MAX) {
      const oldest = this.adminKeywordCache.keys().next().value;
      if (oldest != null) this.adminKeywordCache.delete(oldest);
    }
    return truncated ? null : ids;
  }

  /** 窗口内消息只扫一遍拿命中会话；命中过多（列举超限）时由调用方退回逐会话 EXISTS。 */
  private async scanAdminKeywordSessions(
    escapedKeyword: string,
    scope: MessageSearchScope,
    createdFrom: string | null,
    createdToExclusive: string | null,
  ): Promise<{ ids: number[]; truncated: boolean }> {
    const ids = await this.messageRepo.selectSessionIdsByContentLike(
      escapedKeyword, scope, createdFrom, createdToExclusive, ADMIN_MATCHED_SESSION_LIMIT,
    );
    return { ids, truncated: ids.length >= ADMIN_MATCHED_SESSION_LIMIT };
  }

  private async loadAdminMatchSnippets(
    records: Session[],
    keyword: string,
    scope: MessageSearchScope,
    activityWindow: ActivityWindow | null,
  ): Promise<Record<number, string>> {
    if (keyword.length === 0 || records.length === 0) {
      return {};
    }
    const sessionIds = records.map((s) => s.id).filter((id): id is number => id != null);
    if (sessionIds.length === 0) {
      return {};
    }
    // 片段与召回同口径：消息也限定在活跃时间窗内，否则会截到窗口外命中的片段
    const hits = await this.messageRepo.selectFirstMatchingMessages(
      sessionIds,
      escapeLike(keyword),
      scope,
      activityWindow?.from ?? null,
      activityWindow?.toExclusive ?? null,
    );
    const matchSnippets: Record<number, string> = {};
    for (const hit of hits) {
      const snippet = this.searchSnippet(hit.content ?? null, keyword, undefined, hit.role);
      if (snippet != null) matchSnippets[hit.sessionId] = snippet;
    }
    return matchSnippets;
  }

  async getSession(id: number): Promise<Session> {
    const session = await this.sessionRepo.findById(id);
    if (session == null) {
      throw new BusinessException(ErrorCode.SESSION_NOT_FOUND);
    }
    return session;
  }

  async requireAccessibleSession(sessionId: number, userId: number, deniedMessage = '无权操作该会话'): Promise<Session> {
    const session = await this.getSession(sessionId);
    await assertSessionAccessible(userId, session, this.sharedWorkspaceAccess, deniedMessage);
    return session;
  }

  async requireLifecycleSession(sessionId: number, userId: number): Promise<Session> {
    const session = await this.requireAccessibleSession(sessionId, userId);
    if (!(await canManageSharedSessionLifecycle(userId, session, this.sharedWorkspaceAccess))) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该会话');
    }
    return session;
  }

  getSharedWorkspaceAccess() {
    return this.sharedWorkspaceAccess ?? null;
  }

  async applyUserState(userId: number, sessions: Session[]): Promise<void> {
    if (this.sessionUserStateRepo == null || sessions.length === 0) return;
    const sharedIds = sessions.filter((s) => isSharedWorkspaceSession(s) && s.id != null).map((s) => s.id!);
    if (sharedIds.length === 0) return;
    const rows = await this.sessionUserStateRepo.listByUserAndSessions(userId, sharedIds);
    const byId = new Map(rows.map((r) => [r.sessionId, r]));
    for (const session of sessions) {
      if (!isSharedWorkspaceSession(session) || session.id == null) continue;
      const state = byId.get(session.id);
      session.unread = state?.unread === 1 ? 1 : 0;
      session.isFavorite = state?.favorite === 1 ? 1 : 0;
    }
  }

  /**
   * 「不存在即 null」的读路径（契约收口 2026-12-08 OD-1）：IM 降级、幂等预检、
   * 「已删即失败收口」等需要区分「会话不存在」的场景用。与 getSession（抛
   * SESSION_NOT_FOUND）是同一份 findById 的两种契约，勿在调用方再用
   * `.catch(() => null)` 把抛错转回 null。
   */
  async findSession(id: number): Promise<Session | null> {
    return this.sessionRepo.findById(id);
  }

  /** 批量取会话（软删会话不在结果内）：回放跨会话列表补标题/Agent 元数据用（技术方案 2026-11-27 §4.3）。 */
  async getSessionsByIds(ids: number[]): Promise<Session[]> {
    if (ids.length === 0) return [];
    return this.sessionRepo.selectByIds(ids);
  }

  async deleteSession(id: number): Promise<void> {
    // 锁前预检只为快速失败：执行提交路径（IDLE/终态 → RUNNING）可能在这次读之后才落相位，
    // 真正的拒删判据在下面的事务内复查。
    const session = await this.sessionRepo.findById(id);
    if (session != null && (
      session.phase === 'RUNNING' || session.phase === 'WAITING_APPROVAL'
      || session.phase === 'RESUMING' || session.phase === 'CANCELLING'
    )) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '会话运行中，无法删除');
    }
    await this.sessionRepo.lockActiveSessionById(id);
    // 复查相位 + 逻辑删除必须在同一事务内原子完成：lockActiveSessionById 的
    // SELECT ... FOR UPDATE 在事务外执行，语句结束行锁即释放，挡不住 check-then-act——
    // 执行体被连接池排队 / 等锁期间相位已切到 RUNNING 时，仅凭锁前的相位会把运行中的
    // 会话删掉，执行继续落在已删会话上。写法对照 promoteSideTaskToMainSession 的事务内复查。
    await this.sessionRepo.transaction(async (tx) => {
      const txRepo = new SessionRepository(tx);
      const fresh = await txRepo.findByIdForUpdate(id);
      if (fresh == null) {
        return;
      }
      if (('activeRunId' in fresh && fresh.activeRunId) || fresh.phase === 'RUNNING' || fresh.phase === 'WAITING_APPROVAL'
        || fresh.phase === 'RESUMING' || fresh.phase === 'CANCELLING') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '会话运行中，无法删除');
      }
      await txRepo.logicalDelete(id);
      await this.onSessionLogicalDeleted?.(id, tx);
    });
    // 逻辑删已提交：后续清理全部 best-effort，任何一步失败都不能阻断本地敏感文件回收。
    const cleanup = async (label: string, run: () => unknown | Promise<unknown>): Promise<void> => {
      try { await run(); } catch (e) { console.error(`Failed to ${label} for session ${id}`, e); }
    };
    if (this.deleteSessionApprovalRules) {
      // 会话级审批规则物理删（V135）：WAITING_APPROVAL 拒删守卫保证无挂起审批，
      // 规则删除失败不阻断会话删除（残留行不参与匹配——会话已删、sessionId 不复用）
      await cleanup('delete approval rules', () => this.deleteSessionApprovalRules!(id));
    }
    await cleanup('delete session compactions', () => this.sessionCompactionService.deleteBySessionId(id));
    await cleanup('delete session compaction events', () => this.sessionCompactionEventService.deleteBySessionId(id));
    await cleanup('logically delete session messages', () => this.messageRepo.logicalDeleteBySession(id));
    if (this.onSessionDeleted) {
      await cleanup('clean resources bound to session', () => this.onSessionDeleted!(id));
    }
    if (session != null) {
      // 浏览器租约（§3.2/D7）：终态不再关浏览器，删除是最后一个显式收口点。必须先于
      // cleanupRuntimeDir——.mao-browser 被删会触发 sidecar killBrowserEntry('browser_exit')
      // （不发 Browser.close），叠加 --idle-timeout=0 后 Chrome 永久存活无人管。
      await cleanup('stop session browser live', () => this.stopSessionBrowserLive?.(id));
      await cleanup('clean runtime incoming dir', () => this.cleanupRuntimeDir?.(session.userId, id));
      await cleanup('close cloud terminals', () => this.closeSessionTerminals?.(id));
      if (session.workspace != null && session.workspace.trim() !== '') {
        this.deleteRuntimeWorkspaceFiles(session.workspace);
      }
    }
  }

  /**
   * 删除会话工作区内残留的 runtime 临时文件（写入工作区时以 `mao-runtime-` 前缀存放）。
   * 仅删除该前缀命中的目录/文件，不影响用户项目文件。
   */
  private deleteRuntimeWorkspaceFiles(workspace: string): void {
    try {
      const root = this.pathSandbox.getEffectiveWorkspaceRoot(workspace);
      if (!existsSync(root) || !statSync(root).isDirectory()) return;
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (entry.name.startsWith(RUNTIME_WORKSPACE_PREFIX)) {
          rmSync(resolve(root, entry.name), { recursive: true, force: true });
        }
      }
    } catch (e) {
      console.error(`Failed to clean runtime workspace files in ${workspace}`, e);
    }
  }

  async promoteSideTaskToMainSession(sideSessionId: number, userId: number): Promise<Session> {
    return this.sessionRepo.transaction(async (tx) => {
      const txSessionRepo = new SessionRepository(tx);
      const txMessageRepo = new MessageRepository(tx);
      const txFileChangeRepo = new FileChangeRepository(tx);
      const txTodoRepo = new SessionTodoRepository(tx);

      const source = await txSessionRepo.findByIdForUpdate(sideSessionId);
      if (source == null) {
        throw new BusinessException(ErrorCode.SESSION_NOT_FOUND);
      }
      if (isSharedWorkspaceSession(source)) {
        if (!(await canManageSharedSessionLifecycle(userId, source, this.sharedWorkspaceAccess))) {
          throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该会话');
        }
      } else if (source.userId !== userId) {
        throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该会话');
      }
      if (source.sessionType !== 'SIDE_TASK') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '只有边路任务可以升级为主会话');
      }
      if (source.phase === 'RUNNING' || source.phase === 'WAITING_APPROVAL' || source.phase === 'RESUMING' || source.phase === 'CANCELLING') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '边路任务运行中，无法升级为主会话');
      }
      // 仅拒绝存在子代理子会话的提升：SIDE_TASK 子树不受阻——子树的 parent_session_id
      // 本就指向被提升会话，提升后子树在树上自然跟随新主会话，无需重挂。
      const subagentChildren = await txSessionRepo.list(
        `parent_session_id = ? AND session_type = 'SUBAGENT' AND status <> 'ARCHIVED'`,
        [sideSessionId],
        'LIMIT 1',
      );
      if (subagentChildren.length > 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '边路任务存在子代理会话，无法升级为主会话');
      }

      const target: Session = {
        userId: source.userId,
        sharedWorkspaceId: source.sharedWorkspaceId ?? null,
        agentId: source.agentId,
        title: source.title ?? '未命名会话',
        status: 'ACTIVE',
        executionMode: source.executionMode,
        workspace: source.workspace,
        permissionLevel: source.permissionLevel,
        modelId: source.modelId,
        isGit: source.isGit,
        platform: source.platform,
        shellPath: source.shellPath,
        osVersion: source.osVersion,
        // 边路提升后仍是同一台机器 / 同一 Agent 技能集：沿用执行端技能目录，避免提示词丢路径。
        localSkillsDir: source.localSkillsDir,
        phase: 'IDLE',
        summary: source.summary,
        elapsedMs: 0,
        projectKey: source.projectKey ?? SessionService.deriveProjectKey(source.workspace),
        contextTokens: null,
        lastPromptTokens: null,
        unread: 0,
        parentSessionId: null,
        sessionType: 'NORMAL',
        // 边路提升：继承源会话来源，避免「父桌面、子 Web」的展示矛盾（技术方案 D8）。
        source: source.source,
        // 边路提升继承执行端绑定（技术方案 2026-11-05 §4.1-4）：LOCAL 提升后保持设备名与定向投递。
        targetDeviceId: source.targetDeviceId,
        targetDeviceName: source.targetDeviceName,
      };
      await txSessionRepo.insert(target);
      const targetId = target.id!;

      // 消息服务端 INSERT ... SELECT 一次搬运（按 created_at, id 顺序，目标新会话空表；
      // 新自增 id 与源顺序一致，用两份 id 列表按位置建立 old→new 映射）。
      const oldMessages = await tx.query<{ id: number }>(
        `SELECT id FROM \`message\` WHERE session_id = ? AND deleted = 0 ORDER BY created_at ASC, id ASC`,
        [sideSessionId],
      );
      if (oldMessages.length > 0) {
        await tx.execute(
          `INSERT INTO \`message\` (
             session_id, sender_user_id, role, content, thinking_content, tool_call_id, tool_calls,
             token_count, model_id, metadata, source_session_id, deleted
           )
           SELECT ?, sender_user_id, role, content, thinking_content, tool_call_id, tool_calls,
             token_count, model_id, metadata, COALESCE(source_session_id, ?), 0
           FROM \`message\` WHERE session_id = ? AND deleted = 0
           ORDER BY created_at ASC, id ASC`,
          [targetId, sideSessionId, sideSessionId],
        );
      }
      const newMessages = oldMessages.length === 0
        ? []
        : await tx.query<{ id: number }>(
            `SELECT id FROM \`message\` WHERE session_id = ? AND deleted = 0 ORDER BY id ASC`,
            [targetId],
          );
      if (newMessages.length !== oldMessages.length) {
        throw new BusinessException(ErrorCode.INTERNAL_ERROR, '边路任务消息复制数量不一致，请重试');
      }
      const messageIdMap = new Map<number, number>();
      for (let i = 0; i < oldMessages.length; i++) {
        messageIdMap.set(oldMessages[i].id, newMessages[i].id);
      }

      const fileChanges = await txFileChangeRepo.listBySession(sideSessionId);
      const copiedFileChanges: FileChange[] = [];
      for (const change of fileChanges) {
        if (change.messageId == null) continue;
        const mappedMessageId = messageIdMap.get(change.messageId);
        if (mappedMessageId == null) continue;
        copiedFileChanges.push({
          messageId: mappedMessageId,
          sessionId: targetId,
          filePath: change.filePath,
          changeType: change.changeType,
          linesAdded: change.linesAdded,
          linesDeleted: change.linesDeleted,
          diffMode: change.diffMode,
          beforeContent: change.beforeContent,
          afterContent: change.afterContent,
          patchContent: change.patchContent,
          patchTruncated: change.patchTruncated,
          diffUnavailableReason: change.diffUnavailableReason,
        });
      }
      if (copiedFileChanges.length > 0) {
        await tx.insertMany('message_file_change', copiedFileChanges);
      }

      if (this.todoRepo != null) {
        const todos = await txTodoRepo.listBySession(sideSessionId);
        for (const todo of todos) {
          await txTodoRepo.insert({
            sessionId: targetId,
            content: todo.content,
            description: todo.description,
            activeForm: todo.activeForm,
            status: todo.status,
            sortOrder: todo.sortOrder,
            owner: todo.owner,
            claimedAt: todo.claimedAt,
            blockedBy: todo.blockedBy,
          } as SessionTodo);
        }
      }

      await tx.execute('DELETE FROM session_compaction WHERE session_id = ?', [sideSessionId]);
      await tx.execute('DELETE FROM session_compaction_event WHERE session_id = ?', [sideSessionId]);
      // 工作区规则快照同属会话级资源：本路径不走 onSessionDeleted，需在同一事务内回收，
      // 否则边路会话每提升一次就泄漏一行（技术方案 §4.6 评审补充）。
      await tx.execute('DELETE FROM session_workspace_rules WHERE session_id = ?', [sideSessionId]);
      // 长期记忆快照同理（V260），同事务回收，避免随提升泄漏。
      await tx.execute('DELETE FROM session_memory_snapshot WHERE session_id = ?', [sideSessionId]);
      await txMessageRepo.logicalDeleteBySession(sideSessionId);
      // 提升是「插入新主会话 + 逻辑删除旧边路会话」：直接子会话的 parent 仍指向旧 id，
      // 不重挂则整棵边路子树在新旧两棵树上都不可达（BFS / 树信号 / 搜索全部失联）。
      // 子代理子会话已被前置校验拒绝，这里命中的只会是边路子树。
      await txSessionRepo.reparentChildrenTo(sideSessionId, targetId);
      await txSessionRepo.logicalDelete(sideSessionId);
      return target;
    });
  }

  async searchMessages(
    userId: number,
    keyword: string | null | undefined,
    raw: {
      agentId?: number | null;
      dateFrom?: string | null;
      dateTo?: string | null;
      sessionType?: string | null;
    } = {},
  ): Promise<MessageSearchResult> {
    if (keyword == null || keyword.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_MISSING, '缺少搜索关键词');
    }
    const trimmed = keyword.trim();
    if (trimmed.length > SEARCH_KEYWORD_MAX_LENGTH) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `搜索关键词不能超过 ${SEARCH_KEYWORD_MAX_LENGTH} 个字符`);
    }
    // 阈值每次现读（system_setting「会话搜索」）：管理员改完下一次搜索即生效
    const limits = await this.getSearchLimits();
    const params = normalizeUserSearchParams(raw, limits.maxDays);
    const window = resolveUserSearchWindow(params.dateFrom, params.dateTo);
    return this.withSearchBudget(
      `user:${userId}`,
      () => this.executeUserSearch(userId, trimmed, params, window, limits),
      limits,
    );
  }

  /**
   * 列表过滤（技术方案 2026-12-20 §5.3）：标题通道（title / summary）完整、不限时间、不进并发闸门；
   * 正文通道只扫范围内最近活跃的 scanSessions 个主会话，受时间预算约束。两个通道取并集。
   * groupKey 有值 = 工作区范围（正文不限时间）；没有 = 全部工作区（正文只搜最近 maxDays 天活跃的任务）。
   */
  async filterSessions(
    userId: number,
    keyword: string | null | undefined,
    groupKey?: string | null,
    status?: string | null,
  ): Promise<SessionFilterResult> {
    if (keyword == null || keyword.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_MISSING, '缺少搜索关键词');
    }
    const trimmed = keyword.trim();
    if (trimmed.length > SEARCH_KEYWORD_MAX_LENGTH) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `搜索关键词不能超过 ${SEARCH_KEYWORD_MAX_LENGTH} 个字符`);
    }
    const normalizedStatus = status != null && status.trim().length > 0 ? status.trim() : null;
    if (normalizedStatus != null && normalizedStatus !== 'ACTIVE' && normalizedStatus !== 'ARCHIVED') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'status 仅支持 ACTIVE 或 ARCHIVED');
    }
    const limits = await this.getSearchLimits();
    const escapedKeyword = escapeLike(trimmed);
    const normalizedGroupKey = groupKey != null && groupKey.trim().length > 0 ? groupKey : null;
    const scoped = normalizedGroupKey != null;
    const archivedOnly = normalizedStatus === 'ARCHIVED';
    let group: GroupFilterSql = { clauses: [], params: [] };
    if (normalizedGroupKey != null) {
      try {
        group = SessionGroupKey.applyFilter(normalizedGroupKey);
      } catch (e) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, (e as Error).message);
      }
    }
    // 列表一行代表一个主会话：边路 / 子代理会话不参与（边路消息仍可经搜索面板搜到）
    const access = accessibleSessionSql();
    const scopeClauses: string[] = [access.sql, "session_type NOT IN ('SUBAGENT','SIDE_TASK')", ...group.clauses];
    const scopeParams: unknown[] = [...accessibleSessionParams(userId), ...group.params];
    if (normalizedStatus != null) {
      scopeClauses.push('status = ?');
      scopeParams.push(normalizedStatus);
    }
    const orderSql = 'ORDER BY last_activity_at DESC, id DESC';
    const likePattern = `%${escapedKeyword}%`;

    // 标题通道：一条廉价 LIKE，完整覆盖该范围内的全部主会话（含已归档）
    const titleIds = await this.sessionRepo.selectSessionIds(
      [...scopeClauses, "(title LIKE ? ESCAPE '\\\\' OR summary LIKE ? ESCAPE '\\\\')"].join(' AND '),
      [...scopeParams, likePattern, likePattern],
      orderSql,
    );
    const matches = new Map<number, SessionFilterMatch>();
    for (const id of titleIds) matches.set(id, { titleHit: true, snippet: null });

    // 正文通道：候选 = 范围内最近活跃的主会话，全部工作区时限定在最近 maxDays 天；
    // 限定已归档时不设时间窗，否则老归档任务的正文永远搜不到
    const contentWindow = scoped || archivedOnly ? { from: null, toExclusive: null } : resolveRecentDaysWindow(limits.maxDays);
    const candidateClauses = [...scopeClauses];
    const candidateParams = [...scopeParams];
    if (!scoped && !archivedOnly) {
      candidateClauses.push('last_activity_at >= ?', 'last_activity_at < ?');
      candidateParams.push(contentWindow.from, contentWindow.toExclusive);
    }
    const candidateRows = await this.sessionRepo.selectSessionIds(
      candidateClauses.join(' AND '),
      candidateParams,
      orderSql,
      limits.scanSessions + 1,
    );
    const candidateIds = candidateRows.slice(0, limits.scanSessions);
    let partial = candidateRows.length > limits.scanSessions;
    let scannedSessions = 0;
    if (candidateIds.length > 0) {
      try {
        const scan = await this.withSearchBudget(
          `user:${userId}`,
          () => this.scanUserContentMatches({
            userId,
            escapedKeyword,
            candidateIds,
            createdFrom: contentWindow.from,
            createdToExclusive: contentWindow.toExclusive,
            limits,
            withSnippet: true,
          }),
          limits,
        );
        scannedSessions = scan.covered;
        if (!scan.complete) partial = true;
        for (const id of scan.matchedIds) {
          const snippet = this.searchSnippet(scan.snippets.get(id) ?? null, trimmed, [trimmed]);
          // 可见文本里找不到关键词（多模态假命中）：不算正文命中
          if (snippet == null) continue;
          matches.set(id, { titleHit: matches.get(id)?.titleHit ?? false, snippet });
        }
      } catch (err) {
        // 并发闸门拒绝：标题命中照常返回，只把正文标成没扫完（scannedSessions 保持 0）
        if (err instanceof BusinessException && err.code === ErrorCode.SEARCH_BUSY.code) partial = true;
        else throw err;
      }
    }

    const unionIds = [...matches.keys()];
    if (unionIds.length === 0) return { ids: [], matches, partial, scannedSessions };
    const placeholders = unionIds.map(() => '?').join(', ');
    // 再排一次：正文命中与标题命中各自有序，合并后按最近活跃统一排序
    const ids = await this.sessionRepo.selectSessionIds(
      `${accessibleSessionSql().sql} AND id IN (${placeholders})`,
      [...accessibleSessionParams(userId), ...unionIds],
      orderSql,
    );
    return { ids, matches, partial, scannedSessions };
  }

  private async withSearchBudget<T>(key: string, fn: () => Promise<T>, limits?: SessionSearchRuntimeLimits | null): Promise<T> {
    try {
      return await this.searchLimiter.run(key, fn, limits ? this.limiterOverride(limits) : undefined);
    } catch (err) {
      if (isSearchTimeoutError(err)) throw new BusinessException(ErrorCode.SEARCH_BUSY);
      throw err;
    }
  }

  /**
   * 并发闸门的覆盖上限：只有装配了阈值读取（生产）才覆盖闸门的构造值，
   * 单测注入的小闸门（new SearchConcurrencyLimiter(1, 1)）保持有效。
   */
  private limiterOverride(limits: SessionSearchRuntimeLimits): { globalLimit: number; perKeyLimit: number } {
    return this.searchLimits
      ? { globalLimit: limits.concurrencyGlobal, perKeyLimit: limits.concurrencyPerUser }
      : { globalLimit: this.searchLimiter.globalLimit, perKeyLimit: this.searchLimiter.perKeyLimit };
  }

  /**
   * 正文扫描执行器（搜索面板与列表过滤共用，技术方案 2026-12-20 §5.2）：候选由近到远分批匹配，
   * 整体受 timeoutMs 时间预算约束——每条 SQL 的服务端时限取剩余预算，某批超时就地停下，
   * 不重试、不换路径，已完成批次的命中全部保留。并发闸门由调用方包在外面。
   */
  private async scanUserContentMatches(input: {
    userId: number;
    escapedKeyword: string;
    candidateIds: number[];
    createdFrom: string | null;
    createdToExclusive: string | null;
    limits: SessionSearchRuntimeLimits;
    /** 列表过滤只要每会话最近一条命中的正文前缀；搜索面板要会话行、随后另取示例。 */
    withSnippet?: boolean;
  }): Promise<ContentScanResult> {
    const result: ContentScanResult = { rows: [], matchedIds: [], snippets: new Map(), covered: 0, complete: true };
    const deadline = Date.now() + input.limits.timeoutMs;
    for (let start = 0; start < input.candidateIds.length; start += USER_SEARCH_BATCH_SIZE) {
      const remaining = deadline - Date.now();
      if (remaining < USER_SEARCH_MIN_BATCH_BUDGET_MS) {
        result.complete = false;
        break;
      }
      const batch = {
        userId: input.userId,
        candidateIds: input.candidateIds.slice(start, start + USER_SEARCH_BATCH_SIZE),
        escapedKeyword: input.escapedKeyword,
        createdFrom: input.createdFrom,
        createdToExclusive: input.createdToExclusive,
        timeoutMs: remaining,
      };
      try {
        if (input.withSnippet) {
          for (const row of await this.sessionRepo.selectContentMatchesWithSnippet(batch)) {
            result.matchedIds.push(row.sessionId);
            result.snippets.set(row.sessionId, row.hitContent);
          }
        } else {
          for (const row of await this.sessionRepo.selectContentMatchedSessions(batch)) {
            result.rows.push(row);
            result.matchedIds.push(row.sessionId);
          }
        }
      } catch (err) {
        if (isSearchTimeoutError(err)) {
          result.complete = false;
          break;
        }
        throw err;
      }
      result.covered += batch.candidateIds.length;
    }
    return result;
  }

  /**
   * 搜索面板的命中示例：每批 100 个会话一条 UNION ALL，另有一份与扫描等长的时间预算
   * （扫描阶段可能把预算用满，不能让「命中了却一条示例都取不到」）。超时即停，取到多少算多少。
   */
  private async loadUserSearchHits(
    sessionIds: number[],
    escapedKeyword: string,
    window: ActivityWindow,
    limits: SessionSearchRuntimeLimits,
  ): Promise<{ rawHits: MessageSearchHitRow[]; complete: boolean }> {
    const rawHits: MessageSearchHitRow[] = [];
    const deadline = Date.now() + limits.timeoutMs;
    for (let start = 0; start < sessionIds.length; start += USER_SEARCH_BATCH_SIZE) {
      const remaining = deadline - Date.now();
      if (remaining < USER_SEARCH_MIN_BATCH_BUDGET_MS) return { rawHits, complete: false };
      try {
        rawHits.push(...await this.messageRepo.selectUserSearchHits(
          sessionIds.slice(start, start + USER_SEARCH_BATCH_SIZE),
          escapedKeyword,
          window.from!,
          window.toExclusive!,
          remaining,
        ));
      } catch (err) {
        if (isSearchTimeoutError(err)) return { rawHits, complete: false };
        throw err;
      }
    }
    return { rawHits, complete: true };
  }

  private async executeUserSearch(
    userId: number,
    keyword: string,
    params: { agentId: number | null; sessionType: 'NORMAL' | 'SIDE_TASK' | null; dateFrom: string; dateTo: string },
    window: ActivityWindow,
    limits: SessionSearchRuntimeLimits,
  ): Promise<MessageSearchResult> {
    const escapedKeyword = escapeLike(keyword);
    const candidates = await this.sessionRepo.selectUserSearchCandidates({
      userId,
      agentId: params.agentId,
      sessionType: params.sessionType,
      activeFrom: window.from!,
      activeToExclusive: window.toExclusive!,
    }, limits.scanSessions, limits.timeoutMs);
    const scan = await this.scanUserContentMatches({
      userId,
      escapedKeyword,
      candidateIds: candidates.ids,
      createdFrom: window.from,
      createdToExclusive: window.toExclusive,
      limits,
    });
    // 候选被扫描上限截断，或时间预算内没扫完：命中的照常返回，但要告诉调用方结果不全
    let truncated = candidates.limitReached || !scan.complete;
    const rows = scan.rows;
    if (rows.length === 0) return { items: [], truncated };
    const sessions: Session[] = rows.map((row) => ({
      id: row.sessionId,
      userId,
      title: row.title,
      sessionType: row.sessionType,
      parentSessionId: row.parentSessionId,
      updatedAt: row.updatedAt,
      phase: row.phase,
      status: row.status,
      agentId: row.agentId,
    }));
    const ids = sessions.map((session) => session.id!);
    const { rawHits, complete: hitsComplete } = await this.loadUserSearchHits(ids, escapedKeyword, window, limits);
    if (!hitsComplete) truncated = true;
    const hitsBySession = new Map<number, MessageSearchHitRow[]>();
    for (const hit of rawHits) {
      const listHits = hitsBySession.get(hit.sessionId) ?? [];
      listHits.push(hit);
      hitsBySession.set(hit.sessionId, listHits);
    }
    const rootIdBySession = await this.resolveSearchRoots(sessions);
    const agentMap = await this.batchLoadAgents(sessions);
    const items: MessageSearchGroup[] = [];
    for (const session of sessions) {
      if (session.sessionType === 'SIDE_TASK' && !rootIdBySession.has(session.id!)) continue;
      const raw = hitsBySession.get(session.id!) ?? [];
      const hits: MessageSearchHit[] = [];
      for (const hit of raw) {
        const snippet = this.searchSnippet(hit.content ?? null, keyword, [keyword]);
        if (snippet == null) continue;
        hits.push({
          messageId: hit.messageId,
          role: hit.role,
          snippet,
          createdAt: javaLocalDateTimeString(hit.createdAt),
        });
      }
      // 示例没取到（预算耗尽）或只有多模态假命中的会话本次不返回；前者已置 truncated
      if (hits.length === 0) continue;
      const agent = session.agentId != null ? agentMap.get(session.agentId) : undefined;
      items.push({
        sessionId: session.id!,
        title: session.title,
        sessionType: session.sessionType,
        parentSessionId: session.parentSessionId,
        rootSessionId: session.sessionType === 'SIDE_TASK' ? rootIdBySession.get(session.id!) ?? null : session.id ?? null,
        updatedAt: javaLocalDateTimeString(session.updatedAt),
        phase: session.phase != null ? session.phase : 'IDLE',
        status: session.status ?? 'ACTIVE',
        agentId: session.agentId ?? null,
        agentName: agent?.name ?? null,
        hitCount: hits.length,
        hits,
      });
    }
    return { items, truncated };
  }

  /**
   * 批量解析搜索候选中边路会话所属的根主会话 id。
   * 先把全部父会话一次性查出建映射，再逐链上溯；
   * 链上任何节点缺失（已删除）即视为孤儿，不为其产出根 id。
   */
  private async resolveSearchRoots(candidates: Session[]): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    const sideCandidates = candidates.filter((s) => s.sessionType === 'SIDE_TASK' && s.parentSessionId != null);
    if (sideCandidates.length === 0) return result;
    const needed = new Set<number>();
    for (const s of sideCandidates) needed.add(s.parentSessionId!);
    const parentById = new Map<number, Session>();
    for (let round = 0; round < 10 && needed.size > 0; round++) {
      const ids = [...needed];
      const placeholders = ids.map(() => '?').join(',');
      const rows = await this.sessionRepo.list(`id IN (${placeholders})`, ids, '');
      const nextNeeded = new Set<number>();
      for (const row of rows) {
        if (row.id == null) continue;
        parentById.set(row.id, row);
        if (row.parentSessionId != null && !parentById.has(row.parentSessionId)) {
          nextNeeded.add(row.parentSessionId);
        }
      }
      needed.clear();
      for (const id of nextNeeded) needed.add(id);
    }
    for (const s of sideCandidates) {
      let current = parentById.get(s.parentSessionId!);
      let guard = 0;
      while (current != null && current.parentSessionId != null && guard < 10) {
        current = parentById.get(current.parentSessionId);
        guard++;
      }
      if (current != null && current.parentSessionId == null && current.sessionType !== 'SIDE_TASK' && current.id != null) {
        result.set(s.id!, current.id);
      }
    }
    return result;
  }

  /**
   * 搜索片段用的正文：可见文本再剥掉引用标记。`[^n^]` 是桌面渲染层约定，来源区不在
   * 纯文本片段（桌面搜索浮层 / admin 会话列表）的语境里，原样露出像没渲染干净的模板变量。
   */
  private snippetSourceText(content: string | null): string | null {
    const text = this.extractVisibleText(content);
    return text == null ? null : stripCitationMarkers(text);
  }

  /**
   * 搜索片段（桌面搜索浮层 / 左侧任务列表过滤 / admin 会话列表共用），三层来源依次回退：
   *
   * 1. 剥掉 IM 提示段落包装后的用户正文。飞书 / 钉钉入站的用户消息落库带
   *    「【群内最近消息】/【引用的消息】/【用户消息】\n发送人：」包装，片段窗口会往前多取
   *    上下文，关键词靠近正文开头时正好切到包装尾部；展示层的剥离只认整条消息的开头，
   *    剥不掉这段残片（会显示成「…【用户消息】 张三：登录回调…」）。
   * 2. 剥掉引用标记的可见文本。第 1 层找不到词时用（典型是关键词只在包装里，比如按
   *    发送人名字搜），命中语义不变；非用户消息（助手 / 工具）里的同名标记是正文的字面量，
   *    不剥，直接走这一层。
   * 3. 未剥标的可见文本：关键词本身含 `[^n^]` 字面量时剥标文本里找不到词，否则整条命中
   *    会被丢弃，而 total 仍按 SQL 计数，桌面会出现「找到 N 个相关会话」却列不出东西。
   */
  private searchSnippet(
    content: string | null,
    keyword: string | null,
    extraTerms?: string[],
    role?: string | null,
  ): string | null {
    const visible = this.extractVisibleText(content);
    const body = role != null && role !== 'USER' ? visible : stripPromptSectionsForDisplay(visible ?? '');
    if (visible != null && body !== visible) {
      // 进到这个分支时 visible 非空，body 也非空（role 非 USER 时就是 visible），类型上收窄不了
      const snippet = buildSnippet(stripCitationMarkers(body ?? ''), keyword, extraTerms);
      if (snippet != null) return snippet;
    }
    const snippet = buildSnippet(this.snippetSourceText(content), keyword, extraTerms);
    if (snippet != null) return snippet;
    return buildSnippet(visible, keyword, extraTerms);
  }

  extractVisibleText(content: string | null): string | null {
    if (content == null) return null;
    const raw = content.trim();
    if (!raw.startsWith('[')) {
      return content;
    }
    try {
      const parts = JSON.parse(raw) as unknown[];
      if (parts.length === 0) {
        return content;
      }
      let sb = '';
      let multimodal = false;
      let allParts = true;
      for (const part of parts) {
        if (part && typeof part === 'object' && !Array.isArray(part)) {
          const map = part as Record<string, unknown>;
          const type = map.type;
          if (type === 'text') {
            if (map.text != null) sb += String(map.text);
            multimodal = true;
          } else if (type === 'image_url') {
            multimodal = true;
          } else {
            allParts = false;
          }
        } else {
          allParts = false;
        }
      }
      return multimodal && allParts ? sb : content;
    } catch (e) {
      console.warn(`Failed to parse multimodal message content, fallback to raw: ${(e as Error).message}`);
      return content;
    }
  }

  private async batchLoadAgents(sessions: Session[]): Promise<Map<number, AgentRef>> {
    const ids = collectEntityIds(sessions.map((s) => s.agentId));
    if (ids.length === 0) {
      return new Map();
    }
    const agents = await this.agentLookup.findByIds(ids);
    return new Map(agents.map((a) => [parseEntityId(a.id) ?? a.id, a]));
  }

  async archiveSession(id: number): Promise<void> {
    await this.getSession(id);
    await this.sessionRepo.updateFields(id, { status: 'ARCHIVED' });
  }

  async unarchiveSession(id: number): Promise<void> {
    await this.getSession(id);
    await this.sessionRepo.updateFields(id, { status: 'ACTIVE' });
  }

  async restoreRunningAfterApproval(sessionId: number): Promise<boolean> {
    const rows = await this.sessionRepo.updateWhere(
      { phase: 'RUNNING', lastActivityAt: nowSql() },
      `id = ? AND phase = 'WAITING_APPROVAL' AND phase NOT IN ('FAILED', 'CANCELLED', 'COMPLETED')`,
      [sessionId],
    );
    return rows > 0;
  }

  async enterWaitingApproval(sessionId: number): Promise<boolean> {
    const rows = await this.sessionRepo.updateWhere(
      { phase: 'WAITING_APPROVAL', lastActivityAt: nowSql() },
      `id = ? AND phase NOT IN ('FAILED', 'CANCELLED', 'COMPLETED')`,
      [sessionId],
    );
    return rows > 0;
  }

  async save(session: Session): Promise<void> {
    await this.sessionRepo.insert(session);
  }

  async updateField(sessionId: number, field: string, value: unknown): Promise<void> {
    switch (field) {
      case 'status':
        await this.sessionRepo.updateFields(sessionId, { status: value });
        break;
      case 'phase': {
        const phase = String(value);
        const fields: Record<string, unknown> = { phase };
        if (phase === 'RUNNING' || phase === 'RESUMING') {
          fields.lastActivityAt = nowSql();
        }
        await this.sessionRepo.updateFields(sessionId, fields);
        break;
      }
      default:
        throw new Error(`Unsupported field: ${field}`);
    }
  }

  async saveMessage(
    sessionId: number,
    role: string,
    content: unknown,
    thinkingContent: string | null,
    toolCallId: string | null,
    toolCalls: string | null,
    tokenCount: number | null,
    modelId: number | null,
    metadata?: string | null,
    senderUserId?: number | null,
  ): Promise<Message> {
    const message: Message = {
      sessionId,
      role,
      thinkingContent,
      toolCallId,
      toolCalls,
      tokenCount: tokenCount != null ? tokenCount : 0,
      modelId,
      metadata: metadata ?? null,
      senderUserId: role === 'USER' ? (senderUserId ?? null) : null,
    };
    if (typeof content === 'string') {
      message.content = content;
    } else if (content != null) {
      try {
        message.content = toStoredContentJson(content);
      } catch {
        console.warn('Failed to serialize content to JSON, storing as string');
        message.content = String(content);
      }
    }
    await this.messageRepo.insert(message);

    const session = await this.sessionRepo.findById(sessionId);
    if (session != null) {
      await this.sessionRepo.updateFields(sessionId, { updatedAt: nowSql() });
    }
    return message;
  }

  /**
   * 工具轮两段式落库·事务①（技术方案 2026-12-19 §3.2.2-1）：仅 insert ASSISTANT(toolCalls) 行。
   * 返回消息 id 供事务②回写与取消路径定位。
   */
  async saveAssistantRound(
    sessionId: number,
    content: string | null,
    thinkingContent: string | null,
    toolCallsJson: string | null,
    tokenCount: number,
    modelId: number | null,
  ): Promise<number> {
    const message: Message = {
      sessionId,
      role: 'ASSISTANT',
      thinkingContent,
      toolCallId: null,
      toolCalls: toolCallsJson,
      tokenCount,
      modelId,
      metadata: null,
    };
    if (content != null) message.content = content;
    return this.messageRepo.insert(message);
  }

  /**
   * 工具轮两段式落库·事务②的 ASSISTANT 回写：UPDATE toolCalls JSON（带 summary 的最终副本）。
   * 只在事务①与事务②之间该行未被改动时有意义；行不存在（中途被清理）时静默跳过。
   */
  async updateAssistantToolCalls(sessionId: number, messageId: number, toolCallsJson: string): Promise<void> {
    await this.messageRepo.updateToolCallsById(sessionId, messageId, toolCallsJson);
  }

  /**
   * 事务② TOOL 行幂等 upsert（技术方案 2026-12-19 §3.2.2-2）：同 toolCallId 已有 TOOL 行
   * （只可能是占位符或上次中断残留——压缩重载竞态产物）则 UPDATE content/metadata 覆盖，
   * 否则 INSERT。返回消息 id（UPDATE 命中时返回既有行 id）。
   */
  async upsertToolResult(
    sessionId: number,
    toolCallId: string,
    content: string,
    metadataJson: string | null,
  ): Promise<number> {
    const existing = await this.messageRepo.selectToolMessageByCallId(sessionId, toolCallId);
    if (existing?.id != null) {
      await this.messageRepo.updateToolResultById(existing.id, content, metadataJson);
      return existing.id;
    }
    const message: Message = {
      sessionId,
      role: 'TOOL',
      thinkingContent: null,
      toolCallId,
      toolCalls: null,
      tokenCount: 0,
      modelId: null,
      metadata: metadataJson,
      content,
    };
    return this.messageRepo.insert(message);
  }

  /**
   * 取消占位补写（技术方案 2026-12-19 §3.2.1-4）：为「事务①已落但工具未完成」的 toolCallId
   * 补 TOOL 占位行。调用方（agent-loop 取消分支）已按内存态过滤出无结果的 id；此处再按 DB
   * 口径防一次双写（与 cleanupIncompleteTail 的 foundIds 单一事实源对齐）。
   */
  async saveCancelPlaceholders(sessionId: number, toolCallIds: string[], stoppedByUser: boolean, textOf: (toolCallId: string) => string): Promise<void> {
    for (const id of toolCallIds) {
      const existing = await this.messageRepo.selectToolMessageByCallId(sessionId, id);
      if (existing != null) continue;
      await this.saveMessage(sessionId, 'TOOL', textOf(id), null, id, null, 0, null);
    }
    if (stoppedByUser) {
      console.info(`Session ${sessionId}: cancel placeholders saved for ${toolCallIds.length} tool call(s) (user stopped)`);
    }
  }

  async getMessages(sessionId: number): Promise<Message[]> {
    const messages = await this.messageRepo.listBySession(sessionId);
    return MessageHistoryNormalizer.normalizeEntities(messages, parseToolCallsJson);
  }

  /**
   * 原始消息列表（不做 MessageHistoryNormalizer 归一化）。回复引用溯源的 registry
   * 构建需要按 tool_call_id 精确匹配 TOOL 消息与 ASSISTANT 的 tool_calls，归一化
   * 会改写 / 合并消息行，破坏匹配口径（技术方案 2026-10-12 §5.2）。
   */
  getRawMessages(sessionId: number): Promise<Message[]> {
    return this.messageRepo.listBySession(sessionId);
  }

  /** 只更新消息的 metadata 列（引用溯源 citations 挂载；全字段 updateById 会误清 content）。 */
  updateMessageMetadata(messageId: number, metadata: string | null): Promise<void> {
    return this.messageRepo.updateMetadata(messageId, metadata);
  }

  /** 最后一条 role=ASSISTANT 且正文非空的消息（引用溯源 citations 的挂载行；记忆抽取同源口径）。 */
  findLastAssistantMessage(sessionId: number): Promise<Message | null> {
    return this.messageRepo.selectLastAssistantMessage(sessionId);
  }

  /**
   * 最近一条 ASSISTANT 消息（id + 正文，单条）。渠道终态回传/卡片只要最后一条回复时用它，
   * 不要 getMessages 全量加载长会话。口径与 channelAssistantReply 一致：不看正文是否为空。
   */
  getLatestAssistantMessage(sessionId: number): Promise<Pick<Message, 'id' | 'content'> | null> {
    return this.messageRepo.selectLatestAssistantMessage(sessionId);
  }

  /** 最近若干条 ASSISTANT 消息（新→旧，仅 id + 正文）：崩溃恢复取最后一条有可见正文的回复，避免全量加载。 */
  getLatestAssistantMessages(sessionId: number, limit = 20): Promise<Array<Pick<Message, 'id' | 'content'>>> {
    return this.messageRepo.selectLatestAssistantMessages(sessionId, limit);
  }

  /** 渠道终态回复文本：最近一条 ASSISTANT 正文去引用角标；无 ASSISTANT 消息时回退 fallback（channelAssistantReply 同口径）。 */
  async getLatestAssistantReply(sessionId: number, fallback: string): Promise<string> {
    const last = await this.getLatestAssistantMessage(sessionId);
    return last == null ? fallback : stripCitationMarkers(last.content ?? '');
  }

  /** 带消息 id 的终态回复（飞书完成卡按卡归属绑定终态消息用）。 */
  async getLatestAssistantReplyWithId(
    sessionId: number,
    fallback: string,
  ): Promise<{ text: string; messageId: number | null }> {
    const last = await this.getLatestAssistantMessage(sessionId);
    if (last == null) return { text: fallback, messageId: null };
    return { text: stripCitationMarkers(last.content ?? ''), messageId: last.id ?? null };
  }

  getMessagesAfterId(sessionId: number, afterMessageId: number | null): Promise<Message[]> {
    const boundary = afterMessageId != null ? afterMessageId : 0;
    return this.messageRepo.selectMessagesAfterId(sessionId, boundary);
  }

  /** 取消息并校验归属：不存在、已删除或属于其他会话时返回 null。分叉切点校验用。 */
  findOwnedMessage(sessionId: number, messageId: number): Promise<Message | null> {
    return this.messageRepo.selectValidBoundaryMessage(sessionId, messageId);
  }

  /**
   * Fork 预览：边路任务创建前预演「发出首条消息后这条边路会话会看到的原始历史」。
   *
   * 走与 `/sessions/:id/messages` 完全相同的轮次分页口径（默认最近 N 轮、hasMore 翻页），
   * 只把上界从「最新一条」换成切点：切点是被点击那一轮的助手最终回复，轮次分页的起点查询
   * 必须含该轮的用户消息（`id <= 切点`），否则来源轮次整轮消失，预览与真实结果不符。
   * 无切点 = 全量分叉，与带 forkFromMessageId 的真实创建一一对应。
   */
  async getForkPreview(
    sessionId: number,
    cutMessageId: number | null,
    roundLimit: number,
    beforeMessageId: number | null = null,
  ): Promise<MessagePage> {
    const limit = Math.max(1, Math.min(roundLimit, 50));
    const userStarts = cutMessageId == null
      ? await this.messageRepo.selectUserStarts(sessionId, beforeMessageId, limit + 1)
      : await this.messageRepo.selectUserStartsThrough(sessionId, cutMessageId, beforeMessageId, limit + 1);
    if (userStarts.length === 0) {
      return { messages: [], hasMore: false, nextBeforeMessageId: null };
    }
    const hasMore = userStarts.length > limit;
    const pageStarts = hasMore ? userStarts.slice(0, limit) : userStarts;
    const startId = pageStarts[pageStarts.length - 1].id!;
    // 翻页游标是上一页最旧一条的 id，上界必须排他，否则这条会再返回一次。
    // 切点仍含边界：它是被点击那一轮的助手最终回复，预览要带上它。游标不小于切点时以上界为切点。
    const pagingExclusive = beforeMessageId != null && (cutMessageId == null || beforeMessageId <= cutMessageId);
    const raw = pagingExclusive
      ? await this.messageRepo.selectRange(sessionId, startId, beforeMessageId)
      : cutMessageId != null
        ? await this.messageRepo.selectRangeThrough(sessionId, startId, cutMessageId)
        : await this.messageRepo.selectRange(sessionId, startId, null);
    const supplemented = await this.includeMissingToolResults(sessionId, raw, {
      maxMessageId: cutMessageId,
      excludeSourceSessionId: null,
    });
    const messages = MessageHistoryNormalizer.normalizeEntities(supplemented, parseToolCallsJson);
    const nextBeforeMessageId = messages.length === 0 ? null : messages[0].id ?? null;
    return { messages, hasMore, nextBeforeMessageId };
  }

  async getMessagesByRounds(
    sessionId: number,
    roundLimit: number,
    beforeMessageId: number | null,
    options?: {
      maxMessageId?: number | null;
      excludeSourceSessionId?: number | null;
      aroundMessageId?: number | null;
      /** 向后翻页：返回严格晚于该消息的后续轮次。不能与 before / around 同时用。 */
      afterMessageId?: number | null;
      /** 管理端紧凑载荷：不拉附件图片 base64（见 MessageRepository.COMPACT_MESSAGE_COLUMNS）。 */
      compactMedia?: boolean;
    },
  ): Promise<MessagePage> {
    if (options?.afterMessageId != null && (beforeMessageId != null || options.aroundMessageId != null)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'afterMessageId 不能与 beforeMessageId / aroundMessageId 同时使用');
    }
    if (options?.aroundMessageId != null) {
      return this.loadMessagesAround(sessionId, roundLimit, options.aroundMessageId, options);
    }
    if (options?.afterMessageId != null) {
      return this.loadMessagesAfter(sessionId, roundLimit, options.afterMessageId, options);
    }
    const limit = Math.max(1, Math.min(roundLimit, 50));
    const maxMessageId = options?.maxMessageId ?? null;
    const excludeSourceSessionId = options?.excludeSourceSessionId ?? null;
    const compactMedia = options?.compactMedia === true;
    let beforeMessage: Message | null = null;
    if (beforeMessageId != null) {
      beforeMessage = await this.messageRepo.findById(beforeMessageId);
      if (beforeMessage == null || beforeMessage.sessionId !== sessionId) {
        throw new BusinessException(ErrorCode.PARAM_INVALID);
      }
    }
    const beforeId = beforeMessage?.id ?? null;
    const userStarts = excludeSourceSessionId == null
      ? (maxMessageId == null
        ? await this.messageRepo.selectUserStarts(sessionId, beforeId, limit + 1)
        : await this.messageRepo.selectUserStarts(sessionId, beforeId, limit + 1, maxMessageId))
      : await this.messageRepo.selectUserStarts(sessionId, beforeId, limit + 1, maxMessageId, excludeSourceSessionId);
    if (userStarts.length === 0) {
      return { messages: [], hasMore: false, nextBeforeMessageId: null };
    }
    const hasMore = userStarts.length > limit;
    const pageStarts = hasMore ? userStarts.slice(0, limit) : userStarts;
    const startId = pageStarts[pageStarts.length - 1].id!;
    const raw = excludeSourceSessionId == null
      ? (maxMessageId == null
        ? await this.messageRepo.selectRange(sessionId, startId, beforeId, undefined, undefined, compactMedia)
        : await this.messageRepo.selectRange(sessionId, startId, beforeId, maxMessageId, undefined, compactMedia))
      : await this.messageRepo.selectRange(sessionId, startId, beforeId, maxMessageId, excludeSourceSessionId, compactMedia);
    const supplemented = await this.includeMissingToolResults(sessionId, raw, {
      maxMessageId,
      excludeSourceSessionId,
      compactMedia,
    });
    const messages = MessageHistoryNormalizer.normalizeEntities(supplemented, parseToolCallsJson);
    const nextBeforeMessageId = messages.length === 0 ? null : messages[0].id ?? null;
    return { messages, hasMore, nextBeforeMessageId };
  }

  /**
   * 本页助手声明了工具、但 TOOL 行不在本页 id 区间（补写占位的 id 大于后续 USER）时补回来。
   * 归一化会把它贴到助手后面；另一页里没有对应助手的 TOOL 仍会被丢掉，避免两页各出现一次。
   */
  private async includeMissingToolResults(
    sessionId: number,
    raw: Message[],
    options: { maxMessageId?: number | null; excludeSourceSessionId?: number | null; compactMedia?: boolean },
  ): Promise<Message[]> {
    const present = new Set<string>();
    for (const message of raw) {
      if (message.role === 'TOOL' && message.toolCallId) present.add(message.toolCallId);
    }
    const missing: string[] = [];
    for (const message of raw) {
      if (message.role !== 'ASSISTANT' || message.toolCalls == null || message.toolCalls.length === 0) continue;
      for (const id of extractToolCallIds(message.toolCalls)) {
        if (!present.has(id) && !missing.includes(id)) missing.push(id);
      }
    }
    if (missing.length === 0) return raw;
    // compactMedia 必须穿透到补抓查询：TOOL 行常带截图附件，走全列会把 base64 带回响应
    const extra = await this.messageRepo.selectToolMessagesByCallIds(
      sessionId, missing, options.maxMessageId ?? null, options.excludeSourceSessionId ?? null, options.compactMedia === true,
    );
    if (extra.length === 0) return raw;
    const seen = new Set(raw.map((message) => message.id));
    const merged = raw.slice();
    for (const row of extra) {
      if (row.id != null && seen.has(row.id)) continue;
      merged.push(row);
    }
    return merged;
  }

  private async loadMessagesAround(
    sessionId: number,
    roundLimit: number,
    aroundMessageId: number,
    options?: { maxMessageId?: number | null; excludeSourceSessionId?: number | null; compactMedia?: boolean },
  ): Promise<MessagePage> {
    const hit = await this.messageRepo.findById(aroundMessageId);
    if (hit == null || hit.sessionId !== sessionId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    const roundStart = await this.messageRepo.selectRoundStartForMessage(sessionId, aroundMessageId);
    if (roundStart == null) {
      const nextUserId = await this.messageRepo.selectNextUserMessageId(sessionId, aroundMessageId);
      const maxMessageId = options?.maxMessageId ?? null;
      const excludeSourceSessionId = options?.excludeSourceSessionId ?? null;
      const raw = excludeSourceSessionId == null
        ? (maxMessageId == null
          ? await this.messageRepo.selectRange(sessionId, aroundMessageId, nextUserId, undefined, undefined, options?.compactMedia === true)
          : await this.messageRepo.selectRange(sessionId, aroundMessageId, nextUserId, maxMessageId, undefined, options?.compactMedia === true))
        : await this.messageRepo.selectRange(sessionId, aroundMessageId, nextUserId, maxMessageId, excludeSourceSessionId, options?.compactMedia === true);
      const supplemented = await this.includeMissingToolResults(sessionId, raw, {
        maxMessageId,
        excludeSourceSessionId,
        compactMedia: options?.compactMedia,
      });
      const messages = MessageHistoryNormalizer.normalizeEntities(supplemented, parseToolCallsJson);
      const earlier = await this.messageRepo.hasMessageBefore(sessionId, aroundMessageId);
      const hasNewer = nextUserId != null;
      return {
        messages,
        hasMore: earlier,
        nextBeforeMessageId: messages.length === 0 ? aroundMessageId : messages[0].id ?? aroundMessageId,
        hasNewer,
        nextAfterMessageId: hasNewer ? (newestUserMessageId(messages) ?? aroundMessageId) : null,
      };
    }
    const nextUserId = await this.messageRepo.selectNextUserMessageId(sessionId, roundStart);
    const page = await this.getMessagesByRounds(sessionId, roundLimit, nextUserId, {
      maxMessageId: options?.maxMessageId,
      excludeSourceSessionId: options?.excludeSourceSessionId,
      compactMedia: options?.compactMedia,
    });
    const hasNewer = nextUserId != null;
    return {
      ...page,
      hasNewer,
      nextAfterMessageId: hasNewer ? (newestUserMessageId(page.messages) ?? aroundMessageId) : null,
    };
  }

  /**
   * 命中窗口之后的轮次。游标是已加载窗口最后一条用户消息：
   * 本页从上一条更晚的用户消息起，到再往后 roundLimit 轮的下一条用户消息之前。
   */
  private async loadMessagesAfter(
    sessionId: number,
    roundLimit: number,
    afterMessageId: number,
    options?: { maxMessageId?: number | null; excludeSourceSessionId?: number | null; compactMedia?: boolean },
  ): Promise<MessagePage> {
    const cursor = await this.messageRepo.findById(afterMessageId);
    if (cursor == null || cursor.sessionId !== sessionId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    const limit = Math.max(1, Math.min(roundLimit, 50));
    const maxMessageId = options?.maxMessageId ?? null;
    const excludeSourceSessionId = options?.excludeSourceSessionId ?? null;
    const compactMedia = options?.compactMedia === true;
    const starts = excludeSourceSessionId == null
      ? await this.messageRepo.selectUserStartsAfter(sessionId, afterMessageId, limit + 1, maxMessageId)
      : await this.messageRepo.selectUserStartsAfter(sessionId, afterMessageId, limit + 1, maxMessageId, excludeSourceSessionId);
    if (starts.length === 0) {
      return { messages: [], hasMore: false, nextBeforeMessageId: null, hasNewer: false, nextAfterMessageId: null };
    }
    const hasNewer = starts.length > limit;
    const pageStarts = hasNewer ? starts.slice(0, limit) : starts;
    const startId = pageStarts[0].id!;
    const upperId = hasNewer ? starts[limit].id! : null;
    const raw = excludeSourceSessionId == null
      ? (maxMessageId == null
        ? await this.messageRepo.selectRange(sessionId, startId, upperId, undefined, undefined, compactMedia)
        : await this.messageRepo.selectRange(sessionId, startId, upperId, maxMessageId, undefined, compactMedia))
      : await this.messageRepo.selectRange(sessionId, startId, upperId, maxMessageId, excludeSourceSessionId, compactMedia);
    const supplemented = await this.includeMissingToolResults(sessionId, raw, {
      maxMessageId,
      excludeSourceSessionId,
      compactMedia,
    });
    const messages = MessageHistoryNormalizer.normalizeEntities(supplemented, parseToolCallsJson);
    const lastUserId = pageStarts[pageStarts.length - 1].id!;
    return {
      messages,
      hasMore: false,
      nextBeforeMessageId: null,
      hasNewer,
      nextAfterMessageId: hasNewer ? (newestUserMessageId(messages) ?? lastUserId) : null,
    };
  }

  async getFileChangesBySession(sessionId: number): Promise<Map<number, FileChange[]>> {
    return groupFileChanges(await this.fileChangeRepo.listBySession(sessionId));
  }

  async getFileChangesByMessageIds(sessionId: number, messageIds: number[] | null): Promise<Map<number, FileChange[]>> {
    if (messageIds == null || messageIds.length === 0) {
      return new Map();
    }
    return groupFileChanges(await this.fileChangeRepo.listByMessageIds(sessionId, messageIds));
  }

  async listFileChangeSummaries(sessionId: number, excludeSourceSessionId?: number | null): Promise<FileChange[]> {
    return this.fileChangeRepo.listSummaryBySession(sessionId, excludeSourceSessionId);
  }

  async getFileChangeSummariesByMessageIds(sessionId: number, messageIds: number[] | null): Promise<Map<number, FileChange[]>> {
    if (messageIds == null || messageIds.length === 0) {
      return new Map();
    }
    return groupFileChanges(await this.fileChangeRepo.listSummaryByMessageIds(sessionId, messageIds));
  }

  /** 历史消息摘要模式：带 diffMode / patchTruncated / diffUnavailableReason 的独立投影（不读 MEDIUMTEXT）。 */
  async getFileChangeVoSummariesByMessageIds(sessionId: number, messageIds: number[] | null): Promise<Map<number, FileChange[]>> {
    if (messageIds == null || messageIds.length === 0) {
      return new Map();
    }
    return groupFileChanges(await this.fileChangeRepo.listVoSummaryByMessageIds(sessionId, messageIds));
  }

  /** 按变更记录 id 取完整 diff（懒加载详情）；调用方已校验会话归属。 */
  async getFileChangesByIds(sessionId: number, ids: number[]): Promise<FileChange[]> {
    if (ids.length === 0) {
      return [];
    }
    return this.fileChangeRepo.listByIds(sessionId, ids);
  }

  /**
   * 管理端按需读取工具附件字节：图片 base64 存在 message.metadata.attachments[index].data_uri，
   * 列表接口（compact）不再内联返回，前端展开工具卡片时才取这一张图。
   */
  async getMessageAttachment(
    sessionId: number,
    messageId: number,
    index: number,
  ): Promise<{ mime: string; bytes: Buffer }> {
    const message = await this.messageRepo.findById(messageId);
    if (message == null || message.sessionId !== sessionId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    const attachment = parseAttachmentDataUri(message.metadata, index);
    if (attachment == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID);
    }
    return attachment;
  }

  /**
   * 补写缺失的工具输出占位（取消/失败/重试后收尾）。只扫最近 INCOMPLETE_TAIL_SCAN_LIMIT 条消息，
   * 不再 getMessages 全量加载长会话（3 万条会话约 100MB、秒级）；不完整输出只在尾部。
   */
  async cleanupIncompleteTail(sessionId: number): Promise<number> {
    const messages = await this.messageRepo.selectRecentMessagesForTailCleanup(sessionId, INCOMPLETE_TAIL_SCAN_LIMIT);
    return this.cleanupIncompleteTailList(sessionId, messages);
  }

  async cleanupIncompleteTailAfterId(sessionId: number, afterMessageId: number): Promise<number> {
    const messages = MessageHistoryNormalizer.normalizeEntities(await this.getMessagesAfterId(sessionId, afterMessageId), parseToolCallsJson);
    return this.cleanupIncompleteTailList(sessionId, messages);
  }

  private async cleanupIncompleteTailList(
    sessionId: number,
    messages: ReadonlyArray<Pick<Message, 'id' | 'role' | 'toolCalls' | 'toolCallId'>>,
  ): Promise<number> {
    if (messages.length === 0) return 0;
    let filled = 0;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role !== 'ASSISTANT' || msg.toolCalls == null || msg.toolCalls.length === 0) continue;
      // id→工具名映射（技术方案 2026-12-19 §3.2.3）：占位符带工具名，解析失败回落原文案。
      const callNames = extractToolCallNames(msg.toolCalls);
      const expectedIds = new Set(callNames.keys());
      if (expectedIds.size === 0) continue;
      const foundIds = new Set<string>();
      for (let j = i + 1; j < messages.length; j++) {
        const subsequent = messages[j];
        if (subsequent.role === 'TOOL' && subsequent.toolCallId != null) {
          foundIds.add(subsequent.toolCallId);
        } else if (subsequent.role === 'ASSISTANT') {
          break;
        }
      }
      for (const id of expectedIds) {
        if (foundIds.has(id)) continue;
        await this.saveMessage(sessionId, 'TOOL', missingToolResultText(callNames.get(id) ?? null), null, id, null, 0, null);
        filled++;
      }
    }
    if (filled > 0) {
      console.info(`Session ${sessionId}: filled ${filled} missing tool output(s)`);
    }
    return filled;
  }

  /** 按会话范围回滚单条消息：入站消息被更新消息取代时清理，避免历史中留下无回复的孤立 USER。 */
  async deleteMessageById(sessionId: number, messageId: number): Promise<void> {
    await this.messageRepo.logicalDeleteByIdInSession(sessionId, messageId);
  }

  async editMessageAndTruncate(sessionId: number, messageId: number, newContent: string | null, images: string[] | null, editorUserId?: number): Promise<Message> {
    const message = await this.messageRepo.findById(messageId);
    if (message == null || message.role !== 'USER') {
      throw new Error('只能编辑用户消息');
    }
    if (message.sessionId !== sessionId) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该消息');
    }
    if (editorUserId != null) {
      const session = await this.getSession(sessionId);
      const sender = message.senderUserId ?? session.userId;
      if (sender !== editorUserId) {
        throw new BusinessException(ErrorCode.FORBIDDEN, '只能编辑自己发送的消息');
      }
    }
    const lastUser = await this.getLastUserMessage(sessionId);
    if (!lastUser || lastUser.id !== messageId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '只能编辑最后一条用户消息');
    }
    await this.sessionRepo.lockActiveSessionById(sessionId);
    const compaction = await this.sessionCompactionService.loadValidated(message.sessionId);
    if (compaction != null && messageId <= this.sessionCompactionService.boundaryOf(compaction)) {
      throw new BusinessException(ErrorCode.MESSAGE_ALREADY_COMPACTED);
    }
    message.content = buildEditContent(newContent, images);
    // 毫秒精度：updated_at 是「编辑前」段的切点，与 created_at 同为 DATETIME(3)。
    // 秒级下编辑与随后的重发常落在同一秒，切点会把重发的调用误划进「编辑前」。
    message.updatedAt = nowSqlMs();
    await this.messageRepo.updateById(message);
    await this.messageRepo.logicalDeleteAfter(message.sessionId, messageId);
    console.info(`Edited message ${messageId} in session ${message.sessionId}, truncated subsequent messages`);
    return message;
  }

  /**
   * 停机/排空收尾：仅当会话仍在运行态才标记为被中断（原子 CAS）。
   *
   * 不能"先 getSession 读 phase 再 updatePhase"——执行线程可能在两者之间写入 COMPLETED，
   * 无条件写会把终态覆盖回 RESUMING，而已完成的会话随后会被孤儿巡检重新执行一遍。
   * 返回是否真的标记成功。
   */
  async markInterruptedIfActive(sessionId: number): Promise<boolean> {
    const affected = await this.sessionRepo.markPhaseIfIn(sessionId, 'RESUMING', ['RUNNING', 'RESUMING']);
    return affected > 0;
  }

  /**
   * 条件推进相位（CAS）：仅当当前相位在 `expected` 内才写入，返回是否生效。
   *
   * 与 `updatePhase` 的区别：后者先读后写，读与写之间执行线程可能落入终态，
   * 无条件写会把已取消/已完成的会话覆盖回运行态。用于「消息已提交、执行尚未开跑」
   * 这类允许被并发终态否决的相位推进。
   */
  async markPhaseIfIn(sessionId: number, phase: string, expected: string[]): Promise<boolean> {
    const affected = await this.sessionRepo.markPhaseIfIn(sessionId, phase, expected);
    return affected > 0;
  }

  async updatePhase(sessionId: number, phase: string): Promise<void> {
    const session = await this.getSession(sessionId);
    const oldPhase = session.phase;
    const fields: Record<string, unknown> = { phase, lastActivityAt: nowSql() };
    if (phase === 'RUNNING') {
      if (session.startedAt == null) {
        fields.startedAt = nowSql();
      }
    } else if (phase === 'IDLE' || phase === 'COMPLETED' || phase === 'FAILED' || phase === 'CANCELLED') {
      if (session.startedAt != null) {
        const elapsed = Date.parse(session.startedAt.replace(' ', 'T')) ? Date.now() - Date.parse(toIso(session.startedAt)) : 0;
        fields.elapsedMs = (session.elapsedMs != null ? session.elapsedMs : 0) + Math.max(0, elapsed);
        fields.startedAt = null;
      }
      // 通道 / 哨兵来源终态不计未读，避免聚焦模式被无人工关注的会话置顶；
      // 桌面端在通道工作区里发起的会话照常计未读（与 WS 事件共用 countsUnreadOnTerminal 口径）
      if (!isTerminalPhase(oldPhase) && isTerminalPhase(phase) && countsUnreadOnTerminal(session)) {
        if (isSharedWorkspaceSession(session)) {
          const memberIds = this.sharedWorkspaceAccess != null
            ? await this.sharedWorkspaceAccess.listMemberUserIds(session.sharedWorkspaceId!)
            : [];
          await this.sessionUserStateRepo?.markUnreadForUsers(sessionId, memberIds);
        } else {
          fields.unread = 1;
        }
      }
    }
    await this.sessionRepo.updateFields(sessionId, fields);
  }

  async markLastMessageFinished(sessionId: number): Promise<void> {
    const last = await this.messageRepo.selectLast(sessionId);
    // USER 消息的 updated_at 只表示「用户编辑过」（V029 列注释）：取消命中工具阶段、
    // 空响应耗尽、首轮失败时助手消息未落库，最后一条正是 USER，终态刷新不能写它，
    // 否则运行轨迹读模型会把这类 run 误判成编辑重发，伪造「编辑前」段。
    if (last != null && last.role !== 'USER') {
      // 毫秒精度：与 message.created_at 同为 DATETIME(3)。秒级下「执行结束刷
      // updated_at」会与 created_at 同秒，让 RunTraceService 误判成编辑重发。
      last.updatedAt = nowSqlMs();
      await this.messageRepo.updateById(last);
    }
  }

  async markAsRead(sessionId: number, userId?: number): Promise<void> {
    const session = await this.getSession(sessionId);
    if (isSharedWorkspaceSession(session) && userId != null) {
      await this.sessionUserStateRepo?.markRead(sessionId, userId);
      return;
    }
    if (session.unread === 1) {
      await this.sessionRepo.updateFields(sessionId, { unread: 0 });
    }
  }

  /** 一次把若干主会话、以及它们未归档的后代边路任务标为已读。不属于本人的 id 跳过。 */
  static readonly MARK_READ_BATCH_LIMIT = 500;

  async markOwnedTreesRead(userId: number, rootIds: number[]): Promise<number[]> {
    const unique = [...new Set(rootIds)];
    if (unique.length === 0) return [];
    if (unique.length > SessionService.MARK_READ_BATCH_LIMIT) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '一次最多标记 500 个会话');
    }
    const owned = typeof this.sessionRepo.listIdsAccessibleByUser === 'function'
      ? await this.sessionRepo.listIdsAccessibleByUser(userId, unique)
      : await this.sessionRepo.listIdsOwnedByUser(userId, unique);
    if (owned.length === 0) return [];
    const descendants = await this.sessionRepo.listDescendantSideTasksByRoots(owned);
    const all = new Set(owned);
    for (const list of descendants.values()) {
      for (const side of list) {
        if (side.id != null) all.add(side.id);
      }
    }
    const sessions = typeof this.sessionRepo.listByIds === 'function'
      ? await this.sessionRepo.listByIds([...all])
      : [...all].map((id) => ({ id, userId, sharedWorkspaceId: null }));
    const personalIds: number[] = [];
    const sharedIds: number[] = [];
    for (const session of sessions) {
      if (session.id == null) continue;
      if (isSharedWorkspaceSession(session)) sharedIds.push(session.id);
      else if (session.userId === userId) personalIds.push(session.id);
    }
    if (personalIds.length > 0) await this.sessionRepo.clearUnreadForOwnedIds(userId, personalIds);
    if (sharedIds.length > 0) await this.sessionUserStateRepo?.markTreesRead(userId, sharedIds);
    return owned;
  }

  async updateSummary(sessionId: number, summary: string): Promise<void> {
    await this.getSession(sessionId);
    await this.sessionRepo.updateFields(sessionId, { summary });
  }

  async updateProjectKey(sessionId: number, projectKey: string): Promise<void> {
    // 与 initializeCloudWorkspace 同一口径：先校验/归一化再落库（2026-12-09，堵脏值写入）。
    const slug = CloudWorkspaceResolver.normalizeAndValidate(projectKey);
    const session = await this.getSession(sessionId);
    if (isSharedWorkspaceSession(session)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '共享会话不能修改项目键');
    }
    await this.sessionRepo.updateFields(sessionId, { projectKey: slug });
  }

  /** 收藏 / 取消收藏（技术方案 2026-12-23）。仅主会话可收藏，子代理 / 边路任务不参与列表，拒绝。 */
  async updateFavorite(sessionId: number, favorite: boolean): Promise<void> {
    const session = await this.getSession(sessionId);
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '仅主会话支持收藏');
    }
    if (isSharedWorkspaceSession(session)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '共享会话收藏须指定当前用户');
    }
    await this.sessionRepo.updateFavorite(sessionId, favorite);
  }

  async updateFavoriteForUser(sessionId: number, userId: number, favorite: boolean): Promise<void> {
    const session = await this.requireAccessibleSession(sessionId, userId);
    if (session.sessionType === 'SUBAGENT' || session.sessionType === 'SIDE_TASK') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '仅主会话支持收藏');
    }
    if (isSharedWorkspaceSession(session)) {
      await this.sessionUserStateRepo?.upsertFavorite(sessionId, userId, favorite);
      return;
    }
    if (session.userId !== userId) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权操作该会话');
    }
    await this.sessionRepo.updateFavorite(sessionId, favorite);
  }

  /**
   * 收藏视图：当前用户全部已收藏的 ACTIVE 主会话，按 updated_at 倒序（与标准分组列表同口径：
   * 后代子代理结果回传会刷新主会话 updated_at，后台在跑的收藏会话自然上浮）。不分页。
   */
  async listFavoriteSessions(userId: number): Promise<Session[]> {
    const { whereSql, params } = this.baseSessionListQuery(userId, null, 'ACTIVE');
    const personal = await this.sessionRepo.list(
      `${whereSql} AND (shared_workspace_id IS NULL AND is_favorite = 1)`,
      params,
      'ORDER BY updated_at DESC, id DESC',
    );
    const shared = await this.sessionRepo.list(
      `${whereSql} AND shared_workspace_id IS NOT NULL AND id IN (SELECT session_id FROM session_user_state WHERE user_id = ? AND favorite = 1)`,
      [...params, userId],
      'ORDER BY updated_at DESC, id DESC',
    );
    const merged = [...personal, ...shared];
    merged.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')) || ((b.id ?? 0) - (a.id ?? 0)));
    await this.applyUserState(userId, merged);
    return merged;
  }

  async updateTitle(sessionId: number, title: string): Promise<void> {
    await this.getSession(sessionId);
    await this.sessionRepo.updateFields(sessionId, { title });
  }

  /** 更换/恢复会话头像（任务栏右键菜单）：null = 恢复默认磁贴。 */
  async updateAvatar(sessionId: number, avatarUrl: string | null): Promise<void> {
    await this.getSession(sessionId);
    await this.sessionRepo.updateFields(sessionId, { avatarUrl });
  }

  async updatePermissionLevel(sessionId: number, permissionLevel: string): Promise<void> {
    permissionFromString(permissionLevel);
    await this.getSession(sessionId);
    await this.sessionRepo.updateFields(sessionId, { permissionLevel });
  }

  async updateMemoryInjectionDisabled(sessionId: number, disabled: boolean): Promise<void> {
    await this.getSession(sessionId);
    await this.sessionRepo.updateFields(sessionId, { memoryInjectionDisabled: disabled ? 1 : 0 });
  }

  /**
   * 记录最近一次执行的运行身份（技术方案 2026-11-04 §5.2）。
   * 仅供崩溃恢复 / 子代理继承 / 失败重试使用；不参与权限与查询过滤。
   */
  async touchRuntimeUser(sessionId: number, userId: number | null): Promise<void> {
    if (userId == null) return;
    await this.sessionRepo.updateFields(sessionId, { lastRuntimeUserId: userId });
  }

  async updateModelId(sessionId: number, modelId: number): Promise<void> {
    const session = await this.getSession(sessionId);
    const agent = session.agentId != null ? await this.agentLookup.findById(session.agentId) : null;
    await this.assertModelSelectableByClient(modelId, agent?.defaultModelId);
    await this.sessionRepo.updateFields(sessionId, { modelId });
  }

  /**
   * 同上，但按 Agent id 解析默认模型（WS 边路会话等拿不到 Agent 对象时用）。
   * 注意第二个参数与 assertModelSelectableByClient 不同：这里是 agentId，不是 defaultModelId。
   */
  async assertModelSelectableForAgent(modelId: number, agentId: number | null): Promise<void> {
    const agent = agentId != null ? await this.agentLookup.findById(agentId) : null;
    await this.assertModelSelectableByClient(modelId, agent?.defaultModelId);
  }

  /**
   * 客户端选模型的合法性（技术方案 2026-11-24 §6.3）：存在、启用；
   * client_visible = 0 的模型只放行「该会话 Agent 的默认模型」——后台配好的默认模型允许使用，
   * 用户自己挑的隐藏模型拒绝。运行时解析不看可见性，这里只守客户端请求参数。
   *
   * 第二参数是 **Agent 的 defaultModelId**（不是 agentId）：调用方已解析好 Agent，
   * 避免每条路径各查一次库。
   */
  async assertModelSelectableByClient(
    modelId: number,
    agentDefaultModelId: number | null | undefined,
  ): Promise<void> {
    const model = await this.modelLookup.findById(modelId);
    if (model == null) {
      throw new BusinessException(ErrorCode.MODEL_NOT_FOUND);
    }
    if (model.status !== 1) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该模型已停用');
    }
    if (model.clientVisible === 0 && model.id !== agentDefaultModelId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该模型不对客户端开放');
    }
  }

  /** 会话绑定 Agent 的目标校验（切换 / 重开共用）：存在 + 启用 + 客户端可选，口径与新建会话一致。 */
  async assertAgentSwitchable(agentId: number, userId?: number): Promise<void> {
    const agent = await this.agentLookup.findById(agentId);
    if (agent == null) {
      throw new BusinessException(ErrorCode.AGENT_NOT_FOUND);
    }
    if (agent.enabled === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 已停用');
    }
    if (agent.clientVisible === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 不对客户端开放');
    }
    if (userId != null) {
      await this.assertAgentRoleVisible(agent, userId);
    }
  }

  /** 客户端创建门：clientVisible=0 与角色不可见都拒绝。 */
  private async assertAgentClientUsable(agent: AgentRef, userId: number): Promise<void> {
    if (agent.clientVisible === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 不对客户端开放');
    }
    await this.assertAgentRoleVisible(agent, userId);
  }

  private async assertAgentRoleVisible(agent: AgentRef, userId: number): Promise<void> {
    if (this.agentRoleVisibility == null) return;
    if (!(await this.agentRoleVisibility.isAgentVisibleToUser(userId, agent))) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 对当前账号不可用');
    }
  }

  /**
   * 会话内切换 Agent 后的容器预热监听（2026-11-07 复合容器方案 §5.8，已拍板决策 1）：
   * 由装配层（app-container-runtime 的 notifyAgentSwitched）注入，docker 模式下
   * fire-and-forget 预热新 (userId, agentId) 容器；未注入（测试/旧装配）时为空操作。
   */
  onAgentSwitched?: (sessionId: number, userId: number, agentId: number) => void;

  async updateSessionAgent(sessionId: number, agentId: number): Promise<void> {
    const session = await this.getSession(sessionId);
    await this.assertAgentSwitchable(agentId, session.userId ?? undefined);
    await this.sessionRepo.updateFields(sessionId, { agentId });
    // 切换即预热（fire-and-forget，不阻断 PATCH；异常由监听器内部消化）
    if (this.onAgentSwitched != null && session.userId != null) {
      try {
        this.onAgentSwitched(sessionId, session.userId, agentId);
      } catch (e) {
        console.warn(`agent switch prewarm trigger failed for session ${sessionId}: ${errorText(e)}`);
      }
    }
  }

  async updateContextTokens(sessionId: number, contextTokens: number, manifestJson?: string | null): Promise<void> {
    const prev = this.contextTokenWrites.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      const fields: Record<string, unknown> = { contextTokens };
      // 未传第三参时不碰快照列：锚点更新只改水位，压缩编排在 listener 落快照之前先写数字。
      if (manifestJson !== undefined) fields.contextManifestJson = manifestJson;
      await this.sessionRepo.updateFields(sessionId, fields);
    });
    const tracked = run.then(() => undefined, () => undefined);
    this.contextTokenWrites.set(sessionId, tracked);
    try {
      await run;
    } finally {
      if (this.contextTokenWrites.get(sessionId) === tracked) {
        this.contextTokenWrites.delete(sessionId);
      }
    }
  }

  /**
   * 持久化会话瞬态状态（压缩中 / 模型等待 / 重试 / 失败原因）。
   * 传对象时与当前列浅合并：值为 null 的键删除，其余键覆盖，未出现的键保留。
   * 传 null、或合并后没有任何键时清空整列。压缩结束、本轮结束、出错、非失败终态依赖清空。
   */
  async updateRuntimeStatus(sessionId: number, runtimeStatus: unknown | null): Promise<void> {
    const prev = this.runtimeStatusWrites.get(sessionId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      const runtimeStatusJson = runtimeStatus == null
        ? null
        : await this.mergeRuntimeStatusJson(sessionId, runtimeStatus);
      await this.sessionRepo.updateFields(sessionId, { runtimeStatusJson });
    });
    const tracked = run.then(() => undefined, () => undefined);
    this.runtimeStatusWrites.set(sessionId, tracked);
    try {
      await run;
    } finally {
      if (this.runtimeStatusWrites.get(sessionId) === tracked) {
        this.runtimeStatusWrites.delete(sessionId);
      }
    }
  }

  /** 读当前列并浅合并。损坏或非对象快照视为空对象，避免一次坏数据挡住后续瞬态。 */
  private async mergeRuntimeStatusJson(sessionId: number, patch: unknown): Promise<string | null> {
    const current = await this.readRuntimeStatusObject(sessionId);
    if (patch == null || typeof patch !== 'object' || Array.isArray(patch)) {
      return JSON.stringify(patch);
    }
    const merged: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    return Object.keys(merged).length === 0 ? null : JSON.stringify(merged);
  }

  private async readRuntimeStatusObject(sessionId: number): Promise<Record<string, unknown>> {
    const raw = (await this.sessionRepo.findById(sessionId))?.runtimeStatusJson;
    if (raw == null || raw.trim() === '') return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed != null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // 损坏的快照当空对象。
    }
    return {};
  }

  async updateContextAnchor(sessionId: number, lastPromptTokens: number, contextAnchorMsgId: number): Promise<void> {
    await this.sessionRepo.updateFields(sessionId, {
      lastPromptTokens,
      contextAnchorMsgId,
      contextTokens: lastPromptTokens,
    });
  }

  async clearContextAnchor(sessionId: number): Promise<void> {
    await this.sessionRepo.updateFields(sessionId, { lastPromptTokens: 0, contextAnchorMsgId: 0 });
  }

  getMaxMessageId(sessionId: number): Promise<number> {
    return this.messageRepo.selectMaxMessageId(sessionId);
  }

  /** 最后一条 assistant 消息 id（2026-11-30 播报锚点）：没有则 null。 */
  getLastAssistantMessageId(sessionId: number): Promise<number | null> {
    return this.messageRepo.selectLastAssistantMessageId(sessionId);
  }

  /** 按 id 单调序取最后一条用户消息，不受 created_at 时钟偏移影响。 */
  getLastUserMessage(sessionId: number): Promise<Message | null> {
    return this.messageRepo.selectLastUserMessage(sessionId);
  }

  /**
   * 最近 N 条「真实用户消息」（id 倒序取、正序返回）：dump_user_messages 工具的数据源。
   *
   * 「真实」口径与压缩 / 无进展判定共用 isRealUserMessage（排除压缩摘要 handoff 与
   * `<system-notice>` 系统注入）。非真实行（极小概率）被过滤时继续按游标向前扫描，
   * 保证「最近 N 条」口径不缩水；扫到会话首条用户消息为止。
   */
  async getRecentUserMessages(sessionId: number, limit: number): Promise<Message[]> {
    const wanted = Math.max(1, Math.trunc(limit));
    const picked: Message[] = [];
    let beforeId: number | null = null;
    while (picked.length < wanted) {
      const batch = await this.messageRepo.selectRecentUserMessages(
        sessionId, RECENT_USER_MESSAGE_SCAN_BATCH, beforeId,
      );
      if (batch.length === 0) break;
      for (const row of batch) {
        if (isRealUserMessage(toRealUserMessageProbe(row))) picked.push(row);
        if (picked.length >= wanted) break;
      }
      const lastId = batch[batch.length - 1]?.id ?? null;
      if (lastId == null || batch.length < RECENT_USER_MESSAGE_SCAN_BATCH) break;
      beforeId = lastId;
    }
    return picked.reverse();
  }

  /** 会话首条现存用户消息（id 最小）：系统提示日期锚点，跨天不重算（技术方案 2026-10-12 §5.1）。 */
  getFirstUserStamp(sessionId: number): Promise<Pick<Message, 'id' | 'createdAt'> | null> {
    return this.messageRepo.selectFirstUserStamp(sessionId);
  }

  /** beforeId 之前最近的一条现存用户消息：跨天提示的「上一条用户消息」参照。 */
  getPreviousUserStamp(sessionId: number, beforeId: number): Promise<Pick<Message, 'id' | 'createdAt'> | null> {
    return this.messageRepo.selectPreviousUserStamp(sessionId, beforeId);
  }

  async loadContextAnchor(sessionId: number): Promise<ContextAnchor> {
    const session = await this.getSession(sessionId);
    return {
      lastPromptTokens: session.lastPromptTokens ?? 0,
      contextAnchorMsgId: session.contextAnchorMsgId ?? 0,
    };
  }

  async listSessionsForDashboard(userId: number): Promise<Record<string, Session[]>> {
    // 运行中口径与 ACTIVE_PHASES（isActivePhase / 删除提升守卫）一致，含 CANCELLING（取消流程进行中）；
    // recent 用同一集合取反，保证两个分桶互补、不重不漏。
    const access = accessibleSessionSql();
    const running = await this.sessionRepo.list(
      `${access.sql} AND status = 'ACTIVE' AND phase IN (${ACTIVE_PHASE_SQL_LIST})`,
      [...accessibleSessionParams(userId)],
      'ORDER BY last_activity_at DESC',
    );
    const recent = await this.sessionRepo.list(
      `${access.sql} AND status = 'ACTIVE' AND phase NOT IN (${ACTIVE_PHASE_SQL_LIST})`,
      [...accessibleSessionParams(userId)],
      'ORDER BY updated_at DESC LIMIT 20',
    );
    await this.applyUserState(userId, [...running, ...recent]);
    return { running, recent };
  }

  async touchLastActivity(sessionId: number): Promise<void> {
    const session = await this.sessionRepo.findById(sessionId);
    if (session == null) return;
    const phase = session.phase;
    if (phase !== 'RUNNING' && phase !== 'RESUMING') return;
    await this.sessionRepo.updateFields(sessionId, { lastActivityAt: nowSql() });
  }

  private ensureWorkspaceDirectory(path: string): void {
    try {
      mkdirSync(path, { recursive: true });
    } catch (e) {
      console.error(`Failed to create workspace directory: ${path}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '工作区目录创建失败');
    }
  }

  private deleteWorkspaceDirectory(path: string): void {
    try {
      if (existsSync(path)) {
        rmSync(path, { recursive: true, force: true });
      }
    } catch (e) {
      console.error(`Failed to delete workspace directory: ${path}`, e);
    }
  }

  static deriveProjectKey(workspace: string | null | undefined): string | null {
    if (workspace == null || workspace.trim().length === 0) return null;
    const normalized = workspace.replace(/\\/g, '/');
    const parts = normalized.split('/');
    for (let i = parts.length - 1; i >= 0; i--) {
      if (parts[i].length > 0) return parts[i];
    }
    return null;
  }
}

/** 窗口里最晚的一条用户消息。向后翻页用它做排他游标，避免把补进来的更晚 TOOL 行当成边界。 */
function newestUserMessageId(messages: Message[]): number | null {
  let newest: number | null = null;
  for (const message of messages) {
    if (message.role !== 'USER' || message.id == null) continue;
    if (newest == null || message.id > newest) newest = message.id;
  }
  return newest;
}

function groupFileChanges(changes: FileChange[]): Map<number, FileChange[]> {
  const grouped = new Map<number, FileChange[]>();
  for (const fc of changes) {
    const list = grouped.get(fc.messageId) ?? [];
    list.push(fc);
    grouped.set(fc.messageId, list);
  }
  return grouped;
}

function extractToolCallIds(toolCallsJson: string): Set<string> {
  return new Set([...extractToolCallNames(toolCallsJson).keys()]);
}

/**
 * 解析 toolCalls JSON 的 id→function.name 映射（技术方案 2026-12-19 §3.2.3）：占位符带工具名
 * 让恢复后的 Agent 与用户看到「哪个工具没有输出」。解析失败/缺名时该 id 映射到 null（占位回落通用文案）。
 */
function extractToolCallNames(toolCallsJson: string | null | undefined): Map<string, string | null> {
  const map = new Map<string, string | null>();
  if (!toolCallsJson) return map;
  try {
    const array = JSON.parse(toolCallsJson) as unknown;
    if (Array.isArray(array)) {
      for (const tc of array) {
        if (tc && typeof tc === 'object' && 'id' in tc && (tc as { id?: unknown }).id != null) {
          const name = (tc as { function?: { name?: unknown } }).function?.name;
          map.set(String((tc as { id: unknown }).id), typeof name === 'string' && name ? name : null);
        }
      }
    }
  } catch (e) {
    console.warn(`Failed to parse tool_calls JSON for tail cleanup: ${(e as Error).message}`);
  }
  return map;
}

function buildEditContent(text: string | null, images: string[] | null): string | null {
  if (images == null || images.length === 0) {
    return text;
  }
  try {
    // 委托统一实现（技术方案 2026-10-22 §5.3）：幂等由共享模块保证——
    // 编辑回传的正文含旧注入行时先剥离再追加，不重复堆积。
    return JSON.stringify(buildUserContentParts(text ?? '', images));
  } catch {
    return text;
  }
}

/** 终态口径与仓内其余定义一致（task-terminal.service.ts / streaming-ws-handler.ts）：IDLE 既非活跃也非终态。 */
function isTerminalPhase(phase: string | null | undefined): boolean {
  return phase === 'COMPLETED' || phase === 'FAILED' || phase === 'CANCELLED';
}

function toIso(sql: string): string {
  return sql.includes('T') ? sql : sql.replace(' ', 'T');
}

function parseToolCallsJson(json: string): Array<{ id?: string }> {
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed) ? parsed as Array<{ id?: string }> : [];
  } catch {
    return [];
  }
}

/**
 * DB 消息行 → isRealUserMessage 判定所需的最小 ChatMessage：role 小写化，
 * 多模态 JSON 数组还原为 content parts（与 session-history-loader 同款结构判定，
 * 避免把用户发的裸 JSON 数组误当多模态内容）。
 */
function toRealUserMessageProbe(message: Message): ChatMessage {
  return {
    role: String(message.role ?? '').toLowerCase(),
    content: parseStoredContentForProbe(message.content),
  };
}

function parseStoredContentForProbe(content: string | null | undefined): unknown {
  if (content == null) return '';
  if (!content.trim().startsWith('[')) return content;
  try {
    const parsed = JSON.parse(content.trim()) as unknown;
    if (isMultimodalContentParts(parsed)) return parsed;
  } catch {
    // 非 JSON 文本：按原文处理
  }
  return content;
}

/**
 * 解析工具附件里的内联图片：`metadata.attachments[index].data_uri` 形如
 * `data:image/png;base64,xxxx`。index 越界、非图片或 metadata 不是 JSON 时返回 null。
 */
function parseAttachmentDataUri(
  metadata: string | null | undefined,
  index: number,
): { mime: string; bytes: Buffer } | null {
  if (metadata == null || metadata.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return null;
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const attachments = (parsed as { attachments?: unknown }).attachments;
  if (!Array.isArray(attachments)) return null;
  const attachment = attachments[index];
  if (attachment == null || typeof attachment !== 'object' || Array.isArray(attachment)) return null;
  const item = attachment as { mime?: unknown; data_uri?: unknown };
  if (typeof item.data_uri !== 'string') return null;
  const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(item.data_uri);
  if (match == null) return null;
  const mime = typeof item.mime === 'string' && item.mime.trim() !== '' ? item.mime.trim() : match[1];
  return { mime, bytes: Buffer.from(match[2], 'base64') };
}

interface UserPreviewCandidate {
  messageId: number;
  createdAt: string | null;
  sourceSessionId: number | null;
  text: string;
}

/** 用户消息时间倒序；同一秒再按消息 id。没有时间的排在有时间的后面。 */
function isNewerUserPreview(next: UserPreviewCandidate, current: UserPreviewCandidate): boolean {
  const a = javaLocalDateTimeString(next.createdAt) ?? '';
  const b = javaLocalDateTimeString(current.createdAt) ?? '';
  if (a !== b) return a > b;
  return next.messageId > current.messageId;
}
