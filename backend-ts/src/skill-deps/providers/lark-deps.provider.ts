import { execFile as execFileCb } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { harnessLog } from '../../harness/log.js';
import type { SkillDepsItem, SkillDepsProvider } from '../skill-deps.types.js';

const execFile = promisify(execFileCb);

/** 与技能 frontmatter name（skills/bundled/lark-cli/SKILL.md）一致。 */
export const LARK_DEPS_SKILL_NAME = 'lark-cli';

/**
 * 官方 Go 二进制默认路径：与 `skills/bundled/lark-cli/bin/lark-uat-shim.js` 的
 * `LARK_CLI_BIN` 默认值、`Dockerfile.runtime` 的预装路径三处一致。
 */
export const DEFAULT_LARK_CLI_BIN = '/usr/local/lib/lark-cli/lark-cli';

/** PATH 上的入口必须是本技能的 shim（负责 ECP→UAT 注入），不能是官方二进制直连。 */
const SHIM_BASENAME = 'lark-uat-shim.js';

export const LARK_DEPS_INSTALL_CONFIRM =
  '将在服务器上安装 lark-cli：从 npmmirror 拉取官方二进制（约 47MB）写入 /usr/local/lib/lark-cli，并把 ECP→UAT shim 安装到全局 PATH。确认开始？';

/** 仓库内置技能目录（含 scripts/install-lark-cli.sh 与 shim 的 package.json）；src 与 dist 层级同深。 */
export function bundledLarkSkillDir(): string {
  return fileURLToPath(new URL('../../../../skills/bundled/lark-cli/', import.meta.url));
}

interface ExecResult {
  ok: boolean;
  output: string;
}

export interface LarkDepsDeps {
  /** 官方二进制路径覆盖（测试用）。 */
  binPath?: string;
  /** 技能目录覆盖（测试用）。 */
  skillDir?: string;
  exec?: (cmd: string, args: string[], timeoutMs: number) => Promise<ExecResult>;
  /** 在 PATH 中定位可执行文件；返回首个命中路径，找不到返回 null。 */
  resolveExecutable?: (name: string) => string | null;
  /** 安装动作覆盖（测试用）；默认：install 脚本 + npm 全局安装 shim。 */
  runInstall?: (skillDir: string) => Promise<void>;
}

async function defaultExec(cmd: string, args: string[], timeoutMs: number): Promise<ExecResult> {
  try {
    const { stdout, stderr } = await execFile(cmd, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8' as BufferEncoding,
    });
    return { ok: true, output: `${stdout ?? ''}${stderr ?? ''}`.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const detail = (err.stderr ?? '').trim() || (err.stdout ?? '').trim() || err.message || `${cmd} 执行失败`;
    return { ok: false, output: detail.slice(0, 300) };
  }
}

function defaultResolveExecutable(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 解析 `lark-cli version 1.0.98` / `lark-cli 1.0.98` 里的版本号。 */
function parseVersion(output: string): string | null {
  return /(\d+\.\d+\.\d+)/.exec(output)?.[1] ?? null;
}

/** `Dockerfile.runtime` 声明的镜像版本（读不到返回 null，仅用于提示不一致，不影响判定）。 */
function readImageVersion(skillDir: string): string | null {
  try {
    const text = readFileSync(join(skillDir, '../../../Dockerfile.runtime'), 'utf8');
    return /^ARG LARK_CLI_VERSION=(.+)$/m.exec(text)?.[1]?.trim() ?? null;
  } catch {
    return null;
  }
}

async function installDefault(skillDir: string, exec: NonNullable<LarkDepsDeps['exec']>): Promise<void> {
  const script = join(skillDir, 'scripts/install-lark-cli.sh');
  if (!existsSync(script)) throw new Error(`安装脚本不存在：${script}`);
  harnessLog('info', '[lark-deps] 安装官方二进制');
  const bin = await exec('bash', [script], 5 * 60_000);
  if (!bin.ok) throw new Error(`官方二进制安装失败：${bin.output}`);
  harnessLog('info', '[lark-deps] 安装 shim 到 PATH');
  const shim = await exec('npm', ['install', '-g', '--no-audit', '--no-fund', skillDir], 5 * 60_000);
  if (!shim.ok) throw new Error(`shim 安装失败：${shim.output}`);
}

/** 二进制条目：缺失 / 可执行但取不到版本 → not_installed / failed。 */
async function probeBinary(
  binPath: string,
  exec: NonNullable<LarkDepsDeps['exec']>,
  skillDir: string,
): Promise<SkillDepsItem> {
  const base = { id: 'binary', label: 'lark-cli 官方二进制', kind: 'install' as const };
  if (!existsSync(binPath)) {
    return {
      ...base,
      phase: 'not_installed',
      detail: `未找到 ${binPath}（镜像未预装或 INSTALL_LARK_CLI=0）`,
      installConfirm: LARK_DEPS_INSTALL_CONFIRM,
    };
  }
  const result = await exec(binPath, ['--version'], 10_000);
  const version = result.ok ? parseVersion(result.output) : null;
  if (version == null) {
    return { ...base, phase: 'failed', detail: `无法执行 ${binPath}：${result.output}`, installConfirm: LARK_DEPS_INSTALL_CONFIRM };
  }
  const imageVersion = readImageVersion(skillDir);
  const drift = imageVersion != null && imageVersion !== version ? `（镜像声明 ${imageVersion}）` : '';
  return { ...base, phase: 'ready', detail: `lark-cli ${version}${drift}` };
}

/** PATH 入口条目：必须是本技能的 shim，官方二进制直连会让 ECP→UAT 注入失效。 */
async function probeShim(
  resolveExecutable: NonNullable<LarkDepsDeps['resolveExecutable']>,
  exec: NonNullable<LarkDepsDeps['exec']>,
): Promise<SkillDepsItem> {
  const base = { id: 'shim', label: 'PATH 入口（ECP→UAT shim）', kind: 'install' as const };
  const found = resolveExecutable(LARK_DEPS_SKILL_NAME);
  if (found == null) {
    return {
      ...base,
      phase: 'not_installed',
      detail: 'PATH 上没有 lark-cli（未执行 npm install . -g）',
      installConfirm: LARK_DEPS_INSTALL_CONFIRM,
    };
  }
  let real = found;
  try {
    real = realpathSync(found);
  } catch {
    // 保持原路径参与判定
  }
  if (!real.endsWith(SHIM_BASENAME)) {
    return { ...base, phase: 'failed', detail: `PATH 上的 lark-cli 不是本技能 shim：${real}`, installConfirm: LARK_DEPS_INSTALL_CONFIRM };
  }
  const result = await exec(LARK_DEPS_SKILL_NAME, ['--version'], 10_000);
  if (!result.ok) {
    return { ...base, phase: 'failed', detail: `shim 执行失败：${result.output}`, installConfirm: LARK_DEPS_INSTALL_CONFIRM };
  }
  return { ...base, phase: 'ready', detail: real };
}

/** lark-cli 的运行依赖 provider：官方二进制 + PATH 上的 ECP→UAT shim。 */
export function createLarkDepsProvider(deps: LarkDepsDeps = {}): SkillDepsProvider {
  const binPath = deps.binPath ?? DEFAULT_LARK_CLI_BIN;
  const skillDir = deps.skillDir ?? bundledLarkSkillDir();
  const exec = deps.exec ?? defaultExec;
  const resolveExecutable = deps.resolveExecutable ?? defaultResolveExecutable;
  const runInstall = deps.runInstall ?? ((dir: string) => installDefault(dir, exec));
  let inFlight: Promise<void> | null = null;

  const status = async (): Promise<SkillDepsItem[]> => Promise.all([
    probeBinary(binPath, exec, skillDir),
    probeShim(resolveExecutable, exec),
  ]);

  const install = async (): Promise<{ started: boolean }> => {
    if (inFlight != null) return { started: false };
    inFlight = Promise.resolve()
      .then(() => runInstall(skillDir))
      .catch((e) => {
        harnessLog('error', `[lark-deps] install failed: ${(e as Error).message}`);
      })
      .finally(() => {
        inFlight = null;
      });
    return { started: true };
  };

  return {
    skillName: LARK_DEPS_SKILL_NAME,
    status,
    install,
    ensureForSkills(skillNames) {
      if (!skillNames.includes(LARK_DEPS_SKILL_NAME) || inFlight != null) return;
      void (async () => {
        try {
          const items = await status();
          if (items.every((item) => item.phase === 'ready')) return;
          harnessLog('info', `[lark-deps] agent 启用 ${LARK_DEPS_SKILL_NAME}，依赖未就绪（${items.map((i) => `${i.id}=${i.phase}`).join(', ')}），自动安装`);
          await install();
        } catch (e) {
          harnessLog('warn', `[lark-deps] ensureForSkills failed: ${(e as Error).message}`);
        }
      })();
    },
  };
}
