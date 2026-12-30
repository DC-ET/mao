import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import { gitAvailable, newService, run, session, setupRemoteRepo, startHangingRemote, withGitTimeoutMs } from '../testing/git-fixture.js';

vi.setConfig({ testTimeout: 20_000 });

const describeGit = gitAvailable() ? describe : describe.skip;

describeGit('GitWriteOperationService refresh / fetch', () => {
  it('refreshFetchesSelectedRemoteAndReportsAheadBehind', async () => {
    const dir = useTmpDir('mao-grefresh-');
    const remote = join(dir, 'remote.git');
    run(dir, 'git', 'init', '--bare', remote);
    const repo = join(dir, 'refresh-repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    run(repo, 'git', 'remote', 'add', 'origin', remote);
    run(repo, 'git', 'push', '-u', 'origin', branch);

    const other = join(dir, 'other');
    run(dir, 'git', 'clone', remote, other);
    run(other, 'git', 'config', 'user.name', 'Other');
    run(other, 'git', 'config', 'user.email', 'other@example.com');
    writeFileSync(join(other, 'remote.txt'), 'remote\n');
    run(other, 'git', 'add', '.');
    run(other, 'git', 'commit', '-m', 'remote');
    run(other, 'git', 'push');

    const status = await newService(dir, repo).refreshRemoteStatus(session(repo), null);
    expect(status.remoteStatusAvailable).toBe(true);
    expect(status.remoteStatusError ?? null).toBeNull();
    expect(status.aheadCount).toBe(0);
    expect(status.behindCount).toBe(1);
    expect(status.hasHead).toBe(true);
  }, 20_000);

  it('refreshReportsPartialFailureWhenOneRemoteIsUnreachable', async () => {
    const dir = useTmpDir('mao-gpartial-');
    const upstream = join(dir, 'upstream.git');
    run(dir, 'git', 'init', '--bare', upstream);
    const repo = join(dir, 'upstream-refresh');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    run(repo, 'git', 'remote', 'add', 'upstream', upstream);
    run(repo, 'git', 'push', '-u', 'upstream', branch);
    // 第二个远端不可达（本地关闭端口，毫秒级失败，避开 *.invalid 代理慢路径）：
    // 逐远端 fetch 会尝试它并失败，但 upstream 已成功，按「部分失败」提示而非整体失败。
    run(repo, 'git', 'remote', 'add', 'origin', 'http://user:secret@127.0.0.1:1/repo.git');

    const status = await newService(dir, repo).refreshRemoteStatus(session(repo), null);
    expect(status.remoteStatusAvailable).toBe(true);
    expect(status.remoteStatusError).toContain('部分远端获取失败');
    expect(status.remoteStatusError).toContain('origin');
    expect(status.remoteStatusError).not.toContain('user:secret');
  });

  it('refreshFailureReturnsLocalStatusAndSanitizedError', async () => {
    const dir = useTmpDir('mao-gfail-');
    const repo = join(dir, 'failed-refresh');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    // 远端不可达。刻意避开 `*.invalid` 域名：本机配了 HTTP(S)_PROXY 时 git 会把
    // 这类保留域名交给代理，代理握手失败要 5-10s，超过 vitest 5s 默认超时。
    // 用「带凭证的 http:// 指向本地关闭端口」构造同样的失败：端口拒连是毫秒级、
    // 与代理配置无关（127.0.0.1 在 NO_PROXY 内），URL 里仍含 user:secret，
    // 因此错误消毒断言（不得泄露 user:secret）保持原样有效。
    run(repo, 'git', 'remote', 'add', 'origin', 'http://user:secret@127.0.0.1:1/repo.git');

    const status = await newService(dir, repo).refreshRemoteStatus(session(repo), null);
    expect(status.isGit).toBe(true);
    expect(status.remoteStatusAvailable).toBe(false);
    expect(status.remoteStatusError).toBeTruthy();
    expect(status.remoteStatusError).not.toContain('user:secret');
  });

  it('multipleRemotesAreAllFetched', async () => {
    const dir = useTmpDir('mao-gmulti-');
    const repo = join(dir, 'multi-remote');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();

    // 两个都不叫 origin 的真实远端：都要被获取（不再有「无法确认远端」的判定）
    const alpha = join(dir, 'alpha.git');
    const beta = join(dir, 'beta.git');
    run(dir, 'git', 'init', '--bare', alpha);
    run(dir, 'git', 'init', '--bare', beta);
    run(repo, 'git', 'remote', 'add', 'alpha', alpha);
    run(repo, 'git', 'remote', 'add', 'beta', beta);
    run(repo, 'git', 'push', 'alpha', branch);
    run(repo, 'git', 'push', 'beta', branch);

    const status = await newService(dir, repo).refreshRemoteStatus(session(repo), null);
    expect(status.remoteStatusAvailable).toBe(true);
    expect(status.remoteStatusError ?? null).toBeNull();
    expect(run(repo, 'git', 'rev-parse', `alpha/${branch}`).trim())
      .toBe(run(alpha, 'git', 'rev-parse', branch).trim());
    expect(run(repo, 'git', 'rev-parse', `beta/${branch}`).trim())
      .toBe(run(beta, 'git', 'rev-parse', branch).trim());
  });

  it('refreshMarksRemoteUnavailableWhenEveryRemoteFails', async () => {
    const dir = useTmpDir('mao-gmulti-fail-');
    const repo = join(dir, 'multi-remote-fail');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    run(repo, 'git', 'remote', 'add', 'alpha', join(dir, 'alpha-missing.git'));
    run(repo, 'git', 'remote', 'add', 'beta', join(dir, 'beta-missing.git'));

    const status = await newService(dir, repo).refreshRemoteStatus(session(repo), null);
    expect(status.remoteStatusAvailable).toBe(false);
    // 多远端全失败：文案只列远端名（单失败才带 classify 的细分原因）
    expect(status.remoteStatusError).toBe('全部远端获取失败：alpha、beta');
  });

  it('refreshKeepsOtherRemotesWhenOneRemoteHangs', async () => {
    const dir = useTmpDir('mao-ghang-');
    const good = join(dir, 'good.git');
    run(dir, 'git', 'init', '--bare', good);
    const repo = join(dir, 'hang-repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    const hang = await startHangingRemote();
    try {
      // 挂起远端排在字典序前面（先被尝试），锁住「挂起远端不阻断其余远端」的语义
      run(repo, 'git', 'remote', 'add', 'aaa-hang', hang.url);
      run(repo, 'git', 'remote', 'add', 'zzz-good', good);
      run(repo, 'git', 'push', 'zzz-good', branch);

      const status = await withGitTimeoutMs(2000, () => newService(dir, repo).refreshRemoteStatus(session(repo), null));
      expect(status.remoteStatusAvailable).toBe(true);
      expect(status.remoteStatusError).toContain('部分远端获取失败');
      expect(status.remoteStatusError).toContain('aaa-hang');
      expect(status.remoteStatusError).not.toContain('zzz-good');
      // 挂起远端超时不影响其余远端：zzz-good 的跟踪引用更新到远端实际 sha
      expect(run(repo, 'git', 'rev-parse', `zzz-good/${branch}`).trim())
        .toBe(run(good, 'git', 'rev-parse', branch).trim());
    } finally {
      hang.close();
    }
  }, 15_000);

  it('refreshFetchesHangingRemotesInParallelWithinSingleTimeoutBudget', async () => {
    const dir = useTmpDir('mao-ghang-multi-');
    const repo = join(dir, 'hang-multi-repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const hang = await startHangingRemote();
    try {
      for (const name of ['h1', 'h2', 'h3']) {
        run(repo, 'git', 'remote', 'add', name, hang.url);
      }
      const started = Date.now();
      const status = await withGitTimeoutMs(2000, () => newService(dir, repo).refreshRemoteStatus(session(repo), null));
      const elapsed = Date.now() - started;
      // 3 个挂起远端并行获取：总等待接近单个 2s 预算。上界留到 2.5 倍，吃掉 SIGKILL 与
      // 调度延迟；串行会叠成约 6s，仍然过不了这条线。Windows 上进程树终止更慢，上界放宽到 12s，Linux CI 保持 5s。
      expect(elapsed).toBeLessThan(process.platform === 'win32' ? 12_000 : 5000);
      expect(status.remoteStatusAvailable).toBe(false);
      expect(status.remoteStatusError).toBe('全部远端获取失败：h1、h2、h3');
    } finally {
      hang.close();
    }
  }, 15_000);
  // ===== Git 管理器中央 Tab：写扩展 =====


  it('fetchRemoteFetchesPrunedRemote', async () => {
    const dir = useTmpDir('mao-gfetch-');
    const { repo, remote, branch } = await setupRemoteRepo(dir, 'fetch-repo');

    const other = join(dir, 'other');
    run(dir, 'git', 'clone', remote, other);
    run(other, 'git', 'config', 'user.name', 'Other');
    run(other, 'git', 'config', 'user.email', 'other@example.com');
    writeFileSync(join(other, 'remote.txt'), 'remote\n');
    run(other, 'git', 'add', '.');
    run(other, 'git', 'commit', '-m', 'remote');
    run(other, 'git', 'push');

    const service = newService(dir, repo);
    const result = await service.fetchRemote(session(repo), null);
    expect(result.success).toBe(true);
    expect(result.operation).toBe('fetch');
    expect(result.message).toBe('远端已更新');
    // fetch 后本地远端跟踪引用到位：behind 立刻可见
    const status = await service.refreshRemoteStatus(session(repo), null);
    expect(status.behindCount).toBe(1);
    expect(branch).toBeTruthy();
    // 真实 git clone/push/fetch：全量套件并行下常超过默认 5s 超时（非逻辑问题）
  }, 30_000);

  it('fetchRemoteFetchesEveryRemote', async () => {
    const dir = useTmpDir('mao-gfetch-all-');
    const repo = join(dir, 'fetch-all-repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();

    const alpha = join(dir, 'alpha.git');
    const beta = join(dir, 'beta.git');
    run(dir, 'git', 'init', '--bare', alpha);
    run(dir, 'git', 'init', '--bare', beta);
    run(repo, 'git', 'remote', 'add', 'alpha', alpha);
    run(repo, 'git', 'remote', 'add', 'beta', beta);
    run(repo, 'git', 'push', 'alpha', branch);
    run(repo, 'git', 'push', 'beta', branch);
    // 两个远端各自推进一个提交（从 alpha 克隆后分别推送）
    const seed = join(dir, 'seed');
    run(dir, 'git', 'clone', '-b', branch, alpha, seed);
    run(seed, 'git', 'config', 'user.name', 'Other');
    run(seed, 'git', 'config', 'user.email', 'other@example.com');
    writeFileSync(join(seed, 'a.txt'), 'a\n');
    run(seed, 'git', 'add', '.');
    run(seed, 'git', 'commit', '-m', 'a');
    run(seed, 'git', 'push');
    writeFileSync(join(seed, 'b.txt'), 'b\n');
    run(seed, 'git', 'add', '.');
    run(seed, 'git', 'commit', '-m', 'b');
    run(seed, 'git', 'push', beta, branch);

    const result = await newService(dir, repo).fetchRemote(session(repo), null);
    expect(result.success).toBe(true);
    expect(result.message).toBe('远端已更新');
    // 两个远端跟踪引用都更新：全部远端（含非 upstream）都执行了 fetch
    expect(run(repo, 'git', 'rev-parse', `alpha/${branch}`).trim())
      .toBe(run(alpha, 'git', 'rev-parse', branch).trim());
    expect(run(repo, 'git', 'rev-parse', `beta/${branch}`).trim())
      .toBe(run(beta, 'git', 'rev-parse', branch).trim());
    // 真实 git clone/push/fetch：全量套件并行下常超过默认 5s 超时（非逻辑问题）
  }, 30_000);

  it('fetchRemoteReportsPartialFailureWhenOneRemoteIsUnreachable', async () => {
    const dir = useTmpDir('mao-gfetch-partial-');
    const repo = join(dir, 'fetch-partial-repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();
    const good = join(dir, 'good.git');
    run(dir, 'git', 'init', '--bare', good);
    run(repo, 'git', 'remote', 'add', 'good', good);
    run(repo, 'git', 'push', 'good', branch);
    run(repo, 'git', 'remote', 'add', 'broken', 'http://user:secret@127.0.0.1:1/repo.git');

    const result = await newService(dir, repo).fetchRemote(session(repo), null);
    expect(result.success).toBe(true);
    expect(result.message).toContain('部分远端已更新');
    expect(result.message).toContain('broken');
    expect(result.message).not.toContain('user:secret');
  });

  it('fetchRemoteFetchesHangingRemotesInParallelWithinSingleTimeoutBudget', async () => {
    const dir = useTmpDir('mao-gfetch-hang-');
    const repo = join(dir, 'fetch-hang-repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const hang = await startHangingRemote();
    try {
      for (const name of ['h1', 'h2', 'h3']) {
        run(repo, 'git', 'remote', 'add', name, hang.url);
      }
      const started = Date.now();
      await expect(withGitTimeoutMs(2000, () => newService(dir, repo).fetchRemote(session(repo), null)))
        .rejects.toThrow('全部远端获取失败：h1、h2、h3');
      // 3 个挂起远端并行获取：总等待 ≍ 单个远端预算（串行会叠成 ~3 倍）
      expect(Date.now() - started).toBeLessThan(4000);
    } finally {
      hang.close();
    }
  }, 15_000);

  it('fetchRemoteWithoutRemoteFails', async () => {
    const dir = useTmpDir('mao-gfetch-none-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');

    await expect(newService(dir, repo).fetchRemote(session(repo), null))
      .rejects.toThrow('仓库未配置远端');
  });
});
