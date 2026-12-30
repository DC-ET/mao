import { searchLocalWorkspace } from '../composables/workspace-file-provider'
import { isElectronClient } from './platform'
import { resolveWithinWorkspace } from './workspace-path'

/**
 * LOCAL 会话文件树远程代理的设备端执行器（技术方案 2026-11-17 §4.2）。
 * 服务端把 file_op_request 定向投给执行端设备的 Electron renderer 连接；这里按 op 调
 * 既有 preload 文件原语执行并组装 file_op_result 回帧。read / bytes 类 IPC handler 自身
 * 无 workspace containment 校验（仅 list-directory 有），因此统一在本层前置校验（防 .. 逃逸）。
 * 回帧尺寸预检按最终整帧 UTF-8 字节（D8）：WS 入站 maxPayload 4MB，超限会断连——
 * 宁可回友好错误，不可超限（不能用字符串 length：那是 UTF-16 数，中文 3 字节/字符会系统性低估）。
 */

/** LOCAL 会话远程 Git 操作集合（技术方案 2026-12-30 §4.2）：22 个，复用既有 preload git 桥。 */
export type RemoteGitOp =
  | 'git_repos' | 'git_status' | 'git_status_refresh' | 'git_file_diff' | 'git_log'
  | 'git_commit_files' | 'git_commit_file_diff' | 'git_branch_compare' | 'git_branch_compare_file_diff'
  | 'git_branches' | 'git_stashes' | 'git_remotes' | 'git_commit_input'
  | 'git_commit' | 'git_pull' | 'git_push' | 'git_fetch' | 'git_switch_branch'
  | 'git_stash_op' | 'git_discard' | 'git_stage' | 'git_unstage'

export type LocalFileOp =
  | 'list' | 'read' | 'search' | 'files'
  | 'mkdir' | 'write' | 'rename' | 'move' | 'delete' | 'copy' | 'upload'
  | 'attachment_upload'
  | RemoteGitOp

export interface LocalFileOpRequest {
  requestId: string
  op: LocalFileOp
  params: Record<string, unknown>
  workspace: string
}

export interface LocalFileOpResultFrame {
  type: 'file_op_result'
  sessionId: number
  requestId: string
  ok: boolean
  data?: unknown
  error?: string
  code?: number
}

/** 回帧字节上限（D8）：maxPayload 4MB 额度的保守截断线，减信封与转义余量。 */
export const FILE_OP_MAX_FRAME_BYTES = 700 * 1024

const OP_NOT_SUPPORTED = '当前客户端不支持执行文件操作'
const GIT_OP_NOT_SUPPORTED = '当前客户端不支持远程 Git 操作'
const GIT_DIFF_OPS: ReadonlySet<string> = new Set(['git_file_diff', 'git_commit_file_diff', 'git_branch_compare_file_diff'])

/** Git 回帧字节上限（技术方案 2026-12-30 §4.3.2）：3MB，低于服务端 WS 入站 4MB 上限，留信封 / 转义余量。 */
export const GIT_OP_MAX_FRAME_BYTES = 3 * 1024 * 1024
const WRITE_OPS: ReadonlySet<string> = new Set([
  'mkdir', 'write', 'rename', 'move', 'delete', 'copy', 'upload',
])

function frameBytes(frame: LocalFileOpResultFrame): number {
  return new TextEncoder().encode(JSON.stringify(frame)).length
}

/** 与 main.cjs list-directory 的 containment 口径一致：workspace 内或 workspace 本身。 */
function resolveContainedPath(workspace: string, relativePath: unknown): string | null {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return null
  return resolveWithinWorkspace(workspace, relativePath)
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}


type GitLogOptions = {
  limit?: number
  offset?: number
  path?: string
  keyword?: string
  allBranches?: boolean
}

function gitOptText(value: unknown, label: string): string | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error(`${label}不合法`)
  return value.length > 0 ? value : undefined
}

function gitReqText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`缺少${label}`)
  return value
}

/** undefined 原样保留：设备端 normalizeStagePaths 会拒绝缺省，绝不能兜底成 null（= 全部）。 */
function gitPaths(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('文件路径列表不合法')
  }
  return value as string[]
}

function gitScope(value: unknown): 'staged' | 'all' {
  return value === 'staged' ? 'staged' : 'all'
}

function gitDiffScope(value: unknown): 'staged' | 'unstaged' | undefined {
  return value === 'staged' || value === 'unstaged' ? value : undefined
}

function gitLogOptions(value: unknown): GitLogOptions {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const out: GitLogOptions = {}
  if (typeof raw.limit === 'number') out.limit = raw.limit
  if (typeof raw.offset === 'number') out.offset = raw.offset
  if (typeof raw.path === 'string') out.path = raw.path
  if (typeof raw.keyword === 'string') out.keyword = raw.keyword
  if (typeof raw.allBranches === 'boolean') out.allBranches = raw.allBranches
  return out
}

function gitBridge<T extends (...args: never[]) => Promise<unknown>>(fn: T | undefined): T {
  if (typeof fn !== 'function') throw new Error(GIT_OP_NOT_SUPPORTED)
  return fn
}

async function runGitOp(api: ElectronAPI, op: RemoteGitOp, params: Record<string, unknown>, workspace: string): Promise<unknown> {
  const repoPath = gitOptText(params.repoPath, '仓库路径')
  switch (op) {
    case 'git_repos':
      return await gitBridge(api.gitRepos)(workspace)
    case 'git_status':
      return await gitBridge(api.gitStatus)(workspace, repoPath)
    case 'git_status_refresh':
      return await gitBridge(api.refreshGitStatus)(workspace, repoPath)
    case 'git_file_diff':
      return await gitBridge(api.gitFileDiff)(
        workspace, repoPath, gitReqText(params.path, '文件路径'), gitDiffScope(params.scope),
      )
    case 'git_log':
      return await gitBridge(api.gitLog)(workspace, repoPath, gitLogOptions(params.options))
    case 'git_commit_files':
      return await gitBridge(api.gitCommitFiles)(workspace, repoPath, gitReqText(params.hash, '提交哈希'))
    case 'git_commit_file_diff':
      return await gitBridge(api.gitCommitFileDiff)(
        workspace, repoPath, gitReqText(params.hash, '提交哈希'), gitReqText(params.path, '文件路径'),
        gitOptText(params.oldPath, '旧文件路径'),
      )
    case 'git_branch_compare':
      return await gitBridge(api.gitBranchCompare)(
        workspace, repoPath, gitReqText(params.base, '基准分支'), gitReqText(params.target, '目标分支'),
      )
    case 'git_branch_compare_file_diff':
      return await gitBridge(api.gitBranchCompareFileDiff)(
        workspace, repoPath, gitReqText(params.base, '基准分支'), gitReqText(params.target, '目标分支'),
        gitReqText(params.path, '文件路径'), gitOptText(params.oldPath, '旧文件路径'),
      )
    case 'git_branches':
      return await gitBridge(api.gitBranches)(workspace, repoPath)
    case 'git_stashes':
      return await gitBridge(api.gitStashes)(workspace, repoPath)
    case 'git_remotes':
      return await gitBridge(api.gitRemotes)(workspace, repoPath)
    case 'git_commit_input':
      return await gitBridge(api.gitCommitInput)(workspace, repoPath, gitScope(params.scope))
    case 'git_commit': {
      // 消息只需是字符串：空串也原样下发，由设备端 validateCommitMessage 返回 success:false 业务结果
      if (typeof params.message !== 'string') throw new Error('缺少提交信息')
      return await gitBridge(api.gitCommit)(workspace, repoPath, params.message, gitScope(params.scope))
    }
    case 'git_pull':
      return await gitBridge(api.gitPull)(workspace, repoPath)
    case 'git_push':
      return await gitBridge(api.gitPush)(workspace, repoPath)
    case 'git_fetch':
      return await gitBridge(api.gitFetch)(workspace, repoPath)
    case 'git_switch_branch':
      return await gitBridge(api.gitSwitchBranch)(
        workspace, repoPath, gitReqText(params.branch, '分支名'), params.create === true,
      )
    case 'git_stash_op': {
      const action = params.action
      if (action !== 'apply' && action !== 'pop' && action !== 'drop') throw new Error('stash 操作类型无效')
      return await gitBridge(api.gitStashOp)(workspace, repoPath, action, gitReqText(params.ref, 'stash 引用'))
    }
    case 'git_discard':
      return await gitBridge(api.gitDiscard)(
        workspace, repoPath, gitPaths(params.paths) as string[] | null, gitOptText(params.expectedDigest, '改动摘要'),
      )
    case 'git_stage':
      return await gitBridge(api.gitStage)(workspace, repoPath, gitPaths(params.paths) as string[] | null)
    case 'git_unstage':
      return await gitBridge(api.gitUnstage)(workspace, repoPath, gitPaths(params.paths) as string[] | null)
    default:
      throw new Error(GIT_OP_NOT_SUPPORTED)
  }
}

type FrameBase = Pick<LocalFileOpResultFrame, 'type' | 'sessionId' | 'requestId'>

function isGitOperationResult(data: unknown): boolean {
  if (data == null || typeof data !== 'object') return false
  const raw = data as { success?: unknown; operation?: unknown }
  return typeof raw.success === 'boolean' && typeof raw.operation === 'string'
}

/** 按 UTF-16 长度切片并避免切开代理对（镜像 gitStatus.cjs 的 UTF-8 安全截断）。 */
function utf8SafeSlice(text: string, length: number): string {
  if (length >= text.length) return text
  if (length <= 0) return ''
  let end = length
  const prev = text.charCodeAt(end - 1)
  const next = text.charCodeAt(end)
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1
  return text.slice(0, end)
}

function fitContentTail(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2)
    if (fits(utf8SafeSlice(text, mid))) lo = mid
    else hi = mid - 1
  }
  return utf8SafeSlice(text, lo)
}

function buildGitFrame(base: FrameBase, op: RemoteGitOp, data: unknown): LocalFileOpResultFrame {
  // 写操作结果（GitOperationResult，含 success:false + error/conflict/stashRef）先于通用 { error } 判定：
  // 一律成功帧原样透传；读类失败（无 success 字段的 { error }）才转失败帧。
  if (!isGitOperationResult(data) && data != null && typeof data === 'object') {
    const err = (data as { error?: unknown }).error
    if (typeof err === 'string') {
      return { ...base, ok: false, error: err }
    }
  }
  const frame: LocalFileOpResultFrame = { ...base, ok: true, data }
  if (frameBytes(frame) <= GIT_OP_MAX_FRAME_BYTES) return frame
  if (!GIT_DIFF_OPS.has(op)) {
    return { ...base, ok: false, error: `Git 返回数据过大（${op}），请缩小查询范围后重试` }
  }
  const dto = data as { beforeContent?: unknown; afterContent?: unknown } | null
  if (dto == null || typeof dto !== 'object') {
    return { ...base, ok: false, error: 'Git 差异内容过大，请在桌面客户端查看' }
  }
  const beforeFull = typeof dto.beforeContent === 'string' ? dto.beforeContent : ''
  const afterFull = typeof dto.afterContent === 'string' ? dto.afterContent : ''
  const payload = { ...(dto as Record<string, unknown>), truncated: true }
  const fits = (beforeContent: string, afterContent: string): boolean => frameBytes({
    ...base,
    ok: true,
    data: { ...payload, beforeContent, afterContent },
  }) <= GIT_OP_MAX_FRAME_BYTES
  const after = fitContentTail(afterFull, (candidate) => fits(beforeFull, candidate))
  const before = fitContentTail(beforeFull, (candidate) => fits(candidate, after))
  const truncatedFrame: LocalFileOpResultFrame = {
    ...base,
    ok: true,
    data: { ...payload, beforeContent: before, afterContent: after },
  }
  if (frameBytes(truncatedFrame) > GIT_OP_MAX_FRAME_BYTES) {
    return { ...base, ok: false, error: 'Git 差异内容过大，请在桌面客户端查看' }
  }
  return truncatedFrame
}

async function runOp(request: LocalFileOpRequest): Promise<unknown> {
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!isElectronClient() || !api) {
    throw new Error(OP_NOT_SUPPORTED)
  }
  const { op, params, workspace } = request
  if (op === 'attachment_upload') {
    // 浏览器端附件中继（技术方案 2026-12-29 §4.2.1）：该 op 不使用 workspace，放在 workspace 校验之前。
    const save = api?.localSaveAttachment
    if (typeof save !== 'function') throw new Error(OP_NOT_SUPPORTED)
    const sessionId = params.sessionId
    if (typeof sessionId !== 'number' || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
      throw new Error('会话无效')
    }
    const result = await save({
      sessionId,
      fileName: typeof params.fileName === 'string' ? params.fileName : '',
      size: typeof params.size === 'number' ? params.size : NaN,
      url: typeof params.url === 'string' ? params.url : '',
      maxSizeMb: typeof params.maxSizeMb === 'number' ? params.maxSizeMb : undefined,
    })
    if (result == null || result.ok !== true) {
      throw new Error((result && result.error) || '附件保存失败')
    }
    const absolutePath = typeof result.absolutePath === 'string' ? result.absolutePath : ''
    if (!absolutePath) throw new Error('附件保存失败')
    return { absolutePath, fileName: typeof result.fileName === 'string' ? result.fileName : '' }
  }
  if (!workspace || typeof workspace !== 'string') {
    throw new Error('缺少工作区路径')
  }
  if (op.startsWith('git_')) {
    return runGitOp(api, op as RemoteGitOp, params ?? {}, workspace)
  }
  if (WRITE_OPS.has(op)) {
    const api = window.electronAPI
    if (typeof api?.localWorkspaceWrite !== 'function') {
      throw new Error(OP_NOT_SUPPORTED)
    }
    const result = await api.localWorkspaceWrite({ workspace, op, params })
    if (result != null && result.ok === false) {
      const error = new Error(result.error || '操作失败') as Error & { code?: number }
      if (typeof result.code === 'number') error.code = result.code
      throw error
    }
    return result != null && result.ok === true ? result.data : result
  }
  switch (op) {
    case 'list': {
      const abs = resolveContainedPath(workspace, params.dir !== undefined ? params.dir : '.')
      if (abs == null) throw new Error('路径越出工作区范围')
      return await api.listDirectory(abs, workspace)
    }
    case 'read': {
      const abs = resolveContainedPath(workspace, params.path)
      if (abs == null) throw new Error('路径越出工作区范围')
      return await api.localReadFile({
        path: abs,
        offset: typeof params.offset === 'number' ? params.offset : 0,
        limit: typeof params.limit === 'number' ? params.limit : 5000,
      })
    }
    case 'search': {
      if (typeof params.pattern !== 'string' || params.pattern.trim().length === 0) {
        throw new Error('缺少搜索关键词')
      }
      return await searchLocalWorkspace(workspace, params.pattern, typeof params.limit === 'number' ? params.limit : 100)
    }
    case 'files': {
      return await api.listWorkspaceFiles(workspace, asOptionalString(params.filter), typeof params.limit === 'number' ? params.limit : 20)
    }
    default:
      throw new Error(`不支持的文件操作类型: ${String(op)}`)
  }
}

/**
 * 执行一次文件代理请求并组装回帧。永不抛错：任何失败（不支持 / 越界 / IPC 报错 /
 * 结果超尺寸）都收敛为 ok=false 的中文错误帧，由服务端透传给发起端展示。
 * 设备端 IPC 结果带 error 字段（如「Access denied: path outside workspace」）时同样收敛为失败帧。
 */
export async function executeLocalFileOp(sessionId: number, request: LocalFileOpRequest): Promise<LocalFileOpResultFrame> {
  const base = { type: 'file_op_result' as const, sessionId, requestId: request.requestId }
  try {
    let data: unknown
    try {
      data = await runOp(request)
    } catch (e) {
      const code = e instanceof Error ? (e as Error & { code?: unknown }).code : undefined
      return {
        ...base,
        ok: false,
        error: e instanceof Error ? e.message : '文件操作执行失败',
        ...(typeof code === 'number' && Number.isInteger(code) ? { code } : {}),
      }
    }
    if (request.op.startsWith('git_')) {
      return buildGitFrame(base, request.op as RemoteGitOp, data)
    }
    // 设备端原语失败不抛错而是返回 { error }（如 list-directory 的越界 / 不存在文案）：转为失败帧
    if (data != null && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
      const code = (data as { code?: unknown }).code
      return {
        ...base,
        ok: false,
        error: (data as { error: string }).error,
        ...(typeof code === 'number' && Number.isInteger(code) ? { code } : {}),
      }
    }
    const frame: LocalFileOpResultFrame = { ...base, ok: true, data }
    if (frameBytes(frame) > FILE_OP_MAX_FRAME_BYTES) {
      return { ...base, ok: false, error: '文件过大，移动端暂不支持查看该文件' }
    }
    return frame
  } catch (e) {
    return { ...base, ok: false, error: e instanceof Error ? e.message : '文件操作执行失败' }
  }
}
