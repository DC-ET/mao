import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LARK_CLI_BIN,
  LARK_DEPS_INSTALL_CONFIRM,
  LARK_DEPS_SKILL_NAME,
  OFFICIAL_NPM_PACKAGE,
  createLarkDepsProvider,
} from './lark-deps.provider.js';

const tempDirs: string[] = [];
afterEach(() => {
  tempDirs.length = 0;
});

function makeTempDir(prefix = 'lark-deps-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTempFile(name: string, content = ''): string {
  const file = join(makeTempDir(), name);
  writeFileSync(file, content);
  return file;
}

/** 测试清理：软链（含悬空软链）必须 unlink，Node 24 的 rmSync({force}) 删不掉悬空软链。 */
function removeEntry(entry: string): void {
  const stat = lstatSync(entry, { throwIfNoEntry: false });
  if (stat == null) return;
  if (stat.isSymbolicLink()) unlinkSync(entry);
  else rmSync(entry, { recursive: true, force: true });
}

/** 带 scripts/install-lark-cli.sh 的技能目录（默认安装链第一步要求它存在）。 */
function makeTempSkillDir(): string {
  const dir = makeTempDir('lark-skill-');
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  writeFileSync(join(dir, 'scripts/install-lark-cli.sh'), '#!/bin/bash\nexit 0\n');
  return dir;
}

type ExecMock = (cmd: string, args: string[], timeoutMs: number) => Promise<{ ok: boolean; output: string }>;

interface NpmEnv {
  /** `npm prefix -g` 的输出目录。 */
  prefix: string;
  /** npm 全局 bin 里的 lark-cli 入口。 */
  entry: string;
  /** 安装 shim 时软链的目标（模拟 skills/bundled/lark-cli/bin/lark-uat-shim.js）。 */
  shimTarget: string;
  /** 安装时 npm 返回失败。 */
  installFails?: boolean;
}

/**
 * 用真实文件系统模拟 npm 的全局安装目录：`<prefix>/bin/lark-cli` 是入口，
 * `npm prefix -g` / `npm uninstall -g` / `npm install -g` 三个子命令都按真实语义改写它。
 * 断言一律放在测试体里（不要写进 exec mock——install() 会吞掉异常，断言会变成死代码）。
 *
 * `stderrNoise` 复刻 npm 把 warning 写 stderr 的行为（`defaultExec` 会把 stdout 与 stderr 拼起来，
 * 且 stderr 排在后面）。
 */
function npmProvider(
  env: NpmEnv,
  hooks: { onUninstall?: () => void; onInstall?: () => void; onBinary?: () => void } = {},
  options: { stderrNoise?: string } = {},
) {
  const exec: ExecMock = async (cmd, args) => {
    if (cmd === 'bash') {
      hooks.onBinary?.();
      return { ok: true, output: '' };
    }
    if (cmd === 'npm') {
      if (args[0] === 'prefix') {
        // 真实 npm：stdout 是前缀，warning 走 stderr 且排在后面
        return { ok: true, output: `${env.prefix}${options.stderrNoise ?? ''}` };
      }
      if (args[0] === 'uninstall') {
        hooks.onUninstall?.();
        // 真实 npm uninstall 会把 bin 入口一起删掉——**包括被换成实体文件的同名入口**
        // （已用 npm 10.9.7 实测）。只有包确实装着时才动。
        // 注意真实 npm 会留下**空**的 `@larksuite/` scope 目录（实测），只删包目录。
        if (existsSync(join(env.prefix, 'lib/node_modules/@larksuite/cli/package.json'))) {
          rmSync(join(env.prefix, 'lib/node_modules/@larksuite/cli'), { recursive: true, force: true });
          removeEntry(env.entry);
        }
        return { ok: true, output: 'removed 1 package' };
      }
      if (args[0] === 'install') {
        hooks.onInstall?.();
        if (env.installFails === true) return { ok: false, output: 'npm error code EEXIST' };
        // 真实 npm 的 bin-links：入口是实体文件 → 只有 --force 才覆盖，否则 EEXIST；
        // 是软链且指向本包内部（重复安装自己的 shim）→ 允许覆盖。
        if (lstatSync(env.entry, { throwIfNoEntry: false }) != null) {
          const own = (() => {
            try {
              return realpathSync(env.entry) === realpathSync(env.shimTarget);
            } catch {
              return false;
            }
          })();
          if (!own) return { ok: false, output: 'npm error code EEXIST' };
        }
        removeEntry(env.entry);
        symlinkSync(env.shimTarget, env.entry);
        return { ok: true, output: 'added 1 package' };
      }
    }
    return { ok: true, output: 'lark-cli version 1.0.98' };
  };
  return createLarkDepsProvider({
    binPath: makeTempFile('lark-cli', 'fake binary'),
    skillDir: makeTempSkillDir(),
    exec,
    resolveExecutable: () => (lstatSync(env.entry, { throwIfNoEntry: false }) != null ? env.entry : null),
  });
}

/** 造一个「官方 npm 包已全局安装」的目录布局，返回入口路径。 */
function installOfficialPackage(): NpmEnv {
  const prefix = makeTempDir('lark-prefix-');
  const pkgDir = join(prefix, 'lib/node_modules/@larksuite/cli');
  mkdirSync(join(pkgDir, 'scripts'), { recursive: true });
  writeFileSync(join(pkgDir, 'package.json'), '{"name":"@larksuite/cli","version":"1.0.101"}');
  writeFileSync(join(pkgDir, 'scripts/run.js'), '#!/usr/bin/env node\n');
  mkdirSync(join(prefix, 'bin'), { recursive: true });
  const entry = join(prefix, 'bin', LARK_DEPS_SKILL_NAME);
  symlinkSync(join(pkgDir, 'scripts/run.js'), entry);
  return { prefix, entry, shimTarget: makeTempFile('lark-uat-shim.js', '// shim\n') };
}

function provider(overrides: {
  binPath?: string;
  shimPath?: string | null;
  exec?: ExecMock;
  runInstall?: (dir: string) => Promise<void>;
} = {}) {
  const exec = overrides.exec ?? (async () => ({ ok: true, output: 'lark-cli version 1.0.98' }));
  return createLarkDepsProvider({
    binPath: overrides.binPath ?? makeTempFile('lark-cli', 'fake binary'),
    skillDir: makeTempSkillDir(),
    exec,
    resolveExecutable: () => (overrides.shimPath === undefined ? makeTempFile('lark-uat-shim.js') : overrides.shimPath),
    runInstall: overrides.runInstall,
  });
}

describe('createLarkDepsProvider', () => {
  it('技能名与 bundled 技能 frontmatter 一致', async () => {
    expect((await provider()).skillName).toBe(LARK_DEPS_SKILL_NAME);
    expect(DEFAULT_LARK_CLI_BIN).toBe('/usr/local/lib/lark-cli/lark-cli');
  });

  it('二进制与 shim 都就绪时两个条目均为 ready', async () => {
    const items = await provider().status();
    expect(items).toEqual([
      expect.objectContaining({ id: 'binary', label: 'lark-cli 官方二进制', kind: 'install', phase: 'ready', detail: 'lark-cli 1.0.98' }),
      expect.objectContaining({ id: 'shim', label: 'PATH 入口（ECP→UAT shim）', kind: 'install', phase: 'ready' }),
    ]);
    expect(items[1]?.detail).toMatch(/lark-uat-shim\.js$/);
    expect(items[1]?.installConfirm).toBeUndefined();
  });

  it('二进制缺失 → not_installed 并带安装确认', async () => {
    const items = await provider({ binPath: join(tmpdir(), 'no-such-lark-cli') }).status();
    expect(items[0]).toMatchObject({ id: 'binary', phase: 'not_installed', installConfirm: LARK_DEPS_INSTALL_CONFIRM });
  });

  it('二进制存在但取不到版本 → failed', async () => {
    const items = await provider({ exec: async () => ({ ok: false, output: 'boom' }) }).status();
    expect(items[0]).toMatchObject({ id: 'binary', phase: 'failed' });
    expect(items[0]?.detail).toContain('boom');
  });

  it('PATH 入口不是本技能 shim → failed（官方二进制直连会丢 ECP→UAT 注入）', async () => {
    const items = await provider({ shimPath: makeTempFile('lark-cli') }).status();
    expect(items[1]).toMatchObject({ id: 'shim', phase: 'failed' });
    expect(items[1]?.detail).toContain('不是本技能 shim');
    // 非官方来源：不能承诺「点安装会替换」（安装链不会动它）
    expect(items[1]?.detail).toContain('请手工移除');
    expect(items[1]?.detail).not.toContain('若它在 npm 全局 bin 目录内');
  });

  it('PATH 入口是官方 npm 包 → failed，并说明只有在该前缀内才会被卸载替换', async () => {
    const dir = makeTempDir('lark-official-entry-');
    const pkgDir = join(dir, 'node_modules/@larksuite/cli/scripts');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'run.js'), '#!/usr/bin/env node\n');
    const items = await provider({ shimPath: join(pkgDir, 'run.js') }).status();
    expect(items[1]).toMatchObject({ id: 'shim', phase: 'failed' });
    // 不能无条件承诺「会替换」：入口可能来自另一个 npm 前缀（PATH 顺序问题），安装链碰不到
    expect(items[1]?.detail).toContain('若它在 npm 全局 bin 目录内');
    expect(items[1]?.detail).toContain('请调整 PATH 顺序或手工移除');
  });

  it('PATH 入口是 @larksuite 其它包 → 不承诺「点安装会替换」', async () => {
    const dir = makeTempDir('lark-other-pkg-entry-');
    const pkgDir = join(dir, 'node_modules/@larksuite/other-pkg/scripts');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(pkgDir, 'run.js'), '#!/usr/bin/env node\n');
    const items = await provider({ shimPath: join(pkgDir, 'run.js') }).status();
    expect(items[1]?.detail).toContain('请手工移除');
    expect(items[1]?.detail).not.toContain('若它在 npm 全局 bin 目录内');
  });

  it('PATH 入口是悬空软链 → failed 并说明目标不存在（不是误导性的「未安装」）', async () => {
    const dir = makeTempDir('lark-dangling-');
    const entry = join(dir, LARK_DEPS_SKILL_NAME);
    symlinkSync(join(dir, 'gone.js'), entry);
    const items = await provider({ shimPath: entry }).status();
    expect(items[1]).toMatchObject({ id: 'shim', phase: 'failed' });
    expect(items[1]?.detail).toContain('悬空软链');
  });

  it('PATH 上没有 lark-cli → not_installed', async () => {
    const items = await provider({ shimPath: null }).status();
    expect(items[1]).toMatchObject({ id: 'shim', phase: 'not_installed', installConfirm: LARK_DEPS_INSTALL_CONFIRM });
  });

  it('install 只透出 started，并发调用第二次返回 false', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runInstall = vi.fn(async () => {
      await gate;
    });
    const p = provider({ runInstall });
    expect(await p.install!()).toEqual({ started: true });
    expect(await p.install!()).toEqual({ started: false });
    release();
    await vi.waitFor(() => expect(runInstall).toHaveBeenCalledTimes(1));
  });

  it('安装进行中 status 报 installing（admin 靠它启动轮询，否则页面停在旧的失败态）', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const p = provider({ runInstall: async () => { await gate; } });
    await p.install!();
    const during = await p.status();
    expect(during.map((item) => item.phase)).toEqual(['installing', 'installing']);
    // installing 期间不该再起一次探测（避免装到一半把中间态当成终态）
    release();
    await vi.waitFor(async () => expect((await p.status())[0]?.phase).not.toBe('installing'));
  });

  it('ensureForSkills 只在名单命中且未就绪时触发安装', async () => {
    const runInstall = vi.fn(async () => {});
    const p = provider({ binPath: join(tmpdir(), 'no-such-lark-cli'), runInstall });

    p.ensureForSkills!(['git']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runInstall).not.toHaveBeenCalled();

    p.ensureForSkills!([LARK_DEPS_SKILL_NAME]);
    await vi.waitFor(() => expect(runInstall).toHaveBeenCalledTimes(1));
  });

  it('官方 npm 包占用同名 bin → 安装前卸载该包让位，装完转 ready', async () => {
    const env = installOfficialPackage();
    const before = await npmProvider(env).status();
    expect(before[1]).toMatchObject({ id: 'shim', phase: 'failed' });
    expect(before[1]?.detail).toContain('官方 npm 包占用了同名入口');

    const onUninstall = vi.fn();
    const p = npmProvider(env, { onUninstall });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.phase).toBe('ready'));
    expect(onUninstall).toHaveBeenCalledTimes(1);
    expect(realpathSync(env.entry)).toBe(realpathSync(env.shimTarget));
    // 只断言包目录消失（真实 npm 会留下空的 @larksuite/ scope 目录，生产代码不碰它）
    expect(existsSync(join(env.prefix, 'lib/node_modules/@larksuite/cli'))).toBe(false);
  });

  it('装完 shim 但 PATH 上解析不到本技能 shim → 报错而不是静默成功', async () => {
    // 典型场景：npm 前缀的 bin 不在 PATH 上，或 PATH 上另有更靠前的同名入口。
    // 只打日志会让状态页继续显示「安装失败」却看不到原因，管理员只会反复点按钮。
    const env = installOfficialPackage();
    const p = createLarkDepsProvider({
      binPath: makeTempFile('lark-cli', 'fake binary'),
      skillDir: makeTempSkillDir(),
      exec: async (cmd, args) => {
        if (cmd === 'bash') return { ok: true, output: '' };
        if (cmd === 'npm' && args[0] === 'prefix') return { ok: true, output: env.prefix };
        if (cmd === 'npm' && args[0] === 'uninstall') {
          rmSync(join(env.prefix, 'lib/node_modules/@larksuite/cli'), { recursive: true, force: true });
          removeEntry(env.entry);
          return { ok: true, output: 'removed 1 package' };
        }
        if (cmd === 'npm' && args[0] === 'install') return { ok: true, output: 'added 1 package' };
        return { ok: true, output: 'lark-cli version 1.0.98' };
      },
      // npm 装好了，但 PATH 解析不到（前缀 bin 不在 PATH 上）
      resolveExecutable: () => null,
    });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('PATH 上解析不到 lark-cli'));
    expect((await p.status())[1]?.phase).toBe('not_installed');
  });

  it('已是本技能 shim 时不卸载官方包（不做无谓的破坏性动作）', async () => {
    const env = installOfficialPackage();
    removeEntry(env.entry);
    symlinkSync(env.shimTarget, env.entry);

    const onUninstall = vi.fn();
    const onInstall = vi.fn();
    const p = npmProvider(env, { onUninstall, onInstall });
    await p.install!();
    // 以 npm install 到达为完成信号（install() 是 fire-and-forget，不能只靠 waitFor 的空断言）
    await vi.waitFor(() => expect(onInstall).toHaveBeenCalledTimes(1));
    expect(onUninstall).not.toHaveBeenCalled();
    // shim 入口本身没被当成冲突处理掉（isOwnShim 与「非官方包」两道判定都放行）
    expect(realpathSync(env.entry)).toBe(realpathSync(env.shimTarget));
    expect((await p.status())[1]?.phase).toBe('ready');
  });

  it('官方包装着但入口被换成实体 wrapper → 不卸载，失败原因指向「实体文件」', async () => {
    // 这是最危险的一条：真 npm uninstall 会连 bin 一起删，包括被换成实体文件的同名入口。
    const env = installOfficialPackage();
    removeEntry(env.entry);
    writeFileSync(env.entry, '#!/bin/sh\necho custom wrapper\n');

    const onUninstall = vi.fn();
    const onInstall = vi.fn();
    const onBinary = vi.fn();
    const p = npmProvider(env, { onUninstall, onInstall, onBinary });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('实体文件'));
    expect(onUninstall).not.toHaveBeenCalled();
    expect(onInstall).not.toHaveBeenCalled();
    // 只读预检就失败了：不白等 47MB 二进制下载（文档承诺的「下载之前就失败」）
    expect(onBinary).not.toHaveBeenCalled();
    expect(readFileSync(env.entry, 'utf8')).toContain('custom wrapper');
    // 官方包也没被顺手动到
    expect(existsSync(join(env.prefix, 'lib/node_modules/@larksuite/cli/package.json'))).toBe(true);
  });

  it('npm 全局 bin 里的软链指向别处（非官方包）→ 不卸载，失败原因指向「指向别处」', async () => {
    const prefix = makeTempDir('lark-prefix-');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    const otherTarget = makeTempFile('my-own-cli.js', '// mine\n');
    const entry = join(prefix, 'bin', LARK_DEPS_SKILL_NAME);
    symlinkSync(otherTarget, entry);
    const env: NpmEnv = { prefix, entry, shimTarget: makeTempFile('lark-uat-shim.js', '// shim\n') };

    const onUninstall = vi.fn();
    const onInstall = vi.fn();
    const onBinary = vi.fn();
    const p = npmProvider(env, { onUninstall, onInstall, onBinary });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('指向别处'));
    // 关键：不能因为「名字被占」就去卸载官方包（它压根没装）
    expect(onUninstall).not.toHaveBeenCalled();
    expect(onInstall).not.toHaveBeenCalled();
    expect(onBinary).not.toHaveBeenCalled();
    expect(realpathSync(entry)).toBe(realpathSync(otherTarget));
  });

  it('指向 @larksuite 其它包（非 cli）→ 不当作官方包处理', async () => {
    const prefix = makeTempDir('lark-prefix-');
    // 真的建出 @larksuite/other-pkg 目录：只有这样才能区分「@larksuite/ 任意子包」与
    // 「@larksuite/cli」两种判定（指向临时目录的软链走的是另一条分支，测不到这里）。
    const otherPkgDir = join(prefix, 'lib/node_modules/@larksuite/other-pkg');
    mkdirSync(otherPkgDir, { recursive: true });
    writeFileSync(join(otherPkgDir, 'run.js'), '// other\n');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    const entry = join(prefix, 'bin', LARK_DEPS_SKILL_NAME);
    symlinkSync(join(otherPkgDir, 'run.js'), entry);
    const env: NpmEnv = { prefix, entry, shimTarget: makeTempFile('lark-uat-shim.js', '// shim\n') };

    const onUninstall = vi.fn();
    const onInstall = vi.fn();
    const p = npmProvider(env, { onUninstall, onInstall });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('指向别处'));
    expect(onUninstall).not.toHaveBeenCalled();
    expect(onInstall).not.toHaveBeenCalled();
    expect(realpathSync(entry)).toBe(realpathSync(join(otherPkgDir, 'run.js')));
  });

  it('npm prefix -g 的 stderr warning 不会被当成前缀（否则让位静默失效）', async () => {
    const env = installOfficialPackage();
    const onUninstall = vi.fn();
    // defaultExec 把 stdout 与 stderr 拼起来，npm 的 warning 排在 stdout 之后
    const p = npmProvider(
      env,
      { onUninstall },
      { stderrNoise: '\nnpm warn config production Use `--omit=dev` instead.' },
    );
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.phase).toBe('ready'));
    expect(onUninstall).toHaveBeenCalledTimes(1);
  });

  it('安装失败时把原因带进 detail（否则「点了还是同一个错」无从判断）', async () => {
    const env = installOfficialPackage();
    env.installFails = true;
    const p = npmProvider(env);
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('上次安装失败'));
  });

  it('二进制那一步失败时，原因也要出现在 binary 条目上（不只 shim）', async () => {
    // 场景：shim 本来就好着，重装时二进制下载超时——原来的 detail 只会说「镜像未预装」
    const env = installOfficialPackage();
    const binPath = join(tmpdir(), 'no-such-lark-cli-for-binary-error');
    const p = createLarkDepsProvider({
      binPath,
      skillDir: makeTempSkillDir(),
      exec: async (cmd, args) => {
        if (cmd === 'bash') return { ok: false, output: 'curl: (28) timeout' };
        if (cmd === 'npm' && args[0] === 'prefix') return { ok: true, output: env.prefix };
        return { ok: true, output: 'lark-cli version 1.0.98' };
      },
      resolveExecutable: () => null,
    });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[0]?.detail).toContain('上次安装失败'));
    expect((await p.status())[0]?.detail).toContain('timeout');
  });

  it('卸载后残留的悬空软链会被清理（否则 npm 一直 EEXIST）', async () => {
    const prefix = makeTempDir('lark-prefix-');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    const entry = join(prefix, 'bin', LARK_DEPS_SKILL_NAME);
    // 包已不存在，但 bin 软链还指着它（npm uninstall 中断的现场）
    symlinkSync(join(prefix, 'lib/node_modules/@larksuite/cli/scripts/run.js'), entry);
    const env: NpmEnv = { prefix, entry, shimTarget: makeTempFile('lark-uat-shim.js', '// shim\n') };

    const p = npmProvider(env);
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.phase).toBe('ready'));
    expect(realpathSync(entry)).toBe(realpathSync(env.shimTarget));
  });

  it('指向已删除会话技能副本的悬空 shim 软链 → 直接清掉（不报「指向别处」）', async () => {
    // install.md 让用户从会话技能副本（runtime/<uid>/<sid>/skills/lark-cli）装 shim，
    // 会话回收后副本被删、软链悬空：这是自己的残留，不该让管理员手工收拾。
    const prefix = makeTempDir('lark-prefix-');
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    const entry = join(prefix, 'bin', LARK_DEPS_SKILL_NAME);
    symlinkSync(join(prefix, 'gone-session-skills/lark-cli/bin/lark-uat-shim.js'), entry);
    const env: NpmEnv = { prefix, entry, shimTarget: makeTempFile('lark-uat-shim.js', '// shim\n') };

    const onUninstall = vi.fn();
    const p = npmProvider(env, { onUninstall });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.phase).toBe('ready'));
    // 与官方包无关：不触发 npm uninstall
    expect(onUninstall).not.toHaveBeenCalled();
    expect(realpathSync(entry)).toBe(realpathSync(env.shimTarget));
  });

  it('PATH 上其它目录的同名入口不受影响（只动 npm 全局 bin）', async () => {
    const env = installOfficialPackage();
    // 用户自建 wrapper + 被加进 PATH 的官方二进制目录：两者都不该被安装链碰到。
    // 必须真的塞进 PATH，否则这段断言等于没跑（默认 resolveExecutable 才会读到它们）。
    const userBin = makeTempDir('lark-userbin-');
    const userWrapper = join(userBin, LARK_DEPS_SKILL_NAME);
    writeFileSync(userWrapper, '#!/bin/sh\necho my wrapper\n');
    const binDir = makeTempDir('lark-official-bin-');
    const officialBinary = join(binDir, LARK_DEPS_SKILL_NAME);
    writeFileSync(officialBinary, '#!/bin/sh\necho go binary\n');

    const originalPath = process.env.PATH;
    process.env.PATH = `${userBin}${delimiter}${binDir}${delimiter}${originalPath ?? ''}`;
    const npmInstalled = vi.fn();
    try {
      // 这里故意用真实的 defaultResolveExecutable（不注入覆盖）
      const p = createLarkDepsProvider({
        binPath: makeTempFile('lark-cli', 'fake binary'),
        skillDir: makeTempSkillDir(),
        exec: async (cmd, args) => {
          if (cmd === 'bash') return { ok: true, output: '' };
          if (cmd === 'npm' && args[0] === 'prefix') return { ok: true, output: env.prefix };
          if (cmd === 'npm' && args[0] === 'uninstall') {
            rmSync(join(env.prefix, 'lib/node_modules/@larksuite/cli'), { recursive: true, force: true });
            removeEntry(env.entry);
            return { ok: true, output: 'removed 1 package' };
          }
          if (cmd === 'npm' && args[0] === 'install') {
            npmInstalled();
            symlinkSync(env.shimTarget, env.entry);
            return { ok: true, output: 'added 1 package' };
          }
          return { ok: true, output: 'lark-cli version 1.0.98' };
        },
      });
      await p.install!();
      await vi.waitFor(() => expect(npmInstalled).toHaveBeenCalledTimes(1));
    } finally {
      process.env.PATH = originalPath;
    }
    // PATH 上其它同名入口（用户 wrapper、被加进 PATH 的官方二进制）原样保留
    expect(readFileSync(userWrapper, 'utf8')).toContain('my wrapper');
    expect(readFileSync(officialBinary, 'utf8')).toContain('go binary');
  });

  it('Agent 保存触发的自动安装不卸载宿主机全局包（只报错让管理员去点确认）', async () => {
    const env = installOfficialPackage();
    const onUninstall = vi.fn();
    const onBinary = vi.fn();
    const p = npmProvider(env, { onUninstall, onBinary });
    p.ensureForSkills!([LARK_DEPS_SKILL_NAME]);
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('请在 Skills 页点「安装依赖」'));
    expect(onUninstall).not.toHaveBeenCalled();
    // 预检就失败：二进制都没下载（install.md 承诺「在下载二进制之前就失败」）
    expect(onBinary).not.toHaveBeenCalled();
    // 官方包原样还在
    expect(existsSync(join(env.prefix, 'lib/node_modules/@larksuite/cli/package.json'))).toBe(true);
  });

  it('npm uninstall -g 失败 → 报「卸载失败」，不能误报「卸载后仍被占用」', async () => {
    const env = installOfficialPackage();
    const p = createLarkDepsProvider({
      binPath: makeTempFile('lark-cli', 'fake binary'),
      skillDir: makeTempSkillDir(),
      exec: async (cmd, args) => {
        if (cmd === 'bash') return { ok: true, output: '' };
        if (cmd === 'npm' && args[0] === 'prefix') return { ok: true, output: env.prefix };
        if (cmd === 'npm' && args[0] === 'uninstall') return { ok: false, output: 'npm error code EACCES' };
        return { ok: true, output: 'lark-cli version 1.0.98' };
      },
      resolveExecutable: () => (lstatSync(env.entry, { throwIfNoEntry: false }) != null ? env.entry : null),
    });
    await p.install!();
    await vi.waitFor(async () => expect((await p.status())[1]?.detail).toContain('卸载 @larksuite/cli 失败'));
    expect((await p.status())[1]?.detail).not.toContain('卸载后');
  });

  it('PATH 上悬空软链在前、可用 shim 在后 → 仍判 ready（shell 实际用的就是后者）', async () => {
    const danglingDir = makeTempDir('lark-dangling-first-');
    symlinkSync(join(danglingDir, 'gone.js'), join(danglingDir, LARK_DEPS_SKILL_NAME));
    const goodDir = makeTempDir('lark-good-second-');
    const shim = makeTempFile('lark-uat-shim.js', '// shim\n');
    symlinkSync(shim, join(goodDir, LARK_DEPS_SKILL_NAME));

    const originalPath = process.env.PATH;
    process.env.PATH = `${danglingDir}${delimiter}${goodDir}${delimiter}${originalPath ?? ''}`;
    try {
      // 用真实的 defaultResolveExecutable（这是被 lstat 短路坑到的那条路径）
      const p = createLarkDepsProvider({
        binPath: makeTempFile('lark-cli', 'fake binary'),
        skillDir: makeTempSkillDir(),
        exec: async (cmd) => (cmd === 'bash'
          ? { ok: true, output: '' }
          : { ok: true, output: 'lark-cli version 1.0.98' }),
      });
      const items = await p.status();
      expect(items[1]?.phase).toBe('ready');
      expect(items[1]?.detail).toMatch(/lark-uat-shim\.js$/);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('PATH 上只有悬空软链 → failed 并说明悬空（不是误导性的「未安装」）', async () => {
    const dir = makeTempDir('lark-only-dangling-');
    symlinkSync(join(dir, 'gone.js'), join(dir, LARK_DEPS_SKILL_NAME));
    const originalPath = process.env.PATH;
    process.env.PATH = dir;
    try {
      const p = createLarkDepsProvider({
        binPath: makeTempFile('lark-cli', 'fake binary'),
        skillDir: makeTempSkillDir(),
        exec: async () => ({ ok: true, output: 'lark-cli version 1.0.98' }),
      });
      const items = await p.status();
      expect(items[1]?.phase).toBe('failed');
      expect(items[1]?.detail).toContain('悬空软链');
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('PATH 里混进普通文件（ENOTDIR）不把整个状态探测搞崩', async () => {
    // lstatSync 的 throwIfNoEntry:false 只吞 ENOENT；PATH 里有个普通文件时 join 出来的
    // 路径会抛 ENOTDIR，若不加 try 就会让 status() 整体失败、Skills 页退化成「状态读取失败」。
    const fileAsDir = makeTempFile('not-a-dir', 'x');
    const goodDir = makeTempDir('lark-good-');
    const shim = makeTempFile('lark-uat-shim.js', '// shim\n');
    symlinkSync(shim, join(goodDir, LARK_DEPS_SKILL_NAME));

    const originalPath = process.env.PATH;
    process.env.PATH = `${fileAsDir}${delimiter}${goodDir}`;
    try {
      const p = createLarkDepsProvider({
        binPath: makeTempFile('lark-cli', 'fake binary'),
        skillDir: makeTempSkillDir(),
        exec: async () => ({ ok: true, output: 'lark-cli version 1.0.98' }),
      });
      const items = await p.status();
      expect(items[1]?.phase).toBe('ready');
      expect(items[1]?.detail).toMatch(/lark-uat-shim\.js$/);
    } finally {
      process.env.PATH = originalPath;
    }
  });

  it('OFFICIAL_NPM_PACKAGE 常量与实际包名一致（文案与卸载命令同源）', () => {
    expect(OFFICIAL_NPM_PACKAGE).toBe('@larksuite/cli');
  });
});
