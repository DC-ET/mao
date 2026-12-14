#!/usr/bin/env node
/**
 * lark-cli ECP→UAT shim
 *
 * 职责：把「Mao 注入的 ECP 会话票」换成「飞书 user_access_token」，
 * 再以环境变量方式交给真正的 lark-cli 执行。
 *
 * 设计依据（来自 lark-cli 源码实测行为，详见 lark-cli-integration.md）：
 * - LARKSUITE_CLI_APP_ID 必填，否则 env provider fail-closed（blocked by env）
 * - env 来源的 UAT 不会自动刷新，必须由本 shim 每次取新（含本地缓存兜底）
 * - env 来源有 UAT 会把身份钉成 user（strict mode），bot 身份不可用
 */
import { execFile } from 'node:child_process';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let APP_ID = process.env.LARKSUITE_CLI_APP_ID || process.env.MAO_LARK_APP_ID || '';
const REAL_BIN = process.env.LARK_CLI_BIN || '/usr/local/lib/lark-cli/lark-cli';
const CACHE_DIR = process.env.LARK_UAT_CACHE_DIR || path.join(os.homedir(), '.cache', 'lark-cli-uat');
const SKEW_MS = 5 * 60 * 1000;      // 提前 5 分钟视为过期（对齐 lark-cli 的 refreshAheadMs）
const DEFAULT_TTL_MS = 2 * 3600e3;  // UAT 默认有效 2 小时

// ── 1. 取 ECP 会话票：环境变量优先，回退 AccessOne 账号档 ──
async function readEcpToken() {
  const fromEnv = String(process.env.ECP_TOKEN ?? '').trim();
  if (fromEnv) return fromEnv;

  const appDataDir = process.env.ACCESS_ONE_APP_DATA_DIR || resolveAppDataDir();
  const root = path.join(appDataDir, 'com.access.accessone');
  try {
    const profiles = JSON.parse(await readFile(path.join(root, 'profiles.json'), 'utf8'));
    const activeProfileId = String(profiles?.activeProfileId ?? '').trim();
    if (!activeProfileId) return null;
    const account = JSON.parse(
      await readFile(path.join(root, 'profiles', activeProfileId, 'account.json'), 'utf8'),
    );
    return String(account?.ecp_session_token ?? '').trim() || null;
  } catch {
    return null;
  }
}

function resolveAppDataDir(platform = process.platform, env = process.env, homedir = os.homedir()) {
  if (platform === 'win32') return env.APPDATA || path.join(homedir, 'AppData', 'Roaming');
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support');
  return env.XDG_CONFIG_HOME || path.join(homedir, '.config');
}

// ── 2. 本地缓存：按 ECP 票指纹隔离，换票后不会读到旧 UAT ──
function cacheFileFor(ecpToken) {
  const fp = Buffer.from(ecpToken).toString('base64url').slice(0, 24);
  return path.join(CACHE_DIR, `uat-${fp}.json`);
}

async function readCache(ecpToken) {
  try {
    const c = JSON.parse(await readFile(cacheFileFor(ecpToken), 'utf8'));
    if (!c?.uat || !c?.expiresAt) return null;
    if (Date.now() >= Number(c.expiresAt) - SKEW_MS) return null; // 已进入刷新窗口
    return c;
  } catch {
    return null;
  }
}

async function writeCache(ecpToken, uat, expiresAt) {
  await mkdir(CACHE_DIR, { recursive: true, mode: 0o700 });
  const target = cacheFileFor(ecpToken);
  const tmp = `${target}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify({ uat, expiresAt, savedAt: Date.now() }), { mode: 0o600 });
  await rename(tmp, target); // 原子替换，并发不会读到半截文件
}

// ── 3. 向 ECP 换 UAT：OAuth2 token 端点，appCode 与 ecpUserToken 走 query ──
// 依据 Mao 后端 EcpClient#getUserAccessToken（backend-ts/src/auth/ecp.client.ts）。
async function fetchUat(ecpToken) {
  const base = (process.env.ECP_BASE_URL || 'https://ecp.acg.team/api/v1').replace(/\/+$/, '');
  const appCode = process.env.ECP_APP_CODE || 'EK6301';
  const url = `${base}/public/protocols/oauth2/apps/token`
    + `?appCode=${encodeURIComponent(appCode)}&ecpUserToken=${encodeURIComponent(ecpToken)}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(process.env.ECP_TIMEOUT_MS || 10000));
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json' },
      signal: ctl.signal,
    });
    const body = await res.json().catch(() => null);
    if (res.status === 401 || res.status === 403) {
      throw Object.assign(new Error('ECP 会话票已失效，请在 Mao 中重新登录'), { code: 'ECP_SESSION_INVALID' });
    }
    if (!res.ok) {
      const detail = String(body?.error_description ?? body?.error ?? body?.message ?? '').trim();
      throw Object.assign(
        new Error(detail ? `ECP 换取 UAT 失败（HTTP ${res.status}）：${detail}` : `ECP 换取 UAT 失败（HTTP ${res.status}）`),
        { code: 'ECP_HTTP' },
      );
    }
    const data = body?.data && typeof body.data === 'object' ? body.data : body;
    const uat = String(data?.access_token ?? data?.userAccessToken ?? data?.accessToken ?? data?.token ?? '').trim();
    if (!uat) throw Object.assign(new Error('ECP 响应缺少 user_access_token'), { code: 'ECP_BAD_SHAPE' });
    const expiresIn = Number(data?.expires_in ?? data?.expiresIn ?? 0);
    const expiresAt = expiresIn > 0 ? Date.now() + expiresIn * 1000 : Date.now() + DEFAULT_TTL_MS;
    return { uat, expiresAt };
  } finally {
    clearTimeout(timer);
  }
}

async function resolveUat() {
  const ecpToken = await readEcpToken();
  if (!ecpToken) {
    throw Object.assign(new Error('未找到 ECP 会话票：请先在 Mao 完成 ECP 飞书登录'), { code: 'ECP_MISSING' });
  }
  const cached = await readCache(ecpToken);
  if (cached) return { ...cached, source: 'cache' };

  const fresh = await fetchUat(ecpToken);
  await writeCache(ecpToken, fresh.uat, fresh.expiresAt);
  return { ...fresh, source: 'ecp' };
}

// UAT 的 JWT payload 带 client_id，即签发它的飞书应用 AppID；缺配置时可直接取用。
function appIdFromUat(uat) {
  try {
    const payload = String(uat).split('.')[1];
    if (!payload) return '';
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return String(json?.client_id ?? '').trim();
  } catch {
    return '';
  }
}

function fail(err) {
  // 与 lark-cli 的输出契约一致：失败信封写 stderr，退出码 3 = 认证/授权/配置
  process.stderr.write(JSON.stringify({
    ok: false,
    error: { type: 'credential', subtype: err.code || 'unknown', message: err.message },
  }) + '\n');
  process.exit(3);
}

// 不需要凭证的纯本地命令：这些即使没有 ECP 票也应放行。
// 依据实测：skills list/read、--help、--version、schema 均不触发凭证解析。
const CREDENTIAL_FREE_PREFIXES = [
  ['skills'], ['schema'], ['completion'], ['doctor'],
];

function isCredentialFree(argv) {
  const args = argv.filter((a) => !a.startsWith('-'));
  if (args.length === 0) return true;                       // 裸调用 → 打 help
  if (argv.includes('--help') || argv.includes('-h') || argv.includes('--version')) return true;
  return CREDENTIAL_FREE_PREFIXES.some((p) => p.every((tok, i) => args[i] === tok));
}

async function main() {
  const argv = process.argv.slice(2);
  const env = { ...process.env };
  const credentialFree = isCredentialFree(argv);

  let resolved = null;
  try {
    resolved = await resolveUat();
  } catch (e) {
    // 降级策略（按命令是否需要凭证区分，避免给出误导性的错误）：
    //  - 纯本地命令（--help / skills / schema）不需要凭证 → 无票时照常放行；
    //  - 其余命令一律 fail-closed：有票但换票失败属于真实认证问题，
    //    静默降级只会让 Agent 看到 lark-cli 那条含糊的 env provider 报错。
    // LARK_UAT_REQUIRED=1 可把本地命令也纳入 fail-closed。
    const allowDegrade = credentialFree && process.env.LARK_UAT_REQUIRED !== '1';
    if (!allowDegrade) {
      fail(e);
    }
    process.stderr.write(
      `[lark-uat-shim] warning: ${e.message}；本次以无凭证方式执行（仅 --help/skills/schema 等本地命令可用）\n`);
  }

  if (resolved) {
    APP_ID = APP_ID || appIdFromUat(resolved.uat);
    if (!APP_ID) {
      fail(Object.assign(
        new Error('无法确定飞书 AppID：请设置 LARKSUITE_CLI_APP_ID 或 MAO_LARK_APP_ID'),
        { code: 'APP_ID_MISSING' },
      ));
    }
    // 有 UAT 才注入 APP_ID：env provider 在「只给 APP_ID 不给 token」时会 fail-closed 挡掉一切命令
    env.LARKSUITE_CLI_APP_ID = APP_ID;
    env.LARKSUITE_CLI_USER_ACCESS_TOKEN = resolved.uat;
    if (process.env.LARK_UAT_DEBUG === '1') {
      process.stderr.write(
        `[lark-uat-shim] source=${resolved.source} expiresAt=${new Date(resolved.expiresAt).toISOString()}\n`);
    }
  }

  const child = execFile(REAL_BIN, process.argv.slice(2), { env, maxBuffer: 64 * 1024 * 1024 });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  child.on('error', (e) => {
    fail(Object.assign(new Error(`无法启动 lark-cli（${REAL_BIN}）：${e.message}`), { code: 'BIN_MISSING' }));
  });
  child.on('exit', (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
}

await main();
