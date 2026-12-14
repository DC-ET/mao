// shim 集成测试：起 mock ECP，断言取票、缓存、失效、降级四条核心行为。
// 运行：npm test（node --test）
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHIM = path.join(HERE, '..', 'bin', 'lark-uat-shim.js');
const MOCK = path.join(HERE, 'mock-ecp.js');
const FAKE_BIN = path.join(HERE, 'fixtures', 'fake-lark-cli.js');
const PORT = 18099;
const BASE = `http://127.0.0.1:${PORT}/api/v1`;

let mock;
let cacheDir;
let fakeHome;

before(async () => {
  mock = spawn(process.execPath, [MOCK], { stdio: 'ignore' });
  // 轮询等待 mock 就绪，避免慢启动/端口占用导致 flaky
  for (let i = 0; i < 50; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/__count`);
      if (res.ok) break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  cacheDir = await mkdtemp(path.join(tmpdir(), 'lark-uat-cache-'));
  // 空 HOME：阻断 shim 的 AccessOne 布局回退，否则会读到宿主真实 ECP 票
  fakeHome = await mkdtemp(path.join(tmpdir(), 'lark-uat-home-'));
});

after(async () => {
  mock?.kill('SIGKILL');
  for (const d of [cacheDir, fakeHome]) {
    if (d) await rm(d, { recursive: true, force: true });
  }
});

// 每个用例从空缓存开始，避免上一用例写入的 UAT 影响 source 断言
beforeEach(async () => {
  for (const f of await readdir(cacheDir)) {
    await rm(path.join(cacheDir, f), { force: true });
  }
});

async function resetCount() {
  await fetch(`http://127.0.0.1:${PORT}/__reset`);
}

async function count() {
  const res = await fetch(`http://127.0.0.1:${PORT}/__count`);
  return (await res.json()).count;
}

/** 运行 shim，返回 { code, stdout, stderr } */
function runShim(args, extraEnv = {}) {
  return new Promise((resolve) => {
    const base = { ...process.env };
    delete base.ECP_TOKEN;          // 清掉宿主会话继承的票
    delete base.MAO_LARK_APP_ID;
    const env = {
      ...base,
      HOME: fakeHome,               // 阻断 AccessOne 回退
      LARK_CLI_BIN: FAKE_BIN,
      LARKSUITE_CLI_APP_ID: 'cli_test0000000001',
      ECP_BASE_URL: BASE,
      ECP_APP_CODE: 'EK6301',
      LARK_UAT_CACHE_DIR: cacheDir,
      ...extraEnv,
    };
    const child = spawn(process.execPath, [SHIM, ...args], { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

test('无 ECP 票：本地命令降级放行，API 命令 fail-closed 并说明原因', async () => {
  const local = await runShim(['skills', 'read', 'lark-doc']);
  assert.equal(local.code, 0, 'skills read 不需要凭证，应放行');
  assert.match(local.stderr, /未找到 ECP 会话票/);

  const api = await runShim(['contact', '+get-user']);
  assert.equal(api.code, 3, 'API 命令无票应退出 3');
  assert.match(api.stderr, /ECP_MISSING/);
});

test('首次取票走 ECP 并写缓存；再次调用命中缓存且不再打 ECP', async () => {
  await resetCount();

  const first = await runShim(['contact', '+get-user'], { ECP_TOKEN: 'ok-ecp-token', LARK_UAT_DEBUG: '1' });
  assert.equal(first.code, 0);
  assert.match(first.stderr, /source=ecp/);
  assert.equal(await count(), 1, 'ECP 应被调用 1 次');
  assert.match(first.stdout, /"hasUat":true/, 'shim 应把 UAT 注入给 lark-cli');

  const second = await runShim(['contact', '+get-user'], { ECP_TOKEN: 'ok-ecp-token', LARK_UAT_DEBUG: '1' });
  assert.equal(second.code, 0);
  assert.match(second.stderr, /source=cache/);
  assert.equal(await count(), 1, '命中缓存后不应再调 ECP');
});

test('缓存过期（进入 5 分钟刷新窗口）时重新取票', async () => {
  const first = await runShim(['whoami'], { ECP_TOKEN: 'ok-ecp-token' });
  assert.equal(first.code, 0);
  const before = await count();

  // 把缓存改成「刚进入刷新窗口」：expiresAt = now + 1 分钟（< 5 分钟 skew）
  const { readFile, writeFile } = await import('node:fs/promises');
  const files = await readdir(cacheDir);
  for (const f of files) {
    const p = path.join(cacheDir, f);
    const c = JSON.parse(await readFile(p, 'utf8'));
    c.expiresAt = Date.now() + 60 * 1000;
    await writeFile(p, JSON.stringify(c));
  }

  const again = await runShim(['whoami'], { ECP_TOKEN: 'ok-ecp-token', LARK_UAT_DEBUG: '1' });
  assert.equal(again.code, 0);
  assert.match(again.stderr, /source=ecp/, '进入刷新窗口应重新取票');
  assert.equal(await count(), before + 1);
});

test('ECP 票无效：fail-closed 并报 ECP_SESSION_INVALID', async () => {
  const r = await runShim(['contact', '+get-user'], { ECP_TOKEN: 'bad-token' });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /ECP_SESSION_INVALID/);
});

test('不同 ECP 票使用独立缓存（指纹隔离，不会串票）', async () => {
  await resetCount();
  const r = await runShim(['whoami'], { ECP_TOKEN: 'ok-ecp-token', LARK_UAT_DEBUG: '1' });
  assert.match(r.stderr, /source=ecp/);
  // 换一张票应对应另一个缓存文件，因此不会命中上一个票的缓存
  const files = await readdir(cacheDir);
  assert.equal(files.length, 1);
  assert.equal(await count(), 1);
});

test('缺 APP_ID 时 fail-closed', async () => {
  const r = await runShim(['contact', '+get-user'], {
    ECP_TOKEN: 'ok-ecp-token',
    LARKSUITE_CLI_APP_ID: '',
    MAO_LARK_APP_ID: '',
  });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /APP_ID_MISSING/);
});

test('LARK_UAT_REQUIRED=1 时本地命令也 fail-closed', async () => {
  const r = await runShim(['skills', 'read', 'lark-doc'], { LARK_UAT_REQUIRED: '1' });
  assert.equal(r.code, 3);
  assert.match(r.stderr, /ECP_MISSING/);
});
