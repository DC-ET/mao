import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDirOutsideRepo } from '../testing/tmp-dir.js';
import { BusinessException } from '../common/business-exception.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import { EXCLUDED_REPO_DIRS, WorkspaceGitService } from './workspace-git.service.js';
import { expectBusinessError, gitAvailable, run, setupWorkspaceRepo } from '../testing/git-fixture.js';

vi.setConfig({ testTimeout: 20_000 });

const describeGit = gitAvailable() ? describe : describe.skip;

describeGit('WorkspaceGitService status / log', () => {
  it('cleanRepoReportsZeroChanges', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    const status = await service.getStatus(repo, null);
    expect(status.isGit).toBe(true);
    expect(status.branch).toBeTruthy();
    expect(status.changedFileCount).toBe(0);
    expect(status.detachedHead).toBe(false);
    expect(status.hasRemote).toBe(false);
    expect(status.hasHead).toBe(true);
    expect(status.remoteStatusAvailable).toBe(false);
    expect(status.aheadCount).toBeNull();
    expect(status.behindCount).toBeNull();
    expect(status.remotes).toEqual([]);
    expect(status.insertions).toBe(0);
    expect(status.deletions).toBe(0);
    expect(status.files).toEqual([]);
  });

  it('modifiedUntrackedAndDeletedAreListed', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    writeFileSync(join(repo, 'README.md'), 'hello\nworld\n');
    writeFileSync(join(repo, 'new.txt'), 'line1\nline2\n');
    writeFileSync(join(repo, 'gone.txt'), 'x\n');
    run(repo, 'git', 'add', 'gone.txt');
    run(repo, 'git', 'commit', '-m', 'add gone');
    unlinkSync(join(repo, 'gone.txt'));

    const status = await service.getStatus(repo, null);
    expect(status.isGit).toBe(true);
    expect(status.changedFileCount).toBe(3);
    expect(status.files?.map((f) => f.path)).toEqual(expect.arrayContaining(['README.md', 'new.txt', 'gone.txt']));

    const readme = status.files!.find((f) => f.path === 'README.md')!;
    expect(readme.changeType).toBe('MODIFIED');
    expect(readme.insertions).toBeGreaterThan(0);

    const created = status.files!.find((f) => f.path === 'new.txt')!;
    expect(created.changeType).toBe('CREATED');
    expect(created.untracked).toBe(true);
    expect(created.insertions).toBe(2);

    const deleted = status.files!.find((f) => f.path === 'gone.txt')!;
    expect(deleted.changeType).toBe('DELETED');

    const diff = await service.getFileDiff(repo, null, 'README.md');
    expect(diff.beforeContent).toContain('hello');
    expect(diff.afterContent).toContain('world');
    expect(diff.changeType).toBe('MODIFIED');

    const newDiff = await service.getFileDiff(repo, null, 'new.txt');
    expect(newDiff.beforeContent).toBe('');
    expect(newDiff.afterContent).toContain('line1');
  });

  it('statusUsesLocalUpstreamRefsWithoutFetching', async () => {
    const { dir, service, repo } = await setupWorkspaceRepo();
    const remote = join(dir, 'remote.git');
    run(dir, 'git', 'init', '--bare', remote);
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    run(repo, 'git', 'remote', 'add', 'origin', remote);
    run(repo, 'git', 'push', '-u', 'origin', branch);
    writeFileSync(join(repo, 'local.txt'), 'local\n');
    run(repo, 'git', 'add', 'local.txt');
    run(repo, 'git', 'commit', '-m', 'local');

    const status = await service.getStatus(repo, null);
    expect(status.upstream).toBe(`origin/${branch}`);
    expect(status.aheadCount).toBe(1);
    expect(status.behindCount).toBe(0);
    expect(status.remoteStatusAvailable).toBe(false);
    expect(status.remoteStatusError ?? null).toBeNull();
  }, 20_000);

  it('unbornRepositoryReportsNoHead', async () => {
    const { dir, service } = await setupWorkspaceRepo();
    const unborn = join(dir, 'unborn');
    mkdirSync(unborn, { recursive: true });
    run(unborn, 'git', 'init');
    const status = await service.getStatus(unborn, null);
    expect(status.isGit).toBe(true);
    expect(status.hasHead).toBe(false);
    expect(status.aheadCount).toBeNull();
    expect(status.behindCount).toBeNull();
  });

  it('repoDiscoveryExcludesToolDirectories', async () => {
    const { dir, service } = await setupWorkspaceRepo();
    const workspace = join(dir, 'multi');
    mkdirSync(workspace, { recursive: true });
    for (const name of EXCLUDED_REPO_DIRS) {
      const nested = join(workspace, name);
      mkdirSync(nested, { recursive: true });
      run(nested, 'git', 'init');
    }
    const project = join(workspace, 'business-project');
    mkdirSync(project, { recursive: true });
    run(project, 'git', 'init');

    const result = await service.listRepos(workspace);
    expect(result.isRootGit).toBe(false);
    expect(result.repos.map((r) => r.name)).toEqual(['business-project']);
  });

  it('nonGitDirectoryReturnsIsGitFalse', async () => {
    const { dir, service } = await setupWorkspaceRepo();
    const plain = join(dir, 'plain');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'a.txt'), 'a');
    const status = await service.getStatus(plain, null);
    expect(status.isGit).toBe(false);
  });

  // ===== Git 管理器中央 Tab：只读扩展 =====

  it('getLogReturnsParsedEntriesWithRefs', async () => {
    const { service, repo, branch } = await setupWorkspaceRepo();
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    run(repo, 'git', 'add', 'a.txt');
    run(repo, 'git', 'commit', '-m', 'second commit');
    run(repo, 'git', 'tag', 'v1.0');

    const entries = await service.getLog(repo, null, { limit: 10 });
    expect(entries.length).toBe(2);
    const latest = entries[0];
    expect(latest.title).toBe('second commit');
    expect(latest.author).toBe('Test');
    expect(latest.shortHash).toHaveLength(7);
    expect(latest.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(latest.date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(latest.refs).toContain(`HEAD -> ${branch}`);
    expect(latest.refs).toContain('tag: v1.0');
  });

  it('getLogClampsLimitAndHonorsOffset', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    for (const name of ['b.txt', 'c.txt', 'd.txt']) {
      writeFileSync(join(repo, name), `${name}\n`);
      run(repo, 'git', 'add', name);
      run(repo, 'git', 'commit', '-m', `add ${name}`);
    }
    const limited = await service.getLog(repo, null, { limit: 2 });
    expect(limited.map((e) => e.title)).toEqual(['add d.txt', 'add c.txt']);
    const skipped = await service.getLog(repo, null, { limit: 2, offset: 1 });
    expect(skipped.map((e) => e.title)).toEqual(['add c.txt', 'add b.txt']);
    // limit 越界钳制到 [1,200] 下界：0 → 1
    const zeroLimit = await service.getLog(repo, null, { limit: 0 });
    expect(zeroLimit.length).toBe(1);
  });

  it('getLogOnUnbornRepositoryReturnsEmpty', async () => {
    const { dir, service } = await setupWorkspaceRepo();
    const unborn = join(dir, 'unborn');
    mkdirSync(unborn, { recursive: true });
    run(unborn, 'git', 'init');
    expect(await service.getLog(unborn, null, {})).toEqual([]);
  });

  // ===== 提交图谱：parents / --date-order / allBranches =====

  function commitFile(repo: string, name: string, message: string, env?: Record<string, string>): string {
    writeFileSync(join(repo, name), `${name}\n`);
    run(repo, 'git', 'add', name);
    const r = spawnSync('git', ['commit', '-m', message], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } });
    if (r.status !== 0) throw new Error(`${r.stdout}${r.stderr}`);
    return run(repo, 'git', 'rev-parse', 'HEAD').trim();
  }

  it('getLogReturnsParentsForLinearAndRootCommits', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    const root = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const second = commitFile(repo, 'a.txt', 'second');
    const entries = await service.getLog(repo, null, {});
    expect(entries.map((e) => e.hash)).toEqual([second, root]);
    expect(entries[0].parents).toEqual([root]);
    expect(entries[1].parents).toEqual([]);
  });

  it('getLogMergeCommitListsBothParentsInOrder', async () => {
    const { service, repo, branch } = await setupWorkspaceRepo();
    run(repo, 'git', 'checkout', '-b', 'feature');
    const featureTip = commitFile(repo, 'f.txt', 'feature work');
    run(repo, 'git', 'checkout', branch);
    const mainTip = commitFile(repo, 'm.txt', 'main work');
    run(repo, 'git', 'merge', '--no-ff', '-m', "Merge branch 'feature'", 'feature');
    const entries = await service.getLog(repo, null, {});
    expect(entries[0].title).toBe("Merge branch 'feature'");
    expect(entries[0].parents).toEqual([mainTip, featureTip]);
  });

  it('getLogUsesDateOrderSoChildrenPrecedeParents', async () => {
    const { service, repo, branch } = await setupWorkspaceRepo();
    // 分支上的父提交时间晚于合并后的子提交（时钟偏差）：默认顺序会把父提交排到前面
    run(repo, 'git', 'checkout', '-b', 'skewed');
    const future = '2030-01-01T00:00:00+0000';
    const skewed = commitFile(repo, 's.txt', 'skewed parent', { GIT_COMMITTER_DATE: future, GIT_AUTHOR_DATE: future });
    run(repo, 'git', 'checkout', branch);
    commitFile(repo, 'm.txt', 'main work');
    const past = '2020-01-01T00:00:00+0000';
    const r = spawnSync('git', ['merge', '--no-ff', '-m', 'merge skewed', 'skewed'], {
      cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: past, GIT_AUTHOR_DATE: past },
    });
    expect(r.status).toBe(0);
    const entries = await service.getLog(repo, null, {});
    const index = new Map(entries.map((e, i) => [e.hash, i]));
    for (const entry of entries) {
      for (const parent of entry.parents) expect(index.get(parent)!).toBeGreaterThan(index.get(entry.hash)!);
    }
    expect(index.has(skewed)).toBe(true);
  });

  it('getLogAllBranchesIncludesOtherBranchesButNotStash', async () => {
    const { service, repo, branch } = await setupWorkspaceRepo();
    run(repo, 'git', 'checkout', '-b', 'other');
    commitFile(repo, 'o.txt', 'other only');
    run(repo, 'git', 'checkout', branch);
    writeFileSync(join(repo, 'README.md'), 'dirty\n');
    run(repo, 'git', 'stash', 'push', '-m', 'wip-stash');

    const headOnly = await service.getLog(repo, null, {});
    expect(headOnly.map((e) => e.title)).not.toContain('other only');
    const all = await service.getLog(repo, null, { allBranches: true });
    expect(all.map((e) => e.title)).toContain('other only');
    expect(all.map((e) => e.title).some((t) => t.includes('wip-stash'))).toBe(false);
    expect(all.map((e) => e.title).some((t) => t.startsWith('index on'))).toBe(false);

    // 与关键词筛选组合仍生效
    const filtered = await service.getLog(repo, null, { allBranches: true, keyword: 'other' });
    expect(filtered.map((e) => e.title)).toEqual(['other only']);
  });

  it('getLogAllBranchesOnUnbornRepositoryReturnsEmpty', async () => {
    const { dir, service } = await setupWorkspaceRepo();
    const unborn = join(dir, 'unborn');
    mkdirSync(unborn, { recursive: true });
    run(unborn, 'git', 'init');
    expect(await service.getLog(unborn, null, { allBranches: true })).toEqual([]);
  });

  it('getLogAllBranchesWithoutLocalHeadStillShowsRemoteBranches', async () => {
    const { dir, service, repo, branch } = await setupWorkspaceRepo();
    const fresh = join(dir, 'fresh');
    mkdirSync(fresh, { recursive: true });
    run(fresh, 'git', 'init');
    run(fresh, 'git', 'fetch', repo, `${branch}:refs/remotes/origin/${branch}`);
    expect(await service.getLog(fresh, null, {})).toEqual([]);
    const all = await service.getLog(fresh, null, { allBranches: true });
    expect(all.map((e) => e.title)).toEqual(['init']);
  });

  // ===== 提交历史 keyword 搜索（--grep --fixed-strings -i）=====

  /** 三个提交：fix: alpha bug（a-alpha.txt）/ feat: beta feature（b-beta.txt）/ fix: gamma issue（c-gamma.txt）。 */
  async function setupKeywordRepo() {
    const ctx = await setupWorkspaceRepo();
    const commits: Array<[string, string]> = [
      ['a-alpha.txt', 'fix: alpha bug'],
      ['b-beta.txt', 'feat: beta feature'],
      ['c-gamma.txt', 'fix: gamma issue'],
    ];
    for (const [name, message] of commits) {
      writeFileSync(join(ctx.repo, name), `${name}\n`);
      run(ctx.repo, 'git', 'add', name);
      run(ctx.repo, 'git', 'commit', '-m', message);
    }
    return ctx;
  }

  it('getLogFiltersByCommitMessageKeyword', async () => {
    const { service, repo } = await setupKeywordRepo();
    const fixes = await service.getLog(repo, null, { keyword: 'fix' });
    expect(fixes.map((e) => e.title).sort()).toEqual(['fix: alpha bug', 'fix: gamma issue']);
    // -i：大小写不敏感
    const upper = await service.getLog(repo, null, { keyword: 'FIX' });
    expect(upper.length).toBe(2);
  });

  it('getLogKeywordCombinesWithPathFilter', async () => {
    const { service, repo } = await setupKeywordRepo();
    // --grep 与 -- <path> 天然 AND：message 命中且文件命中的提交才返回
    const both = await service.getLog(repo, null, { keyword: 'fix', path: 'a-alpha.txt' });
    expect(both.map((e) => e.title)).toEqual(['fix: alpha bug']);
    const pathOnly = await service.getLog(repo, null, { keyword: 'feat', path: 'a-alpha.txt' });
    expect(pathOnly).toEqual([]);
  });

  it('getLogKeywordMetaCharsMatchLiterally', async () => {
    const { service, repo } = await setupKeywordRepo();
    // --fixed-strings：正则元字符按字面匹配，git 不报错、不按正则解释
    const literal = await service.getLog(repo, null, { keyword: 'fix:.*a' });
    expect(literal).toEqual([]);
    const plain = await service.getLog(repo, null, { keyword: 'fix: alpha' });
    expect(plain.map((e) => e.title)).toEqual(['fix: alpha bug']);
  });

  it('getLogEmptyKeywordBehavesAsUnfiltered', async () => {
    const { service, repo } = await setupKeywordRepo();
    const baseline = await service.getLog(repo, null, {});
    const blank = await service.getLog(repo, null, { keyword: '   ' });
    expect(blank.map((e) => e.title)).toEqual(baseline.map((e) => e.title));
    expect(baseline.length).toBe(4);
    // 真实 git 建仓 + 多次提交，全量并行跑时资源竞争可能超过默认 5s 超时
  }, 30000);

  it('getLogKeywordTruncatedTo100Chars', async () => {
    const { service, repo } = await setupKeywordRepo();
    writeFileSync(join(repo, 'long.txt'), 'long\n');
    run(repo, 'git', 'add', 'long.txt');
    run(repo, 'git', 'commit', '-m', 'a'.repeat(120));
    // 150 字符 keyword 截断到 100 后才能命中 120 字符消息（未截断的字面串不可能命中）
    const entries = await service.getLog(repo, null, { keyword: 'a'.repeat(150) });
    expect(entries.length).toBe(1);
    expect(entries[0].title).toBe('a'.repeat(120));
  });

  it('getCommitFilesReturnsBodyWithoutSubject', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    writeFileSync(join(repo, 'multi.txt'), 'multi\n');
    run(repo, 'git', 'add', 'multi.txt');
    run(repo, 'git', 'commit', '-m', 'multi subject', '-m', 'body line');
    const multiHash = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const multi = await service.getCommitFiles(repo, null, multiHash);
    expect(multi.body).toBe('body line');
    expect(multi.files.length).toBe(1);

    writeFileSync(join(repo, 'single.txt'), 'single\n');
    run(repo, 'git', 'add', 'single.txt');
    run(repo, 'git', 'commit', '-m', 'single subject only');
    const singleHash = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const single = await service.getCommitFiles(repo, null, singleHash);
    expect(single.body).toBe('');
  });

  it('getCommitFilesRejectsUnknownHash', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    // 格式合法但 git 中不存在：必须报错，不能返空列表（空列表与空提交无法区分）
    await expect(service.getCommitFiles(repo, null, 'abc1234')).rejects.toBeInstanceOf(BusinessException);
    await expect(service.getCommitFiles(repo, null, 'not-a-hash')).rejects.toBeInstanceOf(BusinessException);
  });

  it('getCommitFilesMergesNumstatForSameDirectoryRename', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.txt'), 'a\nb\nc\nd\ne\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'add src');
    run(repo, 'git', 'mv', 'src/a.txt', 'src/b.txt');
    writeFileSync(join(repo, 'src', 'b.txt'), 'a\nB\nc\nd\ne\nf\n');
    run(repo, 'git', 'add', '-A');
    run(repo, 'git', 'commit', '-m', 'rename a to b');

    const hash = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const result = await service.getCommitFiles(repo, null, hash);
    expect(result.hash).toBe(hash);
    expect(result.files.length).toBe(1);
    const file = result.files[0];
    expect(file.changeType).toBe('RENAMED');
    expect(file.path).toBe('src/b.txt');
    // numstat（花括号紧凑形态）必须与 name-status 按键合并：漏合并则改名恒显 +0/-0
    expect(file.insertions).toBe(2);
    expect(file.deletions).toBe(1);
  });

  it('getCommitFileDiffCoversModifiedCreatedAndDeleted', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    writeFileSync(join(repo, 'mod.txt'), 'before\n');
    writeFileSync(join(repo, 'del.txt'), 'delete me\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'seed');
    writeFileSync(join(repo, 'mod.txt'), 'after\n');
    writeFileSync(join(repo, 'add.txt'), 'brand new\n');
    run(repo, 'git', 'rm', '-q', 'del.txt');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'change');
    const hash = run(repo, 'git', 'rev-parse', 'HEAD').trim();

    const modified = await service.getCommitFileDiff(repo, null, hash, 'mod.txt');
    expect(modified.changeType).toBe('MODIFIED');
    expect(modified.beforeContent).toContain('before');
    expect(modified.afterContent).toContain('after');

    const created = await service.getCommitFileDiff(repo, null, hash, 'add.txt');
    expect(created.changeType).toBe('CREATED');
    expect(created.beforeContent).toBe('');
    expect(created.afterContent).toContain('brand new');

    const deleted = await service.getCommitFileDiff(repo, null, hash, 'del.txt');
    expect(deleted.changeType).toBe('DELETED');
    expect(deleted.afterContent).toBe('');
    expect(deleted.beforeContent).toContain('delete me');
  });

  it('getCommitFileDiffReadsRenamedFileFromItsOldPath', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src', 'a.txt'), 'old content\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'add src/a.txt');
    run(repo, 'git', 'mv', 'src/a.txt', 'src/b.txt');
    writeFileSync(join(repo, 'src', 'b.txt'), 'new content\n');
    run(repo, 'git', 'add', '-A');
    run(repo, 'git', 'commit', '-m', 'rename and edit');
    const hash = run(repo, 'git', 'rev-parse', 'HEAD').trim();

    // 不传 oldPath：新路径在父提交不存在，before 取空、退化成 CREATED（旧缺陷）
    const naive = await service.getCommitFileDiff(repo, null, hash, 'src/b.txt');
    expect(naive.changeType).toBe('CREATED');

    // 传 oldPath（文件清单 R 行的旧路径）：before 取自父提交的旧路径，changeType 对齐「改名」
    const renamed = await service.getCommitFileDiff(repo, null, hash, 'src/b.txt', 'src/a.txt');
    expect(renamed.changeType).toBe('RENAMED');
    expect(renamed.beforeContent).toContain('old content');
    expect(renamed.afterContent).toContain('new content');
  });

  it('readMethodsRejectWorkspacesNestedInsideAnOuterRepository', async () => {
    // 夹具必须在仓库外：外层仓库本身也要落在 tmp 目录里
    const dir = useTmpDirOutsideRepo('mao-git-nested-');
    const service = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox-root')));
    const outer = join(dir, 'outer');
    mkdirSync(outer, { recursive: true });
    run(outer, 'git', 'init');
    run(outer, 'git', 'config', 'user.email', 'test@example.com');
    run(outer, 'git', 'config', 'user.name', 'Test');
    writeFileSync(join(outer, 'outside-secret.txt'), 'outer repo file outside workspace\n');
    run(outer, 'git', 'add', '.');
    run(outer, 'git', 'commit', '-m', 'outer init');
    const hash = run(outer, 'git', 'rev-parse', 'HEAD').trim();
    const ws = join(outer, 'ws');
    mkdirSync(ws, { recursive: true });

    // 工作区本身位于外层 git 仓库内部：rev-parse --show-toplevel 会跳出工作区，
    // 只读方法必须拒绝（与写路径 resolveRepository 同口径），否则读到外层仓库元数据
    await expect(service.getLog(ws, null, {})).rejects.toBeInstanceOf(BusinessException);
    await expect(service.getBranches(ws, null)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.getStashes(ws, null)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.getRemotes(ws, null)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.getCommitFiles(ws, null, hash)).rejects.toBeInstanceOf(BusinessException);
    // 最关键：不能读到工作区之外的受控文件内容
    await expect(service.getCommitFileDiff(ws, null, hash, 'outside-secret.txt')).rejects.toBeInstanceOf(BusinessException);
  });
});
