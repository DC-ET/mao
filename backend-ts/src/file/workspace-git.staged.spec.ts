import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { ActivityService } from '../session/activity.service.js';
import { GitCommitMessageService } from './git-commit-message.service.js';
import { GitWriteOperationService, normalizeStagePaths } from './git-write-operation.service.js';
import { WorkspaceGitService } from './workspace-git.service.js';
import { gitAvailable, newService, run, session } from '../testing/git-fixture.js';

vi.setConfig({ testTimeout: 20_000 });

const describeGit = gitAvailable() ? describe : describe.skip;

function initRepo(prefix: string): { dir: string; repo: string; service: WorkspaceGitService } {
  const dir = useTmpDir(prefix);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  run(repo, 'git', 'init');
  run(repo, 'git', 'config', 'core.autocrlf', 'false');
  run(repo, 'git', 'config', 'user.name', 'Test');
  run(repo, 'git', 'config', 'user.email', 'a@b.c');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  writeFileSync(join(repo, 'b.txt'), 'b1\nb2\nb3\n');
  run(repo, 'git', 'add', '.');
  run(repo, 'git', 'commit', '-q', '-m', 'init');
  return { dir, repo, service: new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))) };
}

function initUnborn(prefix: string): { dir: string; repo: string; service: WorkspaceGitService } {
  const dir = useTmpDir(prefix);
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  run(repo, 'git', 'init');
  run(repo, 'git', 'config', 'core.autocrlf', 'false');
  run(repo, 'git', 'config', 'user.name', 'Test');
  run(repo, 'git', 'config', 'user.email', 'a@b.c');
  return { dir, repo, service: new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))) };
}

describeGit('WorkspaceGitService staged / unstaged status and diff', () => {
  it('splits staged and unstaged lists, supports same path in both and keeps legacy files/stats', async () => {
    const { repo, service } = initRepo('mao-staged-status-');
    writeFileSync(join(repo, 'a.txt'), 'a-changed\n');
    run(repo, 'git', 'add', 'a.txt');
    writeFileSync(join(repo, 'a.txt'), 'a-worktree\n');
    writeFileSync(join(repo, 'u.txt'), 'new\n');

    const status = await service.getStatus(repo, null);
    expect(status.stagingSupported).toBe(true);
    expect(status.stagedFiles?.map((f) => f.path)).toEqual(['a.txt']);
    expect(status.unstagedFiles?.map((f) => f.path)).toEqual(expect.arrayContaining(['a.txt', 'u.txt']));
    expect(status.stagedFiles?.[0].staged).toBe(true);
    expect(status.unstagedFiles?.find((f) => f.path === 'a.txt')?.staged).toBe(false);
    expect(status.unstagedFiles?.find((f) => f.path === 'u.txt')?.untracked).toBe(true);
    expect(status.changedFileCount).toBe(2);
    expect(status.files?.map((f) => f.path)).toEqual(expect.arrayContaining(['a.txt', 'u.txt']));
    expect(status.insertions).toBeGreaterThan(0);
  });

  it('diffs staged from HEAD to index and unstaged from index to worktree', async () => {
    const { repo, service } = initRepo('mao-staged-diff-');
    writeFileSync(join(repo, 'a.txt'), 'a-staged\n');
    run(repo, 'git', 'add', 'a.txt');
    writeFileSync(join(repo, 'a.txt'), 'a-unstaged\n');

    const stagedDiff = await service.getFileDiff(repo, null, 'a.txt', 'staged');
    expect(stagedDiff.beforeContent).toBe('a\n');
    expect(stagedDiff.afterContent).toBe('a-staged\n');
    expect(stagedDiff.changeType).toBe('MODIFIED');

    const unstagedDiff = await service.getFileDiff(repo, null, 'a.txt', 'unstaged');
    expect(unstagedDiff.beforeContent).toBe('a-staged\n');
    expect(unstagedDiff.afterContent).toBe('a-unstaged\n');

    const legacyDiff = await service.getFileDiff(repo, null, 'a.txt');
    expect(legacyDiff.beforeContent).toBe('a\n');
    expect(legacyDiff.afterContent).toBe('a-unstaged\n');

    const invalidScope = await service.getFileDiff(repo, null, 'a.txt', 'bogus' as never);
    expect(invalidScope.beforeContent).toBe('a\n');
    expect(invalidScope.afterContent).toBe('a-unstaged\n');
  });

  it('staged diff reads index even when worktree file was deleted; untracked unstaged before is empty', async () => {
    const { repo, service } = initRepo('mao-staged-diff-deleted-');
    writeFileSync(join(repo, 'n.txt'), 'new-content\n');
    run(repo, 'git', 'add', 'n.txt');
    rmSync(join(repo, 'n.txt'));

    const staged = await service.getFileDiff(repo, null, 'n.txt', 'staged');
    expect(staged.changeType).toBe('CREATED');
    expect(staged.beforeContent).toBe('');
    expect(staged.afterContent).toBe('new-content\n');

    writeFileSync(join(repo, 'u.txt'), 'untracked\n');
    const untracked = await service.getFileDiff(repo, null, 'u.txt', 'unstaged');
    expect(untracked.changeType).toBe('CREATED');
    expect(untracked.beforeContent).toBe('');
    expect(untracked.afterContent).toBe('untracked\n');
  });

  it('handles unborn HEAD for staged list and staged diff', async () => {
    const { repo, service } = initUnborn('mao-staged-unborn-');
    writeFileSync(join(repo, 'first.txt'), 'first\n');
    run(repo, 'git', 'add', 'first.txt');

    const status = await service.getStatus(repo, null);
    expect(status.stagedFiles?.map((f) => f.path)).toEqual(['first.txt']);
    expect(status.unstagedFiles).toEqual([]);
    const diff = await service.getFileDiff(repo, null, 'first.txt', 'staged');
    expect(diff.changeType).toBe('CREATED');
    expect(diff.beforeContent).toBe('');
    expect(diff.afterContent).toBe('first\n');
  });

  it('detects staged renames with oldPath and worktree renames as D + untracked A', async () => {
    const { repo, service } = initRepo('mao-staged-rename-');
    run(repo, 'git', 'mv', 'b.txt', 'c.txt');
    const stagedStatus = await service.getStatus(repo, null);
    const staged = stagedStatus.stagedFiles?.[0];
    expect(staged?.changeType).toBe('RENAMED');
    expect(staged?.path).toBe('c.txt');
    expect(staged?.oldPath).toBe('b.txt');

    const renameDiff = await service.getFileDiff(repo, null, 'c.txt', 'staged');
    expect(renameDiff.changeType).toBe('RENAMED');
    expect(renameDiff.beforeContent).toBe('b1\nb2\nb3\n');
    expect(renameDiff.afterContent).toBe('b1\nb2\nb3\n');

    run(repo, 'git', 'reset', '-q', '--', 'c.txt', 'b.txt');
    rmSync(join(repo, 'c.txt'));
    run(repo, 'git', 'checkout', '--', 'b.txt');
    renameSync(join(repo, 'b.txt'), join(repo, 'c.txt'));
    const unstagedStatus = await service.getStatus(repo, null);
    expect(unstagedStatus.stagedFiles).toEqual([]);
    expect(unstagedStatus.unstagedFiles?.map((f) => f.path)).toEqual(expect.arrayContaining(['b.txt', 'c.txt']));
    expect(unstagedStatus.unstagedFiles?.find((f) => f.path === 'b.txt')?.changeType).toBe('DELETED');
    expect(unstagedStatus.unstagedFiles?.find((f) => f.path === 'c.txt')?.untracked).toBe(true);
  });
});

describeGit('GitWriteOperationService stage / unstage / commit / discard scope', () => {
  it('stages explicit paths, null all and rejects invalid or foreign paths', async () => {
    const { dir, repo } = initRepo('mao-stage-write-');
    writeFileSync(join(repo, 'a.txt'), 'a2\n');
    writeFileSync(join(repo, 'u.txt'), 'u\n');
    const service = newService(dir, repo);

    const one = await service.stage(session(repo), null, ['a.txt']);
    expect(one.success).toBe(true);
    expect(one.operation).toBe('stage');
    expect(run(repo, 'git', 'diff', '--cached', '--name-only').trim()).toBe('a.txt');

    const all = await service.stage(session(repo), null, null);
    expect(all.message).toBe('已暂存全部更改');
    expect(run(repo, 'git', 'diff', '--cached', '--name-only').trim().split('\n').sort()).toEqual(['a.txt', 'u.txt']);

    await expect(service.stage(session(repo), null, ['../outside.txt'])).rejects.toThrow('暂存路径无效');
    await expect(service.stage(session(repo), null, [])).rejects.toThrow('未指定要暂存的文件');
    await expect(service.stage(session(repo), null, undefined)).rejects.toThrow('暂存路径无效');
    await expect(service.stage(session(repo), null, ['a.txt'])).rejects.toThrow('不在当前未暂存更改中');
    expect(normalizeStagePaths(['./x\\y.txt', 'x/y.txt'], 'stage')).toEqual(['x/y.txt']);
  });

  it('unstages files / all and resets renamed oldPath too, including unborn HEAD', async () => {
    const { dir, repo } = initRepo('mao-unstage-write-');
    run(repo, 'git', 'mv', 'b.txt', 'c.txt');
    writeFileSync(join(repo, 'a.txt'), 'a2\n');
    run(repo, 'git', 'add', 'a.txt');
    const service = newService(dir, repo);

    await service.unstage(session(repo), null, ['c.txt']);
    expect(run(repo, 'git', 'diff', '--cached', '--name-only').trim()).toBe('a.txt');
    const status = await new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))).getStatus(repo, null);
    expect(status.stagedFiles?.map((f) => f.path)).toEqual(['a.txt']);
    expect(status.unstagedFiles).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: 'b.txt', changeType: 'DELETED' }),
      expect.objectContaining({ path: 'c.txt', untracked: true }),
    ]));

    const all = await service.unstage(session(repo), null, null);
    expect(all.message).toBe('已取消暂存全部更改');
    expect(run(repo, 'git', 'diff', '--cached', '--name-only').trim()).toBe('');

    const unbornDir = useTmpDir('mao-unstage-unborn-');
    const unborn = join(unbornDir, 'repo');
    mkdirSync(unborn, { recursive: true });
    run(unborn, 'git', 'init');
    writeFileSync(join(unborn, 'n.txt'), 'n\n');
    run(unborn, 'git', 'add', 'n.txt');
    const unbornService = newService(unbornDir, unborn);
    const result = await unbornService.unstage(session(unborn), null, null);
    expect(result.success).toBe(true);
    expect(readFileSync(join(unborn, 'n.txt'), 'utf8')).toBe('n\n');
    expect(run(unborn, 'git', 'ls-files').trim()).toBe('');
  });

  it('commits only staged changes with scope=staged and keeps unstaged changes', async () => {
    const { dir, repo } = initRepo('mao-commit-staged-');
    writeFileSync(join(repo, 'a.txt'), 'a-staged\n');
    run(repo, 'git', 'add', 'a.txt');
    writeFileSync(join(repo, 'a.txt'), 'a-worktree\n');
    writeFileSync(join(repo, 'u.txt'), 'u\n');
    const service = newService(dir, repo);

    const result = await service.commit(session(repo), null, 'feat: staged only', 'staged');
    expect(result.success).toBe(true);
    expect(run(repo, 'git', 'show', 'HEAD:a.txt').trim()).toBe('a-staged');
    const status = await new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))).getStatus(repo, null);
    expect(status.stagedFiles).toEqual([]);
    expect(status.unstagedFiles?.map((f) => f.path)).toEqual(expect.arrayContaining(['a.txt', 'u.txt']));

    // 暂存为空但未暂存非空时，staged 范围拒绝提交
    await expect(service.commit(session(repo), null, 'x', 'staged')).rejects.toThrow('没有已暂存的更改');
    // 缺省 scope 仍执行旧的 all 语义（add -A）
    const all = await service.commit(session(repo), null, 'feat: all');
    expect(all.success).toBe(true);
    const head = run(repo, 'git', 'log', '-1', '--name-only', '--pretty=').trim().split('\n').sort();
    expect(head).toEqual(['a.txt', 'u.txt']);
  });

  it('generates commit input for staged scope with staged rename oldPath', async () => {
    const { dir, repo } = initRepo('mao-commit-input-staged-');
    run(repo, 'git', 'mv', 'b.txt', 'c.txt');
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );
    const input = await service.buildCommitInput(repo, await workspace.stagedChanges(repo), 'staged');
    expect(input.files).toHaveLength(1);
    expect(input.files[0].path).toBe('c.txt');
    expect(input.files[0].diff).toContain('rename from b.txt');
    expect(input.files[0].diff).toContain('rename to c.txt');
  });

  it('discard uses staged/unstaged union so staged-only reverted files are still discarded', async () => {
    const { dir, repo } = initRepo('mao-discard-union-');
    writeFileSync(join(repo, 'a.txt'), 'staged\n');
    run(repo, 'git', 'add', 'a.txt');
    writeFileSync(join(repo, 'a.txt'), 'a\n'); // 工作区改回 HEAD，index 仍保留 staged 改动
    const service = newService(dir, repo);
    const status = await new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))).getStatus(repo, null);
    expect(status.files).toEqual([]);
    expect(status.stagedFiles?.map((f) => f.path)).toEqual(['a.txt']);
    expect(status.changedFileCount).toBe(1);

    const result = await service.discard(session(repo), null, ['a.txt']);
    expect(result.success).toBe(true);
    expect(run(repo, 'git', 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a\n');
  });

  it('rejects stage/unstage during merge conflict', async () => {
    const { dir, repo } = initRepo('mao-stage-merge-');
    run(repo, 'git', 'checkout', '-q', '-b', 'other');
    writeFileSync(join(repo, 'a.txt'), 'other\n');
    run(repo, 'git', 'commit', '-q', '-am', 'other');
    run(repo, 'git', 'checkout', '-q', '-');
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    run(repo, 'git', 'commit', '-q', '-am', 'main');
    // 制造冲突
    try { run(repo, 'git', 'merge', 'other'); } catch { /* conflict expected */ }
    const service = newService(dir, repo);
    await expect(service.stage(session(repo), null, ['a.txt'])).rejects.toThrow('进行中的合并');
    await expect(service.unstage(session(repo), null, null)).rejects.toThrow('进行中的合并');

    // 空数组 / 超量路径校验保持
    expect(() => normalizeStagePaths(Array.from({ length: 1001 }, (_, i) => `f${i}`), 'stage')).toThrow('一次最多暂存 1000 个文件');
    expect(() => normalizeStagePaths('a.txt', 'unstage')).toThrow('取消暂存路径无效');
  });
});
