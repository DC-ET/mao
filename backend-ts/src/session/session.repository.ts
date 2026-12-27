import type { Db } from '../db/db.js';
import { notDeleted } from '../db/db.js';
import { sep } from 'node:path';
import { toSnakeRow } from '../common/case.js';
import { nowSql } from '../common/datetime.js';
import {
  ADMIN_SEARCH_SQL_TIMEOUT_MS,
  DEFAULT_SESSION_SEARCH_LIMITS,
  USER_SEARCH_CONTENT_PREFIX_CHARS,
  USER_SEARCH_HITS_PER_SESSION,
  escapeLike,
  messageRoleClause,
} from './message-search.js';
import type { MessageSearchScope } from './message-search.js';
import type { SessionSource as ContractSessionSource } from '@mao/contracts';
import { ACTIVE_PHASE_SQL_LIST } from './util/session-group-key.js';
import { accessibleSessionParams, accessibleSessionSql } from './session-access.js';
import type { FileChange, LocalWorkspaceSummaryRow, Message, Session, SessionGroupPage } from './types.js';

// 来源语义（事实标签，非授权依据）：
// - 'web'：浏览器访问（桌面 / Web / 移动浏览器曾共用；本期起桌面壳自报 desktop、安卓壳自报
//   android、mao-agent 自报 cli，'web' 口径收窄为浏览器）；
// - 'desktop' / 'android'：桌面 Electron / 安卓 Capacitor 壳自报；
// - 'cli'：mao-agent 自报（与 WS 握手的 client='cli' 同名）；
// - 'embed'：Embed SDK 惰性接管（PUT /v1/sessions/:id/source 唯一可设值）；
// - 'feishu'/'dingtalk'/'weixin'/'signal'/'openapi'：系统来源，只能由各通道创建会话的内部
//   调用方写入，用户入口（POST /v1/sessions、PUT /v1/sessions/:id/source）一律走显式白名单
//   守卫，不读本数组——否则用户可手工把会话挪进对应分组（防伪造分组归属，'signal' 是典型）。
// 闭集与契约 shared/contracts/src/session.ts 的 SessionSource 双向对齐：
// satisfies 守住「本数组 ⊆ 契约」、_AssertExhaustive 守住「契约 ⊆ 本数组」，漏一端即 tsc 失败。
export const SESSION_SOURCE_VALUES = [
  'web', 'embed', 'desktop', 'cli', 'android', 'feishu', 'dingtalk', 'weixin', 'signal', 'openapi',
] as const satisfies readonly ContractSessionSource[];
export type SessionSource = (typeof SESSION_SOURCE_VALUES)[number];

/** 契约里的每个来源都必须在本闭集有对应值：编译期即失败（对齐 llm-call-context.ts 范式）。 */
type _AssertExhaustive = Exclude<ContractSessionSource, SessionSource> extends never ? true : never;
const _exhaustive: _AssertExhaustive = true;
void _exhaustive;

export const isSessionSource = (value: unknown): value is SessionSource =>
  typeof value === 'string' && (SESSION_SOURCE_VALUES as readonly string[]).includes(value);

/**
 * 客户端可自报的会话来源（POST /v1/sessions 的 source 白名单）：五个客户端形态值。
 * 系统来源不在列——只能由哨兵 / 各通道内部调用方写入（防伪造分组归属）。
 */
export const CLIENT_DECLARABLE_SESSION_SOURCES = ['web', 'embed', 'desktop', 'cli', 'android'] as const satisfies readonly SessionSource[];

export const isClientDeclarableSessionSource = (value: unknown): value is (typeof CLIENT_DECLARABLE_SESSION_SOURCES)[number] =>
  typeof value === 'string' && (CLIENT_DECLARABLE_SESSION_SOURCES as readonly string[]).includes(value);

/**
 * PUT /v1/sessions/:id/source 可设置的来源：仅 embed（Embed SDK 惰性接管专用）。
 * 没有「把会话改判成桌面 / CLI / 安卓建的」合法流程；'signal' 等系统来源更不可由用户设置。
 */
export const SESSION_MARK_SOURCES = ['embed'] as const satisfies readonly SessionSource[];

export const isSessionMarkSource = (value: unknown): value is 'embed' =>
  typeof value === 'string' && (SESSION_MARK_SOURCES as readonly string[]).includes(value);

/** IM 渠道 `/tasks` 列表行：轻量简报，不含执行模式 / 工作区等重字段（技术方案 2026-11-22 §4.2）。 */
export interface ChannelSessionBrief {
  id: number;
  title: string | null;
  phase: string | null;
  updatedAt: string | null;
}

/** 用户搜索的候选会话过滤：时间窗内最近活跃的会话，可按 Agent / 会话类型收窄。 */
export interface UserSearchCandidateFilter {
  userId: number;
  agentId: number | null;
  sessionType: 'NORMAL' | 'SIDE_TASK' | null;
  activeFrom: string;
  activeToExclusive: string;
}

export interface UserSearchCandidateBatch {
  /** 最近活跃倒序的候选 id，已截到扫描上限。 */
  ids: number[];
  /** 时间窗内的候选会话数超过扫描上限：超出部分不参与正文匹配。 */
  limitReached: boolean;
}

/** 正文命中的会话行：搜索面板组装结果需要的几个列，随命中查询一并带回，不再回表。 */
export interface UserSearchSessionRow {
  sessionId: number;
  title: string | null;
  sessionType: string | null;
  parentSessionId: number | null;
  updatedAt: string | null;
  phase: string | null;
  status: string | null;
  agentId: number | null;
}

/** 一批候选会话的正文匹配条件。 */
export interface ContentMatchInput {
  userId: number;
  candidateIds: number[];
  escapedKeyword: string;
  /** 消息创建时间窗；任一边界为 null 表示该侧不限。 */
  createdFrom: string | null;
  createdToExclusive: string | null;
  /** 本条 SQL 的服务端执行时限（毫秒），调用方按剩余预算给。 */
  timeoutMs: number;
}

/** 列表过滤的正文命中：每个会话最近一条命中的 USER 消息正文前缀。 */
export interface ContentMatchWithSnippetRow {
  sessionId: number;
  hitContent: string | null;
}

export interface MessageSearchHitRow {
  sessionId: number;
  messageId: number;
  role: string;
  content: string | null;
  createdAt: string | null;
}

/** 浏览器回放跨会话列表的候选会话行（技术方案 2026-11-27 §4.3）。 */
export interface ReplayCandidateSessionRow {
  id: number;
  userId: number;
  agentId: number;
  title: string | null;
}

/** 聚焦分桶候选行（技术方案 2026-12-05）：全量 ACTIVE 主会话的轻量投影。 */
export interface FocusCandidateRow {
  id: number;
  phase: string | null;
  unread: number | null;
  lastActivityAt: string | null;
  updatedAt: string | null;
  createdAt: string | null;
  sharedWorkspaceId?: number | null;
  /** 调度快照只读拼装所需的行字段（与 Session 整行同列名，toCamel 后同名）。 */
  taskEpoch?: number | null;
  activeRunId?: string | null;
  dispatchPaused?: number | null;
  dispatchRevision?: number | null;
  dispatchKind?: string | null;
  dispatchWaiting?: number | null;
  subagentHoldReason?: string | null;
}

/** 失败会话批量恢复的候选行：会话 + 终态错误 + 最后一条 agent 场景 LLM 调用（可空）。 */
export interface FailedSessionCandidateRow {
  sessionId: number;
  userId: number | null;
  agentId: number | null;
  title: string | null;
  executionMode: string | null;
  sessionType: string | null;
  lastActivityAt: string | null;
  /** runtime_status_json 原文；mysql2 jsonStrings 下为字符串。 */
  runtimeStatusJson: string | null;
  llmErrorMessage: string | null;
  llmSuccess: number | boolean | null;
  llmCalledAt: string | null;
}

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export interface SessionListFilter {
  userId: number;
  agentId?: number | null;
  source?: SessionSource | null;
}

export class SessionRepository {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  findById(id: number): Promise<Session | null> {
    return this.db.queryOne<Session>(`SELECT * FROM \`session\` WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  /** 该用户是否存在任意会话历史（readiness 存量用户静默判定用）。 */
  async existsByUserId(userId: number): Promise<boolean> {
    const row = await this.db.queryOne<{ one: number }>(
      `SELECT 1 AS one FROM \`session\` WHERE user_id = ? AND ${notDeleted()} LIMIT 1`,
      [userId],
    );
    return row != null;
  }

  findByIdForUpdate(id: number): Promise<Session | null> {
    return this.db.queryOne<Session>(`SELECT * FROM \`session\` WHERE id = ? AND ${notDeleted()} FOR UPDATE`, [id]);
  }

  selectById(id: number): Promise<Session | null> {
    return this.findById(id);
  }

  selectByPhase(phase: string): Promise<Session[]> {
    return this.list('phase = ?', [phase], '');
  }

  /**
   * 失败会话批量恢复的候选：最近活跃、phase=FAILED 的 NORMAL 主会话。
   * 不按错误类型过滤（402/403、其它模型错误、工具失败、超时都入选）。
   * LEFT JOIN 最后一条 scene='agent' 的 LLM 调用，只为错误摘要回落；
   * 没有 agent 调用、或最后一次调用已成功但会话仍失败（工具/超时）的会话也要列出。
   * scene='agent' 排除 compaction / session_title 等辅助调用。
   *
   * windowStart 不传时不限时间窗（run 复检按 id 直查；窗口是预览的展示口径，
   * 不是安全闸——安全闸是 phase=FAILED 重查 + 执行池/实例内并发防护）。
   */
  listFailedSessionsForRecovery(
    opts: { windowStart?: string | null; ids?: number[]; limit?: number } = {},
  ): Promise<FailedSessionCandidateRow[]> {
    const conditions = [
      's.deleted = 0',
      "s.status = 'ACTIVE'",
      "s.phase = 'FAILED'",
      "s.session_type = 'NORMAL'",
    ];
    const params: unknown[] = [];
    if (opts.windowStart != null) {
      conditions.push('s.last_activity_at >= ?');
      params.push(opts.windowStart);
    }
    if (opts.ids != null) {
      if (opts.ids.length === 0) return Promise.resolve([]);
      conditions.push(`s.id IN (${opts.ids.map(() => '?').join(',')})`);
      params.push(...opts.ids);
    }
    const limit = Math.max(1, Math.min(opts.limit ?? 200, 500));
    return this.db.query<FailedSessionCandidateRow>(
      `SELECT s.id AS sessionId, s.user_id AS userId, s.agent_id AS agentId, s.title,
              s.execution_mode AS executionMode, s.session_type AS sessionType,
              s.last_activity_at AS lastActivityAt,
              s.runtime_status_json AS runtimeStatusJson,
              l.error_message AS llmErrorMessage, l.success AS llmSuccess, l.created_at AS llmCalledAt
       FROM \`session\` s
       LEFT JOIN llm_call l ON l.id = (
         SELECT l2.id FROM llm_call l2
         WHERE l2.session_id = s.id AND l2.scene = 'agent'
         ORDER BY l2.id DESC LIMIT 1
       )
       WHERE ${conditions.join(' AND ')}
       ORDER BY s.last_activity_at DESC
       LIMIT ${limit}`,
      params,
    );
  }

  /** 仍有待重试定时任务 run（next_retry_at 非空）的会话 id 集合：恢复排除项（§4.3），其重试链会自己续跑。 */
  async listSessionIdsWithPendingTaskRetry(sessionIds: number[]): Promise<Set<number>> {
    const ids = [...new Set(sessionIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    const out = new Set<number>();
    if (ids.length === 0) return out;
    const placeholders = ids.map(() => '?').join(',');
    const rows = await this.db.query<{ sessionId: number }>(
      `SELECT DISTINCT session_id AS sessionId FROM scheduled_task_run
       WHERE session_id IN (${placeholders}) AND next_retry_at IS NOT NULL`,
      ids,
    );
    for (const row of rows) {
      const id = Number(row.sessionId);
      if (Number.isSafeInteger(id) && id > 0) out.add(id);
    }
    return out;
  }

  /** 引用会话的未删除定时任务清单（预览提示「该会话由定时任务 X 触发」）；不承诺恢复后修正 run 状态（§4.3）。 */
  async listScheduledTaskRefsBySessionIds(
    sessionIds: number[],
  ): Promise<Map<number, Array<{ id: number; name: string }>>> {
    const bySession = new Map<number, Array<{ id: number; name: string }>>();
    const ids = [...new Set(sessionIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (ids.length === 0) return bySession;
    const placeholders = ids.map(() => '?').join(',');
    const rows = await this.db.query<{ id: number; name: string; sessionId: number }>(
      `SELECT id, name, session_id AS sessionId FROM scheduled_task
       WHERE session_id IN (${placeholders}) AND deleted = 0
       ORDER BY id ASC`,
      ids,
    );
    for (const row of rows) {
      const sessionId = Number(row.sessionId);
      if (!Number.isSafeInteger(sessionId) || sessionId <= 0) continue;
      const list = bySession.get(sessionId) ?? [];
      list.push({ id: Number(row.id), name: String(row.name) });
      bySession.set(sessionId, list);
    }
    return bySession;
  }

  listSideTasks(parentSessionId: number): Promise<Session[]> {
    return this.list(
      `parent_session_id = ? AND session_type = 'SIDE_TASK' AND (status IS NULL OR status <> 'ARCHIVED')`,
      [parentSessionId],
      '',
    );
  }

  /**
   * 递归列出 rootIds 各自主会话树下的全部后代边路任务（不含 rootIds 自身）。
   * BFS 逐层按 parent_session_id IN 批量下钻，返回 rootId -> 后代列表（无序，由调用方排序）。
   * 归档节点不入结果且不向其下钻（归档子树整体隐藏）；父已删除的孤儿链因断链天然不可达。
   * depthLimit 仅防病态数据（环 / 超深链），正常树 1-3 层即收敛。
   */
  async listDescendantSideTasksByRoots(
    rootIds: number[],
    userId?: number,
    depthLimit = 10,
  ): Promise<Map<number, Session[]>> {
    const byRoot = new Map<number, Session[]>();
    if (rootIds.length === 0) return byRoot;
    // frontier: 待下钻的节点 id -> 所属根；visited 防环（正常树不会命中）
    let frontier = new Map<number, number>();
    const visited = new Set<number>();
    for (const rootId of rootIds) {
      frontier.set(rootId, rootId);
      visited.add(rootId);
    }
    for (let depth = 0; depth < depthLimit && frontier.size > 0; depth++) {
      const ids = [...frontier.keys()];
      const placeholders = ids.map(() => '?').join(',');
      const userClause = userId != null ? ' AND user_id = ?' : '';
      const children = await this.db.query<Session>(
        `SELECT * FROM \`session\`
         WHERE parent_session_id IN (${placeholders})
           AND session_type = 'SIDE_TASK'
           AND (status IS NULL OR status <> 'ARCHIVED')
           AND ${notDeleted()}${userClause}`,
        userId != null ? [...ids, userId] : ids,
      );
      const next = new Map<number, number>();
      for (const child of children) {
        const id = child.id;
        const parentKey = child.parentSessionId;
        if (id == null || parentKey == null || visited.has(id)) continue;
        const rootId = frontier.get(parentKey);
        if (rootId == null) continue;
        visited.add(id);
        const list = byRoot.get(rootId) ?? [];
        list.push(child);
        byRoot.set(rootId, list);
        next.set(id, rootId);
      }
      frontier = next;
    }
    return byRoot;
  }

  /** 只保留属于该用户、且未删除的会话 id。别人的 id 直接丢掉，不报错。 */
  async listIdsAccessibleByUser(userId: number, ids: number[]): Promise<number[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const owned: number[] = [];
    const chunkSize = 200;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.db.query<{ id: number }>(
        `SELECT id FROM \`session\` WHERE ${notDeleted()} AND id IN (${placeholders})
           AND (user_id = ? OR shared_workspace_id IN (SELECT workspace_id FROM shared_workspace_member WHERE user_id = ?))`,
        [...chunk, userId, userId],
      );
      for (const row of rows) owned.push(num(row.id));
    }
    return owned;
  }

  async listIdsOwnedByUser(userId: number, ids: number[]): Promise<number[]> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return [];
    const owned: number[] = [];
    const chunkSize = 200;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.db.query<{ id: number }>(
        `SELECT id FROM \`session\` WHERE user_id = ? AND ${notDeleted()} AND id IN (${placeholders})`,
        [userId, ...chunk],
      );
      for (const row of rows) owned.push(num(row.id));
    }
    return owned;
  }

  /** 把这些会话的未读清掉。只动本人、且当前确实未读的行。 */
  async clearUnreadForOwnedIds(userId: number, ids: number[]): Promise<void> {
    const unique = [...new Set(ids)];
    const chunkSize = 200;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      await this.db.execute(
        `UPDATE \`session\` SET unread = 0 WHERE user_id = ? AND unread = 1 AND ${notDeleted()} AND id IN (${placeholders})`,
        [userId, ...chunk],
      );
    }
  }

  /** 单根递归列出全部后代边路任务（按 updated_at 降序、id 降序平铺）。 */
  async listDescendantSideTasks(rootId: number, userId?: number): Promise<Session[]> {
    const byRoot = await this.listDescendantSideTasksByRoots([rootId], userId);
    const list = byRoot.get(rootId) ?? [];
    list.sort((a, b) => {
      const ta = a.updatedAt ?? '';
      const tb = b.updatedAt ?? '';
      if (ta !== tb) return ta < tb ? 1 : -1;
      return (b.id ?? 0) - (a.id ?? 0);
    });
    return list;
  }

  findActiveByUserAndProjectKey(userId: number, projectKey: string): Promise<Session | null> {
    return this.db.queryOne<Session>(
      `SELECT * FROM \`session\` WHERE user_id = ? AND project_key = ? AND status = 'ACTIVE' AND ${notDeleted()} LIMIT 1`,
      [userId, projectKey],
    );
  }

  /**
   * IM 渠道控制命令 `/tasks` 的会话简报列表（技术方案 2026-11-22 D3/D10）：
   * 该用户、该渠道来源、普通会话、未归档、未删除，按最近活跃排序。
   * 渠道映射表无用户维度（飞书）/无历史（钉钉），`session.source` 是唯一渠道事实源。
   * `excludeProjectKeyPrefixes`：排除群聊绑定会话（群/话题 project_key 前缀由各渠道工厂写死，
   * 如飞书 `feishu-chat-`、钉钉 `dingtalk-chat-`）——群会话属共享决策面，不得被私聊指针切换。
   */
  async listRecentChannelSessionBriefs(
    userId: number,
    source: ContractSessionSource,
    limit: number,
    excludeProjectKeyPrefixes: string[] = [],
  ): Promise<ChannelSessionBrief[]> {
    const params: unknown[] = [userId, source];
    let prefixSql = '';
    for (const prefix of excludeProjectKeyPrefixes) {
      if (prefix === '') continue;
      prefixSql += ` AND project_key NOT LIKE ?`;
      params.push(`${escapeLike(prefix)}%`);
    }
    params.push(limit);
    return this.db.query<ChannelSessionBrief>(
      `SELECT id, title, phase, updated_at AS updatedAt
       FROM \`session\`
       WHERE user_id = ? AND source = ? AND session_type = 'NORMAL'
         AND (status IS NULL OR status <> 'ARCHIVED') AND ${notDeleted()}
         ${prefixSql}
       ORDER BY updated_at DESC, id DESC
       LIMIT ?`,
      params,
    );
  }

  /** 用户历史会话出现过的 (project_key, workspace) 去重集合，供记忆项目下拉与抽取渠道判定。 */
  listProjectKeyRows(userId: number): Promise<Array<{ projectKey: string; workspace: string | null }>> {
    return this.db.query(
      `SELECT project_key AS projectKey, MAX(workspace) AS workspace
       FROM \`session\` WHERE user_id = ? AND ${notDeleted()} AND project_key IS NOT NULL AND project_key <> ''
       GROUP BY project_key`,
      [userId],
    );
  }

  /**
   * 用户全部未删除会话使用过的工作区绝对路径去重集合（容器挂载清单用，N-2）。
   * 按 user_id 过滤即归属校验：只可能返回该用户自己的会话工作区（含飞书/钉钉
   * 通道会话越出每用户根的工作区），由调用方再按通道根前缀筛选后挂进容器。
   */
  listWorkspacesByUser(userId: number): Promise<string[]> {
    return this.db.query<{ workspace: string | null }>(
      `SELECT DISTINCT workspace FROM \`session\`
       WHERE user_id = ? AND ${notDeleted()} AND workspace IS NOT NULL AND workspace <> ''`,
      [userId],
    ).then((rows) => rows.map((r) => r.workspace).filter((w): w is string => typeof w === 'string' && w.length > 0));
  }

  /**
   * 指定 (user, agent) 的会话工作区去重集合（2026-11-07 复合容器方案 §5.2）：容器键为
   * (userId, agentId) 后，通道会话工作区只挂进服务该 (user, agent) 组合的容器——
   * 新群会话只影响其所属 Agent 的容器，不放大到该用户的全部 Agent 容器。
   * (user_id, agent_id) 双列过滤即归属校验。
   */
  listWorkspacesByUserAndAgent(userId: number, agentId: number): Promise<string[]> {
    return this.db.query<{ workspace: string | null }>(
      `SELECT DISTINCT workspace FROM \`session\`
       WHERE agent_id = ? AND ${notDeleted()} AND workspace IS NOT NULL AND workspace <> ''
         AND (user_id = ? OR shared_workspace_id IN (SELECT workspace_id FROM shared_workspace_member WHERE user_id = ?))`,
      [agentId, userId, userId],
    ).then((rows) => rows.map((r) => r.workspace).filter((w): w is string => typeof w === 'string' && w.length > 0));
  }

  /**
   * 锁会话行并返回 id（不存在/已删返回 null）。
   * 注意：这是事务外的一条独立语句，语句结束行锁即释放——它不能单独用来「锁住再判相位」，
   * 调用方若依赖行锁做互斥（如 deleteSession 的运行中拒删），必须在事务内再用
   * findByIdForUpdate 复查一次，否则 check-then-act 窗口依然存在。
   */
  async lockActiveSessionById(sessionId: number): Promise<number | null> {
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM \`session\` WHERE id = ? AND ${notDeleted()} FOR UPDATE`,
      [sessionId],
    );
    return row?.id ?? null;
  }

  async insert(session: Session): Promise<number> {
    const id = await this.db.insert('session', {
      userId: session.userId,
      agentId: session.agentId,
      title: session.title,
      status: session.status ?? 'ACTIVE',
      executionMode: session.executionMode,
      workspace: session.workspace,
      permissionLevel: session.permissionLevel,
      modelId: session.modelId,
      isGit: session.isGit == null ? null : session.isGit ? 1 : 0,
      platform: session.platform,
      shellPath: session.shellPath,
      osVersion: session.osVersion,
      localSkillsDir: session.localSkillsDir,
      phase: session.phase ?? 'IDLE',
      summary: session.summary,
      startedAt: session.startedAt,
      elapsedMs: session.elapsedMs ?? 0,
      stepsJson: session.stepsJson,
      projectKey: session.projectKey,
      lastActivityAt: session.lastActivityAt,
      contextTokens: session.contextTokens,
      lastPromptTokens: session.lastPromptTokens,
      contextAnchorMsgId: session.contextAnchorMsgId,
      unread: session.unread ?? 0,
      sharedWorkspaceId: session.sharedWorkspaceId ?? null,
      parentSessionId: session.parentSessionId,
      sessionType: session.sessionType ?? 'NORMAL',
      source: session.source ?? 'web',
      targetDeviceId: session.targetDeviceId,
      targetDeviceName: session.targetDeviceName,
      runtimeStatusJson: session.runtimeStatusJson,
      deleted: 0,
    });
    session.id = id;
    return id;
  }

  /**
   * 历史 LOCAL 会话惰性认领（技术方案 2026-11-05 D15）：仅当 target_device_id 为空时写入，幂等。
   * 返回受影响行数：0 = 已被其他连接认领（调用方读回现值，不覆盖）。
   */
  /**
   * 设备重命名后同步该用户已绑定此设备的会话设备名快照（主会话 / 边路 / 子代理 / 已归档）：
   * 会话详情、任务横幅、审批卡片、本地工作区聚合都从 target_device_name 取显示名。
   */
  async updateTargetDeviceNameByDevice(userId: number, deviceId: string, deviceName: string): Promise<number> {
    const result = await this.db.execute(
      'UPDATE `session` SET target_device_name = ? WHERE user_id = ? AND target_device_id = ?',
      [deviceName, userId, deviceId],
    );
    return result.affectedRows ?? 0;
  }

  async claimTargetDevice(id: number, deviceId: string, deviceName: string | null): Promise<number> {
    const result = await this.db.execute(
      'UPDATE `session` SET target_device_id = ?, target_device_name = ? WHERE id = ? AND target_device_id IS NULL AND deleted = 0',
      [deviceId, deviceName, id],
    );
    return Number(result.affectedRows ?? 0);
  }

  /**
   * 执行端技能目录（客户端 skill_sync_done 自报）：独立 UPDATE，不走通用 updateById——
   * 通用更新按整行字段覆盖，调用方没带的 localSkillsDir 会被清成 NULL。
   */
  async updateLocalSkillsDir(id: number, localSkillsDir: string | null): Promise<number> {
    const result = await this.db.execute(
      'UPDATE `session` SET local_skills_dir = ? WHERE id = ? AND deleted = 0',
      [localSkillsDir, id],
    );
    return Number(result.affectedRows ?? 0);
  }

  async updateById(session: Session): Promise<void> {
    if (session.id == null) {
      return;
    }
    await this.db.updateById('session', session.id, {
      userId: session.userId,
      agentId: session.agentId,
      title: session.title,
      status: session.status,
      executionMode: session.executionMode,
      workspace: session.workspace,
      permissionLevel: session.permissionLevel,
      modelId: session.modelId,
      isGit: session.isGit == null ? null : session.isGit ? 1 : 0,
      platform: session.platform,
      shellPath: session.shellPath,
      osVersion: session.osVersion,
      phase: session.phase,
      summary: session.summary,
      startedAt: session.startedAt,
      elapsedMs: session.elapsedMs,
      stepsJson: session.stepsJson,
      projectKey: session.projectKey,
      lastActivityAt: session.lastActivityAt,
      contextTokens: session.contextTokens,
      lastPromptTokens: session.lastPromptTokens,
      contextAnchorMsgId: session.contextAnchorMsgId,
      unread: session.unread,
      parentSessionId: session.parentSessionId,
      sessionType: session.sessionType,
      runtimeStatusJson: session.runtimeStatusJson,
    });
  }

  async updateFields(id: number, fields: Record<string, unknown>): Promise<number> {
    const keys = Object.keys(fields).filter((k) => fields[k] !== undefined);
    if (keys.length === 0) {
      return 0;
    }
    await this.db.updateById('session', id, fields);
    return 1;
  }

  /**
   * 写收藏标记。显式写 `updated_at = updated_at` 阻止 ON UPDATE CURRENT_TIMESTAMP：
   * 收藏/取消收藏是元数据操作，不得把老会话在标准列表里顶到最前（技术方案 2026-12-23）。
   */
  async updateFavorite(id: number, favorite: boolean): Promise<number> {
    const result = await this.db.execute(
      'UPDATE `session` SET `is_favorite` = ?, `updated_at` = `updated_at` WHERE id = ? AND ' + notDeleted(),
      [favorite ? 1 : 0, id],
    );
    return Number(result.affectedRows ?? 0);
  }

  async updateWhere(fields: Record<string, unknown>, whereSql: string, params: unknown[]): Promise<number> {
    const row = toSnakeRow(fields);
    const keys = Object.keys(row);
    if (keys.length === 0) {
      return 0;
    }
    const sql = `UPDATE \`session\` SET ${keys.map((k) => `\`${k}\` = ?`).join(', ')} WHERE ${whereSql}`;
    const result = await this.db.execute(sql, [...Object.values(row), ...params]);
    return Number(result.affectedRows ?? 0);
  }

  /** 子代理追问的 CAS 语义：phase <> 'RUNNING' OR phase IS NULL。 */
  claimRunningIfIdle(sessionId: number): Promise<number> {
    return this.updateWhere(
      { phase: 'RUNNING' },
      "id = ? AND (phase <> 'RUNNING' OR phase IS NULL) AND deleted = 0",
      [sessionId],
    );
  }

  /**
   * CAS：仅当 phase 落在他值集合内才改写（并刷新 last_activity_at）。
   *
   * 停机收尾必须用它而不是"先读后写"：执行线程可能在读完之后写入终态，
   * 无条件写会把 COMPLETED/FAILED 覆盖回运行态，使已完成的会话被当成孤儿重新执行。
   */
  markPhaseIfIn(sessionId: number, phase: string, expected: string[]): Promise<number> {
    if (expected.length === 0) return Promise.resolve(0);
    const placeholders = expected.map(() => '?').join(', ');
    return this.updateWhere(
      { phase, lastActivityAt: nowSql() },
      `id = ? AND deleted = 0 AND phase IN (${placeholders})`,
      [sessionId, ...expected],
    );
  }

  updateTitleIfPlaceholder(
    sessionId: number,
    sessionType: string,
    placeholder: string,
    title: string,
    updatedAt: string,
    titleMark?: string | null,
  ): Promise<number> {
    const fields: Record<string, unknown> = { title, updatedAt };
    if (titleMark) fields.titleMark = titleMark;
    return this.updateWhere(
      fields,
      "id = ? AND session_type = ? AND (title = ? OR title IS NULL OR TRIM(title) = '') AND deleted = 0",
      [sessionId, sessionType, placeholder],
    );
  }

  async logicalDelete(id: number): Promise<void> {
    await this.db.execute(`UPDATE \`session\` SET deleted = 1 WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  /** 把 oldParentId 的全部未删除子会话重挂到 newParentId 名下（提升边路任务时子树跟随新主会话用）。 */
  async reparentChildrenTo(oldParentId: number, newParentId: number): Promise<void> {
    await this.db.execute(
      `UPDATE \`session\` SET parent_session_id = ? WHERE parent_session_id = ? AND ${notDeleted()}`,
      [newParentId, oldParentId],
    );
  }

  list(whereSql: string, params: unknown[], orderSql: string): Promise<Session[]> {
    return this.db.query<Session>(
      `SELECT * FROM \`session\` WHERE ${whereSql} AND ${notDeleted()} ${orderSql}`,
      params,
    );
  }

  /**
   * 按 WHERE 条件取会话 id（自动补 deleted = 0），不读整行。
   * 列表过滤的标题通道与候选选取用：标题命中要完整返回，候选只要最近活跃的前 N 个。
   */
  selectSessionIds(whereSql: string, params: unknown[], orderSql: string, limit?: number | null): Promise<number[]> {
    // 限额只接受有限正数：NaN / 负数不能拼进 SQL（NaN 会拼出 `LIMIT NaN` 的非法语句）
    const rows = limit != null && Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : null;
    const limitSql = rows != null ? ` LIMIT ${rows}` : '';
    return this.db
      .query<{ id: number | string }>(`SELECT id FROM \`session\` WHERE ${whereSql} AND ${notDeleted()} ${orderSql}${limitSql}`, params)
      .then((rows) => rows.map((row) => num(row.id)));
  }

  /**
   * 聚焦模式分桶用的轻量投影（技术方案 2026-12-05）：只取分桶与排序需要的列。
   * 全量 ACTIVE 会话不再整行读出（context_manifest_json / steps_json 等 TEXT 字段
   * 与分桶无关），618 条历史任务也不会把首包撑大。
   */
  listFocusCandidates(userId: number): Promise<FocusCandidateRow[]> {
    return this.db.query<FocusCandidateRow>(
      `SELECT id, phase, unread, last_activity_at, updated_at, created_at, shared_workspace_id AS sharedWorkspaceId,
              task_epoch, active_run_id, dispatch_paused, dispatch_revision, dispatch_kind, dispatch_waiting,
              subagent_hold_reason
         FROM \`session\`
        WHERE (user_id = ? OR shared_workspace_id IN (SELECT workspace_id FROM shared_workspace_member WHERE user_id = ?))
          AND status = 'ACTIVE'
          AND session_type NOT IN ('SUBAGENT', 'SIDE_TASK')
          AND ${notDeleted()}
        ORDER BY updated_at DESC, id DESC`,
      [userId, userId],
    );
  }

  /** 按 id 批量取整行（聚焦分页只富化「非已完成区 + 本页已完成」，分块避免超长 IN）。 */
  async listByIds(ids: number[]): Promise<Session[]> {
    const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
    if (unique.length === 0) return [];
    const out: Session[] = [];
    const chunkSize = 200;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = await this.db.query<Session>(
        `SELECT * FROM \`session\` WHERE id IN (${placeholders}) AND ${notDeleted()}`,
        chunk,
      );
      out.push(...rows);
    }
    return out;
  }

  /** Embed SDK 历史列表：user + agent + source 过滤，主会话，updated_at 倒序分页 */
  async pageSessionsByFilter(filter: SessionListFilter, offset: number, limit: number): Promise<SessionGroupPage> {
    const clauses = ['user_id = ?', `session_type NOT IN ('SUBAGENT', 'SIDE_TASK')`, 'status = ?', 'source = ?'];
    const params: unknown[] = [filter.userId, 'ACTIVE', filter.source ?? 'web'];
    if (filter.agentId != null) {
      clauses.push('agent_id = ?');
      params.push(filter.agentId);
    }
    const whereSql = clauses.join(' AND ');
    const total = await this.count(whereSql, params);
    const items = await this.list(whereSql, params, `ORDER BY updated_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`);
    return { items, total, offset, limit, hasMore: offset + items.length < total };
  }

  async count(whereSql: string, params: unknown[]): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM \`session\` WHERE ${whereSql} AND ${notDeleted()}`,
      params,
    );
    return Number(row?.cnt ?? 0);
  }

  async selectPage(
    page: number,
    size: number,
    whereSql: string,
    params: unknown[],
    orderSql: string,
  ): Promise<{ records: Session[]; total: number }> {
    const offset = (page - 1) * size;
    // count 与分页查询互不依赖，并行下发；连接池各取一条连接，互不阻塞。
    // 管理端关键词搜索的消息命中已在 service 层预先解析成会话 id，这里两条都只查会话表。
    const [total, records] = await Promise.all([
      this.count(whereSql, params),
      this.db.query<Session>(
        `SELECT * FROM \`session\` WHERE ${whereSql} AND ${notDeleted()} ${orderSql} LIMIT ? OFFSET ?`,
        [...params, size, offset],
      ),
    ]);
    return { records, total };
  }

  selectByIds(ids: number[]): Promise<Session[]> {
    if (ids.length === 0) return Promise.resolve([]);
    const placeholders = ids.map(() => '?').join(',');
    return this.db.query<Session>(
      `SELECT * FROM \`session\` WHERE id IN (${placeholders}) AND ${notDeleted()}`,
      ids,
    );
  }

  /**
   * 浏览器回放跨会话列表的候选会话（技术方案 2026-11-27 §4.3）：按 last_activity_at
   * 时间窗取 CLOUD 会话超集（浏览器操作必然发生在会话活跃期内，精确过滤在 manifest
   * startedAt 上二次完成）。排序键走 idx_session_last_activity(last_activity_at, id)；
   * execution_mode 无索引，仅作回表后的过滤条件。
   */
  selectReplayCandidateSessions(
    filter: {
      userId?: number | null;
      agentId?: number | null;
      sessionId?: number | null;
      keyword?: string | null;
      activityFrom?: string | null;
      activityToExclusive?: string | null;
    },
    limit: number,
  ): Promise<ReplayCandidateSessionRow[]> {
    const conditions = ['deleted = 0', "execution_mode = 'CLOUD'"];
    const params: unknown[] = [];
    if (filter.sessionId != null) {
      conditions.push('id = ?');
      params.push(filter.sessionId);
    }
    if (filter.userId != null) {
      conditions.push('user_id = ?');
      params.push(filter.userId);
    }
    if (filter.agentId != null) {
      conditions.push('agent_id = ?');
      params.push(filter.agentId);
    }
    const keyword = filter.keyword?.trim();
    if (keyword != null && keyword.length > 0) {
      // 只匹配会话标题：消息正文匹配会退化成全局消息扫描（§4.2 定案不做）
      conditions.push('title LIKE ? ESCAPE \'\\\\\'');
      params.push(`%${escapeLike(keyword)}%`);
    }
    if (filter.activityFrom != null) {
      conditions.push('last_activity_at >= ?');
      params.push(filter.activityFrom);
    }
    if (filter.activityToExclusive != null) {
      conditions.push('last_activity_at < ?');
      params.push(filter.activityToExclusive);
    }
    return this.db.query<ReplayCandidateSessionRow>(
      `SELECT id, user_id AS userId, agent_id AS agentId, title
       FROM \`session\`
       WHERE ${conditions.join(' AND ')}
       ORDER BY last_activity_at DESC, id DESC
       LIMIT ${Math.max(1, limit)}`,
      params,
    );
  }

  /**
   * 用户搜索的候选会话：时间窗内最近活跃的至多 scanSessions 个（多取 1 个判断是否触顶）。
   * 候选只查 id；正文匹配由调用方分批交给 selectContentMatchedSessions / selectContentMatchesWithSnippet。
   * 不做 GROUP BY / COUNT / OFFSET，也不使用 FULLTEXT，避免中间结果集撑爆 MySQL。
   */
  async selectUserSearchCandidates(
    filter: UserSearchCandidateFilter,
    scanSessions: number,
    timeoutMs: number,
  ): Promise<UserSearchCandidateBatch> {
    const limit = Math.max(1, Math.trunc(scanSessions));
    const candidateParams: unknown[] = [filter.userId, filter.userId, filter.activeFrom, filter.activeToExclusive];
    const candidateFilters: string[] = [];
    if (filter.agentId != null) {
      candidateFilters.push('agent_id = ?');
      candidateParams.push(filter.agentId);
    }
    if (filter.sessionType != null) {
      candidateFilters.push('session_type = ?');
      candidateParams.push(filter.sessionType);
    }
    const extraCandidateFilters = candidateFilters.length > 0 ? `AND ${candidateFilters.join(' AND ')}` : '';
    const candidates = await this.db.query<{ id: number | string }>(
      `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ id
       FROM session
       WHERE (user_id = ? OR shared_workspace_id IN (SELECT workspace_id FROM shared_workspace_member WHERE user_id = ?)) AND deleted = 0
         AND session_type IN ('NORMAL', 'SIDE_TASK')
         AND last_activity_at >= ? AND last_activity_at < ?
         ${extraCandidateFilters}
         AND (session_type = 'NORMAL' OR EXISTS (
           SELECT 1 FROM session p
           WHERE p.id = session.parent_session_id
             AND p.deleted = 0
             AND (p.user_id = session.user_id OR session.shared_workspace_id IS NOT NULL)
         ))
       ORDER BY last_activity_at DESC, id DESC
       LIMIT ${limit + 1}`,
      candidateParams,
    );
    return {
      limitReached: candidates.length > limit,
      ids: candidates.slice(0, limit).map((row) => num(row.id)),
    };
  }

  /**
   * 一批候选会话里正文命中的会话行，最近活跃倒序。
   * 只看 USER 消息；走覆盖索引 (session_id, deleted, role, created_at)（V241），
   * 扫描面 = 这批会话在时间窗内的用户消息。不设 LIMIT：一批最多 100 个候选，命中多少返回多少。
   */
  async selectContentMatchedSessions(input: ContentMatchInput): Promise<UserSearchSessionRow[]> {
    if (input.candidateIds.length === 0) return [];
    const match = userContentMatchSql(input);
    const placeholders = input.candidateIds.map(() => '?').join(', ');
    const access = accessibleSessionSql('s');
    const rows = await this.db.query<UserSearchSessionRow>(
      `SELECT /*+ MAX_EXECUTION_TIME(${input.timeoutMs}) */
         s.id AS sessionId, s.title AS title, s.session_type AS sessionType,
         s.parent_session_id AS parentSessionId, s.updated_at AS updatedAt,
         s.phase AS phase, s.status AS status, s.agent_id AS agentId
       FROM session s
       WHERE ${access.sql} AND s.deleted = 0
         AND s.id IN (${placeholders})
         AND EXISTS (SELECT 1 FROM message m WHERE m.session_id = s.id AND ${match.whereSql})
       ORDER BY s.last_activity_at DESC, s.id DESC`,
      [...accessibleSessionParams(input.userId), ...input.candidateIds, ...match.params],
    );
    return rows.map((row) => ({
      sessionId: num(row.sessionId),
      title: row.title ?? null,
      sessionType: row.sessionType ?? null,
      parentSessionId: row.parentSessionId == null ? null : num(row.parentSessionId),
      updatedAt: row.updatedAt ?? null,
      phase: row.phase ?? null,
      status: row.status ?? null,
      agentId: row.agentId == null ? null : num(row.agentId),
    }));
  }

  /**
   * 同 selectContentMatchedSessions，但只回会话 id 与最近一条命中消息的正文前缀
   * （列表过滤只需要一行摘要，省掉第二轮取示例）。一次扫描同时完成「判断命中」和「取最近命中」：
   * 窗口函数只物化命中的 USER 消息行，不是会话的全部消息。
   */
  async selectContentMatchesWithSnippet(input: ContentMatchInput): Promise<ContentMatchWithSnippetRow[]> {
    if (input.candidateIds.length === 0) return [];
    const match = userContentMatchSql(input);
    const placeholders = input.candidateIds.map(() => '?').join(', ');
    const access = accessibleSessionSql('s');
    const rows = await this.db.query<{ sessionId: number | string; hitContent: string | null }>(
      `SELECT /*+ MAX_EXECUTION_TIME(${input.timeoutMs}) */ t.sessionId, t.hitContent
       FROM (
         SELECT m.session_id AS sessionId,
                LEFT(m.content, ${USER_SEARCH_CONTENT_PREFIX_CHARS}) AS hitContent,
                ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.id DESC) AS rn
         FROM message m
         JOIN session s ON s.id = m.session_id
         WHERE ${access.sql} AND s.deleted = 0
           AND s.id IN (${placeholders})
           AND ${match.whereSql}
       ) t
       WHERE t.rn = 1`,
      [...accessibleSessionParams(input.userId), ...input.candidateIds, ...match.params],
    );
    return rows.map((row) => ({ sessionId: num(row.sessionId), hitContent: row.hitContent ?? null }));
  }

  /**
   * 按工作区绝对路径聚合会话使用情况（工作区总览，技术方案 2026-10-29 §3 D7）：
   * 一次分组查询出每个 workspace 的总会话数 / 活跃相位数（ACTIVE_PHASE_SQL_LIST
   * 唯一口径派生）/ 归档数 / 最近使用时间；JS 侧由调用方按目录前缀归并。
   */
  async aggregateWorkspaceUsage(userId: number): Promise<Map<string, { total: number; active: number; archived: number; lastUsedAt: string | null }>> {
    const rows = await this.db.query<{ workspace: string; total: number; active: number; archived: number; lastUsedAt: string | null }>(
      `SELECT workspace,
              COUNT(*) AS total,
              SUM(CASE WHEN phase IN (${ACTIVE_PHASE_SQL_LIST}) THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN status = 'ARCHIVED' THEN 1 ELSE 0 END) AS archived,
              MAX(updated_at) AS lastUsedAt
       FROM \`session\`
       WHERE user_id = ? AND workspace IS NOT NULL AND deleted = 0
       GROUP BY workspace`,
      [userId],
    );
    const map = new Map<string, { total: number; active: number; archived: number; lastUsedAt: string | null }>();
    for (const row of rows) {
      map.set(row.workspace, {
        total: Number(row.total),
        active: Number(row.active),
        archived: Number(row.archived),
        lastUsedAt: row.lastUsedAt,
      });
    }
    return map;
  }

  /** 目录的进行中引用清单（删除守卫 D4③ 与确认弹层共用）：workspace 精确或前缀命中活跃相位会话。 */
  async listActiveWorkspaceReferences(userId: number, path: string): Promise<Array<{ id: number; title: string | null; phase: string | null }>> {
    const rows = await this.db.query<{ id: number; title: string | null; phase: string | null }>(
      `SELECT id, title, phase FROM \`session\`
       WHERE user_id = ? AND deleted = 0 AND phase IN (${ACTIVE_PHASE_SQL_LIST})
         AND (workspace = ? OR workspace LIKE CONCAT(?, '%') ESCAPE '\\\\')`,
      [userId, path, escapeLike(path + sep)],
    );
    return rows;
  }

  /**
   * 跨用户按工作区聚合（工作区总览·机器人通道，技术方案 2026-11-02）：
   * 群聊通道工作区由同群多个 mao 用户的会话按设计共享，按 user_id 过滤会少计，
   * 故对给定目录前缀集合（调用方已按可见性收窄）做不带用户过滤的同口径聚合。
   * 前缀为空集合时跳过查询返回空 Map。
   */
  async aggregateWorkspaceUsageAnyUser(prefixes: string[]): Promise<Map<string, { total: number; active: number; archived: number; lastUsedAt: string | null }>> {
    if (prefixes.length === 0) return new Map();
    const clauses: string[] = [];
    const params: Array<string> = [];
    for (const prefix of prefixes) {
      clauses.push('workspace = ?', `workspace LIKE CONCAT(?, '%') ESCAPE '\\\\'`);
      params.push(prefix, escapeLike(prefix + sep));
    }
    const rows = await this.db.query<{ workspace: string; total: number; active: number; archived: number; lastUsedAt: string | null }>(
      `SELECT workspace,
              COUNT(*) AS total,
              SUM(CASE WHEN phase IN (${ACTIVE_PHASE_SQL_LIST}) THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN status = 'ARCHIVED' THEN 1 ELSE 0 END) AS archived,
              MAX(updated_at) AS lastUsedAt
       FROM \`session\`
       WHERE workspace IS NOT NULL AND deleted = 0 AND (${clauses.join(' OR ')})
       GROUP BY workspace`,
      params,
    );
    const map = new Map<string, { total: number; active: number; archived: number; lastUsedAt: string | null }>();
    for (const row of rows) {
      map.set(row.workspace, {
        total: Number(row.total),
        active: Number(row.active),
        archived: Number(row.archived),
        lastUsedAt: row.lastUsedAt,
      });
    }
    return map;
  }

  /**
   * 按工作区聚合该用户 LOCAL 主会话（技术方案 2026-11-17：浏览器端在已有本地工作区新建本地任务）。
   * 每个工作区一条「代表会话」提供沿用来源：优先取已绑定设备（target_device_id 非空），
   * 再按最近活跃（updated_at DESC，id DESC 兜底并列确定性）；绑定与环境快照同源，不会错配。
   * 口径：排除软删、SIDE_TASK / SUBAGENT（session_type='NORMAL'）、embed / signal 来源
   * （对齐前端分组口径，utils/cloud-project.ts 的 cloudGroupKey）；归档会话计入条目
   * （目录仍有效、可继续建任务），代表会话不限 status（绑定不随归档失效）。
   */
  async listLocalWorkspaceSummaries(userId: number): Promise<LocalWorkspaceSummaryRow[]> {
    const localScope = `user_id = ? AND execution_mode = 'LOCAL' AND session_type = 'NORMAL'
         AND workspace IS NOT NULL AND workspace <> '' AND deleted = 0
         AND source NOT IN ('embed', 'signal')`;
    return this.db.query<LocalWorkspaceSummaryRow>(
      `SELECT agg.workspace,
              agg.sessionCount,
              agg.activeSessions,
              agg.archivedSessions,
              agg.lastActiveAt,
              rep.target_device_id AS targetDeviceId,
              rep.target_device_name AS targetDeviceName,
              rep.platform AS platform,
              rep.shell_path AS shellPath,
              rep.os_version AS osVersion,
              rep.is_git AS isGit
       FROM (
         SELECT workspace,
                COUNT(*) AS sessionCount,
                SUM(CASE WHEN status <> 'ARCHIVED' THEN 1 ELSE 0 END) AS activeSessions,
                SUM(CASE WHEN status = 'ARCHIVED' THEN 1 ELSE 0 END) AS archivedSessions,
                MAX(updated_at) AS lastActiveAt
         FROM \`session\`
         WHERE ${localScope}
         GROUP BY workspace
       ) agg
       JOIN (
         SELECT workspace, target_device_id, target_device_name, platform, shell_path, os_version, is_git
         FROM (
           SELECT workspace, target_device_id, target_device_name, platform, shell_path, os_version, is_git,
                  ROW_NUMBER() OVER (
                    PARTITION BY workspace
                    ORDER BY (target_device_id IS NULL) ASC, updated_at DESC, id DESC
                  ) AS rn
           FROM \`session\`
           WHERE ${localScope}
         ) t
         WHERE t.rn = 1
       ) rep ON rep.workspace = agg.workspace
       ORDER BY agg.lastActiveAt DESC, agg.workspace ASC`,
      [userId, userId],
    );
  }

  /**
   * 按目标设备聚合 LOCAL 主会话工作区（技术方案 2026-12-23 §4.3）。
   * 口径对齐 listLocalWorkspaceSummaries，但过滤 target_device_id = deviceId，
   * 同路径落在其他设备上的会话不计入。未绑定设备的历史工作区不进入任何设备列表。
   */
  async listLocalWorkspaceSummariesByDevice(userId: number, deviceId: string): Promise<LocalWorkspaceSummaryRow[]> {
    const localScope = `user_id = ? AND execution_mode = 'LOCAL' AND session_type = 'NORMAL'
         AND workspace IS NOT NULL AND workspace <> '' AND deleted = 0
         AND source NOT IN ('embed', 'signal')
         AND target_device_id = ?`;
    return this.db.query<LocalWorkspaceSummaryRow>(
      `SELECT agg.workspace,
              agg.sessionCount,
              agg.activeSessions,
              agg.archivedSessions,
              agg.lastActiveAt,
              rep.target_device_id AS targetDeviceId,
              rep.target_device_name AS targetDeviceName,
              rep.platform AS platform,
              rep.shell_path AS shellPath,
              rep.os_version AS osVersion,
              rep.is_git AS isGit
       FROM (
         SELECT workspace,
                COUNT(*) AS sessionCount,
                SUM(CASE WHEN status <> 'ARCHIVED' THEN 1 ELSE 0 END) AS activeSessions,
                SUM(CASE WHEN status = 'ARCHIVED' THEN 1 ELSE 0 END) AS archivedSessions,
                MAX(updated_at) AS lastActiveAt
         FROM \`session\`
         WHERE ${localScope}
         GROUP BY workspace
       ) agg
       JOIN (
         SELECT workspace, target_device_id, target_device_name, platform, shell_path, os_version, is_git
         FROM (
           SELECT workspace, target_device_id, target_device_name, platform, shell_path, os_version, is_git,
                  ROW_NUMBER() OVER (
                    PARTITION BY workspace
                    ORDER BY updated_at DESC, id DESC
                  ) AS rn
           FROM \`session\`
           WHERE ${localScope}
         ) t
         WHERE t.rn = 1
       ) rep ON rep.workspace = agg.workspace
       ORDER BY agg.lastActiveAt DESC, agg.workspace ASC`,
      [userId, deviceId, userId, deviceId],
    );
  }

  /**
   * 用户在指定工作区（精确或前缀命中）是否已有未删除会话（技术方案 2026-11-02）：
   * 群聊通道工作区的「参与」判定——本人有会话（含归档）落在该目录才算受管，
   * 未参与的群目录不出现在总览、也不能作为自建会话的工作区。
   */
  async existsSessionUnderWorkspace(userId: number, path: string): Promise<boolean> {
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM \`session\`
       WHERE user_id = ? AND deleted = 0
         AND (workspace = ? OR workspace LIKE CONCAT(?, '%') ESCAPE '\\\\')
       LIMIT 1`,
      [userId, path, escapeLike(path + sep)],
    );
    return row != null;
  }
}

/**
 * 管理端 compact 投影：列表接口不返回附件里的图片 base64（data_uri），只留 mime/path/下标，
 * 字节由 `GET /v1/admin/sessions/:id/messages/:messageId/attachments/:index` 按需取。
 *
 * 一条 1800×1200 截图约 350–500KB，5 轮对话能撑到 13MB；投影后同样一页约 0.6MB。
 * 这里只选 toMessageVO 需要的列 —— message 新增列且管理端或用户端要展示时，必须同步补进来。
 * 用户端历史消息也走 compactMedia，漏掉 sender_user_id 会让共享会话读不到发送人。
 * JSON_REMOVE 只处理前 5 个附件（实际几乎都是 1 个），其余由 compactMetadata 在 JS 侧兜底。
 */
const COMPACT_MESSAGE_COLUMNS = `id, session_id, sender_user_id, role, content, thinking_content, tool_call_id, tool_calls,
  token_count, model_id, source_session_id, created_at, updated_at,
  CASE WHEN metadata IS NULL THEN NULL ELSE JSON_REMOVE(metadata,
    '$.attachments[0].data_uri', '$.attachments[1].data_uri', '$.attachments[2].data_uri',
    '$.attachments[3].data_uri', '$.attachments[4].data_uri') END AS metadata`;

export class MessageRepository {
  constructor(private readonly db: Db) {}

  findById(id: number): Promise<Message | null> {
    return this.db.queryOne<Message>(`SELECT * FROM \`message\` WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  async insert(message: Message): Promise<number> {
    const id = await this.db.insert('message', {
      sessionId: message.sessionId,
      senderUserId: message.senderUserId ?? null,
      role: message.role,
      content: message.content,
      thinkingContent: message.thinkingContent,
      toolCallId: message.toolCallId,
      toolCalls: message.toolCalls,
      tokenCount: message.tokenCount ?? 0,
      modelId: message.modelId,
      metadata: message.metadata,
      sourceSessionId: message.sourceSessionId,
      deleted: 0,
    });
    message.id = id;
    return id;
  }

  async updateById(message: Message): Promise<void> {
    if (message.id == null) {
      return;
    }
    await this.db.updateById('message', message.id, {
      content: message.content,
      thinkingContent: message.thinkingContent,
      toolCallId: message.toolCallId,
      toolCalls: message.toolCalls,
      tokenCount: message.tokenCount,
      modelId: message.modelId,
      metadata: message.metadata,
      updatedAt: message.updatedAt,
    });
  }

  /** 两段式落库·事务②回写：只改 toolCalls JSON（带 summary 的最终副本），不动 id/时间。 */
  async updateToolCallsById(sessionId: number, messageId: number, toolCallsJson: string): Promise<void> {
    await this.db.execute(
      'UPDATE `message` SET `tool_calls` = ? WHERE `id` = ? AND `session_id` = ? AND `deleted` = 0',
      [toolCallsJson, messageId, sessionId],
    );
  }

  /** 事务②幂等 upsert 的 UPDATE 分支：覆盖占位/残留 TOOL 行的 content 与 metadata。 */
  async updateToolResultById(messageId: number, content: string, metadataJson: string | null): Promise<void> {
    await this.db.updateById('message', messageId, {
      content,
      metadata: metadataJson,
      updatedAt: nowSql(),
    });
  }

  /** 排序走 idx_message_session_deleted_created_id (session_id, deleted, created_at, id)，不再 filesort。 */
  listBySession(sessionId: number): Promise<Message[]> {
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} ORDER BY created_at ASC, id ASC`,
      [sessionId],
    );
  }

  selectMessagesAfterId(sessionId: number, afterMessageId: number): Promise<Message[]> {
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id > ? ORDER BY id ASC`,
      [sessionId, afterMessageId],
    );
  }

  /**
   * 最近若干条现存消息（按 id 升序返回，仅取尾部占位清理需要的轻列）。
   * 给 cleanupIncompleteTail 用：只修尾部不完整工具输出，不再 listBySession 全量加载
   * （长期单会话数万条时每次取消/失败都要读整个会话）；倒序 LIMIT 走 idx_message_session_deleted_id。
   */
  async selectRecentMessagesForTailCleanup(
    sessionId: number,
    limit: number,
  ): Promise<Array<Pick<Message, 'id' | 'role' | 'toolCalls' | 'toolCallId'>>> {
    const capped = Math.max(1, Math.min(limit, 1000));
    const rows = await this.db.query<Pick<Message, 'id' | 'role' | 'toolCalls' | 'toolCallId'>>(
      `SELECT id, role, tool_calls, tool_call_id FROM \`message\` WHERE session_id = ? AND ${notDeleted()}
        ORDER BY id DESC LIMIT ?`,
      [sessionId, capped],
    );
    return rows.reverse();
  }

  /**
   * 取会话内截止到指定消息的全部内容（fork 预览口径：切点即被点击那一轮的助手最终回复 id，
   * 含边界）。不传 cutMessageId 时等价于 listBySession。
   */
  selectThroughMessage(sessionId: number, cutMessageId: number | null): Promise<Message[]> {
    if (cutMessageId == null) return this.listBySession(sessionId);
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id <= ? ORDER BY created_at ASC, id ASC`,
      [sessionId, cutMessageId],
    );
  }

  /**
   * 轮次分页的「用户消息起点」，上界含切点。
   * 与 selectUserStarts 的区别只在边界：切点是那一轮的助手最终回复，该轮的用户消息 id 必然
   * 小于它；用 selectUserStarts 的排他边界（beforeId）会把那一整轮漏掉，预览就看不见来源轮次。
   * beforeMessageId 用于向上翻页，与 selectUserStarts 同义。
   */
  selectUserStartsThrough(
    sessionId: number,
    cutMessageId: number,
    beforeMessageId: number | null,
    limit: number,
  ): Promise<Message[]> {
    if (beforeMessageId != null) {
      return this.db.query<Message>(
        `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'USER'
          AND id <= ? AND id < ? ORDER BY id DESC LIMIT ?`,
        [sessionId, cutMessageId, beforeMessageId, limit],
      );
    }
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'USER' AND id <= ? ORDER BY id DESC LIMIT ?`,
      [sessionId, cutMessageId, limit],
    );
  }

  /**
   * 页内助手声明了工具调用、但对应 TOOL 行的 id 落在页外（补写占位追加到当时的末尾）时，
   * 按 tool_call_id 把这些行取回来，交给归一化贴回助手后面。maxMessageId 用于分享水位 / 分叉切点。
   * compactMedia：与 selectRange 同款的管理端紧凑投影——补抓的 TOOL 行常带截图附件，
   * 走 `SELECT *` 会把 base64 data_uri 带回响应，抵消 compact 列表的体积优化。
   */
  selectToolMessagesByCallIds(
    sessionId: number,
    toolCallIds: string[],
    maxMessageId?: number | null,
    excludeSourceSessionId?: number | null,
    compactMedia = false,
  ): Promise<Message[]> {
    if (toolCallIds.length === 0) return Promise.resolve([]);
    const placeholders = toolCallIds.map(() => '?').join(', ');
    const cap = maxMessageId == null ? '' : ' AND id <= ?';
    const capParams = maxMessageId == null ? [] : [maxMessageId];
    const src = sourceExcludeSql(excludeSourceSessionId);
    const columns = compactMedia ? COMPACT_MESSAGE_COLUMNS : '*';
    return this.db.query<Message>(
      `SELECT ${columns} FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'TOOL'
        AND tool_call_id IN (${placeholders})${cap}${src.sql}
       ORDER BY id ASC`,
      [sessionId, ...toolCallIds, ...capParams, ...src.params],
    );
  }

  /** selectRange 的含切点上界版本：`id >= startId AND id <= cutMessageId`。 */
  selectRangeThrough(sessionId: number, startId: number, cutMessageId: number): Promise<Message[]> {
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id >= ? AND id <= ? ORDER BY created_at ASC, id ASC`,
      [sessionId, startId, cutMessageId],
    );
  }

  selectValidBoundaryMessage(sessionId: number, messageId: number): Promise<Message | null> {
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE id = ? AND session_id = ? AND ${notDeleted()}`,
      [messageId, sessionId],
    );
  }

  async selectMaxMessageId(sessionId: number): Promise<number> {
    const row = await this.db.queryOne<{ mx: number }>(
      `SELECT COALESCE(MAX(id), 0) AS mx FROM \`message\` WHERE session_id = ? AND ${notDeleted()}`,
      [sessionId],
    );
    return Number(row?.mx ?? 0);
  }

  /**
   * 首条用户消息判定（标题生成用）：该消息之前是否还有本会话**自己发**的用户消息。
   * 复制来的消息（source_session_id 非空）不算——分叉边路任务的历史用户消息全是复制来的，
   * 只有用户在边路面板发的那条才该触发命名。
   */
  async hasOwnEarlierUserMessage(sessionId: number, messageId: number): Promise<boolean> {
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM \`message\` WHERE session_id = ? AND role = 'USER' AND source_session_id IS NULL
        AND id < ? AND ${notDeleted()} LIMIT 1`,
      [sessionId, messageId],
    );
    return row != null;
  }

  /**
   * 轮次起点，严格晚于 afterId，按 id 升序。向后翻页用：多取 1 条判断后面是否还有轮次。
   */
  selectUserStartsAfter(
    sessionId: number,
    afterId: number,
    limit: number,
    maxMessageId?: number | null,
    excludeSourceSessionId?: number | null,
  ): Promise<Message[]> {
    const cap = maxMessageId == null ? '' : ' AND id <= ?';
    const capParams = maxMessageId == null ? [] : [maxMessageId];
    const src = sourceExcludeSql(excludeSourceSessionId);
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'USER' AND id > ?${cap}${src.sql} ORDER BY id ASC LIMIT ?`,
      [sessionId, afterId, ...capParams, ...src.params, limit],
    );
  }

  selectUserStarts(
    sessionId: number,
    beforeId: number | null,
    limit: number,
    maxMessageId?: number | null,
    excludeSourceSessionId?: number | null,
  ): Promise<Message[]> {
    const cap = maxMessageId == null ? '' : ' AND id <= ?';
    const capParams = maxMessageId == null ? [] : [maxMessageId];
    const src = sourceExcludeSql(excludeSourceSessionId);
    if (beforeId != null) {
      return this.db.query<Message>(
        `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'USER' AND id < ?${cap}${src.sql} ORDER BY id DESC LIMIT ?`,
        [sessionId, beforeId, ...capParams, ...src.params, limit],
      );
    }
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'USER'${cap}${src.sql} ORDER BY id DESC LIMIT ?`,
      [sessionId, ...capParams, ...src.params, limit],
    );
  }

  /**
   * 会话全部现存用户消息的时钟戳（定时任务 run 窗口汇总等辅助路径用）。
   * run 轨迹已改为按页只查锚点相邻边界（selectFirstUserStamp / selectNextUserStamp），
   * 不再调用本方法，避免长会话每次翻页都拉全量用户消息时间戳。
   */
  selectUserStamps(sessionId: number): Promise<Array<Pick<Message, 'id' | 'createdAt' | 'updatedAt'>>> {
    return this.db.query<Pick<Message, 'id' | 'createdAt' | 'updatedAt'>>(
      `SELECT id, created_at, updated_at FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'USER' ORDER BY id ASC`,
      [sessionId],
    );
  }

  /** 严格晚于 afterId 的下一条现存用户消息时钟戳（本页最上方 run 的时间窗上界）。 */
  selectNextUserStamp(
    sessionId: number,
    afterId: number,
  ): Promise<Pick<Message, 'id' | 'createdAt'> | null> {
    return this.db.queryOne<Pick<Message, 'id' | 'createdAt'>>(
      `SELECT id, created_at AS createdAt FROM \`message\`
       WHERE session_id = ? AND ${notDeleted()} AND role = 'USER' AND id > ? ORDER BY id ASC LIMIT 1`,
      [sessionId, afterId],
    );
  }

  /**
   * 全会话现存助手消息声明的工具调用（run 轨迹用）：工具活动是异步落库的，created_at
   * 可能晚到下一条用户消息之后，落进下一个 run 的时间窗。归属要以 tool_call_id 对准的
   * 消息为准，本页对不上时靠它判断该活动归属的 run 是否在本页，不能按时间窗改挂。
   *
   * created_at 一并带出：记录详情抽屉的「本轮工具」清单按 llm_call 时间窗归属
   * （技术方案 2026-10-22-run-trace-deep-dive §5.3），没有时钟就退化成全会话清单。
   *
   * `lowerCreatedAtInclusive` / `upperCreatedAtExclusive`（`llm_call.created_at` 原样字符串）：
   * 下界取本轮调用的结束时刻——本轮助手消息在工具跑完后才落库，必然晚于该时刻；上一轮
   * 助手消息则必然早于本轮调用开始，因此不会混入。上界取下一轮 agent 调用的结束时刻，
   * 排除下一轮助手消息。窗口下推 SQL，避免抽屉每次点开都全量 JSON.parse 会话消息。
   * 任一侧传 null 表示该侧开放；record 详情抽屉按窗口传入。run 轨迹的跨页归属判定
   * 已改为只匹配候选 tool_call_id（selectDeclaredToolCallIds），不再全量扫描本列表。
   * DATETIME(3) 的字典序与时间序一致，可直接比。
   */
  selectAssistantToolCalls(
    sessionId: number,
    upperCreatedAtExclusive?: string | null,
    lowerCreatedAtInclusive?: string | null,
  ): Promise<Array<Pick<Message, 'id' | 'createdAt' | 'toolCalls'>>> {
    const upper = upperCreatedAtExclusive ?? null;
    const lower = lowerCreatedAtInclusive ?? null;
    const conditions: string[] = [];
    const params: unknown[] = [sessionId];
    if (lower != null) {
      conditions.push('created_at >= ?');
      params.push(lower);
    }
    if (upper != null) {
      conditions.push('created_at < ?');
      params.push(upper);
    }
    const where = conditions.length === 0 ? '' : ` AND ${conditions.join(' AND ')}`;
    return this.db.query<Pick<Message, 'id' | 'createdAt' | 'toolCalls'>>(
      `SELECT id, created_at AS createdAt, tool_calls AS toolCalls FROM \`message\`
       WHERE session_id = ? AND ${notDeleted()} AND role = 'ASSISTANT' AND tool_calls IS NOT NULL${where} ORDER BY id ASC`,
      params,
    );
  }

  /**
   * run 轨迹跨页守卫：给定的 tool_call_id 里，哪些被本会话现存助手消息声明过。
   * 只对候选活动里对不上本页消息的 id 精确匹配，DB 内展开 JSON 后仅返回命中的 id，
   * 不再把全会话助手消息的 tool_calls JSON 全量拉回 Node 解析。
   */
  async selectDeclaredToolCallIds(sessionId: number, toolCallIds: string[]): Promise<string[]> {
    if (toolCallIds.length === 0) return [];
    const rows = await this.db.query<{ id: string }>(
      `SELECT DISTINCT jt.id AS id
       FROM \`message\` m
       JOIN JSON_TABLE(m.tool_calls, '$[*]' COLUMNS (id VARCHAR(255) PATH '$.id')) jt
       JOIN JSON_TABLE(CAST(? AS JSON), '$[*]' COLUMNS (call_id VARCHAR(255) PATH '$')) wanted
         ON wanted.call_id = jt.id
       WHERE m.session_id = ? AND ${notDeleted()} AND m.role = 'ASSISTANT' AND m.tool_calls IS NOT NULL`,
      [JSON.stringify(toolCallIds), sessionId],
    );
    return rows.map((row) => row.id);
  }

  /**
   * 按 tool_call_id 反查声明该调用的助手消息（运行轨迹记录详情下钻用）。
   * `tool_calls` 是 MySQL JSON 列：取出来是 `"id": "call_x"`（冒号后有空格），
   * 不能按紧凑 JSON 的 `"id":"call_x"` 做 LIKE；用 JSON_CONTAINS 精确匹配对象，
   * 既不依赖 JSON 文本格式，也不受 LIKE 通配符影响。
   * 单次点开抽屉才查，session_id 过滤后行数可控；同 id 多条时取最早一条。
   *
   * 排序必须用 created_at, id 而不是 id：JSON_CONTAINS 走不了索引，`ORDER BY id ... LIMIT 1`
   * 会让优化器为免排序改倒序扫 PRIMARY（message 百万行级时实测扫 177 万行/十余秒）；
   * `created_at, id` 与 idx_message_session_deleted_role_created（session_id, deleted, role,
   * created_at；InnoDB 末尾隐含主键 id）同序，只扫本会话的 ASSISTANT 行即可提前结束。
   */
  selectAssistantByToolCallId(sessionId: number, toolCallId: string): Promise<Message | null> {
    if (toolCallId === '') return Promise.resolve(null);
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'ASSISTANT'
        AND JSON_CONTAINS(tool_calls, JSON_OBJECT('id', ?)) ORDER BY created_at ASC, id ASC LIMIT 1`,
      [sessionId, toolCallId],
    );
  }

  /**
   * 按 tool_call_id 取 TOOL 行（运行轨迹记录详情下钻用）。
   * 与 selectToolMessagesByCallIds 的区别：单条精确取，不带消息 id 上界。
   *
   * 走 idx_message_session_deleted_role_toolcall（session_id, deleted, role, tool_call_id；
   * 末尾隐含主键 id），等值前缀全部命中后 `ORDER BY id` 直接按索引顺序取首条，不再全表扫。
   */
  selectToolMessageByCallId(sessionId: number, toolCallId: string): Promise<Message | null> {
    if (toolCallId === '') return Promise.resolve(null);
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'TOOL'
        AND tool_call_id = ? ORDER BY id ASC LIMIT 1`,
      [sessionId, toolCallId],
    );
  }

  /**
   * 窗口内的助手消息，含正文与思考（轮次抽屉「回复」tab 用，技术方案
   * 2026-10-25-run-trace-content-and-prompt §5.3）。窗口语义与 selectAssistantToolCalls
   * 完全一致：下界含同刻（本轮助手消息在工具跑完后落库，必然晚于本轮 llm_call 结束
   * 时刻），上界排他（下一轮 agent 调用的结束时刻）；任一侧 null 表示该侧开放
   * （最后一轮 / 时钟缺失由调用方决定传法）。id 升序，通常一条，重试 / 补发可能多条。
   */
  selectAssistantMessagesBetween(
    sessionId: number,
    lowerCreatedAtInclusive: string | null,
    upperCreatedAtExclusive: string | null,
  ): Promise<Array<Pick<Message, 'id' | 'content' | 'thinkingContent' | 'tokenCount' | 'createdAt'>>> {
    const conditions: string[] = [];
    const params: unknown[] = [sessionId];
    if (lowerCreatedAtInclusive != null) {
      conditions.push('created_at >= ?');
      params.push(lowerCreatedAtInclusive);
    }
    if (upperCreatedAtExclusive != null) {
      conditions.push('created_at < ?');
      params.push(upperCreatedAtExclusive);
    }
    const where = conditions.length === 0 ? '' : ` AND ${conditions.join(' AND ')}`;
    return this.db.query<Pick<Message, 'id' | 'content' | 'thinkingContent' | 'tokenCount' | 'createdAt'>>(
      `SELECT id, content, thinking_content AS thinkingContent, token_count AS tokenCount, created_at AS createdAt
       FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'ASSISTANT'${where} ORDER BY id ASC`,
      params,
    );
  }

  /** 按 id 取单条消息（用户消息抽屉用，技术方案 2026-10-25 §5.3）：会话内主键直查，跨会话查不到即空。 */
  selectMessageById(sessionId: number, messageId: number): Promise<Message | null> {
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id = ? LIMIT 1`,
      [sessionId, messageId],
    );
  }

  selectRange(
    sessionId: number,
    startId: number,
    beforeId: number | null,
    maxMessageId?: number | null,
    excludeSourceSessionId?: number | null,
    compactMedia = false,
  ): Promise<Message[]> {
    const cap = maxMessageId == null ? '' : ' AND id <= ?';
    const capParams = maxMessageId == null ? [] : [maxMessageId];
    const src = sourceExcludeSql(excludeSourceSessionId);
    const columns = compactMedia ? COMPACT_MESSAGE_COLUMNS : '*';
    if (beforeId != null) {
      return this.db.query<Message>(
        `SELECT ${columns} FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id >= ? AND id < ?${cap}${src.sql} ORDER BY created_at ASC, id ASC`,
        [sessionId, startId, beforeId, ...capParams, ...src.params],
      );
    }
    return this.db.query<Message>(
      `SELECT ${columns} FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id >= ?${cap}${src.sql} ORDER BY created_at ASC, id ASC`,
      [sessionId, startId, ...capParams, ...src.params],
    );
  }

  async logicalDeleteById(id: number): Promise<void> {
    await this.db.execute(`UPDATE \`message\` SET deleted = 1 WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  /** 限会话范围的按 id 逻辑删除：id 落在其他会话时不误删（微信入站消息被取代时回滚用）。 */
  async logicalDeleteByIdInSession(sessionId: number, id: number): Promise<void> {
    await this.db.execute(
      `UPDATE \`message\` SET deleted = 1 WHERE id = ? AND session_id = ? AND ${notDeleted()}`,
      [id, sessionId],
    );
  }

  deleteById(id: number): Promise<void> {
    return this.logicalDeleteById(id);
  }

  async logicalDeleteBySession(sessionId: number): Promise<void> {
    await this.db.execute(`UPDATE \`message\` SET deleted = 1 WHERE session_id = ? AND ${notDeleted()}`, [sessionId]);
  }

  async logicalDeleteAfter(sessionId: number, messageId: number): Promise<void> {
    await this.db.execute(
      `UPDATE \`message\` SET deleted = 1 WHERE session_id = ? AND id > ? AND ${notDeleted()}`,
      [sessionId, messageId],
    );
  }

  selectLast(sessionId: number): Promise<Message | null> {
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND ${notDeleted()} ORDER BY id DESC LIMIT 1`,
      [sessionId],
    );
  }

  /** 按 id 单调序取最后一条用户消息，不受 created_at 时钟偏移影响。 */
  selectLastUserMessage(sessionId: number): Promise<Message | null> {
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} ORDER BY id DESC LIMIT 1`,
      [sessionId],
    );
  }

  /**
   * 最后一条 assistant 消息 id（2026-11-30 播报锚点）：按 id 单调序，没有则 null。
   * 不能直接用 MAX(id)——工具轮落库顺序是先 ASSISTANT 后各 TOOL（persistToolRound），
   * MAX(id) 永远是最后一条工具消息；而桌面端历史把 TOOL 消息合并进 assistant 消息，
   * 工具消息 id 在消息列表里不存在，按它做锚点内联渲染会静默失效。
   */
  async selectLastAssistantMessageId(sessionId: number): Promise<number | null> {
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM \`message\` WHERE session_id = ? AND role = 'ASSISTANT' AND ${notDeleted()} ORDER BY id DESC LIMIT 1`,
      [sessionId],
    );
    return row?.id != null ? Number(row.id) : null;
  }

  /**
   * 按 id 倒序取最近 N 条用户消息（可传 beforeId 游标继续向前取更早的一批）。
   * 「真实用户消息」判定（排除压缩摘要与 `<system-notice>` 注入）含内容前缀规则，
   * 由调用方在内存过滤后决定是否继续向前扫描。
   */
  selectRecentUserMessages(sessionId: number, limit: number, beforeId: number | null = null): Promise<Message[]> {
    if (beforeId != null) {
      return this.db.query<Message>(
        `SELECT * FROM \`message\` WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} AND id < ? ORDER BY id DESC LIMIT ?`,
        [sessionId, beforeId, limit],
      );
    }
    return this.db.query<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} ORDER BY id DESC LIMIT ?`,
      [sessionId, limit],
    );
  }

  /**
   * 会话首条（id 最小）现存用户消息的时钟戳（技术方案 2026-10-12 §4）：系统提示 current-date
   * 节的日期锚点。首条被软删后下一轮自动切到下一条，无需持久化锚点。
   */
  selectFirstUserStamp(sessionId: number): Promise<Pick<Message, 'id' | 'createdAt'> | null> {
    return this.db.queryOne<Pick<Message, 'id' | 'createdAt'>>(
      `SELECT id, created_at AS createdAt FROM \`message\`
       WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} ORDER BY id ASC LIMIT 1`,
      [sessionId],
    );
  }

  /**
   * beforeId 之前最近的一条现存用户消息时钟戳（跨天提示用）：用户消息正文前的
   * `<date-change>` 标签要与「上一条用户消息」的日期比较。返回 null 表示 beforeId
   * 之前没有现存用户消息（压缩边界跨过全部用户消息时即此态）。
   */
  selectPreviousUserStamp(sessionId: number, beforeId: number): Promise<Pick<Message, 'id' | 'createdAt'> | null> {
    return this.db.queryOne<Pick<Message, 'id' | 'createdAt'>>(
      `SELECT id, created_at AS createdAt FROM \`message\`
       WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} AND id < ? ORDER BY id DESC LIMIT 1`,
      [sessionId, beforeId],
    );
  }

  /** 最后一条 role=ASSISTANT 且正文非空的消息（记忆抽取输入，技术方案 5.6 D8）。 */
  selectLastAssistantMessage(sessionId: number): Promise<Message | null> {
    return this.db.queryOne<Message>(
      `SELECT * FROM \`message\` WHERE session_id = ? AND role = 'ASSISTANT'
         AND content IS NOT NULL AND content <> '' AND ${notDeleted()}
       ORDER BY id DESC LIMIT 1`,
      [sessionId],
    );
  }

  /**
   * 最近一条 ASSISTANT 消息（仅 id + 正文，单条）：渠道终态回复/卡片只要最后一条回复时用它，
   * 不要 listBySession 全量加载长会话（3 万条会话 ≈ 100MB、秒级）。
   *
   * 排序必须用 created_at, id 而不是 id：与 idx_message_session_deleted_role_created
   * (session_id, deleted, role, created_at；InnoDB 末尾隐含主键 id) 同序倒扫，取到第一条即停；
   * `ORDER BY id DESC LIMIT 1` 会被优化器改成倒扫 PRIMARY，跨会话扫全表直到命中。
   * 口径与 channelAssistantReply 一致：取最后一条 ASSISTANT，不看正文是否为空。
   */
  selectLatestAssistantMessage(sessionId: number): Promise<Pick<Message, 'id' | 'content'> | null> {
    return this.db.queryOne<Pick<Message, 'id' | 'content'>>(
      `SELECT id, content FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'ASSISTANT'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      [sessionId],
    );
  }

  /** 最近若干条 ASSISTANT 消息（新→旧，仅 id + 正文）：崩溃恢复取最后一条有可见正文的回复，避免全量加载。 */
  selectLatestAssistantMessages(sessionId: number, limit: number): Promise<Array<Pick<Message, 'id' | 'content'>>> {
    const capped = Math.max(1, Math.min(limit, 100));
    return this.db.query<Pick<Message, 'id' | 'content'>>(
      `SELECT id, content FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND role = 'ASSISTANT'
         ORDER BY created_at DESC, id DESC LIMIT ?`,
      [sessionId, capped],
    );
  }

  /** 只更新 metadata 列（回复引用溯源挂 citations 用；不能走 updateById(message)——它会按全字段覆写）。 */
  updateMetadata(messageId: number, metadata: string | null): Promise<void> {
    return this.db.updateById('message', messageId, { metadata });
  }

  async deleteFromId(sessionId: number, fromId: number): Promise<void> {
    await this.db.execute(
      `UPDATE \`message\` SET deleted = 1 WHERE session_id = ? AND id >= ? AND ${notDeleted()}`,
      [sessionId, fromId],
    );
  }

  /** 管理端关键词命中片段：每会话取第一条命中消息（默认只认对话双方，ALL 含工具输出）；可按消息创建时间窗过滤。 */
  selectFirstMatchingMessages(
    sessionIds: number[],
    escapedKeyword: string,
    messageScope: MessageSearchScope = 'CONVERSATION',
    createdFrom: string | null = null,
    createdToExclusive: string | null = null,
  ): Promise<Array<{ sessionId: number; content: string | null; role: string | null }>> {
    if (sessionIds.length === 0) {
      return Promise.resolve([]);
    }
    const placeholders = sessionIds.map(() => '?').join(',');
    const windowParams: unknown[] = [];
    let windowSql = '';
    if (createdFrom != null) {
      windowSql += ' AND m.created_at >= ?';
      windowParams.push(createdFrom);
    }
    if (createdToExclusive != null) {
      windowSql += ' AND m.created_at < ?';
      windowParams.push(createdToExclusive);
    }
    return this.db.query<{ sessionId: number; content: string | null; role: string | null }>(
      // 带回 role：片段只在用户消息上剥 IM 提示段落包装（session.service.ts searchSnippet）
      `SELECT /*+ MAX_EXECUTION_TIME(${ADMIN_SEARCH_SQL_TIMEOUT_MS}) */ t.sessionId AS sessionId, t.content AS content, t.role AS role
       FROM (
         SELECT m.session_id AS sessionId, m.content AS content, m.role AS role,
                ROW_NUMBER() OVER (PARTITION BY m.session_id ORDER BY m.id ASC) AS rn
         FROM message m
         WHERE m.deleted = 0${messageRoleClause(messageScope)}${windowSql}
           AND m.session_id IN (${placeholders})
           AND m.content LIKE CONCAT('%', ?, '%') ESCAPE '\\\\'
       ) t
       WHERE t.rn = 1`,
      [...windowParams, ...sessionIds, escapedKeyword],
    );
  }

  /**
   * 管理端关键词召回（单次扫描）：窗口内消息只扫一遍，返回命中会话 id。
   *
   * 替代「逐会话 EXISTS 自己的窗口内消息」：后者按 (session_id, deleted) 定位，`created_at`
   * 只是行内过滤，长会话的窗口外历史也会被读出来（实测 20.7 万行 / 406MB，窗口内只有
   * 8.8 万行 / 131MB）。改成一次 `created_at` 驱动的扫描后扫描面与时间窗一致。
   */
  async selectSessionIdsByContentLike(
    escapedKeyword: string,
    scope: MessageSearchScope,
    createdFrom: string | null,
    createdToExclusive: string | null,
    limit: number,
  ): Promise<number[]> {
    const filter = contentMatchWhere(scope, createdFrom, createdToExclusive);
    const rows = await this.db.query<{ sessionId: number }>(
      `SELECT /*+ MAX_EXECUTION_TIME(${ADMIN_SEARCH_SQL_TIMEOUT_MS}) */ DISTINCT m.session_id AS sessionId
       FROM message m
       WHERE ${filter.whereSql}
         AND m.content LIKE CONCAT('%', ?, '%') ESCAPE '\\\\'
       LIMIT ?`,
      [...filter.params, escapedKeyword, limit],
    );
    return rows.map((row) => num(row.sessionId));
  }

  async selectRoundStartForMessage(sessionId: number, messageId: number): Promise<number | null> {
    const row = await this.db.queryOne<{ id: number | null }>(
      `SELECT MAX(id) AS id FROM \`message\`
       WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} AND id <= ?`,
      [sessionId, messageId],
    );
    return row?.id == null ? null : num(row.id);
  }

  async selectNextUserMessageId(sessionId: number, afterId: number): Promise<number | null> {
    const row = await this.db.queryOne<{ id: number | null }>(
      `SELECT MIN(id) AS id FROM \`message\`
       WHERE session_id = ? AND role = 'USER' AND ${notDeleted()} AND id > ?`,
      [sessionId, afterId],
    );
    return row?.id == null ? null : num(row.id);
  }

  async hasMessageBefore(sessionId: number, messageId: number): Promise<boolean> {
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM \`message\` WHERE session_id = ? AND ${notDeleted()} AND id < ? LIMIT 1`,
      [sessionId, messageId],
    );
    return row != null;
  }

  /**
   * 页内会话的命中示例：每个会话一条独立子查询，最多取最近 2 条 USER 消息。
   * UNION 的每一支都带 LIMIT，避免窗口函数先物化全部命中；正文截断到 8192 字符。
   */
  async selectUserSearchHits(
    sessionIds: number[],
    escapedKeyword: string,
    createdFrom: string,
    createdToExclusive: string,
    timeoutMs: number = DEFAULT_SESSION_SEARCH_LIMITS.timeoutMs,
  ): Promise<MessageSearchHitRow[]> {
    if (sessionIds.length === 0) return [];
    const branchSql = `SELECT
         m.session_id AS sessionId, m.id AS messageId, m.role AS role,
         LEFT(m.content, ${USER_SEARCH_CONTENT_PREFIX_CHARS}) AS content,
         m.created_at AS createdAt
       FROM message m
       WHERE m.session_id = ?
         AND m.deleted = 0
         AND m.role = 'USER'
         AND m.created_at >= ? AND m.created_at < ?
         AND m.content LIKE CONCAT('%', ?, '%') ESCAPE '\\\\'
       ORDER BY m.id DESC
       LIMIT ${USER_SEARCH_HITS_PER_SESSION}`;
    const params: unknown[] = [];
    for (const sessionId of sessionIds) params.push(sessionId, createdFrom, createdToExclusive, escapedKeyword);
    const rows = await this.db.query<MessageSearchHitRow>(
      `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ sessionId, messageId, role, content, createdAt
       FROM (${sessionIds.map(() => `(${branchSql})`).join(' UNION ALL ')}) t
       ORDER BY t.sessionId, t.messageId DESC`,
      params,
    );
    return rows.map(normalizeHitRow);
  }

  /**
   * 列表副标题：每个会话取 id 最大的一条用户消息（正文前缀、时间、是否分叉复制）。
   * 按会话各自 LIMIT 1，走 (session_id, deleted, id)，避免窗口函数扫完长会话。
   * 边路任务是否「自己发过言」由调用方看 source_session_id：分叉复制在自己的用户消息之前插入，
   * 最近一条仍是复制品就说明这条边路还没有自己的用户消息，不必再往前扫。
   */
  async selectLatestUserMessagePreviews(sessionIds: number[]): Promise<LatestUserMessagePreviewRow[]> {
    const unique = [...new Set(sessionIds.filter((id) => Number.isInteger(id) && id > 0))];
    if (unique.length === 0) return [];
    const out: LatestUserMessagePreviewRow[] = [];
    const chunkSize = 40;
    const branchSql = `SELECT m.session_id AS sessionId, m.id AS messageId, LEFT(m.content, 1024) AS content,
         m.created_at AS createdAt, m.source_session_id AS sourceSessionId
       FROM message m
       WHERE m.session_id = ? AND ${notDeleted('m')} AND m.role = 'USER'
       ORDER BY m.id DESC
       LIMIT 1`;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const chunk = unique.slice(i, i + chunkSize);
      const rows = await this.db.query<LatestUserMessagePreviewRow>(
        `SELECT sessionId, messageId, content, createdAt, sourceSessionId
         FROM (${chunk.map(() => `(${branchSql})`).join(' UNION ALL ')}) t`,
        chunk,
      );
      out.push(...rows.map(normalizePreviewRow));
    }
    return out;
  }
}

export interface LatestUserMessagePreviewRow {
  sessionId: number;
  messageId: number;
  content: string | null;
  createdAt: string | null;
  /** 分叉复制来的消息指向来源会话；用户自己发的为 null。 */
  sourceSessionId: number | null;
}

function normalizePreviewRow(row: LatestUserMessagePreviewRow): LatestUserMessagePreviewRow {
  const source = row.sourceSessionId as unknown;
  return {
    sessionId: num(row.sessionId),
    messageId: num(row.messageId),
    content: row.content ?? null,
    createdAt: row.createdAt ?? null,
    sourceSessionId: source == null || source === '' ? null : num(source),
  };
}

/** 管理端关键词召回的消息过滤条件：软删 + 角色口径 + 创建时间窗（窗口可单边/不限）。 */
function contentMatchWhere(
  scope: MessageSearchScope,
  createdFrom: string | null,
  createdToExclusive: string | null,
): { whereSql: string; params: unknown[] } {
  let whereSql = `m.deleted = 0${messageRoleClause(scope)}`;
  const params: unknown[] = [];
  if (createdFrom != null) {
    whereSql += ' AND m.created_at >= ?';
    params.push(createdFrom);
  }
  if (createdToExclusive != null) {
    whereSql += ' AND m.created_at < ?';
    params.push(createdToExclusive);
  }
  return { whereSql, params };
}

/**
 * 用户搜索的正文命中条件（不含前导 AND）：软删 + 只看 USER + 可选创建时间窗 + 字面量 LIKE。
 * 候选会话与列表过滤共用，保证两条路径的「命中」是同一个定义。
 */
function userContentMatchSql(input: {
  escapedKeyword: string;
  createdFrom: string | null;
  createdToExclusive: string | null;
}): { whereSql: string; params: unknown[] } {
  let whereSql = "m.deleted = 0 AND m.role = 'USER'";
  const params: unknown[] = [];
  if (input.createdFrom != null) {
    whereSql += ' AND m.created_at >= ?';
    params.push(input.createdFrom);
  }
  if (input.createdToExclusive != null) {
    whereSql += ' AND m.created_at < ?';
    params.push(input.createdToExclusive);
  }
  whereSql += " AND m.content LIKE CONCAT('%', ?, '%') ESCAPE '\\\\'";
  params.push(input.escapedKeyword);
  return { whereSql, params };
}

function normalizeHitRow(row: MessageSearchHitRow): MessageSearchHitRow {
  return {
    sessionId: num(row.sessionId),
    messageId: num(row.messageId),
    role: row.role,
    content: row.content,
  createdAt: row.createdAt ?? null,
};
}

export class FileChangeRepository {
  constructor(private readonly db: Db) {}

  async insert(change: FileChange): Promise<number> {
    const id = await this.db.insert('message_file_change', {
      messageId: change.messageId,
      sessionId: change.sessionId,
      filePath: change.filePath ?? (change as { path?: string }).path,
      changeType: change.changeType ?? (change as { type?: string }).type,
      linesAdded: change.linesAdded,
      linesDeleted: change.linesDeleted,
      diffMode: change.diffMode,
      beforeContent: change.beforeContent,
      afterContent: change.afterContent,
      patchContent: change.patchContent,
      patchTruncated: change.patchTruncated == null ? null : change.patchTruncated ? 1 : 0,
      diffUnavailableReason: change.diffUnavailableReason,
    });
    change.id = id;
    return id;
  }

  selectByMessageAndPath(messageId: number, path: string): Promise<FileChange | null> {
    return this.db.queryOne<FileChange>(
      `SELECT * FROM message_file_change WHERE message_id = ? AND file_path = ? LIMIT 1`,
      [messageId, path],
    );
  }

  async updateById(id: number, data: Partial<FileChange>): Promise<void> {
    await this.db.updateById('message_file_change', id, data as Record<string, unknown>);
  }

  listBySession(sessionId: number): Promise<FileChange[]> {
    return this.db.query<FileChange>(
      `SELECT * FROM message_file_change WHERE session_id = ? ORDER BY id ASC`,
      [sessionId],
    );
  }

  listByMessageIds(sessionId: number, messageIds: number[]): Promise<FileChange[]> {
    if (messageIds.length === 0) {
      return Promise.resolve([]);
    }
    const placeholders = messageIds.map(() => '?').join(',');
    return this.db.query<FileChange>(
      `SELECT * FROM message_file_change WHERE session_id = ? AND message_id IN (${placeholders}) ORDER BY id ASC`,
      [sessionId, ...messageIds],
    );
  }

  /**
   * 管理端聊天记录只展示路径和行数。diff 正文是 MEDIUMTEXT，SELECT * 会把整段快照从磁盘读出来。
   */
  listSummaryBySession(sessionId: number, excludeSourceSessionId?: number | null): Promise<FileChange[]> {
    const src = sourceExcludeSql(excludeSourceSessionId, 'm');
    return this.db.query<FileChange>(
      `SELECT fc.id, fc.message_id, fc.session_id, fc.file_path, fc.change_type, fc.lines_added, fc.lines_deleted
       FROM message_file_change fc
       INNER JOIN \`message\` m ON m.id = fc.message_id AND ${notDeleted('m')}
       WHERE fc.session_id = ?${src.sql}
       ORDER BY fc.id ASC`,
      [sessionId, ...src.params],
    );
  }

  listSummaryByMessageIds(sessionId: number, messageIds: number[]): Promise<FileChange[]> {
    if (messageIds.length === 0) {
      return Promise.resolve([]);
    }
    const placeholders = messageIds.map(() => '?').join(',');
    return this.db.query<FileChange>(
      `SELECT id, message_id, session_id, file_path, change_type, lines_added, lines_deleted
       FROM message_file_change
       WHERE session_id = ? AND message_id IN (${placeholders})
       ORDER BY id ASC`,
      [sessionId, ...messageIds],
    );
  }

  /**
   * 历史消息摘要模式（2026-12-23 慢查询优化）：只读元数据 + 判定 diff 是否可打开的轻量列，
   * 不碰三个 MEDIUMTEXT。与管理端 compact / 分享页共用的 listSummaryByMessageIds 保持独立，
   * 避免给那两处响应追加字段。
   */
  listVoSummaryByMessageIds(sessionId: number, messageIds: number[]): Promise<FileChange[]> {
    if (messageIds.length === 0) {
      return Promise.resolve([]);
    }
    const placeholders = messageIds.map(() => '?').join(',');
    return this.db.query<FileChange>(
      `SELECT id, message_id, session_id, file_path, change_type, lines_added, lines_deleted,
              diff_mode, patch_truncated, diff_unavailable_reason
       FROM message_file_change
       WHERE session_id = ? AND message_id IN (${placeholders})
       ORDER BY id ASC`,
      [sessionId, ...messageIds],
    );
  }

  /** 按变更记录 id 取完整 diff（含 MEDIUMTEXT），限定在 session_id 内，跨会话 / 不存在的 id 自然缺项。 */
  listByIds(sessionId: number, ids: number[]): Promise<FileChange[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    const placeholders = ids.map(() => '?').join(',');
    return this.db.query<FileChange>(
      `SELECT * FROM message_file_change WHERE session_id = ? AND id IN (${placeholders}) ORDER BY id ASC`,
      [sessionId, ...ids],
    );
  }
}

/** 边路分享/导出排除从父会话 fork 复制来的行。不传时 SQL 与原来一致。 */
function sourceExcludeSql(excludeSourceSessionId?: number | null, alias?: string): { sql: string; params: number[] } {
  if (excludeSourceSessionId == null) return { sql: '', params: [] };
  const column = alias ? `${alias}.source_session_id` : 'source_session_id';
  return { sql: ` AND (${column} IS NULL OR ${column} <> ?)`, params: [excludeSourceSessionId] };
}
