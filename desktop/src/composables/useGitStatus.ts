import { ref, watch, type Ref } from 'vue'
import type { WorkspaceGitProvider } from './workspace-git-provider'
import { collectPendingPaths, optimisticStageFiles, optimisticUnstageFiles } from '../utils/git-manager'
import type { GitChangedFile, GitStatusResult } from '../types/git'

export function useGitStatus(
  provider: Ref<WorkspaceGitProvider | null>,
  options?: {
    /** When true, refresh immediately and keep in sync with provider changes */
    enabled?: Ref<boolean>
    /**
     * When true, the local status is followed by one remote confirmation
     * (`refreshStatus`, which runs `fetch --prune`) so ahead/behind and the remote
     * badge reflect the server instead of the cached refs.
     */
    confirmRemote?: Ref<boolean>
  },
) {
  const loading = ref(false)
  const error = ref('')
  const status = ref<GitStatusResult | null>(null)
  const files = ref<GitChangedFile[]>([])
  /** 暂存的更改（HEAD → index）；旧端降级时为空数组。 */
  const stagedFiles = ref<GitChangedFile[]>([])
  /** 更改（index → 工作区 + 未跟踪）；新前端渲染来源，旧端降级时由 files 映射而来。 */
  const unstagedFiles = ref<GitChangedFile[]>([])
  /** 暂存区能力标记：旧后端 / 旧 Electron 缺失按 false。 */
  const stagingSupported = ref(false)
  /** 远端确认（fetch）进行中：徽标显示「确认中」，避免把未确认态误报成不可用。 */
  const remoteLoading = ref(false)
  /** provider 变化的侦听序号：确认在途时切换会话/仓库即作废，结果不再写回。 */
  let confirmSeq = 0
  let requestSeq = 0

  function applyStatus(result: GitStatusResult) {
    status.value = result
    files.value = result.files || []
    stagedFiles.value = result.stagedFiles || []
    // 未经 normalizeStatus 的旧形态 provider（测试桩 / 旧响应）退化为 files
    unstagedFiles.value = result.unstagedFiles ?? result.files ?? []
    stagingSupported.value = result.stagingSupported === true
  }

  function clearStatus() {
    status.value = null
    files.value = []
    stagedFiles.value = []
    unstagedFiles.value = []
    stagingSupported.value = false
  }

  function applyOptimisticLists(staged: GitChangedFile[], unstaged: GitChangedFile[]) {
    stagedFiles.value = staged
    unstagedFiles.value = unstaged
    // 「变更 N」优先读 status.changedFileCount：不更新会在本地状态校正前停留在旧值
    if (status.value?.isGit) {
      status.value = { ...status.value, changedFileCount: collectPendingPaths(staged, unstaged).length }
    }
  }

  /**
   * 暂存 / 取消暂存点击后的即时两区移动（仅展示层乐观更新，不落盘）；
   * 调用方随后必须用 refresh()（本地 getStatus，不 fetch）校正为权威结果。
   */
  function optimisticStage(paths: string[] | null) {
    if (!stagingSupported.value) return
    const next = optimisticStageFiles(stagedFiles.value, unstagedFiles.value, paths)
    applyOptimisticLists(next.stagedFiles, next.unstagedFiles)
  }

  function optimisticUnstage(paths: string[] | null) {
    if (!stagingSupported.value) return
    const next = optimisticUnstageFiles(stagedFiles.value, unstagedFiles.value, paths)
    applyOptimisticLists(next.stagedFiles, next.unstagedFiles)
  }

  async function load(remote: boolean): Promise<boolean> {
    const p = provider.value
    if (!p) {
      requestSeq++
      confirmSeq++
      clearStatus()
      error.value = ''
      remoteLoading.value = false
      return false
    }    const seq = ++requestSeq
    // 新读取接管远端确认态：在途的确认结果会被 confirmSeq 判负丢弃，
    // 若不在这里清零，徽标会永远停在「确认中」。
    remoteLoading.value = false
    confirmSeq++
    loading.value = true
    error.value = ''
    try {
      const result = remote ? await p.refreshStatus() : await p.getStatus()
      if (seq !== requestSeq) return false
      applyStatus(result)
      if (result.error) {
        error.value = result.error
      } else if (!result.isGit) {
        error.value = ''
      }
      // 只有本次结果真的落到 status 上才算读取生效；被后发请求作废时返回 false，
      // 调用方不能再拿旧 status 继续做事（远端确认会因此打到错误仓库）。
      return true
    } catch (e: any) {
      if (seq !== requestSeq) return false
      clearStatus()
      error.value = e?.message || '读取 Git 状态失败'
      return false
    } finally {
      if (seq === requestSeq) {
        loading.value = false
      }
    }
  }

  const refresh = () => load(false)
  const refreshRemote = () => load(true)

  /**
   * 打开 Tab / 切会话 / 切仓库时的首屏读取：本地状态先出（变更清单立即可见），
   * 成功后补一次远端确认。非 git 目录直接跳过确认——没有远端可 fetch。
   * 确认结果迟到时按序号丢弃：provider 已切换则新仓库有自己的确认请求。
   *
   * 确认必须绑定「刚刚读到这份 status 的那次读取」：读取被后发请求作废（序号变了，
   * status 仍是上一次仓库的旧值）或 provider 身份已换（多仓库包装层会随仓库列表重建）
   * 时一律放弃确认。否则会拿「旧仓库 isGit=true」去对新 provider 发 refresh，
   * 多仓库工作区里正好落到根目录 → 后端报「当前工作区不是 Git 仓库」。
   */
  /**
   * 远端确认失败：保留本地已加载状态与变更清单，只把失败原因写到状态上，
   * 供徽标显示真实原因；不能整体替换成 emptyStatus（会误报成「不是 Git 仓库」）。
   */
  function markRemoteConfirmFailed(message: string) {
    const latest = status.value
    if (!latest?.isGit) return
    status.value = {
      ...latest,
      remoteStatusAvailable: false,
      remoteStatusError: message,
    }
  }

  async function loadWithRemoteConfirmation() {
    const providerBefore = provider.value
    const applied = await refresh()
    const p = provider.value
    if (!applied || !p || p !== providerBefore) return
    if (options?.confirmRemote?.value !== true) return
    const current = status.value
    if (!current?.isGit) return
    const seq = ++confirmSeq
    remoteLoading.value = true
    try {
      const result = await p.refreshStatus()
      if (seq !== confirmSeq) return
      if (result.error) {
        markRemoteConfirmFailed(result.error)
        return
      }
      applyStatus(result)
    } catch (e: any) {
      // 远端确认失败保留本地状态：ahead/behind 沿用缓存口径，fetch 失败原因写入 remoteStatusError。
      if (seq === confirmSeq) {
        markRemoteConfirmFailed(e?.message || '刷新 Git 远端状态失败')
      }
    } finally {
      if (seq === confirmSeq) remoteLoading.value = false
    }
  }

  watch(
    [provider, () => options?.enabled?.value],
    ([p, enabled]) => {
      if (enabled === false) return
      if (!p) {
        requestSeq++
        confirmSeq++
        clearStatus()
        error.value = ''
        remoteLoading.value = false
        return
      }
      if (options?.confirmRemote?.value === true) {
        void loadWithRemoteConfirmation()
        return
      }
      void refresh()
    },
    { immediate: true },
  )

  return {
    loading,
    error,
    status,
    files,
    stagedFiles,
    unstagedFiles,
    stagingSupported,
    remoteLoading,
    refresh,
    refreshRemote,
    refreshWithRemoteConfirmation: loadWithRemoteConfirmation,
    optimisticStage,
    optimisticUnstage,
  }
}
