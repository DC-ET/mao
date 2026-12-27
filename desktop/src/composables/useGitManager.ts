import { onScopeDispose, ref, watch, type Ref } from 'vue'
import type { WorkspaceGitProvider } from './workspace-git-provider'
import type { GitBranchCompareResult, GitBranchInfo, GitChangedFile, GitLogEntry, GitRemoteInfo, GitStashEntry } from '../types/git'
import { isValidBranchName } from '../utils/git-manager'

/** 子导航视图：变更视图由 GitChangeList 承载（面板直接组合），其余四个由本 composable 供数。 */
export type GitManagerView = 'changes' | 'history' | 'branches' | 'stash' | 'compare'

const LOG_PAGE_SIZE = 50

/**
 * Git 管理器面板级状态机：子导航、提交历史分页（竞态序号防护）、展开提交的文件清单缓存、
 * 分支 / stash / 远端列表的懒加载与刷新。
 *
 * 懒加载口径（技术方案 §5.8）：首次切到历史 / 分支 / Stash 视图才请求，避免打开 Tab 四路全打；
 * 切走再切回不重复加载（KeepAlive 保活范围内的面板内状态）；provider 变化（切会话 / 切仓库）
 * 全部清空，由 watch 重新按需加载。
 */
export function useGitManager(provider: Ref<WorkspaceGitProvider | null>) {
  const activeView = ref<GitManagerView>('changes')

  // ===== 提交历史 =====
  const logEntries = ref<GitLogEntry[]>([])
  const logLoading = ref(false)
  const logError = ref('')
  const logOffset = ref(0)
  const logExhausted = ref(false)
  const historyLoaded = ref(false)
  const expandedCommit = ref<string | null>(null)
  const commitFiles = ref(new Map<string, GitChangedFile[]>())
  /** 提交正文缓存（%B 去首行标题，与 commitFiles 同 hash 键、同一次请求带回）。 */
  const commitBodies = ref(new Map<string, string>())
  const commitFilesLoading = ref(false)
  /** 历史筛选：path 按文件过滤（后端既有参数），keyword 按提交信息字面搜索。空串 = 不筛选。 */
  const logPathFilter = ref('')
  const logKeyword = ref('')
  /** 历史范围：false = 仅 HEAD 可达（默认）；true = 全部本地 / 远端分支与标签。随仓库身份重置。 */
  const logAllBranches = ref(false)
  let filterDebounce: ReturnType<typeof setTimeout> | null = null
  let logSeq = 0
  let commitFilesSeq = 0

  // ===== 分支 =====
  const branches = ref<GitBranchInfo[]>([])
  const branchesLoading = ref(false)
  const branchesError = ref('')
  const branchesLoaded = ref(false)
  let branchesSeq = 0

  // ===== Stash =====
  const stashes = ref<GitStashEntry[]>([])
  const stashesLoading = ref(false)
  const stashesError = ref('')
  const stashesLoaded = ref(false)
  let stashesSeq = 0

  // ===== 远端 =====
  const remotes = ref<GitRemoteInfo[]>([])
  const remotesLoaded = ref(false)
  // 新建合并请求弹窗需要区分「没有远端」与「读取失败」：失败不再只静默置空
  const remotesLoading = ref(false)
  const remotesError = ref('')
  let remotesSeq = 0

  // ===== 分支对比 =====
  const compareBase = ref('')
  const compareTarget = ref('')
  const compareResult = ref<GitBranchCompareResult | null>(null)
  const compareLoading = ref(false)
  const compareError = ref('')
  const compareLoaded = ref(false)
  // 竞态防护：在途请求迟到不得写进新选择的结果；必须是 composable 闭包内序号（非模块级）
  let compareSeq = 0

  function resetAll() {
    logSeq++
    // commitFiles 这路同样要序号防护：在途的「提交文件清单」请求迟到会写进新仓库缓存，
    // 新旧仓库共享哈希（同远端两个 clone）时用户展开该提交命中的是旧仓库清单
    commitFilesSeq++
    logEntries.value = []
    logLoading.value = false
    logError.value = ''
    logOffset.value = 0
    logExhausted.value = false
    historyLoaded.value = false
    expandedCommit.value = null
    commitFiles.value = new Map()
    // 正文缓存与筛选条件随仓库身份一并丢弃：新仓库沿用旧仓库的过滤条件会看到
    // 「没有提交」的困惑空态，正文缓存同理会命中旧仓库的 hash
    commitBodies.value = new Map()
    logPathFilter.value = ''
    logKeyword.value = ''
    logAllBranches.value = false
    if (filterDebounce) {
      clearTimeout(filterDebounce)
      filterDebounce = null
    }
    commitFilesLoading.value = false
    branchesSeq++
    branches.value = []
    branchesLoading.value = false
    branchesError.value = ''
    branchesLoaded.value = false
    stashesSeq++
    stashes.value = []
    stashesLoading.value = false
    stashesError.value = ''
    stashesLoaded.value = false
    remotesSeq++
    remotes.value = []
    remotesLoaded.value = false
    remotesLoading.value = false
    remotesError.value = ''
    compareSeq++
    compareBase.value = ''
    compareTarget.value = ''
    compareResult.value = null
    compareLoading.value = false
    compareError.value = ''
    compareLoaded.value = false
  }

  /**
   * 对比视图默认预选：目标 = 当前分支，基准 = 当前分支的 upstream（如 `origin/main`；
   * 无 upstream 时退回已存在的 `origin/<当前分支>` 或任一远端同名跟踪分支）。
   * 只在字段为空时填充——用户已选 / 已交换 / 手动清空的选择不被覆盖；
   * 进入对比视图（分支已加载）与分支列表加载完成（对比视图进行中）时各调一次。
   */
  function applyCompareDefaults() {
    const current = branches.value.find((branch) => branch.isCurrent && !branch.isRemote)
    if (!current) return
    if (!compareTarget.value) compareTarget.value = current.name
    if (!compareBase.value) {
      const remoteNames = new Set(branches.value.filter((branch) => branch.isRemote).map((branch) => branch.name))
      const candidates = [current.upstream, `origin/${current.name}`]
      const matched = candidates.find((name) => name != null && remoteNames.has(name))
        ?? Array.from(remoteNames).find((name) => name.endsWith(`/${current.name}`))
      if (matched != null) compareBase.value = matched
    }
  }

  async function loadLog(reset: boolean) {
    const p = provider.value
    if (!p) return
    const seq = ++logSeq
    logLoading.value = true
    logError.value = ''
    try {
      const entries = await p.getLog({
        limit: LOG_PAGE_SIZE,
        offset: reset ? 0 : logOffset.value,
        path: logPathFilter.value.trim() || undefined,
        keyword: logKeyword.value.trim() || undefined,
        allBranches: logAllBranches.value || undefined,
      })
      if (seq !== logSeq) return
      logEntries.value = reset ? entries : [...logEntries.value, ...entries]
      logOffset.value = (reset ? 0 : logOffset.value) + entries.length
      logExhausted.value = entries.length < LOG_PAGE_SIZE
      historyLoaded.value = true
    } catch (e: any) {
      if (seq !== logSeq) return
      logError.value = e?.message || '读取提交历史失败'
    } finally {
      if (seq === logSeq) logLoading.value = false
    }
  }

  /** 历史筛选：立即同步输入值，300ms 防抖后重置分页查询（「加载更多」走 loadLog(false) 自动沿用当前筛选）。 */
  function setLogFilters(patch: { path?: string; keyword?: string }) {
    if (patch.path != null) logPathFilter.value = patch.path
    if (patch.keyword != null) logKeyword.value = patch.keyword
    if (filterDebounce) clearTimeout(filterDebounce)
    filterDebounce = setTimeout(() => {
      filterDebounce = null
      void loadLog(true)
    }, 300)
  }

  /** 切换历史范围：立即重载第一页（开关不防抖），收起展开的提交；在途的筛选防抖一并并入本次请求。 */
  function setLogAllBranches(value: boolean) {
    if (logAllBranches.value === value) return
    logAllBranches.value = value
    expandedCommit.value = null
    if (filterDebounce) {
      clearTimeout(filterDebounce)
      filterDebounce = null
    }
    void loadLog(true)
  }

  onScopeDispose(() => {
    if (filterDebounce) clearTimeout(filterDebounce)
  })

  function loadMoreLog() {
    if (logLoading.value || logExhausted.value) return
    void loadLog(false)
  }

  function retryLog() {
    void loadLog(true)
  }

  /** 点击提交行：展开 / 收起文件清单；首次展开按 hash 拉取并缓存。 */
  async function toggleCommit(hash: string) {
    if (expandedCommit.value === hash) {
      expandedCommit.value = null
      return
    }
    expandedCommit.value = hash
    if (commitFiles.value.has(hash)) return
    const p = provider.value
    if (!p) return
    const seq = ++commitFilesSeq
    commitFilesLoading.value = true
    try {
      const result = await p.getCommitFiles(hash)
      if (seq !== commitFilesSeq) return
      const next = new Map(commitFiles.value)
      next.set(hash, result.files)
      commitFiles.value = next
      // 正文与文件清单同一次请求带回；失败/缺省按空串处理（不渲染正文块）
      const nextBodies = new Map(commitBodies.value)
      nextBodies.set(hash, result.body ?? '')
      commitBodies.value = nextBodies
    } catch (e: any) {
      if (seq !== commitFilesSeq) return
      // 拉取失败：收起展开态并让列表行可再次点击重试
      if (expandedCommit.value === hash) expandedCommit.value = null
      logError.value = e?.message || '读取提交文件清单失败'
    } finally {
      if (seq === commitFilesSeq) commitFilesLoading.value = false
    }
  }

  async function loadBranches() {
    const p = provider.value
    if (!p) return
    const seq = ++branchesSeq
    branchesLoading.value = true
    branchesError.value = ''
    try {
      const list = await p.getBranches()
      if (seq !== branchesSeq) return
      branches.value = list
      branchesLoaded.value = true
      // 对比视图进行中：分支列表到位后补默认预选（目标 = 当前分支，基准 = 其 upstream）
      if (activeView.value === 'compare') applyCompareDefaults()
    } catch (e: any) {
      if (seq !== branchesSeq) return
      branchesError.value = e?.message || '读取分支列表失败'
    } finally {
      if (seq === branchesSeq) branchesLoading.value = false
    }
  }

  /**
   * 分支对比：两侧选满且不相同才请求（相同由 UI 拦截，这里双保险）。
   * 必须内部吞错（写进 compareError、不向外抛）——refreshLoadedViews 会挂在
   * handleRefreshAll（无 catch）的 Promise.all 链上，抛错会变成未处理 rejection 并打断刷新链。
   */
  async function loadCompare() {
    const p = provider.value
    if (!p) return
    if (!compareBase.value || !compareTarget.value || compareBase.value === compareTarget.value) return
    // 前端预检双保险（方案 §5.6）：非法分支名不发请求，文案与服务端一致；
    // 同时作废在途请求（否则迟到响应会写回已失效的选择）。
    if (!isValidBranchName(compareBase.value) || !isValidBranchName(compareTarget.value)) {
      compareSeq++
      compareResult.value = null
      compareLoaded.value = false
      compareLoading.value = false
      compareError.value = '分支不存在'
      return
    }
    const seq = ++compareSeq
    compareLoading.value = true
    compareError.value = ''
    try {
      const result = await p.compareBranches(compareBase.value, compareTarget.value)
      if (seq !== compareSeq) return
      compareResult.value = result
      compareLoaded.value = true
    } catch (e: any) {
      if (seq !== compareSeq) return
      compareError.value = e?.message || '读取分支对比失败'
    } finally {
      if (seq === compareSeq) compareLoading.value = false
    }
  }

  async function loadStashes() {
    const p = provider.value
    if (!p) return
    const seq = ++stashesSeq
    stashesLoading.value = true
    stashesError.value = ''
    try {
      const list = await p.getStashes()
      if (seq !== stashesSeq) return
      stashes.value = list
      stashesLoaded.value = true
    } catch (e: any) {
      if (seq !== stashesSeq) return
      stashesError.value = e?.message || '读取 stash 列表失败'
    } finally {
      if (seq === stashesSeq) stashesLoading.value = false
    }
  }

  /**
   * 远端列表：历史提交的 refs 按远端名着色；force=true 时重复加载也会刷新。
   * 失败写入 remotesError（列表仍置空，历史着色按「为空」降级），loading 单独暴露给
   * 新建合并请求弹窗区分「没有远端」与「读取失败」。
   */
  async function loadRemotes(force = false) {
    if (remotesLoaded.value && !force) return
    const p = provider.value
    if (!p) return
    const seq = ++remotesSeq
    remotesLoading.value = true
    remotesError.value = ''
    try {
      const list = await p.getRemotes()
      if (seq !== remotesSeq) return
      remotes.value = list
      remotesLoaded.value = true
    } catch (e: any) {
      if (seq !== remotesSeq) return
      // 历史视图的 refs 着色仍按「为空」降级，不受影响
      remotes.value = []
      remotesError.value = e?.message || '读取远端列表失败'
    } finally {
      if (seq === remotesSeq) remotesLoading.value = false
    }
  }

  /** 写操作后刷新已加载过的视图数据（切换分支后历史 / 分支列表都要跟着变）。 */
  async function refreshLoadedViews() {
    const tasks: Promise<void>[] = []
    if (historyLoaded.value) tasks.push(loadLog(true))
    if (branchesLoaded.value) tasks.push(loadBranches())
    if (compareLoaded.value) tasks.push(loadCompare())
    if (stashesLoaded.value) tasks.push(loadStashes())
    if (remotesLoaded.value) tasks.push(loadRemotes(true))
    await Promise.all(tasks)
  }

  /** 按当前子导航视图补一次懒加载（首次进入与 provider 变化后重载共用）。 */
  function loadActiveView() {
    if (activeView.value === 'history' && !historyLoaded.value && !logLoading.value) void loadLog(true)
    if (activeView.value === 'branches' && !branchesLoaded.value && !branchesLoading.value) void loadBranches()
    if (activeView.value === 'stash' && !stashesLoaded.value && !stashesLoading.value) void loadStashes()
    // 对比视图的分支下拉选项来自 branches：loadBranches 自身无守卫，这里必须显式判已加载 / 加载中；
    // 已加载时补一次默认预选（未加载时由 loadBranches 完成回调补）；预选后 watch 触发自动对比
    if (activeView.value === 'compare') {
      if (!branchesLoaded.value && !branchesLoading.value) void loadBranches()
      else if (branchesLoaded.value) applyCompareDefaults()
    }
  }

  watch(activeView, () => {
    loadActiveView()
  })

  // 任一侧选择变化即重新对比；未选满 / 两侧相同时 loadCompare 内部直接返回（不发请求）
  watch([compareBase, compareTarget], () => {
    void loadCompare()
  })

  // provider 代表工作区 / 仓库身份：变化时丢弃全部面板数据，防新旧数据串扰；
  // 丢弃后必须按当前视图重载——否则切仓库后停在历史 / 分支 / Stash 视图会看到
  // 「尚无提交 / 暂无分支」的空态（watch(activeView) 不触发，面板不会自愈）。
  // 历史视图用远端名给 refs 着色，切仓库后一并重取（失败静默降级，不打扰主流程）
  watch(provider, () => {
    resetAll()
    loadActiveView()
    void loadRemotes(true)
  })

  return {
    activeView,
    logEntries,
    logLoading,
    logError,
    logExhausted,
    expandedCommit,
    commitFiles,
    commitBodies,
    commitFilesLoading,
    logPathFilter,
    logKeyword,
    setLogFilters,
    logAllBranches,
    setLogAllBranches,
    loadMoreLog,
    retryLog,
    toggleCommit,
    branches,
    branchesLoading,
    branchesError,
    loadBranches,
    compareBase,
    compareTarget,
    compareResult,
    compareLoading,
    compareError,
    loadCompare,
    stashes,
    stashesLoading,
    stashesError,
    loadStashes,
    remotes,
    remotesLoading,
    remotesError,
    loadRemotes,
    refreshLoadedViews,
  }
}
