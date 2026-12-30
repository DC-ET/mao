import { computed, type Ref } from 'vue'
import { api } from '../api'
import type {
  GitBranchCompareResult,
  GitBranchInfo,
  GitChangedFile,
  GitCommitFilesResult,
  GitCommitMessage,
  GitCommitScope,
  GitDiffScope,
  GitFileDiff,
  GitLogEntry,
  GitLogQuery,
  GitOperationResult,
  GitOperationType,
  GitRemoteInfo,
  GitReposResult,
  GitStashAction,
  GitStashEntry,
  GitStatusResult,
} from '../types/git'

export interface WorkspaceGitProvider {
  /** 多仓库发现：工作区自身是否 git 仓库 + 一级子目录 git 仓库列表。 */
  getRepos(): Promise<GitReposResult>
  getStatus(repoPath?: string): Promise<GitStatusResult>
  refreshStatus(repoPath?: string): Promise<GitStatusResult>
  getFileDiff(relativePath: string, repoPath?: string, scope?: GitDiffScope): Promise<GitFileDiff>
  /** 一步提交（侧边栏）：生成提交信息与提交在 provider 内部一次完成。 */
  commit(repoPath?: string, scope?: GitCommitScope): Promise<GitOperationResult>
  /** 两步提交第一步（中央 Tab）：只生成提交信息，不落提交。失败抛错，由调用方提示。 */
  generateCommitMessage(repoPath?: string, scope?: GitCommitScope): Promise<GitCommitMessage>
  /** 两步提交第二步（中央 Tab）：用输入框里的消息提交（用户可自由编辑，不限定格式）。 */
  commitWithMessage(message: string, repoPath?: string, scope?: GitCommitScope): Promise<GitOperationResult>
  /** 暂存更改：paths 为 null = 全部，显式路径须属于当前未暂存清单。 */
  stage(paths: string[] | null, repoPath?: string): Promise<GitOperationResult>
  /** 取消暂存：paths 为 null = 全部，显式路径须属于当前暂存清单。 */
  unstage(paths: string[] | null, repoPath?: string): Promise<GitOperationResult>
  pull(repoPath?: string): Promise<GitOperationResult>
  push(repoPath?: string): Promise<GitOperationResult>
  /** 提交历史（分页，--date-order）。读取失败抛错，由调用方按视图展示错误 + 重试。 */
  getLog(opts?: GitLogQuery, repoPath?: string): Promise<GitLogEntry[]>
  /** 单次提交的文件变更清单。hash 不存在时抛错（不可与空提交混淆）。 */
  getCommitFiles(hash: string, repoPath?: string): Promise<GitCommitFilesResult>
  /**
   * 单提交单文件 diff（before/after 均取自 git 对象）。
   * oldPath 传文件清单里的旧路径（改名行）：before 取 <hash>^:<oldPath>，
   * 不传会把改名显示成「整份新增」。
   */
  getCommitFileDiff(hash: string, relativePath: string, repoPath?: string, oldPath?: string): Promise<GitFileDiff>
  /** 两个分支的当前内容差异清单（两点 `base → target`）+ 领先/落后提交数。ref 不存在时抛错，不可与「无差异」的空列表混淆。 */
  compareBranches(base: string, target: string, repoPath?: string): Promise<GitBranchCompareResult>
  /**
   * 分支对比单文件 diff（before/after 均取自 git 对象；before 取 base tip）。
   * oldPath 传文件清单里的旧路径（rename 行）：不传会把改名显示成「整份新增」。
   * 返回的 path 恒为新路径（调用方用它生成 diff Tab 的 id / 标题）。
   */
  compareBranchFileDiff(base: string, target: string, relativePath: string, repoPath?: string, oldPath?: string): Promise<GitFileDiff>
  getBranches(repoPath?: string): Promise<GitBranchInfo[]>
  getStashes(repoPath?: string): Promise<GitStashEntry[]>
  getRemotes(repoPath?: string): Promise<GitRemoteInfo[]>
  fetchRemote(repoPath?: string): Promise<GitOperationResult>
  switchBranch(branch: string, opts?: { create?: boolean }, repoPath?: string): Promise<GitOperationResult>
  stashOp(action: GitStashAction, ref: string, repoPath?: string): Promise<GitOperationResult>
  /**
   * 撤销未提交改动（仅中央 Git 管理器）。paths 为 null = 全部，此时 expectedDigest 必填
   * （确认框所见清单的 gitDiscardDigest），服务端 / Electron 发现变更集已变就拒绝。
   */
  discard(paths: string[] | null, expectedDigest?: string, repoPath?: string): Promise<GitOperationResult>
}

function emptyStatus(error?: string): GitStatusResult {
  return {
    isGit: false,
    insertions: 0,
    deletions: 0,
    changedFileCount: 0,
    remotes: [],
    hasRemote: false,
    hasHead: false,
    detachedHead: false,
    remoteStatusAvailable: false,
    files: [],
    stagedFiles: [],
    unstagedFiles: [],
    stagingSupported: false,
    error,
  }
}

/** 按所在列表补写 staged 标记（不信任端上缺省值），并兜底字段。 */
function mapStatusFiles(list: any, staged: boolean): GitChangedFile[] {
  if (!Array.isArray(list)) return []
  return list.map((f: any) => ({
    path: f.path,
    oldPath: f.oldPath,
    changeType: f.changeType || 'MODIFIED',
    untracked: !!f.untracked,
    insertions: f.insertions ?? 0,
    deletions: f.deletions ?? 0,
    binary: !!f.binary,
    staged,
  }))
}

function normalizeStatus(data: any): GitStatusResult {
  if (!data || !data.isGit) {
    return emptyStatus(data?.error)
  }
  const stagingSupported = data.stagingSupported === true
  const files = mapStatusFiles(data.files, false)
  return {
    isGit: true,
    repoRoot: data.repoRoot,
    branch: data.branch,
    insertions: data.insertions ?? 0,
    deletions: data.deletions ?? 0,
    changedFileCount: data.changedFileCount ?? (data.files?.length ?? 0),
    remotes: Array.isArray(data.remotes) ? data.remotes : [],
    hasRemote: !!data.hasRemote,
    hasHead: !!data.hasHead,
    detachedHead: !!data.detachedHead,
    upstream: data.upstream,
    remoteStatusAvailable: !!data.remoteStatusAvailable,
    remoteStatusError: data.remoteStatusError,
    aheadCount: Number.isFinite(data.aheadCount) ? data.aheadCount : undefined,
    behindCount: Number.isFinite(data.behindCount) ? data.behindCount : undefined,
    hasCommitsToPush: typeof data.hasCommitsToPush === 'boolean' ? data.hasCommitsToPush : undefined,
    files,
    stagedFiles: stagingSupported ? mapStatusFiles(data.stagedFiles, true) : [],
    unstagedFiles: stagingSupported ? mapStatusFiles(data.unstagedFiles, false) : files,
    stagingSupported,
    error: data.error,
  }
}

function normalizeDiff(data: any, fallbackPath: string): GitFileDiff {
  return {
    path: data?.path || fallbackPath,
    changeType: data?.changeType || 'MODIFIED',
    beforeContent: data?.beforeContent ?? '',
    afterContent: data?.afterContent ?? '',
    truncated: !!data?.truncated,
    binary: !!data?.binary,
    unavailableReason: data?.unavailableReason,
  }
}

function failedOperation(operation: GitOperationType, error: unknown): GitOperationResult {
  return {
    success: false,
    operation,
    error: error instanceof Error ? error.message : 'Git 操作失败',
  }
}

/** Electron 只读查询的失败契约：main.cjs catch 后返回 { error }，这里转成抛出让上层按视图展示。 */
function unwrapIpcArray<T>(data: T[] | { error?: string } | undefined | null): T[] {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object' && 'error' in data && typeof (data as { error?: string }).error === 'string') {
    throw new Error((data as { error: string }).error)
  }
  return []
}

/** 旧后端 / 旧 Electron 主进程不返回 parents：兜底为 []，图谱只画孤立圆点而不崩。 */
function normalizeLogEntries(entries: GitLogEntry[]): GitLogEntry[] {
  return entries.map((e) => (Array.isArray(e.parents) ? e : { ...e, parents: [] }))
}

async function recordLocalActivity(sessionId: number, repoPath: string | undefined, result: GitOperationResult, started: number) {
  try {
    await api.post('/files/workspace-git-activity', {
      sessionId,
      result: { ...result, repoPath, durationMs: Date.now() - started },
    }, { skipErrorToast: true })
  } catch {
    // Git 操作结果不因审计记录失败而改变。
  }
}

/** LOCAL 专属 provider：仅在 Electron 壳内创建；壳未注入时抛错（与原先 undefined 解引用的 TypeError 同为异常路径）。 */
function electronApi(): ElectronAPI {
  const api = window.electronAPI
  if (!api) throw new Error('LOCAL Git 能力仅在桌面客户端内可用')
  return api
}

export function createLocalGitProvider(workspace: string, sessionId: string): WorkspaceGitProvider {
  const numericSessionId = Number(sessionId)
  return {
    async getRepos() {
      try {
        const data = await electronApi().gitRepos(workspace)
        return {
          isRootGit: !!data?.isRootGit,
          repos: Array.isArray(data?.repos) ? data.repos : [],
          error: data?.error,
        }
      } catch (e: any) {
        return { isRootGit: false, repos: [], error: e?.message || '扫描 Git 仓库失败' }
      }
    },
    async getStatus(repoPath?: string) {
      try {
        const data = await electronApi().gitStatus(workspace, repoPath)
        return normalizeStatus(data)
      } catch (e: any) {
        return emptyStatus(e?.message || '读取 Git 状态失败')
      }
    },
    async refreshStatus(repoPath?: string) {
      try {
        return normalizeStatus(await electronApi().refreshGitStatus(workspace, repoPath))
      } catch (e: any) {
        return emptyStatus(e?.message || '刷新 Git 远端状态失败')
      }
    },
    async getFileDiff(relativePath: string, repoPath?: string, scope?: GitDiffScope) {
      try {
        const data = await electronApi().gitFileDiff(workspace, repoPath, relativePath, scope)
        return normalizeDiff(data, relativePath)
      } catch (e: any) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: e?.message || '读取 Git diff 失败',
        }
      }
    },
    async commit(repoPath?: string, scope?: GitCommitScope) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        const changes = await electronApi().gitCommitInput(workspace, repoPath, scope)
        // gitCommitInput 的失败契约是返回 { error: string }；failedOperation 只对 Error 实例
        // 保留 message，直接传字符串会被换成笼统的「Git 操作失败」，排障时看不到真实原因。
        if (changes.error) return failedOperation('commit', new Error(changes.error))
        const { data } = await api.post('/files/git-commit-message', {
          sessionId: numericSessionId,
          changes,
        }, { timeout: 150_000, skipErrorToast: true })
        result = await electronApi().gitCommit(workspace, repoPath, data.message, scope)
      } catch (e) {
        result = failedOperation('commit', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async generateCommitMessage(repoPath?: string, scope?: GitCommitScope) {
      // 一步提交 commit() 的前两段原样抽出：收集变更 → 后端 LLM 生成
      const changes = await electronApi().gitCommitInput(workspace, repoPath, scope)
      if (changes?.error) throw new Error(changes.error)
      const { data } = await api.post('/files/git-commit-message', {
        sessionId: numericSessionId,
        changes,
      }, { timeout: 150_000, skipErrorToast: true })
      return data
    },
    async commitWithMessage(message: string, repoPath?: string, scope?: GitCommitScope) {
      // 一步提交 commit() 的第三段：gitCommit IPC 自带消息校验（非空 / 长度 / 非法字符）
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitCommit(workspace, repoPath, message, scope)
      } catch (e) {
        result = failedOperation('commit', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async stage(paths: string[] | null, repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitStage(workspace, repoPath, paths)
      } catch (e) {
        result = failedOperation('stage', e)
      }
      // 审计不阻塞操作结果返回与列表刷新（内部吞错）
      void recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async unstage(paths: string[] | null, repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitUnstage(workspace, repoPath, paths)
      } catch (e) {
        result = failedOperation('unstage', e)
      }
      void recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async pull(repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitPull(workspace, repoPath)
      } catch (e) {
        result = failedOperation('pull', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async push(repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitPush(workspace, repoPath)
      } catch (e) {
        result = failedOperation('push', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async getLog(opts?: GitLogQuery, repoPath?: string) {
      const data = await electronApi().gitLog(workspace, repoPath, opts)
      return normalizeLogEntries(unwrapIpcArray<GitLogEntry>(data))
    },
    async getCommitFiles(hash: string, repoPath?: string) {
      const data = await electronApi().gitCommitFiles(workspace, repoPath, hash)
      if (data && typeof data === 'object' && 'error' in data && typeof (data as { error?: string }).error === 'string') {
        throw new Error((data as { error: string }).error)
      }
      const result = data as GitCommitFilesResult
      return {
        hash: result?.hash ?? hash,
        files: Array.isArray(result?.files) ? result.files : [],
        body: typeof result?.body === 'string' ? result.body : '',
      }
    },
    async getCommitFileDiff(hash: string, relativePath: string, repoPath?: string, oldPath?: string) {
      const data = await electronApi().gitCommitFileDiff(workspace, repoPath, hash, relativePath, oldPath)
      return normalizeDiff(data, relativePath)
    },
    async compareBranches(base: string, target: string, repoPath?: string) {
      const data = await electronApi().gitBranchCompare(workspace, repoPath, base, target)
      // 与 getCommitFiles 同款：数组形态走 unwrapIpcArray，对象形态在这里判 error 后抛
      if (data && typeof data === 'object' && 'error' in data && typeof (data as { error?: string }).error === 'string') {
        throw new Error((data as { error: string }).error)
      }
      const result = data as GitBranchCompareResult | undefined
      return {
        base: result?.base ?? base,
        target: result?.target ?? target,
        aheadCount: result?.aheadCount ?? 0,
        behindCount: result?.behindCount ?? 0,
        files: Array.isArray(result?.files) ? result.files : [],
      }
    },
    async compareBranchFileDiff(base: string, target: string, relativePath: string, repoPath?: string, oldPath?: string) {
      const data = await electronApi().gitBranchCompareFileDiff(workspace, repoPath, base, target, relativePath, oldPath)
      return normalizeDiff(data, relativePath)
    },
    async getBranches(repoPath?: string) {
      const data = await electronApi().gitBranches(workspace, repoPath)
      return unwrapIpcArray<GitBranchInfo>(data)
    },
    async getStashes(repoPath?: string) {
      const data = await electronApi().gitStashes(workspace, repoPath)
      return unwrapIpcArray<GitStashEntry>(data)
    },
    async getRemotes(repoPath?: string) {
      const data = await electronApi().gitRemotes(workspace, repoPath)
      return unwrapIpcArray<GitRemoteInfo>(data)
    },
    async fetchRemote(repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitFetch(workspace, repoPath)
      } catch (e) {
        result = failedOperation('fetch', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async switchBranch(branch: string, opts?: { create?: boolean }, repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitSwitchBranch(workspace, repoPath, branch, opts?.create === true)
      } catch (e) {
        result = failedOperation('switch', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async stashOp(action: GitStashAction, ref: string, repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitStashOp(workspace, repoPath, action, ref)
      } catch (e) {
        result = failedOperation('stash', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
    async discard(paths: string[] | null, expectedDigest?: string, repoPath?: string) {
      const started = Date.now()
      let result: GitOperationResult
      try {
        result = await electronApi().gitDiscard(workspace, repoPath, paths, expectedDigest)
      } catch (e) {
        result = failedOperation('discard', e)
      }
      await recordLocalActivity(numericSessionId, repoPath, result, started)
      return result
    },
  }
}

/**
 * CLOUD 与 LOCAL 代理共用（技术方案 2026-12-30 §4.4.2）：LOCAL 会话的请求经服务端按 executionMode
 * 分流到绑定执行端设备，URL / 参数 / DTO 与 CLOUD 完全一致。
 * 慢端点 timeout 必须严格大于服务端对应 op 档位（§4.4.3 预算表）。
 * 所有请求带 `skipErrorToast: true`：错误由 provider 返回的 { error } / unavailableReason 或
 * 调用方（useGitOperations / Git 管理视图的错误态）自己呈现，axios 拦截器不再弹全局错误条——
 * 例如旧执行端的「版本过旧」文案在侧边栏只显示「Git 状态不可用」而不是弹 toast。
 */
export function createCloudGitProvider(sessionId: string): WorkspaceGitProvider {
  const numericSessionId = Number(sessionId)
  if (!Number.isFinite(numericSessionId) || numericSessionId <= 0) {
    return {
      async getRepos() {
        return { isRootGit: false, repos: [], error: '会话未就绪' }
      },
      async getStatus() {
        return emptyStatus('会话未就绪')
      },
      async refreshStatus() {
        return emptyStatus('会话未就绪')
      },
      async getFileDiff(relativePath: string) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: '会话未就绪',
        }
      },
      async commit() { return failedOperation('commit', new Error('会话未就绪')) },
      async generateCommitMessage() { throw new Error('会话未就绪') },
      async commitWithMessage() { return failedOperation('commit', new Error('会话未就绪')) },
      async stage() { return failedOperation('stage', new Error('会话未就绪')) },
      async unstage() { return failedOperation('unstage', new Error('会话未就绪')) },
      async pull() { return failedOperation('pull', new Error('会话未就绪')) },
      async push() { return failedOperation('push', new Error('会话未就绪')) },
      async getLog() { throw new Error('会话未就绪') },
      async getCommitFiles() { throw new Error('会话未就绪') },
      async getCommitFileDiff(relativePath: string) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: '会话未就绪',
        }
      },
      async compareBranches() { throw new Error('会话未就绪') },
      async compareBranchFileDiff(relativePath: string) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: '会话未就绪',
        }
      },
      async getBranches() { throw new Error('会话未就绪') },
      async getStashes() { throw new Error('会话未就绪') },
      async getRemotes() { throw new Error('会话未就绪') },
      async fetchRemote() { return failedOperation('fetch', new Error('会话未就绪')) },
      async switchBranch() { return failedOperation('switch', new Error('会话未就绪')) },
      async stashOp() { return failedOperation('stash', new Error('会话未就绪')) },
      async discard() { return failedOperation('discard', new Error('会话未就绪')) },
    }
  }

  return {
    async getRepos() {
      try {
        const { data } = await api.get('/files/workspace-git-repos', {
          params: { sessionId: numericSessionId },
          timeout: 60_000,
          skipErrorToast: true,
        })
        return {
          isRootGit: !!data?.isRootGit,
          repos: Array.isArray(data?.repos) ? data.repos : [],
          error: data?.error,
        }
      } catch (e: any) {
        return { isRootGit: false, repos: [], error: e?.message || '扫描 Git 仓库失败' }
      }
    },
    async getStatus(repoPath?: string) {
      try {
        const { data } = await api.get('/files/workspace-git-status', {
          params: { sessionId: numericSessionId, repoPath },
          skipErrorToast: true,
        })
        return normalizeStatus(data)
      } catch (e: any) {
        return emptyStatus(e?.message || '读取 Git 状态失败')
      }
    },
    async refreshStatus(repoPath?: string) {
      try {
        // 刷新会并行获取全部远端，最坏等待以单个远端的 60s 超时为界；150s 客户端预算须大于该后端预算
        const { data } = await api.post(
          '/files/workspace-git-refresh',
          { sessionId: numericSessionId, repoPath },
          { timeout: 150_000, skipErrorToast: true },
        )
        return normalizeStatus(data)
      } catch (e: any) {
        return emptyStatus(e?.message || '刷新 Git 远端状态失败')
      }
    },
    async getFileDiff(relativePath: string, repoPath?: string, scope?: GitDiffScope) {
      try {
        const { data } = await api.get('/files/workspace-git-diff', {
          params: {
            sessionId: numericSessionId,
            repoPath,
            path: relativePath,
            ...(scope ? { scope } : {}),
          },
          skipErrorToast: true,
        })
        return normalizeDiff(data, relativePath)
      } catch (e: any) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: e?.message || '读取 Git diff 失败',
        }
      }
    },
    async commit(repoPath?: string, scope?: GitCommitScope) {
      try {
        const { data } = await api.post(
          '/files/workspace-git-commit',
          { sessionId: numericSessionId, repoPath, ...(scope ? { scope } : {}) },
          // 一步提交最坏 = commit_input 30s + LLM 120s（二次调用）+ commit 90s = 240s
          { timeout: 270_000, skipErrorToast: true },
        )
        return data
      } catch (e) {
        return failedOperation('commit', e)
      }
    },
    async generateCommitMessage(repoPath?: string, scope?: GitCommitScope) {
      // 服务端组装变更摘要（diff 载荷不下发前端），只生成不提交
      const { data } = await api.post(
        '/files/workspace-git-commit-message',
        { sessionId: numericSessionId, repoPath, ...(scope ? { scope } : {}) },
        // 最坏 = commit_input 30s + LLM 120s = 150s
        { timeout: 180_000, skipErrorToast: true },
      )
      return data
    },
    async commitWithMessage(message: string, repoPath?: string, scope?: GitCommitScope) {
      try {
        const { data } = await api.post(
          '/files/workspace-git-commit',
          { sessionId: numericSessionId, repoPath, message, ...(scope ? { scope } : {}) },
          { timeout: 270_000, skipErrorToast: true },
        )
        return data
      } catch (e) {
        return failedOperation('commit', e)
      }
    },
    async stage(paths: string[] | null, repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-stage', {
          sessionId: numericSessionId, repoPath, paths,
        }, { timeout: 60_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('stage', e)
      }
    },
    async unstage(paths: string[] | null, repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-unstage', {
          sessionId: numericSessionId, repoPath, paths,
        }, { timeout: 60_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('unstage', e)
      }
    },
    async pull(repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-pull', { sessionId: numericSessionId, repoPath }, { timeout: 180_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('pull', e)
      }
    },
    async push(repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-push', { sessionId: numericSessionId, repoPath }, { timeout: 180_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('push', e)
      }
    },
    async getLog(opts?: GitLogQuery, repoPath?: string) {
      const { data } = await api.get('/files/workspace-git-log', {
        params: {
          sessionId: numericSessionId,
          repoPath,
          limit: opts?.limit,
          offset: opts?.offset,
          path: opts?.path,
          keyword: opts?.keyword,
          allBranches: opts?.allBranches ? true : undefined,
        },
        skipErrorToast: true,
      })
      return Array.isArray(data) ? normalizeLogEntries(data) : []
    },
    async getCommitFiles(hash: string, repoPath?: string) {
      const { data } = await api.get('/files/workspace-git-commit', {
        params: { sessionId: numericSessionId, repoPath, hash },
        skipErrorToast: true,
      })
      return {
        hash: data?.hash ?? hash,
        files: Array.isArray(data?.files) ? data.files : [],
        body: typeof data?.body === 'string' ? data.body : '',
      }
    },
    async getCommitFileDiff(hash: string, relativePath: string, repoPath?: string, oldPath?: string) {
      try {
        const { data } = await api.get('/files/workspace-git-commit-file-diff', {
          params: { sessionId: numericSessionId, repoPath, hash, path: relativePath, oldPath },
          skipErrorToast: true,
        })
        return normalizeDiff(data, relativePath)
      } catch (e: any) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: e?.message || '读取提交 diff 失败',
        }
      }
    },
    async compareBranches(base: string, target: string, repoPath?: string) {
      const { data } = await api.get('/files/workspace-git-branch-compare', {
        params: { sessionId: numericSessionId, repoPath, base, target },
        skipErrorToast: true,
      })
      return {
        base: data?.base ?? base,
        target: data?.target ?? target,
        aheadCount: data?.aheadCount ?? 0,
        behindCount: data?.behindCount ?? 0,
        files: Array.isArray(data?.files) ? data.files : [],
      }
    },
    async compareBranchFileDiff(base: string, target: string, relativePath: string, repoPath?: string, oldPath?: string) {
      try {
        const { data } = await api.get('/files/workspace-git-branch-compare-file-diff', {
          params: { sessionId: numericSessionId, repoPath, base, target, path: relativePath, oldPath },
          skipErrorToast: true,
        })
        return normalizeDiff(data, relativePath)
      } catch (e: any) {
        return {
          path: relativePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: e?.message || '读取分支对比 diff 失败',
        }
      }
    },
    async getBranches(repoPath?: string) {
      const { data } = await api.get('/files/workspace-git-branches', {
        params: { sessionId: numericSessionId, repoPath },
        skipErrorToast: true,
      })
      return Array.isArray(data) ? data : []
    },
    async getStashes(repoPath?: string) {
      const { data } = await api.get('/files/workspace-git-stashes', {
        params: { sessionId: numericSessionId, repoPath },
        skipErrorToast: true,
      })
      return Array.isArray(data) ? data : []
    },
    async getRemotes(repoPath?: string) {
      const { data } = await api.get('/files/workspace-git-remotes', {
        params: { sessionId: numericSessionId, repoPath },
        skipErrorToast: true,
      })
      return Array.isArray(data) ? data : []
    },
    async fetchRemote(repoPath?: string) {
      try {
        // 获取会并行拉取全部远端，最坏等待以单个远端的 60s 超时为界；150s 客户端预算须大于该后端预算
        const { data } = await api.post(
          '/files/workspace-git-fetch',
          { sessionId: numericSessionId, repoPath },
          { timeout: 180_000, skipErrorToast: true },
        )
        return data
      } catch (e) {
        return failedOperation('fetch', e)
      }
    },
    async switchBranch(branch: string, opts?: { create?: boolean }, repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-switch-branch', {
          sessionId: numericSessionId, repoPath, branch, create: opts?.create === true,
        }, { timeout: 150_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('switch', e)
      }
    },
    async stashOp(action: GitStashAction, ref: string, repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-stash', {
          sessionId: numericSessionId, repoPath, action, ref,
        }, { timeout: 90_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('stash', e)
      }
    },
    async discard(paths: string[] | null, expectedDigest?: string, repoPath?: string) {
      try {
        const { data } = await api.post('/files/workspace-git-discard', {
          sessionId: numericSessionId, repoPath, paths, expectedDigest,
        }, { timeout: 90_000, skipErrorToast: true })
        return data
      } catch (e) {
        return failedOperation('discard', e)
      }
    },
  }
}

export function canUseLocalGit(): boolean {
  return typeof window !== 'undefined' && !!window.electronAPI?.gitStatus
}

/**
 * Git provider 选择（技术方案 2026-12-30 §4.4.2）：
 * - CLOUD：HTTP provider（不变）
 * - LOCAL 非执行端（浏览器 / 安卓 / 另一台机器，localProxySessionId 非空）：复用 createCloudGitProvider，
 *   请求打到服务端，由服务端按 executionMode 分流后 WS 代理到绑定执行端设备
 * - LOCAL 执行端本机 Electron（localProxySessionId 为空 + canUseLocalGit）：本机 IPC 直连（不变）
 * - 设备身份未解析完成前返回 null：避免启动早期误用本机 IPC 跑远程路径，或先发一轮无效代理
 */
export function useWorkspaceGitProvider(
  executionMode: Ref<string>,
  workspace: Ref<string>,
  sessionId: Ref<string | null>,
  localProxySessionId: Ref<string | null>,
  deviceResolved: Ref<boolean>,
) {
  return computed<WorkspaceGitProvider | null>(() => {
    if (executionMode.value === 'CLOUD' && sessionId.value) {
      return createCloudGitProvider(sessionId.value)
    }
    if (executionMode.value !== 'LOCAL' || !workspace.value || !sessionId.value) return null
    if (!deviceResolved.value) return null
    if (localProxySessionId.value) {
      return createCloudGitProvider(localProxySessionId.value)
    }
    if (canUseLocalGit()) {
      return createLocalGitProvider(workspace.value, sessionId.value)
    }
    return null
  })
}
