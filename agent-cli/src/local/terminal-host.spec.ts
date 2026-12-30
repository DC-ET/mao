import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { TerminalHost, detectShell, sliceUtf8, type HostPtyLike } from './terminal-host';

/**
 * 终端主机（技术方案 2026-11-18-local-terminal-remote §4.7）：
 * 工厂注入 spawn；信任根外的 cwd 回 CWD_MISSING 且不 spawn；standby 忽略 open；
 * 收到服务器断开（4000 replaced）后由 close 路径收敛。真实 node-pty 不进模块图。
 */

class FakePty implements HostPtyLike {
  static instances: FakePty[] = [];
  readonly written: string[] = [];
  readonly resized: Array<{ cols: number; rows: number }> = [];
  killed = false;
  private dataCb: ((data: string) => void) | null = null;
  private exitCb: ((e: { exitCode: number }) => void) | null = null;
  constructor(readonly options: { shell: string; cols: number; rows: number; cwd: string; env?: NodeJS.ProcessEnv; args?: string[] }) {
    FakePty.instances.push(this);
  }
  onData(cb: (data: string) => void): void { this.dataCb = cb; }
  onExit(cb: (e: { exitCode: number }) => void): void { this.exitCb = cb; }
  write(data: string): void { this.written.push(data); }
  resize(cols: number, rows: number): void { this.resized.push({ cols, rows }); }
  kill(): void { this.killed = true; }
  emit(data: string): void { this.dataCb?.(data); }
  exit(exitCode = 0): void { this.exitCb?.({ exitCode }); }
}

type Frame = Record<string, unknown>;

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = FakeWebSocket.OPEN;
  bufferedAmount = 0;
  readonly sent: Frame[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  private openCb: (() => void) | null = null;
  private closeCb: ((code?: number) => void) | null = null;
  private messageCb: ((raw: Buffer) => void) | null = null;
  constructor(public url: string, _opts?: unknown) {
    FakeWebSocket.instances.push(this);
  }
  on(event: string, cb: never): void {
    if (event === 'open') this.openCb = cb as () => void;
    if (event === 'close') this.closeCb = cb as (code?: number) => void;
    if (event === 'message') this.messageCb = cb as (raw: Buffer) => void;
  }
  send(payload: string): void {
    this.sent.push(JSON.parse(payload) as Frame);
  }
  close(code?: number, reason?: string): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.closedWith = { code, reason };
    this.closeCb?.(code);
  }
  // 测试驱动
  emitOpen(): void { this.openCb?.(); }
  receive(frame: Frame): void { this.messageCb?.(Buffer.from(JSON.stringify(frame))); }
  frames(type: string): Frame[] { return this.sent.filter((f) => f.type === type); }
}

function makeHost(tmp: string, overrides: Partial<{ workspace: string; role: string }> = {}) {
  const spawned: FakePty[] = [];
  const debug: string[] = [];
  const host = new TerminalHost({
    baseUrl: 'http://localhost:9080/api/v1',
    getToken: async () => 'token-1',
    deviceId: 'dev-1',
    workspace: overrides.workspace ?? tmp,
    debug: (m) => debug.push(m),
    ptyFactory: (shell, cols, rows, cwd, env, args) => {
      const pty = new FakePty({ shell, cols, rows, cwd, env, args });
      spawned.push(pty);
      return pty;
    },
    WebSocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    heartbeatIntervalMs: 60_000,
  });
  return { host, spawned, debug };
}

/** 连接并推到 connected（active 或 standby）。 */
async function connect(host: TerminalHost, role = 'active'): Promise<FakeWebSocket> {
  host.start();
  // TerminalHost.start() 通过 setTimeout(..., 0) 排重连，socket 在下一个宏任务才创建。
  await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
  const socket = FakeWebSocket.instances.at(-1)!;
  socket.emitOpen();
  socket.receive({ type: 'connected', userId: 7, role });
  return socket;
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  FakePty.instances = [];
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('TerminalHost（mao-agent）', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-cli-terminal-host-'));
  });

  it('信任根内的 cwd：工厂 spawn 并回 opened；信任根外回 CWD_MISSING 且不 spawn', async () => {
    const { host, spawned } = makeHost(tmp);
    const socket = await connect(host);
    const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));

    socket.receive({ type: 'open', terminalId: 't1', cwd: inside, cols: 100, rows: 30 });
    await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.options.cwd).toBe(inside);
    expect(spawned[0]!.options.cols).toBe(100);
    expect(socket.frames('opened')[0]).toMatchObject({ terminalId: 't1', cwd: inside });

    // 信任根外（服务端可能把 workspace 指到 /）：不 spawn、不泄漏路径细节
    socket.receive({ type: 'open', terminalId: 't2', cwd: '/etc', cols: 80, rows: 24 });
    await vi.waitFor(() => expect(socket.frames('open_failed')).toHaveLength(1));
    expect(socket.frames('open_failed')[0]).toMatchObject({ terminalId: 't2', code: 'CWD_MISSING' });
    expect(spawned).toHaveLength(1);
    host.shutdown();
  });

  it('目录不存在：CWD_MISSING', async () => {
    const { host, spawned } = makeHost(tmp);
    const socket = await connect(host);
    socket.receive({ type: 'open', terminalId: 't3', cwd: path.join(tmp, 'gone') });
    await vi.waitFor(() => expect(socket.frames('open_failed')).toHaveLength(1));
    expect(socket.frames('open_failed')[0]).toMatchObject({ code: 'CWD_MISSING' });
    expect(spawned).toHaveLength(0);
    host.shutdown();
  });

  it("role: 'standby' 期间忽略 open；unknown id 的 input/resize/kill 忽略", async () => {
    const { host, spawned } = makeHost(tmp);
    const socket = await connect(host, 'standby');
    const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));
    socket.receive({ type: 'open', terminalId: 't1', cwd: inside });
    await new Promise((r) => setTimeout(r, 20));
    expect(spawned).toHaveLength(0);
    expect(socket.frames('opened')).toHaveLength(0);
    expect(socket.frames('open_failed')).toHaveLength(0);

    socket.receive({ type: 'input', terminalId: 'unknown', data: 'rm -rf /' });
    expect(host.terminalIds()).toHaveLength(0);
    host.shutdown();
  });

  it('output 切片进帧；input/resize/kill 作用于中继 map；PTY 退出上送 exit 并摘除', async () => {
    const { host, spawned } = makeHost(tmp);
    const socket = await connect(host);
    const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));
    socket.receive({ type: 'open', terminalId: 't1', cwd: inside });
    await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
    const pty = spawned[0]!;

    const big = '中'.repeat(90_000);
    pty.emit(big);
    const outputs = socket.frames('output');
    expect(outputs.length).toBeGreaterThanOrEqual(2);
    expect(outputs.map((f) => f.data as string).join('')).toBe(big);
    for (const f of outputs) {
      // 数据切片预算 32KB（JSON 信封 + 转义后仍低于 256KB 帧上限）
      expect(Buffer.byteLength(f.data as string, 'utf8')).toBeLessThanOrEqual(32 * 1024);
    }

    socket.receive({ type: 'input', terminalId: 't1', data: 'ls\r\n' });
    socket.receive({ type: 'resize', terminalId: 't1', cols: 120, rows: 40 });
    expect(pty.written).toEqual(['ls\r\n']);
    expect(pty.resized).toEqual([{ cols: 120, rows: 40 }]);

    pty.exit(3);
    expect(socket.frames('exit').at(-1)).toMatchObject({ terminalId: 't1', exitCode: 3 });
    expect(host.terminalIds()).toHaveLength(0);
    host.shutdown();
  });

  it('服务器 4000 replaced（close）：杀掉本进程 map 里的中继 PTY（§4.5/§4.7）', async () => {
    const { host, spawned } = makeHost(tmp);
    const socket = await connect(host);
    const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));
    socket.receive({ type: 'open', terminalId: 't1', cwd: inside });
    await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
    const pty = spawned[0]!;

    socket.close(4000, 'replaced');
    expect(pty.killed).toBe(true);
    expect(host.terminalIds()).toHaveLength(0);
    host.shutdown();
  });

  it('shutdown：杀掉全部中继 PTY', async () => {
    const { host, spawned } = makeHost(tmp);
    const socket = await connect(host);
    const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));
    socket.receive({ type: 'open', terminalId: 't1', cwd: inside });
    await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
    host.shutdown();
    expect(spawned[0]!.killed).toBe(true);
    expect(host.terminalIds()).toHaveLength(0);
    expect(socket.closedWith?.code).toBe(1000);
  });

  it.skipIf(process.platform === 'win32')('Bash：注入 --rcfile 临时配置并合并会话环境包；退出清理临时目录', async () => {
    const prevShell = process.env.SHELL;
    process.env.SHELL = '/bin/bash';
    try {
      const { host, spawned } = makeHost(tmp);
      const socket = await connect(host);
      const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));
      socket.receive({
        type: 'open',
        terminalId: 't1',
        cwd: inside,
        env: { env: { MAO_SESSION_ID: '2755', MAO_TOKEN: 'tok-session' }, unset: [] },
      });
      await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
      const pty = spawned[0]!;
      const args = pty.options.args!;
      expect(args[0]).toBe('--rcfile');
      expect(args[2]).toBe('-i');
      const rcPath = args[1]!;
      expect(fs.readFileSync(rcPath, 'utf8')).toContain("PS1='mao'");
      expect(fs.readFileSync(rcPath, 'utf8')).toContain('[${MAO_SESSION_ID:-session}]');
      expect(pty.options.env!.MAO_SESSION_ID).toBe('2755');
      expect(pty.options.env!.MAO_TOKEN).toBe('tok-session');
      const promptDir = path.dirname(rcPath);
      expect(fs.existsSync(promptDir)).toBe(true);

      pty.exit(0);
      expect(socket.frames('exit').at(-1)).toMatchObject({ terminalId: 't1', exitCode: 0 });
      expect(fs.existsSync(promptDir)).toBe(false);
      host.shutdown();
    } finally {
      if (prevShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = prevShell;
    }
  });

  it.skipIf(process.platform === 'win32')('sh / Zsh：临时 ENV / ZDOTDIR 注入；kill 与 shutdown 清理', async () => {
    const prevShell = process.env.SHELL;
    const prevEnv = process.env.ENV;
    const prevZdotdir = process.env.ZDOTDIR;
    try {
      const { host, spawned } = makeHost(tmp);
      const socket = await connect(host);
      const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));

      process.env.SHELL = '/bin/sh';
      process.env.ENV = '/tmp/orig-env';
      socket.receive({ type: 'open', terminalId: 't-sh', cwd: inside });
      await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
      const shPty = spawned[0]!;
      expect(shPty.options.args).toEqual([]);
      const envPath = shPty.options.env!.ENV!;
      expect(fs.existsSync(envPath)).toBe(true);
      expect(shPty.options.env!.MAO_ORIG_ENV).toBe('/tmp/orig-env');
      expect(fs.readFileSync(envPath, 'utf8')).toContain("PS1='[${MAO_SESSION_ID:-session}] $PWD # '");
      const shPromptDir = path.dirname(envPath);
      socket.receive({ type: 'kill', terminalId: 't-sh' });
      expect(fs.existsSync(shPromptDir)).toBe(false);

      process.env.SHELL = '/bin/zsh';
      process.env.ZDOTDIR = '/tmp/orig-zdot';
      socket.receive({ type: 'open', terminalId: 't-zsh', cwd: inside });
      await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(2));
      const zshPty = spawned[1]!;
      expect(zshPty.options.args).toEqual([]);
      const zdotdir = zshPty.options.env!.ZDOTDIR!;
      expect(zshPty.options.env!.MAO_ORIG_ZDOTDIR).toBe('/tmp/orig-zdot');
      expect(fs.readFileSync(path.join(zdotdir, '.zshrc'), 'utf8')).toContain('setopt prompt_subst');
      host.shutdown();
      expect(fs.existsSync(zdotdir)).toBe(false);
    } finally {
      if (prevShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = prevShell;
      if (prevEnv === undefined) delete process.env.ENV;
      else process.env.ENV = prevEnv;
      if (prevZdotdir === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = prevZdotdir;
    }
  });

  it.skipIf(process.platform === 'win32')('提示符准备失败：只记录 debug 并回退原生 spawn，不报 SPAWN_FAILED', async () => {
    const prevShell = process.env.SHELL;
    const prevTmp = process.env.TMPDIR;
    const badTmp = path.join(tmp, 'bad-tmp');
    fs.writeFileSync(badTmp, 'x');
    process.env.SHELL = '/bin/bash';
    process.env.TMPDIR = badTmp;
    try {
      const { host, spawned, debug } = makeHost(tmp);
      const socket = await connect(host);
      const inside = fs.mkdtempSync(path.join(tmp, 'ws-'));
      socket.receive({ type: 'open', terminalId: 't1', cwd: inside });
      await vi.waitFor(() => expect(socket.frames('opened')).toHaveLength(1));
      expect(spawned[0]!.options.args).toEqual([]);
      expect(socket.frames('open_failed')).toHaveLength(0);
      expect(debug.some((m) => m.includes('relay shell prompt prepare failed'))).toBe(true);
      host.shutdown();
    } finally {
      if (prevShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = prevShell;
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
  });
});

describe('终端主机纯函数与模块图', () => {
  it('detectShell：win32 走 powershell.exe；其它平台 SHELL 优先，darwin /bin/zsh，其余 /bin/bash', () => {
    const prev = process.env.SHELL;
    process.env.SHELL = '/bin/fish';
    expect(detectShell('linux')).toBe('/bin/fish');
    expect(detectShell('win32')).toBe('powershell.exe');
    delete process.env.SHELL;
    expect(detectShell('darwin')).toBe('/bin/zsh');
    expect(detectShell('win32')).toBe('powershell.exe');
    expect(detectShell('linux')).toBe('/bin/bash');
    if (prev != null) process.env.SHELL = prev;
  });

  it('sliceUtf8：代理对不拆开，拼接无损', () => {
    const text = 'a中b😀c'.repeat(1000);
    const chunks = sliceUtf8(text, 1024);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(1024);
    }
  });

  it('executor.ts / file-ops.ts / ws-client.ts 的模块图里没有 node-pty（§4.7）', () => {
    for (const file of ['src/local/executor.ts', 'src/local/file-ops.ts', 'src/ws/ws-client.ts']) {
      const source = fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
      expect(source, `${file} 不得引用 node-pty（ubuntu --ignore-scripts 下顶层 import 会让测试崩）`).not.toMatch(/node-pty/);
    }
  });
});
