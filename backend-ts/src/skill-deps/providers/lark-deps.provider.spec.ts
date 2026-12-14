import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LARK_CLI_BIN,
  LARK_DEPS_INSTALL_CONFIRM,
  LARK_DEPS_SKILL_NAME,
  createLarkDepsProvider,
} from './lark-deps.provider.js';

const tempDirs: string[] = [];
afterEach(() => {
  tempDirs.length = 0;
});

function makeTempFile(name: string, content = ''): string {
  const dir = mkdtempSync(join(tmpdir(), 'lark-deps-'));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, content);
  return file;
}

type ExecMock = (cmd: string, args: string[], timeoutMs: number) => Promise<{ ok: boolean; output: string }>;

function provider(overrides: {
  binPath?: string;
  shimPath?: string | null;
  exec?: ExecMock;
  runInstall?: (dir: string) => Promise<void>;
} = {}) {
  const exec = overrides.exec ?? (async () => ({ ok: true, output: 'lark-cli version 1.0.98' }));
  return createLarkDepsProvider({
    binPath: overrides.binPath ?? makeTempFile('lark-cli', 'fake binary'),
    skillDir: mkdtempSync(join(tmpdir(), 'lark-skill-')),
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

  it('ensureForSkills 只在名单命中且未就绪时触发安装', async () => {
    const runInstall = vi.fn(async () => {});
    const p = provider({ binPath: join(tmpdir(), 'no-such-lark-cli'), runInstall });

    p.ensureForSkills!(['git']);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(runInstall).not.toHaveBeenCalled();

    p.ensureForSkills!([LARK_DEPS_SKILL_NAME]);
    await vi.waitFor(() => expect(runInstall).toHaveBeenCalledTimes(1));
  });
});
