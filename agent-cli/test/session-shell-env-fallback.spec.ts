/**
 * 会话 shell 环境包注入面回归（技术方案 2026-12-04 §5.2）。
 *
 * 守护两条容易在「类型收窄」时静默退化的行为：
 * 1. `applyShellEnv` 钩子返回 false（无环境包 / 旧后端）时，vendored 运行时必须仍从
 *    `ctx.workspace` 兜底写入 `MAO_SESSION_WORKSPACE`——agent-cli 的钩子只读 `ctx.shellEnv`
 *    并不影响这一点，`ctx` 是原样传入的完整对象，其类型注解只约束编译期；
 * 2. `applyShellEnv` 钩子返回 true（有环境包）时，会话标识由环境包写入，兜底分支不执行。
 *
 * 用假 spawn 截获 stdin 写入，不依赖本机 bash。
 */
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const require = createRequire(__filename);
const { createLocalShellRuntime } = require('../vendor/localShell.cjs') as {
  createLocalShellRuntime: (opts?: Record<string, unknown>) => {
    handle: (args: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<Record<string, unknown>>;
    closeAll: () => void;
  };
};

interface FakeProc extends EventEmitter {
  pid: number;
  stdin: { write: (d: string) => void; end: () => void };
  stdout: EventEmitter & { setEncoding: () => void };
  stderr: EventEmitter & { setEncoding: () => void };
  kill: () => void;
  exitCode: number | null;
  killed: boolean;
  signalCode: string | null;
}

function makeFakeSpawn(writes: string[]) {
  return (): FakeProc => {
    const proc = new EventEmitter() as FakeProc;
    proc.pid = 4242;
    proc.exitCode = null;
    proc.killed = false;
    proc.signalCode = null;
    proc.kill = () => {};
    proc.stdout = new EventEmitter() as FakeProc['stdout'];
    proc.stdout.setEncoding = () => {};
    proc.stderr = new EventEmitter() as FakeProc['stderr'];
    proc.stderr.setEncoding = () => {};
    proc.stdin = {
      write: (data: string) => {
        writes.push(data);
        // 命中结束标记即回一帧输出，让命令立即完成
        const marker = /__CMD_DONE_[A-Za-z0-9]+__/.exec(data);
        if (marker) setTimeout(() => proc.stdout.emit('data', `${marker[0]} 0\n`), 0);
      },
      end: () => {},
    };
    return proc;
  };
}

function makeRuntime(writes: string[], applyShellEnv: (session: { writeStdin(d: string): void }, ctx: Record<string, unknown>) => boolean) {
  return createLocalShellRuntime({
    buildEnv: async () => ({ PATH: '/usr/bin', TERM: 'dumb', PS1: '' }),
    spawn: makeFakeSpawn(writes),
    applyShellEnv,
    resolveOutput: () => ({ absPath: '/tmp/mao-shell-env-test.out', displayPath: '/tmp/mao-shell-env-test.out' }),
    idleTimeoutMs: 5_000,
    // 固定 bash 协议：断言写的是 `export` / `unset`（POSIX 口径）。不注入的话 Windows 宿主
    // 解析出 PowerShell，envSet/envUnset 语法不同，用例会把平台差异误判成回归
    protocol: {
      command: 'bash', args: ['--norc', '--noprofile'], isPowerShell: false,
      commandDone: (m: string) => `echo "${m} $?"`,
      markerEcho: (m: string) => `echo ${m}`,
      chdir: (d: string) => `cd '${d}'`,
      envSet: (n: string, v: string) => `export ${n}='${v}'`,
      envUnset: (n: string) => `unset ${n}`,
    },
  });
}

const runtimes: Array<{ closeAll: () => void }> = [];

afterEach(() => {
  for (const rt of runtimes.splice(0)) {
    try {
      rt.closeAll();
    } catch {
      // 清理失败不影响断言
    }
  }
});

describe('会话 shell 环境包：无包时 workspace 兜底', () => {
  it('钩子只读 ctx.shellEnv 并返回 false 时，仍写入 ctx.workspace 的 MAO_SESSION_WORKSPACE', async () => {
    const writes: string[] = [];
    // 与 agent-cli/src/local/tools/shell.ts 的钩子同形：只关心 shellEnv，读不到就返回 false
    const runtime = makeRuntime(writes, (session, ctx) => {
      if (ctx == null || ctx.shellEnv == null) return false;
      session.writeStdin("export MAO_TOKEN='from-bundle'\n");
      return true;
    });
    runtimes.push(runtime);

    await runtime.handle(
      { action: 'exec', command: 'echo hi' },
      { conversationId: 7701, workspace: '/tmp/ws-trusted', needApproval: false, shellEnv: null },
    );

    const joined = writes.join('');
    // 运行时经 path.resolve 归一工作区（Windows 上 '/tmp/…' 落到当前盘符），期望值现算不写死形态
    expect(joined).toContain(`export MAO_SESSION_WORKSPACE='${resolve('/tmp/ws-trusted')}'`);
    expect(joined).toContain("export MAO_SESSION_ID='7701'");
  });

  it('没有工作区时显式 unset，不残留上一轮的值', async () => {
    const writes: string[] = [];
    const runtime = makeRuntime(writes, () => false);
    runtimes.push(runtime);

    await runtime.handle(
      { action: 'exec', command: 'echo hi' },
      { conversationId: 7701, needApproval: false, shellEnv: null },
    );

    expect(writes.join('')).toContain('unset MAO_SESSION_WORKSPACE');
  });
});

describe('会话 shell 环境包：有包时走包内值', () => {
  it('钩子返回 true 时不再执行兜底写入（会话标识由环境包负责）', async () => {
    const writes: string[] = [];
    const runtime = makeRuntime(writes, (session, ctx) => {
      if (ctx?.shellEnv == null) return false;
      const bundle = ctx.shellEnv as { env: Record<string, string> };
      for (const [key, value] of Object.entries(bundle.env)) {
        session.writeStdin(`export ${key}='${value}'\n`);
      }
      return true;
    });
    runtimes.push(runtime);

    await runtime.handle(
      { action: 'exec', command: 'echo hi' },
      {
        conversationId: 7701,
        workspace: '/tmp/ws-trusted',
        needApproval: false,
        shellEnv: { sessionId: 7701, env: { MAO_SESSION_ID: '7701', MAO_SESSION_WORKSPACE: '/from/bundle' }, unset: [] },
      },
    );

    const joined = writes.join('');
    expect(joined).toContain("export MAO_SESSION_WORKSPACE='/from/bundle'");
    // 兜底分支未执行：不存在来自 ctx.workspace 的第二次写入
    expect(joined).not.toContain("export MAO_SESSION_WORKSPACE='/tmp/ws-trusted'");
  });
});
