import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import type { CommitGenerationInput, CommitMessage, GitCommitMessageService } from './git-commit-message.service.js';
import type { GitOperationResult, GitWriteOperationService, LocalGitActivity } from './git-write-operation.service.js';
import type { RemoteFileProxyService, RemoteGitOp } from './remote-file-proxy.service.js';
import type {
  GitBranchCompareDTO,
  GitBranchInfoDTO,
  GitCommitFilesDTO,
  GitDiffScope,
  GitFileDiffDTO,
  GitLogEntryDTO,
  GitRemoteInfoDTO,
  GitReposDTO,
  GitStashEntryDTO,
  GitStatusDTO,
} from './workspace-git.service.js';

/** 与设备端 `gitStatus.cjs` / `gitOperations.cjs` 的入参上限同口径（设备端仍是权威校验）。 */
const MAX_REPO_PATH_LENGTH = 255;
const MAX_REF_LENGTH = 255;
const MAX_PATH_LENGTH = 1024;
const MAX_PATH_LIST = 1000;
const MAX_MESSAGE_BYTES = 64 * 1024;

export type LocalGitCommitScope = 'staged' | 'all';

export interface LocalGitLogOptions {
  limit?: number;
  offset?: number;
  path?: string;
  keyword?: string;
  allBranches?: boolean;
}

/**
 * LOCAL 仓库子目录名（一级子目录，技术方案 2026-12-30 §4.1.2）：
 * 空值（null / undefined / ''）表示工作区根（工作区本身是 git 仓库的情况）；非空时必须是单段目录名，
 * 拒绝 `/`、`\`、`..`、`.`、盘符与 NUL。设备端 `resolveRepoDir` 再次校验存在性与包含关系。
 */
export function normalizeLocalGitRepoPath(input: unknown): string | undefined {
  if (input == null || input === '') return undefined;
  if (typeof input !== 'string' || input.length > MAX_REPO_PATH_LENGTH || input.includes('\0')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '仓库路径不合法');
  }
  if (/^[\\/]/.test(input) || /^[A-Za-z]:/.test(input)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '仓库路径不合法');
  }
  const normalized = input.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized === '') return undefined;
  if (
    normalized === '.' || normalized === '..'
    || normalized.includes('/') || normalized.includes(':')
  ) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '仓库路径不合法');
  }
  return normalized;
}

function optText(value: unknown, label: string, maxLength = MAX_REF_LENGTH): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || value.length > maxLength || value.includes('\0')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `${label}不合法`);
  }
  return value;
}

function optInt(value: unknown, label: string): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `${label}不合法`);
  }
  return value;
}

function requiredText(value: unknown, label: string, maxLength = MAX_REF_LENGTH): string {
  const text = optText(value, label, maxLength);
  if (text == null || text.trim().length === 0) {
    throw new BusinessException(ErrorCode.PARAM_MISSING, `缺少${label}`);
  }
  return text;
}

/** `paths` 保留 undefined / null 的区别：undefined 让设备端 `normalizeStagePaths` 拒绝缺省，null 表示「全部」。 */
function normalizePaths(value: unknown): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_PATH_LIST) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径列表不合法');
  }
  const paths: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0 || item.length > MAX_PATH_LENGTH || item.includes('\0')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径列表不合法');
    }
    paths.push(item);
  }
  return paths;
}

function normalizeScope(scope: unknown): LocalGitCommitScope {
  return scope === 'staged' ? 'staged' : 'all';
}

function assertMessage(message: unknown): string {
  if (typeof message !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '提交信息不合法');
  }
  if (Buffer.byteLength(message, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '提交信息过长');
  }
  return message;
}

/**
 * LOCAL 会话远程 Git 服务（技术方案 2026-12-30 §4.1.2）：
 * 服务端只做「参数整形 → 设备 op → 结果校验 → 审计」，Git 语义全部在绑定执行端设备上执行
 * （经 `RemoteFileProxyService` 的 `git_*` op 委托）。不持有 `WorkspaceGitService` / `pathSandbox`，
 * 从构造上杜绝在服务端碰 LOCAL 路径。
 */
export class LocalWorkspaceGitService {
  constructor(
    private readonly remoteFileProxy: Pick<RemoteFileProxyService, 'execute'>,
    private readonly commitMessageService: Pick<GitCommitMessageService, 'generate'>,
    private readonly gitWriteOperationService: Pick<GitWriteOperationService, 'recordLocalActivity'>,
  ) {}

  async listRepos(session: Session): Promise<GitReposDTO> {
    return this.call(session, 'git_repos', {}) as Promise<GitReposDTO>;
  }

  async getStatus(session: Session, repoPath?: string | null): Promise<GitStatusDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_status', { repoPath: repo }) as Promise<GitStatusDTO>;
  }

  async refreshRemoteStatus(session: Session, repoPath?: string | null): Promise<GitStatusDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_status_refresh', { repoPath: repo }) as Promise<GitStatusDTO>;
  }

  async getFileDiff(
    session: Session,
    repoPath: string | null | undefined,
    path: string,
    scope?: GitDiffScope,
  ): Promise<GitFileDiffDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    const filePath = requiredText(path, '文件路径', MAX_PATH_LENGTH);
    return this.call(session, 'git_file_diff', {
      repoPath: repo,
      path: filePath,
      ...(scope === 'staged' || scope === 'unstaged' ? { scope } : {}),
    }) as Promise<GitFileDiffDTO>;
  }

  async getLog(
    session: Session,
    repoPath: string | null | undefined,
    options?: LocalGitLogOptions,
  ): Promise<GitLogEntryDTO[]> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_log', {
      repoPath: repo,
      options: {
        limit: optInt(options?.limit, '分页大小'),
        offset: optInt(options?.offset, '分页偏移'),
        path: optText(options?.path, '文件路径', MAX_PATH_LENGTH),
        keyword: optText(options?.keyword, '关键词', 100),
        allBranches: options?.allBranches === true,
      },
    }) as Promise<GitLogEntryDTO[]>;
  }

  async getCommitFiles(session: Session, repoPath: string | null | undefined, hash: string): Promise<GitCommitFilesDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_commit_files', {
      repoPath: repo,
      hash: requiredText(hash, '提交哈希', 64),
    }) as Promise<GitCommitFilesDTO>;
  }

  async getCommitFileDiff(
    session: Session,
    repoPath: string | null | undefined,
    hash: string,
    path: string,
    oldPath?: string | null,
  ): Promise<GitFileDiffDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_commit_file_diff', {
      repoPath: repo,
      hash: requiredText(hash, '提交哈希', 64),
      path: requiredText(path, '文件路径', MAX_PATH_LENGTH),
      oldPath: optText(oldPath, '旧文件路径', MAX_PATH_LENGTH),
    }) as Promise<GitFileDiffDTO>;
  }

  async compareBranches(
    session: Session,
    repoPath: string | null | undefined,
    base: string,
    target: string,
  ): Promise<GitBranchCompareDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_branch_compare', {
      repoPath: repo,
      base: requiredText(base, '基准分支', MAX_REF_LENGTH),
      target: requiredText(target, '目标分支', MAX_REF_LENGTH),
    }) as Promise<GitBranchCompareDTO>;
  }

  async compareBranchFileDiff(
    session: Session,
    repoPath: string | null | undefined,
    base: string,
    target: string,
    path: string,
    oldPath?: string | null,
  ): Promise<GitFileDiffDTO> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_branch_compare_file_diff', {
      repoPath: repo,
      base: requiredText(base, '基准分支', MAX_REF_LENGTH),
      target: requiredText(target, '目标分支', MAX_REF_LENGTH),
      path: requiredText(path, '文件路径', MAX_PATH_LENGTH),
      oldPath: optText(oldPath, '旧文件路径', MAX_PATH_LENGTH),
    }) as Promise<GitFileDiffDTO>;
  }

  async getBranches(session: Session, repoPath?: string | null): Promise<GitBranchInfoDTO[]> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_branches', { repoPath: repo }) as Promise<GitBranchInfoDTO[]>;
  }

  async getStashes(session: Session, repoPath?: string | null): Promise<GitStashEntryDTO[]> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_stashes', { repoPath: repo }) as Promise<GitStashEntryDTO[]>;
  }

  async getRemotes(session: Session, repoPath?: string | null): Promise<GitRemoteInfoDTO[]> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    return this.call(session, 'git_remotes', { repoPath: repo }) as Promise<GitRemoteInfoDTO[]>;
  }

  /**
   * 提交编排（技术方案 2026-12-30 §4.1.3）：`typeof message === 'string'` 直接 `git_commit`；
   * 缺省走「设备收集变更（`git_commit_input`）→ 服务端 LLM 生成 → 设备 `git_commit`」两段式。
   */
  async commit(
    session: Session,
    repoPath: string | null | undefined,
    message?: string | null,
    scope?: LocalGitCommitScope | null,
  ): Promise<GitOperationResult> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    const commitScope = normalizeScope(scope);
    const started = Date.now();
    if (typeof message === 'string') {
      const result = await this.call(session, 'git_commit', {
        repoPath: repo,
        message: assertMessage(message),
        scope: commitScope,
      });
      await this.recordWriteActivity(session, repo, result, started, 'commit');
      return result as GitOperationResult;
    }
    const changes = await this.collectCommitInput(session, repo, commitScope);
    let generated: CommitMessage;
    try {
      generated = await this.commitMessageService.generate(session, changes, userIdOf(session));
    } catch (e) {
      // 与直连 IPC 的 commit() 对齐：LLM 抛错时记一条失败 GIT_COMMIT 审计，再原样抛出。
      await this.recordWriteActivity(
        session,
        repo,
        { success: false, operation: 'commit', error: e instanceof Error ? e.message : '提交信息生成失败' },
        started,
        'commit',
      );
      throw e;
    }
    const result = await this.call(session, 'git_commit', {
      repoPath: repo,
      message: generated.message,
      scope: commitScope,
    });
    await this.recordWriteActivity(session, repo, result, started, 'commit');
    return result as GitOperationResult;
  }

  /** 两步提交第一步：只生成不提交，不记审计。 */
  async generateCommitMessage(
    session: Session,
    repoPath: string | null | undefined,
    operatorUserId?: number | null,
    scope?: LocalGitCommitScope | null,
  ): Promise<CommitMessage> {
    const repo = normalizeLocalGitRepoPath(repoPath);
    const changes = await this.collectCommitInput(session, repo, normalizeScope(scope));
    return this.commitMessageService.generate(session, changes, operatorUserId ?? userIdOf(session));
  }

  async pull(session: Session, repoPath?: string | null): Promise<GitOperationResult> {
    return this.writeOp(session, 'git_pull', repoPath, 'pull');
  }

  async push(session: Session, repoPath?: string | null): Promise<GitOperationResult> {
    return this.writeOp(session, 'git_push', repoPath, 'push');
  }

  async fetchRemote(session: Session, repoPath?: string | null): Promise<GitOperationResult> {
    return this.writeOp(session, 'git_fetch', repoPath, 'fetch');
  }

  async switchBranch(
    session: Session,
    repoPath: string | null | undefined,
    branch: string,
    create?: boolean,
  ): Promise<GitOperationResult> {
    const started = Date.now();
    const repo = normalizeLocalGitRepoPath(repoPath);
    const result = await this.call(session, 'git_switch_branch', {
      repoPath: repo,
      branch: requiredText(branch, '分支名', MAX_REF_LENGTH),
      create: create === true,
    });
    await this.recordWriteActivity(session, repo, result, started, 'switch');
    return result as GitOperationResult;
  }

  async stashOp(
    session: Session,
    repoPath: string | null | undefined,
    action: string,
    ref: string,
  ): Promise<GitOperationResult> {
    const started = Date.now();
    const repo = normalizeLocalGitRepoPath(repoPath);
    const result = await this.call(session, 'git_stash_op', {
      repoPath: repo,
      action: requiredText(action, 'stash 操作', 32),
      ref: requiredText(ref, 'stash 引用', 64),
    });
    await this.recordWriteActivity(session, repo, result, started, 'stash');
    return result as GitOperationResult;
  }

  async discard(
    session: Session,
    repoPath: string | null | undefined,
    paths: unknown,
    expectedDigest?: unknown,
  ): Promise<GitOperationResult> {
    const started = Date.now();
    const repo = normalizeLocalGitRepoPath(repoPath);
    const normalizedPaths = normalizePaths(paths) ?? null;
    const digest = optText(expectedDigest, '改动摘要', 128);
    const result = await this.call(session, 'git_discard', {
      repoPath: repo,
      paths: normalizedPaths,
      expectedDigest: digest,
    });
    await this.recordWriteActivity(session, repo, result, started, 'discard');
    return result as GitOperationResult;
  }

  async stage(session: Session, repoPath: string | null | undefined, paths: unknown): Promise<GitOperationResult> {
    return this.pathsWriteOp(session, 'git_stage', repoPath, paths, 'stage');
  }

  async unstage(session: Session, repoPath: string | null | undefined, paths: unknown): Promise<GitOperationResult> {
    return this.pathsWriteOp(session, 'git_unstage', repoPath, paths, 'unstage');
  }

  private async pathsWriteOp(
    session: Session,
    op: 'git_stage' | 'git_unstage',
    repoPath: string | null | undefined,
    paths: unknown,
    operation: string,
  ): Promise<GitOperationResult> {
    const started = Date.now();
    const repo = normalizeLocalGitRepoPath(repoPath);
    const result = await this.call(session, op, { repoPath: repo, paths: normalizePaths(paths) });
    await this.recordWriteActivity(session, repo, result, started, operation);
    return result as GitOperationResult;
  }

  private async writeOp(
    session: Session,
    op: 'git_pull' | 'git_push' | 'git_fetch',
    repoPath: string | null | undefined,
    operation: string,
  ): Promise<GitOperationResult> {
    const started = Date.now();
    const repo = normalizeLocalGitRepoPath(repoPath);
    const result = await this.call(session, op, { repoPath: repo });
    await this.recordWriteActivity(session, repo, result, started, operation);
    return result as GitOperationResult;
  }

  /** 收集提交变更摘要：设备 `git_commit_input` 的结果即 `CommitGenerationInput`；空变更在此显式拒绝。 */
  private async collectCommitInput(
    session: Session,
    repoPath: string | undefined,
    scope: LocalGitCommitScope,
  ): Promise<CommitGenerationInput> {
    const data = await this.call(session, 'git_commit_input', { repoPath, scope });
    const changes = data as Partial<CommitGenerationInput> | null | undefined;
    if (changes == null || !Array.isArray(changes.files) || changes.files.length === 0) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        scope === 'staged' ? '没有已暂存的更改' : '没有待提交的变更',
      );
    }
    return changes as CommitGenerationInput;
  }

  private async recordWriteActivity(
    session: Session,
    repoPath: string | undefined,
    result: unknown,
    started: number,
    fallbackOperation: string,
  ): Promise<void> {
    const raw = (result != null && typeof result === 'object' ? result : {}) as Record<string, unknown>;
    const activity: LocalGitActivity = {
      operation: typeof raw.operation === 'string' ? raw.operation : fallbackOperation,
      repoPath,
      success: raw.success === true,
      branch: typeof raw.branch === 'string' ? raw.branch : undefined,
      commitHash: typeof raw.commitHash === 'string' ? raw.commitHash : undefined,
      commitTitle: typeof raw.commitTitle === 'string' ? raw.commitTitle : undefined,
      stashRef: typeof raw.stashRef === 'string' ? raw.stashRef : undefined,
      conflict: raw.conflict === true ? true : undefined,
      durationMs: Date.now() - started,
      error: typeof raw.error === 'string' ? raw.error : undefined,
    };
    try {
      await this.gitWriteOperationService.recordLocalActivity(session, activity);
    } catch {
      // 审计失败不改变操作结果（与直连 IPC recordLocalActivity 吞错同口径）。
    }
  }

  private call(session: Session, op: RemoteGitOp, params: Record<string, unknown>): Promise<unknown> {
    // 未绑定 / 离线 / 旧版 / CLI 文案全部由 RemoteFileProxyService 统一抛出 BusinessException。
    return this.remoteFileProxy.execute(session, op, params);
  }
}

function userIdOf(session: Session): number | null {
  return session.userId ?? null;
}
