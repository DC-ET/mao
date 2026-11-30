import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { ActivityService } from '../session/activity.service.js';
import type { GitTokenResolver, Session } from '../session/types.js';
import { GitCommitMessageService, MAX_DIFF_BYTES } from './git-commit-message.service.js';
import { discardDigest, GitWriteOperationService, normalizeDiscardPaths, resolveSwitchTarget } from './git-write-operation.service.js';
import { BusinessException } from '../common/business-exception.js';
import { WorkspaceGitService } from './workspace-git.service.js';

function gitAvailable(): boolean {
  const r = spawnSync('git', ['--version']);
  return r.status === 0;
}

function run(cwd: string, ...command: string[]): string {
  const r = spawnSync(command[0], command.slice(1), { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`Command failed: ${command.join(' ')}\n${r.stdout}${r.stderr}`);
  }
  return r.stdout;
}

function session(repo: string): Session {
  return { id: 1, userId: 1, workspace: repo };
}

function newService(dir: string, repo: string): GitWriteOperationService {
  const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'refresh-sandbox')));
  const credentials: GitTokenResolver = { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) };
  return new GitWriteOperationService(
    workspace,
    { generate: vi.fn() } as unknown as GitCommitMessageService,
    credentials,
    {} as RuntimeDataResolver,
    { record: vi.fn() } as unknown as ActivityService,
  );
}

/** 启动一个「接受连接但永不响应」的本地 HTTP 服务，模拟挂起远端。 */
function startHangingRemote(): Promise<{ url: string; close: () => void }> {
  return new Promise((resolveP) => {
    const sockets = new Set<Socket>();
    const server = createServer(() => {
      // 永不响应：请求一直挂起，直到 git 子进程被超时杀掉
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address != null ? address.port : 0;
      resolveP({
        url: `http://127.0.0.1:${port}/repo.git`,
        close: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
}

/** 回调执行期间用 MAO_TEST_GIT_TIMEOUT_MS 缩短 git 子进程超时，避免挂起用例等满 60s。 */
async function withGitTimeoutMs<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.MAO_TEST_GIT_TIMEOUT_MS;
  process.env.MAO_TEST_GIT_TIMEOUT_MS = String(ms);
  try {
    return await fn();
  } finally {
    if (previous == null) delete process.env.MAO_TEST_GIT_TIMEOUT_MS;
    else process.env.MAO_TEST_GIT_TIMEOUT_MS = previous;
  }
}

const describeGit = gitAvailable() ? describe : describe.skip;

describeGit('GitWriteOperationService git', () => {
  it('commitInputFiltersSensitiveAndBinaryAndFairlyTruncates', async () => {
    const dir = useTmpDir('mao-gwrite-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    writeFileSync(join(repo, 'a.txt'), 'a'.repeat(150_000));
    writeFileSync(join(repo, 'b.txt'), 'b'.repeat(150_000));
    writeFileSync(join(repo, '.env'), 'SECRET=value');
    writeFileSync(join(repo, 'image.bin'), Buffer.from([0, 1, 2]));

    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );
    const input = await service.buildCommitInput(repo, await workspace.changedFiles(repo));
    expect(input.files).toHaveLength(4);
    expect(input.diffBytes).toBeLessThanOrEqual(MAX_DIFF_BYTES);
    expect(input.truncated).toBe(true);
    expect(input.files.find((f) => f.path === 'a.txt')?.diff).toBeTruthy();
    expect(input.files.find((f) => f.path === 'b.txt')?.diff).toBeTruthy();
    expect(input.files.find((f) => f.path === '.env')?.diff).toBeUndefined();
    expect(input.files.find((f) => f.path === 'image.bin')?.diff).toBeUndefined();
  });

  it('renamedSensitivePathNeverIncludesDiff', async () => {
    const dir = useTmpDir('mao-grename-');
    const repo = join(dir, 'renamed');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, '.env'), 'SECRET=never-upload\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    run(repo, 'git', 'mv', '.env', 'config.txt');

    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'rename-sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );
    const input = await service.buildCommitInput(repo, await workspace.changedFiles(repo));
    const renamed = input.files[0];
    expect(renamed.path).toBe('config.txt');
    expect(renamed.sensitive).toBe(true);
    expect(renamed.diff).toBeUndefined();
  });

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
      // 调度延迟；串行会叠成约 6s，仍然过不了这条线。
      expect(elapsed).toBeLessThan(5000);
      expect(status.remoteStatusAvailable).toBe(false);
      expect(status.remoteStatusError).toBe('全部远端获取失败：h1、h2、h3');
    } finally {
      hang.close();
    }
  }, 15_000);

  it('commits local changes and records local activity', async () => {
    const dir = useTmpDir('mao-gcommit-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    writeFileSync(join(repo, 'base.txt'), 'changed\n');
    const activity = { record: vi.fn() };
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate: vi.fn(async () => ({ message: 'update base', title: 'update' })) } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      activity as unknown as ActivityService,
    );
    const result = await service.commit(session(repo), null);
    expect(result.success).toBe(true);
    expect(result.commitTitle).toBe('update');
    await service.recordLocalActivity(session(repo), {
      operation: 'commit', success: true, repoPath: repo, branch: 'main', commitHash: 'abc', commitTitle: 't',
    });
    expect(activity.record).toHaveBeenCalled();
    await expect(service.recordLocalActivity(session(repo), { operation: 'noop', success: true })).rejects.toThrow();
  });

  // ===== 两步提交（中央 Tab）：传入消息直接提交 + 只生成不提交 =====

  async function setupChangedRepo(dir: string): Promise<string> {
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    writeFileSync(join(repo, 'base.txt'), 'changed\n');
    return repo;
  }

  it('commitsWithProvidedMessageSkippingGeneration', async () => {
    const dir = useTmpDir('mao-gcommitmsg-');
    const repo = await setupChangedRepo(dir);
    const generate = vi.fn(async () => ({ message: 'feat: llm\n\n- llm body', title: 'feat: llm' }));
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    // 用户自由格式的消息（非 Conventional Commits、多段正文）原样落库，不走 LLM
    const message = 'wip 随手一改\n\n第二段：补充说明';
    const result = await service.commit(session(repo), null, message);
    expect(result.success).toBe(true);
    expect(result.commitTitle).toBe('wip 随手一改');
    expect(generate).not.toHaveBeenCalled();
    // 单个 -m 传入：git 不会用空行拼接改写原文
    expect(run(repo, 'git', 'log', '-1', '--pretty=%B').trim()).toBe(message);
  });

  it('rejectsBlankProvidedCommitMessage', async () => {
    const dir = useTmpDir('mao-gcommitblank-');
    const repo = await setupChangedRepo(dir);
    const headBefore = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const service = new GitWriteOperationService(
      new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))),
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    await expect(service.commit(session(repo), null, '   ')).rejects.toThrow('提交信息不能为空');
    // 校验不过不产生提交
    expect(run(repo, 'git', 'rev-parse', 'HEAD').trim()).toBe(headBefore);
  });

  it('generateCommitMessageGeneratesWithoutCommitting', async () => {
    const dir = useTmpDir('mao-ggen-');
    const repo = await setupChangedRepo(dir);
    const headBefore = run(repo, 'git', 'rev-parse', 'HEAD').trim();
    const generate = vi.fn(async () => ({ message: 'docs: 改文档\n\n- 更新 base.txt', title: 'docs: 改文档' }));
    const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
    const service = new GitWriteOperationService(
      workspace,
      { generate } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    const generated = await service.generateCommitMessage(session(repo), null);
    expect(generated.title).toBe('docs: 改文档');
    expect(generated.message).toBe('docs: 改文档\n\n- 更新 base.txt');
    expect(generate).toHaveBeenCalled();
    // 不落提交、变更仍在（等用户在输入框确认后再提交）
    expect(run(repo, 'git', 'rev-parse', 'HEAD').trim()).toBe(headBefore);
    expect((await workspace.changedFiles(repo)).size).toBe(1);
  });

  it('generateCommitMessageWithoutChangesFails', async () => {
    const dir = useTmpDir('mao-ggenempty-');
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    run(repo, 'git', 'init');
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    run(repo, 'git', 'config', 'user.name', 'Test');
    run(repo, 'git', 'config', 'user.email', 'a@b.c');
    writeFileSync(join(repo, 'base.txt'), 'base\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-m', 'init');
    const service = new GitWriteOperationService(
      new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))),
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      { record: vi.fn() } as unknown as ActivityService,
    );

    await expect(service.generateCommitMessage(session(repo), null)).rejects.toThrow('没有待提交的变更');
  });

  // ===== Git 管理器中央 Tab：写扩展 =====

  async function setupRemoteRepo(dir: string, name: string): Promise<{ repo: string; remote: string; branch: string }> {
    const remote = join(dir, `${name}.git`);
    run(dir, 'git', 'init', '--bare', remote);
    const repo = join(dir, name);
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
    return { repo, remote, branch };
  }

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

describeGit('GitWriteOperationService discard', () => {
  function initRepo(prefix: string): { dir: string; repo: string } {
    const dir = useTmpDir(prefix);
    mkdirSync(join(dir, 'repo'));
    const repo = realpathSync(join(dir, 'repo'));
    run(repo, 'git', 'init', '-q');
    run(repo, 'git', 'config', 'user.email', 'test@example.com');
    run(repo, 'git', 'config', 'user.name', 'Test');
    // Windows 全局 core.autocrlf=true 时：git diff 往 stderr 吐 CRLF warning，被 service
    // run() 的 stdout+stderr 合并输出误判成「存在冲突」；restore 也会把 LF 写成 CRLF。
    // 测试仓库统一关掉，与 Linux CI 口径一致。
    run(repo, 'git', 'config', 'core.autocrlf', 'false');
    writeFileSync(join(repo, 'a.txt'), 'a\n');
    writeFileSync(join(repo, 'b.txt'), 'b\n');
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-q', '-m', 'init');
    return { dir, repo };
  }

  async function digestOf(dir: string, repo: string): Promise<string> {
    const files = await new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))).changedFiles(repo);
    return discardDigest(files.keys());
  }

  it('discards one modified file and keeps untracked neighbours', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-one-');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    writeFileSync(join(repo, 'new.txt'), 'new\n');
    const result = await newService(dir, repo).discard(session(repo), null, ['a.txt']);
    expect(result.success).toBe(true);
    expect(result.message).toBe('已撤销 a.txt 的改动');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(join(repo, 'new.txt'))).toBe(true);
  });

  it('discards everything but keeps ignored files and prunes emptied untracked dirs', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-all-');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    rmSync(join(repo, 'b.txt'));
    mkdirSync(join(repo, 'x/y'), { recursive: true });
    writeFileSync(join(repo, 'x/y/new.png'), Buffer.from([0, 1, 2]));
    mkdirSync(join(repo, 'keep'), { recursive: true });
    writeFileSync(join(repo, 'keep/new.txt'), 'n\n');
    writeFileSync(join(repo, 'keep/ignored.log'), 'log\n');
    writeFileSync(join(repo, 'ignored.log'), 'log\n');
    const result = await newService(dir, repo).discard(session(repo), null, null, await digestOf(dir, repo));
    expect(result.message).toBe('已撤销全部未提交改动');
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('a\n');
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b\n');
    expect(existsSync(join(repo, 'x'))).toBe(false);
    expect(existsSync(join(repo, 'keep/new.txt'))).toBe(false);
    expect(existsSync(join(repo, 'keep/ignored.log'))).toBe(true);
    expect(existsSync(join(repo, 'ignored.log'))).toBe(true);
    expect(run(repo, 'git', 'status', '--porcelain')).toBe('');
  });

  it('rejects discard-all when the change set moved after confirmation, or without digest', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-digest-');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    const digest = await digestOf(dir, repo);
    writeFileSync(join(repo, 'late.txt'), 'agent wrote this\n');
    const service = newService(dir, repo);
    await expect(service.discard(session(repo), null, null, digest)).rejects.toThrow('改动已变化');
    await expect(service.discard(session(repo), null, null)).rejects.toThrow('缺少改动确认摘要');
    expect(existsSync(join(repo, 'late.txt'))).toBe(true);
    expect(readFileSync(join(repo, 'a.txt'), 'utf8')).toBe('changed\n');
  });

  it('removes staged new files (binary too) and undoes renames', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-staged-');
    writeFileSync(join(repo, 'bin.dat'), Buffer.from([0, 255, 0, 1]));
    mkdirSync(join(repo, 'moved'));
    run(repo, 'git', 'mv', 'b.txt', 'moved/b2.txt');
    run(repo, 'git', 'add', 'bin.dat');
    const service = newService(dir, repo);
    const result = await service.discard(session(repo), null, ['bin.dat', 'moved/b2.txt']);
    expect(result.message).toBe('已撤销 2 个文件的改动');
    expect(existsSync(join(repo, 'bin.dat'))).toBe(false);
    expect(existsSync(join(repo, 'moved'))).toBe(false);
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b\n');
    expect(run(repo, 'git', 'status', '--porcelain')).toBe('');
  });

  it('rejects traversal, empty lists and paths outside the change set', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-path-');
    writeFileSync(join(dir, 'outside.txt'), 'keep\n');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    const service = newService(dir, repo);
    await expect(service.discard(session(repo), null, ['../outside.txt'])).rejects.toThrow('撤销路径无效');
    await expect(service.discard(session(repo), null, ['/etc/passwd'])).rejects.toThrow('撤销路径无效');
    await expect(service.discard(session(repo), null, [])).rejects.toThrow('未指定要撤销的文件');
    await expect(service.discard(session(repo), null, ['b.txt'])).rejects.toThrow('不在当前改动中');
    expect(existsSync(join(dir, 'outside.txt'))).toBe(true);
    expect(readFileSync(join(repo, 'b.txt'), 'utf8')).toBe('b\n');
  });

  it('unlinks an untracked symlink without touching its target outside the repo', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-link-');
    writeFileSync(join(dir, 'target.txt'), 'outside\n');
    symlinkSync(join(dir, 'target.txt'), join(repo, 'link.txt'));
    await newService(dir, repo).discard(session(repo), null, ['link.txt']);
    expect(existsSync(join(repo, 'link.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'target.txt'), 'utf8')).toBe('outside\n');
  });

  it('refuses while a merge conflict is in progress and keeps MERGE_HEAD', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-merge-');
    run(repo, 'git', 'checkout', '-q', '-b', 'other');
    writeFileSync(join(repo, 'a.txt'), 'other\n');
    run(repo, 'git', 'commit', '-q', '-am', 'other');
    run(repo, 'git', 'checkout', '-q', '-');
    writeFileSync(join(repo, 'a.txt'), 'main\n');
    run(repo, 'git', 'commit', '-q', '-am', 'main');
    spawnSync('git', ['merge', 'other'], { cwd: repo });
    await expect(newService(dir, repo).discard(session(repo), null, ['a.txt'])).rejects.toThrow('进行中的合并');
    expect(spawnSync('git', ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd: repo }).status).toBe(0);
  }, 15_000);

  it('refuses stash-pop conflicts that leave no MERGE_HEAD, keeping the conflict and the stash', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-stash-');
    writeFileSync(join(repo, 'a.txt'), 'stashed\n');
    run(repo, 'git', 'stash', '-q');
    writeFileSync(join(repo, 'a.txt'), 'head\n');
    run(repo, 'git', 'commit', '-q', '-am', 'head');
    spawnSync('git', ['stash', 'pop'], { cwd: repo });
    await expect(newService(dir, repo).discard(session(repo), null, ['a.txt'])).rejects.toThrow('未解决的冲突');
    expect(run(repo, 'git', 'status', '--porcelain')).toContain('UU a.txt');
    expect(run(repo, 'git', 'stash', 'list')).not.toBe('');
  });

  it('skips untracked nested repositories and submodules instead of deleting them', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-nested-');
    const nested = join(repo, 'nested');
    mkdirSync(nested);
    run(nested, 'git', 'init', '-q');
    writeFileSync(join(nested, 'x.txt'), 'x\n');
    run(nested, 'git', '-c', 'user.email=t@e', '-c', 'user.name=t', 'add', '.');
    run(nested, 'git', '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '-m', 'n');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    const service = newService(dir, repo);
    await expect(service.discard(session(repo), null, ['nested/'])).rejects.toThrow('嵌套仓库或子模块不支持撤销');
    const result = await service.discard(session(repo), null, null, await digestOf(dir, repo));
    expect(result.message).toBe('已撤销 a.txt 的改动，跳过 1 项（嵌套仓库或子模块，需手动处理）');
    expect(existsSync(join(nested, '.git'))).toBe(true);
    expect(existsSync(join(nested, 'x.txt'))).toBe(true);

    run(repo, 'git', '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', nested, 'sm');
    run(repo, 'git', 'commit', '-q', '-m', 'sm');
    const smDir = join(repo, 'sm');
    writeFileSync(join(smDir, 'y.txt'), 'y\n');
    run(smDir, 'git', 'add', '.');
    run(smDir, 'git', '-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '-m', 'y');
    await expect(service.discard(session(repo), null, ['sm'])).rejects.toThrow('嵌套仓库或子模块不支持撤销');
    expect(existsSync(join(smDir, 'y.txt'))).toBe(true);
  }, 30_000);

  it('restores more than one git batch of modified files', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-batch-');
    const names = Array.from({ length: 230 }, (_, i) => `f${i}.txt`);
    for (const name of names) writeFileSync(join(repo, name), 'orig\n');
    run(repo, 'git', 'add', '.');
    run(repo, 'git', 'commit', '-q', '-m', 'many');
    for (const name of names) writeFileSync(join(repo, name), 'changed\n');
    const result = await newService(dir, repo).discard(session(repo), null, names);
    expect(result.message).toBe('已撤销 230 个文件的改动');
    expect(run(repo, 'git', 'status', '--porcelain')).toBe('');
  }, 30_000);

  it('removes untracked files in a repo without any commit', async () => {
    const dir = useTmpDir('mao-gdiscard-empty-');
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    run(repo, 'git', 'init', '-q');
    writeFileSync(join(repo, 'n.txt'), 'n\n');
    const result = await newService(dir, repo).discard(session(repo), null, ['n.txt']);
    expect(result.success).toBe(true);
    expect(existsSync(join(repo, 'n.txt'))).toBe(false);
  });

  it('records GIT_DISCARD activity for success and failure', async () => {
    const { dir, repo } = initRepo('mao-gdiscard-activity-');
    writeFileSync(join(repo, 'a.txt'), 'changed\n');
    const activity = { record: vi.fn() };
    const service = new GitWriteOperationService(
      new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox'))),
      { generate: vi.fn() } as unknown as GitCommitMessageService,
      { resolveForSession: vi.fn(async () => ({})), resolveForAgent: vi.fn(async () => ({})) },
      {} as RuntimeDataResolver,
      activity as unknown as ActivityService,
    );
    await service.discard(session(repo), null, ['a.txt']);
    await expect(service.discard(session(repo), null, ['a.txt'])).rejects.toThrow('没有可撤销的改动');
    expect(activity.record.mock.calls.map((c) => [c[1], c[5]])).toEqual([['GIT_DISCARD', 'SUCCESS'], ['GIT_DISCARD', 'ERROR']]);
  });
});

describe('discardDigest', () => {
  it('matches the shared vector used by desktop utils/git-manager and Electron', () => {
    expect(discardDigest(['src/b.ts', 'a.txt', '中文.png'])).toBe('b725ad5be7af285c2495ae3c1689c6e2bd2cdd13c515da0c48dcc1a609d24061');
  });
});

describe('normalizeDiscardPaths', () => {
  it('normalizes separators and leading ./, dedupes, keeps directory-entry slash', () => {
    expect(normalizeDiscardPaths(['./a\\b.txt', 'a/b.txt', 'nested/'])).toEqual(['a/b.txt', 'nested/']);
    expect(normalizeDiscardPaths(null)).toBeNull();
    expect(normalizeDiscardPaths(undefined)).toBeNull();
  });

  it('rejects unsafe shapes and oversize lists', () => {
    for (const bad of ['', '.', 'a/../b', 'a//b', 'C:/x', 'a\nb', 'a\0b', '/abs']) {
      expect(() => normalizeDiscardPaths([bad]), bad).toThrow('撤销路径无效');
    }
    expect(() => normalizeDiscardPaths('a.txt')).toThrow('撤销路径无效');
    expect(() => normalizeDiscardPaths(Array.from({ length: 1001 }, (_, i) => `f${i}`))).toThrow('一次最多撤销 1000 个文件');
  });
});
