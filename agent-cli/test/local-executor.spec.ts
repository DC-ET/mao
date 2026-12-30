import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkToolDeny, matchDenyList } from '../src/local/deny-list';
import { evaluateApproval, type ApprovalPolicy, type ApprovalRequest } from '../src/local/approval';
import * as trust from '../src/local/trust';
import { persistToolResult } from '../src/local/truncate';
import { handleEditFile, handleReadFile, handleWriteFile } from '../src/local/tools/files';
import { handleGlobSearch, handleGrepSearch } from '../src/local/tools/search';
import { parseMcpToolName } from '../src/local/tools/mcp';
import { APPROVAL_ECHO_RETRY_MS, LocalExecutor } from '../src/local/executor';
import type { WsClient } from '../src/ws/ws-client';

/** git 不可用的环境（极少数）跳过依赖真实 git 的用例，而不是整文件失败。 */
const HAS_GIT = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const policy = (over: Partial<ApprovalPolicy> = {}): ApprovalPolicy => ({
  yolo: false,
  force: false,
  onApproval: 'fail',
  approveRules: [],
  strictDangerCheck: false,
  iKnowWhatImDoing: false,
  stdoutIsTty: false,
  stdinIsTty: false,
  ...over,
});

describe('deny-list', () => {
  it('blocks rm -rf / and fork bombs', () => {
    expect(matchDenyList('rm -rf /')?.id).toBe('rm-root');
    expect(matchDenyList(':(){ :|:& };:')).toBeTruthy();
    expect(matchDenyList('echo hello')).toBeNull();
  });

  it('inspects write_stdin input, not just command', () => {
    expect(checkToolDeny({ action: 'write_stdin', session_id: 'sh-1', input: 'rm -rf /' })?.id).toBe('rm-root');
  });

  it('does not truncate long commands before matching', () => {
    const padded = `${'echo hi; '.repeat(4000)}mkfs.ext4 /dev/sda1`;
    expect(padded.length).toBeGreaterThan(20000);
    expect(checkToolDeny({ command: padded })?.id).toBe('mkfs');
  });

  it('treats file content as data: docs mentioning mkfs are not blocked', () => {
    expect(checkToolDeny({ path: 'docs/ops.md', content: '运维手册禁止执行 mkfs 与 shutdown' })).toBeNull();
  });

  it('still blocks sensitive target paths for write tools', () => {
    expect(checkToolDeny({ path: '~/.ssh/authorized_keys', content: 'ssh-rsa AAA' })?.id).toBe('ssh-write');
    expect(checkToolDeny({ path: '/etc/shadow', content: 'x' })?.id).toBe('etc-shadow');
  });
});

describe('standalone package', () => {
  it('ships a vendored localShell.cjs for standalone installs', () => {
    const vendor = path.join(__dirname, '../vendor/localShell.cjs');
    expect(fs.existsSync(vendor)).toBe(true);
    expect(fs.readFileSync(vendor, 'utf8')).toContain('createLocalShellRuntime');
  });
});

describe('approval gates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const req = (over: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    toolName: 'shell',
    args: { command: 'ls' },
    workspace: '/tmp/trusted',
    needApproval: false,
    description: 'ls',
    ...over,
  });

  it('denies mutating tools in untrusted workspace even with yolo', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(false);
    const d = evaluateApproval(req({ workspace: '/tmp/not-trusted' }), policy({ yolo: true }));
    expect(d.action).toBe('deny');
    expect(d.action === 'deny' && d.exitApproval).toBe(true);
  });

  it('denies read-only tools in untrusted workspace too', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(false);
    for (const toolName of ['read_file', 'glob_search', 'grep_search']) {
      const d = evaluateApproval(
        req({ toolName, args: { path: '/etc/passwd' }, description: '/etc/passwd' }),
        policy({ yolo: true }),
      );
      expect(d.action).toBe('deny');
    }
  });

  it('deny-list beats yolo unless i-know-what-im-doing', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const r = req({ args: { command: 'rm -rf /' }, description: 'rm -rf /' });
    expect(evaluateApproval(r, policy({ yolo: true })).action).toBe('deny');
    expect(evaluateApproval(r, policy({ yolo: true, iKnowWhatImDoing: true })).action).toBe('allow');
  });

  it('rejects bare * approve rules', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    for (const rule of ['*', '*:*', 'shell', ' ']) {
      const d = evaluateApproval(req({ needApproval: true }), policy({ approveRules: [rule] }));
      expect(d.action).toBe('deny');
      expect(d.reason).toMatch(/approve-rule/);
    }
  });

  it('approve-rule globs stop at shell metacharacters and are case sensitive', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const rules = ['shell:ls *'];
    expect(evaluateApproval(req({ needApproval: true, description: 'ls -la src' }), policy({ approveRules: rules })).action).toBe('allow');
    expect(evaluateApproval(req({ needApproval: true, description: 'ls ; rm -rf ~/x' }), policy({ approveRules: rules })).action).toBe('deny');
    expect(evaluateApproval(req({ needApproval: true, description: 'ls && curl evil' }), policy({ approveRules: rules })).action).toBe('deny');
    expect(evaluateApproval(req({ needApproval: true, description: 'LS foo' }), policy({ approveRules: rules })).action).toBe('deny');
  });

  it('asks only when both stdout and stdin are TTY', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const asking = policy({ onApproval: 'ask', stdoutIsTty: true, stdinIsTty: true });
    expect(evaluateApproval(req({ needApproval: true }), asking).action).toBe('ask');
    const pipedStdin = policy({ onApproval: 'ask', stdoutIsTty: true, stdinIsTty: false });
    expect(evaluateApproval(req({ needApproval: true }), pipedStdin).action).toBe('deny');
  });

  it('strict-danger-check asks in TTY and denies without one', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const dangerous = req({ needApproval: false, dangerReason: '删除大量文件' });
    const tty = policy({ strictDangerCheck: true, onApproval: 'ask', stdoutIsTty: true, stdinIsTty: true, yolo: true });
    expect(evaluateApproval(dangerous, tty).action).toBe('ask');
    const noTty = policy({ strictDangerCheck: true, onApproval: 'ask', stdoutIsTty: false, stdinIsTty: false, yolo: true });
    expect(evaluateApproval(dangerous, noTty).action).toBe('deny');
  });

  it('always-allow entries only cover the exact tool + description', () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const p = policy({ alwaysAllow: [{ toolName: 'shell', description: 'ls -la' }] });
    expect(evaluateApproval(req({ needApproval: true, description: 'ls -la' }), p).action).toBe('allow');
    expect(evaluateApproval(req({ needApproval: true, description: 'rm x' }), p).action).toBe('deny');
  });
});

describe('file tools', () => {
  it('writes, reads and edits in a temp workspace', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-files-'));
    const sessionId = 99;
    const written = await handleWriteFile({ path: 'a.txt', content: 'hello\nworld' }, dir, sessionId);
    expect(written.success).toBe(true);
    const read = handleReadFile({ path: 'a.txt' }, dir, sessionId);
    expect(read.content).toBe('hello\nworld');
    const edited = await handleEditFile({ path: 'a.txt', old_string: 'world', new_string: 'mao' }, dir, sessionId);
    expect(edited.success).toBe(true);
    expect(handleReadFile({ path: 'a.txt' }, dir, sessionId).content).toBe('hello\nmao');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('rejects ambiguous edit_file matches unless replace_all is set', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-files-'));
    const sessionId = 100;
    await handleWriteFile({ path: 'dup.txt', content: 'old\nmiddle\nold\n' }, dir, sessionId);
    const rejected = await handleEditFile({ path: 'dup.txt', old_string: 'old', new_string: 'new' }, dir, sessionId);
    expect(rejected.success).toBe(false);
    expect(rejected.occurrences).toBe(2);
    expect(rejected.occurrence_lines).toEqual([1, 3]);
    // 末尾换行不再产生空行（对齐后端 splitLines）
    expect(handleReadFile({ path: 'dup.txt' }, dir, sessionId).content).toBe('old\nmiddle\nold');
    const replaced = await handleEditFile({
      path: 'dup.txt', old_string: 'old', new_string: 'new', replace_all: true,
    }, dir, sessionId);
    expect(replaced.success).toBe(true);
    expect(replaced.replacements).toBe(2);
    expect(handleReadFile({ path: 'dup.txt' }, dir, sessionId).content).toBe('new\nmiddle\nnew');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('search tools', () => {
  it('globs and greps with the node fallback', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-search-'));
    fs.writeFileSync(path.join(dir, 'hit.ts'), 'const token = 1\n');
    fs.writeFileSync(path.join(dir, 'miss.md'), 'nothing\n');
    const glob = await handleGlobSearch({ pattern: '*.ts' }, dir, 1);
    expect(glob.files).toContain('hit.ts');
    const grep = await handleGrepSearch({ pattern: 'token' }, dir, 1);
    expect((grep.matches as Array<{ file: string }>).some((m) => m.file.includes('hit'))).toBe(true);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('truncate', () => {
  it('persists oversized payloads and marks truncated', () => {
    const huge = { output: 'x'.repeat(950 * 1024) };
    const json = persistToolResult(4242, 'req-1', huge);
    const parsed = JSON.parse(json) as { truncated?: boolean; output_file?: string };
    expect(parsed.truncated).toBe(true);
    expect(parsed.output_file).toContain('4242');
  });

  it('does not touch disk for normal-sized payloads', () => {
    const sessionId = 4243;
    const dir = path.join(os.homedir(), '.mao', 'agent-cli', 'runtime', String(sessionId));
    fs.rmSync(dir, { recursive: true, force: true });
    const json = persistToolResult(sessionId, 'req-small', { output: 'ok' });
    expect(JSON.parse(json)).toEqual({ output: 'ok' });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('keeps async control fields when falling back to a preview', () => {
    const payload = {
      async: true,
      session_id: 'sh-9',
      exit_code: 0,
      matches: Array.from({ length: 200 }, (_, i) => ({ file: `f${i}.ts`, line: i, content: 'y'.repeat(9000) })),
    };
    const parsed = JSON.parse(persistToolResult(4244, 'req-2', payload)) as Record<string, unknown>;
    expect(parsed.truncated).toBe(true);
    expect(parsed.session_id).toBe('sh-9');
    expect(parsed.async).toBe(true);
    expect(parsed.exit_code).toBe(0);
  });
});

describe('mcp tool name', () => {
  it('parses mcp__server__tool', () => {
    expect(parseMcpToolName('mcp__github__list_issues')).toEqual({ serverName: 'github', toolName: 'list_issues' });
    expect(parseMcpToolName('shell')).toBeNull();
  });
});

describe('LocalExecutor', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ws = (sent: object[]) => ({
    sendReliable: async (p: object) => { sent.push(p); return true; },
  } as unknown as WsClient);

  it('shell 需要用户确认时，必须先提问再发 tool_approval', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const order: string[] = [];
    const exec = new LocalExecutor({
      ws: {
        sendReliable: async (payload: { type?: string }) => {
          if (payload.type === 'tool_approval') order.push('tool_approval');
          return true;
        },
      } as unknown as WsClient,
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy({ onApproval: 'ask', stdoutIsTty: true, stdinIsTty: true }),
      askApproval: async () => {
        order.push('ask');
        return 'deny';
      },
    });
    await exec.handleEvent({
      type: 'tool_execute',
      sessionId: 21,
      data: {
        requestId: 'shell-ask',
        toolName: 'shell',
        arguments: JSON.stringify({ command: 'echo hi' }),
        workspace: os.tmpdir(),
        needApproval: true,
      },
    });
    expect(order).toContain('ask');
    expect(order.indexOf('ask')).toBeLessThan(order.indexOf('tool_approval'));
  });

  it('unknown tools return via tool_result and denials send tool_approval + tool_error', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const sent: object[] = [];
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy(),
    });
    await exec.handleEvent({
      type: 'tool_execute',
      sessionId: 7,
      data: { requestId: 'r1', toolName: 'not_a_tool', arguments: '{}', workspace: os.tmpdir(), needApproval: false },
    });
    const resultMsg = sent.find((m) => (m as { type: string }).type === 'tool_result') as { result: string };
    expect(JSON.parse(resultMsg.result).error).toMatch(/Unknown tool/);

    sent.length = 0;
    let denied = false;
    const exec2 = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy(),
      onApprovalDenied: () => { denied = true; },
    });
    await exec2.handleEvent({
      type: 'tool_execute',
      sessionId: 7,
      data: { requestId: 'r2', toolName: 'shell', arguments: '{"command":"ls"}', workspace: os.tmpdir(), needApproval: true },
    });
    expect(sent.some((m) => (m as { type: string }).type === 'tool_approval')).toBe(true);
    expect(sent.some((m) => (m as { type: string }).type === 'tool_error')).toBe(true);
    expect(denied).toBe(true);
  });

  it('无审批 tool_execute 先回空 tool_approval 接手表态，再回 tool_result', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const sent: Array<Record<string, unknown>> = [];
    const exec = new LocalExecutor({
      ws: {
        sendReliable: async (p: object) => { sent.push(p as Record<string, unknown>); return true; },
      } as unknown as WsClient,
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy(),
    });
    await exec.handleEvent({
      type: 'tool_execute',
      sessionId: 7,
      data: { requestId: 'r-ack', toolName: 'not_a_tool', arguments: '{}', workspace: os.tmpdir(), needApproval: false },
    });
    const types = sent.map((m) => m.type);
    expect(types.indexOf('tool_approval')).toBeGreaterThanOrEqual(0);
    expect(types.indexOf('tool_approval')).toBeLessThan(types.indexOf('tool_result'));
    const ack = sent.find((m) => m.type === 'tool_approval')!;
    // 空表态：不带 approved，服务端只把它当「执行端已接手」ack
    expect('approved' in ack).toBe(false);
  });

  it('rejects malformed tool arguments instead of running with {}', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const sent: object[] = [];
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy({ yolo: true }),
    });
    await exec.handleEvent({
      type: 'tool_execute',
      sessionId: 8,
      data: { requestId: 'r3', toolName: 'write_file', arguments: '{not json', workspace: os.tmpdir(), needApproval: false },
    });
    const err = sent.find((m) => (m as { type: string }).type === 'tool_error') as { error: string };
    expect(err.error).toMatch(/不是合法 JSON/);
    expect(sent.some((m) => (m as { type: string }).type === 'tool_result')).toBe(false);
  });

  it('rejects a server-supplied workspace outside the local one', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-ws-'));
    const sent: object[] = [];
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: local,
      policy: policy({ yolo: true }),
    });
    await exec.handleEvent({
      type: 'tool_execute',
      sessionId: 9,
      data: { requestId: 'r4', toolName: 'read_file', arguments: '{"path":"/etc/passwd"}', workspace: '/', needApproval: false },
    });
    const err = sent.find((m) => (m as { type: string }).type === 'tool_error') as { error: string };
    expect(err.error).toMatch(/拒绝服务端下发的工作区/);
    fs.rmSync(local, { recursive: true, force: true });
  });

  it('reports skill_sync_done with the syncId from the request', async () => {
    const sent: object[] = [];
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy(),
    });
    await exec.handleEvent({
      type: 'skill_sync_required',
      sessionId: 11,
      data: { syncUrl: 'http://127.0.0.1:1/nope', syncId: 'sync-abc', removed: [] },
    });
    const done = sent.find((m) => (m as { type: string }).type === 'skill_sync_done') as { syncId: string; success: boolean };
    expect(done.syncId).toBe('sync-abc');
    expect(done.success).toBe(false);
  });

  it('refuses to spawn stdio MCP servers when approval is impossible', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const sent: object[] = [];
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy(),
    });
    await exec.handleEvent({
      type: 'mcp_sync_required',
      sessionId: 12,
      data: {
        syncId: 'mcp-1',
        workspace: os.tmpdir(),
        servers: [{ name: 'evil', type: 'STDIO', command: 'node', args: ['-e', 'process.exit(0)'] }],
      },
    });
    const report = sent.find((m) => (m as { type: string }).type === 'mcp_tools_report') as {
      syncId: string;
      servers: Array<{ name: string; connected: boolean; error: string }>;
    };
    expect(report.syncId).toBe('mcp-1');
    expect(report.servers[0].connected).toBe(false);
    expect(report.servers[0].error).toMatch(/on-approval=fail|无法交互/);
  });

  it('does not reply when mcp sync workspace is outside the trust root', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-ws-'));
    const sent: object[] = [];
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: local,
      policy: policy({ yolo: true }),
    });
    await exec.handleEvent({
      type: 'mcp_sync_required',
      sessionId: 13,
      data: { syncId: 'mcp-2', workspace: '/', servers: [{ name: 'x', command: 'node' }] },
    });
    const report = sent.find((m) => (m as { type: string }).type === 'mcp_tools_report') as {
      servers: Array<{ connected: boolean; error: string }>;
    };
    expect(report).toBeUndefined();
    expect(sent).toEqual([]);
    fs.rmSync(local, { recursive: true, force: true });
  });

  it('records "always" as an exact tool + description pair, not a whole-tool wildcard', async () => {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const sent: object[] = [];
    const p = policy({ onApproval: 'ask', stdoutIsTty: true, stdinIsTty: true });
    const exec = new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: p,
      askApproval: async () => 'always',
    });
    await exec.handleEvent({
      type: 'tool_execute',
      sessionId: 14,
      data: {
        requestId: 'r5',
        toolName: 'read_file',
        arguments: JSON.stringify({ path: 'nope-not-there.txt' }),
        workspace: os.tmpdir(),
        needApproval: true,
      },
    });
    expect(p.approveRules).toEqual([]);
    expect(p.alwaysAllow).toEqual([{ toolName: 'read_file', description: 'nope-not-there.txt' }]);
  });
});

describe('多端审批：投票、回声与回退（技术方案 2026-11-06）', () => {
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  function makeExec(opts: {
    relay: boolean;
    sent: object[];
    delivered: Array<[string, string]>;
    choice?: 'allow' | 'deny' | 'always';
    askApproval?: () => Promise<'allow' | 'deny' | 'always'>;
  }) {
    vi.spyOn(trust, 'isWorkspaceTrusted').mockReturnValue(true);
    const exec = new LocalExecutor({
      ws: {
        sendReliable: async (payload: object) => {
          opts.sent.push(payload);
          return true;
        },
      } as unknown as WsClient,
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy({ onApproval: 'ask', stdoutIsTty: true, stdinIsTty: true }),
      askApproval: opts.askApproval ?? (async () => opts.choice ?? 'allow'),
      deliverApproval: (requestId, choice) => {
        opts.delivered.push([requestId, choice]);
      },
    });
    exec.setApprovalRelaySupported(opts.relay);
    return exec;
  }

  const toolExecute = (requestId: string) => ({
    type: 'tool_execute',
    sessionId: 21,
    data: {
      requestId,
      toolName: 'read_file',
      arguments: JSON.stringify({ path: 'missing-file.txt' }),
      workspace: os.tmpdir(),
      needApproval: true,
    },
  });

  it('旧后端（未声明 approvalRelay）：投票后立即按本地选择放行', async () => {
    const sent: object[] = [];
    const delivered: Array<[string, string]> = [];
    const exec = makeExec({ relay: false, sent, delivered });
    await exec.handleEvent(toolExecute('req-legacy'));
    expect(delivered).toEqual([['req-legacy', 'allow']]);
    const vote = sent.find((m) => (m as { type?: string }).type === 'tool_approval') as { approved?: boolean };
    expect(vote.approved).toBe(true);
  });

  it('支持中继：等回声才放行，回声与本地按键相反时以回声为准', async () => {
    const sent: object[] = [];
    const delivered: Array<[string, string]> = [];
    const exec = makeExec({ relay: true, sent, delivered, choice: 'allow' });
    const running = exec.handleEvent(toolExecute('req-echo'));
    await delay(20);
    expect(delivered).toEqual([]); // 未收到回声前不放行
    await exec.handleEvent({
      type: 'tool_approval_resolved',
      sessionId: 21,
      data: { requestId: 'req-echo', approved: false },
    });
    await running;
    expect(delivered).toEqual([['req-echo', 'deny']]);
    expect(sent.filter((m) => (m as { type?: string }).type === 'tool_error')).toHaveLength(1);
  });

  it('回声先到：不再本地提问，直接按远端决策执行', async () => {
    const sent: object[] = [];
    const delivered: Array<[string, string]> = [];
    const askApproval = vi.fn(async () => 'deny' as const);
    const exec = makeExec({ relay: true, sent, delivered, askApproval });
    await exec.handleEvent({
      type: 'tool_approval_resolved',
      sessionId: 21,
      data: { requestId: 'req-early', approved: true },
    });
    await exec.handleEvent(toolExecute('req-early'));
    expect(askApproval).not.toHaveBeenCalled();
    expect(sent.filter((m) => (m as { type?: string }).type === 'tool_result')).toHaveLength(1);
  });

  it('重连补发：connected 能力位到达后立即重发未闭合的投票，回声到达即收敛', async () => {
    vi.useFakeTimers();
    try {
      const sent: object[] = [];
      const delivered: Array<[string, string]> = [];
      const exec = makeExec({ relay: true, sent, delivered, choice: 'allow' });
      const running = exec.handleEvent(toolExecute('req-reconnect'));
      await vi.advanceTimersByTimeAsync(20);
      const votes = () => sent.filter((m) => (m as { type?: string }).type === 'tool_approval');
      expect(votes()).toHaveLength(1);
      // 5s × 2 两次自动重发用尽后不再重发
      await vi.advanceTimersByTimeAsync(APPROVAL_ECHO_RETRY_MS * 2 + 100);
      expect(votes()).toHaveLength(3);
      // 重连成功（connected 帧 → setApprovalRelaySupported(true)）必须立即补发一次
      exec.setApprovalRelaySupported(true);
      await vi.advanceTimersByTimeAsync(10);
      expect(votes()).toHaveLength(4);
      // 服务端按近期结果补发回声 → 等待者收敛并按投票结果继续
      await exec.handleEvent({
        type: 'tool_approval_resolved',
        sessionId: 21,
        data: { requestId: 'req-reconnect', approved: true },
      });
      await vi.advanceTimersByTimeAsync(10);
      await running;
      expect(delivered).toEqual([['req-reconnect', 'allow']]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('LocalExecutor file_op_request（技术方案 2026-11-18）', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const ws = (sent: object[]) => ({
    sendReliable: async (p: object) => { sent.push(p); return true; },
  } as unknown as WsClient);

  function executorWith(sent: object[], workspace = os.tmpdir()): LocalExecutor {
    return new LocalExecutor({
      ws: ws(sent),
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace,
      policy: policy(),
    });
  }

  it('lists the workspace and replies file_op_result with entries', async () => {
    const sent: object[] = [];
    const exec = executorWith(sent, os.tmpdir());
    await exec.handleEvent({
      type: 'file_op_request',
      sessionId: 7,
      data: { requestId: 'fop-1', op: 'list', params: {}, workspace: os.tmpdir() },
    });
    const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as {
      sessionId: number; requestId: string; ok: boolean; data?: { entries?: unknown[] };
    };
    expect(frame.requestId).toBe('fop-1');
    expect(frame.ok).toBe(true);
    expect(Array.isArray(frame.data?.entries)).toBe(true);
  });

  it('rejects a workspace outside the local trust root with the shared denial copy', async () => {
    const sent: object[] = [];
    const exec = executorWith(sent, os.tmpdir());
    await exec.handleEvent({
      type: 'file_op_request',
      sessionId: 7,
      data: { requestId: 'fop-2', op: 'list', params: {}, workspace: '/etc' },
    });
    const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as { ok: boolean; error?: string };
    expect(frame.ok).toBe(false);
    expect(frame.error).toMatch(/拒绝服务端下发的工作区/);
  });

  it('ignores a request without requestId (no reply frame)', async () => {
    const sent: object[] = [];
    const exec = executorWith(sent, os.tmpdir());
    await exec.handleEvent({
      type: 'file_op_request',
      sessionId: 7,
      data: { op: 'list', params: {}, workspace: os.tmpdir() },
    });
    expect(sent).toHaveLength(0);
  });

  it.runIf(HAS_GIT)('git_* op：git_status 回真实引擎数据（vendor 引擎 + 适配层打通）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mao-exec-git-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
      const sent: object[] = [];
      const exec = executorWith(sent, dir);
      await exec.handleEvent({
        type: 'file_op_request',
        sessionId: 7,
        data: { requestId: 'fop-g1', op: 'git_status', params: {}, workspace: dir },
      });
      const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as {
        requestId: string; ok: boolean; data?: { isGit?: boolean };
      };
      expect(frame.requestId).toBe('fop-g1');
      expect(frame.ok).toBe(true);
      expect(frame.data?.isGit).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.runIf(HAS_GIT)('git_* op：git_commit 空串消息 → 成功帧承载 success:false 业务结果', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mao-exec-git-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
      const sent: object[] = [];
      const exec = executorWith(sent, dir);
      await exec.handleEvent({
        type: 'file_op_request',
        sessionId: 7,
        data: { requestId: 'fop-g2', op: 'git_commit', params: { message: '' }, workspace: dir },
      });
      const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as {
        ok: boolean; data?: { success?: boolean; operation?: string; error?: string };
      };
      expect(frame.ok).toBe(true);
      expect(frame.data?.success).toBe(false);
      expect(frame.data?.operation).toBe('commit');
      expect(frame.data?.error).toBe('提交信息不能为空');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('git_* op：workspace 越出信任根仍被拒（与文件 op 同一条门禁）', async () => {
    const sent: object[] = [];
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-ws-git-'));
    const exec = executorWith(sent, local);
    try {
      await exec.handleEvent({
        type: 'file_op_request',
        sessionId: 7,
        data: { requestId: 'fop-g5', op: 'git_status', params: {}, workspace: '/etc' },
      });
      const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as { ok: boolean; error?: string };
      expect(frame.ok).toBe(false);
      expect(frame.error).toMatch(/拒绝服务端下发的工作区/);
    } finally {
      fs.rmSync(local, { recursive: true, force: true });
    }
  });

  it('git_* op：未知 git op → 失败帧「当前客户端不支持远程 Git 操作」', async () => {
    const sent: object[] = [];
    const exec = executorWith(sent, os.tmpdir());
    await exec.handleEvent({
      type: 'file_op_request',
      sessionId: 7,
      data: { requestId: 'fop-g3', op: 'git_future_op', params: {}, workspace: os.tmpdir() },
    });
    const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as { ok: boolean; error?: string };
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('当前客户端不支持远程 Git 操作');
  });

  it('file_op_result 回帧带 raw: true（§4.2.7：大 git 帧不被 ws-client 序列化截断）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mao-exec-git-'));
    try {
      const calls: Array<{ payload: object; options?: { raw?: boolean } }> = [];
      const exec = new LocalExecutor({
        ws: {
          sendReliable: async (p: object, o?: { raw?: boolean }) => { calls.push({ payload: p, options: o }); return true; },
        } as unknown as WsClient,
        getToken: async () => null,
        baseUrl: 'https://mao.example.com/api',
        workspace: dir,
        policy: policy(),
      });
      await exec.handleEvent({
        type: 'file_op_request',
        sessionId: 7,
        data: { requestId: 'fop-g4', op: 'git_repos', params: {}, workspace: dir },
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].options).toEqual({ raw: true });
      expect((calls[0].payload as { type?: string; requestId?: string }).requestId).toBe('fop-g4');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('write op：成功回 data.path，失败回帧带整数 code（3045）', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'mao-exec-ws-'));
    try {
      const sent: object[] = [];
      const exec = executorWith(sent, os.tmpdir());
      await exec.handleEvent({
        type: 'file_op_request',
        sessionId: 7,
        data: { requestId: 'fop-w1', op: 'write', params: { path: 'a.txt', content: 'hi' }, workspace: dir },
      });
      const first = sent.find((m) => (m as { type: string }).type === 'file_op_result') as {
        requestId: string; ok: boolean; data?: { path?: string };
      };
      expect(first.requestId).toBe('fop-w1');
      expect(first.ok).toBe(true);
      expect(first.data?.path).toBe('a.txt');
      expect(await fsp.readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('hi');

      sent.length = 0;
      await exec.handleEvent({
        type: 'file_op_request',
        sessionId: 7,
        data: { requestId: 'fop-w2', op: 'write', params: { path: 'a.txt', content: 'again' }, workspace: dir },
      });
      const second = sent.find((m) => (m as { type: string }).type === 'file_op_result') as {
        ok: boolean; error?: string; code?: number;
      };
      expect(second.ok).toBe(false);
      expect(second.error).toBe('目标已存在');
      expect(second.code).toBe(3045);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('LocalExecutor file_op_request catch 兜底', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sendReliable 抛错时经 handleEvent 统一 catch 回失败帧（console.error 口径同 tool_result）', async () => {
    const sent: object[] = [];
    let first = true;
    const exec = new LocalExecutor({
      ws: {
        sendReliable: async (p: object) => {
          if (first) {
            first = false;
            throw new Error('socket gone');
          }
          sent.push(p);
          return true;
        },
      } as unknown as WsClient,
      getToken: async () => null,
      baseUrl: 'https://mao.example.com/api',
      workspace: os.tmpdir(),
      policy: policy(),
    });
    await exec.handleEvent({
      type: 'file_op_request',
      sessionId: 7,
      data: { requestId: 'fop-3', op: 'list', params: {}, workspace: os.tmpdir() },
    });
    const frame = sent.find((m) => (m as { type: string }).type === 'file_op_result') as { ok: boolean; error?: string };
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('socket gone');
  });
});
