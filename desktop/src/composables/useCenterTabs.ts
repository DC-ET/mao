import { ref, computed, watch, effectScope, type Ref } from 'vue'
import type {
  Tab,
  SessionTabState,
  SessionCenterTabsState,
  CenterPaneId,
  CenterSplitOrientation,
  CenterPaneState,
} from '../types/file-browser'
import { clampCenterSplitRatio } from '../types/file-browser'
import type { SideTaskContextMode, SideTaskForkSource } from '../types/file-browser'
import type { FileChange } from '../types/chat'
import { getClosedSideTaskIds, markSideTaskClosed, unmarkSideTaskClosed, normalizeSideTaskTitle, type SideTaskSummary } from '../utils/side-task-tabs'
import { getPersistedActiveTab, persistActiveTab } from '../utils/center-active-tab'
import { clearPersistedCenterPanes, getPersistedCenterPanes, isRestorablePaneTabId, persistCenterPanes } from '../utils/center-panes'
import { persistCenterSplitLayout, readCenterSplitLayout } from '../utils/center-split-layout'
import { retargetTabPath, type WorkspacePathChange } from '../utils/workspace-tab-paths'
import { useSessionStore } from '../stores/session'

/**
 * 边路任务创建入口的预置：上下文继承方式 + 分叉来源（按轮分叉时带切点）+ 来源会话。
 * sourceSessionId 缺省 = 主会话；从边路任务发起时为该边路会话 id（新边路的父会话）。
 */
export interface SideTaskEntryOptions {
  contextMode?: SideTaskContextMode
  fork?: SideTaskForkSource
  sourceSessionId?: number
}

// Module-level singleton state
const sessionTabsMap = ref<Map<string, SessionTabState>>(new Map())
const currentSessionId = ref('')

/**
 * 流式状态不再参与分屏 / 移动判定（2026-12-10 完全放开，用户口径 1）：
 * WS 事件走模块级单例直达 Pinia store，订阅 owner 按会话固定（D20 'main:chat'），
 * 审批队列也是模块级（approvalQueue.ts）——流式连续性都不依赖面板实例。
 * 跨 Pane 移动的 remount 只丢实例级 UI 状态（startedAt 计时、滚动位置），
 * 重挂载由 useChat 会话 watcher 从 store 相位恢复 sending，机制上安全。
 * 原 D19 流式禁移注册表已删除（2026-12-10）。
 */
const CHAT_TAB: Tab = { id: 'chat', type: 'chat', title: '主会话' }

/**
 * 新建态（会话未创建）Tab 状态的占位 key。
 * 新建态没有 sessionId，但右侧文件树打开的文件页签等中心 Tab 仍需可寻址的状态载体：
 * 若对空 key 返回一次性对象，openFileTab 的写入随即丢失，中央区没有任何反应。
 * 占位状态只在本进程生命周期内有效，会话落地后 currentSessionId 切到真实 id 即让位。
 */
const NEW_TASK_TABS_KEY = '__new_task__'

/**
 * 还原窗口（center-pane-persistence §2 写点）：loadSession 还原链执行期间按会话 id 置位，
 * applyPersistedPanes 完成后清除（try/finally 保证异常路径也会清除）。
 * 窗口内该会话的 notifyTabsChanged 跳过 panes 落盘——还原链上有非 syncOnly 写点
 * （restoreActiveTab 命中、restoreTraceTab 内 openTraceTab），不抑制会把待还原的
 * 双 Pane 记录覆盖成单 Pane 中间态，apply 读到脏数据导致还原失效。
 * 按会话记（Set 而非全局布尔）：路由切换不互斥，前一个 loadSession 网络在途时用户
 * 点开会话 B，B 先 apply 完关窗；若用全局布尔，A 恢复后的中途写点不再被抑制，
 * 会把 A 的双 Pane 记录覆盖删掉（review-r1 I1）。
 * 激活态 recordActiveTabFor 不受影响，维持现有行为。
 */
const paneRestoreWindows = new Set<string>()

/** 仅 TaskView.loadSession 还原链使用：进入还原链前置位（按会话 id）。 */
export function openPaneRestoreWindow(sessionId: string): void {
  if (sessionId) paneRestoreWindows.add(sessionId)
}

/** applyPersistedPanes 结束（无论成败）后调用：关闭该会话的还原窗口并恢复正常落盘。 */
export function closePaneRestoreWindow(sessionId: string): void {
  if (sessionId) paneRestoreWindows.delete(sessionId)
}

// ===== Pane 状态机基础（分屏方案 §4）=====

/** 主 Pane / 次 Pane 的视觉顺序不变量：panes 数组顺序 === 视觉顺序，单 Pane 恒为 main。 */
const MAIN_PANE_ID: CenterPaneId = 'main'
const SECONDARY_PANE_ID: CenterPaneId = 'secondary'

/**
 * 会话 Tab 状态工厂：所有 `{ tabs: [], activeTabId: 'chat' }` 字面量初始化点的唯一收敛点
 * （§4.1）。新建态 / 无会话同样落到此工厂，保证运行期任何状态都带完整 Pane 字段。
 */
export function createSessionCenterTabsState(): SessionCenterTabsState {
  return {
    tabs: [],
    panes: [{ id: MAIN_PANE_ID, tabIds: [], activeTabId: 'chat' }],
    chatPaneId: MAIN_PANE_ID,
    activePaneId: MAIN_PANE_ID,
    orientation: 'horizontal',
    ratio: 0.5,
  }
}

/**
 * 归一化：任何会话状态进入内存前过一遍（§4.1）。
 * - 旧结构 `{ tabs, activeTabId }`（无 panes）迁移为单 Pane main 模型；
 * - 已是新结构时修复不变量：缺失字段补默认、ratio 钳制、pane 激活态悬空回退 chat。
 */
/** 旧结构（改造前）：只有 tabs + activeTabId，无 Pane 字段。 */
interface LegacySessionTabState {
  tabs?: Tab[]
  activeTabId?: string
  panes?: CenterPaneState[]
  chatPaneId?: CenterPaneId
  activePaneId?: CenterPaneId
  orientation?: CenterSplitOrientation
  ratio?: number
}

export function normalizeSessionTabState(input: unknown): SessionCenterTabsState {
  const legacy = input as Partial<LegacySessionTabState> | null
  const tabs = Array.isArray(legacy?.tabs) ? legacy!.tabs : []
  const rawActive = typeof legacy?.activeTabId === 'string' ? legacy!.activeTabId : 'chat'

  // 已带 Pane 结构：保留原值，仅做不变量修复
  if (legacy && Array.isArray(legacy.panes) && legacy.panes.length > 0
    && legacy.chatPaneId && legacy.activePaneId && legacy.orientation) {
    const panes = legacy.panes.map(p => ({
      id: p.id,
      tabIds: Array.isArray(p.tabIds) ? [...p.tabIds] : [],
      activeTabId: typeof p.activeTabId === 'string' ? p.activeTabId : 'chat',
    }))
    const state: SessionCenterTabsState = {
      tabs,
      panes,
      chatPaneId: legacy.chatPaneId,
      activePaneId: legacy.activePaneId,
      orientation: legacy.orientation,
      ratio: clampCenterSplitRatio(legacy.ratio),
    }
    repairStateInvariants(state, tabs)
    return state
  }

  // 旧结构迁移：全部 Tab 归入 main Pane（chat 隐式归属 main）
  return {
    tabs,
    panes: [{
      id: MAIN_PANE_ID,
      tabIds: tabs.map(t => t.id),
      activeTabId: rawActive,
    }],
    chatPaneId: MAIN_PANE_ID,
    activePaneId: MAIN_PANE_ID,
    orientation: 'horizontal',
    ratio: 0.5,
  }
}

/** 修复不变量（§4.2）：不抛错，按「能通过的最接近状态」修复。 */
function repairStateInvariants(state: SessionCenterTabsState, tabs: Tab[]): void {
  const validPaneIds = new Set<CenterPaneId>([MAIN_PANE_ID, SECONDARY_PANE_ID])
  // pane 去重 + 只留合法 id；空则补 main
  const seen = new Set<string>()
  let panes = state.panes.filter(p => validPaneIds.has(p.id) && !seen.has(p.id) && seen.add(p.id))
  if (panes.length === 0) panes = [{ id: MAIN_PANE_ID, tabIds: tabs.map(t => t.id), activeTabId: 'chat' }]
  state.panes = panes
  if (!validPaneIds.has(state.chatPaneId) || !panes.some(p => p.id === state.chatPaneId)) {
    state.chatPaneId = panes[0].id
  }
  if (!validPaneIds.has(state.activePaneId) || !panes.some(p => p.id === state.activePaneId)) {
    state.activePaneId = panes[0].id
  }
  if (state.orientation !== 'horizontal' && state.orientation !== 'vertical') {
    state.orientation = 'horizontal'
  }
  state.ratio = clampCenterSplitRatio(state.ratio)
  // pane 激活态悬空修复：非 chat 且不在本 pane tabIds 里 → 回退 chat（chat 不在本 pane 时再由调用方兜底）
  for (const p of panes) {
    if (p.activeTabId !== 'chat' && !p.tabIds.includes(p.activeTabId)) {
      p.activeTabId = 'chat'
    }
  }
  // 每个 tab 恰好归属一个 pane：多余归属清掉，无归属补到最后一个 pane
  const owned = new Set<string>()
  for (const p of panes) p.tabIds = p.tabIds.filter(id => {
    if (owned.has(id)) return false
    owned.add(id)
    return tabs.some(t => t.id === id)
  })
  for (const t of tabs) {
    if (!owned.has(t.id) && panes.length > 0) panes[panes.length - 1].tabIds.push(t.id)
  }
}

/**
 * 单 Pane 归一化（§4.2 不变量 10）：收敛为单 Pane 时剩余 Pane 归一化为 main，
 * 数组顺序 = 视觉顺序，焦点与 chat 归属随之迁移。
 */
function normalizeToSinglePane(state: SessionCenterTabsState, keepPaneId: CenterPaneId): void {
  const keep = state.panes.find(p => p.id === keepPaneId) || state.panes[0]
  state.panes = [{ id: MAIN_PANE_ID, tabIds: keep.tabIds, activeTabId: keep.activeTabId }]
  if (state.chatPaneId === keepPaneId) state.chatPaneId = MAIN_PANE_ID
  state.activePaneId = MAIN_PANE_ID
}

/**
 * 模块级边路任务 Tab 打开函数（供顶部搜索等脱离 TaskView 上下文的入口使用）。
 * 始终按显式 parentSessionId 操作模块级单例 Map，不依赖 currentSessionId——
 * 因此不受 router.push 异步加载会话的影响；restoreSideTaskTabs 只会合并数据、不重置已激活 Tab。
 */
export function openSideTaskTabFor(
  parentSessionId: string,
  sideSessionId: number,
  title: string,
  paneId?: CenterPaneId,
) {
  if (!parentSessionId || sideSessionId <= 0) return
  // 从搜索结果重新打开：清除「用户曾关闭」记录，保证刷新后 restoreSideTaskTabs 仍能恢复该 Tab
  unmarkSideTaskClosed(parentSessionId, sideSessionId)
  const sid = String(parentSessionId)
  let state = sessionTabsMap.value.get(sid)
  if (!state) {
    state = createSessionCenterTabsState()
    sessionTabsMap.value.set(sid, state)
  }
  const existing = state.tabs.find(t => t.type === 'side_task' && t.sideSessionId === sideSessionId)
  if (existing) {
    existing.title = normalizeSideTaskTitle(title)
    activateInPaneFor(state, paneId, existing.id)
  } else {
    const id = 'side:' + sideSessionId
    const targetPane = resolveTargetPane(state, paneId)
    state.tabs.push({ id, type: 'side_task', title: normalizeSideTaskTitle(title), sideSessionId })
    targetPane.tabIds.push(id)
    activateInPaneFor(state, paneId, id)
  }
  notifyTabsChanged(sid)
}

/**
 * 模块级子代理 Tab 打开函数（供设置页 / 深链等脱离 TaskView 上下文的入口使用）。
 * 与 openSideTaskTabFor 同口径：按显式 parentSessionId 写模块级 Tab 表。
 */
export function openSubagentTabFor(
  parentSessionId: string,
  childSessionId: number,
  title: string,
  paneId?: CenterPaneId,
) {
  if (!parentSessionId || childSessionId <= 0) return
  const sid = String(parentSessionId)
  let state = sessionTabsMap.value.get(sid)
  if (!state) {
    state = createSessionCenterTabsState()
    sessionTabsMap.value.set(sid, state)
  }
  const existing = state.tabs.find(t => t.type === 'subagent' && t.sideSessionId === childSessionId)
  if (existing) {
    existing.title = title || existing.title
    activateInPaneFor(state, paneId, existing.id)
  } else {
    const id = 'subagent:' + childSessionId
    const targetPane = resolveTargetPane(state, paneId)
    state.tabs.push({ id, type: 'subagent', title: title || '子代理', sideSessionId: childSessionId })
    targetPane.tabIds.push(id)
    activateInPaneFor(state, paneId, id)
  }
  notifyTabsChanged(sid)
}

/** 模块级写入的激活/新建统一收口（D17）：paneId 缺省 = 该会话焦点 Pane。 */
function activateInPaneFor(state: SessionTabState, paneId: CenterPaneId | undefined, tabId: string): CenterPaneState {
  const pane = resolveTargetPane(state, paneId)
  pane.activeTabId = tabId
  // 激活 chat = 转移 chat 归属到该 Pane（不变量 3/8）
  if (tabId === 'chat') state.chatPaneId = pane.id
  state.activePaneId = pane.id
  return pane
}

/** 解析目标 Pane（D17）：显式 paneId 优先；缺省 = 焦点 Pane；焦点非法回退 main。 */
function resolveTargetPane(state: SessionTabState, paneId?: CenterPaneId): CenterPaneState {
  const byId = paneId ? state.panes.find(p => p.id === paneId) : undefined
  if (byId) return byId
  const focused = state.panes.find(p => p.id === state.activePaneId)
  return focused || state.panes[0]
}

function findSideTaskTab(state: SessionTabState, sideSessionId: number) {
  const id = 'side:' + sideSessionId
  return state.tabs.find(t =>
    t.type === 'side_task' && (t.id === id || t.sideSessionId === sideSessionId)
  )
}

export function updateSideTaskTabTitleFor(parentSessionId: string, sideSessionId: number, title: string) {
  const state = sessionTabsMap.value.get(String(parentSessionId))
  if (!state) return
  const tab = findSideTaskTab(state, sideSessionId)
  if (!tab) return
  tab.title = normalizeSideTaskTitle(title)
  sessionTabsMap.value = new Map(sessionTabsMap.value)
}

/** 会话删除后清理其 Tab 状态（模块级单例 Map，供删除入口直接调用，无需组件上下文）。 */
export function removeSessionTabsFor(sessionId: string) {
  // 激活态记录先清：会话已不存在，恢复时无处可跳。放在 has() 判断之前，
  // 否则「内存无 Tab 但 localStorage 有记录」的会话（如从未打开过的会话被删）会残留。
  persistActiveTab(String(sessionId), null)
  // Pane 归属记录同样先清（同上理由，center-pane-persistence §2 清理链）
  clearPersistedCenterPanes(String(sessionId))
  if (!sessionTabsMap.value.has(sessionId)) return
  sessionTabsMap.value.delete(sessionId)
  // Map 内部变更不会自动触发 computed，需要替换 Map 引用
  sessionTabsMap.value = new Map(sessionTabsMap.value)
}

/**
 * 登出/换号时清空全部中心 Tab 状态：sessionId 是服务端自增数字，
 * 换号后 ID 碰撞会复活上一账号的 Tab 条。
 */
export function resetCenterTabs() {
  sessionTabsMap.value = new Map()
  currentSessionId.value = ''
}

/**
 * 打开「我的工作区」总览 Tab。供顶栏等脱离 TaskView 的入口使用。
 * sessionKey 缺省用当前会话；皆空时落到新建态占位键。
 */
export function openWorkspaceOverviewTabFor(sessionKey?: string, paneId?: CenterPaneId) {
  const key = sessionKey || currentSessionId.value || NEW_TASK_TABS_KEY
  let state = sessionTabsMap.value.get(key)
  if (!state) {
    state = createSessionCenterTabsState()
    sessionTabsMap.value.set(key, state)
  }
  const existing = state.tabs.find(t => t.type === 'workspace_overview')
  if (existing) {
    activateInPaneFor(state, paneId, existing.id)
  } else {
    const targetPane = resolveTargetPane(state, paneId)
    state.tabs.push({ id: 'workspace', type: 'workspace_overview', title: '我的工作区' })
    targetPane.tabIds.push('workspace')
    activateInPaneFor(state, paneId, 'workspace')
  }
  notifyTabsChanged(key)
}

/**
 * 打开浏览器直播 Tab（模块级，供 App.vue 等脱离 TaskView 上下文的入口使用）。
 *
 * 为什么不复用组件内 openBrowserLiveTab：它走 getSessionState() 读 currentSessionId，
 * 而 currentSessionId 由 useCenterTabs 的 watch(activeSessionId) 异步同步。画中画放大
 * 的入口在 router.push 之后立刻建 Tab，此刻 activeSessionId 还是旧会话——Tab 会写进
 * 旧会话并写脏它的激活态记录，目标会话里则没有 Tab（用户看到「会话切走了、Tab 没开」）。
 * 这里显式按 sessionId 落表，并从模块级 Map 直接取状态，不依赖任何组件实例。
 */
export function openBrowserLiveTabFor(sessionId: string, liveSessionId?: number | null, paneId?: CenterPaneId) {
  const sid = String(sessionId || '')
  if (!sid) return
  let state = sessionTabsMap.value.get(sid)
  if (!state) {
    state = createSessionCenterTabsState()
    sessionTabsMap.value.set(sid, state)
  }
  // 同会话重复打开清「用户曾关闭」无意义（直播 Tab 不参与该记账），直接激活/新建
  const existing = state.tabs.find(t => t.type === 'browser_live' && t.id === 'browser-live')
  if (existing) {
    existing.title = '浏览器'
    if (liveSessionId != null) existing.browserLiveSessionId = liveSessionId
    activateInPaneFor(state, paneId, existing.id)
  } else {
    const targetPane = resolveTargetPane(state, paneId)
    state.tabs.push({
      id: 'browser-live',
      type: 'browser_live',
      title: '浏览器',
      ...(liveSessionId != null ? { browserLiveSessionId: liveSessionId } : {}),
    })
    targetPane.tabIds.push('browser-live')
    activateInPaneFor(state, paneId, 'browser-live')
  }
  notifyTabsChanged(sid)
}

/**
 * 作废新建态（占位键）的 Tab 状态。
 * 占位条目写在模块级单例里、没有会话 id 可依，只增不删会在「新建态 → 会话 → 新建态」
 * 之间原样复用：重进新建态时复活上次新建态的文件页签并保持激活，中央区停在陈旧
 * FileViewer、把新建态唯一的居中 Composer 顶掉；换了工作区时还会用新 provider 读旧路径。
 * 由 TaskView 在进入新建态 / 新建态切换工作区选择时调用。
 */
export function resetNewTaskTabs() {
  if (!sessionTabsMap.value.has(NEW_TASK_TABS_KEY)) return
  sessionTabsMap.value.delete(NEW_TASK_TABS_KEY)
  // Map 内部变更不会自动触发 computed，需要替换 Map 引用
  sessionTabsMap.value = new Map(sessionTabsMap.value)
}

/**
 * Tab 数据变更后的统一收尾：替换 Map 引用让 computed 重新求值，并按需落盘激活态。
 *
 * 落盘只保留给「激活态真的变了」的入口（activeTabId 的 setter、各类 open*、activateTab、
 * closeTab/restoreActiveTab）。restoreSideTaskTabs / restoreSubagentTabs 只是合并 Tab
 * 数据、不动激活态，传 syncOnly 跳过落盘——否则它们会按此刻仍是 chat 的初始态写 null，
 * 把 restoreActiveTab 正要用的上一条记录擦掉。
 *
 * 注意 currentSessionId 可能尚未同步到目标会话（loadSession 中 setActiveSession 之后
 * 紧接着同步调用 restore*），因此按「本次变更涉及的会话」写入，而非只用 currentSessionId。
 */
function notifyTabsChanged(changedSessionId?: string, syncOnly = false) {
  const sid = changedSessionId || currentSessionId.value
  if (sid && !syncOnly) {
    const state = sessionTabsMap.value.get(sid)
    if (state) {
      // 焦点 Pane 的激活 Tab 才是「用户当前看到的 Tab」（§8.1）
      const focusedPane = state.panes.find(p => p.id === state.activePaneId) || state.panes[0]
      const activeId = focusedPane?.activeTabId || 'chat'
      const tab = activeId === 'chat' ? CHAT_TAB : state.tabs.find(t => t.id === activeId)
      recordActiveTabFor(sid, tab ?? CHAT_TAB)
      // Pane 归属持久化（center-pane-persistence §2）：该会话还原窗口内跳过，避免中途
      // 写点覆盖待还原记录；占位会话与单 Pane 中间态不落盘（persistCenterPanes 内部处理）。
      if (!paneRestoreWindows.has(sid)) persistSessionCenterPanes(sid, state)
    }
  }
  // Map 内部变更不会自动触发 computed，需要替换 Map 引用
  sessionTabsMap.value = new Map(sessionTabsMap.value)
}

/**
 * 把激活态写入 localStorage，供刷新 / 冷启动后 restoreSideTaskTabs 重建 Tab 时还原。
 *
 * 边路任务的锚点用 sideSessionId 而非 tab id：真实 Tab 的 id 由创建入口决定，
 * 本地新建走占位 id（side:-{timestamp}），updateSideTaskTab 又刻意不改 id（保持组件
 * 不重挂载）——记 id 会在刷新后匹配不到 restoreSideTaskTabs 重建出的 side:{realId} Tab。
 */
function recordActiveTabFor(sid: string, tab: Tab) {
  // 占位键不对应真实会话：不写 localStorage，避免刷新后按会话 id 还原时读到无关记录
  if (!sid || sid === NEW_TASK_TABS_KEY) return
  if (tab.type === 'chat' || tab.id === 'chat') {
    persistActiveTab(sid, null)
    return
  }
  // 边路占位 Tab（sideSessionId <= 0）尚未落库：记了也无处恢复，跳过
  if (tab.type === 'side_task' && (tab.sideSessionId == null || tab.sideSessionId <= 0)) return
  if ((tab.type === 'side_task' || tab.type === 'subagent') && tab.sideSessionId != null && tab.sideSessionId > 0) {
    persistActiveTab(sid, { type: tab.type, sideSessionId: tab.sideSessionId })
    return
  }
  persistActiveTab(sid, { type: tab.type, tabId: tab.id })
}

/**
 * 把某会话的当前 Pane 归属写入 localStorage（center-pane-persistence §2 写点）。
 * 写入前过滤：tabIds 只保留可还原 Tab（side / subagent / trace），文件类剔除；
 * chat 不进 tabIds（不变量 1/7），归属由 chatPaneId 表达；占位边路 Tab（sideSessionId<=0）
 * 的 id 形如 side:-{ts}，不含可还原前缀语义，按「存在于 tabs 且类型可还原」双重过滤剔除。
 * 过滤后 secondary 无可还原 Tab 时由 persistCenterPanes 删除 key（单屏不留脏数据）。
 */
function persistSessionCenterPanes(sid: string, state: SessionTabState): void {
  if (!sid || sid === NEW_TASK_TABS_KEY) return
  const restorable = new Set(
    state.tabs.filter(t => isRestorablePaneTabId(t.id)).map(t => t.id),
  )
  persistCenterPanes(sid, {
    panes: state.panes.map(p => ({
      id: p.id,
      tabIds: p.tabIds.filter(id => restorable.has(id)),
      activeTabId: restorable.has(p.activeTabId) ? p.activeTabId : 'chat',
    })),
    chatPaneId: state.chatPaneId,
    activePaneId: state.activePaneId,
  })
}

/**
 * 刷新 / 冷启动后按持久化记录套用 Pane 归属与焦点（center-pane-persistence §3）。
 * 必须在 restoreSideTaskTabs / restoreSubagentTabs / restoreTraceTab 之后调用：
 * 归属映射只对本次重建出来的 Tab 生效，未重建的 id（含已关闭边路任务）被剔除；
 * 过滤后某 Pane 为空且不拥有 chat → 收敛单屏并删除持久化记录。
 * 生效时按持久化 activePaneId / 各 pane.activeTabId 完整落焦点（唯一收口，
 * 不再补调 restoreActiveTab——其守卫在 apply 落焦点后必然短路）；
 * 窄窗（≤768 移动断点）跳过，拉宽后不自动恢复分屏（§9.2 既有口径）。
 * 返回是否套用了持久化分屏状态。
 */
function applyPersistedPanes(sid: string): boolean {
  const sidStr = String(sid || '')
  if (!sidStr || sidStr === NEW_TASK_TABS_KEY) return false
  const persisted = getPersistedCenterPanes(sidStr)
  if (!persisted || persisted.panes.length < 2) return false
  // 视口守卫：窄窗（≤768 移动断点）跳过，与 §9.2 窄窗降级同口径（该口径实际实现为
  // isMobileDevice 的 768 断点，非设计文档 D15 的 960×560；还原不比降级更宽松）。
  // 拉宽后不自动恢复分屏（既有口径）。
  const viewportOk = typeof window !== 'undefined' && window.innerWidth > 768
  if (!viewportOk) return false
  // state 缺失也要走收敛检查：[文件 | chat] 且无边路/轨迹还原时，还原链不会建出内存
  // 状态，提前 return 会跳过收敛、留下脏记录每次刷新重试（review-r1 B1 伴生路径）。
  let state = sessionTabsMap.value.get(sidStr)
  if (!state) {
    state = createSessionCenterTabsState()
    sessionTabsMap.value.set(sidStr, state)
  }

  const ids = new Set(state.tabs.map(t => t.id))
  // 归属以持久化记录为准；本次重建出来但不在记录中的可还原 Tab（如轨迹单例）保留在 main
  // 中间态——否则 repairStateInvariants 会把它们补到最后一个 Pane，违背刷新前归属。
  // 文件类 Tab（isRestorablePaneTabId=false）剔除——刷新即丢口径。
  // 注意 chat 可能归属 secondary，main 对应的不一定是 chatPane，按 id === 'main' 定位。
  const currentMainIds = state.panes[0]?.tabIds.filter(id => ids.has(id) && isRestorablePaneTabId(id)) ?? []
  const persistedChatIds = persisted.panes.find(p => p.id === persisted.chatPaneId)?.tabIds.filter(id => ids.has(id)) ?? []
  const persistedOtherIds = persisted.panes.find(p => p.id !== persisted.chatPaneId)?.tabIds.filter(id => ids.has(id)) ?? []
  const persistedKnown = new Set([...persistedChatIds, ...persistedOtherIds])
  const extraMainIds = currentMainIds.filter(id => !persistedKnown.has(id))
  const chatPane: CenterPaneState = {
    id: persisted.chatPaneId,
    tabIds: persisted.chatPaneId === 'main' ? [...persistedChatIds, ...extraMainIds] : persistedChatIds,
    activeTabId: 'chat',
  }
  const otherPane: CenterPaneState = {
    id: persisted.panes.find(p => p.id !== persisted.chatPaneId)!.id,
    tabIds: persisted.chatPaneId === 'secondary' ? [...persistedOtherIds, ...extraMainIds] : persistedOtherIds,
    activeTabId: 'chat',
  }
  // 各 Pane 的激活态按持久化记录还原（该 Tab 已重建才落；未重建回退 chat）
  for (const target of [chatPane, otherPane]) {
    const p = persisted.panes.find(pp => pp.id === target.id)
    if (p && p.activeTabId !== 'chat' && ids.has(p.activeTabId)) {
      target.activeTabId = p.activeTabId
    }
  }
  // 不拥有 chat 的 Pane 回退 'chat' 是非法态（chat 归属唯一）：回退到本 Pane 第一个 Tab
  if (chatPane.id !== otherPane.id && otherPane.activeTabId === 'chat') {
    otherPane.activeTabId = otherPane.tabIds[0]
  }

  // 收敛检查：任一 Pane 过滤后无 Tab 且不拥有 chat → 合并回单屏并删持久化记录。
  // 注意：chat 可能归属 secondary 且 tabIds 为空（[side | chat] 分屏），那是合法双屏；
  // 但 [文件 | chat] 类分屏刷新后文件 Tab 剔空，main 无 Tab 且不拥有 chat，必须收敛——
  // 否则留下永久空屏且每次刷新重新落盘，不自愈（review-r1 B1）。
  const emptyWithoutChat = (p: CenterPaneState) => p.tabIds.length === 0 && persisted.chatPaneId !== p.id
  if (emptyWithoutChat(chatPane) || emptyWithoutChat(otherPane)) {
    clearPersistedCenterPanes(sidStr)
    return false
  }

  // panes 数组顺序 === 视觉顺序：main 在前
  state.panes = chatPane.id === 'main' ? [chatPane, otherPane] : [otherPane, chatPane]
  state.chatPaneId = chatPane.id
  state.activePaneId = persisted.activePaneId
  repairStateInvariants(state, state.tabs)
  // 不递增 viewVersion：还原发生在刷新 / 冷启动后的全新挂载，KeepAlive 缓存为空，
  // 归属正确（key 含 paneId）即不出现假页签；viewVersion 是跨 Pane remount 的机制。
  persistSessionCenterPanes(sidStr, state)
  // 焦点同步（review-r1 I2）：apply 落焦点后按还原出的焦点 Pane 激活 Tab 补一次激活态
  // 记录，让 mao:center-active-tab:{sid} 与 panes 记录一致——否则还原链提前结束时
  // （如并发 loadSession，见窗口按会话置位的注释）两条记录源会分叉，下次刷新读错。
  const focusedPane = state.panes.find(p => p.id === state.activePaneId) || state.panes[0]
  const focusedId = focusedPane?.activeTabId || 'chat'
  const focusedTab = focusedId === 'chat' ? CHAT_TAB : state.tabs.find(t => t.id === focusedId)
  recordActiveTabFor(sidStr, focusedTab ?? CHAT_TAB)
  sessionTabsMap.value = new Map(sessionTabsMap.value)
  return true
}

// 仅注册一次：激活边路任务 Tab 时清除该边路任务的未读标记（按 sideSessionId 独立已读）。
// watch 注册在模块级 detached effectScope 中：否则它挂在首个调用组件的作用域上，
// 组件卸载（如切到 Settings）后 watch 永久失效但标志位仍为 true，已读逻辑彻底停摆。
// 数据源必须是模块级派生函数而非任一实例的 computed：setup 内创建的 computed 关联
// 组件 effect scope，组件卸载后该 computed 停止更新，watch 会读到陈旧值。
let sideTaskReadWatchRegistered = false
const sideTaskReadScope = effectScope(true)

/** 模块级派生：焦点 Pane 激活 Tab 的边路任务 ID（非 side_task Tab 返回 null）。 */
function resolveActiveSideTaskId(): number | null {
  const state = sessionTabsMap.value.get(currentSessionId.value)
  if (!state) return null
  const focusedPane = state.panes.find(p => p.id === state.activePaneId) || state.panes[0]
  const activeId = focusedPane?.activeTabId || 'chat'
  if (activeId === 'chat') return null
  const tab = state.tabs.find(t => t.id === activeId)
  return tab && tab.type === 'side_task' && tab.sideSessionId != null && tab.sideSessionId > 0
    ? tab.sideSessionId
    : null
}

function ensureSideTaskReadWatch() {
  if (sideTaskReadWatchRegistered) return
  sideTaskReadWatchRegistered = true
  const sessionStore = useSessionStore()
  sideTaskReadScope.run(() => {
    // 监听「激活 tab 的 sideSessionId」而非 tab 对象——
    // 占位 Tab（sideSessionId<=0）经 side_session_created 更新为真实 id 时 tab 对象引用不变，
    // 若只 watch activeTab 将不触发，导致 viewingSideTaskId 未同步、已查看的边路任务圆点无法消除。
    watch(resolveActiveSideTaskId, (sid) => {
      sessionStore.setViewingSideTask(sid)
      if (sid != null) {
        void sessionStore.markSideTaskRead(sid)
      }
    }, { immediate: true })
  })
}

export function useCenterTabs(activeSessionId: Ref<string | null>, paneId?: CenterPaneId) {
  const sessionStore = useSessionStore()
  // Sync currentSessionId with the provided ref
  watch(activeSessionId, (newId) => {
    const sid = newId ?? ''
    if (sid !== currentSessionId.value) {
      currentSessionId.value = sid
    }
  }, { immediate: true })

  /**
   * 取会话的 Tab 状态。sid 缺省用 currentSessionId；
   * 显式传 sid 给「调用方已知目标会话、但 currentSessionId 可能尚未同步」的还原入口用
   * （loadSession 里 setActiveSession 之后同步调用 restore*，watch 还没跑）。
   * 两者皆空（新建态）回落占位键，保证 openFileTab 等写入落到稳定状态上。
   * 用 || 而非 ??：显式传空串（openTraceTab 的 stateKeySid 链）同样要兜底，
   * 否则写入又落回一次性对象被丢弃。
   */
  function getSessionState(sid?: string): SessionTabState {
    const key = sid || currentSessionId.value || NEW_TASK_TABS_KEY
    let state = sessionTabsMap.value.get(key)
    if (!state) {
      state = createSessionCenterTabsState()
      sessionTabsMap.value.set(key, state)
    }
    return state
  }

  /**
   * 本实例的「默认 Pane」：显式 paneId 的实例固定该 Pane（Pane 内组件用）；
   * 缺省跟随会话焦点 Pane（TopNav 等全局入口用，D11）。焦点非法回退 main。
   */
  function resolveDefaultPane(state: SessionTabState): CenterPaneState {
    const byId = paneId ? state.panes.find(p => p.id === paneId) : undefined
    if (byId) return byId
    const focused = state.panes.find(p => p.id === state.activePaneId)
    return focused || state.panes[0]
  }

  /** 全局去重（D18）：按 tab.id 全会话查找；命中返回 Tab 与其归属 Pane。 */
  function findTabWithPane(state: SessionTabState, tabId: string): { tab: Tab; pane: CenterPaneState } | null {
    const tab = state.tabs.find(t => t.id === tabId)
    if (!tab) return null
    const pane = state.panes.find(p => p.tabIds.includes(tabId))
      // 激活态为 chat 不影响非 chat Tab 的归属查找；找不到归属时兜底焦点 Pane
      || state.panes.find(p => p.id === state.activePaneId)
      || state.panes[0]
    return { tab, pane }
  }

  /** 把「激活 tabId」落到指定 Pane；tabId === 'chat' 时同时转移 chat 归属。 */
  function activateInPane(state: SessionTabState, targetPaneId: CenterPaneId, tabId: string): void {
    const pane = state.panes.find(p => p.id === targetPaneId)
    if (!pane) return
    if (tabId === 'chat') {
      state.chatPaneId = targetPaneId
      pane.activeTabId = 'chat'
    } else if (pane.tabIds.includes(tabId)) {
      pane.activeTabId = tabId
    }
    state.activePaneId = targetPaneId
  }

  // ===== 派生状态（Pane 视图）=====

  const panes = computed<CenterPaneState[]>(() => getSessionState().panes)
  const activePaneId = computed<CenterPaneId>(() => getSessionState().activePaneId)
  const chatPaneId = computed<CenterPaneId>(() => getSessionState().chatPaneId)
  const orientation = computed<CenterSplitOrientation>(() => getSessionState().orientation)
  const ratio = computed<number>(() => getSessionState().ratio)

  const tabs = computed<Tab[]>(() => {
    const state = getSessionState()
    const viewPane = resolveDefaultPane(state)
    // Pane 视图：chat 在首位（不变量 8），后跟本 Pane 的 tabIds；全局集合并未变，
    // 这里只做展示投影——面板/编辑等写操作仍直接操作 state.tabs
    const paneTabs = viewPane.tabIds
      .map(id => state.tabs.find(t => t.id === id))
      .filter((t): t is Tab => t != null)
    return [CHAT_TAB, ...paneTabs]
  })

  /** 全局 Tab 集合（含 chat 外的全部 Tab，不分 Pane）：分屏可用性判定等宿主用。 */
  const allTabs = computed<Tab[]>(() => getSessionState().tabs)

  const activeTabId = computed<string>({
    get: () => resolveDefaultPane(getSessionState()).activeTabId || 'chat',
    set: (val: string) => {
      const state = getSessionState()
      activateInPane(state, resolveDefaultPane(state).id, val)
      notifyTabsChanged()
    }
  })

  const activeTab = computed<Tab>(() => {
    const state = getSessionState()
    const id = resolveDefaultPane(state).activeTabId || 'chat'
    if (id === 'chat') return CHAT_TAB
    return state.tabs.find(t => t.id === id) || CHAT_TAB
  })

  // 用户实际查看的边路任务：激活 side_task Tab 时清除其未读；切到其他 Tab 时记录为 null。
  // 完成事件据此判断是否标未读（不再以父会话激活推断已读）。
  ensureSideTaskReadWatch()

  /**
   * 指定 Pane 的 TabBar 视图投影（分屏 §5.3：双 Pane 时每个 Pane 独立 Tab 栏）。
   * 形状与 `tabs` 投影一致：chat 在首位，后跟该 Pane 的 tabIds。Pane 不存在时回退焦点 Pane。
   * BUG-修复：chat 页签只渲染在 chatPaneId 所属 Pane——chat 归属唯一（D4），
   * 给非归属 Pane 渲染假 chat 页签会得到「点了没反应」的死页签（无实例可激活），
   * 还会经 activateTab('chat') 把 chat 归属偷偷拉回该 Pane。
   */
  function paneView(target: CenterPaneId): Tab[] {
    const state = getSessionState()
    const pane = state.panes.find(p => p.id === target) || resolveDefaultPane(state)
    const paneTabs = pane.tabIds
      .map(id => state.tabs.find(t => t.id === id))
      .filter((t): t is Tab => t != null)
    return [CHAT_TAB, ...paneTabs].filter(t => t.type !== 'chat' || state.chatPaneId === pane.id)
  }

  /** 指定 Pane 的激活 Tab id（空 Pane 归一化后不会出现，兜底 'chat'）。 */
  function paneActiveTabId(target: CenterPaneId): string {
    const state = getSessionState()
    const pane = state.panes.find(p => p.id === target) || resolveDefaultPane(state)
    return pane.activeTabId || 'chat'
  }

  // ===== Pane 状态机 API（分屏方案 §4.3）=====

  /** 切换焦点 Pane：只改 activePaneId，不改任何 Tab 归属（§8.1）。 */
  function setActivePane(target: CenterPaneId): void {
    const state = getSessionState()
    if (!state.panes.some(p => p.id === target)) return
    state.activePaneId = target
    notifyTabsChanged()
  }

  /**
   * 把 tabId 拆分到新 Pane（§6.2）：edge 决定方向与数组位置。
   * 返回 false 表示拆分不成立（源 Pane 会变空、tab 不存在或双 Pane 已满）。
   */
  function splitPane(tabId: string, edge: 'left' | 'right' | 'top' | 'bottom'): boolean {
    const state = getSessionState()
    if (state.panes.length >= 2) return false
    const orientation: CenterSplitOrientation = edge === 'left' || edge === 'right' ? 'horizontal' : 'vertical'
    const insertBefore = edge === 'left' || edge === 'top'
    const commitSplit = (newPane: CenterPaneState, sourcePane: CenterPaneState) => {
      if (insertBefore) {
        const srcIdx = state.panes.indexOf(sourcePane)
        state.panes.splice(srcIdx, 0, newPane)
      } else {
        state.panes.push(newPane)
      }
      // 不变量 11：ratio 始终表示数组第一项占比；拆分时恢复上次分屏比例偏好
      //（D14 / §9.1「方向与比例偏好供下次分屏使用」；工具函数内部已做 0.25–0.75
      // 钳制与无偏好回退 0.5）。方向仍由落点 edge 决定（§6.2），不读偏好。
      state.orientation = orientation
      state.ratio = readCenterSplitLayout().ratio
      // BUG-N3：拆分本身也是用户操作——落点 edge 决定的新方向与恢复的偏好比例
      // 立即写入持久化，作为该会话此后 splitRatio 调整的基线（不依赖状态投影 watch）。
      persistCenterSplitLayout({ orientation, ratio: state.ratio })
      state.activePaneId = newPane.id
      notifyTabsChanged()
    }

    if (tabId === 'chat') {
      // chat 拆分：只转移 chatPaneId，chat 不进 tabIds（不变量 1/7）
      const srcPane = state.panes.find(p => p.id === state.chatPaneId)
      if (!srcPane) return false
      // 源 Pane 移走 chat 后必须仍有 Tab，否则变空 → 拆分不成立（§6.2 规则 6）
      if (srcPane.tabIds.length === 0) return false
      const newPane: CenterPaneState = { id: SECONDARY_PANE_ID, tabIds: [], activeTabId: 'chat' }
      state.chatPaneId = newPane.id
      if (srcPane.activeTabId === 'chat') {
        srcPane.activeTabId = srcPane.tabIds[srcPane.tabIds.length - 1]
      }
      commitSplit(newPane, srcPane)
      return true
    }

    const found = findTabWithPane(state, tabId)
    if (!found) return false
    const { pane } = found
    // 源 Pane 移走该 Tab 后变空（且不拥有 chat）→ 拆分不成立（§6.2 规则 6）
    const remaining = pane.tabIds.filter(id => id !== tabId)
    if (state.chatPaneId !== pane.id && remaining.length === 0) return false
    const newPane: CenterPaneState = { id: SECONDARY_PANE_ID, tabIds: [tabId], activeTabId: tabId }
    // 移除源归属
    pane.tabIds = remaining
    if (pane.activeTabId === tabId) {
      pane.activeTabId = remaining.length > 0 ? remaining[remaining.length - 1] : 'chat'
    }
    commitSplit(newPane, pane)
    return true
  }

  /**
   * 跨 Pane 移动 Tab（§4.4）：一次原子完成移动 + 焦点 + 空源收敛，
   * 只调一次 notifyTabsChanged，绝不走 closeTab（避免 side_task 误标记）。
   * chat 移动只转移 chatPaneId（D4）。
   */
  function moveTabToPane(input: {
    tabId: string
    fromPaneId: CenterPaneId
    toPaneId: CenterPaneId
    targetTabId?: string
    place?: 'before' | 'after'
  }): boolean {
    const state = getSessionState()
    const from = state.panes.find(p => p.id === input.fromPaneId)
    const to = state.panes.find(p => p.id === input.toPaneId)
    if (!from || !to || from.id === to.id) return false

    if (input.tabId === 'chat') {
      // chat 移动：只转移 chatPaneId，chat 不进 tabIds（D4 / 不变量 7）
      if (state.chatPaneId !== from.id) return false
      // 锚点只影响视觉（chat 在 Pane 内恒为首位，不变量 8），不进 tabIds
      // 源 Pane 移走 chat 后变空（tabIds 已空）→ 移动后删除源 Pane
      const srcEmptyAfter = from.tabIds.length === 0
      state.chatPaneId = to.id
      to.activeTabId = 'chat'
      from.activeTabId = from.tabIds.length > 0 ? from.tabIds[from.tabIds.length - 1] : 'chat'
      state.activePaneId = to.id
      if (srcEmptyAfter) {
        state.panes = state.panes.filter(p => p.id !== from.id)
        normalizeToSinglePane(state, to.id)
      }
      notifyTabsChanged()
      return true
    }

    const tab = state.tabs.find(t => t.id === input.tabId)
    if (!tab) return false
    const fromIdx = from.tabIds.indexOf(input.tabId)
    if (fromIdx === -1) return false
    // 目标锚点校验：锚点必须存在于目标 Pane
    if (input.targetTabId != null && !to.tabIds.includes(input.targetTabId)) return false
    from.tabIds.splice(fromIdx, 1)
    // 跨 Pane 移动必然 remount（§5.3）：递增 viewVersion 防陈旧 KeepAlive 复用
    tab.viewVersion = (tab.viewVersion ?? 0) + 1
    if (input.targetTabId != null) {
      const anchorIdx = to.tabIds.indexOf(input.targetTabId)
      to.tabIds.splice(input.place === 'before' ? anchorIdx : anchorIdx + 1, 0, input.tabId)
    } else {
      to.tabIds.push(input.tabId)
    }
    to.activeTabId = input.tabId
    from.activeTabId = from.tabIds.length > 0
      ? from.tabIds[Math.min(fromIdx, from.tabIds.length - 1)]
      : 'chat'
    state.activePaneId = to.id
    if (from.tabIds.length === 0 && state.chatPaneId !== from.id) {
      // 源 Pane 变空（不拥有 chat）：删除并归一化（焦点已在目标 Pane）
      state.panes = state.panes.filter(p => p.id !== from.id)
      normalizeToSinglePane(state, to.id)
    }
    notifyTabsChanged()
    return true
  }

  /**
   * 收敛到指定 Pane（§4.4 / §9.2）：保留该 Pane 及其激活 Tab，另一 Pane 的非 chat Tab
   * 按原顺序追加；必要时转移 chat 归属；最终归一化为 main。不触发 markSideTaskClosed。
   */
  function collapseToPane(target: CenterPaneId): void {
    const state = getSessionState()
    if (state.panes.length < 2) return
    const keep = state.panes.find(p => p.id === target)
    const other = state.panes.find(p => p.id !== target)
    if (!keep || !other) return
    keep.tabIds.push(...other.tabIds)
    if (state.chatPaneId === other.id) state.chatPaneId = keep.id
    state.panes = [keep]
    normalizeToSinglePane(state, keep.id)
    notifyTabsChanged()
  }

  /** 关闭分屏（D13）：保留视觉第一个 Pane，第二个 Pane 的 Tab 按原顺序合并过去。 */
  function closeSplit(): void {
    const state = getSessionState()
    if (state.panes.length < 2) return
    const first = state.panes[0]
    const second = state.panes[1]
    first.tabIds.push(...second.tabIds)
    if (state.chatPaneId === second.id) {
      state.chatPaneId = first.id
      first.activeTabId = second.activeTabId === 'chat' ? 'chat' : first.activeTabId
    }
    state.panes = [first]
    normalizeToSinglePane(state, first.id)
    notifyTabsChanged()
  }

  /** 切换布局方向（horizontal = 左右 / vertical = 上下）。 */
  function setSplitOrientation(next: CenterSplitOrientation): void {
    const state = getSessionState()
    state.orientation = next === 'vertical' ? 'vertical' : 'horizontal'
    // BUG-N3：持久化写点收敛到用户操作出口（D14 / §9.1）——方向是用户上次的选择，
    // 供下次分屏使用；会话切换 / 工厂初始化不经过这里，不会覆盖已保存偏好。
    persistCenterSplitLayout({ orientation: state.orientation, ratio: state.ratio })
    notifyTabsChanged()
  }

  /** 更新分隔条比例（0.25–0.75 钳制，§4.2 不变量 9）。 */
  function setSplitRatio(next: number): void {
    const state = getSessionState()
    state.ratio = clampCenterSplitRatio(next)
    // BUG-N3：持久化写点收敛到用户操作出口——比例是用户上次拖出的偏好，
    // 供下次分屏使用；会话切换 / 工厂初始化不经过这里，不会覆盖已保存偏好。
    persistCenterSplitLayout({ orientation: state.orientation, ratio: state.ratio })
    // 比例调整不落激活态记录，也无 Tab 变化，只替换 Map 引用刷新 computed
    sessionTabsMap.value = new Map(sessionTabsMap.value)
  }

  /**
   * Pane 内激活（§4.2 不变量 12）：所有改动「Pane 激活 Tab」的写路径的唯一出口。
   * tabId === 'chat' 时同时转移 chat 归属到该 Pane。
   */
  function activateInPaneAndFocus(pane: CenterPaneId, tabId: string): void {
    const state = getSessionState()
    activateInPane(state, pane, tabId)
    notifyTabsChanged()
  }

  // ===== 打开类 API（全局去重 D18 + 默认落点焦点 Pane）=====

  /**
   * 激活已存在的 Tab：聚焦其归属 Pane 并激活该 Tab（D18 跨 Pane 激活）。
   * 归属缺失（不变量被外力破坏）时补进默认 Pane，避免激活悬空。
   */
  function activateExistingTab(state: SessionTabState, tab: Tab): void {
    let owner = state.panes.find(p => p.tabIds.includes(tab.id))
    if (!owner) {
      owner = resolveDefaultPane(state)
      if (!owner.tabIds.includes(tab.id)) owner.tabIds.push(tab.id)
    }
    activateInPane(state, owner.id, tab.id)
  }

  /** 新建 Tab 的统一插入点：tabs 集合 + 默认 Pane 归属 + 激活（不变量 12）。 */
  function insertNewTab(state: SessionTabState, tab: Tab): void {
    const targetPane = resolveDefaultPane(state)
    state.tabs.push(tab)
    targetPane.tabIds.push(tab.id)
    activateInPane(state, targetPane.id, tab.id)
  }

  function openFileTab(filePath: string, title: string, workspaceRoot?: string) {
    const state = getSessionState()
    const root = workspaceRoot || undefined
    // 同一相对路径在不同工作区里是不同文件，不能互相顶掉
    const existing = state.tabs.find(t =>
      t.type === 'file' && t.filePath === filePath && (t.workspaceRoot || undefined) === root,
    )
    if (existing) {
      // Increment version to force remount, ensuring latest file content is loaded
      existing.version = (existing.version ?? 0) + 1
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    const id = root ? `file:${root}:${filePath}` : 'file:' + filePath
    insertNewTab(state, { id, type: 'file', title, filePath, version: 0, ...(root ? { workspaceRoot: root } : {}) })
    notifyTabsChanged()
  }

  /**
   * 打开 Agent 发送文件（send_file 投递）的文件预览 Tab。
   * 以 `key`（缺省回退 url）作为唯一键去重，filePath 取展示文件名供格式分发与代码高亮识别。
   * 活引用（2026-11-20 §5.2）：`url` 是渲染期解析出来的取数地址（形态 A 含 token），不能拿来
   * 做 id——token 轮换会开出重复页签，且 id 会经 recordActiveTabFor 明文写进 localStorage
   * （见 auth-storage 对 token 落盘的既定约束）。调用方传稳定 key（形态 A 用 ref 身份）。
   */
  function openDeliveryFileTab(delivery: {
    url: string
    filename: string
    mime?: string
    key?: string
    /** 快照字节数：中心预览超过 20MB 只提示下载（2026-11-25 D6）。 */
    bytes?: number
    /** 快照 id：下载时换短时票据（R6）。 */
    fileId?: string
  }) {
    if (!delivery.url) return
    const state = getSessionState()
    const id = `delivery:${delivery.key ?? delivery.url}`
    const title = delivery.filename || '文件预览'
    const normalizedMime = delivery.mime?.trim() || undefined
    const existing = state.tabs.find(t => t.id === id)
    if (existing) {
      existing.title = title
      existing.filePath = title
      existing.deliveryUrl = delivery.url
      if (normalizedMime) {
        existing.deliveryMime = normalizedMime
      } else {
        delete existing.deliveryMime
      }
      if (delivery.bytes != null) existing.deliveryBytes = delivery.bytes
      else delete existing.deliveryBytes
      if (delivery.fileId != null) existing.deliveryFileId = delivery.fileId
      else delete existing.deliveryFileId
      existing.version = (existing.version ?? 0) + 1
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    insertNewTab(state, {
      id,
      type: 'file',
      title,
      filePath: title,
      deliveryUrl: delivery.url,
      ...(normalizedMime ? { deliveryMime: normalizedMime } : {}),
      ...(delivery.bytes != null ? { deliveryBytes: delivery.bytes } : {}),
      ...(delivery.fileId != null ? { deliveryFileId: delivery.fileId } : {}),
      version: 0,
    })
    notifyTabsChanged()
  }

  function quoteRevisionFor(path: string): number {
    const workspace = sessionStore.getSessionEntity(currentSessionId.value)?.workspace
      || sessionStore.activeSession?.workspace
      || ''
    if (!workspace) return 0
    return sessionStore.fileQuoteRevision(workspace, path)
  }

  function openDiffTab(change: FileChange, title?: string, opts?: { source?: 'tool' | 'git'; idPrefix?: string }) {
    const state = getSessionState()
    const filePath = change.path
    const source = opts?.source || 'tool'
    // idPrefix 可由调用方整体接管（提交 diff 用 `git-commit-diff:<hash>:` 与工作区 diff 隔离，
    // 避免同路径文件互相顶掉）；缺省时沿用 source 推导的现有规则，回归不变。
    const idPrefix = opts?.idPrefix || (source === 'git' ? 'git-diff:' : 'diff:')
    const existing = state.tabs.find(t => t.id === idPrefix + filePath || (t.type === 'diff' && t.filePath === filePath && t.id.startsWith(idPrefix)))
    if (existing) {
      existing.fileChange = { ...change }
      existing.quoteRevision = quoteRevisionFor(filePath)
      existing.title = title || existing.title
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    const fileName = filePath.split(/[/\\]/).pop() || filePath
    const tabTitle = title || (source === 'git' ? `${fileName} (Git)` : `${fileName} (变更)`)
    const id = idPrefix + filePath
    insertNewTab(state, {
      id,
      type: 'diff',
      title: tabTitle,
      filePath,
      fileChange: { ...change },
      quoteRevision: quoteRevisionFor(filePath),
    })
    notifyTabsChanged()
  }

  function findSubagentTab(state: SessionTabState, childSessionId: number) {
    const id = 'subagent:' + childSessionId
    return state.tabs.find(t =>
      t.type === 'subagent' && (t.id === id || t.sideSessionId === childSessionId)
    )
  }

  /**
   * 打开边路任务 Tab。如果已存在则直接激活。
   * 传入 sideSessionId=0 表示"待创建"状态。
   * 占位 Tab 的 id 可能是 side:-{timestamp}，需按 sideSessionId 字段匹配。
   * opts 为创建入口预置的上下文继承方式与分叉来源，只对**还没发出首条消息的占位 Tab** 生效：
   * 复用占位 Tab 时整体覆写，把上一次入口留下的 fork / summary 残留清掉。
   * 已是真实会话的 Tab 只激活——那里 contextMode 早已用完，forkFrom 是纯展示字段，
   * 覆写会把分叉来源（Tab hover）清掉。
   */
  function openSideTaskTab(sideSessionId: number, title: string, opts: SideTaskEntryOptions = {}) {
    // 检查器 / 左侧列表重开曾关闭的边路任务时清「用户曾关闭」记录，否则退出重开
    // 后 restoreSideTaskTabs 会因 closed 标记把 Tab 再次藏掉（搜索入口
    // openSideTaskTabFor 一直有此清理，此处补齐同一语义）。占位（<=0）内部自会跳过。
    if (sideSessionId > 0) unmarkSideTaskClosed(currentSessionId.value, sideSessionId)
    const state = getSessionState()
    const existing = findSideTaskTab(state, sideSessionId)
    if (existing) {
      if (existing.sideSessionId == null || existing.sideSessionId <= 0) {
        // 复用已存在的占位 Tab：整体覆写预置，避免半更新状态
        existing.contextMode = opts.contextMode ?? 'none'
        existing.forkFrom = opts.fork ?? undefined
        existing.sourceSessionId = opts.sourceSessionId
      }
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    const id = 'side:' + sideSessionId
    insertNewTab(state, {
      id, type: 'side_task', title: normalizeSideTaskTitle(title), sideSessionId,
      contextMode: opts.contextMode ?? 'none',
      ...(opts.fork ? { forkFrom: opts.fork } : {}),
      ...(opts.sourceSessionId != null ? { sourceSessionId: opts.sourceSessionId } : {}),
    })
    notifyTabsChanged()
  }

  /**
   * 原子覆写边路任务 Tab 的分叉预置（contextMode + 切点 + 来源会话）。fork 传 null 表示清除切点。
   * 三者描述同一次创建入口，一次写完，避免出现「contextMode 是 fork 但没有切点」
   * 或「上次来源残留到本次新建」的半更新状态。
   */
  function setSideTaskFork(tabId: string, opts: SideTaskEntryOptions) {
    const state = getSessionState()
    const tab = state.tabs.find(t => t.id === tabId)
    if (!tab || tab.type !== 'side_task') return
    tab.contextMode = opts.contextMode ?? 'none'
    tab.forkFrom = opts.fork ?? undefined
    tab.sourceSessionId = opts.sourceSessionId
    notifyTabsChanged()
  }

  /**
   * 打开轨迹 Tab（run 轨迹透视）。
   * traceSessionId 缺省或等于主会话时用单例 id 'trace'（主会话自身的 run）；
   * 边路 / 子代理会话用 'trace:{sid}'，同一中心 Tab 条里可与主轨迹并存，标题带来源任务名。
   * opts.stateKeySid 显式传主会话 id（currentSessionId 可能尚未同步的还原入口用）；
   * opts.title 仅新建时生效，复用已存在的 Tab 不改标题。
   * 刷新还原依赖它：持久化类型是 trace 时，restoreActiveTab 只按 id 在已有 tabs 里找，
   * 不先建出来就永远留在主会话。
   */
  function openTraceTab(traceSessionId?: string, opts?: { stateKeySid?: string; title?: string }) {
    const key = opts?.stateKeySid ?? currentSessionId.value
    const state = getSessionState(key)
    const target = traceSessionId || key
    const id = target === key ? 'trace' : 'trace:' + target
    const existing = state.tabs.find(t => t.type === 'trace' && t.id === id)
    if (existing) {
      existing.traceSessionId = target
      activateExistingTab(state, existing)
    } else {
      insertNewTab(state, { id, type: 'trace', title: opts?.title || '轨迹', traceSessionId: target })
    }
    notifyTabsChanged(key)
  }

  /**
   * 打开文件管理器 Tab（单例 id 'file-manager'，每会话一个）。
   * 已存在则直接激活；不随刷新重建（与 file/diff/trace 一致，恢复激活态匹配不到就留 chat）。
   */
  function openFileManagerTab() {
    const state = getSessionState()
    // 只认会话自己的文件管理。总览打开的是带 workspaceRoot 的另一批页签，不能被这次打开顶掉。
    const existing = state.tabs.find(t => t.id === 'file-manager')
    if (existing) {
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    insertNewTab(state, { id: 'file-manager', type: 'file_manager', title: '文件管理' })
    notifyTabsChanged()
  }

  /**
   * 打开浏览器直播 Tab（方案 2026-11-20 v2 D10，单例 id 'browser-live'，每会话一个）。
   * 入口：输入框上方 chip（显式传本会话 id）、画中画窗口双击放大（跟随最近活跃直播）。
   * `liveSessionId` 显式给出时写进 Tab 并由 CenterTabContainer 传给视图 —— 不传则视图
   * 跟随 store.activeSessionId（「最近活跃直播」，画中画放大沿用）。
   */
  function openBrowserLiveTab(liveSessionId?: number | null) {
    const state = getSessionState()
    const existing = state.tabs.find(t => t.type === 'browser_live' && t.id === 'browser-live')
    if (existing) {
      existing.title = '浏览器'
      if (liveSessionId != null) existing.browserLiveSessionId = liveSessionId
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    insertNewTab(state, {
      id: 'browser-live',
      type: 'browser_live',
      title: '浏览器',
      ...(liveSessionId != null ? { browserLiveSessionId: liveSessionId } : {}),
    })
    notifyTabsChanged()
  }

  /** 打开某个工作区目录自己的文件管理页签（每个目录一个，与当前会话的文件管理并存）。 */
  function openWorkspaceFileManagerTab(entry: { path: string; name: string }) {
    if (!entry.path) return
    const state = getSessionState()
    const id = 'fm:' + entry.path
    const existing = state.tabs.find(t => t.id === id)
    if (existing) {
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    insertNewTab(state, {
      id,
      type: 'file_manager',
      title: `文件 · ${entry.name}`,
      workspaceRoot: entry.path,
    })
    notifyTabsChanged()
  }

  /**
   * 打开 Git 管理器 Tab（单例 id 'git'，每会话一个）。
   * 已存在则直接激活；不随刷新重建（与 file/diff/trace 一致，恢复激活态匹配不到就留 chat）。
   * repoPath 来自多仓库摘要里点中的子仓库：记在 Tab 上，由 Git 管理器选中该仓库。
   */
  function openGitTab(repoPath?: string) {
    const state = getSessionState()
    const existing = state.tabs.find(t => t.type === 'git')
    const focus = repoPath
      ? { path: repoPath, nonce: (existing?.gitRepoFocus?.nonce ?? 0) + 1 }
      : undefined
    if (existing) {
      if (focus) existing.gitRepoFocus = focus
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    insertNewTab(state, { id: 'git', type: 'git', title: 'Git', gitRepoFocus: focus })
    notifyTabsChanged()
  }

  /**
   * 打开「我的工作区」总览 Tab（单例 id 'workspace'，技术方案 2026-10-29 §2.1-3）。
   * 注册方式与 git tab 完全一致：不随刷新重建，恢复匹配不到就留 chat。
   */
  function openWorkspaceOverviewTab() {
    openWorkspaceOverviewTabFor()
  }

  /**
   * 打开子代理只读 Tab。如果已存在则直接激活。
   */
  function openSubagentTab(childSessionId: number, title: string) {
    if (childSessionId <= 0) return
    const state = getSessionState()
    const existing = findSubagentTab(state, childSessionId)
    if (existing) {
      existing.title = title || existing.title
      activateExistingTab(state, existing)
      notifyTabsChanged()
      return
    }
    const id = 'subagent:' + childSessionId
    insertNewTab(state, {
      id,
      type: 'subagent',
      title: title || '子代理',
      sideSessionId: childSessionId,
    })
    notifyTabsChanged()
  }

  /**
   * 更新边路任务 Tab（收到 side_session_created 后更新属性）。
   * 不改变 tab.id，保持组件不重新挂载。
   * oldId 可为占位 tab.id，也可传 side:{realId}；后者会按 sideSessionId 回退查找。
   */
  function updateSideTaskTab(oldId: string, sideSessionId: number, title: string) {
    const state = getSessionState()
    const tab = state.tabs.find(t => t.id === oldId)
      || (sideSessionId > 0 ? findSideTaskTab(state, sideSessionId) : undefined)
    if (tab) {
      // Don't change tab.id — keep the component mounted
      if (sideSessionId > 0) {
        tab.sideSessionId = sideSessionId
        // 来源会话预置随创建完成作废（与 contextMode 用完即弃一致）
        tab.sourceSessionId = undefined
      }
      tab.title = normalizeSideTaskTitle(title)
      notifyTabsChanged()
    }
  }

  function applyWorkspacePathChange(change: WorkspacePathChange) {
    const state = getSessionState()
    const closing: string[] = []
    for (const tab of state.tabs) {
      if ((tab.type !== 'file' && tab.type !== 'diff') || !tab.filePath) continue
      if (tab.deliveryUrl) continue
      const next = retargetTabPath(tab.filePath, change)
      if (next.action === 'keep') continue
      if (next.action === 'close') {
        closing.push(tab.id)
        continue
      }
      const oldId = tab.id
      const fileName = next.path.split('/').pop() || next.path
      // 提交 diff 的 id 形如 git-commit-diff:<hash>:<path>：路径重定向后 hash 段不变，整体保留
      const commitDiffMatch = /^git-commit-diff:([0-9a-f]+):/.exec(oldId)
      // 分支对比 diff 的 id 形如 git-branch-diff:<base>-><target>:<path>：base/target 段整体保留。
      // branch 名不允许 ':' 与 '>'，按 '->' 解析无歧义；不加这一支会被改写成 file: 前缀，
      // id 与 type 的约定被破坏、对比语义丢失。
      const branchDiffMatch = /^git-branch-diff:([^:]+)->([^:]+):/.exec(oldId)
      const prefix = commitDiffMatch
        ? `git-commit-diff:${commitDiffMatch[1]}:`
        : branchDiffMatch
          ? `git-branch-diff:${branchDiffMatch[1]}->${branchDiffMatch[2]}:`
          : oldId.startsWith('git-diff:') ? 'git-diff:' : oldId.startsWith('diff:') ? 'diff:' : 'file:'
      tab.filePath = next.path
      tab.id = prefix + next.path
      if (tab.type === 'file') {
        tab.title = fileName
        tab.version = (tab.version ?? 0) + 1
      } else if (commitDiffMatch) {
        tab.title = `${commitDiffMatch[1].slice(0, 7)} · ${fileName} (Git)`
        if (tab.fileChange) {
          tab.fileChange = { ...tab.fileChange, path: next.path }
          tab.quoteRevision = quoteRevisionFor(next.path)
        }
      } else if (branchDiffMatch) {
        tab.title = `${branchDiffMatch[1]} → ${branchDiffMatch[2]} · ${fileName} (Git)`
        if (tab.fileChange) {
          tab.fileChange = { ...tab.fileChange, path: next.path }
          tab.quoteRevision = quoteRevisionFor(next.path)
        }
      } else {
        tab.title = prefix === 'git-diff:' ? `${fileName} (Git)` : `${fileName} (变更)`
        if (tab.fileChange) {
          tab.fileChange = { ...tab.fileChange, path: next.path }
          tab.quoteRevision = quoteRevisionFor(next.path)
        }
      }
      // 重定向改 tab.id：激活态记录在 Pane tabIds 里也要同步改，否则激活态悬空
      for (const pane of state.panes) {
        const tabIdx = pane.tabIds.indexOf(oldId)
        if (tabIdx !== -1) pane.tabIds[tabIdx] = tab.id
        if (pane.activeTabId === oldId) pane.activeTabId = tab.id
      }
    }
    if (closing.length === 0) {
      notifyTabsChanged()
      return
    }
    for (const id of closing) closeTab(id)
  }

  function closeTab(tabId: string) {
    if (tabId === 'chat') return // can't close chat tab
    const state = getSessionState()
    const idx = state.tabs.findIndex(t => t.id === tabId)
    if (idx === -1) return

    const tab = state.tabs[idx]
    if (tab.type === 'side_task' && tab.sideSessionId && tab.sideSessionId > 0) {
      markSideTaskClosed(currentSessionId.value, tab.sideSessionId)
    }

    state.tabs.splice(idx, 1)
    // Pane 归属同步移除；关闭的是 Pane 激活 Tab 时按现有策略回退
    const ownerPane = state.panes.find(p => p.tabIds.includes(tabId))
    if (ownerPane) {
      const paneIdx = ownerPane.tabIds.indexOf(tabId)
      ownerPane.tabIds.splice(paneIdx, 1)
      if (ownerPane.activeTabId === tabId) {
        ownerPane.activeTabId = ownerPane.tabIds.length > 0
          ? ownerPane.tabIds[Math.min(paneIdx, ownerPane.tabIds.length - 1)]
          : (state.chatPaneId === ownerPane.id ? 'chat' : '')
      }
      // Pane 变空（不拥有 chat）：删除并归一化到剩余 Pane（焦点跟随剩余 Pane）
      if (ownerPane.tabIds.length === 0 && state.chatPaneId !== ownerPane.id) {
        const remaining = state.panes.filter(p => p.id !== ownerPane.id)
        state.panes = remaining
        normalizeToSinglePane(state, remaining[0].id)
      }
      // 激活 Tab 只改了 ownerPane 自己，焦点 Pane 不变
    }
    notifyTabsChanged()
  }

  /**
   * 从后端恢复未关闭的边路任务 Tab（页面刷新后调用）。
   *
   * 默认只恢复 parentSessionId 指向本会话的直接子级：深层任务的 Tab 刷新后不自动
   * 重建（会话树上可能有多个，全刷出来会刷屏），从检查器列表重新打开。
   * restoreIds 显式指定要恢复的 ID 集合，用于「上次正停在其上」的深层任务：
   * 它不在直接子级里，不重建的话 restoreActiveTab 永远找不到目标，用户退出重开
   * 后只能停在主会话，再手动从边栏点一次（见 restoreActiveTab 的配对逻辑）。
   */
  function restoreSideTaskTabs(
    parentSessionId: string,
    sideTasks: SideTaskSummary[],
    opts?: { restoreIds?: Set<number> },
  ) {
    if (!parentSessionId || sideTasks.length === 0) return
    const closed = getClosedSideTaskIds(parentSessionId)
    const restoreIds = opts?.restoreIds
    const state = sessionTabsMap.value.get(parentSessionId) ?? createSessionCenterTabsState()
    let changed = false

    for (const st of sideTasks) {
      if (closed.has(st.id)) continue
      // 直接子级默认恢复；深层后代仅在显式点名时恢复
      const isDirectChild = String(st.parentSessionId ?? parentSessionId) === String(parentSessionId)
      if (!isDirectChild && !restoreIds?.has(st.id)) continue
      const id = 'side:' + st.id
      const existing = state.tabs.find(t => t.id === id || t.sideSessionId === st.id)
      if (existing) {
        existing.sideSessionId = st.id
        existing.title = normalizeSideTaskTitle(st.title)
        changed = true
        continue
      }
      const newTab: Tab = { id, type: 'side_task', title: normalizeSideTaskTitle(st.title), sideSessionId: st.id }
      state.tabs.push(newTab)
      // 还原 Tab 先落到 main Pane（单 Pane 中间态）；applyPersistedPanes 随后按
      // 持久化记录（center-pane-persistence §3）统一套用 Pane 归属与焦点
      const mainPane = state.panes[0]
      mainPane.tabIds.push(id)
      changed = true
    }

    if (changed) {
      sessionTabsMap.value.set(parentSessionId, state)
      // 只是补齐 Tab 数据，不动激活态：不落盘（见 notifyTabsChanged 说明）
      notifyTabsChanged(parentSessionId, true)
    }
  }

  /**
   * 恢复子代理 Tab（不自动打开全部，仅补齐已在 tabs 中的标题；列表点击再 openSubagentTab）。
   * 若传入 openAll=true，则为每个子代理打开 Tab（默认 false，避免刷新刷屏）。
   */
  function restoreSubagentTabs(
    parentSessionId: string,
    subagents: Array<{ id: number; title: string }>,
    opts?: { openAll?: boolean }
  ) {
    if (!parentSessionId || subagents.length === 0) return
    if (!opts?.openAll) return
    const state = sessionTabsMap.value.get(parentSessionId) ?? createSessionCenterTabsState()
    let changed = false
    for (const sa of subagents) {
      const id = 'subagent:' + sa.id
      const existing = state.tabs.find(t => t.type === 'subagent' && (t.id === id || t.sideSessionId === sa.id))
      if (existing) {
        existing.sideSessionId = sa.id
        existing.title = sa.title || existing.title
        changed = true
        continue
      }
      state.tabs.push({
        id,
        type: 'subagent',
        title: sa.title || '子代理',
        sideSessionId: sa.id,
      })
      // 还原 Tab 先落到 main Pane（单 Pane 中间态）；applyPersistedPanes 随后按
      // 持久化记录（center-pane-persistence §3）统一套用 Pane 归属与焦点
      state.panes[0].tabIds.push(id)
      changed = true
    }
    if (changed) {
      sessionTabsMap.value.set(parentSessionId, state)
      // 只是补齐 Tab 数据，不动激活态：不落盘（见 notifyTabsChanged 说明）
      notifyTabsChanged(parentSessionId, true)
    }
  }

  /**
   * 按持久化的激活态还原 Tab（页面刷新 / 冷启动后调用）。
   *
   * 直接用显式 parentSessionId 而非模块级 currentSessionId：调用方（TaskView.loadSession）
   * 在 setActiveSession 之后同步调用本函数，而 currentSessionId 靠 watch 异步同步，
   * 此刻往往还是上一个会话（或空）——依赖它会读错会话的 Tab 状态。
   * 只在该会话当前停在 chat 时生效——避免覆盖用户本次会话内的主动切换。
   * 边路任务 / 子代理按 sideSessionId 匹配（tab id 可能是占位 id），文件类按 id 匹配；
   * 目标 Tab 尚未恢复出来时保持 chat。
   */
  function restoreActiveTab(parentSessionId: string): void {
    const sid = String(parentSessionId || '')
    if (!sid) return
    const persisted = getPersistedActiveTab(sid)
    if (!persisted) return
    const state = sessionTabsMap.value.get(sid)
    if (!state) return
    const focusedPane = state.panes.find(p => p.id === state.activePaneId) || state.panes[0]
    if (!focusedPane || (focusedPane.activeTabId || 'chat') !== 'chat') return
    const target = persisted.sideSessionId != null
      ? state.tabs.find(t => (t.type === 'side_task' || t.type === 'subagent') && t.sideSessionId === persisted.sideSessionId)
      : persisted.tabId
        ? state.tabs.find(t => t.id === persisted.tabId)
        : undefined
    if (!target) return
    activateExistingTab(state, target)
    // 显式带 sid：currentSessionId 可能还没同步到 sid（loadSession 中 setActiveSession
    // 之后紧接着同步调用本函数），不传会写到错误的会话 key 上。
    notifyTabsChanged(sid)
  }

  /**
   * 激活 Tab（跟随本实例默认 Pane：显式 paneId 实例固定该 Pane，全局实例跟随焦点 Pane）。
   * 激活非本 Pane 的 Tab 时会连带把焦点切过去（D18 跨 Pane 激活）。
   */
  function activateTab(tabId: string) {
    const state = getSessionState()
    if (tabId === 'chat') {
      activateInPane(state, state.chatPaneId, 'chat')
      notifyTabsChanged()
      return
    }
    const found = findTabWithPane(state, tabId)
    if (found) {
      activateExistingTab(state, found.tab)
    } else {
      // tab 尚未建出（restoreActiveTab 场景的边界）：落到默认 Pane，保持旧语义不抛错
      const pane = resolveDefaultPane(state)
      activateInPane(state, pane.id, 'chat')
    }
    notifyTabsChanged()
  }

  /**
   * 轨迹 tab 的刷新还原（loadSession 里调用，与边路任务还原相互独立）。
   *
   * restoreActiveTab 只在已有 state.tabs 里按 id 找，不会把轨迹 tab 建出来——
   * 不先 openTraceTab() 的话，上次停在轨迹 tab 的用户刷新后只会回到主会话。
   * 持久化类型不是 trace 时不插手，避免覆盖用户本次会话内的主动切换。
   * 边路 / 子代理轨迹 Tab 刷新后不重建（与文件类 Tab 一致：只有 side_task / subagent
   * 会重建）：子会话可能已被删除或被用户关闭，重建出来只会得到一个报错的轨迹视图。
   */
  function restoreTraceTab(parentSessionId: string): void {
    const sid = String(parentSessionId || '')
    if (!sid) return
    const persisted = getPersistedActiveTab(sid)
    if (persisted?.type !== 'trace') return
    if (persisted.tabId && persisted.tabId !== 'trace') return
    openTraceTab(sid, { stateKeySid: sid })
    restoreActiveTab(sid)
  }

  /** 仅关闭文件类标签（file / diff），保留边路任务 / 子代理等非文件标签。 */
  function closeAllFileTabs() {
    const state = getSessionState()
    const closing = state.tabs.filter(t => t.type === 'file' || t.type === 'diff').map(t => t.id)
    for (const id of closing) closeTab(id)
  }

  /**
   * 页签重排（D16：双 Pane 下仅作用于当前 Pane 的 tabIds）：
   * 同位 no-op，激活态不变。摘除后对 targetId 重算 findIndex，消除左移 / 右移的 off-by-one。
   */
  function reorderTab(dragId: string, targetId: string, place: 'before' | 'after', paneId?: CenterPaneId) {
    if (dragId === targetId || dragId === 'chat' || targetId === 'chat') return
    const state = getSessionState()
    const pane = paneId ? state.panes.find(p => p.id === paneId) || resolveDefaultPane(state) : resolveDefaultPane(state)
    const from = pane.tabIds.indexOf(dragId)
    const targetIdx = pane.tabIds.indexOf(targetId)
    if (from === -1 || targetIdx === -1) return
    const [moved] = pane.tabIds.splice(from, 1)
    const nextTarget = pane.tabIds.indexOf(targetId) // 摘除后重算，消除左右向 off-by-one
    pane.tabIds.splice(place === 'before' ? nextTarget : nextTarget + 1, 0, moved)
    notifyTabsChanged()
  }

  /**
   * 关闭目标页签右侧的文件类页签（跳过 side_task / subagent，与 closeOtherTabs 口径一致；
   * 目标为 'chat' 即关闭本 Pane 全部非 chat——内部容错路径，chat 无右键菜单 UI 不可达）。
   * 双 Pane 下仅作用于当前 Pane（D16）。逐个走 closeTab，副作用不绕过。
   */
  function closeRightTabs(tabId: string, paneId?: CenterPaneId) {
    const state = getSessionState()
    const pane = paneId ? state.panes.find(p => p.id === paneId) || resolveDefaultPane(state) : resolveDefaultPane(state)
    const startIdx = tabId === 'chat' ? -1 : pane.tabIds.indexOf(tabId)
    if (tabId !== 'chat' && startIdx === -1) return
    const closing = pane.tabIds
      .slice(startIdx + 1)
      .map(id => state.tabs.find(t => t.id === id))
      .filter((t): t is Tab => !!t)
      .filter(t => t.type !== 'side_task' && t.type !== 'subagent')
      .map(t => t.id)
    for (const id of closing) closeTab(id)
  }

  // 与菜单文案「关闭其他文件」对齐：只关文件/diff Tab，保留边路任务与子代理 Tab。
  // 早期实现是 state.tabs = [当前 tab]，会连带关掉边路任务，且漏掉 closeTab 里的
  // markSideTaskClosed 记账，导致用户关掉的边路 Tab 在 restoreSideTaskTabs 时又冒出来。
  // 双 Pane 下仅作用于当前 Pane 的 tabIds（D16）。
  function closeOtherTabs(tabId: string, paneId?: CenterPaneId) {
    const state = getSessionState()
    const pane = paneId ? state.panes.find(p => p.id === paneId) || resolveDefaultPane(state) : resolveDefaultPane(state)
    const keepIds = new Set(pane.tabIds.filter(id => {
      if (id === tabId) return true
      const tab = state.tabs.find(t => t.id === id)
      return !!tab && tab.type !== 'file' && tab.type !== 'diff'
    }))
    // 批量关闭逐个走 closeTab（保留 side_task 记账等副作用）， Pane 范围按 D16
    const closing = pane.tabIds.filter(id => !keepIds.has(id))
    for (const id of closing) closeTab(id)
    // 关闭完成后：目标 Tab 仍在时保持激活；否则 Pane 内回落。
    // 在 chat Tab 上右键（tabId==='chat'）：Pane 激活 Tab 未被关闭时保持不动（旧语义）。
    if (tabId !== 'chat') {
      if (pane.tabIds.includes(tabId)) activateInPane(state, pane.id, tabId)
      else if (pane.activeTabId === '' || !pane.tabIds.includes(pane.activeTabId) && pane.activeTabId !== 'chat') {
        activateInPane(state, pane.id, 'chat')
      }
    } else {
      const stillValid = pane.activeTabId === 'chat'
        ? state.chatPaneId === pane.id
        : pane.tabIds.includes(pane.activeTabId)
      if (!stillValid) {
        if (state.chatPaneId === pane.id) activateInPane(state, pane.id, 'chat')
        else if (pane.tabIds.length > 0) activateInPane(state, pane.id, pane.tabIds[pane.tabIds.length - 1])
        else {
          // Pane 无 chat 也无 Tab（不应发生）：聚焦另一 Pane 的激活态
          const other = state.panes.find(p => p.id !== pane.id) || state.panes[0]
          state.activePaneId = other.id
        }
      }
    }
    notifyTabsChanged()
  }

  // Clean up tab state when session is deleted
  function removeSessionTabs(sessionId: string) {
    if (!sessionTabsMap.value.has(sessionId)) return
    sessionTabsMap.value.delete(sessionId)
    // Map 内部变更不会自动触发 computed，需要替换 Map 引用
    sessionTabsMap.value = new Map(sessionTabsMap.value)
  }

  return {
    tabs,
    allTabs,
    paneView,
    paneActiveTabId,
    activeTabId,
    activeTab,
    panes,
    activePaneId,
    chatPaneId,
    orientation,
    ratio,
    setActivePane,
    splitPane,
    moveTabToPane,
    collapseToPane,
    closeSplit,
    setSplitOrientation,
    setSplitRatio,
    activateInPane: activateInPaneAndFocus,
    openFileTab,
    openDeliveryFileTab,
    openDiffTab,
    openSideTaskTab,
    setSideTaskFork,
    openSubagentTab,
    openTraceTab,
    openFileManagerTab,
    openBrowserLiveTab,
    openWorkspaceFileManagerTab,
    openGitTab,
    openWorkspaceOverviewTab,
    updateSideTaskTab,
    restoreSideTaskTabs,
    restoreSubagentTabs,
    restoreTraceTab,
    closeTab,
    applyWorkspacePathChange,
    closeAllFileTabs,
    closeOtherTabs,
    reorderTab,
    closeRightTabs,
    activateTab,
    restoreActiveTab,
    applyPersistedPanes,
    removeSessionTabs,
  }
}
