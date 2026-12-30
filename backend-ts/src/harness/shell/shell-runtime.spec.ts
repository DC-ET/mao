import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../../testing/tmp-dir.js';
import { PathSandbox } from '../safety/path-sandbox.js';
import { RuntimeDataResolver } from '../runtime/runtime-data-resolver.js';
import { OutputManager, ShellSessionManager } from './shell-session-manager.js';

describe('ShellSessionManager', () => {
  it('shellSessionManagerCreatesListsAndClosesRealShellSessions', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(11, 'sh-test', 7, dir, { 'git.example.com': 'tok' });
    expect(session.sessionId).toBe('sh-test');
    expect(session.isAlive()).toBe(true);
    expect(session.process.pid).toBeGreaterThan(0);
    expect(manager.getSession('sh-test')).toBe(session);
    expect(manager.listByConversation(11)).toContain(session);
    expect(manager.getActiveSessionCount()).toBe(1);
    const same = manager.getOrCreate(11, 'sh-test', 7, dir, {});
    expect(same).toBe(session);
    manager.close('sh-test');
    expect(manager.getSession('sh-test')).toBeNull();
    expect(session.isAlive()).toBe(false);
  });

  it('serializes commands on a shared shell session', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir), RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(1, null, 1, dir);
    const releaseFirst = await session.acquireCommand();
    let secondAcquired = false;
    const second = session.acquireCommand().then((release) => { secondAcquired = true; release(); });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(secondAcquired).toBe(false);
    releaseFirst();
    await second;
    expect(secondAcquired).toBe(true);
    manager.close(session.sessionId);
  });

  it('ignores asynchronous pipe errors after closing a shell session', async () => {
    const dir = useTmpDir('mao-shell-');
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(11, 'sh-reset', 7, dir, {});

    manager.close('sh-reset');

    expect(() => session.process.stdin.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
    expect(() => session.process.stdout.emit('error', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }))).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')('injects GIT_TOKEN env vars and GIT_ASKPASS for user credentials', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(11, 'sh-git', 7, dir, { 'git.example.com': 'secret-token' });
    const output = new OutputManager();
    session.writeStdin('printf "%s\\n" "$GIT_TOKEN_git_example_com" "$GIT_ASKPASS" "$GIT_TERMINAL_PROMPT" "$GCM_INTERACTIVE" "$GIT_CONFIG_PARAMETERS"\necho __DONE__\n');
    const result = await output.readUntilMarker(session, '__DONE__', 5000);
    const lines = result.output.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    expect(lines[0]).toBe('secret-token');
    expect(lines[1]).toContain('git-askpass.sh');
    expect(lines[2]).toBe('0');
    expect(lines[3]).toBe('never');
    expect(lines[4]).toBe("'credential.helper'=''");
    manager.close('sh-git');
  });

  it('does not inherit GIT_TOKEN or credential secrets from process.env', async () => {
    const prevToken = process.env.GIT_TOKEN_git_ops_test;
    const prevSecret = process.env.APP_GIT_CREDENTIAL_SECRET;
    process.env.GIT_TOKEN_git_ops_test = 'leaked-from-ops';
    process.env.APP_GIT_CREDENTIAL_SECRET = 'leaked-secret';
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    try {
      const session = manager.getOrCreate(21, 'sh-no-leak', 7, dir, {});
      const output = new OutputManager();
      session.writeStdin('printf "%s\\n" "${GIT_TOKEN_git_ops_test:-}" "${APP_GIT_CREDENTIAL_SECRET:-}"\necho __DONE__\n');
      const result = await output.readUntilMarker(session, '__DONE__', 5000);
      const lines = result.output.split('\n').map((line) => line.trim()).filter((line) => line !== '');
      expect(lines[0] ?? '').toBe('');
      expect(lines[1] ?? '').toBe('');
      manager.close('sh-no-leak');
    } finally {
      if (prevToken === undefined) delete process.env.GIT_TOKEN_git_ops_test;
      else process.env.GIT_TOKEN_git_ops_test = prevToken;
      if (prevSecret === undefined) delete process.env.APP_GIT_CREDENTIAL_SECRET;
      else process.env.APP_GIT_CREDENTIAL_SECRET = prevSecret;
    }
  });

  it('refreshUserEnvironment clears leftover GIT_TOKEN keys from a previous identity', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(22, 'sh-refresh-git', 7, dir, { 'git.example.com': 'user-a-token' });
    // 模拟未登记进 userEnvironmentKeys 的残留（旧会话继承 process.env 的形态）
    session.writeStdin('export GIT_TOKEN_git_ops_test=leftover-token\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    manager.refreshUserEnvironment(session, 8, {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    const output = new OutputManager();
    session.writeStdin('printf "%s\\n" "${GIT_TOKEN_git_ops_test:-}" "${GIT_TOKEN_git_example_com:-}" "${GCM_INTERACTIVE:-}" "${GIT_CONFIG_PARAMETERS:-}" "${GIT_ASKPASS:-}"\necho __DONE__\n');
    const result = await output.readUntilMarker(session, '__DONE__', 5000);
    const lines = result.output.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    expect(lines[0] ?? '').toBe('');
    expect(lines[1] ?? '').toBe('');
    expect(lines[2] ?? '').toBe('');
    expect(lines[3] ?? '').toBe('');
    expect(lines[4] ?? '').toBe('');
    manager.close('sh-refresh-git');
  });

  it.skipIf(process.platform === 'win32')('captures stderr in the response and output file without persisting protocol markers', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(13, 'sh-stderr', 7, dir, {});
    const output = new OutputManager();

    session.writeStdin("printf 'validation failed\\n' >&2; false\necho __STDERR__ $?\n");
    const failed = await output.readUntilMarker(session, '__STDERR__', 5000);

    expect(failed.output).toBe('validation failed\n');
    expect(failed.exitCode).toBe(1);
    expect(readFileSync(session.outputFile, 'utf8')).toBe('validation failed\n');
    manager.close('sh-stderr');
  });

  it.skipIf(process.platform === 'win32')('captures the command exit code and keeps it out of the next read', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(13, 'sh-exit', 7, dir, {});
    const output = new OutputManager();

    session.writeStdin('bash -c "exit 3"\necho __M1__ $?\n');
    const failed = await output.readUntilMarker(session, '__M1__', 5000);
    expect(failed.completed).toBe(true);
    expect(failed.exitCode).toBe(3);

    session.writeStdin('echo second\necho __M2__ $?\n');
    const ok = await output.readUntilMarker(session, '__M2__', 5000);
    expect(ok.exitCode).toBe(0);
    // 上一条命令回显的退出码不能残留到下一次读取
    expect(ok.output.trim()).toBe('second');
    manager.close('sh-exit');
  });

  // 进程组语义与 msys pid 空间在 Windows 不可观测：Linux 部署语义
  it.skipIf(process.platform === 'win32')('kills the whole process group when a session closes', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(14, 'sh-tree', 7, dir, {});
    const output = new OutputManager();

    session.writeStdin('sleep 300 & echo $!\necho __M__ $?\n');
    const started = await output.readUntilMarker(session, '__M__', 5000);
    const childPid = Number(started.output.trim().split('\n').pop());
    expect(childPid).toBeGreaterThan(0);
    expect(() => process.kill(childPid, 0)).not.toThrow();

    manager.close('sh-tree');
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(() => process.kill(childPid, 0)).toThrow();
  });

  it.skipIf(process.platform === 'win32')('returns early on wait_for and keeps the rest of the output for the next read', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(15, 'sh-wait', 7, dir, {});
    const output = new OutputManager();

    const marker = '__WAIT__';
    session.beginCommand(marker, true);
    session.writeStdin(`printf 'Listening on 3000\\n'; sleep 1; printf 'done\\n'\necho ${marker} $?\n`);
    const early = await output.readUntilMarker(session, marker, 5000, /Listening on/);
    expect(early.completed).toBe(false);
    expect(early.matched).toBe('Listening on');
    expect(early.output).toContain('Listening on 3000');
    expect(session.pendingCommand?.marker).toBe(marker);

    const rest = await output.readUntilMarker(session, marker, 5000, /Listening on/);
    expect(rest.completed).toBe(true);
    expect(rest.exitCode).toBe(0);
    expect(rest.output).toContain('done');
    // 已交付过的部分不再重复返回，wait_for 也不会被它二次命中
    expect(rest.output).not.toContain('Listening on');
    expect(session.pendingCommand).toBeNull();
    // 提前放行不影响落盘的完整性
    expect(readFileSync(session.outputFile, 'utf8')).toBe('Listening on 3000\ndone\n');
    manager.close('sh-wait');
  });

  it.skipIf(process.platform === 'win32')('keeps buffering output while nobody reads so a resumed read still sees it', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(16, 'sh-buffer', 7, dir, {});
    const output = new OutputManager();

    const marker = '__RESUME__';
    session.beginCommand(marker, true);
    session.writeStdin(`printf 'first\\n'; sleep 0.4; printf 'second\\n'\necho ${marker} $?\n`);
    const timedOut = await output.readUntilMarker(session, marker, 100);
    expect(timedOut.completed).toBe(false);

    // 读取者已退出，这段时间的输出必须留在会话缓冲区里
    await new Promise((resolve) => setTimeout(resolve, 700));
    const resumed = await output.readUntilMarker(session, marker, 2000);
    expect(resumed.completed).toBe(true);
    expect(resumed.output).toContain('second');
    manager.close('sh-buffer');
  });

  it.skipIf(process.platform === 'win32')('does not re-register a consumed marker as a fake pending command', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir), RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(17, 'sh-consumed', 7, dir, {});
    const output = new OutputManager();

    const marker = '__CONSUMED__';
    session.beginCommand(marker, true);
    session.writeStdin(`echo done\necho ${marker} $?\n`);
    const first = await output.readUntilMarker(session, marker, 2000);
    expect(first.completed).toBe(true);
    expect(session.pendingCommand).toBeNull();

    // 模拟过期调用方拿着已消费的 marker 再来读：绝不能登记成永不结束的假命令把会话卡死
    const stale = await output.readUntilMarker(session, marker, 300);
    expect(stale.completed).toBe(true);
    expect(session.pendingCommand).toBeNull();

    // 会话必须仍然可用
    const nextMarker = '__NEXT__';
    session.beginCommand(nextMarker, true);
    session.writeStdin(`echo alive\necho ${nextMarker} $?\n`);
    const next = await output.readUntilMarker(session, nextMarker, 2000);
    expect(next.completed).toBe(true);
    expect(next.output).toContain('alive');
    manager.close('sh-consumed');
  });

  it('stops waiting as soon as the session is closed', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(17, 'sh-abort', 7, dir, {});
    const output = new OutputManager();

    session.beginCommand('__NEVER__', true);
    session.writeStdin('sleep 30\necho __NEVER__ $?\n');
    const started = Date.now();
    const pending = output.readUntilMarker(session, '__NEVER__', 30_000);
    setTimeout(() => manager.close('sh-abort'), 100);
    const result = await pending;
    expect(result.completed).toBe(true);
    expect(result.shellExited).toBe(true);
    // 会话关闭要立刻唤醒读取者，而不是空等到 yield 超时
    expect(Date.now() - started).toBeLessThan(3000);
    expect(session.pendingCommand).toBeNull();
  });

  it.skipIf(process.platform === 'win32')('treats wait_for plus an immediate exit as completed so the next await is not needed', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(19, 'sh-wait-exit', 7, dir, {});
    const output = new OutputManager();

    const marker = '__WAIT_EXIT__';
    session.beginCommand(marker, true);
    session.writeStdin(`printf 'record=SUCCESS tag=v1\\n'; exit 0\necho ${marker} $?\n`);
    const result = await output.readUntilMarker(session, marker, 5000, /record=(SUCCESS|FAILURE|STOP)/);
    expect(result.completed).toBe(true);
    expect(result.shellExited).toBe(true);
    expect(result.matched).toBe('record=SUCCESS');
    expect(result.output).toContain('record=SUCCESS');
    expect(result.exitCode).toBe(0);
    expect(session.pendingCommand).toBeNull();
    expect(session.isAlive()).toBe(false);
    // 活会话查询为空，但死会话仍可被 await_async 查到直到 settle 回收
    expect(manager.getSession('sh-wait-exit')).toBeNull();
    expect(manager.getSession('sh-wait-exit', { allowDead: true })).toBe(session);
    manager.close('sh-wait-exit');
  });

  it.skipIf(process.platform === 'win32')('lets a later read finish after wait_for returned and the shell then exited', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(20, 'sh-delayed-exit', 7, dir, {});
    const output = new OutputManager();

    const marker = '__DELAYED__';
    session.beginCommand(marker, true);
    session.writeStdin(`printf 'record=SUCCESS\\n'; sleep 0.5; exit 0\necho ${marker} $?\n`);
    const early = await output.readUntilMarker(session, marker, 5000, /record=SUCCESS/);
    expect(early.completed).toBe(false);
    expect(early.matched).toBe('record=SUCCESS');
    expect(session.pendingCommand?.marker).toBe(marker);

    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(session.isAlive()).toBe(false);
    const rest = await output.readUntilMarker(session, marker, 2000);
    expect(rest.completed).toBe(true);
    expect(rest.shellExited).toBe(true);
    expect(rest.exitCode).toBe(0);
    expect(session.pendingCommand).toBeNull();
    manager.close('sh-delayed-exit');
  });

  it('does not leak a marker that arrives split across two chunks', async () => {
    const dir = useTmpDir('mao-shell-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(18, 'sh-split', 7, dir, {});
    const output = new OutputManager();

    session.beginCommand('__SPLIT__', true);
    session.process.stdout.emit('data', 'partial-output\n__SPL');
    const early = await output.readUntilMarker(session, '__SPLIT__', 50);
    expect(early.completed).toBe(false);
    expect(early.output).toBe('partial-output\n');

    session.process.stdout.emit('data', 'IT__ 5\n');
    const done = await output.readUntilMarker(session, '__SPLIT__', 50);
    expect(done.completed).toBe(true);
    expect(done.exitCode).toBe(5);
    expect(done.output).toBe('');
    expect(readFileSync(session.outputFile, 'utf8')).toBe('partial-output\n');
    manager.close('sh-split');
  });

  it('shellSessionManagerEnforcesLimitsAndCleanup', async () => {
    const dir = useTmpDir('mao-shell-');
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
      1,
    );
    const first = manager.getOrCreate(12, 'one', 7, dir, {});
    expect(() => manager.getOrCreate(12, 'two', 7, dir, {})).toThrow(/Maximum number of shell sessions/);
    first.close();
    manager.cleanupExpiredSessions();
    expect(manager.getActiveSessionCount()).toBe(0);
    manager.closeByConversation(12);
  });

  it.skipIf(process.platform === 'win32')('injects three-layer env vars at spawn and refreshes them per command', async () => {
    const dir = useTmpDir('mao-shell-env-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      // 宿主侧提供者：workspace 归一化由 EnvVariableService 负责，这里断言工具传入的是原始 workspace
      async (_userId, workspace) => ({ DEMO_TEST_VAR: `hello:${workspace}`, PATH: '/evil' }),
    );
    const session = manager.getOrCreate(31, 'sh-env', 7, dir, {}, { DEMO_TEST_VAR: 'spawn-value' });
    const output = new OutputManager();
    session.writeStdin(`printf '%s\n' "$DEMO_TEST_VAR" "$PATH"` + '\n' + 'echo __DONE__\n');
    const first = await output.readUntilMarker(session, '__DONE__', 5000);
    const firstLines = first.output.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    expect(firstLines[0]).toBe('spawn-value');
    // 保留键（PATH）不得被注入覆盖
    expect(firstLines[1]).not.toBe('/evil');

    const vars = await manager.resolveEnvVarsForSession(session, 7);
    expect(vars).toEqual({ DEMO_TEST_VAR: `hello:${dir}`, PATH: '/evil' });

    manager.refreshUserEnvironment(session, 7, {}, null, { DEMO_TEST_VAR: 'refreshed', PATH: '/evil' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    session.writeStdin(`printf '%s\n' "$DEMO_TEST_VAR" "$PATH"` + '\n' + 'echo __DONE2__\n');
    const second = await output.readUntilMarker(session, '__DONE2__', 5000);
    const secondLines = second.output.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    expect(secondLines[0]).toBe('refreshed');
    expect(secondLines[1]).not.toBe('/evil');

    // 删除变量：下一次 refresh 不再带该键时，必须 unset 掉旧值
    manager.refreshUserEnvironment(session, 7, {}, null, {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    session.writeStdin('printf \'%s\\n\' "${DEMO_TEST_VAR:-unset}"' + '\n' + 'echo __DONE3__\n');
    const third = await output.readUntilMarker(session, '__DONE3__', 5000);
    const thirdLines = third.output.split('\n').map((line) => line.trim()).filter((line) => line !== '');
    expect(thirdLines[0]).toBe('unset');
    manager.close('sh-env');
  });

  it.skipIf(process.platform === 'win32')('gives refreshUserEnvironment an explicit envVars entry (container mode deletion semantics)', async () => {
    const dir = useTmpDir('mao-shell-env2-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const session = manager.getOrCreate(32, 'sh-env2', 7, dir, {});
    manager.refreshUserEnvironment(session, 7, {}, null, { CONTAINER_VAR: 'from-envelope' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const output = new OutputManager();
    session.writeStdin(`printf '%s\n' "$CONTAINER_VAR"` + '\n' + 'echo __DONE__\n');
    const result = await output.readUntilMarker(session, '__DONE__', 5000);
    expect(result.output.split('\n').map((l) => l.trim()).filter((l) => l !== '')[0]).toBe('from-envelope');
    manager.close('sh-env2');
  });

  it('binds env vars to the session workspace, not the workdir subdirectory', async () => {
    const dir = useTmpDir('mao-shell-env3-');
    mkdirSync(join(dir, 'runtime'), { recursive: true });
    mkdirSync(join(dir, 'users'), { recursive: true });
    mkdirSync(join(dir, 'sub'), { recursive: true });
    const seen: Array<string | null> = [];
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
      undefined, undefined, undefined, undefined, undefined,
      async (_userId, workspace) => {
        seen.push(workspace);
        return { DEMO_WS_VAR: 'v' };
      },
    );
    // workdir=sub（cd 进子目录）但工作区变量绑定仍应是会话工作区 dir
    const session = manager.getOrCreate(33, 'sh-env3', 7, join(dir, 'sub'), {}, null, dir);
    await manager.resolveEnvVarsForSession(session, 7);
    expect(seen).toEqual([dir]);
    manager.close('sh-env3');
  });

  it('runs cleanupExpiredSessions on the scheduled interval', () => {
    vi.useFakeTimers();
    const dir = useTmpDir('mao-shell-timer-');
    const manager = new ShellSessionManager(
      new PathSandbox(dir),
      RuntimeDataResolver.forTest(join(dir, 'runtime'), join(dir, 'users')),
    );
    const spy = vi.spyOn(manager, 'cleanupExpiredSessions');
    manager.startCleanup(60_000);
    expect(spy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(spy).toHaveBeenCalledTimes(2);
    manager.stopCleanup();
    vi.advanceTimersByTime(60_000);
    expect(spy).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });
});
