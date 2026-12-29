import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useTmpDir } from '../../testing/tmp-dir.js';
import { PathSandbox } from '../safety/path-sandbox.js';
import { RuntimeDataResolver } from '../runtime/runtime-data-resolver.js';
import { OutputRingBuffer, type PtyFactory, type PtyLike, type SpawnPtyOptions } from './remote-terminal.js';
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  TerminalLimitError,
  TerminalManager,
  TerminalSpawnError,
  clampInt,
  type TerminalAuditEvent,
  type TerminalManagerConfig,
} from './terminal-manager.js';

class FakePty implements PtyLike {
  static instances: FakePty[] = [];
  readonly pid = 1000 + FakePty.instances.length;
  readonly written: string[] = [];
  readonly resized: Array<{ cols: number; rows: number }> = [];
  killed = false;
  readonly options: SpawnPtyOptions;
  private dataCb: ((data: string) => void) | null = null;
  private exitCb: ((e: { exitCode: number; signal?: number }) => void) | null = null;

  constructor(options: SpawnPtyOptions) {
    this.options = options;
    FakePty.instances.push(this);
  }

  onData(cb: (data: string) => void): unknown {
    this.dataCb = cb;
    return null;
  }

  onExit(cb: (e: { exitCode: number; signal?: number }) => void): unknown {
    this.exitCb = cb;
    return null;
  }

  write(data: string): void {
    this.written.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resized.push({ cols, rows });
  }

  kill(): void {
    this.killed = true;
  }

  emit(data: string): void {
    this.dataCb?.(data);
  }

  exit(exitCode = 0): void {
    this.exitCb?.({ exitCode });
  }
}

const fakeFactory: PtyFactory = (options) => new FakePty(options);

function config(overrides: Partial<TerminalManagerConfig> = {}): TerminalManagerConfig {
  return {
    maxSessionsPerTask: 2,
    maxSessionsGlobal: 3,
    idleTimeoutMinutes: 120,
    maxLifetimeHours: 24,
    outputBufferBytes: 1024,
    ...overrides,
  };
}

async function newManager(overrides: Partial<TerminalManagerConfig> = {}, extra: {
  audit?: Array<{ event: TerminalAuditEvent; terminalId: string; errorMessage?: string | null }>;
  ptyFactory?: PtyFactory;
  tokenMap?: Record<string, string>;
  ecpInjector?: { injectForUser: (userId: number) => Promise<string | null> };
  companySsoInjector?: { injectForUser: (userId: number) => Promise<string | null> };
  larkUatInjector?: { injectForUser: (userId: number) => Promise<{ uat: string; appId: string } | null> };
  envVariableService?: { resolveForSession: (userId: number, workspace: string | null) => Promise<Record<string, string>> };
  baseUrlProvider?: { getSiteBaseUrl: () => Promise<string | null> };
} = {}): Promise<{ manager: TerminalManager; root: string }> {
  const root = useTmpDir('mao-term-');
  const sandbox = new PathSandbox(root);
  const manager = new TerminalManager({
    pathSandbox: sandbox,
    runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'users')),
    gitTokenResolver: extra.tokenMap ? { resolveForSession: async () => extra.tokenMap!, resolveForAgent: async () => extra.tokenMap! } : undefined,
    shellToken: { generateShellToken: (userId, username) => `tok-${userId}-${username}` },
    userLookup: { findById: async (id) => ({ id, username: `user${id}` }) },
    ecpInjector: extra.ecpInjector,
    companySsoInjector: extra.companySsoInjector,
    larkUatInjector: extra.larkUatInjector,
    baseUrlProvider: extra.baseUrlProvider,
    envVariableService: extra.envVariableService,
    config: config(overrides),
    ptyFactory: extra.ptyFactory ?? fakeFactory,
    audit: extra.audit
      ? (event, terminal, ctx) => extra.audit!.push({ event, terminalId: terminal.terminalId, errorMessage: ctx?.errorMessage ?? null })
      : undefined,
  });
  return { manager, root };
}

beforeEach(() => {
  FakePty.instances = [];
});

describe('OutputRingBuffer', () => {
  it('keeps content under the byte cap and marks truncation on replay', () => {
    const buffer = new OutputRingBuffer(10);
    buffer.append('abcde');
    expect(buffer.read()).toBe('abcde');
    buffer.append('fghij');
    expect(buffer.read()).toBe('abcdefghij');
    buffer.append('klm');
    const replay = buffer.read();
    expect(replay.startsWith('\r\n[历史输出过长，已截断前面部分]\r\n')).toBe(true);
    expect(replay).toContain('klm');
    expect(replay).not.toContain('abcde');
  });

  it('keeps the tail of a single oversized frame instead of dropping everything', () => {
    const buffer = new OutputRingBuffer(10);
    buffer.append('0123456789abcdef');
    const replay = buffer.read();
    expect(replay.startsWith('\r\n[历史输出过长，已截断前面部分]\r\n')).toBe(true);
    expect(replay.endsWith('6789abcdef')).toBe(true);
    expect(buffer.isEmpty()).toBe(false);
  });

  it('does not split multi-byte characters when truncating an oversized frame', () => {
    const buffer = new OutputRingBuffer(7);
    buffer.append('一二三');
    const replay = buffer.read();
    expect(replay.endsWith('二三')).toBe(true);
    expect(replay).not.toContain('\uFFFD');
  });

  it('keeps the last whole character when the limit is smaller than one character', () => {
    // 上限被配成个位数时，尾部窗口整个落在某个字符内部，不能因此回放出空正文
    const buffer = new OutputRingBuffer(2);
    buffer.append('一二');
    const replay = buffer.read();
    expect(replay.endsWith('二')).toBe(true);
    expect(replay).not.toContain('\uFFFD');
    buffer.append('三');
    expect(buffer.read().endsWith('三')).toBe(true);
  });

  it('is empty after clear and ignores empty appends', () => {
    const buffer = new OutputRingBuffer(16);
    buffer.append('');
    expect(buffer.isEmpty()).toBe(true);
    expect(buffer.read()).toBe('');
    buffer.append('x');
    buffer.clear();
    expect(buffer.isEmpty()).toBe(true);
    expect(buffer.read()).toBe('');
  });
});

describe('clampInt', () => {
  it('falls back and clamps out-of-range values', () => {
    expect(clampInt(null, 80, 1, 500)).toBe(80);
    expect(clampInt(Number.NaN, 80, 1, 500)).toBe(80);
    expect(clampInt(0, 80, 1, 500)).toBe(1);
    expect(clampInt(9999, 80, 1, 500)).toBe(500);
    expect(clampInt(120.7, 80, 1, 500)).toBe(120);
  });
});

describe('TerminalManager', () => {
  it('occupiedCount / countForSession 把已登记与 pending 都计入（2026-11-18 D8）', async () => {
    const { manager, root } = await newManager();
    expect(manager.occupiedCount()).toBe(0);
    expect(manager.countForSession(7)).toBe(0);
    await manager.create({ sessionId: 7, userId: 3, workspace: root });
    expect(manager.occupiedCount()).toBe(1);
    expect(manager.countForSession(7)).toBe(1);
    expect(manager.countForSession(8)).toBe(0);
  });

  it('injects COMPANY_SSO_TOKEN when the user has a stored company SSO token', async () => {
    const { manager, root } = await newManager({}, {
      companySsoInjector: { injectForUser: async () => 'sso-session-token' },
    });
    await manager.create({ sessionId: 8, userId: 5, workspace: root });
    expect(FakePty.instances[0].options.env.COMPANY_SSO_TOKEN).toBe('sso-session-token');
  });

  it('injects ECP_TOKEN when user has an active ECP session', async () => {
    const { manager, root } = await newManager({}, {
      ecpInjector: { injectForUser: async () => 'ecp-session-token' },
    });
    await manager.create({ sessionId: 8, userId: 5, workspace: root });
    expect(FakePty.instances[0].options.env.ECP_TOKEN).toBe('ecp-session-token');
  });

  it('injects MAO_BASE_URL from the site setting', async () => {
    const { manager, root } = await newManager({}, {
      baseUrlProvider: { getSiteBaseUrl: async () => 'https://mao.example.com' },
    });
    await manager.create({ sessionId: 10, userId: 7, workspace: root });
    expect(FakePty.instances[0].options.env.MAO_BASE_URL).toBe('https://mao.example.com');
  });

  it('leaves MAO_BASE_URL unset when the site address is not configured', async () => {
    // 宿主机 process.env 可能带 MAO_BASE_URL（部署链路注入），而 buildEnv 会整包继承
    // 未剥离的非敏感键——stub 掉才能验证「无 provider 时确实不注入」
    vi.stubEnv('MAO_BASE_URL', undefined);
    const { manager, root } = await newManager();
    await manager.create({ sessionId: 10, userId: 7, workspace: root });
    expect(FakePty.instances[0].options.env.MAO_BASE_URL).toBeUndefined();
  });

  it('injects three-layer env vars resolved for the session workspace', async () => {
    const resolved: Array<{ userId: number; workspace: string | null }> = [];
    const { manager, root } = await newManager({}, {
      envVariableService: {
        resolveForSession: async (userId, workspace) => {
          resolved.push({ userId, workspace });
          return { NPM_REGISTRY: 'https://mirror.internal' };
        },
      },
    });
    await manager.create({ sessionId: 11, userId: 7, workspace: `${root}/proj` });
    expect(resolved).toEqual([{ userId: 7, workspace: `${root}/proj` }]);
    expect(FakePty.instances[0].options.env.NPM_REGISTRY).toBe('https://mirror.internal');
  });

  it('keeps terminal creation alive when env var resolution fails', async () => {
    const { manager, root } = await newManager({}, {
      envVariableService: { resolveForSession: async () => { throw new Error('db down'); } },
    });
    const terminal = await manager.create({ sessionId: 12, userId: 7, workspace: root });
    expect(terminal).toBeTruthy();
    expect(FakePty.instances[0].options.env.NPM_REGISTRY).toBeUndefined();
  });

  it('injects LARKSUITE_CLI credentials when lark UAT injector returns a value', async () => {    const { manager, root } = await newManager({}, {
      larkUatInjector: { injectForUser: async () => ({ uat: 'u-lark', appId: 'cli_lark' }) },
    });
    await manager.create({ sessionId: 9, userId: 6, workspace: root });
    expect(FakePty.instances[0].options.env.LARKSUITE_CLI_USER_ACCESS_TOKEN).toBe('u-lark');
    expect(FakePty.instances[0].options.env.LARKSUITE_CLI_APP_ID).toBe('cli_lark');
  });

  it('creates a terminal with task env, virtual HOME and default rc', async () => {
    const audit: Array<{ event: TerminalAuditEvent; terminalId: string }> = [];
    const { manager, root } = await newManager({}, { audit, tokenMap: { 'git.example.com': 'tok' } });
    const terminal = await manager.create({
      sessionId: 7, userId: 3, workspace: root, taskName: '重构 登录', cols: 120, rows: 40,
    });

    const pty = FakePty.instances[0];
    expect(pty.options.shell).toBe('/bin/bash');
    expect(pty.options.args).toEqual(['-i']);
    expect(pty.options.cwd).toBe(root);
    expect(pty.options.cols).toBe(120);
    expect(pty.options.rows).toBe(40);
    expect(pty.options.env.TERM).toBe('xterm-256color');
    expect(pty.options.env.MAO_TASK_NAME).toBe('重构 登录');
    expect(pty.options.env.MAO_SESSION_ID).toBe('7');
    expect(pty.options.env.HOME).toBe(join(root, 'users', '3'));
    expect(pty.options.env.MAO_TOKEN).toBe('tok-3-user3');
    expect(pty.options.env.GIT_TOKEN_git_example_com).toBe('tok');
    expect(pty.options.env.GIT_ASKPASS).toContain('git-askpass.sh');
    expect(pty.options.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(pty.options.env.GCM_INTERACTIVE).toBe('never');
    expect(pty.options.env.GIT_CONFIG_PARAMETERS).toBe("'credential.helper'=''");

    const rcPath = join(root, 'users', '3', '.bashrc');
    expect(existsSync(rcPath)).toBe(true);
    expect(readFileSync(rcPath, 'utf8')).toContain('${MAO_SESSION_ID:-session}');
    // 提示符模板本身要保留 bash 的 \[ \e \] 转义（一个反斜杠），不要变成字面 \\[
    expect(readFileSync(rcPath, 'utf8')).toContain("PS1='\\[\\e[36m\\][${MAO_SESSION_ID:-session}]\\[\\e[0m\\] \\w \\$ '");
    // 提示符里不再拼工作区名 / 任务标题
    expect(readFileSync(rcPath, 'utf8')).not.toContain('[mao ');

    expect(terminal.terminalId).toMatch(/^term-7-\d+-[0-9a-f]{8}$/);
    expect(manager.size()).toBe(1);
    expect(audit.map((a) => a.event)).toEqual(['CREATE']);
  });

  it('applies cols/rows defaults and clamping', async () => {
    const { manager, root } = await newManager();
    await manager.create({ sessionId: 1, userId: 1, workspace: root });
    expect(FakePty.instances[0].options.cols).toBe(DEFAULT_TERMINAL_COLS);
    expect(FakePty.instances[0].options.rows).toBe(DEFAULT_TERMINAL_ROWS);
    await manager.create({ sessionId: 1, userId: 1, workspace: root, cols: 100000, rows: -5 });
    expect(FakePty.instances[1].options.cols).toBe(500);
    expect(FakePty.instances[1].options.rows).toBe(1);
  });

  it('falls back to a generated task name when title is blank or unsafe', async () => {
    const { manager, root } = await newManager({ maxSessionsPerTask: 5, maxSessionsGlobal: 5 });
    await manager.create({ sessionId: 9, userId: 1, workspace: root, taskName: '   ' });
    expect(FakePty.instances[0].options.env.MAO_TASK_NAME).toBe('任务 9');
    await manager.create({ sessionId: 9, userId: 1, workspace: root, taskName: "a'b\u0007c" });
    expect(FakePty.instances[1].options.env.MAO_TASK_NAME).toBe('abc');
    // PS1 渲染时 bash 默认展开参数与命令替换，反引号/$ 一并剥离
    await manager.create({ sessionId: 9, userId: 1, workspace: root, taskName: '$(id)`whoami`x' });
    expect(FakePty.instances[2].options.env.MAO_TASK_NAME).toBe('(id)whoamix');
  });

  it('does not overwrite an existing .bashrc', async () => {
    const { manager, root } = await newManager();
    await manager.create({ sessionId: 1, userId: 5, workspace: root });
    const rcPath = join(root, 'users', '5', '.bashrc');
    const original = readFileSync(rcPath, 'utf8');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(rcPath, '# custom', 'utf8');
    await manager.create({ sessionId: 2, userId: 5, workspace: root });
    expect(readFileSync(rcPath, 'utf8')).toBe('# custom');
    expect(original).not.toBe('# custom');
  });

  it('upgrades the legacy default prompt to session id and keeps other custom lines', async () => {
    const { manager, root } = await newManager();
    await manager.create({ sessionId: 1, userId: 6, workspace: root });
    const rcPath = join(root, 'users', '6', '.bashrc');
    const { writeFileSync } = await import('node:fs');
    const legacyPs1 = `PS1='\\[\\e[36m\\][mao \${MAO_TASK_NAME:-task}]\\[\\e[0m\\] \\w \\$ '`;
    writeFileSync(rcPath, `# my rc\n${legacyPs1}\nalias vim='nvim'\n`, 'utf8');

    await manager.create({ sessionId: 2, userId: 6, workspace: root });
    const upgraded = readFileSync(rcPath, 'utf8');
    expect(upgraded).toContain('${MAO_SESSION_ID:-session}');
    expect(upgraded).not.toContain('[mao ');
    expect(upgraded).toContain("alias vim='nvim'");
  });

  it('enforces the per-task limit', async () => {
    const { manager, root } = await newManager({ maxSessionsPerTask: 2 });
    await manager.create({ sessionId: 4, userId: 1, workspace: root });
    await manager.create({ sessionId: 4, userId: 1, workspace: root });
    await expect(manager.create({ sessionId: 4, userId: 1, workspace: root }))
      .rejects.toThrow(TerminalLimitError);
    // 其他任务不受影响
    await expect(manager.create({ sessionId: 5, userId: 1, workspace: root })).resolves.toBeTruthy();
  });

  it('enforces the global limit', async () => {
    const { manager, root } = await newManager({ maxSessionsPerTask: 10, maxSessionsGlobal: 2 });
    await manager.create({ sessionId: 1, userId: 1, workspace: root });
    await manager.create({ sessionId: 2, userId: 1, workspace: root });
    await expect(manager.create({ sessionId: 3, userId: 1, workspace: root }))
      .rejects.toThrow(/服务器终端总数已达上限 2/);
  });

  it('counts in-flight creations against the limits', async () => {
    // create 内 buildEnv 有 await：并发创建必须靠占位而非已注册数量来判上限
    const root = useTmpDir('mao-term-');
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manager = new TerminalManager({
      pathSandbox: new PathSandbox(root),
      runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'users')),
      gitTokenResolver: { resolveForSession: async () => { await gate; return {}; }, resolveForAgent: async () => ({}) },
      config: config({ maxSessionsPerTask: 1, maxSessionsGlobal: 1 }),
      ptyFactory: fakeFactory,
    });
    const first = manager.create({ sessionId: 1, userId: 1, workspace: root });
    await expect(manager.create({ sessionId: 1, userId: 1, workspace: root }))
      .rejects.toThrow(TerminalLimitError);
    await expect(manager.create({ sessionId: 2, userId: 1, workspace: root }))
      .rejects.toThrow(/服务器终端总数已达上限 1/);
    release!();
    await expect(first).resolves.toBeTruthy();
    expect(manager.size()).toBe(1);
  });

  it('releases the reserved slot when spawning fails', async () => {
    const root = useTmpDir('mao-term-');
    let fail = true;
    const manager = new TerminalManager({
      pathSandbox: new PathSandbox(root),
      runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'users')),
      config: config({ maxSessionsPerTask: 1, maxSessionsGlobal: 1 }),
      ptyFactory: (options) => {
        if (fail) throw new Error('boom');
        return new FakePty(options);
      },
    });
    await expect(manager.create({ sessionId: 1, userId: 1, workspace: root })).rejects.toThrow(TerminalSpawnError);
    fail = false;
    // 失败不应长期占用每任务/全局配额
    await expect(manager.create({ sessionId: 1, userId: 1, workspace: root })).resolves.toBeTruthy();
    expect(manager.list(1)).toHaveLength(1);
  });

  it('kills a pty whose reservation was cancelled mid-create', async () => {
    const root = useTmpDir('mao-term-');
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const manager = new TerminalManager({
      pathSandbox: new PathSandbox(root),
      runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'users')),
      gitTokenResolver: { resolveForSession: async () => { await gate; return {}; }, resolveForAgent: async () => ({}) },
      config: config(),
      ptyFactory: fakeFactory,
    });
    const pending = manager.create({ sessionId: 5, userId: 1, workspace: root });
    // 任务在创建过程中被删除：占位被撤销
    expect(manager.closeBySession(5)).toBe(0);
    release!();
    await expect(pending).rejects.toThrow(TerminalSpawnError);
    expect(manager.size()).toBe(0);
    expect(FakePty.instances[0].killed).toBe(true);
  });

  it('reports filesystem failures as TerminalSpawnError', async () => {
    const root = useTmpDir('mao-term-');
    const manager = new TerminalManager({
      pathSandbox: new PathSandbox(root),
      // 虚拟 HOME 落在一个普通文件下：mkdirSync 必然失败
      runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'file-as-dir')),
      config: config(),
      ptyFactory: fakeFactory,
    });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, 'file-as-dir'), 'x', 'utf8');
    await expect(manager.create({ sessionId: 1, userId: 1, workspace: root })).rejects.toThrow(TerminalSpawnError);
    expect(manager.size()).toBe(0);
  });

  it('reports spawn failures as TerminalSpawnError and audits them', async () => {
    const audit: Array<{ event: TerminalAuditEvent; terminalId: string; errorMessage?: string | null }> = [];
    const { manager, root } = await newManager({}, {
      audit,
      ptyFactory: () => { throw new Error('boom'); },
    });
    await expect(manager.create({ sessionId: 1, userId: 1, workspace: root }))
      .rejects.toThrow(TerminalSpawnError);
    expect(manager.size()).toBe(0);
    expect(audit).toHaveLength(1);
    expect(audit[0].event).toBe('CREATE');
    expect(audit[0].errorMessage).toBe('boom');
  });

  it('checks ownership on lookup helpers', async () => {
    const { manager, root } = await newManager();
    const terminal = await manager.create({ sessionId: 8, userId: 2, workspace: root });
    expect(manager.getOwned(terminal.terminalId, 8, 2)).toBe(terminal);
    expect(manager.getOwned(terminal.terminalId, 9, 2)).toBeNull();
    expect(manager.getOwned(terminal.terminalId, 8, 3)).toBeNull();
    expect(manager.getOwnedByUser(terminal.terminalId, 2)).toBe(terminal);
    expect(manager.getOwnedByUser(terminal.terminalId, 3)).toBeNull();
    expect(manager.getOwned('term-nope', 8, 2)).toBeNull();
  });

  it('lists terminals of a session ordered by createdAt', async () => {
    const { manager, root } = await newManager({ maxSessionsPerTask: 5, maxSessionsGlobal: 5 });
    const first = await manager.create({ sessionId: 3, userId: 1, workspace: root });
    const second = await manager.create({ sessionId: 3, userId: 1, workspace: root });
    await manager.create({ sessionId: 4, userId: 1, workspace: root });
    const list = manager.list(3);
    expect(list.map((t) => t.terminalId)).toEqual([first.terminalId, second.terminalId]);
    expect(list[0].shell).toBe('/bin/bash');
    expect(list[0].attached).toBe(false);
    expect(manager.list(99)).toEqual([]);
  });

  it('replays buffered output and truncates beyond the cap', async () => {
    const { manager, root } = await newManager({ outputBufferBytes: 8 });
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    const pty = FakePty.instances[0];
    pty.emit('12345678');
    pty.emit('abcd');
    const replay = terminal.readBuffered();
    expect(replay).toContain('[历史输出过长，已截断前面部分]');
    expect(replay).toContain('abcd');
    expect(replay).not.toContain('12345678');
  });

  it('streams output to the attached sink and takes over previous attachments', async () => {
    const { manager, root } = await newManager();
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    const first: string[] = [];
    const second: string[] = [];
    expect(terminal.attach('sock-1', (d) => first.push(d))).toBeNull();
    FakePty.instances[0].emit('hello');
    expect(first).toEqual(['hello']);

    const replaced = terminal.attach('sock-2', (d) => second.push(d));
    expect(replaced).toBe('sock-1');
    FakePty.instances[0].emit('world');
    expect(first).toEqual(['hello']);
    expect(second).toEqual(['world']);

    // 旧连接的 close 不应解绑新连接
    expect(terminal.detach('sock-1')).toBe(false);
    expect(terminal.isAttached()).toBe(true);
    expect(terminal.attachedSocketId()).toBe('sock-2');
    expect(terminal.detach('sock-2')).toBe(true);
    expect(terminal.isAttached()).toBe(false);
  });

  it('writes input and resizes the pty', async () => {
    const { manager, root } = await newManager();
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    terminal.write('ls\r');
    terminal.resize(100, 30);
    expect(FakePty.instances[0].written).toEqual(['ls\r']);
    expect(FakePty.instances[0].resized).toEqual([{ cols: 100, rows: 30 }]);
    expect(terminal.toInfo().cols).toBe(100);
    expect(terminal.toInfo().rows).toBe(30);
  });

  it('drops terminals from the registry once the pty exits by itself', async () => {
    const { manager, root } = await newManager();
    const terminal = await manager.create({ sessionId: 6, userId: 1, workspace: root });
    const exits: number[] = [];
    terminal.onExit((code) => exits.push(code));
    FakePty.instances[0].exit(3);
    expect(exits).toEqual([3]);
    expect(manager.get(terminal.terminalId)).toBeNull();
    expect(manager.list(6)).toEqual([]);
    expect(manager.size()).toBe(0);
    // 退出后写入与 resize 不应触碰已死 PTY
    terminal.write('x');
    terminal.resize(10, 10);
    expect(FakePty.instances[0].written).toEqual([]);
    expect(FakePty.instances[0].resized).toEqual([]);
  });

  it('closes terminals and reports idempotently', async () => {
    const audit: Array<{ event: TerminalAuditEvent; terminalId: string }> = [];
    const { manager, root } = await newManager({}, { audit });
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    expect(manager.close(terminal.terminalId)).toBe(true);
    expect(FakePty.instances[0].killed).toBe(true);
    expect(manager.close(terminal.terminalId)).toBe(false);
    expect(audit.map((a) => a.event)).toEqual(['CREATE', 'CLOSE']);
  });

  it('closes every terminal of a session with the SESSION_DELETED audit event', async () => {
    const audit: Array<{ event: TerminalAuditEvent; terminalId: string }> = [];
    const { manager, root } = await newManager({ maxSessionsPerTask: 5, maxSessionsGlobal: 5 }, { audit });
    await manager.create({ sessionId: 12, userId: 1, workspace: root });
    await manager.create({ sessionId: 12, userId: 1, workspace: root });
    await manager.create({ sessionId: 13, userId: 1, workspace: root });
    expect(manager.closeBySession(12)).toBe(2);
    expect(manager.list(12)).toEqual([]);
    expect(manager.size()).toBe(1);
    expect(manager.closeBySession(12)).toBe(0);
    expect(audit.filter((a) => a.event === 'SESSION_DELETED')).toHaveLength(2);
  });

  it('closeAll kills every pty', async () => {
    const { manager, root } = await newManager({ maxSessionsPerTask: 5, maxSessionsGlobal: 5 });
    await manager.create({ sessionId: 1, userId: 1, workspace: root });
    await manager.create({ sessionId: 2, userId: 1, workspace: root });
    manager.closeAll();
    expect(manager.size()).toBe(0);
    expect(FakePty.instances.every((p) => p.killed)).toBe(true);
  });

  it('reclaims idle terminals and notifies listeners', async () => {
    const audit: Array<{ event: TerminalAuditEvent; terminalId: string }> = [];
    const { manager, root } = await newManager({ idleTimeoutMinutes: 1 }, { audit });
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    const reclaimed: Array<{ terminalId: string; reason: string }> = [];
    manager.onClosed((info, reason) => reclaimed.push({ terminalId: info.terminalId, reason }));

    expect(manager.cleanupExpired()).toEqual([]);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 2 * 60_000);
    try {
      const result = manager.cleanupExpired();
      expect(result.map((r) => r.terminalId)).toEqual([terminal.terminalId]);
    } finally {
      vi.useRealTimers();
    }
    expect(reclaimed).toEqual([{ terminalId: terminal.terminalId, reason: 'RECLAIM' }]);
    expect(manager.size()).toBe(0);
    expect(audit.some((a) => a.event === 'RECLAIM')).toBe(true);
  });

  it('never reclaims a terminal that is still attached', async () => {
    const { manager, root } = await newManager({ idleTimeoutMinutes: 1 });
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    terminal.attach('sock-1', () => {});
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    try {
      expect(manager.cleanupExpired()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(manager.size()).toBe(1);
  });

  it('reclaims terminals beyond max lifetime even while attached', async () => {
    const { manager, root } = await newManager({ maxLifetimeHours: 1 });
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    terminal.attach('sock-1', () => {});
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 2 * 3600_000);
    try {
      expect(manager.cleanupExpired().map((r) => r.terminalId)).toEqual([terminal.terminalId]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('prunes dead terminals during cleanup and before applying limits', async () => {
    const { manager, root } = await newManager({ maxSessionsPerTask: 1, maxSessionsGlobal: 1 });
    await manager.create({ sessionId: 1, userId: 1, workspace: root });
    FakePty.instances[0].exit(0);
    // 已退出的终端不占用配额
    await expect(manager.create({ sessionId: 1, userId: 1, workspace: root })).resolves.toBeTruthy();
    expect(manager.cleanupExpired()).toEqual([]);
  });

  it('startCleanup is idempotent and stoppable', async () => {
    const { manager } = await newManager();
    const spy = vi.spyOn(global, 'setInterval');
    manager.startCleanup(1000);
    manager.startCleanup(1000);
    expect(spy).toHaveBeenCalledTimes(1);
    manager.stopCleanup();
    manager.stopCleanup();
    spy.mockRestore();
  });

  it('survives git credential lookup failures', async () => {
    const root = useTmpDir('mao-term-');
    const manager = new TerminalManager({
      pathSandbox: new PathSandbox(root),
      runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'users')),
      gitTokenResolver: { resolveForSession: async () => { throw new Error('db down'); }, resolveForAgent: async () => ({}) },
      config: config(),
      ptyFactory: fakeFactory,
    });
    const terminal = await manager.create({ sessionId: 1, userId: 1, workspace: root });
    expect(terminal.isAlive()).toBe(true);
    // 凭据查询失败不写入 GIT_ASKPASS；继承自 process.env 的敏感键已被剥离
    expect(FakePty.instances[0].options.env.GIT_ASKPASS).toBeUndefined();
    expect(FakePty.instances[0].options.env.GIT_TERMINAL_PROMPT).toBeUndefined();
    expect(FakePty.instances[0].options.env.GCM_INTERACTIVE).toBeUndefined();
    expect(FakePty.instances[0].options.env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(FakePty.instances[0].options.env.GIT_TOKEN_git_example_com).toBeUndefined();
    expect(FakePty.instances[0].options.env.APP_GIT_CREDENTIAL_SECRET).toBeUndefined();
  });

  it('strips inherited GIT_TOKEN and credential secrets from process.env', async () => {
    const prevToken = process.env.GIT_TOKEN_git_ops_test;
    const prevSecret = process.env.APP_GIT_CREDENTIAL_SECRET;
    process.env.GIT_TOKEN_git_ops_test = 'leaked-from-ops';
    process.env.APP_GIT_CREDENTIAL_SECRET = 'leaked-secret';
    try {
      const { manager, root } = await newManager({}, { tokenMap: { 'git.example.com': 'user-tok' } });
      await manager.create({ sessionId: 2, userId: 5, workspace: root });
      const env = FakePty.instances[0].options.env;
      expect(env.GIT_TOKEN_git_ops_test).toBeUndefined();
      expect(env.APP_GIT_CREDENTIAL_SECRET).toBeUndefined();
      expect(env.GIT_TOKEN_git_example_com).toBe('user-tok');
    } finally {
      if (prevToken === undefined) delete process.env.GIT_TOKEN_git_ops_test;
      else process.env.GIT_TOKEN_git_ops_test = prevToken;
      if (prevSecret === undefined) delete process.env.APP_GIT_CREDENTIAL_SECRET;
      else process.env.APP_GIT_CREDENTIAL_SECRET = prevSecret;
    }
  });

  it('uses the username from params without touching userLookup', async () => {
    const root = useTmpDir('mao-term-');
    const findById = vi.fn(async (id: number) => ({ id, username: `user${id}` }));
    const manager = new TerminalManager({
      pathSandbox: new PathSandbox(root),
      runtimeResolver: RuntimeDataResolver.forTest(join(root, 'runtime'), join(root, 'users')),
      shellToken: { generateShellToken: (userId, username) => `tok-${userId}-${username}` },
      userLookup: { findById },
      config: config(),
      ptyFactory: fakeFactory,
    });
    await manager.create({ sessionId: 1, userId: 4, workspace: root, username: 'alice' });
    expect(findById).not.toHaveBeenCalled();
    expect(FakePty.instances[0].options.env.MAO_TOKEN).toBe('tok-4-alice');
  });
});
