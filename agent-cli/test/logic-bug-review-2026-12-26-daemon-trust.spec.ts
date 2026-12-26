// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCliConfig } from '../src/args';
import { cmdLocal } from '../src/commands/local';
import type { ChatContext } from '../src/commands/chat';
import * as configStore from '../src/config/config-store';
import { startMockWsServer, type MockWsServer } from './fixtures/mock-ws-server';

/**
 * 审计复现（2026-12-26）：`mao-agent local --serve`（daemon）在空 trustedWorkspaces 下
 * 无法执行默认目录会话的工具。
 *
 * 预期依据：docs/plan/2026-12/2026-12-23-user-local-device-management-technical-design.md
 * §6「daemon 不做信任限制」、D10、验收项 10：「新版 local --serve 在空 trustedWorkspaces、
 * 且 cwd 不是默认目录祖先时仍能启动，并能执行默认目录会话的工具」。
 */

const tty = { stdoutIsTty: true, stdinIsTty: true };
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for daemon');
    await delay(20);
  }
}

type Frame = { type?: string; result?: string; error?: string };

async function runDaemonTool(
  server: MockWsServer,
  trustedWorkspaces: string[],
  sessionWorkspace: string,
): Promise<{ frames: Frame[]; lines: string[] }> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-audit-home-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.spyOn(configStore, 'loadUserConfig').mockReturnValue({ trustedWorkspaces });
  const lines: string[] = [];
  const signals = new Map<string, () => void>();
  const pending = cmdLocal(context(sessionWorkspace, server.httpBase), {
    getDevice: () => ({ id: 'dev-daemon', name: 'DaemonHost', platform: 'darwin' }),
    onSignal: (name, fn) => { signals.set(name, fn); },
    stdout: (line) => lines.push(line),
    stderr: (line) => lines.push(line),
    createTerminalHost: () => null,
  });
  try {
    await waitFor(() => lines.some((line) => line.includes('已接管本机 LOCAL 执行连接')));
    // 服务端定向投递一条无审批的只读工具请求（与 backend LocalToolExecutor 下发形状一致）
    server.send({
      type: 'tool_execute',
      sessionId: 42,
      data: {
        requestId: 'req-1',
        toolName: 'read_file',
        arguments: JSON.stringify({ path: 'hello.txt' }),
        workspace: sessionWorkspace,
        needApproval: false,
      },
    });
    await waitFor(() => server.received.some((m) => (m as Frame).type === 'tool_result' || (m as Frame).type === 'tool_error'));
    await delay(100);
    return { frames: server.received.map((m) => m as Frame), lines };
  } finally {
    signals.get('SIGTERM')?.();
    await pending;
    fs.rmSync(home, { recursive: true, force: true });
  }
}

describe('audit 2026-12-26: daemon（local --serve）的会话工作区信任门禁', () => {
  let server: MockWsServer | undefined;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await server.close();
    server = undefined;
  });

  it('对照：会话工作区已在 trustedWorkspaces 时，daemon 能执行工具并回 tool_result', async () => {
    server = await startMockWsServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-audit-trusted-'));
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'hi-from-daemon');
    try {
      const { frames } = await runDaemonTool(server, [fs.realpathSync(dir)], dir);
      const result = frames.find((f) => f.type === 'tool_result');
      expect(result?.result).toContain('hi-from-daemon');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it('空 trustedWorkspaces（从未跑过交互式 --local 的机器）：daemon 仍应能执行会话工具', async () => {
    server = await startMockWsServer();
    // 全新会话工作区（等价于远程新建落到 ~/.mao/workspaces/default 的默认目录会话）
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-audit-default-ws-'));
    fs.writeFileSync(path.join(dir, 'hello.txt'), 'hi-from-daemon');
    try {
      const { frames, lines } = await runDaemonTool(server, [], dir);
      expect(lines.join('\n')).toContain('已接管本机 LOCAL 执行连接');
      const result = frames.find((f) => f.type === 'tool_result');
      const errors = frames.filter((f) => f.type === 'tool_error').map((f) => f.error);
      // 验收项 10：空 trustedWorkspaces 下「能执行默认目录会话的工具」
      // 把实际收到的帧写进 Received：没有 tool_result 时只剩 tool_error 的「工作区未信任」
      const receivedSummary = result?.result ?? `<<no tool_result; tool_error=${JSON.stringify(errors)}>>`;
      expect(receivedSummary).toContain('hi-from-daemon');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

function context(workspace: string, baseUrl = 'http://127.0.0.1:9'): ChatContext {
  const cfg = parseCliConfig(['local', '--serve', '--workspace', workspace, '--yolo'], tty);
  return {
    rest: { me: async () => ({ username: 'ada', displayName: 'ada' }) },
    cfg,
    resolved: {},
    baseUrl,
    getToken: async () => 'tok',
    logger: { debug() {}, warn() {}, info() {} },
  } as unknown as ChatContext;
}
