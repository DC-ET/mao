import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRepl, handleSlash, type ReplOptions } from '../src/repl/repl';
import { PendingAttachments, type PendingAttachment } from '../src/session/attachments';
import type { SessionRunner } from '../src/session/session-runner';
import { SEND_FAILED_ERROR } from '../src/session/session-runner';
import type { RunResult } from '../src/render/types';
import type { InkTuiRenderer } from '../src/tui/ink-renderer';
import type { TuiHandle } from '../src/tui/types';

const tick = () => new Promise((r) => setTimeout(r, 15));

interface Deferred {
  resolve: () => void;
  promise: Promise<void>;
}
function makeDeferred(): Deferred {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { resolve, promise };
}

interface AttachHarness {
  opts: ReplOptions;
  runPrompt: ReturnType<typeof vi.fn>;
  prepare: ReturnType<typeof vi.fn>;
  ensureSession: ReturnType<typeof vi.fn>;
  attachments: PendingAttachments;
  hints: string[];
  prints: Array<{ text: string; tone?: string }>;
  handlers: () => { onSubmit: (t: string) => void };
  state: { busy: boolean };
  statusTexts: string[];
  aborts: number;
  counts: number[];
  exit: () => Promise<void>;
}

function att(name: string, i = 0): PendingAttachment {
  return { path: `/tmp/${name}`, name, size: 100 + i };
}

function setup(runPromptImpl?: () => Promise<RunResult>): AttachHarness {
  const state = { busy: false };
  const hints: string[] = [];
  const prints: Array<{ text: string; tone?: string }> = [];
  const statusTexts: string[] = [];
  const counts: number[] = [];
  let aborts = 0;
  let handlers: { onSubmit: (t: string) => void } = null as never;
  let requestExitResolve: (() => void) | null = null;

  const runPrompt = vi.fn(runPromptImpl ?? (async () => ({ status: 'COMPLETED', error: undefined }) as unknown as RunResult));
  const prepare = vi.fn(async (items: readonly PendingAttachment[]) => ({
    refs: items.map((i) => ({ path: `/srv/incoming/${i.name}`, name: i.name })),
    failures: [],
  }));
  const ensureSession = vi.fn(async () => undefined);

  const runner = {
    isRunning: () => state.busy,
    runPrompt,
    cancel: vi.fn(async () => undefined),
    getSession: () => ({ id: 1 }),
  } as unknown as SessionRunner;

  const renderer = {
    announce: (s: string) => hints.push(s),
    print: (s: string, tone?: string) => prints.push({ text: s, tone }),
    clearTransient: () => undefined,
    noteUser: () => undefined,
    startRound: () => undefined,
    setStatusText: (s: string) => statusTexts.push(s),
    abortRound: () => { aborts++; },
    setPendingAttachmentCount: (n: number) => counts.push(n),
    setInputHandlers: (h: { onSubmit: (t: string) => void }) => { handlers = h; },
  } as unknown as InkTuiRenderer;

  const attachments = new PendingAttachments();

  const opts: ReplOptions = {
    runner,
    renderer,
    tuiHandle: { clearAll: () => undefined, unmount: () => undefined } as unknown as TuiHandle,
    resolveModel: async () => 7,
    onExit: async () => { requestExitResolve?.(); },
    ensureSession,
    attachments,
    prepareAttachments: prepare,
    listSubagents: async () => [],
  };

  const done = new Promise<void>((resolve) => { requestExitResolve = resolve; });

  return {
    opts,
    runPrompt,
    prepare,
    ensureSession,
    attachments,
    hints,
    prints,
    handlers: () => handlers,
    state,
    statusTexts,
    get aborts() { return aborts; },
    counts,
    exit: () => done,
  };
}

describe('/attach slash command', () => {
  function slashSetup() {
    const attachments = new PendingAttachments();
    const hints: string[] = [];
    const prints: Array<{ text: string; tone?: string }> = [];
    const opts: ReplOptions = {
      runner: {
        isRunning: () => false,
        getTodos: () => [],
        getContext: () => ({}),
        getSession: () => ({ id: 11 }),
      } as unknown as SessionRunner,
      renderer: {
        getVerboseTools: () => false,
        setVerboseTools: () => undefined,
        getThinking: () => false,
        setThinking: () => undefined,
        getLastAssistantText: () => '',
        setPendingAttachmentCount: () => undefined,
      } as unknown as InkTuiRenderer,
      tuiHandle: { clearAll: () => undefined, unmount: () => undefined } as unknown as TuiHandle,
      resolveModel: async () => 7,
      onExit: async () => undefined,
      attachments,
    };
    const run = (text: string) => handleSlash(text, opts, { clear: () => undefined, length: 0, push: () => 0, shift: () => undefined, list: () => [] } as never, {
      hint: (s) => hints.push(s),
      print: (s, tone) => prints.push({ text: s, tone }),
    });
    return { attachments, hints, prints, run, opts };
  }

  it('registers files, lists, removes and clears', async () => {
    const t = slashSetup();
    // 用真实存在的临时文件：normalizeAttachPath 会 stat + realpath
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-repl-'));
    const a = path.join(dir, 'a.png');
    const b = path.join(dir, 'b.xlsx');
    fs.writeFileSync(a, 'a');
    fs.writeFileSync(b, 'b');
    try {
      await t.run(`/attach ${JSON.stringify(a)} ${JSON.stringify(b)}`);
      expect(t.attachments.size).toBe(2);
      expect(t.prints.map((p) => p.text).join('\n')).toContain('已登记 a.png');
      expect(t.prints.map((p) => p.text).join('\n')).toContain('已登记 b.xlsx');
      expect(t.hints.join('\n')).toContain('待发附件 2 个');

      t.prints.length = 0;
      await t.run('/attach');
      const listed = t.prints.map((p) => p.text).join('\n');
      expect(listed).toContain('待发附件 2 个');
      expect(listed).toContain('a.png');

      await t.run('/attach rm 2');
      expect(t.attachments.size).toBe(1);
      expect(t.hints.join('\n')).toContain('已移除 b.xlsx');

      await t.run('/attach rm 5');
      expect(t.prints.map((p) => p.text).join('\n')).toContain('序号越界');

      await t.run('/attach clear');
      expect(t.attachments.size).toBe(0);
      expect(t.hints.join('\n')).toContain('已清空 1 个待发附件');

      await t.run('/attach clear');
      expect(t.hints.join('\n')).toContain('(没有待发附件)');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports bad paths per file without blocking the rest', async () => {
    const t = slashSetup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-repl-'));
    const ok = path.join(dir, 'ok.png');
    fs.writeFileSync(ok, 'ok');
    try {
      await t.run(`/attach /no/such/file.png ${JSON.stringify(ok)}`);
      expect(t.attachments.size).toBe(1);
      const all = t.prints.map((p) => p.text).join('\n');
      expect(all).toContain('未登记 /no/such/file.png');
      expect(all).toContain('文件不存在或不是普通文件');
      expect(all).toContain('已登记 ok.png');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps tabs and repeated spaces in the raw argument', async () => {
    const t = slashSetup();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-repl-'));
    // 目录名带连续空格：如果参数被预折叠，stat 就找不到
    const sub = path.join(dir, 'with  double');
    fs.mkdirSync(sub);
    const f = path.join(sub, 'file.png');
    fs.writeFileSync(f, 'x');
    const plain = path.join(dir, 'plain.png');
    fs.writeFileSync(plain, 'p');
    try {
      await t.run(`/attach  ${JSON.stringify(f)}\t${JSON.stringify(plain)}`);
      expect(t.attachments.size).toBe(2);
      const names = t.attachments.list().map((i) => i.name);
      expect(names).toContain('file.png');
      expect(names).toContain('plain.png');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('says unsupported when attachments are not injected', async () => {
    const t = slashSetup();
    (t.opts as { attachments?: unknown }).attachments = undefined;
    await t.run('/attach /tmp/a.png');
    expect(t.prints.map((p) => p.text).join('\n')).toContain('当前模式不支持附件');
  });
});

describe('/subagents slash command', () => {
  it('requires a session first', async () => {
    const opts: ReplOptions = {
      runner: { isRunning: () => false, getSession: () => null } as unknown as SessionRunner,
      renderer: {} as unknown as InkTuiRenderer,
      tuiHandle: { clearAll: () => undefined, unmount: () => undefined } as unknown as TuiHandle,
      resolveModel: async () => 7,
      onExit: async () => undefined,
      listSubagents: async () => [],
    };
    const prints: string[] = [];
    await handleSlash('/subagents', opts, null as never, { hint: () => undefined, print: (s) => prints.push(s) });
    expect(prints.join('\n')).toContain('尚未创建会话');
  });

  it('prints the table and surfaces errors without breaking the REPL', async () => {
    const listSubagents = vi.fn(async () => [
      { id: 1, title: '调研', phase: 'RUNNING', createdAt: new Date().toISOString(), agentType: 'research' },
    ]);
    const opts: ReplOptions = {
      runner: { isRunning: () => false, getSession: () => ({ id: 11 }) } as unknown as SessionRunner,
      renderer: {} as unknown as InkTuiRenderer,
      tuiHandle: { clearAll: () => undefined, unmount: () => undefined } as unknown as TuiHandle,
      resolveModel: async () => 7,
      onExit: async () => undefined,
      listSubagents,
    };
    const prints: string[] = [];
    const run = () => handleSlash('/subagents', opts, null as never, { hint: () => undefined, print: (s) => prints.push(s) });
    await run();
    expect(prints.join('\n')).toContain('子代理（1）');
    expect(prints.join('\n')).toContain('调研');

    prints.length = 0;
    (opts as { listSubagents?: unknown }).listSubagents = undefined;
    await run();
    expect(prints.join('\n')).toContain('当前模式不支持查看子代理');

    prints.length = 0;
    (opts as { listSubagents?: unknown }).listSubagents = async () => { throw new Error('boom'); };
    await run();
    expect(prints.join('\n')).toContain('boom');
  });
});

describe('runOne with attachments', () => {
  it('calls ensureSession → prepareAttachments → runPrompt with the joined content', async () => {
    const t = setup();
    t.attachments.add(att('a.png'));
    t.attachments.add(att('b.xlsx', 1));
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('看看这两个文件');
    await tick();
    await tick();
    expect(t.ensureSession).toHaveBeenCalled();
    expect(t.prepare).toHaveBeenCalled();
    expect(t.runPrompt).toHaveBeenCalledWith('看看这两个文件\n@{/srv/incoming/a.png}@ @{/srv/incoming/b.xlsx}@', undefined);
    // 正常送达：不回填
    expect(t.attachments.size).toBe(0);
    expect(t.counts.at(-1)).toBe(0);
    await t.handlers && (t.opts.onExit(), t.exit());
  });

  it('never calls prepareAttachments when there is nothing pending', async () => {
    const t = setup();
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('plain message');
    await tick();
    await tick();
    expect(t.prepare).not.toHaveBeenCalled();
    expect(t.runPrompt).toHaveBeenCalledWith('plain message', undefined);
    await (t.opts.onExit(), t.exit());
  });

  it('restores attachments when ensureSession fails and aborts the round', async () => {
    const t = setup();
    (t.ensureSession as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('create failed'));
    t.attachments.add(att('a.png'));
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('hello');
    await tick();
    await tick();
    expect(t.attachments.size).toBe(1);
    expect(t.aborts).toBe(1);
    expect(t.runPrompt).not.toHaveBeenCalled();
    await (t.opts.onExit(), t.exit());
  });

  it('restores attachments when prepareAttachments throws', async () => {
    const t = setup();
    (t.prepare as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('network down'));
    t.attachments.add(att('a.png'));
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('hello');
    await tick();
    await tick();
    expect(t.attachments.size).toBe(1);
    expect(t.runPrompt).not.toHaveBeenCalled();
    await (t.opts.onExit(), t.exit());
  });

  it('sends the remaining refs when some files fail and does not refill them', async () => {
    const t = setup();
    (t.prepare as ReturnType<typeof vi.fn>).mockImplementation(async (items: readonly PendingAttachment[]) => ({
      refs: items.filter((i) => i.name !== 'bad.zip').map((i) => ({ path: `/srv/${i.name}`, name: i.name })),
      failures: items.filter((i) => i.name === 'bad.zip').map((i) => ({ name: i.name, reason: '文件大小超过限制: 1024MB' })),
    }));
    t.attachments.add(att('bad.zip'));
    t.attachments.add(att('ok.zip', 1));
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('look');
    await tick();
    await tick();
    expect(t.prints.map((p) => p.text).join('\n')).toContain('未加入 bad.zip');
    expect(t.prints.map((p) => p.text).join('\n')).toContain('已附加 1 个文件：ok.zip');
    expect(t.runPrompt).toHaveBeenCalledWith('look\n@{/srv/ok.zip}@', undefined);
    // 失败的文件不回填（避免反复跟着发送）
    expect(t.attachments.size).toBe(0);
    await (t.opts.onExit(), t.exit());
  });

  it('restores attachments when the message never reached the server', async () => {
    const t = setup(async () => ({ status: 'FAILED', error: SEND_FAILED_ERROR } as unknown as RunResult));
    t.attachments.add(att('a.png'));
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('hello');
    await tick();
    await tick();
    expect(t.attachments.size).toBe(1);
    expect(t.prints.map((p) => p.text).join('\n')).toContain('消息未发出');
    await (t.opts.onExit(), t.exit());
  });

  it('does not restore after server-side terminal states', async () => {
    for (const status of ['COMPLETED', 'FAILED', 'CANCELLED']) {
      const t = setup(async () => ({ status } as unknown as RunResult));
      t.attachments.add(att('a.png'));
      void runRepl(t.opts).catch(() => undefined);
      await tick();
      t.handlers().onSubmit('hello');
      await tick();
      await tick();
      expect(t.attachments.size).toBe(0);
      await (t.opts.onExit(), t.exit());
    }
  });

  it('shows the upload progress on the status line and restores the round text after', async () => {
    const t = setup();
    t.attachments.add(att('a.png'));
    void runRepl(t.opts).catch(() => undefined);
    await tick();
    t.handlers().onSubmit('hello');
    await tick();
    await tick();
    expect(t.statusTexts[0]).toBe('正在附加 1 个文件…');
    expect(t.statusTexts.at(-1)).toBe('思考中…');
    await (t.opts.onExit(), t.exit());
  });

  it('clears pending attachments when /resume switches sessions', async () => {
    const switched = vi.fn(async () => ({ id: 22, title: 'other' }));
    const attachments = new PendingAttachments();
    attachments.add(att('a.png'));
    const hints: string[] = [];
    const opts: ReplOptions = {
      runner: { isRunning: () => false, getSession: () => ({ id: 1 }), snapshotIsActive: false } as unknown as SessionRunner,
      renderer: {
        getVerboseTools: () => false,
        setThinking: () => undefined,
        getLastAssistantText: () => '',
        setPendingAttachmentCount: () => undefined,
      } as unknown as InkTuiRenderer,
      tuiHandle: { clearAll: () => undefined, unmount: () => undefined } as unknown as TuiHandle,
      resolveModel: async () => 7,
      onExit: async () => undefined,
      attachments,
      switchSession: switched,
      listSwitchableSessions: async () => [{ id: 22, title: 'other' }],
      pickSession: async () => 22,
    };
    await handleSlash('/resume 22', opts, null as never, { hint: (s) => hints.push(s), print: () => undefined });
    expect(switched).toHaveBeenCalledWith(22);
    expect(attachments.size).toBe(0);
    expect(hints.join('\n')).toContain('待发附件已清空（切换会话）');
  });
});
