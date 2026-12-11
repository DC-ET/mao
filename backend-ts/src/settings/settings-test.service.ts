import { Client } from 'ldapts';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { hasText } from '../common/case.js';
import type { EmailSmtpSettings, LdapSettings, OssSettings } from './types.js';
import { errorText } from '../common/errors.js';

export interface LdapTestClient {
  bind(dn: string, password: string): Promise<void>;
  search(base: string, options: Record<string, unknown>): Promise<{ searchEntries: unknown[] }>;
  unbind(): Promise<void>;
}

export type LdapClientFactory = (url: string) => LdapTestClient;

/** 飞书开放平台 OAuth 端点（官方固定地址，不做后台配置）。 */
export const FEISHU_AUTHORIZE_URL = 'https://open.feishu.cn/open-apis/authen/v1/authorize';
export const FEISHU_TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v1/oidc/access_token';
export const FEISHU_USER_INFO_URL = 'https://open.feishu.cn/open-apis/authen/v1/user_info';
export const FEISHU_APP_TOKEN_URL = 'https://open.feishu.cn/open-apis/auth/v3/app_access_token/internal';

export interface FeishuTestHttp {
  postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<{ ok: boolean; json: Record<string, unknown> }>;
}

function fail(message: string): never {
  throw new BusinessException(ErrorCode.PARAM_INVALID, message);
}

/** 验证 LDAP 连通性：管理账号 bind + 在 userSearchBase 下执行一次搜索。 */
export async function testLdapConnection(cfg: LdapSettings, clientFactory: LdapClientFactory): Promise<void> {
  if (!hasText(cfg.url) || !hasText(cfg.baseDn)) {
    fail('LDAP 地址和 Base DN 不能为空');
  }
  if (!hasText(cfg.userDn) || !hasText(cfg.password)) {
    fail('LDAP 绑定账号和密码不能为空');
  }
  const client = clientFactory(cfg.url);
  try {
    await client.bind(cfg.userDn, cfg.password);
    const searchBase = `${cfg.userSearchBase},${cfg.baseDn}`;
    await client.search(searchBase, { scope: 'sub', filter: '(objectClass=*)', sizeLimit: 1, attributes: ['dn'] });
  } catch (e) {
    fail(`LDAP 连接失败: ${errorText(e)}`);
  } finally {
    try {
      await client.unbind();
    } catch {
      /* ignore */
    }
  }
}

/** 验证飞书应用凭证：用 appId/appSecret 换取 app_access_token。 */
export async function testFeishuCredentials(appId: string, appSecret: string, http: FeishuTestHttp): Promise<void> {
  if (!hasText(appId) || !hasText(appSecret)) {
    fail('飞书 App ID 和 App Secret 不能为空');
  }
  let res: { ok: boolean; json: Record<string, unknown> };
  try {
    res = await http.postJson(FEISHU_APP_TOKEN_URL, { app_id: appId, app_secret: appSecret });
  } catch (e) {
    fail(`飞书接口请求失败: ${errorText(e)}`);
  }
  if (!res.ok) {
    fail('飞书应用凭证接口请求失败');
  }
  if (Number(res.json.code) !== 0) {
    fail(`飞书接口错误: ${String(res.json.msg ?? '')}`);
  }
}

/**
 * 对象存储连通性测试（多云预签名直传，技术方案 2026-11-21）：
 * 对固定探针 key 真实发起预签名 PUT（写入 1 字节内容）后尽力 DELETE 清理。
 * PUT 成功即证明 AccessKey 有效、bucket 存在且可写——比旧 STS 试签（只验凭证）
 * 验证得更完整；DELETE 失败不影响结论。
 */
export type StorageProbeMethod = 'PUT' | 'GET' | 'DELETE';

export interface StorageProbeHttp {
  request(url: string, init: { method: StorageProbeMethod; headers?: Record<string, string>; body?: string }): Promise<{ ok: boolean; status: number; body: string }>;
}

export interface ObjectStorageProbeDeps {
  /** 对探针 key 签发预签名 URL；OSS / OBS 的 contentType 参与签名，其余云忽略。 */
  sign: (key: string, expiresSeconds: number, method: StorageProbeMethod, contentType: string) => string;
}

export const STORAGE_PROBE_KEY = 'uploads/.mao-probe';

export function defaultStorageProbeHttp(timeoutMs = 10_000): StorageProbeHttp {
  return {
    async request(url, init) {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      return { ok: res.ok, status: res.status, body: await res.text().catch(() => '') };
    },
  };
}

export async function testObjectStorageProbe(
  label: string,
  requiredEntries: Array<[string, string]>,
  deps: ObjectStorageProbeDeps,
  http: StorageProbeHttp = defaultStorageProbeHttp(),
): Promise<void> {
  for (const [fieldName, value] of requiredEntries) {
    if (!hasText(value)) {
      fail(`${fieldName} 不能为空`);
    }
  }
  let putRes: { ok: boolean; status: number; body: string };
  try {
    putRes = await http.request(deps.sign(STORAGE_PROBE_KEY, 60, 'PUT', 'text/plain'), {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: 'mao-probe',
    });
  } catch (e) {
    fail(`${label} 连接失败: ${errorText(e)}（请检查 endpoint/region 与网络连通性，浏览器直传还需 bucket CORS 放行）`);
  }
  if (!putRes.ok) {
    fail(`${label} 预签名直传被拒绝 (HTTP ${putRes.status})：请确认 AccessKey 对 bucket 有写入权限${putRes.body ? `；响应: ${putRes.body.slice(0, 200)}` : ''}`);
  }
  try {
    await http.request(deps.sign(STORAGE_PROBE_KEY, 60, 'DELETE', ''), { method: 'DELETE' });
  } catch {
    // 探针清理失败不影响连通性结论
  }
}

/** 归档私有前缀探针 key；与附件 uploads/.mao-probe 隔离。 */
export const BROWSER_REPLAY_ARCHIVE_PROBE_KEY = 'browser-replays/.mao-probe';
const ARCHIVE_PROBE_CONTENT = 'x';

export interface PrivateStorageProbeResult {
  /** DELETE 失败不影响读写/私有性结论，但调用方应提示手动清理。 */
  cleanupWarning: string | null;
}

/**
 * 归档存储连通性 + 私有性探针（技术方案 2026-11-30 §8.2）：
 * PUT 1 字节 → 签名 GET 校验内容 → 匿名 GET 必须非 2xx → 签名 DELETE 清理。
 * 签名 GET/DELETE 的 contentType 必须为空，不能复用附件 OBS 探针的 text/plain 回退。
 */
export async function testPrivateStorageProbe(
  label: string,
  requiredEntries: Array<[string, string]>,
  deps: ObjectStorageProbeDeps,
  http: StorageProbeHttp = defaultStorageProbeHttp(),
): Promise<PrivateStorageProbeResult> {
  for (const [fieldName, value] of requiredEntries) {
    if (!hasText(value)) fail(`${fieldName} 不能为空`);
  }

  let putRes: { ok: boolean; status: number; body: string };
  try {
    putRes = await http.request(deps.sign(BROWSER_REPLAY_ARCHIVE_PROBE_KEY, 60, 'PUT', 'text/plain'), {
      method: 'PUT',
      headers: { 'content-type': 'text/plain' },
      body: ARCHIVE_PROBE_CONTENT,
    });
  } catch (e) {
    fail(`${label} 连接失败: ${errorText(e)}（请检查 endpoint/region 与网络连通性）`);
  }
  if (!isHttp2xx(putRes.status)) {
    fail(`${label} 归档探针上传被拒绝 (HTTP ${putRes.status})：请确认 AccessKey 对 bucket 有写入权限${putRes.body ? `；响应: ${putRes.body.slice(0, 200)}` : ''}`);
  }

  let cleanupWarning: string | null = null;
  try {
    const signedGetUrl = deps.sign(BROWSER_REPLAY_ARCHIVE_PROBE_KEY, 60, 'GET', '');
    let signedGetRes: { ok: boolean; status: number; body: string };
    try {
      signedGetRes = await http.request(signedGetUrl, { method: 'GET' });
    } catch (e) {
      fail(`${label} 归档探针签名读取失败: ${errorText(e)}`);
    }
    if (!isHttp2xx(signedGetRes.status) || signedGetRes.body !== ARCHIVE_PROBE_CONTENT) {
      fail(`归档凭证无读取权限或对象不可读 (HTTP ${signedGetRes.status})${signedGetRes.body !== ARCHIVE_PROBE_CONTENT ? '：探针内容校验失败' : ''}`);
    }

    // 三家签名参数均在 query 中；去掉 query 即同一对象的匿名 URL。
    const anonymousUrl = signedGetUrl.split(/[?#]/, 1)[0];
    let anonymousRes: { ok: boolean; status: number; body: string };
    try {
      anonymousRes = await http.request(anonymousUrl, { method: 'GET' });
    } catch (e) {
      fail(`${label} 归档前缀匿名读取检查失败: ${errorText(e)}`);
    }
    if (isHttp2xx(anonymousRes.status)) {
      fail('归档前缀可匿名读取，请改用私有 bucket 或收紧 bucket policy');
    }
  } finally {
    try {
      const deleteRes = await http.request(deps.sign(BROWSER_REPLAY_ARCHIVE_PROBE_KEY, 60, 'DELETE', ''), { method: 'DELETE' });
      if (!isHttp2xx(deleteRes.status)) {
        cleanupWarning = `探针对象清理失败（HTTP ${deleteRes.status}），请手动删除 ${BROWSER_REPLAY_ARCHIVE_PROBE_KEY}`;
      }
    } catch (e) {
      cleanupWarning = `探针对象清理失败: ${errorText(e)}；请手动删除 ${BROWSER_REPLAY_ARCHIVE_PROBE_KEY}`;
    }
  }
  return { cleanupWarning };
}

function isHttp2xx(status: number): boolean {
  return status >= 200 && status < 300;
}

/** 邮箱格式：与 user.service.ts / settings.service.ts 保存校验口径一致。 */
const EMAIL_PATTERN = /^[\w.+-]+@[\w-]+(\.[\w-]+)+$/;

/** 邮件发送最小形状（EmailWebhookSender 满足；测试可注入 stub）。 */
export interface EmailTestSender {
  send(to: string, message: { text: string }): Promise<{ success: boolean; error: string | null }>;
}

/**
 * 验证 SMTP 配置（决策 8）：用当前（表单 overrides 与已存合并后的）配置发一封
 * 测试邮件到管理员自己的 user.email。管理员未填邮箱时拒绝并提示先去个人资料填写。
 * cfg.enabled 由路由强制置 true：未启用的实例也要能先测通再开启。
 */
export async function testSmtpConnection(cfg: EmailSmtpSettings, toEmail: string, sender: EmailTestSender): Promise<void> {
  if (!hasText(toEmail)) {
    fail('请先在个人资料中填写邮箱，再测试邮件通知');
  }
  if (!EMAIL_PATTERN.test(toEmail.trim())) {
    fail('个人资料中的邮箱格式不正确，请先修改');
  }
  if (!cfg.enabled || !hasText(cfg.smtpHost)) {
    fail('SMTP 服务器地址不能为空');
  }
  if (!Number.isInteger(cfg.smtpPort) || cfg.smtpPort < 1 || cfg.smtpPort > 65535) {
    fail('SMTP 端口必须是 1-65535 之间的整数');
  }
  if (hasText(cfg.fromAddr) && !EMAIL_PATTERN.test(cfg.fromAddr.trim())) {
    fail('发件人地址邮箱格式不正确');
  }
  if (!hasText(cfg.fromAddr) && !hasText(cfg.smtpUser)) {
    fail('发件人地址不能为空（留空则使用 SMTP 用户名）');
  }
  const result = await sender.send(toEmail.trim(), {
    text: 'Mao Agent 测试通知\n这是一封来自 Mao 管理后台的测试邮件，表示 SMTP 配置可用。',
  });
  if (!result.success) {
    fail(result.error ?? '测试邮件发送失败');
  }
}

export function defaultLdapClientFactory(): LdapClientFactory {
  return (url: string) => new Client({ url }) as unknown as LdapTestClient;
}

/** 供测试接口复用：入参缺省（null/空串）时回落到已保存配置。 */
export function mergeWithDefaults<T>(overrides: Partial<T>, stored: T): T {
  const out = { ...stored };
  for (const [k, v] of Object.entries(overrides)) {
    if (v != null && !(typeof v === 'string' && !hasText(v))) {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}
