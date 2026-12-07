import { ref, computed, watch, effectScope, type Ref } from 'vue'
import type { Tab, SessionTabState, SideTaskContextMode, SideTaskForkSource } from '../types/file-browser'
import type { FileChange } from '../types/chat'
import { getClosedSideTaskIds, markSideTaskClosed, unmarkSideTaskClosed, normalizeSideTaskTitle, type SideTaskSummary } from '../utils/side-task-tabs'
import { getPersistedActiveTab, persistActiveTab } from '../utils/center-active-tab'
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

const CHAT_TAB: Tab = { id: 'chat', type: 'chat', title: '主会话' }

/**
 * 新建态（会话未创建）Tab 状态的占位 key。
 * 新建态没有 sessionId，但右侧文件树打开的文件页签等中心 Tab 仍需可寻址的状态载体：
 * 若对空 key 返回一次性对象，openFileTab 的写入随即丢失，中央区没有任何反应。
 * 占位状态只在本进程生命周期内有效，会话落地后 currentSessionId 切到真实 id 即让位。
 */
const NEW_TASK_TABS_KEY = '__new_task__'

/**
 * 模块级边路任务 Tab 打开函数（供顶部搜索等脱离 TaskView 上下文的入口使用）。
 * 始终按显式 parentSessionId 操作模块级单例 Map，不依赖 currentSessionId——
 * 因此不受 router.push 异步加载会话的影响；restoreSideTaskTabs 只会合并数据、不重置已激活 Tab。
 */
export function openSideTaskTabFor(parentSessionId: string, sideSessionId: number, title: string) {
  if (!parentSessionId || sideSessionId <= 0) return
  // 从搜索结果重新打开：清除「用户曾关闭」记录，保证刷新后 restoreSideTaskTabs 仍能恢复该 Tab
  unmarkSideTaskClosed(parentSessionId, sideSessionId)
  const sid = String(parentSessionId)
  let state = sessionTabsMap.value.get(sid)
  if (!state) {
    state = { tabs: [], activeTabId: 'chat' }
    sessionTabsMap.value.set(sid, state)
  }
  const existing = state.tabs.find(t => t.type === 'side_task' && t.sideSessionId === sideSessionId)
  if (existing) {
    existing.title = normalizeSideTaskTitle(title)
    state.activeTabId = existing.id
  } else {
    const id = 'side:' + sideSessionId
    state.tabs.push({ id, type: 'side_task', title: normalizeSideTaskTitle(title), sideSessionId })
    state.activeTabId = id
  }
  notifyTabsChanged(sid)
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
export function openWorkspaceOverviewTabFor(sessionKey?: string) {
  const key = sessionKey || currentSessionId.value || NEW_TASK_TABS_KEY
  let state = sessionTabsMap.value.get(key)
  if (!state) {
    state = { tabs: [], activeTabId: 'chat' }
    sessionTabsMap.value.set(key, state)
  }
  const existing = state.tabs.find(t => t.type === 'workspace_overview')
  if (existing) {
    state.activeTabId = existing.id
  } else {
    state.tabs.push({ id: 'workspace', type: 'workspace_overview', title: '我的工作区' })
    state.activeTabId = 'workspace'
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
export function openBrowserLiveTabFor(sessionId: string, liveSessionId?: number | null) {
  const sid = String(sessionId || '')
  if (!sid) return
  let state = sessionTabsMap.value.get(sid)
  if (!state) {
    state = { tabs: [], activeTabId: 'chat' }
    sessionTabsMap.value.set(sid, state)
  }
  // 同会话重复打开清「用户曾关闭」无意义（直播 Tab 不参与该记账），直接激活/新建
  const existing = state.tabs.find(t => t.type === 'browser_live' && t.id === 'browser-live')
  if (existing) {
    existing.title = '浏览器'
    if (liveSessionId != null) existing.browserLiveSessionId = liveSessionId
    state.activeTabId = existing.id
  } else {
    state.tabs.push({
      id: 'browser-live',
      type: 'browser_live',
      title: '浏览器',
      ...(liveSessionId != null ? { browserLiveSessionId: liveSessionId } : {}),
    })
    state.activeTabId = 'browser-live'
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
    const activeId = state?.activeTabId || 'chat'
    const tab = state?.tabs.find(t => t.id === activeId)
    recordActiveTabFor(sid, tab ?? CHAT_TAB)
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

// 仅注册一次：激活边路任务 Tab 时清除该边路任务的未读标记（按 sideSessionId 独立已读）。
// watch 注册在模块级 detached effectScope 中：否则它挂在首个调用组件的作用域上，
// 组件卸载（如切到 Settings）后 watch 永久失效但标志位仍为 true，已读逻辑彻底停摆。
// 数据源必须是模块级派生函数而非任一实例的 computed：setup 内创建的 computed 关联
// 组件 effect scope，组件卸载后该 computed 停止更新，watch 会读到陈旧值。
let sideTaskReadWatchRegistered = false
const sideTaskReadScope = effectScope(true)

/** 模块级派生：当前激活 Tab 的边路任务 ID（非 side_task Tab 返回 null）。 */
function resolveActiveSideTaskId(): number | null {
  const state = sessionTabsMap.value.get(currentSessionId.value)
  if (!state) return null
  const activeId = state.activeTabId || 'chat'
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

export function useCenterTabs(activeSessionId: Ref<string | null>) {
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
      state = { tabs: [], activeTabId: 'chat' }
      sessionTabsMap.value.set(key, state)
    }
    return state
  }

  const tabs = computed<Tab[]>(() => {
    const state = getSessionState()
    return [CHAT_TAB, ...state.tabs]
  })

  const activeTabId = computed({
    get: () => getSessionState().activeTabId || 'chat',
    set: (val: string) => {
      const state = getSessionState()
      state.activeTabId = val
      notifyTabsChanged()
    }
  })

  const activeTab = computed(() => {
    return tabs.value.find(t => t.id === activeTabId.value) || CHAT_TAB
  })

  // 用户实际查看的边路任务：激活 side_task Tab 时清除其未读；切到其他 Tab 时记录为 null。
  // 完成事件据此判断是否标未读（不再以父会话激活推断已读）。
  ensureSideTaskReadWatch()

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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    const id = root ? `file:${root}:${filePath}` : 'file:' + filePath
    const newTab: Tab = { id, type: 'file', title, filePath, version: 0, ...(root ? { workspaceRoot: root } : {}) }
    state.tabs.push(newTab)
    state.activeTabId = id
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    const newTab: Tab = {
      id,
      type: 'file',
      title,
      filePath: title,
      deliveryUrl: delivery.url,
      ...(normalizedMime ? { deliveryMime: normalizedMime } : {}),
      ...(delivery.bytes != null ? { deliveryBytes: delivery.bytes } : {}),
      ...(delivery.fileId != null ? { deliveryFileId: delivery.fileId } : {}),
      version: 0,
    }
    state.tabs.push(newTab)
    state.activeTabId = id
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    const fileName = filePath.split(/[/\\]/).pop() || filePath
    const tabTitle = title || (source === 'git' ? `${fileName} (Git)` : `${fileName} (变更)`)
    const id = idPrefix + filePath
    const newTab: Tab = {
      id,
      type: 'diff',
      title: tabTitle,
      filePath,
      fileChange: { ...change },
      quoteRevision: quoteRevisionFor(filePath),
    }
    state.tabs.push(newTab)
    state.activeTabId = id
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    const id = 'side:' + sideSessionId
    const newTab: Tab = {
      id, type: 'side_task', title: normalizeSideTaskTitle(title), sideSessionId,
      contextMode: opts.contextMode ?? 'none',
      ...(opts.fork ? { forkFrom: opts.fork } : {}),
      ...(opts.sourceSessionId != null ? { sourceSessionId: opts.sourceSessionId } : {}),
    }
    state.tabs.push(newTab)
    state.activeTabId = id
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
      state.activeTabId = existing.id
    } else {
      state.tabs.push({ id, type: 'trace', title: opts?.title || '轨迹', traceSessionId: target })
      state.activeTabId = id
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    state.tabs.push({ id: 'file-manager', type: 'file_manager', title: '文件管理' })
    state.activeTabId = 'file-manager'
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    state.tabs.push({
      id: 'browser-live',
      type: 'browser_live',
      title: '浏览器',
      ...(liveSessionId != null ? { browserLiveSessionId: liveSessionId } : {}),
    })
    state.activeTabId = 'browser-live'
    notifyTabsChanged()
  }

  /** 打开某个工作区目录自己的文件管理页签（每个目录一个，与当前会话的文件管理并存）。 */
  function openWorkspaceFileManagerTab(entry: { path: string; name: string }) {
    if (!entry.path) return
    const state = getSessionState()
    const id = 'fm:' + entry.path
    const existing = state.tabs.find(t => t.id === id)
    if (existing) {
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    state.tabs.push({
      id,
      type: 'file_manager',
      title: `文件 · ${entry.name}`,
      workspaceRoot: entry.path,
    })
    state.activeTabId = id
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    state.tabs.push({ id: 'git', type: 'git', title: 'Git', gitRepoFocus: focus })
    state.activeTabId = 'git'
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
      state.activeTabId = existing.id
      notifyTabsChanged()
      return
    }
    const id = 'subagent:' + childSessionId
    const newTab: Tab = {
      id,
      type: 'subagent',
      title: title || '子代理',
      sideSessionId: childSessionId,
    }
    state.tabs.push(newTab)
    state.activeTabId = id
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
      if (state.activeTabId === oldId) state.activeTabId = tab.id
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

    // If closing the active tab, switch to adjacent or chat
    if (state.activeTabId === tabId) {
      if (state.tabs.length > 0) {
        const newIdx = Math.min(idx, state.tabs.length - 1)
        state.activeTabId = state.tabs[newIdx].id
      } else {
        state.activeTabId = 'chat'
      }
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
    const state = sessionTabsMap.value.get(parentSessionId) ?? { tabs: [], activeTabId: 'chat' }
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
    const state = sessionTabsMap.value.get(parentSessionId) ?? { tabs: [], activeTabId: 'chat' }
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
    if ((state.activeTabId || 'chat') !== 'chat') return
    const target = persisted.sideSessionId != null
      ? state.tabs.find(t => (t.type === 'side_task' || t.type === 'subagent') && t.sideSessionId === persisted.sideSessionId)
      : persisted.tabId
        ? state.tabs.find(t => t.id === persisted.tabId)
        : undefined
    if (!target) return
    state.activeTabId = target.id
    // 显式带 sid：currentSessionId 可能还没同步到 sid（loadSession 中 setActiveSession
    // 之后紧接着同步调用本函数），不传会写到错误的会话 key 上。
    notifyTabsChanged(sid)
  }

  function activateTab(tabId: string) {
    const state = getSessionState()
    state.activeTabId = tabId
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
    state.tabs = state.tabs.filter(t => t.type !== 'file' && t.type !== 'diff')
    if (state.activeTabId !== 'chat' && !state.tabs.some(t => t.id === state.activeTabId)) {
      state.activeTabId = state.tabs.length > 0 ? state.tabs[state.tabs.length - 1].id : 'chat'
    }
    notifyTabsChanged()
  }

  /**
   * 页签重排：仅非 chat 页签（state.tabs 内 splice），同位 no-op，激活态不变。
   * 摘除后对 targetId 重算 findIndex，消除左移 / 右移两个方向的 off-by-one。
   */
  function reorderTab(dragId: string, targetId: string, place: 'before' | 'after') {
    if (dragId === targetId || dragId === 'chat' || targetId === 'chat') return
    const state = getSessionState()
    const from = state.tabs.findIndex(t => t.id === dragId)
    const targetIdx = state.tabs.findIndex(t => t.id === targetId)
    if (from === -1 || targetIdx === -1) return
    const [moved] = state.tabs.splice(from, 1)
    const nextTarget = state.tabs.findIndex(t => t.id === targetId) // 摘除后重算，消除左右向 off-by-one
    state.tabs.splice(place === 'before' ? nextTarget : nextTarget + 1, 0, moved)
    notifyTabsChanged()
  }

  /**
   * 关闭目标页签右侧的文件类页签（跳过 side_task / subagent，与 closeOtherTabs 口径一致；
   * 目标为 'chat' 即关闭全部非 chat——内部容错路径，chat 无右键菜单 UI 不可达）。
   * 逐个走 closeTab，side_task 关闭标记 / 激活回退等副作用不绕过。
   */
  function closeRightTabs(tabId: string) {
    const state = getSessionState()
    const startIdx = tabId === 'chat' ? -1 : state.tabs.findIndex(t => t.id === tabId)
    if (tabId !== 'chat' && startIdx === -1) return
    const closing = state.tabs
      .slice(startIdx + 1)
      .filter(t => t.type !== 'side_task' && t.type !== 'subagent')
      .map(t => t.id)
    for (const id of closing) closeTab(id)
  }

  // 与菜单文案「关闭其他文件」对齐：只关文件/diff Tab，保留边路任务与子代理 Tab。
  // 早期实现是 state.tabs = [当前 tab]，会连带关掉边路任务，且漏掉 closeTab 里的
  // markSideTaskClosed 记账，导致用户关掉的边路 Tab 在 restoreSideTaskTabs 时又冒出来。
  function closeOtherTabs(tabId: string) {
    const state = getSessionState()
    state.tabs = state.tabs.filter(t => t.id === tabId || (t.type !== 'file' && t.type !== 'diff'))
    if (state.tabs.some(t => t.id === tabId)) {
      state.activeTabId = tabId
    } else if (state.activeTabId !== 'chat' && !state.tabs.some(t => t.id === state.activeTabId)) {
      // 在 chat Tab 上右键「关闭其他文件」：tabId 不在 state.tabs 里，回落到 chat
      state.activeTabId = 'chat'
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
    activeTabId,
    activeTab,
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
    removeSessionTabs,
  }
}
