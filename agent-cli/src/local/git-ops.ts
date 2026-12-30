/**
 * LOCAL 会话远程 Git 代理的 CLI 执行端适配层（技术方案 2026-12-30 CLI 执行端 §4.2）。
 *
 * 桌面端分两层：renderer 的 `local-file-op.ts` `runGitOp`（参数归一 / 校验）、main 的 `gitIpc.cjs`
 *（每个 handler 自己的 try/catch 降级）。CLI 没有 IPC，这里把两层合到一处：参数归一与桌面逐项同序，
 * 降级逐项镜像 `gitIpc.cjs`；帧构建镜像桌面 `buildGitFrame`，产出的回帧与桌面逐字段同形，服务端
 * `normalizeResult` 直接透传、不区分执行端类型。
 *
 * 引擎是 `desktop/electron/gitStatus.cjs`、`gitOperations.cjs` 的 vendor 副本（`npm run sync:git` 同步），
 * 运行期从 `agent-cli/vendor/` 解析：`dist/local/git-ops.js` 与 `src/local/git-ops.ts` 向上两级都是 agent-cli/。
 */

export type RemoteGitOp =
  | 'git_repos' | 'git_status' | 'git_status_refresh' | 'git_file_diff' | 'git_log'
  | 'git_commit_files' | 'git_commit_file_diff' | 'git_branch_compare' | 'git_branch_compare_file_diff'
  | 'git_branches' | 'git_stashes' | 'git_remotes' | 'git_commit_input'
  | 'git_commit' | 'git_pull' | 'git_push' | 'git_fetch' | 'git_switch_branch'
  | 'git_stash_op' | 'git_discard' | 'git_stage' | 'git_unstage';

/** 22 个 git op 清单（与服务端 RemoteGitOp / 桌面 RemoteGitOp 逐字一致，单测锚定）。 */
export const REMOTE_GIT_OPS: readonly RemoteGitOp[] = [
  'git_repos', 'git_status', 'git_status_refresh', 'git_file_diff', 'git_log',
  'git_commit_files', 'git_commit_file_diff', 'git_branch_compare', 'git_branch_compare_file_diff',
  'git_branches', 'git_stashes', 'git_remotes', 'git_commit_input',
  'git_commit', 'git_pull', 'git_push', 'git_fetch', 'git_switch_branch',
  'git_stash_op', 'git_discard', 'git_stage', 'git_unstage',
];

export function isGitRemoteOp(op: string): op is RemoteGitOp {
  return op.startsWith('git_');
}

/** Git 回帧字节上限（与桌面 `local-file-op.ts` 的 `GIT_OP_MAX_FRAME_BYTES` 同值）：低于服务端 WS 入站 4MB。 */
export const GIT_OP_MAX_FRAME_BYTES = 3 * 1024 * 1024;

const GIT_OP_NOT_SUPPORTED = '当前客户端不支持远程 Git 操作';
const GIT_DIFF_OPS: ReadonlySet<string> = new Set([
  'git_file_diff', 'git_commit_file_diff', 'git_branch_compare_file_diff',
]);

export interface GitFrameBase {
  type: 'file_op_result';
  sessionId: number;
  requestId: string;
}

export interface GitOpResultFrame extends GitFrameBase {
  ok: boolean;
  data?: unknown;
  error?: string;
}

type GitLogOptions = {
  limit?: number;
  offset?: number;
  path?: string;
  keyword?: string;
  allBranches?: boolean;
};

interface GitStatusEngine {
  listGitRepos(workspace: string): Promise<unknown>;
  getGitStatus(workspace: string, repoPath?: string): Promise<unknown>;
  refreshGitStatus(workspace: string, repoPath?: string): Promise<unknown>;
  getGitFileDiff(workspace: string, repoPath: string | undefined, relativePath: string, scope?: 'staged' | 'unstaged'): Promise<unknown>;
  getGitLog(workspace: string, repoPath: string | undefined, options: GitLogOptions): Promise<unknown>;
  getGitCommitFiles(workspace: string, repoPath: string | undefined, hash: string): Promise<unknown>;
  getGitCommitFileDiff(workspace: string, repoPath: string | undefined, hash: string, relativePath: string, oldPath?: string): Promise<unknown>;
  getGitBranchCompare(workspace: string, repoPath: string | undefined, base: string, target: string): Promise<unknown>;
  getGitBranchCompareFileDiff(workspace: string, repoPath: string | undefined, base: string, target: string, relativePath: string, oldPath?: string): Promise<unknown>;
  getGitBranches(workspace: string, repoPath?: string): Promise<unknown>;
  getGitStashes(workspace: string, repoPath?: string): Promise<unknown>;
  getGitRemotes(workspace: string, repoPath?: string): Promise<unknown>;
}

interface GitOperationsEngine {
  buildCommitInput(workspace: string, repoPath: string | undefined, scope?: 'staged' | 'all'): Promise<unknown>;
  commit(workspace: string, repoPath: string | undefined, message: string, scope?: 'staged' | 'all'): Promise<unknown>;
  pull(workspace: string, repoPath?: string): Promise<unknown>;
  push(workspace: string, repoPath?: string): Promise<unknown>;
  fetch(workspace: string, repoPath?: string): Promise<unknown>;
  switchBranch(workspace: string, repoPath: string | undefined, branch: string, create: boolean): Promise<unknown>;
  stashOp(workspace: string, repoPath: string | undefined, action: string, ref: string): Promise<unknown>;
  discard(workspace: string, repoPath: string | undefined, paths: string[] | null, expectedDigest?: string): Promise<unknown>;
  stage(workspace: string, repoPath: string | undefined, paths: string[] | null | undefined): Promise<unknown>;
  unstage(workspace: string, repoPath: string | undefined, paths: string[] | null | undefined): Promise<unknown>;
}

// eslint-disable-next-line @typescript-eslint/no-require-imports
const gitStatusEngine = require('../../vendor/gitStatus.cjs') as GitStatusEngine;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gitOperationsEngine = require('../../vendor/gitOperations.cjs') as GitOperationsEngine;

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : '';
}

/** 与桌面 `local-file-op.ts` 的同名工具逐项同口径（`null` → undefined，空串 → undefined，非字符串 → 「{label}不合法」）。 */
function gitOptText(value: unknown, label: string): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') throw new Error(`${label}不合法`);
  return value.length > 0 ? value : undefined;
}

function gitReqText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`缺少${label}`);
  return value;
}

/**
 * `undefined` 原样保留：引擎对 `stage / unstage` 的缺参必须拒绝，绝不能兜底成 `null`（= 全部）。
 * 仅 `git_discard` 按 `gitIpc.cjs:181-191` 的口径把 `undefined` 归一成 `null`（= 全部，须带 digest）。
 */
function gitPaths(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error('文件路径列表不合法');
  }
  return value as string[];
}

function gitScope(value: unknown): 'staged' | 'all' {
  return value === 'staged' ? 'staged' : 'all';
}

function gitDiffScope(value: unknown): 'staged' | 'unstaged' | undefined {
  return value === 'staged' || value === 'unstaged' ? value : undefined;
}

function gitLogOptions(value: unknown): GitLogOptions {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const out: GitLogOptions = {};
  if (typeof raw.limit === 'number') out.limit = raw.limit;
  if (typeof raw.offset === 'number') out.offset = raw.offset;
  if (typeof raw.path === 'string') out.path = raw.path;
  if (typeof raw.keyword === 'string') out.keyword = raw.keyword;
  if (typeof raw.allBranches === 'boolean') out.allBranches = raw.allBranches;
  return out;
}

/**
 * 执行一次 `git_*` 请求（桌面 renderer `runGitOp` 的参数归一 + `gitIpc.cjs` 的 try/catch 降级合并）。
 * `workspace` 由 LocalExecutor.resolveWorkspace 收窄后显式传入；`repoPath` 允许空（工作区根），非空须
 * 一级子目录——最终由引擎 `resolveRepoDir` 把关。
 * 读 op 的异常降级成 `{ error }` 或降级 diff 对象（由 buildGitFrame 转帧）；写 op 不 catch，异常冒泡到
 * `executeFileOp` 外层 catch 成失败帧（镜像 IPC reject）。
 */
export async function runGitOp(
  workspace: string,
  op: RemoteGitOp,
  params: Record<string, unknown>,
): Promise<unknown> {
  // 桌面在 switch 之前统一归一 repoPath（含 git_repos）：非法值先抛「仓库路径不合法」
  const repoPath = gitOptText(params.repoPath, '仓库路径');
  switch (op) {
    case 'git_repos':
      try {
        return await gitStatusEngine.listGitRepos(workspace);
      } catch (e) {
        return { isRootGit: false, repos: [], error: errorText(e) || '扫描 Git 仓库失败' };
      }
    case 'git_status':
      try {
        return await gitStatusEngine.getGitStatus(workspace, repoPath);
      } catch (e) {
        return { isGit: false, remoteStatusAvailable: false, error: errorText(e) || '读取 Git 状态失败' };
      }
    case 'git_status_refresh':
      try {
        return await gitStatusEngine.refreshGitStatus(workspace, repoPath);
      } catch (e) {
        return { isGit: false, remoteStatusAvailable: false, error: errorText(e) || '刷新 Git 状态失败' };
      }
    case 'git_file_diff': {
      const filePath = gitReqText(params.path, '文件路径');
      const scope = gitDiffScope(params.scope);
      try {
        return await gitStatusEngine.getGitFileDiff(workspace, repoPath, filePath, scope);
      } catch (e) {
        return {
          path: filePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: errorText(e) || '读取 Git diff 失败',
        };
      }
    }
    case 'git_log':
      try {
        return await gitStatusEngine.getGitLog(workspace, repoPath, gitLogOptions(params.options));
      } catch (e) {
        return { error: errorText(e) || '读取提交历史失败' };
      }
    case 'git_commit_files': {
      const hash = gitReqText(params.hash, '提交哈希');
      try {
        return await gitStatusEngine.getGitCommitFiles(workspace, repoPath, hash);
      } catch (e) {
        return { error: errorText(e) || '读取提交文件清单失败' };
      }
    }
    case 'git_commit_file_diff': {
      const hash = gitReqText(params.hash, '提交哈希');
      const filePath = gitReqText(params.path, '文件路径');
      const oldPath = gitOptText(params.oldPath, '旧文件路径');
      try {
        return await gitStatusEngine.getGitCommitFileDiff(workspace, repoPath, hash, filePath, oldPath);
      } catch (e) {
        return {
          path: filePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: errorText(e) || '读取提交 diff 失败',
        };
      }
    }
    case 'git_branch_compare': {
      const base = gitReqText(params.base, '基准分支');
      const target = gitReqText(params.target, '目标分支');
      try {
        return await gitStatusEngine.getGitBranchCompare(workspace, repoPath, base, target);
      } catch (e) {
        return { error: errorText(e) || '读取分支对比失败' };
      }
    }
    case 'git_branch_compare_file_diff': {
      const base = gitReqText(params.base, '基准分支');
      const target = gitReqText(params.target, '目标分支');
      const filePath = gitReqText(params.path, '文件路径');
      const oldPath = gitOptText(params.oldPath, '旧文件路径');
      try {
        return await gitStatusEngine.getGitBranchCompareFileDiff(workspace, repoPath, base, target, filePath, oldPath);
      } catch (e) {
        return {
          path: filePath,
          changeType: 'MODIFIED',
          beforeContent: '',
          afterContent: '',
          unavailableReason: errorText(e) || '读取分支 diff 失败',
        };
      }
    }
    case 'git_branches':
      try {
        return await gitStatusEngine.getGitBranches(workspace, repoPath);
      } catch (e) {
        return { error: errorText(e) || '读取分支列表失败' };
      }
    case 'git_stashes':
      try {
        return await gitStatusEngine.getGitStashes(workspace, repoPath);
      } catch (e) {
        return { error: errorText(e) || '读取 stash 列表失败' };
      }
    case 'git_remotes':
      try {
        return await gitStatusEngine.getGitRemotes(workspace, repoPath);
      } catch (e) {
        return { error: errorText(e) || '读取远端列表失败' };
      }
    case 'git_commit_input':
      // 桌面该 handler 无 try/catch：异常冒泡成失败帧；`scope === 'staged'` 空暂存由引擎回 { error }
      return await gitOperationsEngine.buildCommitInput(workspace, repoPath, gitScope(params.scope));
    case 'git_commit':
      // 消息只需是字符串：空串原样下发，由引擎 validateCommitMessage 回 success:false 业务结果
      if (typeof params.message !== 'string') throw new Error('缺少提交信息');
      return await gitOperationsEngine.commit(workspace, repoPath, params.message, gitScope(params.scope));
    case 'git_pull':
      return await gitOperationsEngine.pull(workspace, repoPath);
    case 'git_push':
      return await gitOperationsEngine.push(workspace, repoPath);
    case 'git_fetch':
      return await gitOperationsEngine.fetch(workspace, repoPath);
    case 'git_switch_branch': {
      const branch = gitReqText(params.branch, '分支名');
      return await gitOperationsEngine.switchBranch(workspace, repoPath, branch, params.create === true);
    }
    case 'git_stash_op': {
      const action = params.action;
      if (action !== 'apply' && action !== 'pop' && action !== 'drop') throw new Error('stash 操作类型无效');
      const ref = gitReqText(params.ref, 'stash 引用');
      return await gitOperationsEngine.stashOp(workspace, repoPath, action, ref);
    }
    case 'git_discard':
      // 桌面 gitIpc handler 有 `paths ?? null`（undefined = 全部，须带 expectedDigest）
      return await gitOperationsEngine.discard(
        workspace, repoPath, gitPaths(params.paths) ?? null, gitOptText(params.expectedDigest, '改动摘要'),
      );
    case 'git_stage':
      // paths 原样透传：缺参必须被引擎拒绝，不能退化成「全部暂存」
      return await gitOperationsEngine.stage(workspace, repoPath, gitPaths(params.paths));
    case 'git_unstage':
      return await gitOperationsEngine.unstage(workspace, repoPath, gitPaths(params.paths));
    default:
      throw new Error(GIT_OP_NOT_SUPPORTED);
  }
}

function frameBytes(frame: GitOpResultFrame): number {
  // 整帧 UTF-8 字节数（不能用字符串 length：中文 3 字节/字符会系统性低估）
  return Buffer.byteLength(JSON.stringify(frame), 'utf8');
}

function isGitOperationResult(data: unknown): boolean {
  if (data == null || typeof data !== 'object') return false;
  const raw = data as { success?: unknown; operation?: unknown };
  return typeof raw.success === 'boolean' && typeof raw.operation === 'string';
}

/** 按 UTF-16 长度切片并避免切开代理对（镜像桌面 `local-file-op.ts`）。 */
function utf8SafeSlice(text: string, length: number): string {
  if (length >= text.length) return text;
  if (length <= 0) return '';
  let end = length;
  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return text.slice(0, end);
}

function fitContentTail(text: string, fits: (candidate: string) => boolean): string {
  if (fits(text)) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (fits(utf8SafeSlice(text, mid))) lo = mid;
    else hi = mid - 1;
  }
  return utf8SafeSlice(text, lo);
}

/**
 * 构建 git op 回帧（镜像桌面 `buildGitFrame`，`local-file-op.ts:230-267`）：
 * 1. 写结果（`GitOperationResult`：`success` 布尔 + `operation` 字符串）优先原样成功帧透传，
 *    `success:false` 也保留 `error / conflict / stashRef / branch`（必须先于通用 `{ error }` 判定）；
 * 2. 读类失败（无 `success` 字段的对象带字符串 `error`）→ 失败帧；降级 diff 只带 `unavailableReason`，
 *    自然落入成功数据透传；
 * 3. 整帧超 `GIT_OP_MAX_FRAME_BYTES`：diff 类按 UTF-8 安全从尾部截断并置 `truncated:true`，其它 op 失败帧。
 */
export function buildGitFrame(base: GitFrameBase, op: RemoteGitOp, data: unknown): GitOpResultFrame {
  if (!isGitOperationResult(data) && data != null && typeof data === 'object') {
    const err = (data as { error?: unknown }).error;
    if (typeof err === 'string') {
      return { ...base, ok: false, error: err };
    }
  }
  const frame: GitOpResultFrame = { ...base, ok: true, data };
  if (frameBytes(frame) <= GIT_OP_MAX_FRAME_BYTES) return frame;
  if (!GIT_DIFF_OPS.has(op)) {
    return { ...base, ok: false, error: `Git 返回数据过大（${op}），请缩小查询范围后重试` };
  }
  const dto = data as { beforeContent?: unknown; afterContent?: unknown } | null;
  if (dto == null || typeof dto !== 'object') {
    return { ...base, ok: false, error: 'Git 差异内容过大，请在桌面客户端查看' };
  }
  const beforeFull = typeof dto.beforeContent === 'string' ? dto.beforeContent : '';
  const afterFull = typeof dto.afterContent === 'string' ? dto.afterContent : '';
  const payload = { ...(dto as Record<string, unknown>), truncated: true };
  const fits = (beforeContent: string, afterContent: string): boolean => frameBytes({
    ...base,
    ok: true,
    data: { ...payload, beforeContent, afterContent },
  }) <= GIT_OP_MAX_FRAME_BYTES;
  const after = fitContentTail(afterFull, (candidate) => fits(beforeFull, candidate));
  const before = fitContentTail(beforeFull, (candidate) => fits(candidate, after));
  const truncatedFrame: GitOpResultFrame = {
    ...base,
    ok: true,
    data: { ...payload, beforeContent: before, afterContent: after },
  };
  if (frameBytes(truncatedFrame) > GIT_OP_MAX_FRAME_BYTES) {
    return { ...base, ok: false, error: 'Git 差异内容过大，请在桌面客户端查看' };
  }
  return truncatedFrame;
}
