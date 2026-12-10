import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Socket } from 'node:net';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { useTmpDir, useTmpDirOutsideRepo } from './tmp-dir.js';
import { BusinessException } from '../common/business-exception.js';
import { PathSandbox } from '../harness/safety/path-sandbox.js';
import type { RuntimeDataResolver } from '../harness/runtime/runtime-data-resolver.js';
import type { ActivityService } from '../session/activity.service.js';
import type { GitTokenResolver, Session } from '../session/types.js';
import type { GitCommitMessageService } from '../file/git-commit-message.service.js';
import { GitWriteOperationService } from '../file/git-write-operation.service.js';
import { WorkspaceGitService } from '../file/workspace-git.service.js';

/** 真实 git 子进程夹具：git 不可用的环境整体跳过依赖它的用例。 */
export function gitAvailable(): boolean {
  const r = spawnSync('git', ['--version']);
  return r.status === 0;
}

export function run(cwd: string, ...command: string[]): string {
  const r = spawnSync(command[0], command.slice(1), { cwd, encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`Command failed: ${command.join(' ')}\n${r.stdout}${r.stderr}`);
  }
  return r.stdout;
}

export function session(repo: string): Session {
  return { id: 1, userId: 1, workspace: repo };
}

/** 组装 GitWriteOperationService；generate / activity 可按用例替换。 */
export function newService(
  dir: string,
  repo: string,
  overrides: { generate?: unknown; activity?: unknown } = {},
): GitWriteOperationService {
  const workspace = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox')));
  const credentials: GitTokenResolver = {
    resolveForSession: vi.fn(async () => ({})),
    resolveForAgent: vi.fn(async () => ({})),
  };
  return new GitWriteOperationService(
    workspace,
    (overrides.generate ?? { generate: vi.fn() }) as GitCommitMessageService,
    credentials,
    {} as RuntimeDataResolver,
    (overrides.activity ?? { record: vi.fn() }) as unknown as ActivityService,
  );
}

/** 启动一个「接受连接但永不响应」的本地 HTTP 服务，模拟挂起远端。 */
export function startHangingRemote(): Promise<{ url: string; close: () => void }> {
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
        url: `http://127.0.0.1:${port}/hang.git`,
        close: () => {
          for (const socket of sockets) socket.destroy();
          server.close();
        },
      });
    });
  });
}

/** 回调执行期间用 MAO_TEST_GIT_TIMEOUT_MS 缩短 git 子进程超时，避免挂起用例等满 60s。 */
export async function withGitTimeoutMs<T>(ms: number, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.MAO_TEST_GIT_TIMEOUT_MS;
  process.env.MAO_TEST_GIT_TIMEOUT_MS = String(ms);
  try {
    return await fn();
  } finally {
    if (previous == null) delete process.env.MAO_TEST_GIT_TIMEOUT_MS;
    else process.env.MAO_TEST_GIT_TIMEOUT_MS = previous;
  }
}

/** 已提交初始内容、再改一处 base.txt 的仓库（两步提交用例）。 */
export function setupChangedRepo(dir: string): string {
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

/** 建裸远端 + 本地仓库并推好 upstream（fetch / switch / stash 用例）。 */
export function setupRemoteRepo(dir: string, name: string): { repo: string; remote: string; branch: string } {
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

/** discard 用例仓库：a.txt / b.txt / .gitignore 已提交，路径已 realpath。 */
export function initDiscardRepo(prefix: string): { dir: string; repo: string } {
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

/** WorkspaceGitService 只读用例仓库：初始 README 提交，分支名归一为 main。 */
export async function setupWorkspaceRepo(): Promise<{
  dir: string;
  service: WorkspaceGitService;
  repo: string;
  branch: string;
}> {
  // 夹具必须在仓库外：这些用例断言「目录不是 git 仓库」，落仓库内会向上发现 .git
  const dir = useTmpDirOutsideRepo('mao-git-');
  const service = new WorkspaceGitService(new PathSandbox(join(dir, 'sandbox-root')));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  run(repo, 'git', 'init');
  run(repo, 'git', 'config', 'user.email', 'test@example.com');
  run(repo, 'git', 'config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  run(repo, 'git', 'add', 'README.md');
  run(repo, 'git', 'commit', '-m', 'init');
  let branch = run(repo, 'git', 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  if (branch === 'HEAD') {
    run(repo, 'git', 'checkout', '-b', 'main');
    branch = 'main';
  }
  return { dir, service, repo, branch };
}

/** 写文件 + add + commit（可注入 GIT_*_DATE），返回新提交 hash。 */
export function commitFile(repo: string, name: string, message: string, env?: Record<string, string>): string {
  writeFileSync(join(repo, name), `${name}\n`);
  run(repo, 'git', 'add', name);
  const r = spawnSync('git', ['commit', '-m', message], { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } });
  if (r.status !== 0) throw new Error(`${r.stdout}${r.stderr}`);
  return run(repo, 'git', 'rev-parse', 'HEAD').trim();
}

/** 断言 promise 以 BusinessException 拒绝且 message 含指定片段（错误文案是契约的一部分）。 */
export async function expectBusinessError(promise: Promise<unknown>, fragment: string): Promise<void> {
  const error = await promise.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(BusinessException);
  expect((error as BusinessException).message).toContain(fragment);
}
