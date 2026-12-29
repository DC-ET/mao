import { chmodSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, realpathSync, lstatSync, unlinkSync, rmdirSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { utf8Prefix } from '../common/utf8.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { ActivityService } from '../session/activity.service.js';
import type { GitTokenResolver, Session } from '../session/types.js';
import {
  GitCommitMessageService,
  MAX_DIFF_BYTES,
  type CommitFile,
  type CommitGenerationInput,
  type CommitMessage,
} from './git-commit-message.service.js';
import type { GitChangedFileDTO, GitStatusDTO, WorkspaceGitService } from './workspace-git.service.js';
import { sanitizeCredentialUrl } from './workspace-git.service.js';

const TIMEOUT_SECONDS = 60;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_LENGTH = 500;
/** 用户提交信息长度上限，与 Electron 侧 gitOperations.cjs 同口径（64KB）。 */
const MAX_COMMIT_MESSAGE_BYTES = 64 * 1024;
const SENSITIVE_NAME = /(^|\/)(\.env($|\.)|id_(rsa|dsa|ecdsa|ed25519)(\..*)?$)|(\.(pem|key|p12|pfx)$)|((^|\/)[^/]*(credential|credentials|secret|secrets|token)[^/]*$)/i;
/** 分支名合法性（git check-ref-format 子集）：禁空白 ~^:?*[\]、'..'、'@{'、首尾 '/'、'//'、结尾 '.'、组件首 '.'、组件尾 '.lock' */
const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]+$/;
const STASH_REF_PATTERN = /^stash@\{\d+\}$/;
const STASH_ACTIONS = ['apply', 'pop', 'drop'];
/** git 写操作提交 / 生成范围：缺省 all 保持旧行为 */
export type GitCommitScope = 'staged' | 'all';

/** LOCAL 活动记录白名单：与 GitWriteOperationService 的写操作一一对应 */
const LOCAL_ACTIVITY_OPERATIONS = ['commit', 'pull', 'push', 'fetch', 'switch', 'stash', 'discard', 'stage', 'unstage'];
/** 撤销改动：显式路径上限、单次 git 调用的路径批量、进行中操作的标记（经 rev-parse --git-path 定位） */
const MAX_DISCARD_PATHS = 1000;
const DISCARD_BATCH_SIZE = 200;
const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'];
const LITERAL_PATHSPECS = { GIT_LITERAL_PATHSPECS: '1' };

/** git 子进程超时（毫秒）。MAO_TEST_GIT_TIMEOUT_MS 仅供测试缩短挂起类用例的等待时间（小于 1s 视为无效）。 */
function gitTimeoutMs(): number {
  const override = Number(process.env.MAO_TEST_GIT_TIMEOUT_MS);
  return Number.isFinite(override) && override >= 1000 ? override : TIMEOUT_SECONDS * 1000;
}

// askpass 模板与配套非交互 env 下沉到 common/git-askpass.ts（脚本探针容器侧共用）；此处 re-export 保持既有引用不变。
import { ASKPASS, gitAskpassEnv } from '../common/git-askpass.js';
export { ASKPASS };

export interface GitOperationResult {
  success: boolean;
  operation: string;
  message?: string;
  error?: string;
  branch?: string | null;
  commitHash?: string;
  commitTitle?: string;
  stashRef?: string;
  conflict?: boolean;
}

export interface LocalGitActivity {
  operation: string;
  repoPath?: string;
  success: boolean;
  branch?: string;
  commitHash?: string;
  commitTitle?: string;
  stashRef?: string;
  conflict?: boolean;
  durationMs?: number;
  error?: string;
}

export function envVarNameForDomain(domain: string): string {
  return `GIT_TOKEN_${domain.replace(/\./g, '_').replace(/-/g, '_')}`;
}

export class GitWriteOperationService {
  private readonly locks = new Map<string, Promise<void>>();

  constructor(
    private readonly workspaceGitService: WorkspaceGitService,
    private readonly commitMessageService: GitCommitMessageService,
    private readonly gitTokenResolver: GitTokenResolver,
    private readonly runtimeDataResolver: RuntimeDataResolver,
    private readonly activityService: ActivityService,
  ) {}

  /**
   * 提交。传入 message 时直接用它（中央 Tab 两步提交的第二步，用户可在输入框编辑）；
   * 不传走后端 LLM 生成（侧边栏一步提交的既有口径）。
   */
  async commit(session: Session, repoPath?: string | null, message?: string | null, scope?: GitCommitScope | null): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'commit', async (repo) => {
      const commitScope: GitCommitScope = scope === 'staged' ? 'staged' : 'all';
      const changes = commitScope === 'staged'
        ? await this.workspaceGitService.stagedChanges(repo)
        : await this.workspaceGitService.changedFiles(repo);
      if (changes.size === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, commitScope === 'staged' ? '没有已暂存的更改' : '没有待提交的变更');
      }
      let commitMessage: { normalized: string; title: string };
      if (typeof message === 'string') {
        commitMessage = validateCommitMessage(message);
      } else {
        const generated = await this.commitMessageService.generate(session, await this.buildCommitInput(repo, changes, commitScope));
        commitMessage = { normalized: generated.message, title: generated.title };
      }
      if (commitScope !== 'staged') {
        const add = await this.run(repo, ['add', '-A'], {});
        requireSuccess(add, '暂存变更失败');
      }
      const args: string[] = [];
      const hasName = (await this.run(repo, ['config', '--get', 'user.name'], {})).success;
      const hasEmail = (await this.run(repo, ['config', '--get', 'user.email'], {})).success;
      if (!hasName) { args.push('-c', 'user.name=Mao Agent'); }
      if (!hasEmail) { args.push('-c', 'user.email=mao@mao.example.com'); }
      // 整条消息作为单个 -m：拆成多个 -m 时 git 会用空行拼接，会改写用户原文
      args.push('commit', '--no-verify', '-m', commitMessage.normalized);
      const commit = await this.run(repo, args, {});
      requireSuccess(commit, '提交失败');
      const hash = requireOutput(await this.run(repo, ['rev-parse', '--short', 'HEAD'], {}), '读取提交哈希失败');
      const branch = await this.branch(repo);
      const result = successResult('commit', branch, `提交成功 ${hash}：${commitMessage.title}`);
      result.commitHash = hash;
      result.commitTitle = commitMessage.title;
      return result;
    });
  }

  /**
   * 两步提交第一步（中央 Tab）：只生成提交信息，不做任何写操作。
   * LOCAL 走 Electron 侧 buildCommitInput + /files/git-commit-message，CLOUD 在此服务端组装。
   * 持仓库锁防止生成期间并发提交使消息过期；无变更时与 commit() 同口径报错。
   */
  async generateCommitMessage(session: Session, repoPath?: string | null, operatorUserId?: number | null, scope?: GitCommitScope | null): Promise<CommitMessage> {
    const repo = await this.resolveRepository(session, repoPath);
    return this.withRepoLock(repo, async () => {
      const commitScope: GitCommitScope = scope === 'staged' ? 'staged' : 'all';
      const changes = commitScope === 'staged'
        ? await this.workspaceGitService.stagedChanges(repo)
        : await this.workspaceGitService.changedFiles(repo);
      if (changes.size === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, commitScope === 'staged' ? '没有已暂存的更改' : '没有待提交的变更');
      }
      return this.commitMessageService.generate(session, await this.buildCommitInput(repo, changes, commitScope), operatorUserId);
    });
  }

  async refreshRemoteStatus(session: Session, repoPath?: string | null, operatorUserId?: number | null): Promise<GitStatusDTO> {
    const repo = await this.resolveRepository(session, repoPath);
    return this.withRepoLock(repo, async () => {
      const state = await this.remoteState(repo);
      if (state.remotes.length === 0) {
        const status = await this.workspaceGitService.getStatus(session.workspace!, repoPath);
        status.remoteStatusAvailable = false;
        status.remoteStatusError = '仓库未配置远端';
        return status;
      }
      const env = await this.credentialEnv(session, operatorUserId);
      const failures = await this.fetchAllRemotes(repo, state.remotes, env);
      const status = await this.workspaceGitService.getStatus(session.workspace!, repoPath);
      if (failures.length === 0) {
        status.remoteStatusAvailable = true;
        status.remoteStatusError = undefined;
      } else if (failures.length < state.remotes.length) {
        status.remoteStatusAvailable = true;
        status.remoteStatusError = `部分远端获取失败：${failures.map((f) => f.remote).join('、')}（其余远端已更新）`;
      } else {
        status.remoteStatusAvailable = false;
        status.remoteStatusError = failures.length === 1
          ? classifyForSession(session, failures[0].result, '获取远端更新失败')
          : `全部远端获取失败：${failures.map((f) => f.remote).join('、')}`;
        return status;
      }
      // 参照远端只用于「无 upstream 时」判断是否有提交要推（推送入口的禁用依据）
      const referenceRemote = await this.selectRefreshRemote(repo, state);
      status.hasCommitsToPush = referenceRemote == null
        ? false
        : await this.hasCommitsToPush(repo, status, referenceRemote);
      return status;
    });
  }

  async pull(session: Session, repoPath?: string | null, operatorUserId?: number | null): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'pull', async (repo) => {
      const state = await this.remoteState(repo);
      this.requirePullPushState(state);
      const operationId = randomUUID();
      let stashOid: string | null = null;
      let stashRef: string | null = null;
      if (await this.hasChanges(repo)) {
        const stash = await this.run(repo, ['stash', 'push', '--include-untracked', '-m', `mao-auto-pull-${operationId}`], {});
        requireSuccess(stash, '自动 stash 创建失败');
        stashOid = requireOutput(await this.run(repo, ['rev-parse', 'stash@{0}'], {}), '读取 stash 失败');
        stashRef = await this.findStashRef(repo, stashOid);
      }
      const pull = await this.run(repo, ['pull', '--no-edit'], await this.credentialEnv(session, operatorUserId));
      const pullConflict = await this.hasConflicts(repo);
      const mergeInProgress = (await this.run(repo, ['rev-parse', '--verify', '-q', 'MERGE_HEAD'], {})).success;
      if (!pull.success) {
        if (pullConflict || mergeInProgress) {
          throw new GitOperationException(`拉取进入未完成合并状态，已保留合并现场和 ${safeStash(stashRef, stashOid)}`, true, stashRef, pull);
        }
        if (stashOid != null) await this.restoreStash(repo, stashOid, stashRef);
        throw new GitOperationException(classifyForSession(session, pull, '拉取失败'), false, null, pull);
      }
      if (stashOid != null) await this.restoreStash(repo, stashOid, stashRef);
      return successResult('pull', state.branch, pull.output.includes('Already up to date') ? '已是最新状态' : '当前分支已更新');
    });
  }

  async push(session: Session, repoPath?: string | null, operatorUserId?: number | null): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'push', async (repo) => {
      const state = await this.remoteState(repo);
      this.requirePullPushState(state);
      let args: string[];
      if (state.upstream != null) {
        args = ['push'];
      } else {
        let remote: string;
        if (state.remotes.includes('origin')) remote = 'origin';
        else if (state.remotes.length === 1) remote = state.remotes[0];
        else throw new BusinessException(ErrorCode.PARAM_INVALID, '存在多个远端且没有 origin，请先配置 upstream');
        args = ['push', '--set-upstream', remote, state.branch ?? ''];
      }
      const push = await this.run(repo, args, await this.credentialEnv(session, operatorUserId));
      if (!push.success) throw new BusinessException(ErrorCode.INTERNAL_ERROR, classifyForSession(session, push, '推送失败'));
      return successResult('push', state.branch, '当前分支已推送');
    });
  }

  /**
   * 显式获取远端更新（并行执行逐远端 fetch --prune，不动工作区）。
   * 每个远端一个独立子进程并行执行：单个远端挂起不会阻断其余远端，总等待以单个远端的
   * 超时为上界；失败天然归属到具体远端（无需解析输出）；
   * 部分失败按成功提示，全部失败才报错；无 remote 时报「仓库未配置远端」
   * （与 refreshRemoteStatus 的无 remote 分支同语义）。
   */
  async fetchRemote(session: Session, repoPath?: string | null, operatorUserId?: number | null): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'fetch', async (repo) => {
      const state = await this.remoteState(repo);
      if (state.remotes.length === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '仓库未配置远端');
      }
      const env = await this.credentialEnv(session, operatorUserId);
      const failures = await this.fetchAllRemotes(repo, state.remotes, env);
      if (failures.length === state.remotes.length) {
        throw new BusinessException(ErrorCode.INTERNAL_ERROR, failures.length === 1
          ? classifyForSession(session, failures[0].result, '获取远端更新失败')
          : `全部远端获取失败：${failures.map((f) => f.remote).join('、')}`);
      }
      if (failures.length > 0) {
        return successResult('fetch', state.branch, `部分远端已更新（${failures.map((f) => f.remote).join('、')} 获取失败）`);
      }
      return successResult('fetch', state.branch, '远端已更新');
    });
  }

  /**
   * 切换分支（自动 stash + 切换后恢复，与 pull 的 stash 生命周期同构）。
   * 守卫只查 detached HEAD，不要求配置 remote——无远端的纯本地仓库也应可切分支
   * （requirePullPushState 同时查 detached 与 remote 两项，直接复用会误拒）。
   * 目标形如 <remote>/<branch> 或 create=true 且为远端 ref 时建跟踪分支：
   * git switch -c <local> --track <remote>/<remote-branch>（不依赖 DWIM）；
   * create=true 且为普通分支名时基于当前 HEAD 新建本地分支（git switch -c <name>），
   * 与已有本地分支重名由 git 非零退出拦截，专判映射为「分支已存在」。
   */
  async switchBranch(session: Session, repoPath: string | null | undefined, branch: string, create?: boolean): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'switch', async (repo) => {
      const state = await this.remoteState(repo);
      if (state.detached) throw new BusinessException(ErrorCode.PARAM_INVALID, 'detached HEAD，请先切换分支');
      const target = resolveSwitchTarget(branch, create === true, state.remotes);
      const operationId = randomUUID();
      let stashOid: string | null = null;
      let stashRef: string | null = null;
      if (await this.hasChanges(repo)) {
        const stash = await this.run(repo, ['stash', 'push', '--include-untracked', '-m', `mao-auto-switch-${operationId}`], {});
        requireSuccess(stash, '自动 stash 创建失败');
        stashOid = requireOutput(await this.run(repo, ['rev-parse', 'stash@{0}'], {}), '读取 stash 失败');
        stashRef = await this.findStashRef(repo, stashOid);
      }
      const switched = await this.run(repo, target.args, {});
      if (!switched.success) {
        // 切换失败：先恢复 stash 保留现场（恢复冲突异常优先抛出，消息含 stash 引用，同 pull 口径）
        if (stashOid != null) await this.restoreStash(repo, stashOid, stashRef);
        // 同名本地分支已存在：git switch -c 非零退出兜底拦截，专判给出可读文案（不覆盖已有分支）
        if (/already exists/i.test(switched.output)) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, '分支已存在，请换一个名字');
        }
        throw new BusinessException(ErrorCode.INTERNAL_ERROR, classify(switched, '切换分支失败'));
      }
      if (stashOid != null) await this.restoreStash(repo, stashOid, stashRef);
      return successResult('switch', target.localBranch, `已切换到分支 ${target.localBranch}`);
    });
  }

  /**
   * stash 操作（apply / pop / drop，白名单枚举）。
   * apply/pop 后检测冲突：有冲突返回 success:false + conflict:true 并保留现场（不自动 reset）。
   */
  async stashOp(session: Session, repoPath: string | null | undefined, action: string, ref: string): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'stash', async (repo) => {
      if (!STASH_ACTIONS.includes(action)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'stash 操作类型无效');
      }
      if (!STASH_REF_PATTERN.test(ref ?? '')) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, 'stash 引用无效');
      }
      let args: string[];
      if (action === 'apply') args = ['stash', 'apply', '--index', ref];
      else if (action === 'pop') args = ['stash', 'pop', '--index', ref];
      else args = ['stash', 'drop', ref];
      const result = await this.run(repo, args, {});
      // apply/pop 冲突时 git 退出码为 1（预期内）：先判冲突走专用契约，再判真失败。
      // 顺序反了会让冲突永远落进裸 git 错误分支，conflict 标记与「已保留现场」引导丢失
      // （与 pull 冲突遗留的 mao-auto-pull-* stash 处理场景直接相关）。
      if (action !== 'drop' && await this.hasConflicts(repo)) {
        const failed = failedResult('stash', `stash ${action === 'apply' ? '应用' : '弹出'}产生冲突，已保留现场，请手动处理（${ref}）`);
        failed.conflict = true;
        failed.stashRef = ref;
        return failed;
      }
      if (!result.success) {
        throw new BusinessException(ErrorCode.INTERNAL_ERROR, classify(result, `stash ${action} 失败`));
      }
      const label = action === 'apply' ? '已应用' : action === 'pop' ? '已弹出' : '已丢弃';
      const success = successResult('stash', await this.branch(repo), `${label} ${ref}`);
      success.stashRef = ref;
      return success;
    });
  }

  async stage(session: Session, repoPath?: string | null, paths?: unknown): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'stage', async (repo) => {
      const requested = normalizeStagePaths(paths, 'stage');
      await this.requireNoPendingOperation(repo);
      const unstaged = await this.workspaceGitService.unstagedChanges(repo);
      if (requested == null) {
        if (unstaged.size === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, '没有可暂存的更改');
        const add = await this.run(repo, ['add', '-A'], {});
        requireSuccess(add, '暂存失败');
        return successResult('stage', await this.branch(repo), '已暂存全部更改');
      }
      const missing = requested.find((item) => !unstaged.has(item));
      if (missing != null) throw new BusinessException(ErrorCode.PARAM_INVALID, `「${missing}」不在当前未暂存更改中，请刷新后重试`);
      for (const batch of chunk(requested, DISCARD_BATCH_SIZE)) {
        requireSuccess(await this.run(repo, ['add', '-A', '--', ...batch], LITERAL_PATHSPECS), '暂存失败');
      }
      return successResult('stage', await this.branch(repo), `已暂存 ${requested.length} 个文件`);
    });
  }

  async unstage(session: Session, repoPath?: string | null, paths?: unknown): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'unstage', async (repo) => {
      const requested = normalizeStagePaths(paths, 'unstage');
      await this.requireNoPendingOperation(repo);
      const staged = await this.workspaceGitService.stagedChanges(repo);
      if (requested == null) {
        if (staged.size === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, '没有可取消暂存的更改');
        const reset = await this.run(repo, ['reset', '-q'], {});
        requireSuccess(reset, '取消暂存失败');
        return successResult('unstage', await this.branch(repo), '已取消暂存全部更改');
      }
      const missing = requested.find((item) => !staged.has(item));
      if (missing != null) throw new BusinessException(ErrorCode.PARAM_INVALID, `「${missing}」不在当前暂存更改中，请刷新后重试`);
      const resetPaths = new Set<string>();
      for (const item of requested) {
        resetPaths.add(item);
        const entry = staged.get(item);
        if (entry?.changeType === 'RENAMED' && entry.oldPath) resetPaths.add(entry.oldPath);
      }
      for (const batch of chunk([...resetPaths], DISCARD_BATCH_SIZE)) {
        requireSuccess(await this.run(repo, ['reset', '-q', '--', ...batch], LITERAL_PATHSPECS), '取消暂存失败');
      }
      return successResult('unstage', await this.branch(repo), `已取消暂存 ${requested.length} 个文件`);
    });
  }

  /**
   * 撤销未提交改动（技术方案 2026-11-23）。paths 为 null 表示全部，此时必须带 expectedDigest
   * （确认框所见清单的摘要），与执行时重算的变更集不一致即拒绝：写锁挡不住 Agent 的文件工具，
   * 确认之后才出现的文件不能被「全部」带走。类型一律按当前变更集重算，不信任前端。
   * 嵌套仓库目录项与子模块跳过；删除只用 unlink + 空目录 rmdir，整条链路没有递归删除。
   */
  async discard(session: Session, repoPath: string | null | undefined, paths: unknown, expectedDigest?: unknown): Promise<GitOperationResult> {
    return this.locked(session, repoPath, 'discard', async (repo) => {
      const requested = normalizeDiscardPaths(paths);
      await this.requireNoPendingOperation(repo);
      const changes = await this.workspaceGitService.pendingChanges(repo);
      if (changes.size === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, '没有可撤销的改动');
      let targets: GitChangedFileDTO[];
      if (requested == null) {
        if (typeof expectedDigest !== 'string' || expectedDigest.length === 0) {
          throw new BusinessException(ErrorCode.PARAM_MISSING, '缺少改动确认摘要，请刷新后重试');
        }
        if (discardDigest([...changes.keys()]) !== expectedDigest.toLowerCase()) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, '改动已变化，请刷新后重新确认');
        }
        targets = [...changes.values()];
      } else {
        targets = requested.map((path) => {
          const file = changes.get(path);
          if (file == null) throw new BusinessException(ErrorCode.PARAM_INVALID, `「${path}」不在当前改动中，请刷新后重试`);
          return file;
        });
      }
      const hasHead = (await this.run(repo, ['rev-parse', '--verify', '-q', 'HEAD'], {})).success;
      const plan = await this.planDiscard(repo, targets, hasHead);
      if (plan.done.length === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, '嵌套仓库或子模块不支持撤销，请手动处理');
      for (const batch of chunk(plan.restore, DISCARD_BATCH_SIZE)) {
        requireSuccess(await this.run(repo, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...batch], LITERAL_PATHSPECS), '撤销失败');
      }
      for (const batch of chunk(plan.remove, DISCARD_BATCH_SIZE)) {
        requireSuccess(await this.run(repo, ['rm', '-f', '-q', '--ignore-unmatch', '--', ...batch], LITERAL_PATHSPECS), '撤销失败');
      }
      for (const path of [...plan.remove, ...plan.unlink]) removeWorktreeFile(repo, path);
      return successResult('discard', await this.branch(repo), discardMessage(requested == null, plan.done, plan.skipped));
    });
  }

  private async planDiscard(repo: string, targets: GitChangedFileDTO[], hasHead: boolean): Promise<DiscardPlan> {
    const plan: DiscardPlan = { restore: [], remove: [], unlink: [], done: [], skipped: 0 };
    const trackedPaths = targets
      .filter((f) => f.untracked !== true)
      .flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path]));
    const gitlinks = await this.gitlinkPaths(repo, trackedPaths, hasHead);
    for (const file of targets) {
      if (file.untracked === true) {
        if (file.path.endsWith('/') || isDirectoryEntry(join(repo, file.path))) {
          plan.skipped++;
          continue;
        }
        plan.unlink.push(file.path);
      } else if (gitlinks.has(file.path) || (file.oldPath != null && gitlinks.has(file.oldPath))) {
        plan.skipped++;
        continue;
      } else if (file.changeType === 'CREATED' || file.changeType === 'COPIED') {
        plan.remove.push(file.path);
      } else if (file.changeType === 'RENAMED') {
        if (!hasHead || !file.oldPath) throw new BusinessException(ErrorCode.PARAM_INVALID, `「${file.path}」没有可恢复的提交内容`);
        plan.restore.push(file.oldPath);
        plan.remove.push(file.path);
      } else {
        if (!hasHead) throw new BusinessException(ErrorCode.PARAM_INVALID, `「${file.path}」没有可恢复的提交内容`);
        plan.restore.push(file.path);
      }
      plan.done.push(file.path);
    }
    return plan;
  }

  /** 子模块路径（索引或 HEAD 中模式为 160000）：git restore 只改 gitlink，子模块检出不变，必须跳过 */
  private async gitlinkPaths(repo: string, paths: string[], hasHead: boolean): Promise<Set<string>> {
    const found = new Set<string>();
    for (const batch of chunk(paths, DISCARD_BATCH_SIZE)) {
      const listings = [await this.run(repo, ['ls-files', '-s', '--', ...batch], LITERAL_PATHSPECS)];
      if (hasHead) listings.push(await this.run(repo, ['ls-tree', 'HEAD', '--', ...batch], LITERAL_PATHSPECS));
      for (const listing of listings) {
        requireSuccess(listing, '读取子模块信息失败');
        for (const line of listing.output.split('\n')) {
          const tab = line.indexOf('\t');
          if (tab > 0 && line.startsWith('160000 ')) found.add(line.slice(tab + 1));
        }
      }
    }
    return found;
  }

  private async requireNoPendingOperation(repo: string): Promise<void> {
    const markers = await this.run(repo, ['rev-parse', ...IN_PROGRESS_MARKERS.flatMap((name) => ['--git-path', name])], {});
    requireSuccess(markers, '读取仓库状态失败');
    const paths = markers.output.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
    if (paths.some((path) => existsSync(resolve(repo, path)))) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '仓库有进行中的合并、变基或拣选，请先处理完再执行 Git 操作');
    }
    if (await this.hasConflicts(repo)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '存在未解决的冲突，请先处理完再执行 Git 操作');
    }
  }

  async recordLocalActivity(session: Session, request: LocalGitActivity | null): Promise<void> {
    if (request == null || !LOCAL_ACTIVITY_OPERATIONS.includes(request.operation)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'Git 操作类型无效');
    }
    const type = `GIT_${request.operation.toUpperCase()}`;
    const detail: Record<string, unknown> = {
      repoPath: limited(request.repoPath, 256),
      branch: limited(request.branch, 256),
      commitHash: limited(request.commitHash, 64),
      commitTitle: limited(request.commitTitle, 512),
      stashRef: limited(request.stashRef, 128),
      conflict: request.conflict === true,
      error: sanitize(request.error),
    };
    await this.record(session.id!, type, request.repoPath ?? null, request.success, request.durationMs ?? null, detail);
  }

  async buildCommitInput(repo: string, changes: Map<string, GitChangedFileDTO>, scope?: GitCommitScope | null): Promise<CommitGenerationInput> {
    const files: CommitFile[] = [];
    const eligible: Array<{ file: CommitFile; diff: string }> = [];
    for (const changed of changes.values()) {
      const file: CommitFile = {
        path: changed.path,
        changeType: changed.changeType,
        insertions: changed.insertions,
        deletions: changed.deletions,
        binary: changed.binary === true,
        sensitive: isSensitive(changed.path) || isSensitive(changed.oldPath ?? null),
      };
      files.push(file);
      if (!file.binary && !file.sensitive) {
        eligible.push({ file, diff: await this.readDiff(repo, changed, scope) });
      }
    }
    const quota = eligible.length === 0 ? 0 : Math.floor(MAX_DIFF_BYTES / eligible.length);
    let bytes = 0;
    let truncated = false;
    for (const raw of eligible) {
      const source = Buffer.from(raw.diff, 'utf8');
      const allowance = Math.min(quota, MAX_DIFF_BYTES - bytes);
      const value = utf8Prefix(source, allowance);
      raw.file.diff = value;
      const used = Buffer.byteLength(value, 'utf8');
      bytes += used;
      if (used < source.length) {
        raw.file.truncated = true;
        truncated = true;
      }
    }
    return { files, diffBytes: bytes, truncated };
  }

  private async readDiff(repo: string, file: GitChangedFileDTO, scope?: GitCommitScope | null): Promise<string> {
    if (scope === 'staged') {
      const paths = file.oldPath ? [file.oldPath, file.path] : [file.path];
      const staged = await this.run(repo, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', ...paths], LITERAL_PATHSPECS);
      return staged.success ? staged.output : '';
    }
    if (file.untracked === true) {
      const path = resolve(repo, file.path);
      if (!path.startsWith(resolve(repo)) || !existsSync(path) || !statSync(path).isFile()) return '';
      try {
        const bytes = readFileSync(path).subarray(0, MAX_DIFF_BYTES + 1);
        return `--- /dev/null\n+++ b/${file.path}\n${bytes.toString('utf8')}`;
      } catch {
        return '';
      }
    }
    let result = await this.run(repo, ['diff', 'HEAD', '--', file.path], {});
    if (!result.success) result = await this.run(repo, ['diff', '--cached', '--', file.path], {});
    return result.success ? result.output : '';
  }

  private async locked(session: Session, repoPath: string | null | undefined, operation: string, action: (repo: string) => Promise<GitOperationResult>): Promise<GitOperationResult> {
    const repo = await this.resolveRepository(session, repoPath);
    const started = Date.now();
    return this.withRepoLock(repo, async () => {
      try {
        const result = await action(repo);
        await this.recordOperation(session, repoPath, result, started);
        return result;
      } catch (e) {
        if (e instanceof GitOperationException) {
          const result = failedResult(operation, e.message);
          result.conflict = e.conflict;
          result.stashRef = e.stashRef ?? undefined;
          await this.recordOperation(session, repoPath, result, started);
          throw new BusinessException(ErrorCode.INTERNAL_ERROR, e.message);
        }
        if (e instanceof BusinessException) {
          const result = failedResult(operation, sanitize(e.message) ?? e.message);
          await this.recordOperation(session, repoPath, result, started);
          throw e;
        }
        throw e;
      }
    });
  }

  private async withRepoLock<T>(repo: string, action: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(repo) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const chained = previous.then(() => current, () => current);
    this.locks.set(repo, chained);
    try {
      await previous;
      return await action();
    } finally {
      release();
      if (this.locks.get(repo) === chained) this.locks.delete(repo);
    }
  }

  private async restoreStash(repo: string, oid: string, stashRef: string | null): Promise<void> {
    const apply = await this.run(repo, ['stash', 'apply', '--index', oid], {});
    if (!apply.success || await this.hasConflicts(repo)) {
      throw new GitOperationException(`stash 恢复产生冲突或失败，已保留 ${safeStash(stashRef, oid)}`, true, stashRef, apply);
    }
    const currentRef = await this.findStashRef(repo, oid);
    if (currentRef != null) {
      const drop = await this.run(repo, ['stash', 'drop', currentRef], {});
      requireSuccess(drop, `stash 已恢复但清理失败，请手动删除 ${currentRef}`);
    }
  }

  private async resolveRepository(session: Session, repoPath?: string | null): Promise<string> {
    try {
      return realpathSync(await this.workspaceGitService.resolveRepository(session.workspace!, repoPath));
    } catch (e) {
      if (e instanceof BusinessException) throw e;
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '仓库路径解析失败');
    }
  }

  private async selectRefreshRemote(repo: string, state: RemoteState): Promise<string | null> {
    if (state.upstream != null) {
      const upstreamRemote = output(await this.run(repo, ['config', '--get', `branch.${state.branch}.remote`], {}));
      if (upstreamRemote != null && state.remotes.includes(upstreamRemote)) return upstreamRemote;
    }
    if (state.remotes.includes('origin')) return 'origin';
    return state.remotes.length === 1 ? state.remotes[0] : null;
  }

  private async remoteState(repo: string): Promise<RemoteState> {
    const branch = output(await this.run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], {}));
    const detached = branch === 'HEAD' && !(await this.run(repo, ['symbolic-ref', '-q', 'HEAD'], {})).success;
    const remoteOutput = output(await this.run(repo, ['remote'], {}));
    const remotes = remoteOutput == null || remoteOutput.trim().length === 0
      ? []
      : remoteOutput.split('\n').map((s) => s.trim()).filter((s) => s.length > 0).sort();
    const upstream = output(await this.run(repo, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {}));
    return { branch, detached, remotes, upstream };
  }

  private async hasCommitsToPush(repo: string, status: GitStatusDTO, remote: string): Promise<boolean> {
    if (!status.hasHead) return false;
    if (status.upstream != null) return status.aheadCount != null && status.aheadCount > 0;
    const branch = status.branch;
    if (branch == null || branch.trim().length === 0) return false;
    const remoteBranch = await this.run(repo, ['rev-parse', '--verify', '-q', `refs/remotes/${remote}/${branch}`], {});
    if (!remoteBranch.success) return true;
    const counts = await this.run(repo, ['rev-list', '--left-right', '--count', `HEAD...refs/remotes/${remote}/${branch}`], {});
    if (!counts.success) return false;
    const parts = counts.output.trim().split(/\s+/);
    return parts.length === 2 && Number.parseInt(parts[0], 10) > 0;
  }

  private requirePullPushState(state: RemoteState): void {
    if (state.detached) throw new BusinessException(ErrorCode.PARAM_INVALID, 'detached HEAD，请先切换分支');
    if (state.remotes.length === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, '仓库未配置远端');
  }

  private async credentialEnv(session: Session, operatorUserId?: number | null): Promise<Record<string, string>> {
    // 共享会话只取操作人自己的凭证；个人 / 通道会话保持属主口径。
    const credentialUserId = session.sharedWorkspaceId != null
      ? (operatorUserId ?? session.userId)
      : session.userId;
    const tokens = session.sharedWorkspaceId != null
      ? await this.gitTokenResolver.resolveForSession(credentialUserId, session.id ?? null)
      : await this.gitTokenResolver.resolveForAgent(credentialUserId, session.agentId ?? null);
    const env: Record<string, string> = gitAskpassEnv();
    if (Object.keys(tokens).length === 0) return env;
    try {
      const script = this.runtimeDataResolver.resolveGitAskpassScript(credentialUserId, session.id!);
      mkdirSync(dirname(script), { recursive: true });
      writeFileSync(script, ASKPASS, 'utf8');
      try {
        chmodSync(script, 0o700);
      } catch {
        // non-posix
      }
      env.GIT_ASKPASS = script;
      for (const [domain, token] of Object.entries(tokens)) {
        env[envVarNameForDomain(domain)] = token;
      }
      return env;
    } catch {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, 'Git 凭证环境初始化失败');
    }
  }

  /**
   * 并行 fetch 全部远端：每个远端一个独立子进程、各自 60s 超时；返回失败项（保持传入 remotes 的顺序），
   * 供 refreshRemoteStatus / fetchRemote 共用。任意多个远端挂起时总等待以单个远端的超时为上界
   * （串行会叠成 N×60s 并全程占住仓库锁）；单个远端挂起/失败不影响其余远端，
   * 失败/超时天然归属到具体远端，无需解析 git 的输出文本。
   */
  private async fetchAllRemotes(repo: string, remotes: string[], env: Record<string, string>): Promise<Array<{ remote: string; result: GitResult }>> {
    const results = await Promise.all(remotes.map(async (remote) => ({
      remote,
      result: await this.run(repo, ['fetch', '--prune', remote], env),
    })));
    return results.filter((entry) => !entry.result.success);
  }

  private run(repo: string, args: string[], extraEnv: Record<string, string>): Promise<GitResult> {
    return new Promise((resolveP) => {
      const child = spawn('git', ['-c', 'core.quotepath=false', ...args], {
        cwd: repo,
        env: { ...process.env, ...gitAskpassEnv(), ...extraEnv },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      let size = 0;
      const onData = (buf: Buffer) => {
        if (size >= MAX_OUTPUT_BYTES) return;
        const allowed = Math.min(buf.length, MAX_OUTPUT_BYTES - size);
        chunks.push(buf.subarray(0, allowed));
        size += allowed;
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      const timeoutMs = gitTimeoutMs();
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolveP({ exitCode: 124, output: `Git 子进程 ${Math.round(timeoutMs / 1000)} 秒超时`, success: false });
      }, timeoutMs);
      child.on('error', () => {
        clearTimeout(timer);
        resolveP({ exitCode: 127, output: 'Git 子进程执行失败', success: false });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const output = Buffer.concat(chunks).toString('utf8');
        resolveP({ exitCode: code ?? 1, output, success: code === 0 });
      });
    });
  }

  private async hasChanges(repo: string): Promise<boolean> {
    const status = output(await this.run(repo, ['status', '--porcelain', '--untracked-files=all'], {}));
    return status != null && status.trim().length > 0;
  }

  private async hasConflicts(repo: string): Promise<boolean> {
    const out = output(await this.run(repo, ['diff', '--name-only', '--diff-filter=U'], {}));
    return out != null && out.trim().length > 0;
  }

  private async branch(repo: string): Promise<string | null> {
    return output(await this.run(repo, ['rev-parse', '--abbrev-ref', 'HEAD'], {}));
  }

  private async findStashRef(repo: string, oid: string): Promise<string | null> {
    const list = output(await this.run(repo, ['stash', 'list', '--format=%H %gd'], {}));
    if (list == null) return null;
    for (const line of list.split('\n')) {
      if (line.startsWith(`${oid} `)) return line.slice(oid.length + 1).trim();
    }
    return null;
  }

  private async recordOperation(session: Session, repoPath: string | null | undefined, result: GitOperationResult, started: number): Promise<void> {
    const detail: Record<string, unknown> = {
      repoPath: repoPath ?? '',
      operation: result.operation,
      branch: result.branch,
      commitHash: result.commitHash,
      commitTitle: result.commitTitle,
      stashRef: result.stashRef,
      conflict: result.conflict === true,
      error: sanitize(result.error),
    };
    await this.record(session.id!, `GIT_${result.operation.toUpperCase()}`, repoPath ?? null, result.success, Date.now() - started, detail);
  }

  private async record(sessionId: number, type: string, target: string | null, success: boolean, duration: number | null, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.activityService.record(
        sessionId, type, limited(target, 256), success ? 'Git 操作成功' : 'Git 操作失败',
        JSON.stringify(detail), success ? 'SUCCESS' : 'ERROR', duration,
      );
    } catch (e) {
      console.warn(`Failed to record Git activity for session ${sessionId}: ${(e as Error).message}`);
    }
  }
}

interface GitResult { exitCode: number; output: string; success: boolean }
interface RemoteState { branch: string | null; detached: boolean; remotes: string[]; upstream: string | null }
interface DiscardPlan { restore: string[]; remove: string[]; unlink: string[]; done: string[]; skipped: number }

/**
 * 撤销路径校验：null/undefined = 全部；空数组拒绝（不能被当成「全部」）；去重后上限 1000。
 * 只收仓库内相对路径；未跟踪目录项（嵌套仓库）保留结尾 `/` 以对上变更集的键。
 */
export function normalizeDiscardPaths(paths: unknown): string[] | null {
  if (paths == null) return null;
  if (!Array.isArray(paths)) throw new BusinessException(ErrorCode.PARAM_INVALID, '撤销路径无效');
  if (paths.length === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, '未指定要撤销的文件');
  const normalized = new Set(paths.map((raw) => normalizeRepoPath(raw, '撤销路径无效')));
  if (normalized.size > MAX_DISCARD_PATHS) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `一次最多撤销 ${MAX_DISCARD_PATHS} 个文件，请使用撤销全部`);
  }
  return [...normalized];
}

/** stage / unstage 路径校验：null 才表示「全部」；undefined、非数组、空数组一律拒绝。 */
export function normalizeStagePaths(paths: unknown, action: 'stage' | 'unstage'): string[] | null {
  const label = action === 'stage' ? '暂存' : '取消暂存';
  const invalid = `${label}路径无效`;
  if (paths === null) return null;
  if (!Array.isArray(paths)) throw new BusinessException(ErrorCode.PARAM_INVALID, invalid);
  if (paths.length === 0) throw new BusinessException(ErrorCode.PARAM_INVALID, `未指定要${label}的文件`);
  const normalized = new Set(paths.map((raw) => normalizeRepoPath(raw, invalid)));
  if (normalized.size > MAX_DISCARD_PATHS) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `一次最多${label} ${MAX_DISCARD_PATHS} 个文件，请使用全部${label}`);
  }
  return [...normalized];
}

function normalizeRepoPath(raw: unknown, invalidMessage: string): string {
  if (typeof raw !== 'string') throw new BusinessException(ErrorCode.PARAM_INVALID, invalidMessage);
  let path = raw.replace(/\\/g, '/');
  while (path.startsWith('./')) path = path.slice(2);
  const body = path.endsWith('/') ? path.slice(0, -1) : path;
  if (
    body.length === 0
    || body.startsWith('/')
    || /^[A-Za-z]:/.test(body)
    || /[\0\r\n]/.test(body)
    || body.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, invalidMessage);
  }
  return path;
}

/** 「撤销全部」确认摘要：变更集路径按默认排序后以 \n 连接取 SHA-256（与前端 utils/git-manager 同算法） */
export function discardDigest(paths: Iterable<string>): string {
  return createHash('sha256').update([...paths].sort().join('\n'), 'utf8').digest('hex');
}

function discardMessage(all: boolean, done: string[], skipped: number): string {
  let message: string;
  if (all && skipped === 0) message = '已撤销全部未提交改动';
  else if (done.length === 1) message = `已撤销 ${done[0]} 的改动`;
  else message = `已撤销 ${done.length} 个文件的改动`;
  return skipped > 0 ? `${message}，跳过 ${skipped} 项（嵌套仓库或子模块，需手动处理）` : message;
}

function isDirectoryEntry(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 删掉工作区里的一个文件或符号链接本身（不跟随），再自下而上删除变空的父目录（止于仓库根）。
 * 父目录 realpath 必须在仓库内；目录一律不删。
 */
function removeWorktreeFile(repo: string, relativePath: string): void {
  const target = join(repo, relativePath);
  let parent: string;
  try {
    parent = realpathSync(dirname(target));
  } catch {
    return;
  }
  if (parent !== repo && !parent.startsWith(repo + sep)) {
    throw new BusinessException(ErrorCode.FORBIDDEN, '路径访问被拒绝');
  }
  const real = join(parent, basename(target));
  let isDir = false;
  let exists = true;
  try {
    isDir = lstatSync(real).isDirectory();
  } catch {
    exists = false;
  }
  if (isDir) return;
  if (exists) {
    try {
      unlinkSync(real);
    } catch (e) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, `删除「${relativePath}」失败（${(e as NodeJS.ErrnoException).code ?? '未知错误'}）`);
    }
  }
  let current = parent;
  while (current !== repo && current.startsWith(repo + sep)) {
    try {
      rmdirSync(current);
    } catch {
      return;
    }
    current = dirname(current);
  }
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

class GitOperationException extends Error {
  constructor(message: string, readonly conflict: boolean, readonly stashRef: string | null, result: GitResult) {
    super(message + (result.output.trim().length === 0 ? '' : `：${sanitize(result.output)}`));
    this.name = 'GitOperationException';
  }
}

export function isSensitive(path: string | null | undefined): boolean {
  return path != null && SENSITIVE_NAME.test(path.replace(/\\/g, '/'));
}

/**
 * 用户提供的提交信息校验（与 Electron 侧 validateCommitMessage 同口径）：
 * 只查非空 / 长度 / 非法字符，不限定格式——中央 Tab 输入框允许自由编写。
 */
export function validateCommitMessage(message: unknown): { normalized: string; title: string } {
  if (typeof message !== 'string' || message.trim().length === 0) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '提交信息不能为空');
  }
  if (Buffer.byteLength(message, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '提交信息过长');
  }
  if (message.includes('\0')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '提交信息包含非法字符');
  }
  const normalized = message.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  return { normalized, title: normalized.split('\n')[0] };
}

function output(result: GitResult): string | null {
  return result.success ? result.output.trim() : null;
}

function requireOutput(result: GitResult, message: string): string {
  requireSuccess(result, message);
  return result.output.trim();
}

function requireSuccess(result: GitResult, message: string): void {
  if (!result.success) throw new BusinessException(ErrorCode.INTERNAL_ERROR, classify(result, message));
}

function classifyForSession(session: Session, result: GitResult, fallback: string): string {
  const message = classify(result, fallback);
  if (session.sharedWorkspaceId != null && message === 'Git 认证失败或凭证缺失') {
    return '请配置自己的 Git 凭证';
  }
  return message;
}

function classify(result: GitResult, fallback: string): string {
  const lower = result.output.toLowerCase();
  if (result.exitCode === 124) return result.output.trim() || `Git 子进程 ${Math.round(gitTimeoutMs() / 1000)} 秒超时`;
  if (lower.includes('index.lock')) return 'Git index lock 被其他进程占用';
  if (lower.includes('authentication failed') || lower.includes('could not read username') || lower.includes('permission denied')) {
    return 'Git 认证失败或凭证缺失';
  }
  if (lower.includes('non-fast-forward') || lower.includes('fetch first')) return '推送被拒绝（non-fast-forward），请先拉取处理';
  if (lower.includes('could not resolve host') || lower.includes('unable to access') || lower.includes('timed out')) {
    return '远端不可达或网络超时';
  }
  return fallback + (result.output.trim().length === 0 ? '' : `：${sanitize(result.output)}`);
}

function sanitize(value: string | null | undefined): string | null {
  if (value == null) return null;
  const clean = sanitizeCredentialUrl(value).replace(/(token|password|authorization)[=: ]+[^\s]+/gi, '$1=***').trim();
  return limited(clean, MAX_ERROR_LENGTH);
}

function limited(value: string | null | undefined, max: number): string | null {
  if (value == null) return null;
  if (value.length <= max) return value;
  return value.slice(0, max);
}

function safeStash(ref: string | null, oid: string | null): string {
  if (ref != null) return ref;
  return oid != null ? `stash ${limited(oid, 12)}` : '当前本地变更';
}

function successResult(operation: string, branch: string | null | undefined, message: string): GitOperationResult {
  return { success: true, operation, branch, message };
}

function failedResult(operation: string, error: string): GitOperationResult {
  return { success: false, operation, error };
}

/**
 * 解析切换分支目标：
 * - 形如 <remote>/<branch>（前缀是已配置 remote）→ git switch -c <local> --track <remote>/<branch>；
 * - create=true 且为普通分支名 → 基于当前 HEAD 新建本地分支 git switch -c <name>；
 * - 其余 → git switch <branch>。
 * 分支名合法性走 git check-ref-format 子集（与前端 utils/git-manager.ts 的 isValidBranchName 同规则）。
 * 本地新建路径的名字直接拼进 argv，首字符 `-` 会被 git 当 option 解析（option 注入），
 * 且与前端 isValidBranchName 的首字符规则不一致，故显式拒绝；普通切换路径校验保持不动。
 */
export function resolveSwitchTarget(branch: string, create: boolean, remotes: string[]): { args: string[]; localBranch: string } {
  const name = (branch ?? '').trim();
  // 字符类已排除空白 ~^:?*[\] 等；下面是 check-ref-format 的结构性规则
  const valid = name.length > 0
    && name.length <= 200
    && BRANCH_NAME_PATTERN.test(name)
    && !name.includes('..')
    && !name.includes('@{')
    && name !== '@'
    && !name.startsWith('/')
    && !name.endsWith('/')
    && !name.includes('//')
    && !name.endsWith('.')
    && name.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'));
  if (!valid) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '分支名无效');
  }
  const slashIdx = name.indexOf('/');
  const remotePrefix = slashIdx > 0 ? name.slice(0, slashIdx) : '';
  const isRemoteRef = remotePrefix.length > 0 && remotes.includes(remotePrefix);
  if (isRemoteRef) {
    const local = name.slice(slashIdx + 1);
    return { args: ['switch', '-c', local, '--track', name], localBranch: local };
  }
  if (create) {
    if (name.startsWith('-')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '分支名无效');
    }
    return { args: ['switch', '-c', name], localBranch: name };
  }
  return { args: ['switch', name], localBranch: name };
}
