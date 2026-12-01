import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ShellSessionTool } from './shell-session-tool.js';
import { SecurityException } from '../../safety/path-sandbox.js';

describe('ShellSessionTool', () => {
  const pathSandbox = {
    resolve: vi.fn((_p: string, ws: string | null) => ws ?? '/tmp'),
    resolveLenient: vi.fn((p: string, ws: string | null) => p.startsWith('/') ? p : `${ws ?? '/tmp'}/${p}`),
  };
  const session = {
    sessionId: 'sh-1',
    conversationId: 11,
    writeStdin: vi.fn(),
    incrementCommandCount: vi.fn(),
    touch: vi.fn(),
    currentWorkdir: '/tmp',
    outputFile: '/tmp/out.log',
    isAlive: () => true,
    pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
    beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
      session.pendingCommand = { marker, keepSession, persist, taskId };
    },
  };
  const sessionManager = {
    getOrCreate: vi.fn(() => session),
    getSession: vi.fn(() => session),
    close: vi.fn(),
    listByConversation: vi.fn(() => [session]),
    refreshUserEnvironment: vi.fn(),
    resolveEnvVarsFor: vi.fn(async () => null),
    resolveEnvVarsForSession: vi.fn(async () => null),
  };
  const outputManager = {
    readUntilMarker: vi.fn(async () => {
      // 真实实现读到 marker 后会 finishCommand，mock 也要清掉 pending
      session.pendingCommand = null;
      return { output: 'hello\n', truncated: false, completed: true, exitCode: null, matched: null };
    }),
  };
  const background = { submit: vi.fn(() => 'task-1') };
  const git = {
    resolveForSession: vi.fn(async () => ({ 'github.com': 'tok' })),
    resolveForAgent: vi.fn(async () => ({ 'github.com': 'tok' })),
  };
  const tool = new ShellSessionTool(pathSandbox as never, sessionManager as never, outputManager as never, background as never, git);

  beforeEach(() => {
    // submit 是 mock，后台读取任务不会真的跑，pending 需要在用例间复位
    session.pendingCommand = null;
    // 各用例动态挂的 awaitResult 同样复位，避免用例顺序影响
    delete (background as unknown as Record<string, unknown>).awaitResult;
  });

  it('executes lists closes and writes stdin', async () => {
    expect(tool.getName()).toBe('shell');
    expect(tool.getDescription()).toContain('exec');
    expect(tool.getInputSchema().properties).toBeTruthy();
    const exec = JSON.parse(await tool.execute(JSON.stringify({ command: 'echo hi' }), 11, 7, '/tmp'));
    expect(exec.output).toContain('hello');
    expect(sessionManager.close).toHaveBeenCalled();
    const listed = JSON.parse(await tool.execute(JSON.stringify({ action: 'list' }), 11, 7, '/tmp'));
    expect(listed.sessions ?? listed).toBeTruthy();
    const closed = JSON.parse(await tool.execute(JSON.stringify({ action: 'close', session_id: 'sh-1' }), 11, null, null));
    expect(closed.success).toBe(true);
    const stdin = JSON.parse(await tool.execute(JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'y\n' }), 11, null, null));
    expect(stdin.session_id).toBe('sh-1');
    const unknown = JSON.parse(await tool.execute(JSON.stringify({ action: 'nope' }), 11, null, null));
    expect(unknown.error).toContain('未知动作');
  });

  it('stale shell / async task errors carry recreate guidance (agent switch)', async () => {
    // 2026-11-07 复合容器方案 §5.9 / round-1 review Bug 2 回归：切 Agent 后旧容器内的
    // keep_session shell 与 async 后台任务失效，报错必须带「引导重建」语义，不能与普通
    // 过期文案相同（否则模型误判偶发故障重试旧 id，多耗一轮才恢复）
    sessionManager.getSession.mockReturnValueOnce(null);
    const gone = JSON.parse(await tool.execute(JSON.stringify({ action: 'write_stdin', session_id: 'x', input: 'a' }), 11, null, null));
    expect(gone.error).toContain('已失效');
    expect(gone.error).toContain('切换 Agent');
    expect(gone.error).toContain('重新创建 shell 会话');

    (background as unknown as Record<string, unknown>).awaitResult = vi.fn(async () => ({ status: 'not_found' }));
    const taskGone = JSON.parse(await tool.execute(JSON.stringify({ action: 'await_async', task_id: 'task-9' }), 11, null, null));
    expect(taskGone.error).toContain('已失效');
    expect(taskGone.error).toContain('切换 Agent');
    expect(taskGone.error).toContain('重新提交后台任务');
  });

  it('distinguishes an already delivered task result from a missing one', async () => {
    // 会话 2696 事故：第一次 await_async 已消费结果，第二次仍带旧 task_id。
    // 此时必须回答「结果已取走」并给出续等姿势，不能报成「任务丢失」。
    (background as unknown as Record<string, unknown>).awaitResult = vi.fn(async () => ({ status: 'delivered' }));
    const delivered = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'await_async', task_id: 'bg-1' }), 11, null, null,
    ));
    expect(delivered.error).toContain('已取走');
    expect(delivered.error).toContain('await_async');
    expect(delivered.error).toContain('session_id');
    expect(delivered.error).not.toContain('切换 Agent');
  });

  it('prefers the task result over the session when both ids are provided', async () => {
    (background as unknown as Record<string, unknown>).awaitResult = vi.fn(async () => ({
      status: 'done', result: '{"exit_code":0,"output":"task-done"}',
    }));
    sessionManager.getSession.mockClear();
    const res = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'await_async', task_id: 'bg-1', session_id: 'sh-1' }), 11, 7, '/tmp',
    ));
    // done 优先级最高：直接交付任务结果，不能再去续读会话
    expect(res.output).toBe('task-done');
    expect(sessionManager.getSession).not.toHaveBeenCalled();
  });

  it('carries delivered semantics into the session fallback failure paths', async () => {
    (background as unknown as Record<string, unknown>).awaitResult = vi.fn(async () => ({ status: 'delivered' }));
    // 会话已不存在：不能说「切换 Agent 或容器回收」，要说结果已取走
    sessionManager.getSession.mockReturnValueOnce(null);
    const gone = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'await_async', task_id: 'bg-1', session_id: 'sh-x' }), 11, 7, '/tmp',
    ));
    expect(gone.error).toContain('已取走');
    expect(gone.error).not.toContain('切换 Agent');
    expect(gone.error).not.toContain('重新创建 shell 会话');

    // 会话在但没有未结束的命令：同样按「结果已取走」归因，并指向 output_file
    session.pendingCommand = null;
    const idle = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'await_async', task_id: 'bg-1', session_id: 'sh-1' }), 11, 7, '/tmp',
    ));
    expect(idle.error).toContain('已取走');
    expect(idle.error).toContain('output_file');
    expect(idle.error).not.toContain('该会话没有未结束的命令');
  });

  it('falls back to the caller-provided session when the task is unavailable', async () => {
    // task_id + session_id 一起传是模型续等时的常见形态：任务不可用要按会话续等，
    // 否则仍在跑的命令会被误判成「后台任务不存在」，模型只能重跑
    for (const status of ['delivered', 'not_found'] as const) {
      (background as unknown as Record<string, unknown>).awaitResult = vi.fn(async () => ({ status }));
      session.pendingCommand = { marker: 'm', keepSession: true, persist: true, taskId: null };
      sessionManager.getSession.mockClear();
      const resumed = JSON.parse(await tool.execute(
        JSON.stringify({ action: 'await_async', task_id: 'bg-1', session_id: 'sh-1' }), 11, 7, '/tmp',
      ));
      expect(resumed.error).toBeUndefined();
      expect(resumed.output).toContain('hello');
      // 降级续等同样带 conversationId：别的会话的 shell 不能被借用
      expect(sessionManager.getSession).toHaveBeenCalledWith('sh-1', { allowDead: true, conversationId: 11 });
    }
  });

  it('passes the conversation id on every session lookup so foreign ids cannot be used', async () => {
    sessionManager.getSession.mockClear();
    sessionManager.close.mockClear();
    await tool.execute(JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'y' }), 11, null, null);
    expect(sessionManager.getSession).toHaveBeenCalledWith('sh-1', { conversationId: 11 });
    const closed = JSON.parse(await tool.execute(JSON.stringify({ action: 'close', session_id: 'sh-1' }), 11, null, null));
    expect(closed.success).toBe(true);
    expect(sessionManager.close).toHaveBeenCalledWith('sh-1', { conversationId: 11 });
  });

  it('submits async exec and reports missing command', async () => {
    const asyncResult = JSON.parse(await tool.execute(JSON.stringify({ command: 'sleep 1', async: true, keep_session: true }), 11, 7, '/tmp'));
    expect(asyncResult.async).toBe(true);
    expect(asyncResult.task_id).toBe('task-1');
    expect(asyncResult.session_id).toBe('sh-1');
    expect(asyncResult.output_file).toBe('/tmp/out.log');
    expect(asyncResult.message).toContain('后台执行');
    const missing = JSON.parse(await tool.execute(JSON.stringify({ action: 'exec' }), 11, null, null));
    expect(missing.error).toContain('command');
    const noSession = JSON.parse(await tool.execute(JSON.stringify({ action: 'write_stdin' }), 11, null, null));
    expect(noSession.error).toContain('session_id');
    sessionManager.getSession.mockReturnValueOnce(null);
    const gone = JSON.parse(await tool.execute(JSON.stringify({ action: 'write_stdin', session_id: 'x', input: 'a' }), 11, null, null));
    expect(gone.error).toContain('不存在');
  });

  it('allows shell workdirs outside the workspace', async () => {
    // workdir 保持宽松（d554a3b8 决策）：docker 模式越界由挂载清单兜底，host 模式与
    // 8-26 后一致；任务常需 cd 到同用户其他项目 / deps 等会话工作区之外的目录
    const result = JSON.parse(await tool.execute(JSON.stringify({ command: 'ls', workdir: '/etc' }), 11, 7, '/tmp'));
    expect(result.error).toBeUndefined();
    expect(pathSandbox.resolveLenient).toHaveBeenCalledWith('/etc', '/tmp');
  });

  it('maps shell workdir resolution errors to error json', async () => {
    pathSandbox.resolveLenient.mockImplementationOnce(() => { throw new SecurityException('blocked'); });
    const result = JSON.parse(await tool.execute(JSON.stringify({ command: 'ls', workdir: '/etc' }), 11, 7, '/tmp'));
    expect(result.error).toContain('blocked');
  });

  it('blocks pkill node and killall via deny-list', async () => {
    session.writeStdin.mockClear();
    const pkill = JSON.parse(await tool.execute(JSON.stringify({ command: 'pkill -f node' }), 11, 7, '/tmp'));
    expect(pkill.error).toContain('命令被拒绝');
    expect(pkill.error).toContain('pkill');
    expect(session.writeStdin).not.toHaveBeenCalled();

    session.writeStdin.mockClear();
    const killall = JSON.parse(await tool.execute(JSON.stringify({ command: 'killall node' }), 11, 7, '/tmp'));
    expect(killall.error).toContain('命令被拒绝');
    expect(killall.error).toContain('killall');
    expect(session.writeStdin).not.toHaveBeenCalled();

    session.writeStdin.mockClear();
    const ok = JSON.parse(await tool.execute(JSON.stringify({ command: 'pkill bash' }), 11, 7, '/tmp'));
    expect(ok.error).toBeUndefined();
    expect(session.writeStdin).toHaveBeenCalled();
  });
});

describe('ShellSessionTool marker and environment handling', () => {
  function harness(
    readResult: Partial<{ output: string; truncated: boolean; completed: boolean; exitCode: number | null; matched: string | null }> = {},
    baseUrlProvider?: { getSiteBaseUrl: () => Promise<string | null> },
    browserLiveRecordProvider?: { getBrowserLiveRecordEnabled: () => Promise<boolean> },
  ) {
    const shellSession = {
      sessionId: 'sh-1',
      conversationId: 11,
      writeStdin: vi.fn(),
      incrementCommandCount: vi.fn(),
      touch: vi.fn(),
      setCurrentWorkdir: vi.fn(),
      currentWorkdir: '/tmp',
      outputFile: '/tmp/out.log',
      isAlive: () => true,
      peekBuffer: () => '',
      pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        shellSession.pendingCommand = { marker, keepSession, persist, taskId };
      },
    };
    const sessionManager = {
      getOrCreate: vi.fn(() => shellSession),
      getSession: vi.fn(() => shellSession),
      close: vi.fn(),
      listByConversation: vi.fn(() => [shellSession]),
      refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: vi.fn(async () => null),
      resolveEnvVarsForSession: vi.fn(async () => null),
    };
    const outputManager = {
      readUntilMarker: vi.fn(async () => {
        const result = {
          output: 'hello\n', truncated: false, completed: true, exitCode: null, matched: null, ...readResult,
        };
        // 只有读到 marker 才算命令结束，未完成时 pending 必须保留供续等
        if (result.completed) shellSession.pendingCommand = null;
        return result;
      }),
    };
    const tool = new ShellSessionTool(
      { resolve: vi.fn((p: string) => p), resolveLenient: vi.fn((p: string) => p) } as never,
      sessionManager as never,
      outputManager as never,
      { submit: vi.fn(() => 'task-1') } as never,
      null,
      { generateShellToken: vi.fn(() => 'jwt-to"ken') },
      { findById: vi.fn(async () => ({ username: 'alice' })) },
      null,
      null,
      baseUrlProvider,
      null,
      browserLiveRecordProvider,
    );
    const written = () => shellSession.writeStdin.mock.calls.map((c) => String(c[0])).join('');
    return { tool, shellSession, sessionManager, outputManager, written };
  }

  it('injects MAO_BASE_URL before the command when the site address is configured', async () => {
    const { tool, written } = harness({}, { getSiteBaseUrl: vi.fn(async () => 'https://mao.example.com') });
    await tool.execute(JSON.stringify({ command: 'mao auth me' }), 11, 7, '/tmp');
    const out = written();
    expect(out).toContain("export MAO_BASE_URL='https://mao.example.com'");
    expect(out.indexOf('export MAO_BASE_URL')).toBeLessThan(out.indexOf('mao auth me'));
  });

  it('skips MAO_BASE_URL when the site address is not configured', async () => {
    const { tool, written } = harness({}, { getSiteBaseUrl: vi.fn(async () => null) });
    await tool.execute(JSON.stringify({ command: 'echo hi' }), 11, 7, '/tmp');
    expect(written()).not.toContain('MAO_BASE_URL');
  });

  it('injects MAO_SESSION_ID before the command', async () => {
    const { tool, written } = harness({}, { getSiteBaseUrl: vi.fn(async () => null) });
    await tool.execute(JSON.stringify({ command: 'echo $MAO_SESSION_ID' }), 11, 7, '/tmp');
    const out = written();
    expect(out).toContain('export MAO_SESSION_ID=11');
    expect(out.indexOf('export MAO_SESSION_ID')).toBeLessThan(out.indexOf('echo $MAO_SESSION_ID'));
  });

  it('unsets MAO_SESSION_ID when there is no session context', async () => {
    const { tool, written } = harness({}, { getSiteBaseUrl: vi.fn(async () => null) });
    await tool.execute(JSON.stringify({ command: 'echo hi' }), null, 7, '/tmp');
    expect(written()).toContain('unset MAO_SESSION_ID');
    expect(written()).not.toContain('export MAO_SESSION_ID');
  });

  it('injects MAO_SESSION_WORKSPACE as the absolute session workspace before the command', async () => {
    const { tool, written } = harness({}, { getSiteBaseUrl: vi.fn(async () => null) });
    const workspace = "/data/o'brien/my work";
    await tool.execute(JSON.stringify({ command: 'echo "$MAO_SESSION_WORKSPACE"', workdir: '/data/elsewhere' }), 11, 7, workspace);
    const out = written();
    const exported = `export MAO_SESSION_WORKSPACE=${"'" + path.resolve(workspace).replace(/'/g, "'\\''") + "'"}`;
    expect(out).toContain(exported);
    expect(out).not.toContain('export MAO_SESSION_WORKSPACE=' + "'/data/elsewhere'");
    expect(out.indexOf('export MAO_SESSION_WORKSPACE=')).toBeLessThan(out.indexOf('echo "$MAO_SESSION_WORKSPACE"'));
  });

  it('unsets MAO_SESSION_WORKSPACE when the session has no workspace', async () => {
    const { tool, written } = harness({}, { getSiteBaseUrl: vi.fn(async () => null) });
    await tool.execute(JSON.stringify({ command: 'echo hi' }), 11, 7, '   ');
    expect(written()).toContain('unset MAO_SESSION_WORKSPACE');
    expect(written()).not.toContain('export MAO_SESSION_WORKSPACE=');
  });

  it('injects MAO_BROWSER_LIVE_RECORD for host-mode sidecar recording', async () => {
    const getBrowserLiveRecordEnabled = vi.fn(async () => true);
    const { tool, written } = harness({}, undefined, { getBrowserLiveRecordEnabled });
    await tool.execute(JSON.stringify({ command: 'playwright-cli open https://example.com' }), 11, 7, '/tmp');
    const out = written();
    expect(out).toContain('export MAO_BROWSER_LIVE_RECORD=1');
    // 必须在命令之前导出，wrapper 拉起的 sidecar 才读得到
    expect(out.indexOf('export MAO_BROWSER_LIVE_RECORD=1')).toBeLessThan(out.indexOf('playwright-cli open'));
  });

  it('unsets MAO_BROWSER_LIVE_RECORD when the recording switch is off', async () => {
    const { tool, written } = harness({}, undefined, { getBrowserLiveRecordEnabled: vi.fn(async () => false) });
    await tool.execute(JSON.stringify({ command: 'echo hi' }), 11, 7, '/tmp');
    expect(written()).toContain('unset MAO_BROWSER_LIVE_RECORD');
    expect(written()).not.toContain('export MAO_BROWSER_LIVE_RECORD');
  });

  it('keeps shell env unchanged when no record provider is wired (container/local assemblies)', async () => {
    const { tool, written } = harness();
    await tool.execute(JSON.stringify({ command: 'echo hi' }), 11, 7, '/tmp');
    expect(written()).not.toContain('MAO_BROWSER_LIVE_RECORD');
  });

  it('appends a completion marker to write_stdin so it does not wait for the timeout', async () => {
    const { tool, written } = harness();
    const result = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'y' }), 11, 7, '/tmp',
    ));
    expect(written()).toMatch(/y\necho __CMD_DONE_[0-9a-f]+__ \$\?\n/);
    expect(result.completed).toBe(true);
  });

  it('closes the session when write_stdin makes the shell exit', async () => {
    let alive = true;
    const shellSession = {
      sessionId: 'sh-1',
      conversationId: 11,
      writeStdin: vi.fn(),
      incrementCommandCount: vi.fn(),
      touch: vi.fn(),
      setCurrentWorkdir: vi.fn(),
      currentWorkdir: '/tmp',
      outputFile: '/tmp/out.log',
      isAlive: () => alive,
      peekBuffer: () => '',
      pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        shellSession.pendingCommand = { marker, keepSession, persist, taskId };
      },
    };
    const sessionManager = {
      getOrCreate: vi.fn(() => shellSession),
      getSession: vi.fn(() => shellSession),
      close: vi.fn(),
      listByConversation: vi.fn(() => [shellSession]),
      refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: vi.fn(async () => null),
      resolveEnvVarsForSession: vi.fn(async () => null),
    };
    const outputManager = {
      readUntilMarker: vi.fn(async () => {
        alive = false;
        shellSession.pendingCommand = null;
        return { output: 'bye\n', truncated: false, completed: true, exitCode: 0, matched: null, shellExited: true };
      }),
    };
    const tool = new ShellSessionTool(
      { resolve: vi.fn((p: string) => p), resolveLenient: vi.fn((p: string) => p) } as never,
      sessionManager as never,
      outputManager as never,
      { submit: vi.fn() } as never,
      null,
    );
    const result = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'exit' }), 11, 7, '/tmp',
    ));
    // 返回文案说「会话已关闭」，就必须真的回收，否则死会话继续占用会话数配额
    expect(result.message).toContain('会话已关闭');
    expect(sessionManager.close).toHaveBeenCalledWith('sh-1', { conversationId: 11 });
  });

  it('reports the real exit code and falls back to -1 when the marker never arrives', async () => {
    const failed = harness({ exitCode: 7 });
    const withCode = JSON.parse(await failed.tool.execute(JSON.stringify({ command: 'false' }), 11, 7, '/tmp'));
    expect(withCode.exit_code).toBe(7);

    const timedOut = harness({ completed: false, exitCode: null });
    const noMarker = JSON.parse(await timedOut.tool.execute(JSON.stringify({ command: 'sleep 99' }), 11, 7, '/tmp'));
    expect(noMarker.exit_code).toBe(-1);
  });

  it('cds into workdir so a reused session does not run in the wrong directory', async () => {
    const { tool, written } = harness();
    await tool.execute(JSON.stringify({ command: 'ls', session_id: 'sh-1', workdir: '/tmp/sub' }), 11, 7, '/tmp');
    expect(written()).toContain("cd '/tmp/sub'");
  });

  it('exports a freshly signed MAO_TOKEN before every command', async () => {
    const { tool, written } = harness();
    await tool.execute(JSON.stringify({ command: 'mao-admin-cli whoami' }), 11, 7, '/tmp');
    const script = written();
    expect(script).toContain(`export MAO_TOKEN='jwt-to"ken'`);
    expect(script.indexOf('export MAO_TOKEN')).toBeLessThan(script.indexOf('mao-admin-cli'));
  });

  it('exports ECP_TOKEN when user has an active ECP session', async () => {
    const ecpInjector = { injectForUser: vi.fn(async () => 'ecp-tok"en') };
    const shellSession = {
      sessionId: 'sh-1',
      conversationId: 11,
      writeStdin: vi.fn(),
      incrementCommandCount: vi.fn(),
      touch: vi.fn(),
      currentWorkdir: '/tmp',
      outputFile: '/tmp/out.log',
      isAlive: () => true,
      pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        shellSession.pendingCommand = { marker, keepSession, persist, taskId };
      },
    };
    const sessionManager = {
      getOrCreate: vi.fn(() => shellSession),
      getSession: vi.fn(() => shellSession),
      close: vi.fn(),
      listByConversation: vi.fn(() => [shellSession]),
      refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: vi.fn(async () => null),
      resolveEnvVarsForSession: vi.fn(async () => null),
    };
    const outputManager = {
      readUntilMarker: vi.fn(async () => {
        shellSession.pendingCommand = null;
        return { output: 'ok\n', truncated: false, completed: true, exitCode: 0, matched: null };
      }),
    };
    const withEcp = new ShellSessionTool(
      { resolve: vi.fn((p: string) => p), resolveLenient: vi.fn((p: string) => p) } as never,
      sessionManager as never,
      outputManager as never,
      { submit: vi.fn(() => 'task-1') } as never,
      null,
      { generateShellToken: vi.fn(() => 'jwt-to"ken') },
      { findById: vi.fn(async () => ({ username: 'alice' })) },
      ecpInjector,
    );
    await withEcp.execute(JSON.stringify({ command: 'echo $ECP_TOKEN' }), 11, 7, '/tmp');
    const script = shellSession.writeStdin.mock.calls.map((c) => String(c[0])).join('');
    expect(script).toContain(`export ECP_TOKEN='ecp-tok"en'`);
    expect(script.indexOf('export ECP_TOKEN')).toBeLessThan(script.indexOf('echo $ECP_TOKEN'));
  });

  it('refreshes COMPANY_SSO_TOKEN before every command and clears it when the stored token is gone', async () => {
    const companySsoInjector = { injectForUser: vi.fn(async () => 'sso-tok"en') };
    const shellSession = {
      sessionId: 'sh-sso',
      writeStdin: vi.fn(),
      incrementCommandCount: vi.fn(),
      touch: vi.fn(),
      currentWorkdir: '/tmp',
      outputFile: '/tmp/out.log',
      isAlive: () => true,
      pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        shellSession.pendingCommand = { marker, keepSession, persist, taskId };
      },
    };
    const sessionManager = {
      getOrCreate: vi.fn(() => shellSession),
      getSession: vi.fn(() => shellSession),
      close: vi.fn(),
      listByConversation: vi.fn(() => [shellSession]),
      refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: vi.fn(async () => null),
      resolveEnvVarsForSession: vi.fn(async () => null),
    };
    const outputManager = {
      readUntilMarker: vi.fn(async () => {
        shellSession.pendingCommand = null;
        return { output: 'ok\n', truncated: false, completed: true, exitCode: 0, matched: null };
      }),
    };
    const tool = new ShellSessionTool(
      { resolve: vi.fn((p: string) => p), resolveLenient: vi.fn((p: string) => p) } as never,
      sessionManager as never,
      outputManager as never,
      { submit: vi.fn(() => 'task-1') } as never,
      null,
      { generateShellToken: vi.fn(() => 'jwt') },
      { findById: vi.fn(async () => ({ username: 'alice' })) },
      null,
      null,
      null,
      companySsoInjector,
    );
    await tool.execute(JSON.stringify({ command: 'echo $COMPANY_SSO_TOKEN' }), 11, 7, '/tmp');
    const script = shellSession.writeStdin.mock.calls.map((c) => String(c[0])).join('');
    expect(script).toContain(`export COMPANY_SSO_TOKEN='sso-tok"en'`);
    expect(script.indexOf('export COMPANY_SSO_TOKEN')).toBeLessThan(script.indexOf('echo $COMPANY_SSO_TOKEN'));

    companySsoInjector.injectForUser.mockResolvedValue(null);
    shellSession.writeStdin.mockClear();
    await tool.execute(JSON.stringify({ command: 'echo $COMPANY_SSO_TOKEN', session_id: 'sh-sso' }), 11, 7, '/tmp');
    const cleared = shellSession.writeStdin.mock.calls.map((c) => String(c[0])).join('');
    expect(cleared).toContain('unset COMPANY_SSO_TOKEN\n');
    expect(cleared).not.toContain('export COMPANY_SSO_TOKEN=');
  });

  it('exports LARKSUITE_CLI credentials when lark UAT injector returns a value', async () => {
    const larkUatInjector = {
      injectForUser: vi.fn(async () => ({ uat: 'u-lark"tok', appId: 'cli_lark' })),
    };
    const shellSession = {
      sessionId: 'sh-lark',
      writeStdin: vi.fn(),
      incrementCommandCount: vi.fn(),
      touch: vi.fn(),
      currentWorkdir: '/tmp',
      outputFile: '/tmp/out.log',
      isAlive: () => true,
      pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        shellSession.pendingCommand = { marker, keepSession, persist, taskId };
      },
    };
    const sessionManager = {
      getOrCreate: vi.fn(() => shellSession),
      getSession: vi.fn(() => shellSession),
      close: vi.fn(),
      listByConversation: vi.fn(() => [shellSession]),
      refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: vi.fn(async () => null),
      resolveEnvVarsForSession: vi.fn(async () => null),
    };
    const outputManager = {
      readUntilMarker: vi.fn(async () => {
        shellSession.pendingCommand = null;
        return { output: 'ok\n', truncated: false, completed: true, exitCode: 0, matched: null };
      }),
    };
    const withLark = new ShellSessionTool(
      { resolve: vi.fn((p: string) => p), resolveLenient: vi.fn((p: string) => p) } as never,
      sessionManager as never,
      outputManager as never,
      { submit: vi.fn(() => 'task-1') } as never,
      null,
      { generateShellToken: vi.fn(() => 'jwt-to"ken') },
      { findById: vi.fn(async () => ({ username: 'alice' })) },
      null,
      larkUatInjector,
    );
    await withLark.execute(JSON.stringify({ command: 'lark-cli --version' }), 11, 7, '/tmp');
    const script = shellSession.writeStdin.mock.calls.map((c) => String(c[0])).join('');
    expect(script).toContain(`export LARKSUITE_CLI_USER_ACCESS_TOKEN='u-lark"tok'`);
    expect(script).toContain(`export LARKSUITE_CLI_APP_ID='cli_lark'`);
    expect(script.indexOf('export LARKSUITE_CLI_USER_ACCESS_TOKEN')).toBeLessThan(script.indexOf('lark-cli --version'));
    expect(script.indexOf('export LARKSUITE_CLI_APP_ID')).toBeLessThan(script.indexOf('lark-cli --version'));
  });

  it('injects a fresh MAO_TOKEN before write_stdin commands on a reused session', async () => {
    const { tool, written } = harness();
    await tool.execute(
      JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'mao-user pref weixin get' }), 11, 7, '/tmp',
    );
    const script = written();
    expect(script).toContain(`export MAO_TOKEN='jwt-to"ken'`);
    expect(script.indexOf('export MAO_TOKEN')).toBeLessThan(script.indexOf('mao-user'));
  });

  it('refreshes current_workdir from pwd once the command completes', async () => {
    const { tool, shellSession, outputManager } = harness();
    outputManager.readUntilMarker
      .mockImplementationOnce(async () => ({ output: 'done\n', truncated: false, completed: true, exitCode: 0, matched: null }))
      .mockImplementationOnce(async () => ({ output: '/tmp/sub\n', truncated: false, completed: true, exitCode: null, matched: null }));
    const result = JSON.parse(await tool.execute(JSON.stringify({ command: 'cd sub' }), 11, 7, '/tmp'));
    expect(result.current_workdir).toBe('/tmp/sub');
    expect(shellSession.setCurrentWorkdir).toHaveBeenCalledWith('/tmp/sub');
  });

  // round2 审查 BUG-B：异步路径曾把 settleSession 放在 resolveCurrentWorkdir 之前，
  // 而默认 keep_session=false 时 settle 就会 closeOwned 关掉会话，resolver 首行
  // !session.isAlive() 直接返回陈旧值——异步 `cd sub && …` 的 current_workdir
  // 刷新在默认参数下是死代码，随结果交付给模型的是会话创建时的旧目录。
  it('refreshes current_workdir for async exec under the default keep_session=false', async () => {
    let alive = true;
    const shellSession = {
      sessionId: 'sh-1',
      conversationId: 11,
      writeStdin: vi.fn(),
      incrementCommandCount: vi.fn(),
      touch: vi.fn(),
      setCurrentWorkdir: vi.fn(),
      currentWorkdir: '/tmp',
      outputFile: '/tmp/out.log',
      isAlive: () => alive,
      peekBuffer: () => '',
      pendingCommand: null as { marker: string; keepSession: boolean; persist: boolean; taskId: string | null } | null,
      beginCommand(marker: string, keepSession: boolean, persist = true, taskId: string | null = null) {
        shellSession.pendingCommand = { marker, keepSession, persist, taskId };
      },
    };
    const sessionManager = {
      getOrCreate: vi.fn(() => shellSession),
      getSession: vi.fn(() => shellSession),
      // 与真实 ShellSessionManager.close → session.close() 对齐：关闭后不再 alive，
      // 否则测不出「先 settle 后 refresh 时刷新已成死代码」
      close: vi.fn(() => { alive = false; }),
      listByConversation: vi.fn(() => [shellSession]),
      refreshUserEnvironment: vi.fn(),
      resolveEnvVarsFor: vi.fn(async () => null),
      resolveEnvVarsForSession: vi.fn(async () => null),
    };
    const background = { submit: vi.fn(() => 'task-1') };
    const outputManager = {
      readUntilMarker: vi.fn()
        .mockImplementationOnce(async () => {
          shellSession.pendingCommand = null;
          return { output: 'done\n', truncated: false, completed: true, exitCode: 0, matched: null };
        })
        .mockImplementationOnce(async () => ({ output: '/tmp/sub\n', truncated: false, completed: true, exitCode: null, matched: null })),
    };
    const tool = new ShellSessionTool(
      { resolve: vi.fn((p: string) => p), resolveLenient: vi.fn((p: string) => p) } as never,
      sessionManager as never,
      outputManager as never,
      background as never,
      null,
    );

    const submitted = JSON.parse(await tool.execute(
      JSON.stringify({ command: 'cd sub', async: true }), 11, 7, '/tmp',
    ));
    expect(submitted.async).toBe(true);
    // 后台任务是 submit 的实参，手动驱动它拿最终交付给 await_async 的结果
    const task = background.submit.mock.calls[0]![1] as () => Promise<string>;
    const result = JSON.parse(await task());
    expect(result.current_workdir).toBe('/tmp/sub');
    expect(shellSession.setCurrentWorkdir).toHaveBeenCalledWith('/tmp/sub');
    // 默认 keep_session=false：会话照旧回收，只是回收前必须已完成刷新
    expect(sessionManager.close).toHaveBeenCalledWith('sh-1', { conversationId: 11 });
  });

  it('keeps the session and reports how to resume when wait_for fires early', async () => {
    const { tool, sessionManager, outputManager } = harness({
      output: 'Listening on 3000\n', completed: false, matched: 'Listening on',
    });
    const result = JSON.parse(await tool.execute(
      JSON.stringify({ command: 'npm run dev', wait_for: 'Listening on' }), 11, 7, '/tmp',
    ));
    expect(result.completed).toBe(false);
    expect(result.matched).toBe('Listening on');
    expect(result.exit_code).toBe(-1);
    expect(result.message).toContain('await_async');
    // 命令仍在运行：即使没有 keep_session 也不能回收会话，否则剩余输出会被 SIGKILL 丢掉
    expect(sessionManager.close).not.toHaveBeenCalled();
    expect(outputManager.readUntilMarker.mock.calls[0][3]).toBeInstanceOf(RegExp);
  });

  it('resumes an unfinished command through await_async and settles the session afterwards', async () => {
    const { tool, shellSession, sessionManager, outputManager } = harness({ completed: false });
    const first = JSON.parse(await tool.execute(
      JSON.stringify({ command: 'sleep 99', yield_time_ms: 10 }), 11, 7, '/tmp',
    ));
    expect(first.completed).toBe(false);
    const pendingMarker = shellSession.pendingCommand?.marker;
    expect(pendingMarker).toBeTruthy();
    outputManager.readUntilMarker.mockImplementationOnce(async () => {
      shellSession.pendingCommand = null;
      return { output: 'finally\n', truncated: false, completed: true, exitCode: 0, matched: null };
    });
    const resumed = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'await_async', session_id: 'sh-1' }), 11, 7, '/tmp',
    ));
    expect(resumed.completed).toBe(true);
    expect(resumed.exit_code).toBe(0);
    expect(resumed.output).toContain('finally');
    // 续读用的是原命令的 marker，否则会读到别的命令的输出
    expect(outputManager.readUntilMarker.mock.calls[1][1]).toBe(pendingMarker);
    expect(sessionManager.close).toHaveBeenCalledWith('sh-1', { conversationId: 11 });
  });

  it('refuses a new exec while the session still has an unfinished command', async () => {
    const { tool } = harness({ completed: false });
    await tool.execute(JSON.stringify({ command: 'sleep 99', yield_time_ms: 10 }), 11, 7, '/tmp');
    const blocked = JSON.parse(await tool.execute(JSON.stringify({ command: 'echo hi', session_id: 'sh-1' }), 11, 7, '/tmp'));
    expect(blocked.error).toContain('未结束的命令');
  });

  it('rejects an invalid or over-long wait_for before touching the shell', async () => {
    const { tool, shellSession } = harness();
    const invalid = JSON.parse(await tool.execute(JSON.stringify({ command: 'ls', wait_for: '([' }), 11, 7, '/tmp'));
    expect(invalid.error).toContain('wait_for 不是合法正则');
    const tooLong = JSON.parse(await tool.execute(JSON.stringify({ command: 'ls', wait_for: 'x'.repeat(201) }), 11, 7, '/tmp'));
    expect(tooLong.error).toContain('wait_for 过长');
    expect(shellSession.writeStdin).not.toHaveBeenCalled();
  });

  it('reports await_async without a pending command or with a background owner', async () => {
    const { tool, shellSession } = harness();
    const none = JSON.parse(await tool.execute(JSON.stringify({ action: 'await_async', session_id: 'sh-1' }), 11, 7, '/tmp'));
    expect(none.error).toContain('没有未结束的命令');
    shellSession.pendingCommand = { marker: 'm', keepSession: true, persist: true, taskId: 'bg-9' };
    const owned = JSON.parse(await tool.execute(JSON.stringify({ action: 'await_async', session_id: 'sh-1' }), 11, 7, '/tmp'));
    expect(owned.error).toContain('bg-9');
    const stdinBlocked = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'y' }), 11, 7, '/tmp',
    ));
    expect(stdinBlocked.error).toContain('bg-9');
  });

  it('feeds write_stdin to the running command instead of queueing a new marker', async () => {
    const { tool, shellSession, outputManager } = harness({ completed: false });
    await tool.execute(JSON.stringify({ command: 'read -r x', yield_time_ms: 10 }), 11, 7, '/tmp');
    const pendingMarker = shellSession.pendingCommand?.marker;
    shellSession.writeStdin.mockClear();
    outputManager.readUntilMarker.mockClear();
    outputManager.readUntilMarker.mockImplementationOnce(async () => {
      shellSession.pendingCommand = null;
      return { output: 'got:y\n', truncated: false, completed: true, exitCode: 0, matched: null };
    });
    const answered = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'write_stdin', session_id: 'sh-1', input: 'y' }), 11, 7, '/tmp',
    ));
    expect(answered.completed).toBe(true);
    // 只写输入本身，不能再排一个 marker（它只会在当前命令结束后才执行）
    expect(shellSession.writeStdin.mock.calls[0][0]).toBe('y\n');
    expect(outputManager.readUntilMarker.mock.calls[0][1]).toBe(pendingMarker);
  });

  it('drains await_async after the shell process has exited and closes the session', async () => {
    const { tool, shellSession, sessionManager, outputManager } = harness({ completed: false });
    await tool.execute(
      JSON.stringify({ command: 'sleep 99', yield_time_ms: 10, keep_session: true }), 11, 7, '/tmp',
    );
    shellSession.isAlive = () => false;
    outputManager.readUntilMarker.mockImplementationOnce(async () => {
      shellSession.pendingCommand = null;
      return {
        output: 'record=SUCCESS\n', truncated: false, completed: true, exitCode: 0,
        matched: 'record=SUCCESS', shellExited: true,
      };
    });
    const resumed = JSON.parse(await tool.execute(
      JSON.stringify({ action: 'await_async', session_id: 'sh-1' }), 11, 7, '/tmp',
    ));
    expect(resumed.completed).toBe(true);
    expect(resumed.exit_code).toBe(0);
    expect(resumed.matched).toBe('record=SUCCESS');
    expect(resumed.message).toContain('已退出');
    expect(sessionManager.close).toHaveBeenCalledWith('sh-1', { conversationId: 11 });
    expect(outputManager.readUntilMarker.mock.calls.at(-1)?.[3]).toBeNull();
  });
});
