import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import { BusinessException } from '../common/business-exception.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { ActivityService } from '../session/activity.service.js';
import { GitCommitMessageService } from './git-commit-message.service.js';
import { GitWriteOperationService, resolveSwitchTarget } from './git-write-operation.service.js';
import { WorkspaceGitService } from './workspace-git.service.js';
import { gitAvailable, newService, run, session, setupRemoteRepo } from '../testing/git-fixture.js';

vi.setConfig({ testTimeout: 20_000 });

const describeGit = gitAvailable() ? describe : describe.skip;

describeGit('GitWriteOperationService switch / stash', () => {
  it('switchBranchStashesAndRestoresLocalChanges', async () => {
    const dir = useTmpDir('mao-gswitch-');
    const { repo, branch } = await setupRemoteRepo(dir, 'switch-repo');
    run(repo, 'git', 'checkout', '-q', '-b', 'feature');

    // 未提交变更：切换时应自动 stash 并在切换后恢复（残留则说明编排漏了恢复）
    writeFileSync(join(repo, 'base.txt'), 'local edit\n');
    const result = await newService(dir, repo).switchBranch(session(repo), null, branch);
    expect(result.success).toBe(true);
    expect(result.operation).toBe('switch');
    expect(result.branch).toBe(branch);
    expect(result.message).toBe(`已切换到分支 ${branch}`);
    expect(run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe(branch);
    expect(run(repo, 'git', 'stash', 'list')).toBe('');
    expect(require('node:fs').readFileSync(join(repo, 'base.txt'), 'utf8')).toBe('local edit\n');
    // 真实 git clone/push/checkout/stash：全量套件并行下常超过默认 5s 超时（非逻辑问题）
  }, 30_000);

  it('switchBranchCreatesTrackingBranchFromRemoteRef', async () => {
    const dir = useTmpDir('mao-gswitch-track-');
    const { repo, remote, branch } = await setupRemoteRepo(dir, 'track-repo');
    // 别处推一个新分支，本地只有 origin/<branch>-side 的远端跟踪引用
    const other = join(dir, 'other');
    run(dir, 'git', 'clone', remote, other);
    run(other, 'git', 'config', 'user.name', 'Other');
    run(other, 'git', 'config', 'user.email', 'other@example.com');
    run(other, 'git', 'checkout', '-q', '-b', 'side');
    writeFileSync(join(other, 'side.txt'), 'side\n');
    run(other, 'git', 'add', '.');
    run(other, 'git', 'commit', '-m', 'side work');
    run(other, 'git', 'push', '-u', 'origin', 'side');
    await newService(dir, repo).fetchRemote(session(repo), null);

    const result = await newService(dir, repo).switchBranch(session(repo), null, 'origin/side');
    expect(result.success).toBe(true);
    expect(result.branch).toBe('side');
    expect(run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('side');
    expect(run(repo, 'git', 'rev-parse', '--abbrev-ref', 'side@{upstream}').trim()).toBe('origin/side');
    expect(branch).toBeTruthy();
    // 真实 git clone/push/fetch/checkout：全量套件并行下常超过默认 5s 超时（非逻辑问题）
  }, 30_000);

  it('switchBranchRejectsDetachedHead', async () => {
    const dir = useTmpDir('mao-gswitch-detached-');
    const { repo } = await setupRemoteRepo(dir, 'detached-repo');
    run(repo, 'git', 'checkout', '-q', '--detach', 'HEAD');

    await expect(newService(dir, repo).switchBranch(session(repo), null, 'main'))
      .rejects.toThrow('detached HEAD');
    // 同上：真实 clone + detach 建仓，全量套件并行跑时资源竞争可能超过默认 5s 超时
  }, 30_000);

  it('switchBranchRejectsInvalidBranchName', async () => {
    const dir = useTmpDir('mao-gswitch-invalid-');
    const { repo } = await setupRemoteRepo(dir, 'invalid-repo');
    await expect(newService(dir, repo).switchBranch(session(repo), null, 'bad..name'))
      .rejects.toThrow('分支名无效');
    await expect(newService(dir, repo).switchBranch(session(repo), null, 'no-such-branch'))
      .rejects.toThrow();
  });

  // ===== 新建本地分支（create=true + 普通分支名，基于当前 HEAD）=====

  describe('resolveSwitchTarget', () => {
    it('createsLocalBranchFromHead', () => {
      expect(resolveSwitchTarget('feat/demo', true, [])).toEqual({ args: ['switch', '-c', 'feat/demo'], localBranch: 'feat/demo' });
    });

    it('keepsTrackingBehaviorForRemoteRefs', () => {
      // create 与否均建跟踪分支（原行为逐位保留）
      expect(resolveSwitchTarget('origin/main', true, ['origin']))
        .toEqual({ args: ['switch', '-c', 'main', '--track', 'origin/main'], localBranch: 'main' });
      expect(resolveSwitchTarget('origin/main', false, ['origin']))
        .toEqual({ args: ['switch', '-c', 'main', '--track', 'origin/main'], localBranch: 'main' });
    });

    it('keepsPlainSwitchUnchanged', () => {
      expect(resolveSwitchTarget('main', false, [])).toEqual({ args: ['switch', 'main'], localBranch: 'main' });
    });

    it('rejectsLeadingDashOnCreate', () => {
      // 本地新建的名字直接拼进 argv，首字符 `-` 会被 git 当 option 解析，create 路径显式拒绝
      let caught: unknown = null;
      try {
        resolveSwitchTarget('-x', true, []);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(BusinessException);
      expect((caught as BusinessException).message).toBe('分支名无效');
    });
  });

  it('switchBranchCreatesLocalBranchFromHead', async () => {
    const dir = useTmpDir('mao-gswitch-local-');
    const { repo } = await setupRemoteRepo(dir, 'local-create-repo');

    const result = await newService(dir, repo).switchBranch(session(repo), null, 'feat/demo', true);
    expect(result.success).toBe(true);
    expect(result.message).toBe('已切换到分支 feat/demo');
    expect(run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feat/demo');
    // 分支真实存在（git rev-parse --verify 非零退出会抛错）
    expect(run(repo, 'git', 'rev-parse', '--verify', 'refs/heads/feat/demo')).toBeTruthy();
  });

  it('switchBranchRejectsDuplicateLocalBranch', async () => {
    const dir = useTmpDir('mao-gswitch-dup-');
    const { repo } = await setupRemoteRepo(dir, 'dup-repo');
    const service = newService(dir, repo);
    await service.switchBranch(session(repo), null, 'feat/demo', true);

    // 同名分支：git switch -c 非零退出兜底拦截，专判映射为可读文案，不覆盖已有分支
    await expect(service.switchBranch(session(repo), null, 'feat/demo', true))
      .rejects.toThrow('分支已存在，请换一个名字');
    expect(run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim()).toBe('feat/demo');
  });

  // 真实 git 操作（远端 + stash 多轮），并行负载下会超过 vitest 默认 5s：与同文件
  // switchBranchCreatesTrackingBranchFromRemoteRef 同口径放宽到 30s
  it('stashOpApplyPopDropRoundTrip', async () => {
    const dir = useTmpDir('mao-gstash-');
    const { repo } = await setupRemoteRepo(dir, 'stash-repo');
    writeFileSync(join(repo, 'base.txt'), 'stashed\n');
    run(repo, 'git', 'stash', 'push', '-m', 'wip');

    const service = newService(dir, repo);
    const applied = await service.stashOp(session(repo), null, 'apply', 'stash@{0}');
    expect(applied.success).toBe(true);
    expect(applied.operation).toBe('stash');
    expect(applied.message).toBe('已应用 stash@{0}');
    expect(applied.stashRef).toBe('stash@{0}');
    // apply 不弹出：stash 仍在
    expect(run(repo, 'git', 'stash', 'list')).toContain('stash@{0}');

    run(repo, 'git', 'checkout', '-q', '--', 'base.txt');
    const popped = await service.stashOp(session(repo), null, 'pop', 'stash@{0}');
    expect(popped.success).toBe(true);
    expect(popped.message).toBe('已弹出 stash@{0}');
    // pop 弹出后列表清空
    expect(run(repo, 'git', 'stash', 'list')).toBe('');

    run(repo, 'git', 'stash', 'push', '-m', 'to drop');
    const dropped = await service.stashOp(session(repo), null, 'drop', 'stash@{0}');
    expect(dropped.success).toBe(true);
    expect(dropped.message).toBe('已丢弃 stash@{0}');
    expect(run(repo, 'git', 'stash', 'list')).toBe('');
  }, 30_000);

  it('stashOpApplyConflictReportsConflictAndKeepsTheScene', async () => {
    const dir = useTmpDir('mao-gstash-conflict-');
    const { repo } = await setupRemoteRepo(dir, 'stash-conflict-repo');
    // 构造与 stash 冲突的工作区：stash 改 base.txt，HEAD 后又改了同一文件
    writeFileSync(join(repo, 'base.txt'), 'stashed change\n');
    run(repo, 'git', 'stash', 'push', '-m', 'wip conflict');
    writeFileSync(join(repo, 'base.txt'), 'head change\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'diverge base.txt');

    const service = newService(dir, repo);
    // git stash apply 冲突时退出码为 1：必须走冲突契约（conflict + 保留现场引导），
    // 而不是裸 git 错误——否则契约里的 conflict/stashRef 全丢
    const applied = await service.stashOp(session(repo), null, 'apply', 'stash@{0}');
    expect(applied.success).toBe(false);
    expect(applied.conflict).toBe(true);
    expect(applied.stashRef).toBe('stash@{0}');
    expect(applied.error).toContain('已保留现场');
    expect(applied.error).toContain('stash@{0}');
    // 现场保留：stash 条目仍在（git 冲突时不 drop），工作区留下冲突标记
    expect(run(repo, 'git', 'stash', 'list')).toContain('wip conflict');
    expect(run(repo, 'git', 'status', '--porcelain')).toContain('UU base.txt');
  });

  it('stashOpRejectsUnknownActionAndBadRef', async () => {
    const dir = useTmpDir('mao-gstash-invalid-');
    const { repo } = await setupRemoteRepo(dir, 'stash-invalid-repo');
    const service = newService(dir, repo);
    await expect(service.stashOp(session(repo), null, 'save', 'stash@{0}'))
      .rejects.toThrow('stash 操作类型无效');
    await expect(service.stashOp(session(repo), null, 'apply', 'not-a-ref'))
      .rejects.toThrow('stash 引用无效');
    await expect(service.stashOp(session(repo), null, 'apply', 'stash@{0'))
      .rejects.toThrow('stash 引用无效');
    // 格式合法但 git 中不存在：由 git 运行时拒绝（不是校验消息）
    await expect(service.stashOp(session(repo), null, 'apply', 'stash@{99}'))
      .rejects.toThrow('stash apply 失败');
  });

  it('localActivityWhitelistCoversFetchSwitchAndStash', async () => {
    const dir = useTmpDir('mao-glocal-');
    const { repo } = await setupRemoteRepo(dir, 'local-activity-repo');
    const activity = { record: vi.fn() };
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      activity as unknown as ActivityService,
    );
    for (const operation of ['fetch', 'switch', 'stash', 'discard']) {
      await service.recordLocalActivity(session(repo), { operation, success: true, repoPath: repo });
    }
    expect(activity.record).toHaveBeenCalledTimes(4);
    expect(activity.record.mock.calls.map((c) => c[1])).toEqual(['GIT_FETCH', 'GIT_SWITCH', 'GIT_STASH', 'GIT_DISCARD']);
  });
});
