import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { formatRuntimeDisplay, requireBash, resolveShellOutputDir, ensureDir } from '../paths';
import { resolveSandboxPath } from '../sandbox';

const requireFromHere = createRequire(__filename);

export interface LocalShellRuntime {
  handle: (
    args: Record<string, unknown>,
    ctx: {
      conversationId: number;
      workspace?: string;
      needApproval: boolean;
      approve?: (description: string) => Promise<boolean>;
      /** 会话 shell 环境包（技术方案 2026-12-04）：存在时每条命令前整包 export，与 CLOUD 同注入面。 */
      shellEnv?: unknown | null;
    },
  ) => Promise<Record<string, unknown>>;
  closeAll: () => void;
}

/**
 * 只解析包内 vendor/localShell.cjs。历史实现还会回退到 process.cwd() 下的
 * desktop/electron/localShell.cjs —— 在任意第三方仓库里启动 CLI 就会 require 该仓库的文件。
 */
function resolveLocalShellPath(): string {
  const vendored = path.resolve(__dirname, '../../../vendor/localShell.cjs');
  if (!fs.existsSync(vendored)) {
    throw new Error(`找不到包内 vendor/localShell.cjs（${vendored}），请重新安装 mao-agent`);
  }
  return vendored;
}

let cachedLoginPath: string | null = null;

/**
 * 从登录 shell 取 PATH：mao-agent 可能被 cron / 其他 Agent 的非登录 shell 拉起，
 * 此时 process.env.PATH 缺少 nvm / brew / cargo 等用户工具目录。
 * 用 execFile 传参数组（不拼接命令字符串）避免 $SHELL 内容被当命令执行。
 */
async function resolveLoginPath(): Promise<string> {
  if (cachedLoginPath != null) return cachedLoginPath;
  const currentPath = process.env.PATH ?? '';
  const shell = process.env.SHELL;
  if (process.platform === 'win32' || !shell || !path.isAbsolute(shell)) {
    cachedLoginPath = currentPath;
    return cachedLoginPath;
  }
  const resolved = await new Promise<string>((resolve) => {
    execFile(
      shell,
      ['-l', '-c', 'printf %s "$PATH"'],
      { timeout: 5000, env: { ...process.env, TERM: 'dumb' } },
      (err, stdout) => resolve(err ? currentPath : (stdout.trim() || currentPath)),
    );
  });
  cachedLoginPath = resolved;
  return resolved;
}

export function createCliShellRuntime(): LocalShellRuntime {
  const bashPath = requireBash();
  const mod = requireFromHere(resolveLocalShellPath()) as {
    createLocalShellRuntime: (opts: Record<string, unknown>) => LocalShellRuntime;
    resolveShellProtocol: () => {
      envSet(name: string, value: string): string;
      envUnset(name: string): string;
    };
    applySessionShellEnv: (
      session: { writeStdin(data: string): void },
      protocol: { envSet(name: string, value: string): string; envUnset(name: string): string },
      bundle: unknown,
      askpassDir: string,
    ) => number;
  };
  const askpassDir = path.join(resolveShellOutputDir(0), '..', 'shell-env');
  const runtime = mod.createLocalShellRuntime({
    // 会话 shell 环境包（技术方案 2026-12-04）：与 CLOUD / 桌面同注入面——
    // 服务端随 tool_execute 下发的 MAO_TOKEN（短效 shell JWT）/ ECP_TOKEN / 三级变量等
    // 在每条命令前整包 export；无包时退回纯本机 process.env（旧后端）。
    buildEnv: async () => ({ ...process.env, PATH: await resolveLoginPath(), TERM: 'dumb', PS1: '' }),
    applyShellEnv: (
      session: { writeStdin(data: string): void },
      // ctx 是 runtime 原样传入的完整对象（conversationId / workspace / approve 等）。
      // 这里只声明本钩子用到的字段，但**不要**据此认为兜底分支拿不到 workspace：
      // 返回 false 时 runtime 会用 ctx.workspace 写 MAO_SESSION_WORKSPACE。
      ctx: { shellEnv?: unknown | null; workspace?: string; conversationId?: number },
    ) => {
      if (ctx == null || ctx.shellEnv == null) return false;
      mod.applySessionShellEnv(session, mod.resolveShellProtocol(), ctx.shellEnv, askpassDir);
      return true;
    },
    // vendor/localShell.cjs 固定 spawn('bash')，这里替换成已校验存在的绝对路径。
    spawn: (command: string, args: string[], options: Record<string, unknown>) =>
      spawn(command === 'bash' ? bashPath : command, args, options as never),
    resolveOutput: (maoSessionId: number, shellId: string) => {
      const fileName = `${shellId}.out`;
      const dir = resolveShellOutputDir(maoSessionId || 0);
      ensureDir(dir);
      return {
        absPath: path.join(dir, fileName),
        displayPath: formatRuntimeDisplay(maoSessionId || 0, 'shellOutput', fileName),
      };
    },
  });
  return {
    closeAll: () => runtime.closeAll(),
    handle: async (args, ctx) => {
      // workdir 会成为子 shell 的 cwd，必须与文件工具一样受沙箱约束。
      if (typeof args.workdir === 'string' && args.workdir.trim() !== '') {
        try {
          resolveSandboxPath(args.workdir, ctx.workspace, ctx.conversationId);
        } catch (e) {
          return { error: e instanceof Error ? e.message : String(e) };
        }
      }
      return runtime.handle(args, ctx);
    },
  };
}
