import type { TerminalHostAvailability } from '@mao/contracts'
import { TERMINAL_HOST_AVAILABILITIES } from '@mao/contracts'
import { computed, ref } from 'vue'
import { api } from '../../api'
import { useDraftStore } from '../draft'
import { cloudGroupKey, formatCloudGroupLabel, sharedWorkspaceIdFromOptionValue } from '../../utils/cloud-project'
import { rememberSharedWorkspaceAvatars, resetSharedWorkspaceAvatars } from '../../utils/sharedWorkspaceAvatars'
import { rememberSharedWorkspaceName, rememberSharedWorkspaceNames, resetSharedWorkspaceNames } from '../../utils/sharedWorkspaceNames'
import { sortByFocusPriority, sessionToFocusCandidate } from '../../utils/focusSort'

function sharedWorkspaceIdFromCloudKey(cloudProjectKey?: string): number | null {
  return sharedWorkspaceIdFromOptionValue(cloudProjectKey)
}
import { clientSessionSource, isElectronClient } from '../../utils/platform'
import { useBrowserLiveStore } from '../browserLive'
import { getLocalDeviceInfo } from '../../utils/device-info'
import type { DeviceLocalWorkspaceVo, MyDevicesVo, MyLocalDeviceVo, SessionDispatchSnapshot } from '@mao/contracts'
import { normalizeId, normalizeSession, persistLastSession, LAST_SESSION_KEY, ACTIVE_PHASES, DEFAULT_GROUP_PREVIEW, DEFAULT_GROUP_PAGE_SIZE } from './types'
import type { Session, SessionEnvironmentInfo, SessionGroupMeta, CloudProject, LocalWorkspaceSummary, TaskPhase } from './types'
import { persistedContextWindow } from './context-window'
import type { ContextWindowInfo } from '../../types/chat'

/** 聚焦「已完成任务」每页条数：与第二层会话列表同页大小（服务端分页）。 */
const FOCUS_DONE_PAGE_SIZE = 20

/** 会话列表领域：实体缓存、标准/归档/聚焦投影、分组元数据、归档/删除/重命名。 */
export function createSessionListModule(ctx: {
  sessionPendingApprovals: () => { value: Map<string, number> }
  sessionPendingQuestions: () => { value: Map<string, any[]> }
  sessionContextWindow: () => { value: Map<string, ContextWindowInfo> }
  ctxSessionPhases: () => { value: Map<string, TaskPhase> }
  viewingSideTaskId: { value: number | null }
  purgeSessionRuntime: (sid: string) => void
  reconcileSideTaskPendingCounts: (parentSessionId: string, approvalCount?: number, questionCount?: number) => void
  clearSideTaskUnread: (parentSessionId: string) => void
  setCompacting: (sessionId: string, compacting: boolean) => void
  clearLlmRetry: (sessionId: string) => void
  setLlmRetry: (sessionId: string, info: any) => void
  setExecutionError: (sessionId: string, message: string) => void
  /** 是否为已知子会话（子代理 / 边路任务）：这类 id 不得被写成主会话实体。 */
  isChildSession?: (sid: string) => boolean
}) {
  const { sessionPendingApprovals: getSessionPendingApprovals, sessionPendingQuestions: getSessionPendingQuestions, sessionContextWindow: getSessionContextWindow, ctxSessionPhases: getCtxSessionPhases, viewingSideTaskId, purgeSessionRuntime, reconcileSideTaskPendingCounts, clearSideTaskUnread, setCompacting, clearLlmRetry, setLlmRetry, setExecutionError, isChildSession } = ctx

  /** 只在还没有实时水位时写入。进行中的 context_window 不被列表快照盖掉。 */
  function rememberPersistedContext(session: { id?: string | number; contextTokens?: number | null; contextManifest?: Session['contextManifest'] }) {
    const info = persistedContextWindow(session.contextTokens, session.contextManifest)
    if (!info || session.id == null) return
    const sid = String(session.id)
    if (getSessionContextWindow().value.has(sid)) return
    getSessionContextWindow().value.set(sid, info)
  }

  /**
   * 会话实体缓存（唯一真相源）。所有字段变更只进这里。
   * 各列表投影（standard/archived/focus）只存 ID 数组，组件通过 ID 读实体。
   */
  const sessionEntities = ref<Map<string, Session>>(new Map())

  /**
   * 列表过滤结果的旁路实体表：只服务过滤结果行的渲染，不进主实体表。
   * 主实体表是「updateSession 深链注入」的门槛（!existing = 从未被本地感知），
   * 过滤结果若混入会让深链注入永久失效，还会污染托盘菜单的会话遍历。
   */
  const filterEntities = ref<Map<string, Session>>(new Map())

  // 调度快照按会话独立于列表实体保存：订阅可能先到，子会话也不能凭空插入主列表。
  const dispatchBySession = ref(new Map<string, SessionDispatchSnapshot>())

  function getSessionDispatch(id: string) {
    return dispatchBySession.value.get(id)
  }

  function applySessionDispatch(id: string, snapshot: SessionDispatchSnapshot) {
    if (!snapshot || String(snapshot.sessionId) !== id || !Number.isSafeInteger(snapshot.revision)
      || snapshot.revision <= (getSessionDispatch(id)?.revision ?? -1)) return
    dispatchBySession.value.set(id, snapshot)
  }

  /** 标准模式分组视图投影：ID 顺序 = 服务端分组预览/分页追加顺序 */
  const standardSessionIds = ref<string[]>([])
  /** 已归档区投影 */
  const archivedSessionIds = ref<string[]>([])
  /** 聚焦模式投影：非已完成区（需要你处理 / 执行中 / 待查看）全量 + 已完成区已加载页。 */
  const focusSessionIds = ref<string[]>([])
  /** 收藏视图投影：收藏的 ACTIVE 主会话 id，服务端顺序（updated_at 倒序）。 */
  const favoriteSessionIds = ref<string[]>([])
  /** 聚焦「已完成任务」已从服务端加载的 id（分页游标：offset = 本数组长度）。 */
  const focusDoneIds = ref<string[]>([])
  /** 聚焦「已完成任务」服务端总数（滚动分页的 hasMore 与分组标题计数来源）。 */
  const focusDoneTotal = ref(0)
  const focusDoneHasMore = ref(false)
  const focusDoneLoading = ref(false)

  /** 兼容旧读取点：标准模式列表 = 投影 ID → 实体（只读 computed） */
  const sessions = computed<Session[]>(() =>
    standardSessionIds.value
      .map(id => sessionEntities.value.get(id))
      .filter((s): s is Session => !!s)
  )
  /** 已归档列表（只读 computed） */
  const archivedSessions = computed<Session[]>(() =>
    archivedSessionIds.value
      .map(id => sessionEntities.value.get(id))
      .filter((s): s is Session => !!s)
  )
  /** 聚焦模式列表：投影成员 + 动态优先级排序（不手动维护 ID 顺序）。
   *  实时 pending 信号（WebSocket 增量）与服务端 tree* 取并集（max），
   *  保证主会话待审批 / 待回答在事件到达的瞬间即可升到优先级 0（无需等列表刷新）。 */
  const focusedSessions = computed<Session[]>(() => {
    const realtimeApproval = getSessionPendingApprovals().value
    const realtimeQuestions = getSessionPendingQuestions().value
    return sortByFocusPriority(
      focusSessionIds.value
        .map(id => sessionEntities.value.get(id))
        .filter((s): s is Session => !!s)
        .map(s => ({
          ...sessionToFocusCandidate(s),
          pendingApprovalCount: Math.max(
            s.treePendingApprovalCount ?? s.pendingApprovalCount ?? 0,
            realtimeApproval.get(String(s.id)) ?? 0
          ),
          pendingQuestionCount: Math.max(
            s.treePendingQuestionCount ?? s.pendingQuestionCount ?? 0,
            realtimeQuestions.get(String(s.id))?.length ?? 0
          ),
        }))
    )
      .map(c => sessionEntities.value.get(c.id))
      .filter((s): s is Session => !!s)
  })

  /** Per-group list metadata from /sessions/groups (and load-more). */
  const groupMeta = ref<Map<string, SessionGroupMeta>>(new Map())
  /** 已归档区分组元数据（数量徽标等） */
  const archivedGroupMeta = ref<Map<string, SessionGroupMeta>>(new Map())
  const activeSessionId = ref<string | null>(null)
  const loading = ref(false)
  const archivedLoading = ref(false)
  const focusLoading = ref(false)
  const loadingMoreGroups = ref<Set<string>>(new Set())
  /** 归档/恢复进行中的会话 id（防重复点击并发请求） */
  const archivingIds = ref<Set<string>>(new Set())
  /** 删除进行中的会话 id（防重复点击并发删除） */
  const deletingIds = ref<Set<string>>(new Set())
  /** 已归档区 / 聚焦数据是否已加载过（用于增量刷新与静默重拉判断） */
  const archivedLoaded = ref(false)
  const focusLoaded = ref(false)
  const favoritesLoaded = ref(false)
  const favoritesLoading = ref(false)

  /** 收藏视图列表（只读 computed，顺序由服务端给出）。 */
  const favoriteSessions = computed<Session[]>(() =>
    favoriteSessionIds.value
      .map(id => sessionEntities.value.get(id))
      .filter((s): s is Session => !!s)
  )

  const activeSession = computed(() => {
    const id = activeSessionId.value
    if (!id) return null
    // 从实体缓存查找：归档当前会话后实体保留，activeSession 仍有效（聊天面板不受影响）
    return sessionEntities.value.get(id) || null
  })

  function sessionsByAgent(agentId: string) {
    return sessions.value.filter(s => s.agentId === agentId)
  }

  let fetchSessionsSeq = 0
  let fetchArchivedSeq = 0
  let fetchFocusSeq = 0
  let fetchFavoriteSeq = 0
  /** 设备工作区列表的请求代次：只认最后一次选择设备发出的请求，过期响应不写回列表。 */
  let fetchDeviceWorkspacesSeq = 0
  /**
   * 标准分组列表的整体重建代次：fetchSessions **重建真正落地**时 +1（请求失败不重建、
   * 代次不动）。「展开更多」是分页追加，其 offset 以发起时刻的组 loadedCount 为准——
   * 只要期间发生过一次重建（无论重建是在它发起前已在飞、还是发起后才开始），该 offset
   * 一律过期，响应到达时比对代次不符即整条丢弃，不并入、不覆盖组元数据。手动刷新、
   * 恢复归档都会重建；请求失败不重建，在飞的合法分页不受影响。列表过滤不在此列：
   * 命中结果不进标准投影（只进过滤旁路表，见 ensureFilterEntities），不重建、不动代次。
   * 与之互补：归档 / 删除 / 新建走 bumpGroupMetaForSession 增量改 loadedCount（不重建、
   * 不动代次），由 loadMoreInGroup 响应回来时复核该组 loadedCount 是否变过一并兜底。
   */
  let standardListEpoch = 0

  async function fetchSessions(silent = false) {
    const seq = ++fetchSessionsSeq
    if (!silent) loading.value = true
    try {
      const { data } = await api.get('/sessions/groups', {
        params: { previewLimit: DEFAULT_GROUP_PREVIEW }
      })
      if (seq !== fetchSessionsSeq) return
      const groups: any[] = data?.groups || []
      const ids: string[] = []
      const meta = new Map<string, SessionGroupMeta>()
      for (const g of groups) {
        const key = String(g.key)
        const sessions: Session[] = (g.sessions || []).map(normalizeSession)
        meta.set(key, {
          label: g.label || key,
          total: Number(g.total) || 0,
          hasMore: !!g.hasMore,
          loadedCount: sessions.length
        })
        if (key.startsWith('SHARED:')) {
          rememberSharedWorkspaceName(Number(key.slice('SHARED:'.length)), g.label)
        }
        for (const normalized of sessions) {
          // unread 以服务端为准（服务端 DB 是未读持久化权威；本地已读仅在 markAsRead API 成功后清除）
          upsertSessionEntity(normalized)
          applyRuntimeStatus(normalized)
          // 列表 VO 的聚合计数来自请求时刻的服务端注册表：为 0 时同步清掉边路缓存的残留计数
          reconcileSideTaskPendingCounts(
            String(normalized.id),
            normalized.treePendingApprovalCount,
            normalized.treePendingQuestionCount
          )
          ids.push(String(normalized.id))
        }
      }
      // 刷新即重置为分组预览（丢弃先前 load-more 追加的页）
      // 代次随重建落地递增：此后到达的在飞分页响应（offset 以重建前的 loadedCount
      // 为准）一律过期，整条丢弃
      standardListEpoch++
      standardSessionIds.value = ids
      groupMeta.value = meta
      for (const id of ids) {
        const s = sessionEntities.value.get(id)
        if (s) rememberPersistedContext(s)
      }
      // 刷新会把投影重置成每组预览。当前正在看的主会话若不在预览里，重新插回去，
      // 否则左侧定位和 ChatPanel 按列表查找都会丢目标。
      if (activeSessionId.value) ensureSessionInStandardProjection(activeSessionId.value)
    } finally {
      if (seq === fetchSessionsSeq) loading.value = false
    }
  }

  async function loadMoreInGroup(groupKey: string, limit = DEFAULT_GROUP_PAGE_SIZE): Promise<boolean> {
    const key = String(groupKey)
    if (loadingMoreGroups.value.has(key)) return false
    const meta = groupMeta.value.get(key)
    if (meta && !meta.hasMore) return false

    // offset 必须以「服务端该分组已返回条数」为准，不能从本地投影反推：
    // 深链注入（updateSession）会把预览外的会话 unshift 进投影，使 offset 偏大漏会话。
    const offset = meta?.loadedCount ?? 0
    // 请求发起时的重建代次：期间发生过 fetchSessions（手动刷新 / 恢复归档）
    // 则本响应过期，整条丢弃，不并入、不覆盖组元数据
    const epoch = standardListEpoch
    // 请求发起时该分组的已加载窗口条数：归档 / 删除 / 新建走 bumpGroupMetaForSession
    // 增量改 loadedCount（不 bump 代次），服务端列表同时少 / 多一条，旧 offset 会整页
    // 偏移、跳过一条会话（第三轮审查附带发现）——响应回来复核，变过即同口径丢弃
    const loadedCountAtRequest = meta?.loadedCount
    loadingMoreGroups.value = new Set(loadingMoreGroups.value).add(key)
    try {
      const { data } = await api.get('/sessions', {
        params: { groupKey: key, offset, limit }
      })
      // 代次不符（重建落地）或该组已加载窗口在飞期间被增量改过（归档 / 删除 / 新建）：
      // offset 一律过期，整条丢弃，用户再点一次即按新口径取页
      if (epoch !== standardListEpoch) return false
      if (groupMeta.value.get(key)?.loadedCount !== loadedCountAtRequest) return false
      const items: Session[] = (data?.items || []).map(normalizeSession)
      if (items.length === 0) {
        if (meta) {
          groupMeta.value.set(key, { ...meta, hasMore: false, loadedCount: offset })
          groupMeta.value = new Map(groupMeta.value)
        }
        return false
      }

      const existingIds = new Set(standardSessionIds.value)
      const appended = items.filter(s => !existingIds.has(String(s.id)))
      const appendedIds: string[] = []
      for (const s of appended) {
        upsertSessionEntity(s)
        applyRuntimeStatus(s)
        rememberPersistedContext(s)
        appendedIds.push(String(s.id))
      }
      if (appendedIds.length > 0) {
        standardSessionIds.value = [...standardSessionIds.value, ...appendedIds]
      }

      const serverTotal = data?.total
      const nextMeta: SessionGroupMeta = {
        label: meta?.label || key,
        total: serverTotal != null ? Number(serverTotal) : (meta?.total ?? (meta?.loadedCount ?? 0) + items.length),
        hasMore: !!data?.hasMore,
        // 以服务端本页返回条数推进，即使其中部分已因深链注入在本地存在
        loadedCount: offset + items.length
      }
      groupMeta.value.set(key, nextMeta)
      groupMeta.value = new Map(groupMeta.value)
      return appendedIds.length > 0 || !!data?.hasMore
    } finally {
      const next = new Set(loadingMoreGroups.value)
      next.delete(key)
      loadingMoreGroups.value = next
    }
  }

  function getGroupMeta(groupKey: string): SessionGroupMeta | undefined {
    return groupMeta.value.get(String(groupKey))
  }

  function isGroupLoadingMore(groupKey: string): boolean {
    return loadingMoreGroups.value.has(String(groupKey))
  }

  /**
   * 组计数/已加载窗口计数调整。
   * @param delta 组内总数增减（归档/删除 -1，新建 +1）
   * @param archived 作用区：true=已归档区分组元数据，false=标准模式分组元数据
   * @param loadedDelta 已加载窗口条数增减（C5）：组内已加载会话归档/删除后，
   *   load-more 的 offset（loadedCount）须同步 -1，否则会跳过对应数量的会话漏条。
   *   仅当目标会话确在该分组已加载窗口内（标准/归档投影成员）时传 -1。
   */
  function bumpGroupMetaForSession(session: Session, delta: number, archived = false, loadedDelta = 0) {
    const key = cloudGroupKey(session)
    const target = archived ? archivedGroupMeta : groupMeta
    const existing = target.value.get(key)
    if (existing) {
      target.value.set(key, {
        ...existing,
        total: Math.max(0, existing.total + delta),
        loadedCount: Math.max(0, (existing.loadedCount ?? 0) + loadedDelta)
      })
    } else if (delta > 0) {
      target.value.set(key, { label: key, total: 1, hasMore: false })
    }
    target.value = new Map(target.value)
  }

  // --- 实体 / 投影模型 ---

  /** 唯一原子更新入口：只写实体，不自动加入任何查询投影（避免污染标准分页等）。
   *  实时 phase（WS）优先于随会话带来的任何 phase 字段：列表/详情快照的读取时刻可能早于
   *  执行启动或终止，迟到落地会把「执行中」打回空闲。与 updateSessionFromSnapshot 同口径，
   *  收口到唯一写入口，避免每个 REST 调用点各写一遍守卫。 */
  function upsertSessionEntity(session: Session) {
    upsertSessionEntities([session])
  }

  /** REST 列表 / 详情带回的调度快照转交单一读源（revision 守卫）；实体上不保留副本。 */
  function takeSessionDispatch(session: Session) {
    if (!session.dispatch) return
    applySessionDispatch(String(session.id), session.dispatch)
    delete session.dispatch
  }

  /** 批量写实体：整表只复制一次 Map。聚焦首包 / 分页一次几十上百条时，逐条 upsert
   *  会按 O(n²) 复制实体表，安卓端首次进入聚焦会明显卡顿。 */
  function upsertSessionEntities(list: readonly Session[]) {
    if (list.length === 0) return
    const next = new Map(sessionEntities.value)
    for (const session of list) {
      const sid = String(session.id)
      const normalized = normalizeSession(session)
      normalized.id = sid
      takeSessionDispatch(normalized)
      if (session.agentId != null) normalized.agentId = normalizeId(session.agentId)
      const livePhase = getCtxSessionPhases().value.get(sid)
      if (livePhase && normalized.phase !== livePhase) {
        normalized.phase = livePhase
        normalized.running = ACTIVE_PHASES.has(livePhase)
      }
      next.set(sid, normalized)
    }
    sessionEntities.value = next
  }

  /**
   * 列表过滤结果入库（旁路表）：只补过滤表里没有的会话（分组预览之外、其他工作区、已归档）。
   * 已有实体（主表或旁路表）保留——WS 维护的实时状态与排序用的活跃时间不被搜索快照覆盖；
   * 不动任何列表投影与主实体表，过滤结果由组件按命中 id 从两张表合并渲染。
   */
  function ensureFilterEntities(list: readonly Session[]) {
    const missing = list.filter((session) => session.id != null
      && !filterEntities.value.has(String(session.id))
      && !sessionEntities.value.has(String(session.id)))
    if (missing.length === 0) return
    const next = new Map(filterEntities.value)
    for (const session of missing) {
      const normalized = normalizeSession(session)
      takeSessionDispatch(normalized)
      next.set(String(normalized.id), normalized)
    }
    filterEntities.value = next
  }

  /** 按 id 读取过滤旁路实体（不存在返回 undefined）。 */
  function findFilterEntity(id: string): Session | undefined {
    return filterEntities.value.get(String(id))
  }

  /** 按 id 读取会话实体（不存在返回 undefined）。 */
  function getSessionEntity(id: string): Session | undefined {
    return sessionEntities.value.get(String(id))
  }

  /** 服务端 session_tree_status 事件：更新父任务实体的任务树聚合信号（聚焦模式实时重排）。 */
  function updateSessionTreeSignals(parentSessionId: string, signals: {
    treePendingApprovalCount?: number
    treePendingQuestionCount?: number
    treeUnread?: boolean
    treeRunning?: boolean
    treeFailed?: boolean
  }) {
    const sid = String(parentSessionId)
    const entity = sessionEntities.value.get(sid)
    if (!entity) return
    upsertSessionEntity({
      ...entity,
      ...(signals.treePendingApprovalCount != null ? { treePendingApprovalCount: signals.treePendingApprovalCount } : {}),
      ...(signals.treePendingQuestionCount != null ? { treePendingQuestionCount: signals.treePendingQuestionCount } : {}),
      ...(signals.treeUnread != null ? { treeUnread: signals.treeUnread } : {}),
      ...(signals.treeRunning != null ? { treeRunning: signals.treeRunning } : {}),
      ...(signals.treeFailed != null ? { treeFailed: signals.treeFailed } : {}),
      // 树聚合归零是权威信号：树内已无待审批/待回答，实体自身的 VO 计数一并清零
      // （覆盖回答在别端完成 / 断线期间处理导致自身字段残留、角标不熄的情况）。
      ...(signals.treePendingApprovalCount === 0 && entity.pendingApprovalCount ? { pendingApprovalCount: 0 } : {}),
      ...(signals.treePendingQuestionCount === 0 && entity.pendingQuestionCount ? { pendingQuestionCount: 0 } : {}),
    })
    reconcileSideTaskPendingCounts(sid, signals.treePendingApprovalCount, signals.treePendingQuestionCount)
  }

  /** 实时待处理计数回写会话实体自身字段（pendingApprovalCount / pendingQuestionCount）。
   *  只更新已存在的实体：子会话 / 未加载会话不凭空造出主会话行。
   *  该字段有两个写入源（实时事件计数 / 服务端 VO 列表快照），实时侧可能短暂低于 VO
   *  （事件漏收）；订阅/重连会重放 pending，列表刷新也会以树聚合归零信号纠正。 */
  function syncSessionPendingCount(
    sessionId: string,
    field: 'pendingApprovalCount' | 'pendingQuestionCount',
    count: number,
  ) {
    const sid = String(sessionId)
    const entity = sessionEntities.value.get(sid)
    if (!entity || entity[field] === count) return
    upsertSessionEntity({ ...entity, [field]: count })
  }

  function isArchiving(id: string): boolean {
    return archivingIds.value.has(String(id))
  }

  /** 归档：API 成功后再移动本地（失败不预移除）；归档当前会话不清空 activeSessionId。 */
  async function archiveSession(id: string) {
    const sid = String(id)
    if (archivingIds.value.has(sid)) return
    // 归档前快照投影成员：组内已加载窗口随之 -1（C5），聚焦模式会话不在标准窗口内则不减
    const wasInStandardWindow = standardSessionIds.value.includes(sid)
    archivingIds.value = new Set(archivingIds.value).add(sid)
    try {
      await api.put(`/sessions/${sid}/archive`)
      const entity = sessionEntities.value.get(sid)
      if (entity) {
        upsertSessionEntity({ ...entity, status: 'ARCHIVED' })
        bumpGroupMetaForSession(entity, -1, false, wasInStandardWindow ? -1 : 0)
      }
      // ACTIVE → ARCHIVED：从标准/聚焦投影移除，加入已归档投影
      standardSessionIds.value = standardSessionIds.value.filter(x => x !== sid)
      focusSessionIds.value = focusSessionIds.value.filter(x => x !== sid)
      favoriteSessionIds.value = favoriteSessionIds.value.filter(x => x !== sid)
      // 已完成区分页：归档后服务端总数 -1，本地游标同步（否则滚到底会漏一页）
      if (focusDoneIds.value.includes(sid)) {
        focusDoneIds.value = focusDoneIds.value.filter(x => x !== sid)
        focusDoneTotal.value = Math.max(0, focusDoneTotal.value - 1)
      }
      if (!archivedSessionIds.value.includes(sid)) {
        archivedSessionIds.value = [sid, ...archivedSessionIds.value]
      }
      // 已归档区已加载过 → 静默刷新以同步服务端顺序与数量
      if (archivedLoaded.value) {
        await fetchArchivedSessions(true)
      }
    } catch {
      // API 失败：本地不动，等待下次拉取同步
    } finally {
      const next = new Set(archivingIds.value)
      next.delete(sid)
      archivingIds.value = next
    }
  }

  /**
   * 批量归档（标准模式多选）：过滤运行中/已归档 → 串行 PUT → 单次本地投影迁移 + 归档区一次静默刷新。
   * 与单条 archiveSession 的语义差异（C14）：单条对 ACTIVE_PHASES 是「确认后可归档」，批量静默跳过并计数。
   * 锁跳过者（archivingIds 占用，如与单条归档并发）既不计 archived 也不计 skipped——调用方 toast 口径以此为准。
   */
  async function archiveSessions(ids: string[]): Promise<{ archived: number; skipped: number }> {
    const targets = ids.filter(id => {
      const s = sessionEntities.value.get(id)
      return s != null && s.status !== 'ARCHIVED' && !ACTIVE_PHASES.has(s.phase)
    })
    const skipped = ids.length - targets.length
    const succeeded: string[] = []
    // 循环前快照标准窗口成员：组内已加载会话归档后 loadedCount 同步 -1（C5，同单条口径）
    const inStandardWindow = new Set(ids.filter(id => standardSessionIds.value.includes(id)))
    for (const id of targets) {
      if (archivingIds.value.has(id)) continue                 // 与单条归档共用并发锁
      archivingIds.value = new Set(archivingIds.value).add(id)
      try {
        await api.put(`/sessions/${id}/archive`)
        const entity = sessionEntities.value.get(id)
        if (entity) {
          upsertSessionEntity({ ...entity, status: 'ARCHIVED' })
          bumpGroupMetaForSession(entity, -1, false, inStandardWindow.has(id) ? -1 : 0)
        }
        succeeded.push(id)
      } catch { /* 单条失败：保留原位（不预移除原则） */ }
      finally {
        const next = new Set(archivingIds.value); next.delete(id)
        archivingIds.value = next
      }
    }
    if (succeeded.length > 0) {
      const done = new Set(succeeded)
      standardSessionIds.value = standardSessionIds.value.filter(x => !done.has(x))
      focusSessionIds.value = focusSessionIds.value.filter(x => !done.has(x))
      favoriteSessionIds.value = favoriteSessionIds.value.filter(x => !done.has(x))
      const archivedFocusDone = succeeded.filter(id => focusDoneIds.value.includes(id))
      if (archivedFocusDone.length > 0) {
        const archivedDone = new Set(archivedFocusDone)
        focusDoneIds.value = focusDoneIds.value.filter(x => !archivedDone.has(x))
        focusDoneTotal.value = Math.max(0, focusDoneTotal.value - archivedFocusDone.length)
      }
      archivedSessionIds.value = [...succeeded, ...archivedSessionIds.value]
      if (archivedLoaded.value) {
        try {
          await fetchArchivedSessions(true)   // 一次，不是 N 次
        } catch {
          // 归档区静默刷新失败不影响归档结果（本地投影已迁移、服务端已落库）：
          // 与单条 archiveSession 吞掉同一失败同口径，避免把刷新失败冒到调用方，
          // 导致 toast 与退出选择态全部落空、用户重复点击
        }
      }
    }
    return { archived: succeeded.length, skipped }
  }

  /** 恢复归档：API 成功后再移动本地，并静默刷新标准分组接口（服务端排序决定插入位置）。 */
  async function unarchiveSession(id: string) {
    const sid = String(id)
    if (archivingIds.value.has(sid)) return
    archivingIds.value = new Set(archivingIds.value).add(sid)
    try {
      await api.put(`/sessions/${sid}/unarchive`)
      const entity = sessionEntities.value.get(sid)
      if (entity) {
        upsertSessionEntity({ ...entity, status: 'ACTIVE' })
      }
      // ARCHIVED → ACTIVE：从已归档投影移除；focus 已加载则加入聚焦投影，
      // 并静默重拉首包修正「已完成任务」总数与分页游标（恢复的会话通常落进已完成区）。
      archivedSessionIds.value = archivedSessionIds.value.filter(x => x !== sid)
      if (focusLoaded.value) {
        if (!focusSessionIds.value.includes(sid)) {
          focusSessionIds.value = [sid, ...focusSessionIds.value]
        }
        void fetchFocusSessions(true).catch(() => {})
      }
      // 归档期间收藏标记保留，恢复后重新出现在收藏视图
      if (favoritesLoaded.value) {
        void fetchFavoriteSessions(true).catch(() => {})
      }
      // 恢复后静默刷新标准分组接口（服务端排序 + groupMeta 自动修正）
      await fetchSessions(true)
      if (archivedLoaded.value) {
        await fetchArchivedSessions(true)
      }
    } catch {
      // API 失败：本地不动
    } finally {
      const next = new Set(archivingIds.value)
      next.delete(sid)
      archivingIds.value = next
    }
  }

  /** 已归档区分组列表（status=ARCHIVED）。 */
  async function fetchArchivedSessions(silent = false) {
    const seq = ++fetchArchivedSeq
    if (!silent) archivedLoading.value = true
    try {
      const { data } = await api.get('/sessions/groups', {
        params: { previewLimit: 50, status: 'ARCHIVED' }
      })
      if (seq !== fetchArchivedSeq) return
      const groups: any[] = data?.groups || []
      const ids: string[] = []
      const meta = new Map<string, SessionGroupMeta>()
      for (const g of groups) {
        const key = String(g.key)
        const sessions: Session[] = (g.sessions || []).map(normalizeSession)
        meta.set(key, {
          label: g.label || key,
          total: Number(g.total) || 0,
          hasMore: !!g.hasMore,
          loadedCount: sessions.length
        })
        for (const normalized of sessions) {
          upsertSessionEntity(normalized)
          applyRuntimeStatus(normalized)
          rememberPersistedContext(normalized)
          ids.push(String(normalized.id))
        }
      }
      archivedSessionIds.value = ids
      archivedGroupMeta.value = meta
      archivedLoaded.value = true
    } finally {
      if (seq === fetchArchivedSeq) archivedLoading.value = false
    }
  }

  /**
   * 聚焦模式首包：非已完成区（需要你处理 / 执行中 / 待查看）全量 + 已完成区第一页。
   * 已完成区的历史任务动辄几百条，服务端分页后首屏只付一页的富化与传输成本；
   * 滚动到底再走 loadMoreFocusDone 追加。
   */
  /**
   * 收藏视图（技术方案 2026-12-23）：服务端返回全部已收藏 ACTIVE 主会话，
   * 顺序即 updated_at 倒序；与其它列表共用实体缓存。
   */
  async function fetchFavoriteSessions(silent = false) {
    const seq = ++fetchFavoriteSeq
    if (!silent) favoritesLoading.value = true
    try {
      const { data } = await api.get('/sessions/favorites')
      if (seq !== fetchFavoriteSeq) return
      const items: Session[] = Array.isArray(data?.items) ? data.items.map(normalizeSession) : []
      upsertSessionEntities(items)
      for (const s of items) {
        applyRuntimeStatus(s)
        rememberPersistedContext(s)
        reconcileSideTaskPendingCounts(
          String(s.id),
          s.treePendingApprovalCount,
          s.treePendingQuestionCount
        )
      }
      favoriteSessionIds.value = items.map(s => String(s.id))
      favoritesLoaded.value = true
    } finally {
      if (seq === fetchFavoriteSeq) favoritesLoading.value = false
    }
  }

  async function fetchFocusSessions(silent = false) {
    const seq = ++fetchFocusSeq
    if (!silent) focusLoading.value = true
    try {
      const { data } = await api.get('/sessions/focus', {
        params: { doneOffset: 0, doneLimit: FOCUS_DONE_PAGE_SIZE }
      })
      if (seq !== fetchFocusSeq) return
      const active: Session[] = Array.isArray(data?.active) ? data.active.map(normalizeSession) : []
      const doneItems: Session[] = Array.isArray(data?.done?.items) ? data.done.items.map(normalizeSession) : []
      const loaded = [...active, ...doneItems]
      upsertSessionEntities(loaded)
      for (const s of loaded) {
        applyRuntimeStatus(s)
        rememberPersistedContext(s)
        // 列表 VO 的聚合计数来自请求时刻的服务端注册表：为 0 时同步清掉边路缓存的残留计数
        reconcileSideTaskPendingCounts(
          String(s.id),
          s.treePendingApprovalCount,
          s.treePendingQuestionCount
        )
      }
      const activeIds = active.map(s => String(s.id))
      const doneIds = doneItems.map(s => String(s.id))
      focusSessionIds.value = [...activeIds, ...doneIds]
      focusDoneIds.value = doneIds
      focusDoneTotal.value = Number(data?.done?.total) || 0
      focusDoneHasMore.value = !!data?.done?.hasMore
      focusLoaded.value = true
    } finally {
      if (seq === fetchFocusSeq) focusLoading.value = false
    }
  }

  /**
   * 聚焦「已完成任务」加载下一页。
   * offset 取服务端已返回条数（focusDoneIds 长度）；整表刷新会给 fetchFocusSeq 换代，
   * 在飞的旧页响应按代次丢弃，避免把旧页码拼到新列表后面。
   * @returns 是否真的追加到了新会话（false 时调用方可停止连续加载）
   */
  async function loadMoreFocusDone(): Promise<boolean> {
    if (focusDoneLoading.value || !focusDoneHasMore.value) return false
    const seq = fetchFocusSeq
    const offset = focusDoneIds.value.length
    focusDoneLoading.value = true
    try {
      const { data } = await api.get('/sessions/focus', {
        params: { doneOffset: offset, doneLimit: FOCUS_DONE_PAGE_SIZE }
      })
      if (seq !== fetchFocusSeq) return false
      const items: Session[] = Array.isArray(data?.done?.items) ? data.done.items.map(normalizeSession) : []
      upsertSessionEntities(items)
      for (const s of items) {
        applyRuntimeStatus(s)
        rememberPersistedContext(s)
      }
      const existing = new Set(focusDoneIds.value)
      const appended = items.map(s => String(s.id)).filter(id => !existing.has(id))
      if (appended.length > 0) {
        focusDoneIds.value = [...focusDoneIds.value, ...appended]
        focusSessionIds.value = [...focusSessionIds.value, ...appended]
      }
      if (data?.done?.total != null) focusDoneTotal.value = Number(data.done.total) || 0
      if (data?.done?.hasMore != null) focusDoneHasMore.value = !!data.done.hasMore
      return items.length > 0
    } catch {
      // 失败保留 hasMore：下次滚动（或用户手动刷新）再试，避免自动重试把请求打循环
      return false
    } finally {
      focusDoneLoading.value = false
    }
  }

  /** 详情 GET 的按 sid in-flight 复用（技术方案 2026-12-29 §3.5）：成功/reject 都在 finally 清理。 */
  const detailInflight = new Map<string, Promise<Session | null>>()
  /** reset（换号）后旧在途 promise 收尾的 token：避免误删新账号同 sid 的条目。 */
  const detailSeq = new Map<string, number>()

  /**
   * 取会话详情（按 sid 共享 in-flight，技术方案 2026-12-29 §3.5）：
   * loadSession 与 WS 触发的 fetchSession 撞车时只发一条 GET /sessions/:id；
   * 调用方各自做后续合并（loadSession 走 updateSessionFromSnapshot，fetchSession 走 normalize/updateSession）。
   */
  function fetchSessionDetail(id: string): Promise<Session | null> {
    const key = String(id)
    const cur = detailInflight.get(key)
    if (cur) return cur
    const seq = (detailSeq.get(key) ?? 0) + 1
    detailSeq.set(key, seq)
    const p = api.get(`/sessions/${key}`)
      .then(({ data }) => (data ?? null) as Session | null)
      .finally(() => { if (detailSeq.get(key) === seq) detailInflight.delete(key) })
    detailInflight.set(key, p)
    return p
  }

  async function fetchSession(id: string) {
    try {
      const data = await fetchSessionDetail(id)
      if (data) {
        const local = sessionEntities.value.get(String(id))
        const normalized = normalizeSession({ ...data, unread: local?.unread ?? data.unread })
        // 已在列表中的会话不采用详情里的活跃时间，避免点开 / 重拉把这一行插到同档最前。
        updateSession(id, snapshotKeepingListOrder(local, normalized))
        applyRuntimeStatus(normalized)
        rememberPersistedContext(normalized)
      }
      return data
    } catch {
      return null
    }
  }

  async function createSession(
    agentId: string,
    executionMode: string,
    workspace?: string,
    environmentInfo?: SessionEnvironmentInfo,
    modelId?: number,
    permissionLevel?: string,
    cloudProjectKey?: string,
    workspaceMode?: string,
    gitCloneUrl?: string,
    gitBranch?: string,
    /**
     * 会话创建 payload 的执行端绑定来源：
     * - 非 null：沿用决策已做出（deviceId 非空 = 沿用该设备；空 = 交服务端惰性认领）；
     * - null / 缺省：无沿用数据（Electron 新目录），按本机身份处理（浏览器不传即不绑定）。
     * 浏览器创建 LOCAL 的显式设备回显（技术方案 2026-11-17 / 2026-12-11 跨设备沿用）。
     */
    browserLocalTarget?: { deviceId?: string; deviceName?: string } | null
  ) {
    const sharedWorkspaceId = sharedWorkspaceIdFromCloudKey(cloudProjectKey)
    const payload: Record<string, unknown> = {
      agentId,
      executionMode: sharedWorkspaceId != null ? 'CLOUD' : executionMode,
      // 客户端形态自报（桌面端 / 安卓 / 浏览器），管理后台按来源筛选；
      // 后端 POST /v1/sessions 白名单校验（技术方案 2026-11-03 D3）。
      source: clientSessionSource(),
      modelId: modelId || undefined,
      permissionLevel: permissionLevel || undefined,
      isGit: environmentInfo?.isGit,
      platform: environmentInfo?.platform,
      shell: environmentInfo?.shell,
      osVersion: environmentInfo?.osVersion
    }
    if (sharedWorkspaceId != null) {
      payload.sharedWorkspaceId = sharedWorkspaceId
    } else if (executionMode === 'LOCAL') {
      payload.workspace = workspace || undefined
      // 执行端绑定（技术方案 2026-11-05 D5 / 2026-12-11 跨设备沿用修复）：
      // ① 显式沿用目标优先——在 A 设备客户端选 B 设备的已有工作区，必须仍绑 B（A 上路径不存在）；
      // ② 无沿用目标（新目录 / 纯历史未绑定工作区）时桌面端绑定本机设备身份（与 mao-agent
      //    共用同一份设备文件）；浏览器端保持缺省不传，交服务端惰性认领
      //    （服务端 normalize 白名单校验，创建即定不可改绑）。
      const localDevice = isElectronClient() ? await getLocalDeviceInfo() : null
      if (localDevice?.id) payload.currentDeviceId = localDevice.id
      if (browserLocalTarget != null) {
        // 沿用决策已做出：deviceId 非空沿用该设备；为空 = 该工作区从未绑定，不传（惰性认领）
        if (browserLocalTarget.deviceId) {
          payload.targetDeviceId = browserLocalTarget.deviceId
          if (browserLocalTarget.deviceName) payload.targetDeviceName = browserLocalTarget.deviceName
        }
      } else if (localDevice) {
        payload.targetDeviceId = localDevice.id
        if (localDevice.name) payload.targetDeviceName = localDevice.name
      }
    } else if (executionMode === 'CLOUD') {
      payload.workspaceMode = workspaceMode || 'new'
      // 显式工作区（总览「用于新任务」带入的临时/其他目录）：后端优先用它、不再自动
      // 建新目录。git 克隆模式互斥不传；cloudProjectKey 与显式路径同时存在时后端以路径为准。
      if (workspace && workspaceMode !== 'git') {
        payload.workspace = workspace
      }
      if (workspaceMode === 'git' && gitCloneUrl) {
        payload.gitCloneUrl = gitCloneUrl
        if (gitBranch) payload.gitBranch = gitBranch
      } else if (cloudProjectKey) {
        payload.cloudProjectKey = cloudProjectKey
      }
    }
    const { data } = await api.post('/sessions', payload, {
      timeout: workspaceMode === 'git' ? 150_000 : undefined,
    })
    // 新会话可能新建项目目录或克隆仓库：项目列表缓存作废，下次新建态重新拉取
    invalidateCloudProjectsCache()
    if (data) {
      data.id = normalizeId(data.id)
      data.agentId = normalizeId(data.agentId)
      // 创建响应可能缺 createdAt/updatedAt（后端 createSession 不回读 DB 默认值时）；
      // 列表组内排序按 updatedAt DESC，缺省会让新会话沉到列表末尾再被「定位当前会话」
      // 拉走视口。这里按「现在」兜底，与后端补齐（session.service.ts）双保险。
      if (!data.createdAt) data.createdAt = new Date().toISOString()
      if (!data.updatedAt) data.updatedAt = data.createdAt
      upsertSessionEntity(data)
      const sid = String(data.id)
      if (!standardSessionIds.value.includes(sid)) {
        standardSessionIds.value = [sid, ...standardSessionIds.value]
      }
      if (focusLoaded.value && !focusSessionIds.value.includes(sid)) {
        focusSessionIds.value = [sid, ...focusSessionIds.value]
      }
      bumpGroupMetaForSession(data, 1)
    }
    return data
  }

  /**
   * cloud-projects 结果缓存（2026-12-05 §5.6）：新建态面板每次打开都重拉会让用户等骨架；
   * 命中缓存直接回显。createSession 成功后失效（新项目/新克隆可能出现）。请求失败不缓存，
   * 下次进入重试。
   */
  const cloudProjectsCache = ref<CloudProject[] | null>(null)

  /**
   * 缓存代次：reset()（登出/换号）自增。在途 GET 的旧响应据此作废——
   * 否则 reset 失效后迟到的响应会把上一账号的项目列表写回缓存（换号串扰竞态）。
   */
  let cloudProjectsEpoch = 0

  async function fetchCloudProjects(): Promise<CloudProject[]> {
    if (cloudProjectsCache.value) return cloudProjectsCache.value
    const epoch = cloudProjectsEpoch
    try {
      const { data } = await api.get('/sessions/cloud-projects')
      if (epoch !== cloudProjectsEpoch) {
        // 请求在途期间登出/换号：不缓存、不返回上一账号的数据
        return []
      }
      // 必须是数组：非数组载荷（旧后端 / 异常响应）落进缓存会一路传到 ProjectPicker 的
      // 排序 computed，[...非数组] 抛 TypeError 中断新建态整棵渲染树（中央区空白）。
      const projects = (Array.isArray(data) ? data : []) as CloudProject[]
      let shared: CloudProject[] = []
      try {
        const sharedRes = await api.get('/shared-workspaces')
        const rows = Array.isArray(sharedRes.data) ? sharedRes.data : []
        rememberSharedWorkspaceNames(rows)
        rememberSharedWorkspaceAvatars(rows)
        shared = rows.map((row: { id: number; name: string; workspacePath: string; avatarUrl?: string | null; role?: 'ADMIN' | 'MEMBER'; lastUsedAt?: string | null }) => ({
          name: row.name,
          path: row.workspacePath,
          isGit: false,
          kind: 'shared' as const,
          sharedWorkspaceId: row.id,
          role: row.role,
          avatarUrl: row.avatarUrl ?? null,
          lastUsedAt: row.lastUsedAt ?? null,
        }))
        const next = new Map<number, 'ADMIN' | 'MEMBER'>()
        for (const row of rows) {
          if (row?.id != null && (row.role === 'ADMIN' || row.role === 'MEMBER')) next.set(Number(row.id), row.role)
        }
        sharedWorkspaceRoles.value = next
      } catch { /* 共享工作区列表失败不阻断个人项目选择 */ }
      cloudProjectsCache.value = [...projects, ...shared]
    } catch {
      return []
    }
    return cloudProjectsCache.value
  }

  /** 项目列表缓存失效：创建会话（可能新建项目/克隆仓库）后、或需要强制刷新时调用。 */
  function invalidateCloudProjectsCache() {
    cloudProjectsCache.value = null
  }

  const sharedWorkspaceRoles = ref<Map<number, 'ADMIN' | 'MEMBER'>>(new Map())

  async function refreshSharedWorkspaceRoles() {
    try {
      const { data } = await api.get('/shared-workspaces')
      const rows = Array.isArray(data) ? data : []
      rememberSharedWorkspaceNames(rows)
      rememberSharedWorkspaceAvatars(rows)
      const next = new Map<number, 'ADMIN' | 'MEMBER'>()
      for (const row of rows) {
        if (row?.id != null && (row.role === 'ADMIN' || row.role === 'MEMBER')) next.set(Number(row.id), row.role)
      }
      sharedWorkspaceRoles.value = next
    } catch { /* 角色缓存失败时归档按钮回落创建人口径，后端仍会拦截 */ }
  }

  function getSharedWorkspaceRole(workspaceId: number | null | undefined): 'ADMIN' | 'MEMBER' | null {
    if (workspaceId == null) return null
    return sharedWorkspaceRoles.value.get(Number(workspaceId)) ?? null
  }

  /** 已有本地工作区条目（技术方案 2026-11-17）：新建下拉与浏览器创建回显共用；
   *  端点不可用（旧后端）或请求失败时清空——浏览器新建 LOCAL 入口随之禁用，回到既有口径。 */
  const localWorkspaces = ref<LocalWorkspaceSummary[]>([])
  const myDevices = ref<MyDevicesVo>({ localDevices: [], onlineClients: [] })
  const selectedLocalDeviceId = ref<string | null>(null)
  const deviceLocalWorkspaces = ref<DeviceLocalWorkspaceVo[]>([])

  async function fetchLocalWorkspaces(): Promise<LocalWorkspaceSummary[]> {
    try {
      const { data } = await api.get('/sessions/local-workspaces')
      localWorkspaces.value = Array.isArray(data) ? data as LocalWorkspaceSummary[] : []
    } catch {
      localWorkspaces.value = []
    }
    return localWorkspaces.value
  }

  async function fetchMyDevices(deviceId?: string | null): Promise<MyDevicesVo> {
    try {
      const { data } = await api.get('/users/me/devices', {
        params: deviceId ? { deviceId } : undefined,
      })
      myDevices.value = (data || { localDevices: [], onlineClients: [] }) as MyDevicesVo
    } catch {
      // 请求失败保留上一次成功结果：写成空列表会被浏览器新建任务当成「没有可创建设备」
      // 而静默回落 CLOUD，设备设置页轮询也会把已展示的设备清空。
    }
    return myDevices.value
  }

  async function fetchDeviceLocalWorkspaces(deviceId: string): Promise<DeviceLocalWorkspaceVo[]> {
    const seq = ++fetchDeviceWorkspacesSeq
    try {
      const { data } = await api.get(`/users/me/devices/${encodeURIComponent(deviceId)}/local-workspaces`)
      const items = (data || []) as DeviceLocalWorkspaceVo[]
      // 用户已切到别的设备：过期响应不得覆盖当前设备的工作区列表
      if (seq === fetchDeviceWorkspacesSeq) deviceLocalWorkspaces.value = items
      return items
    } catch {
      if (seq === fetchDeviceWorkspacesSeq) deviceLocalWorkspaces.value = []
      return []
    }
  }

  function selectLocalDevice(deviceId: string | null) {
    // 换设备立即清空旧设备的工作区列表，避免新设备加载期间展示上一台机器的目录
    if (selectedLocalDeviceId.value !== deviceId) deviceLocalWorkspaces.value = []
    selectedLocalDeviceId.value = deviceId
  }

  function selectedLocalDevice(): MyLocalDeviceVo | null {
    const id = selectedLocalDeviceId.value
    if (!id) return null
    return myDevices.value.localDevices.find((item) => item.deviceId === id) ?? null
  }

  function canCreateLocalDevices(): MyLocalDeviceVo[] {
    return myDevices.value.localDevices.filter((item) => item.canCreateLocal)
  }

  function setActiveSession(id: string | null) {
    activeSessionId.value = id
    persistLastSession(id)
  }

  /** 读取持久化的最后查看会话 ID（存储不可用时返回 null）。 */
  function getLastSessionId(): string | null {
    try {
      return localStorage.getItem(LAST_SESSION_KEY)
    } catch {
      return null
    }
  }

  /** 清除持久化的最后查看会话 ID（会话已删除/失效时调用）。 */
  function forgetLastSession() {
    persistLastSession(null)
  }

  function updateSession(id: string, updates: Partial<Session>) {
    const sid = String(id)
    const existing = sessionEntities.value.get(sid)
    // 子会话（子代理 / 边路任务）只存在于各自缓存：凭空补写会让托盘菜单把它当普通任务。
    if (!existing && isChildSession?.(sid)) return
    // 过滤旁路表里命中的会话（不在当前分组预览）被更新时，以旁路完整实体为底：
    // 否则只补出 { id, ...updates } 的残缺实体，过滤行优先读主表后标题 / 工作区会被抹掉。
    const base = existing ?? filterEntities.value.get(sid) ?? { id: sid }
    const next = normalizeSession({ ...base, ...updates, id: sid })
    if (updates.agentId != null) {
      next.agentId = normalizeId(updates.agentId)
    }
    upsertSessionEntity(next)
    if (filterEntities.value.has(sid)) {
      // 已更新进主表：旁路副本随之清除，避免残留旧快照（搜索命中也会因主表已有实体而跳过）
      const nextFilter = new Map(filterEntities.value)
      nextFilter.delete(sid)
      filterEntities.value = nextFilter
    }
    if (!existing && updates.executionMode && next.status !== 'ARCHIVED') {
      // Deep-link / loadSession for a session outside the current group preview：
      // 写入标准投影头部（原有行为），并登记分组元数据。已归档会话不进 ACTIVE 投影。
      injectSessionIntoStandardProjection(next)
    }
  }

  /**
   * 把预览外的主会话插进标准投影。深链首次写入走 updateSession；列表重建后实体还在、
   * 投影已被预览覆盖时，由 loadSession / 定位再调一次。
   */
  function injectSessionIntoStandardProjection(session: Session) {
    const sid = String(session.id)
    if (session.status === 'ARCHIVED') return
    if (session.sessionType && session.sessionType !== 'NORMAL') return
    if (!standardSessionIds.value.includes(sid)) {
      standardSessionIds.value = [sid, ...standardSessionIds.value]
    }
    const key = cloudGroupKey(session)
    if (!groupMeta.value.has(key)) {
      // 服务端列表尚未为该分组分页过；注入的这条不计入 loadedCount。
      // label 走推导名而不是裸 key：SIGNAL 这类系统分组（如从收件箱/轮询记录深链点入）
      // 会在服务端分页赶上之前闪一下原始 key。
      groupMeta.value.set(key, { label: formatCloudGroupLabel(key, session), total: 1, hasMore: false, loadedCount: 0 })
      groupMeta.value = new Map(groupMeta.value)
    }
  }

  function ensureSessionInStandardProjection(id: string) {
    const entity = sessionEntities.value.get(String(id))
    if (!entity) return
    injectSessionIntoStandardProjection(entity)
  }

  function updateSessionPhase(id: string, phase: TaskPhase, startedAt?: string) {
    const sid = String(id)
    getCtxSessionPhases().value.set(sid, phase)
    const existing = sessionEntities.value.get(sid)
    // 重试 / 新一轮从上一轮失败进入执行中：上一轮终态下发的 treeFailed 先清掉，
    // 否则侧栏「已失败」优先级高于「执行中」，会一直显示残留失败直到下一次终态。
    // 主会话的 send / retry 两条入口后端都会重发 session_tree_status 按当前相位重算
    // （子树确有失败会再置回 true）；其它入口（IM / OpenAPI 等）不重发，按「主会话在跑
    // 就先显示执行中」口径，待下一次终态发布纠正。
    const clearStaleTreeFailed = (phase === 'RUNNING' || phase === 'RESUMING')
      && existing?.phase === 'FAILED' && !!existing.treeFailed
    updateSession(id, {
      phase,
      running: ACTIVE_PHASES.has(phase),
      ...(startedAt ? { startedAt } : {}),
      ...(clearStaleTreeFailed ? { treeFailed: false } : {}),
    })
  }

  /**
   * 只登记实时相位，不落主会话实体。
   * 子代理会话只存在于 subagentCache（右侧子代理列表 / 子代理 Tab），把它的相位写进
   * sessionEntities 会凭空造出一条无标题、无 sessionType 的主会话，托盘菜单与未读角标
   * 都会把它当成普通任务统计（托盘「未读 → 未命名会话」即此来源）。
   */
  function markSessionPhaseOnly(id: string, phase: TaskPhase) {
    getCtxSessionPhases().value.set(String(id), phase)
  }

  /**
   * LOCAL 执行端上下线的实时同步（服务端 device_status 广播，技术方案 2026-11-05 §4.1-7）。
   * targetDeviceOnline 原本只是会话详情的请求时快照：桌面端退出后不推送的话，
   * 其他端（安卓/浏览器）的「在 xxx 上执行」横幅会一直停在旧态直到刷新。
   * 只改绑定该设备的 LOCAL 会话；未绑定/未登记会话本就是 null（不展示在线态），不动。
   * @returns 实际发生变化的会话数（测试/日志用）
   */
  function applyDeviceStatus(
    deviceId: string,
    online: boolean,
    deviceName?: string | null,
    clientType?: string | null,
    terminalHost?: string | null,
    autoApprove?: boolean | null,
  ): number {
    if (!deviceId) return 0
    const explicitType = clientType === 'electron' || clientType === 'cli' ? clientType : undefined
    // 执行端整体自动放行态（2026-12-30）：帧里缺省保持原值；离线一律清回 null
    const frameAutoApprove = typeof autoApprove === 'boolean' ? autoApprove : undefined
    // 终端主机快照（技术方案 2026-11-18 §4.8）：帧里没带 / 脏值时保持原值；离线帧一律清回 null
    const frameHost = typeof terminalHost === 'string'
      && (TERMINAL_HOST_AVAILABILITIES as readonly string[]).includes(terminalHost)
      ? terminalHost as TerminalHostAvailability
      : undefined
    let changed = 0
    for (const entity of [...sessionEntities.value.values()]) {
      if (entity.executionMode !== 'LOCAL') continue
      if ((entity.targetDeviceId ?? '') !== deviceId) continue
      const nextName = deviceName != null && deviceName !== '' ? deviceName : entity.targetDeviceName
      const nextType = explicitType ?? entity.executorClientType
      const nextHost = !online ? null : frameHost !== undefined ? frameHost : entity.terminalHost
      const nextAutoApprove = !online ? null : frameAutoApprove !== undefined ? frameAutoApprove : (entity.executorAutoApprove ?? null)
      if (
        entity.targetDeviceOnline === online
        && entity.targetDeviceName === nextName
        && entity.executorClientType === nextType
        && entity.terminalHost === nextHost
        && (entity.executorAutoApprove ?? null) === nextAutoApprove
      ) continue
      upsertSessionEntity({
        ...entity,
        targetDeviceOnline: online,
        targetDeviceName: nextName,
        executorClientType: nextType,
        executorAutoApprove: nextAutoApprove,
        terminalHost: nextHost,
      })
      changed++
    }
    // 设备重命名同样走 device_status 广播：同步刷新设备清单与本地工作区条目上的设备显示名
    // （会话实体之外，这两处也缓存了设备名）。名字缺省 / 空串不覆盖已有值。
    if (deviceName != null && deviceName !== '') {
      for (const device of myDevices.value.localDevices) {
        if (device.deviceId === deviceId && device.deviceName !== deviceName) {
          device.deviceName = deviceName
        }
      }
      for (const entry of localWorkspaces.value) {
        if (entry.targetDeviceId === deviceId && entry.targetDeviceName !== deviceName) {
          entry.targetDeviceName = deviceName
        }
      }
    }
    return changed
  }

  /**
   * 详情响应里的活跃时间不写回已在列表中的会话。
   * 侧栏按 treeLastActivityAt（缺省 updatedAt / createdAt）排序；点开只拉这一条详情，
   * 写回最新心跳时间会让它插到同档最前。列表顺序留到手动刷新，或执行态变化时再变。
   * 列表里还没有的会话（深链）仍采用详情时间，否则新行没有排序键。
   */
  function snapshotKeepingListOrder(current: Session | undefined, snapshot: Partial<Session>): Partial<Session> {
    if (!current) return snapshot
    const patch: Partial<Session> = { ...snapshot }
    delete patch.treeLastActivityAt
    if (current.updatedAt) delete patch.updatedAt
    if (current.createdAt) delete patch.createdAt
    return patch
  }

  /**
   * 合并请求期间可能已被 WS 更新的会话快照，避免迟到的 REST 响应覆盖实时 phase。
   * @returns 合并后实体上的最终 phase（实时 phase 优先）。调用方若有自己的 phase 镜像
   *          （如 TaskView.currentPhase 驱动的「执行中」徽标）必须采用该返回值，
   *          直接读快照字段会把徽标打回空态。
   */
  function updateSessionFromSnapshot(id: string, snapshot: Partial<Session>, phaseAtRequest?: TaskPhase): TaskPhase | undefined {
    const sid = String(id)
    const current = sessionEntities.value.get(sid)
    const patch = snapshotKeepingListOrder(current, snapshot)
    const livePhase = getCtxSessionPhases().value.get(sid)
    const phaseChangedWhileFetching = phaseAtRequest !== undefined
      && current?.phase !== undefined
      && current.phase !== phaseAtRequest
    if (livePhase || phaseChangedWhileFetching) {
      const phase = livePhase ?? current!.phase
      updateSession(id, { ...patch, phase, running: ACTIVE_PHASES.has(phase) })
    } else {
      updateSession(id, patch)
    }
    rememberPersistedContext({
      id: sid,
      contextTokens: snapshot.contextTokens,
      contextManifest: snapshot.contextManifest,
    })
    return sessionEntities.value.get(sid)?.phase
  }

  /**
   * REST 快照 phase 的写入入口（会话详情 / 子会话元数据补拉）：仅在没有更新的 WS 实时
   * phase 时生效。补拉请求常发于执行启动前，迟到响应带着旧 phase（IDLE）会把「执行中」
   * 打回空闲；实时值由 WS 事件在会话锁内登记，任何时刻都比快照新。
   * @returns 最终生效的 phase（实时值优先），供调用方同步自己的镜像（如 sending）。
   */
  function applySnapshotPhase(id: string, phase: TaskPhase, sessionType?: string | null): TaskPhase {
    const sid = String(id)
    const livePhase = getCtxSessionPhases().value.get(sid)
    if (livePhase) return livePhase
    // 子会话（子代理 / 边路任务）只记相位水位，不建主会话实体：它们各自的列表与未读
    // 都走 subagentCache / sideTaskCache，落进 sessionEntities 会污染主会话视图。
    if (sessionType != null && sessionType !== 'NORMAL') markSessionPhaseOnly(sid, phase)
    else updateSessionPhase(sid, phase)
    return phase
  }

  function getSessionPhase(id: string): TaskPhase | null {
    const sid = String(id)
    const cached = getCtxSessionPhases().value.get(sid)
    if (cached) return cached
    const session = sessions.value.find(s => String(s.id) === sid)
    return session?.phase ?? null
  }

  /** 收藏视图按 updated_at 倒序、id 倒序（与服务端 listFavoriteSessions 同序）插入本地投影。 */
  function sortFavoriteIds(ids: string[]): string[] {
    return [...ids].sort((a, b) => {
      const ua = sessionEntities.value.get(a)?.updatedAt ?? ''
      const ub = sessionEntities.value.get(b)?.updatedAt ?? ''
      if (ua !== ub) return ub.localeCompare(ua)
      return Number(b) - Number(a)
    })
  }

  /** 收藏 / 取消收藏：PATCH 成功后同步实体与收藏投影。返回是否成功。 */
  async function setSessionFavorite(id: string, favorite: boolean): Promise<boolean> {
    const sid = String(id)
    try {
      const { data } = await api.patch(`/sessions/${sid}`, { favorite })
      const isFavorite = data?.isFavorite != null ? !!data.isFavorite : favorite
      updateSession(sid, { isFavorite })
      if (isFavorite) {
        if (!favoriteSessionIds.value.includes(sid)) {
          favoriteSessionIds.value = sortFavoriteIds([sid, ...favoriteSessionIds.value])
        }
      } else {
        favoriteSessionIds.value = favoriteSessionIds.value.filter(x => x !== sid)
      }
      // 使早于本次写入发出的收藏列表响应作废：旧快照不得把刚完成的收藏/取消收藏盖回去
      fetchFavoriteSeq += 1
      favoritesLoading.value = false
      return true
    } catch {
      return false
    }
  }

  async function renameSession(id: string, title: string) {
    const { data } = await api.patch(`/sessions/${id}`, { title })
    if (data) {
      updateSession(id, { title: data.title, summary: data.summary })
    }
  }

  /** 更换/恢复会话头像（任务栏右键菜单）：null = 恢复默认磁贴 */
  async function updateSessionAvatar(id: string, avatarUrl: string | null) {
    const { data } = await api.patch(`/sessions/${id}`, { avatarUrl })
    if (data) {
      updateSession(id, { avatarUrl: data.avatarUrl ?? null })
    }
  }

  async function updateSessionModel(id: string, modelId: number) {
    const { data } = await api.patch(`/sessions/${id}`, { modelId })
    if (data) {
      updateSession(id, {
        modelId: data.modelId,
        modelName: data.modelName,
        modelSupportsVision: data.modelSupportsVision
      })
    }
  }

  async function updateSessionAgent(id: string, agentId: number) {
    const { data } = await api.patch(`/sessions/${id}`, { agentId })
    if (data) {
      updateSession(id, {
        agentId: normalizeId(data.agentId),
        agentName: data.agentName
      })
    }
  }

  function isDeleting(id: string): boolean {
    return deletingIds.value.has(String(id))
  }

  async function deleteSession(id: string): Promise<boolean> {
    const sid = String(id)
    if (deletingIds.value.has(sid)) return false
    // 删除前快照投影成员：已加载窗口计数同步 -1（C5，同归档口径）
    const wasInStandardWindow = standardSessionIds.value.includes(sid)
    const wasInArchivedWindow = archivedSessionIds.value.includes(sid)
    deletingIds.value = new Set(deletingIds.value).add(sid)
    try {
      const existing = sessionEntities.value.get(sid)
      await api.delete(`/sessions/${id}`)
      standardSessionIds.value = standardSessionIds.value.filter(x => x !== sid)
      archivedSessionIds.value = archivedSessionIds.value.filter(x => x !== sid)
      focusSessionIds.value = focusSessionIds.value.filter(x => x !== sid)
      favoriteSessionIds.value = favoriteSessionIds.value.filter(x => x !== sid)
      if (focusDoneIds.value.includes(sid)) {
        focusDoneIds.value = focusDoneIds.value.filter(x => x !== sid)
        focusDoneTotal.value = Math.max(0, focusDoneTotal.value - 1)
      }
      sessionEntities.value.delete(sid)
      sessionEntities.value = new Map(sessionEntities.value)
      if (existing) {
        const archived = existing.status === 'ARCHIVED'
        bumpGroupMetaForSession(existing, -1, archived, (archived ? wasInArchivedWindow : wasInStandardWindow) ? -1 : 0)
      }
      if (activeSessionId.value === sid) {
        activeSessionId.value = null
      }
      // 若删除的是持久化的最后查看会话，一并清除，避免下次冷启动恢复一个已删除会话
      if (getLastSessionId() === sid) {
        forgetLastSession()
      }
      // Clean up cached data
      dispatchBySession.value.delete(sid)
      purgeSessionRuntime(sid)
      if (viewingSideTaskId.value === Number(id)) {
        viewingSideTaskId.value = null
      }
      useDraftStore().clearDraftAndMark(`s:${sid}`)
      useDraftStore().clearDraftAndMark(`side:${sid}`)
      // 浏览器租约（方案 2026-12-14 §3.2/D7）：会话已删，显式收口其浏览器——LOCAL 由
      // hub 直停 sidecar（运行时目录在用户本机，只有前端能停）；CLOUD 是冗余兜底（后端
      // deleteSession 清理链已在 rmSync 前发过停止，后端对已删会话的补发帧静默处理，
      // 见 handleBrowserLiveStop），不产生伪 error。
      useBrowserLiveStore().stopBrowser(Number(sid))
      return true
    } catch {
      // 拦截器已提示失败；返回 false 供调用方停止后续跳转，避免删除失败仍表现为成功
      return false
    } finally {
      const next = new Set(deletingIds.value)
      next.delete(sid)
      deletingIds.value = next
    }
  }

  /** 未读 PUT 的按 sid in-flight 复用（技术方案 2026-12-29 §3.5）：内层不 reject，失败释放后可重试。 */
  const readInflight = new Map<string, Promise<void>>()
  /** fresh 调用（WS 新的未读信号）会替换当前在途 promise，旧 promise 收尾不得误删新条目。 */
  const readSeq = new Map<string, number>()

  function markAsRead(sessionId: string, options?: { fresh?: boolean }): Promise<void> {
    const key = String(sessionId)
    const cur = readInflight.get(key)
    if (cur && !options?.fresh) return cur
    const seq = (readSeq.get(key) ?? 0) + 1
    readSeq.set(key, seq)
    // 服务端 DB 是未读持久化权威：API 成功后再清本地；失败保留本地未读（下次拉取 / 兜底重试同步）
    const p = (async () => {
      try {
        await api.put(`/sessions/${key}/read`)
        const entity = sessionEntities.value.get(key)
        if (entity && entity.unread) {
          upsertSessionEntity({ ...entity, unread: false })
        }
      } catch {
        // Silent fail — next fetchSessions will sync
      } finally {
        if (readSeq.get(key) === seq) readInflight.delete(key)
      }
    })()
    readInflight.set(key, p)
    return p
  }

  /** 一次把这些主会话及其未归档边路任务标为已读。失败时本地未读保持不变。 */
  async function markTreesRead(sessionIds: string[]): Promise<boolean> {
    const ids = [...new Set(sessionIds.map(id => String(id)).filter(Boolean))]
    if (ids.length === 0) return true
    const marked = new Set<string>()
    try {
      const chunkSize = 500
      for (let i = 0; i < ids.length; i += chunkSize) {
        const chunk = ids.slice(i, i + chunkSize)
        const { data } = await api.put('/sessions/read', { ids: chunk.map(id => Number(id)) })
        const returned = Array.isArray(data?.ids) ? data.ids.map((id: unknown) => String(id)) : chunk
        for (const id of returned) marked.add(id)
      }
    } catch {
      return false
    }
    for (const id of marked) {
      const entity = sessionEntities.value.get(id)
      if (entity && (entity.unread || entity.treeUnread)) {
        upsertSessionEntity({ ...entity, unread: false, treeUnread: false })
      }
      clearSideTaskUnread(id)
    }
    return true
  }

  function applyRuntimeStatus(session: Session) {
    const sid = String(session.id)
    const status = session.runtimeStatus
    if (!session.running || !status) {
      setCompacting(sid, false)
      clearLlmRetry(sid)
      // FAILED 且 runtimeStatus 中持久化了 executionError 时恢复错误状态
      if (session.phase === 'FAILED' && status?.executionError) {
        setExecutionError(sid, status.executionError)
      }
      return
    }
    setCompacting(sid, Boolean(status.compacting))
    if (status.llmRetry) {
      setLlmRetry(sid, status.llmRetry)
    } else if (status.llmWaiting) {
      setLlmRetry(sid, status.llmWaiting)
    } else {
      clearLlmRetry(sid)
    }
  }

  function reset() {
    dispatchBySession.value.clear()
    sessionEntities.value = new Map()
    standardSessionIds.value = []
    archivedSessionIds.value = []
    focusSessionIds.value = []
    focusDoneIds.value = []
    focusDoneTotal.value = 0
    focusDoneHasMore.value = false
    focusDoneLoading.value = false
    groupMeta.value = new Map()
    archivedGroupMeta.value = new Map()
    sharedWorkspaceRoles.value = new Map()
    resetSharedWorkspaceNames()
    resetSharedWorkspaceAvatars()
    archivedLoaded.value = false
    focusLoaded.value = false
    favoriteSessionIds.value = []
    favoritesLoaded.value = false
    favoritesLoading.value = false
    archivingIds.value = new Set()
    deletingIds.value = new Set()
    loadingMoreGroups.value = new Set()
    activeSessionId.value = null
    loading.value = false
    archivedLoading.value = false
    focusLoading.value = false
    // 登出/换号：清掉持久化的最后查看会话，避免 B 账号冷启动去 fetch A 的会话
    forgetLastSession()
    myDevices.value = { localDevices: [], onlineClients: [] }
    selectedLocalDeviceId.value = null
    deviceLocalWorkspaces.value = []
    // 项目/工作区缓存同样按账号残留（2026-12-06 BUG-4）：条目含上一账号工作区路径与会话数，
    // 换号后选择器会直接回显 A 的项目列表；代次自增作废在途响应。
    cloudProjectsCache.value = null
    cloudProjectsEpoch += 1
    localWorkspaces.value = []
    // 按 sid 的在途去重容器随换号清空（旧在途 promise 的收尾由 seq token 挡住，不会删新账号条目）
    detailInflight.clear()
    detailSeq.clear()
    readInflight.clear()
    readSeq.clear()
  }

  return {
    // state
    sessionEntities,
    standardSessionIds,
    archivedSessionIds,
    focusSessionIds,
    favoriteSessionIds,
    favoritesLoaded,
    favoritesLoading,
    focusDoneIds,
    focusDoneTotal,
    focusDoneHasMore,
    focusDoneLoading,
    groupMeta,
    archivedGroupMeta,
    activeSessionId,
    loading,
    archivedLoading,
    focusLoading,
    loadingMoreGroups,
    archivingIds,
    deletingIds,
    archivedLoaded,
    focusLoaded,
    // computed
    sessions,
    archivedSessions,
    focusedSessions,
    favoriteSessions,
    activeSession,
    // actions
    sessionsByAgent,
    fetchSessions,
    loadMoreInGroup,
    getGroupMeta,
    isGroupLoadingMore,
    upsertSessionEntity,
    ensureFilterEntities,
    findFilterEntity,
    getSessionEntity,
    ensureSessionInStandardProjection,
    updateSessionTreeSignals,
    syncSessionPendingCount,
    isArchiving,
    isDeleting,
    archiveSession,
    archiveSessions,
    unarchiveSession,
    fetchArchivedSessions,
    fetchFocusSessions,
    fetchFavoriteSessions,
    setSessionFavorite,
    loadMoreFocusDone,
    fetchSessionDetail,
    fetchSession,
    createSession,
    fetchCloudProjects,
    cloudProjectsCache,
    invalidateCloudProjectsCache,
    refreshSharedWorkspaceRoles,
    getSharedWorkspaceRole,
    localWorkspaces,
    fetchLocalWorkspaces,
    myDevices,
    selectedLocalDeviceId,
    deviceLocalWorkspaces,
    fetchMyDevices,
    fetchDeviceLocalWorkspaces,
    selectLocalDevice,
    selectedLocalDevice,
    canCreateLocalDevices,
    setActiveSession,
    getLastSessionId,
    forgetLastSession,
    updateSession,
    updateSessionPhase,
    markSessionPhaseOnly,
    applyDeviceStatus,
    updateSessionFromSnapshot,
    applySnapshotPhase,
    getSessionPhase,
    getSessionDispatch,
    applySessionDispatch,
    renameSession,
    updateSessionAvatar,
    updateSessionModel,
    updateSessionAgent,
    deleteSession,
    markAsRead,
    markTreesRead,
    applyRuntimeStatus,
    bumpGroupMetaForSession,
    reset,
  }
}
