import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCliConfig } from '../src/args';
import {
  approvalModeLabel,
  buildDaemonApprovalPolicy,
  cmdLocal,
  resolveDaemonWorkspace,
} from '../src/commands/local';
import type { ChatContext } from '../src/commands/chat';
import { LocalExecutor } from '../src/local/executor';
import { McpManager } from '../src/local/tools/mcp';
import * as configStore from '../src/config/config-store';
import { WsClient } from '../src/ws/ws-client';
import * as eventFilter from '../src/ws/event-filter';
import { EXIT } from '../src/util/exit-codes';
import { startMockWsServer, type MockWsServer } from './fixtures/mock-ws-server';

const tty = { stdoutIsTty: true, stdinIsTty: true };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for daemon');
    await delay(20);
  }
}

describe('local daemon', () => {
  let server: MockWsServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.close();
    server = undefined;
  });

  it('resolves a relative trust root and pins approval TTY bits off', () => {
    expect(resolveDaemonWorkspace('proj', '/tmp/cwd')).toBe(path.resolve('/tmp/cwd', 'proj'));
    // 镜像实现契约（path.resolve；Windows 开发机盘符解析，Linux 恒等）
    expect(resolveDaemonWorkspace('/abs/root', '/tmp/cwd')).toBe(path.resolve('/abs/root'));
    expect(resolveDaemonWorkspace(undefined, '/tmp/cwd')).toBe(path.resolve('/tmp/cwd'));
    const cfg = parseCliConfig(['local', '--serve'], tty);
    const policy = buildDaemonApprovalPolicy(cfg);
    expect(policy.stdoutIsTty).toBe(false);
    expect(policy.stdinIsTty).toBe(false);
    expect(policy.onApproval).toBe('remote');
    expect(approvalModeLabel(policy)).toMatch(/300 秒/);
  });

  it('starts without trustedWorkspaces and does not treat --workspace as a trust root', async () => {
    server = await startMockWsServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-untrusted-'));
    vi.spyOn(configStore, 'loadUserConfig').mockReturnValue({ trustedWorkspaces: [] });
    const lines: string[] = [];
    const signals = new Map<string, () => void>();
    const pending = cmdLocal(context(dir, server.httpBase, async () => 'tok-1'), {
      getDevice: () => ({ id: 'dev-daemon', name: 'DaemonHost', platform: 'darwin' }),
      onSignal: (name, fn) => { signals.set(name, fn); },
      stdout: (line) => lines.push(line),
      stderr: (line) => lines.push(line),
      createTerminalHost: () => null,
    });
    try {
      await waitFor(() => server!.received.some((m) => (m as { type?: string }).type === 'auth'));
      const auth = server.received.find((m) => (m as { type?: string }).type === 'auth') as {
        capabilities?: string[];
        approvalPolicy?: string;
      };
      expect(auth.capabilities).toEqual(['file_op', 'file_op_write', 'attachment_upload', 'git_op', 'local_multi_session']);
      // context() 走 --yolo：整条连接自述自动放行（2026-12-30）
      expect(auth.approvalPolicy).toBe('yolo');
      await waitFor(() => lines.some((line) => line.includes('已接管本机 LOCAL 执行连接')));
      expect(lines.join('\n')).not.toContain('信任根');
      expect(lines.join('\n')).toContain('默认目录:');
    } finally {
      signals.get('SIGTERM')?.();
      await pending;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('executes a tool for a session it never subscribed to', async () => {
    server = await startMockWsServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-daemon-'));
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'hi-from-daemon');
    vi.spyOn(configStore, 'loadUserConfig').mockReturnValue({
      trustedWorkspaces: [fs.realpathSync(dir)],
    });
    const accept = vi.spyOn(eventFilter, 'acceptEvent');
    const closeAll = vi.spyOn(McpManager.prototype, 'closeAll');
    const relay = vi.spyOn(LocalExecutor.prototype, 'setApprovalRelaySupported');
    const lines: string[] = [];
    const signals = new Map<string, () => void>();
    let tokens = 0;
    const pending = cmdLocal(context(dir, server.httpBase, async () => `tok-${++tokens}`), {
      getDevice: () => ({ id: 'dev-daemon', name: 'DaemonHost', platform: 'darwin' }),
      onSignal: (name, fn) => { signals.set(name, fn); },
      stdout: (line) => lines.push(line),
      stderr: (line) => lines.push(line),
      createWs: (opts) => new WsClient({
        ...opts,
        heartbeatIntervalMs: 10_000,
        silenceTimeoutMs: 10_000,
        reconnectInitialMs: 30,
        reconnectMaxMs: 50,
      }),
      // 终端主机（技术方案 2026-11-18 §4.7）会自己连 WS 并消耗 getToken 序列：
      // 本用例只测 daemon 路由，不注入主机（baseUrl 也指向假服务器，真实连接无意义）
      createTerminalHost: () => null,
    });
    try {
      await waitFor(() => server!.received.some((m) => (m as { type?: string }).type === 'auth'));
      const auth = server.received.find((m) => (m as { type?: string }).type === 'auth') as {
        token?: string;
        device?: { id: string; name: string };
      };
      expect(auth.token).toBe('tok-1');
      expect(auth.device).toMatchObject({ id: 'dev-daemon', name: 'DaemonHost', platform: 'darwin' });
      expect(server.received.some((m) => (m as { type?: string }).type === 'subscribe')).toBe(false);
      expect(accept).not.toHaveBeenCalled();
      await waitFor(() => lines.some((line) => line.includes('已接管本机 LOCAL 执行连接')));
      expect(lines.join('\n')).toContain('账号: ada');
      expect(lines.join('\n')).toContain('默认目录:');

      server.send({
        type: 'connected',
        sessionId: null,
        data: { approvalRelay: true },
      });
      await waitFor(() => relay.mock.calls.some((call) => call[0] === true));

      server.send({
        type: 'tool_execute',
        sessionId: 42,
        data: {
          requestId: 'req-1',
          toolName: 'read_file',
          arguments: JSON.stringify({ path: 'hello.txt' }),
          workspace: dir,
          needApproval: false,
        },
      });
      await waitFor(() => server!.received.some((m) => (m as { type?: string }).type === 'tool_result'));
      const result = server.received.find((m) => (m as { type?: string }).type === 'tool_result') as { result?: string };
      expect(result.result).toContain('hi-from-daemon');
      expect(server.received.some((m) => (m as { type?: string }).type === 'subscribe')).toBe(false);
      expect(accept).not.toHaveBeenCalled();
      await waitFor(() => lines.some((line) => line.includes('tool session=42 tool=read_file')));
      expect(lines.join('\n')).not.toContain('hello.txt');

      // 文件代理（技术方案 2026-11-18）：daemon 全量接管 file_op_request 并回帧，不打工具日志
      server.send({
        type: 'file_op_request',
        sessionId: 42,
        data: { requestId: 'fop-1', op: 'list', params: {}, workspace: dir },
      });
      await waitFor(() => server!.received.some((m) => (m as { type?: string }).type === 'file_op_result'));
      const fileOp = server.received.find((m) => (m as { type?: string }).type === 'file_op_result') as {
        ok?: boolean; data?: { entries?: Array<{ name?: string }> };
      };
      expect(fileOp.ok).toBe(true);
      expect(fileOp.data?.entries?.some((e) => e.name === 'hello.txt')).toBe(true);
      expect(lines.join('\n')).not.toContain('file_op');

      // 发送字节委托读取（2026-11-25 R2 拉取协议）：open → read → close，不打工具日志
      const deliveryFrames = () => server!.received
        .filter((m) => (m as { type?: string }).type === 'delivery_read_result')
        .map((m) => m as { requestId?: string; ok?: boolean; data?: string; size?: number });
      server.send({
        type: 'delivery_read',
        sessionId: 42,
        data: { requestId: 'df-open', action: 'open', streamId: 's1', path: 'hello.txt', workspace: dir, maxBytes: 1024 * 1024 },
      });
      await waitFor(() => deliveryFrames().some((f) => f.requestId === 'df-open'));
      const opened = deliveryFrames().find((f) => f.requestId === 'df-open')!;
      expect(opened.ok).toBe(true);
      expect(opened.size).toBe('hi-from-daemon'.length);
      server.send({
        type: 'delivery_read',
        sessionId: 42,
        data: { requestId: 'df-read', action: 'read', streamId: 's1', offset: 0, length: opened.size },
      });
      await waitFor(() => deliveryFrames().some((f) => f.requestId === 'df-read'));
      const read = deliveryFrames().find((f) => f.requestId === 'df-read')!;
      expect(Buffer.from(read.data ?? '', 'base64').toString()).toBe('hi-from-daemon');
      server.send({ type: 'delivery_read', sessionId: 42, data: { requestId: 'df-close', action: 'close', streamId: 's1' } });
      await waitFor(() => deliveryFrames().some((f) => f.requestId === 'df-close'));
      expect(lines.join('\n')).not.toContain('delivery_read');

      server.drop();
      await waitFor(() => server!.received.filter((m) => (m as { type?: string }).type === 'auth').length >= 2);
      const second = server.received.filter((m) => (m as { type?: string }).type === 'auth').at(-1) as { token?: string };
      expect(second.token).toBe('tok-2');
      expect(second.token).not.toBe('tok-1');

      signals.get('SIGTERM')?.();
      await expect(pending).resolves.toBe(0);
      expect(lines.join('\n')).toMatch(/已退出。服务会话 1 个，执行工具 1 次，文件代理 1 次/);
      expect(closeAll).toHaveBeenCalled();
    } finally {
      signals.get('SIGTERM')?.();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

function context(workspace: string, baseUrl = 'http://127.0.0.1:9', getToken: () => Promise<string | null> = async () => 'tok'): ChatContext {
  const cfg = parseCliConfig(['local', '--serve', '--workspace', workspace, '--yolo'], tty);
  return {
    rest: { me: async () => ({ username: 'ada', displayName: 'ada' }) },
    cfg,
    resolved: {},
    baseUrl,
    getToken,
    logger: { debug() {}, warn() {}, info() {} },
  } as unknown as ChatContext;
}
