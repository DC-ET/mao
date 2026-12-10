import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { gitAvailable, run, setupWorkspaceRepo } from '../testing/git-fixture.js';

vi.setConfig({ testTimeout: 20_000 });

const describeGit = gitAvailable() ? describe : describe.skip;

describeGit('WorkspaceGitService branches / remotes', () => {
  it('getBranchesParsesLocalRemoteAndAheadBehind', async () => {
    const { dir, service, repo, branch } = await setupWorkspaceRepo();
    const remote = join(dir, 'remote.git');
    run(dir, 'git', 'init', '--bare', remote);
    run(repo, 'git', 'remote', 'add', 'origin', remote);
    run(repo, 'git', 'push', '-u', 'origin', branch);
    run(repo, 'git', 'checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo, 'f.txt'), 'f\n');
    run(repo, 'git', 'add', 'f.txt');
    run(repo, 'git', 'commit', '-m', 'feature work');

    const branches = await service.getBranches(repo, null);
    const current = branches.find((b) => b.name === 'feature' && !b.isRemote);
    expect(current).toBeDefined();
    expect(current!.isCurrent).toBe(true);
    expect(current!.upstream).toBeNull();
    expect(current!.lastCommitHash).toMatch(/^[0-9a-f]{7,64}$/);
    expect(current!.lastCommitTitle).toBe('feature work');

    const remoteMain = branches.find((b) => b.name === `origin/${branch}`)
      ?? branches.find((b) => b.isRemote && b.name.endsWith(branch));
    expect(remoteMain).toBeDefined();
    expect(remoteMain!.isRemote).toBe(true);
    expect(remoteMain!.isCurrent).toBe(false);
    expect(remoteMain!.upstream).toBeNull();
  });

  it('getBranchesReportsAheadBehindAgainstUpstream', async () => {
    const { dir, service, repo, branch } = await setupWorkspaceRepo();
    const remote = join(dir, 'remote.git');
    run(dir, 'git', 'init', '--bare', remote);
    run(repo, 'git', 'remote', 'add', 'origin', remote);
    run(repo, 'git', 'push', '-u', 'origin', branch);
    writeFileSync(join(repo, 'ahead.txt'), 'ahead\n');
    run(repo, 'git', 'add', 'ahead.txt');
    run(repo, 'git', 'commit', '-m', 'ahead work');

    const branches = await service.getBranches(repo, null);
    const main = branches.find((b) => b.name === branch && !b.isRemote)!;
    expect(main.upstream).toBe(`origin/${branch}`);
    expect(main.ahead).toBe(1);
    // git 只在落后时才输出 behind，未落后时留空（null），不是 0
    expect(main.behind).toBeNull();
  });

  it('getBranchesOnUnbornRepositoryLeavesHashEmpty', async () => {
    const { dir, service } = await setupWorkspaceRepo();
    const unborn = join(dir, 'unborn');
    mkdirSync(unborn, { recursive: true });
    run(unborn, 'git', 'init');
    const branches = await service.getBranches(unborn, null);
    expect(branches.length).toBe(1);
    expect(branches[0].lastCommitHash).toBeNull();
    expect(branches[0].isCurrent).toBe(true);
  });

  it('getStashesListsEntriesWithMessageAndDate', async () => {
    const { service, repo } = await setupWorkspaceRepo();
    expect(await service.getStashes(repo, null)).toEqual([]);
    writeFileSync(join(repo, 'wip.txt'), 'wip\n');
    run(repo, 'git', 'add', 'wip.txt');
    run(repo, 'git', 'stash', 'push', '-m', 'mao-auto-pull-abc');

    const stashes = await service.getStashes(repo, null);
    expect(stashes.length).toBe(1);
    expect(stashes[0].ref).toBe('stash@{0}');
    expect(stashes[0].message).toContain('mao-auto-pull-abc');
    expect(stashes[0].date).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('getRemotesMergesFetchAndPushUrlsAndSanitizesCredentials', async () => {
    const { dir, service, repo, branch } = await setupWorkspaceRepo();
    const remote = join(dir, 'remote.git');
    run(dir, 'git', 'init', '--bare', remote);
    run(repo, 'git', 'remote', 'add', 'origin', `https://user:token@example.com/remote.git`);
    run(repo, 'git', 'remote', 'set-url', '--push', 'origin', `https://user:token@example.com/push.git`);

    const remotes = await service.getRemotes(repo, null);
    expect(remotes.length).toBe(1);
    expect(remotes[0].name).toBe('origin');
    expect(remotes[0].fetchUrl).toBe('https://***@example.com/remote.git');
    expect(remotes[0].pushUrl).toBe('https://***@example.com/push.git');
    expect(branch).toBeTruthy();
  });
});
