import { execFile as execFileCb } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { errorText } from '../../common/errors.js';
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

/** 官方 npm 包：bin 也叫 `lark-cli`，会与本技能 shim 抢同一个名字。 */
export const OFFICIAL_NPM_PACKAGE = '@larksuite/cli';

export const LARK_DEPS_INSTALL_CONFIRM =
  '将在服务器上安装 lark-cli：从 npmmirror 拉取官方二进制（约 47MB）写入 /usr/local/lib/lark-cli，并把 ECP→UAT shim 安装到全局 PATH。若 npm 全局目录里已有同名 lark-cli（官方 npm 包 @larksuite/cli），会先卸载该包让出名字（该包在 Mao 里没有用途）。确认开始？';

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
  /** 安装动作覆盖（测试用）；默认：install 脚本 + 让出同名 bin + npm 全局安装 shim。 */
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

/**
 * PATH 上定位入口：优先返回「能解析」的第一个命中（shell 实际会用到的就是它），
 * 全都没有可用目标时才返回悬空软链，让 probeShim 报「悬空软链」而不是「未安装」。
 *
 * 不能直接 lstat 短路：靠前目录里有个悬空 `lark-cli`、靠后目录才是可用的 shim 时，
 * 短路会把能用的 shim 判成 failed（而 shell 明明能跑）。
 */
function defaultResolveExecutable(name: string): string | null {
  let dangling: string | null = null;
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
    if (dangling != null) continue;
    // `throwIfNoEntry: false` 只吞 ENOENT：PATH 里混进普通文件（/etc/hosts 之类）会抛
    // ENOTDIR、无搜索权限的目录抛 EACCES。探测入口这种「找不到就下一个」的场景不能因此
    // 整体失败（否则 Skills 页退化成「状态读取失败」），一律当作未命中。
    let stat;
    try {
      stat = lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (stat != null) dangling = candidate;
  }
  return dangling;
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

/** 判定一个入口是否已经是本技能 shim（软链解析到 shim 也算）。 */
function isOwnShim(entry: string): boolean {
  let real: string;
  try {
    real = realpathSync(entry);
  } catch {
    return false; // 悬空软链 / 不可解析：不是我们的 shim
  }
  return real.endsWith(SHIM_BASENAME);
}

/**
 * 安装前让出 `lark-cli` 这个名字。
 *
 * npm 全局安装遇到同名 bin 会直接 EEXIST 拒绝覆盖（npm 10/11 一致，软链与悬空软链同样如此），
 * 而官方 npm 包 `@larksuite/cli` 的 bin 也叫 `lark-cli`——服务器上只要装过它（上游文档就是
 * `npx @larksuite/cli@latest install`），本技能的 shim 就永远装不上，状态恒为 failed
 * 且点多少次「安装依赖」都不会变。
 *
 * 只动 npm 全局 bin 目录里的那一个入口，且交给 npm 自己卸载（走 npm 的账本，不手工搬文件）：
 * 手工改名会波及 PATH 上其它同名入口（用户自建 wrapper、被加进 PATH 的官方二进制目录），
 * 还会在并发/中断时留下需要人工收拾的残留。卸载范围限定在 `@larksuite/cli` 这个包本身。
 *
 * `allowUninstall=false`（Agent 保存触发的自动安装）：卸载宿主机全局包属于需要管理员确认的
 * 动作，自动路径遇到 EEXIST 只报错，让管理员去 Skills 页点带确认框的「安装依赖」。
 */
async function vacateOfficialNpmBin(
  exec: NonNullable<LarkDepsDeps['exec']>,
  allowUninstall: boolean,
  options: { dryRun?: boolean } = {},
): Promise<void> {
  const dryRun = options.dryRun === true;
  const npmBin = await resolveNpmBinDir(exec);
  if (npmBin == null) return;
  const entry = join(npmBin, LARK_DEPS_SKILL_NAME);
  // lstat：悬空软链同样会挡住 npm 安装（npm 用 lstat 判占用）。
  if (lstatSync(entry, { throwIfNoEntry: false }) == null) return;
  // 与下面的包路径判定是两道独立防线（各自都能拦住同一场景）：显式写出「自己的 shim 不动」，
  // 读代码时不必先推演软链目标。
  if (isOwnShim(entry)) return;

  const linkTarget = readLinkTarget(entry);
  if (linkTarget == null) {
    // 实体文件（用户手写的 wrapper，或用 --no-bin-links 装的）：无法归因给 npm，不动它。
    // 但要让它变成可自解释的失败原因——否则管理员只会看到 npm 的 EEXIST，不知道是谁占的。
    throw new Error(`npm 全局 bin 下的 lark-cli 是实体文件（${entry}），不是本技能 shim 也不属于 ${OFFICIAL_NPM_PACKAGE}，请手工移除后再安装`);
  }
  if (!isOfficialPackagePath(linkTarget)) {
    // 指向已消失的本技能 shim：典型场景是按 install.md 从**会话技能副本**
    // （runtime/<uid>/<sid>/skills/lark-cli）装的，会话回收后副本被删、软链悬空。
    // 这是我们自己的残留（不是宿主机全局包，不涉及卸载），清掉即可自愈。
    if (linkTarget.endsWith(SHIM_BASENAME)) {
      if (dryRun) return; // 预检只读
      unlinkEntry(entry);
      harnessLog('warn', `[lark-deps] 清理指向已删除技能副本的悬空 shim 软链：${entry} → ${linkTarget}`);
      return;
    }
    // npm 全局 bin 里但指向别处：可能是用户手工建的软链，同样不自动处理。
    throw new Error(`npm 全局 bin 下的 lark-cli 指向别处（${entry} → ${linkTarget}），不是本技能 shim，请手工移除后再安装`);
  }
  if (!allowUninstall) {
    throw new Error(`${OFFICIAL_NPM_PACKAGE} 占用了 lark-cli 入口（${entry}），请在 Skills 页点「安装依赖」卸载它`);
  }
  // 预检只负责「该失败就早点失败」；真正的卸载留给正式那一次，避免重复执行。
  if (dryRun) return;

  harnessLog('info', `[lark-deps] 卸载 ${OFFICIAL_NPM_PACKAGE} 让出 lark-cli 入口`);
  const uninstall = await exec('npm', ['uninstall', '-g', '--no-audit', '--no-fund', OFFICIAL_NPM_PACKAGE], 5 * 60_000);
  if (!uninstall.ok) {
    throw new Error(`卸载 ${OFFICIAL_NPM_PACKAGE} 失败（占用 ${entry}）：${uninstall.output}`);
  }
  if (lstatSync(entry, { throwIfNoEntry: false }) == null || isOwnShim(entry)) return;

  // 卸载后入口还在：官方包的软链已悬空（包没了、链接留着）时清掉这条死链；
  // 指向别处的则说明不是这个包占的，交给管理员。
  const leftover = readLinkTarget(entry);
  if (leftover != null && isOfficialPackagePath(leftover) && !existsSync(entry)) {
    unlinkEntry(entry);
    harnessLog('warn', `[lark-deps] 清理 ${OFFICIAL_NPM_PACKAGE} 卸载后残留的悬空软链：${entry}`);
    return;
  }
  throw new Error(`${OFFICIAL_NPM_PACKAGE} 卸载后 ${entry} 仍被占用，请管理员手工处理`);
}

/**
 * npm 全局 bin 目录（`npm prefix -g` + `/bin`）；取不到返回 null。
 *
 * 注意 `defaultExec` 把 stdout 与 stderr 拼在一起返回，而 npm 的 warning 走 stderr 且**排在
 * stdout 之后**（`npm warn config production Use --omit=dev instead.` 这类）。直接取最后一行
 * 会把 warning 当成 prefix → `lstatSync` 落空 → 让位被静默跳过 → 修复失效且看不出原因。
 * 因此只认「以 / 开头的绝对路径」行；stdout 在 warning 之前，取第一条命中的即可
 * （`.pop()` 只在某条 warning 恰好以 / 开头时才会取错）。
 */
async function resolveNpmBinDir(exec: NonNullable<LarkDepsDeps['exec']>): Promise<string | null> {
  const result = await exec('npm', ['prefix', '-g'], 15_000);
  if (!result.ok) {
    harnessLog('warn', `[lark-deps] 读取 npm 全局前缀失败，跳过同名 bin 让位：${result.output.slice(0, 200)}`);
    return null;
  }
  const prefix = result.output
    .split('\n')
    .map((line) => line.trim())
    // 「取第一条绝对路径行」本意按本机口径判定：Windows 上 npm prefix -g 输出 C:\...，
    // startsWith('/') 会误判为解析不出 → 让位被跳过 → 后续整条安装链全错
    .find((line) => line !== '' && isAbsolute(line)) ?? '';
  if (prefix === '') {
    harnessLog('warn', `[lark-deps] 无法从 npm prefix -g 的输出里解析出绝对路径，跳过同名 bin 让位：${result.output.slice(0, 200)}`);
    return null;
  }
  return join(prefix, 'bin');
}

/** 软链的原始指向（悬空软链也能读到）；不是软链返回 null。 */
function readLinkTarget(entry: string): string | null {
  try {
    return readlinkSync(entry);
  } catch {
    return null;
  }
}

/**
 * 删除软链入口。不用 `rmSync({ force: true })`：Node 24 上对悬空软链 `stat` 失败后
 * 会被 force 吞掉而不真正 unlink，导致后续 npm install 仍报 EEXIST。
 */
function unlinkEntry(entry: string): void {
  try {
    unlinkSync(entry);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/**
 * 入口是否由官方 npm 包提供（`.../@larksuite/cli/...`）。
 *
 * 仅 POSIX：npm 在 Windows 生成的是 `lark-cli.cmd` / `.ps1`（且是包装脚本而非软链），
 * 本 provider 与技能脚本都只在 Linux / macOS 的宿主模式跑，Windows 下 `resolveExecutable`
 * 也探不到无扩展名的 `lark-cli`，不会走到这里。
 */
function isOfficialPackagePath(target: string): boolean {
  return target.includes(`@larksuite${sep}cli${sep}`) || target.includes(`@larksuite/cli/`);
}

async function installDefault(
  skillDir: string,
  exec: NonNullable<LarkDepsDeps['exec']>,
  resolveExecutable: NonNullable<LarkDepsDeps['resolveExecutable']>,
  allowUninstall: boolean,
): Promise<void> {
  const script = join(skillDir, 'scripts/install-lark-cli.sh');
  if (!existsSync(script)) throw new Error(`安装脚本不存在：${script}`);
  // 先做只读的占用预检：自动安装（allowUninstall=false）注定会在这一步失败，
  // 别让管理员白等 47MB 二进制下载完才看到报错。
  await vacateOfficialNpmBin(exec, allowUninstall, { dryRun: true });
  harnessLog('info', '[lark-deps] 安装官方二进制');
  const bin = await exec('bash', [script], 5 * 60_000);
  if (!bin.ok) throw new Error(`官方二进制安装失败：${bin.output}`);
  harnessLog('info', '[lark-deps] 安装 shim 到 PATH');
  await vacateOfficialNpmBin(exec, allowUninstall);
  const shim = await exec('npm', ['install', '-g', '--no-audit', '--no-fund', skillDir], 5 * 60_000);
  if (!shim.ok) throw new Error(`shim 安装失败：${shim.output}`);
  // npm 的全局前缀未必在 PATH 上，或者 PATH 上另有更靠前的同名入口（例如管理员用系统 npm
  // 在 /usr/local/bin 装过官方包，而本进程的 npm 是 nvm 前缀）：两种情况下 shim 都装好了
  // 但解析不到。这里必须抛错而不是只打日志——否则状态页继续显示「安装失败」却看不到原因，
  // 管理员只会反复点按钮。
  const entry = resolveExecutable(LARK_DEPS_SKILL_NAME);
  if (entry == null) {
    throw new Error('shim 已安装，但 PATH 上解析不到 lark-cli；请确认 npm 全局前缀的 bin 目录在 PATH 上');
  }
  if (!isOwnShim(entry)) {
    throw new Error(`shim 已安装，但 PATH 上解析到的 lark-cli 不是本技能 shim（${entry}）；请调整 PATH 顺序或手工移除该入口`);
  }
}

/** 二进制条目：缺失 / 可执行但取不到版本 → not_installed / failed。 */
async function probeBinary(
  binPath: string,
  exec: NonNullable<LarkDepsDeps['exec']>,
  skillDir: string,
  lastInstallError: string | null,
): Promise<SkillDepsItem> {
  const base = { id: 'binary', label: 'lark-cli 官方二进制', kind: 'install' as const };
  // 二进制缺失最常见的原因就是上一次安装在这一步失败（下载超时等），所以失败原因也要带过来，
  // 否则 detail 会指向「镜像未预装」，与真实原因无关。
  const failNote = lastInstallError != null ? `（上次安装失败：${lastInstallError}）` : '';
  if (!existsSync(binPath)) {
    return {
      ...base,
      phase: 'not_installed',
      detail: `未找到 ${binPath}（镜像未预装或 INSTALL_LARK_CLI=0）${failNote}`,
      installConfirm: LARK_DEPS_INSTALL_CONFIRM,
    };
  }
  const result = await exec(binPath, ['--version'], 10_000);
  const version = result.ok ? parseVersion(result.output) : null;
  if (version == null) {
    return { ...base, phase: 'failed', detail: `无法执行 ${binPath}：${result.output}${failNote}`, installConfirm: LARK_DEPS_INSTALL_CONFIRM };
  }
  const imageVersion = readImageVersion(skillDir);
  const drift = imageVersion != null && imageVersion !== version ? `（镜像声明 ${imageVersion}）` : '';
  return { ...base, phase: 'ready', detail: `lark-cli ${version}${drift}` };
}

/** PATH 入口条目：必须是本技能的 shim，官方二进制直连会让 ECP→UAT 注入失效。 */
async function probeShim(
  resolveExecutable: NonNullable<LarkDepsDeps['resolveExecutable']>,
  exec: NonNullable<LarkDepsDeps['exec']>,
  lastInstallError: string | null,
): Promise<SkillDepsItem> {
  const base = { id: 'shim', label: 'PATH 入口（ECP→UAT shim）', kind: 'install' as const };
  // 安装失败原因优先：否则「点了安装还是同一个错」看不出是又失败了一次。
  const failNote = lastInstallError != null ? `（上次安装失败：${lastInstallError}）` : '';
  const found = resolveExecutable(LARK_DEPS_SKILL_NAME);
  if (found == null) {
    return {
      ...base,
      phase: 'not_installed',
      detail: `PATH 上没有 lark-cli（未执行 npm install . -g）${failNote}`,
      installConfirm: LARK_DEPS_INSTALL_CONFIRM,
    };
  }
  let real: string;
  try {
    real = realpathSync(found);
  } catch {
    // 悬空软链：名字被占着（npm 会 EEXIST），但指向的目标已不存在。
    return {
      ...base,
      phase: 'failed',
      detail: `PATH 上的 lark-cli 是悬空软链（目标不存在）：${found}${failNote}`,
      installConfirm: LARK_DEPS_INSTALL_CONFIRM,
    };
  }
  if (!real.endsWith(SHIM_BASENAME)) {
    // 常见成因：装过官方 npm 包 `@larksuite/cli`（bin 也叫 lark-cli）。点「安装依赖」会
    // 先卸载它再装 shim，所以这里要把可执行路径说出来，避免管理员去手工折腾。
    // 其它来源（自建 wrapper / 别的包）安装链不会动，得提示手工移除，别给错期望。
    //
    // 不能无条件承诺「会卸载它并替换」：让位只看本进程 `npm prefix -g` 的 bin 目录，
    // 而 PATH 上更靠前的入口可能来自**另一个** npm 前缀（管理员用系统 npm 装的）。
    // 那种情况安装链碰不到它，只能靠管理员改 PATH 或手工删，所以提示要把两种可能都说清。
    const hint = isOfficialPackagePath(real)
      ? '（官方 npm 包占用了同名入口：若它在 npm 全局 bin 目录内，点「安装依赖」会卸载该包并替换；否则请调整 PATH 顺序或手工移除）'
      : '（不是本技能 shim，安装不会覆盖它；确认无用后请手工移除）';
    return { ...base, phase: 'failed', detail: `PATH 上的 lark-cli 不是本技能 shim${hint}：${real}${failNote}`, installConfirm: LARK_DEPS_INSTALL_CONFIRM };
  }
  const result = await exec(LARK_DEPS_SKILL_NAME, ['--version'], 10_000);
  if (!result.ok) {
    return { ...base, phase: 'failed', detail: `shim 执行失败：${result.output}${failNote}`, installConfirm: LARK_DEPS_INSTALL_CONFIRM };
  }
  return { ...base, phase: 'ready', detail: real };
}

/** lark-cli 的运行依赖 provider：官方二进制 + PATH 上的 ECP→UAT shim。 */
export function createLarkDepsProvider(deps: LarkDepsDeps = {}): SkillDepsProvider {
  const binPath = deps.binPath ?? DEFAULT_LARK_CLI_BIN;
  const skillDir = deps.skillDir ?? bundledLarkSkillDir();
  const exec = deps.exec ?? defaultExec;
  const resolveExecutable = deps.resolveExecutable ?? defaultResolveExecutable;
  const runInstall = deps.runInstall ?? ((dir: string) => installDefault(dir, exec, resolveExecutable, true));
  /** Agent 保存触发的自动安装：不卸载宿主机全局包（那需要管理员在 Skills 页确认）。 */
  const runAutoInstall = deps.runInstall ?? ((dir: string) => installDefault(dir, exec, resolveExecutable, false));
  let inFlight: Promise<void> | null = null;
  /** 上一次安装失败的原因：install() 自吞异常，不留下就只能靠日志看。 */
  let lastInstallError: string | null = null;

  // 安装期间必须报 installing：admin 的轮询只在 hasInstalling 为真时启动，否则点完「安装依赖」
  // 只拉一次状态（这时链还没跑完），页面就一直停在旧的「安装失败」上，直到手动重进页面。
  const installingItems = (): SkillDepsItem[] => [
    { id: 'binary', label: 'lark-cli 官方二进制', kind: 'install', phase: 'installing', detail: '安装中…' },
    { id: 'shim', label: 'PATH 入口（ECP→UAT shim）', kind: 'install', phase: 'installing', detail: '安装中…' },
  ];

  const status = async (): Promise<SkillDepsItem[]> => {
    if (inFlight != null) return installingItems();
    return Promise.all([
      probeBinary(binPath, exec, skillDir, lastInstallError),
      probeShim(resolveExecutable, exec, lastInstallError),
    ]);
  };

  const run = async (action: (dir: string) => Promise<void>): Promise<{ started: boolean }> => {
    if (inFlight != null) return { started: false };
    lastInstallError = null;
    inFlight = Promise.resolve()
      .then(() => action(skillDir))
      .catch((e) => {
        lastInstallError = errorText(e).slice(0, 200);
        harnessLog('error', `[lark-deps] install failed: ${errorText(e)}`);
      })
      .finally(() => {
        inFlight = null;
      });
    return { started: true };
  };

  return {
    skillName: LARK_DEPS_SKILL_NAME,
    status,
    install: () => run(runInstall),
    ensureForSkills(skillNames) {
      if (!skillNames.includes(LARK_DEPS_SKILL_NAME) || inFlight != null) return;
      void (async () => {
        try {
          const items = await status();
          if (items.every((item) => item.phase === 'ready')) return;
          harnessLog('info', `[lark-deps] agent 启用 ${LARK_DEPS_SKILL_NAME}，依赖未就绪（${items.map((i) => `${i.id}=${i.phase}`).join(', ')}），自动安装`);
          await run(runAutoInstall);
        } catch (e) {
          harnessLog('warn', `[lark-deps] ensureForSkills failed: ${(e as Error).message}`);
        }
      })();
    },
  };
}
