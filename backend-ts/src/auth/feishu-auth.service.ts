import { randomUUID, createHash } from 'node:crypto';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { hasText } from '../common/case.js';
import { JwtService } from '../crypto/jwt.service.js';
import { UserService } from '../user/user.service.js';
import type { DefaultUserAvatarFactory } from '../user/default-avatar.js';
import type { LoginVO, User, UserRepository, UserRoleRepository } from '../user/types.js';
import type { FeishuOAuthSettings } from '../settings/types.js';
import { FEISHU_APP_TOKEN_URL, FEISHU_AUTHORIZE_URL, FEISHU_TOKEN_URL, FEISHU_USER_INFO_URL } from '../settings/settings-test.service.js';
import { formatNow, isShanghaiExpired } from './auth.service.js';
import { buildUniqueUsername } from './username.js';
import { errorText } from '../common/errors.js';

export const FEISHU_PENDING = 'PENDING';
export const FEISHU_SUCCESS = 'SUCCESS';
export const FEISHU_FAILED = 'FAILED';
export const FEISHU_EXPIRED = 'EXPIRED';
const FEISHU_PROCESSING = 'PROCESSING';
const STATE_EXPIRES_SECONDS = 300;
const POLL_INTERVAL_SECONDS = 2;

export interface FeishuOauthState {
  id?: number;
  state: string;
  status: string;
  userId?: number | null;
  errorMessage?: string | null;
  expiresAt: string;
  consumedAt?: string | null;
}

export interface FeishuOauthStateRepository {
  insert(row: FeishuOauthState): Promise<void>;
  findByState(state: string): Promise<FeishuOauthState | null>;
  updateByState(state: string, expectedStatus: string, patch: Partial<FeishuOauthState>): Promise<number>;
  consumeSuccess(state: string, now: string): Promise<number>;
  claimPending(state: string, now: string): Promise<number>;
}

export interface FeishuHttp {
  postJson(url: string, body: unknown, headers?: Record<string, string>): Promise<{ ok: boolean; json: Record<string, unknown> }>;
  getJson(url: string, headers?: Record<string, string>): Promise<{ ok: boolean; json: Record<string, unknown> }>;
}

export class FeishuAuthService {
  constructor(
    private readonly userRepo: UserRepository,
    private readonly userRoleRepo: UserRoleRepository,
    private readonly stateRepo: FeishuOauthStateRepository,
    private readonly jwtService: JwtService,
    private readonly getConfig: () => Promise<FeishuOAuthSettings>,
    private readonly http: FeishuHttp = defaultFeishuHttp(),
    private readonly onUserAuthenticated?: (user: User, targetUserId?: number, state?: string) => Promise<void>,
    /** 首次建号飞书未返回头像时生成默认头像，缺省不生成。 */
    private readonly defaultAvatar?: DefaultUserAvatarFactory,
  ) {}

  async isEnabled(): Promise<boolean> {
    const cfg = await this.getConfig();
    return cfg.enabled && hasText(cfg.appId) && cfg.appId !== '1234567890';
  }

  /** 设置页发起的飞书绑定（state 携带目标 userId），ECP 全站登录开启时仍允许。 */
  async isBindingOnlyState(state: string | undefined): Promise<boolean> {
    if (!hasText(state)) return false;
    const oauthState = await this.stateRepo.findByState(state!);
    return oauthState?.userId != null;
  }

  async getQrCodeUrl(userId?: number) {
    await this.ensureEnabled();
    await this.ensureAppIdConfigured();
    const state = randomUUID();
    const expiresAt = plusSeconds(STATE_EXPIRES_SECONDS);
    await this.stateRepo.insert({
      state,
      status: FEISHU_PENDING,
      userId,
      expiresAt,
    });
    const authUrl = this.buildAuthorizeUrl(state, await this.getConfig());
    return {
      authUrl,
      qrCodeUrl: authUrl,
      state,
      expiresIn: STATE_EXPIRES_SECONDS,
      pollInterval: POLL_INTERVAL_SECONDS,
    };
  }

  async handleCallback(code: string): Promise<LoginVO> {
    await this.ensureEnabled();
    await this.ensureFullyConfigured();
    const user = await this.authenticateByCode(code);
    await this.onUserAuthenticated?.(user);
    return this.buildLoginVO(user);
  }

  async completeStateWithCode(state: string | undefined, code: string | undefined): Promise<User> {
    await this.ensureEnabled();
    await this.ensureFullyConfigured();
    if (!hasText(state)) {
      throw new BusinessException(5002, '飞书登录 state 不能为空');
    }
    if (!hasText(code)) {
      await this.markStateFailed(state!, '授权码不能为空');
      throw new BusinessException(5002, '授权码不能为空');
    }
    const oauthState = await this.stateRepo.findByState(state!);
    if (!oauthState) {
      throw new BusinessException(5002, '飞书登录二维码不存在');
    }
    if (oauthState.status !== FEISHU_PENDING) {
      throw new BusinessException(5002, '飞书登录二维码状态无效');
    }
    if (this.isExpired(oauthState)) {
      await this.markStateExpired(state!);
      throw new BusinessException(5002, '飞书登录二维码已过期');
    }
    if (await this.stateRepo.claimPending(state!, formatNow()) !== 1) {
      throw new BusinessException(5002, '飞书登录二维码已使用或已过期');
    }
    try {
      const user = await this.authenticateByCode(code!);
      this.ensureUserEnabled(user);
      const targetUserId = oauthState.userId ?? user.id;
      if (oauthState.userId != null && user.id !== oauthState.userId) {
        const targetUser = await this.userRepo.findById(oauthState.userId);
        if (targetUser == null) throw new BusinessException(5002, '绑定用户不存在');
        this.ensureUserEnabled(targetUser);
      }
      if (await this.stateRepo.updateByState(state!, FEISHU_PROCESSING, {
        status: FEISHU_SUCCESS,
        userId: targetUserId,
        errorMessage: null,
      }) !== 1) throw new BusinessException(5002, '飞书登录二维码已使用或已过期');
      return user;
    } catch (e) {
      const message = errorText(e);
      try {
        await this.stateRepo.updateByState(state!, FEISHU_PROCESSING, { status: FEISHU_FAILED, errorMessage: message });
      } catch (stateError) {
        console.error('Feishu OAuth state failure update failed', stateError);
      }
      if (e instanceof BusinessException) throw e;
      console.error('Feishu OAuth state callback failed', e);
      throw new BusinessException(5002, `飞书登录失败: ${message}`);
    }
  }

  async getLoginStatus(state: string | undefined) {
    if (!(await this.isEnabled())) {
      return { status: FEISHU_FAILED, message: '飞书登录未启用' };
    }
    if (!hasText(state)) {
      return { status: FEISHU_FAILED, message: '飞书登录 state 不能为空' };
    }
    const oauthState = await this.stateRepo.findByState(state!);
    if (!oauthState) {
      return { status: FEISHU_FAILED, message: '飞书登录二维码不存在' };
    }
    if (oauthState.status === FEISHU_PENDING && this.isExpired(oauthState)) {
      await this.markStateExpired(state!);
      return { status: FEISHU_EXPIRED, message: '飞书登录二维码已过期' };
    }
    if (oauthState.status === FEISHU_SUCCESS) {
      return this.consumeSuccessState(oauthState);
    }
    if (oauthState.status === FEISHU_PROCESSING && this.isExpired(oauthState)) {
      await this.stateRepo.updateByState(state!, FEISHU_PROCESSING, { status: FEISHU_EXPIRED, errorMessage: '飞书登录二维码已过期' });
      return { status: FEISHU_EXPIRED, message: '飞书登录二维码已过期' };
    }
    return { status: oauthState.status, message: oauthState.errorMessage };
  }

  /** mobile：请求来自安卓系统浏览器（安卓壳发起的授权在外部浏览器完成），成功页渲染「返回 App」按钮 */
  async renderCallbackPage(state?: string, code?: string, mobile = false): Promise<string> {
    try {
      const user = await this.completeStateWithCode(state, code);
      // 绑定场景：state 携带设置页发起绑定的目标用户 ID（与扫码登录用户不同）。
      // 此时应把扫码用户与目标用户一并传给回调，由回调完成“目标用户 ↔ 扫码飞书身份”的绑定；
      // 登录场景（state 无目标用户）直接以扫码用户自身建立绑定。
      const oauthState = state != null ? await this.stateRepo.findByState(state) : null;
      if (oauthState?.userId != null && oauthState.userId !== user.id) {
        await this.onUserAuthenticated?.(user, oauthState.userId, state);
      } else {
        await this.onUserAuthenticated?.(user, undefined, state);
      }
      return htmlPage(
        '登录成功',
        mobile ? '飞书授权已完成，请返回 Mao App。' : '飞书授权已完成，正在回到原来的页面。',
        true,
        mobile,
      );
    } catch (e) {
      const msg = e instanceof BusinessException ? e.message : '飞书登录失败';
      return htmlPage('登录失败', msg, false);
    }
  }

  private async consumeSuccessState(oauthState: FeishuOauthState) {
    const now = formatNow();
    const updated = await this.stateRepo.consumeSuccess(oauthState.state, now);
    if (updated !== 1) {
      return { status: FEISHU_EXPIRED, message: '飞书登录二维码已使用或已过期' };
    }
    const user = oauthState.userId != null ? await this.userRepo.findById(oauthState.userId) : null;
    if (!user) {
      return { status: FEISHU_FAILED, message: '登录用户不存在' };
    }
    return { status: FEISHU_SUCCESS, login: this.buildLoginVO(user) };
  }

  private async authenticateByCode(code: string): Promise<User> {
    if (!hasText(code)) {
      throw new BusinessException(5002, '授权码不能为空');
    }
    try {
      const appAccessToken = await this.getAppAccessToken(await this.getConfig());
      const userAccessToken = await this.getUserAccessToken(code, appAccessToken);
      const userInfo = await this.getUserInfo(userAccessToken);
      return this.findOrCreateUser(userInfo);
    } catch (e) {
      if (e instanceof BusinessException) {
        throw e;
      }
      console.error('Feishu OAuth callback failed', e);
      throw new BusinessException(5002, `飞书登录失败: ${errorText(e)}`);
    }
  }

  async findOrCreateUser(userInfo: Record<string, unknown>): Promise<User> {
    const name = text(userInfo, 'name');
    const email = text(userInfo, 'email');
    const feishuUserId = this.resolveFeishuUserId(userInfo, email);
    const rawAvatarUrl = String(userInfo.avatar_url ?? '');
    const now = formatNow();
    let user = await this.findByFeishuUserId(feishuUserId);
    if (!user) {
      user = await this.findUserByEmail(email);
    }
    if (!user) {
      const username = await this.resolveUsername(email, feishuUserId);
      const displayName = hasText(name) ? name : '飞书用户';
      const avatarUrl = hasText(rawAvatarUrl) ? rawAvatarUrl : this.defaultAvatar?.(username, displayName);
      user = {
        username,
        displayName,
        email,
        ...(avatarUrl !== undefined ? { avatarUrl } : {}),
        feishuUserId,
        status: 1,
        lastLoginAt: now,
      };
      await this.userRepo.insert(user);
      await this.userRoleRepo.insert({ userId: user.id!, roleId: 2 });
    } else {
      this.ensureUserEnabled(user);
      user.feishuUserId = feishuUserId;
      user.displayName = hasText(name) ? name : user.displayName;
      user.email = email;
      user.lastLoginAt = now;
      await this.userRepo.updateById(user);
    }
    return user;
  }

  private async findByFeishuUserId(feishuUserId: string): Promise<User | null> {
    // repository may not have this method; use username scan via extra hook
    const extra = this.userRepo as UserRepository & { findByFeishuUserId?: (id: string) => Promise<User | null>; findByEmail?: (email: string) => Promise<User | null> };
    if (extra.findByFeishuUserId) {
      return extra.findByFeishuUserId(feishuUserId);
    }
    return null;
  }

  private async findUserByEmail(email: string): Promise<User | null> {
    if (!hasText(email)) {
      return null;
    }
    const extra = this.userRepo as UserRepository & { findByEmail?: (email: string) => Promise<User | null> };
    return extra.findByEmail ? extra.findByEmail(email) : null;
  }

  private resolveUsername(email: string, fallbackId: string): Promise<string> {
    return buildUniqueUsername(
      email,
      { prefix: 'feishu', seed: fallbackId },
      async (username) => (await this.userRepo.findByUsername(username)) !== null,
    );
  }

  resolveFeishuUserId(userInfo: Record<string, unknown>, email: string): string {
    const id = this.firstText(userInfo, 'union_id', 'user_id', 'open_id');
    if (hasText(id)) {
      return id;
    }
    if (hasText(email)) {
      return `email_${uuidName(email.toLowerCase())}`;
    }
    throw new BusinessException(5002, '飞书用户 ID 和邮箱均为空');
  }

  private firstText(node: Record<string, unknown>, ...fields: string[]): string {
    for (const field of fields) {
      const value = text(node, field);
      if (hasText(value)) {
        return value;
      }
    }
    return '';
  }

  private buildLoginVO(user: User): LoginVO {
    this.ensureUserEnabled(user);
    return {
      accessToken: this.jwtService.generateToken(user.id!, user.username),
      refreshToken: this.jwtService.generateRefreshToken(user.id!, user.username),
      expiresIn: 86400,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.displayName,
        email: user.email,
        avatarUrl: user.avatarUrl,
        authSource: UserService.resolveAuthSource(user),
      },
    };
  }

  private ensureUserEnabled(user: User): void {
    if (user.status != null && user.status === 0) {
      throw new BusinessException(5002, '账号已禁用');
    }
  }

  private buildAuthorizeUrl(state: string, cfg: FeishuOAuthSettings): string {
    return `${FEISHU_AUTHORIZE_URL}?app_id=${encodeURIComponent(cfg.appId)}&redirect_uri=${encodeURIComponent(cfg.redirectUri)}&state=${encodeURIComponent(state)}`;
  }

  private async getAppAccessToken(cfg: FeishuOAuthSettings): Promise<string> {
    const res = await this.http.postJson(FEISHU_APP_TOKEN_URL, { app_id: cfg.appId, app_secret: cfg.appSecret });
    if (!res.ok) {
      throw new BusinessException(5002, '获取飞书应用 Token 失败');
    }
    if (Number(res.json.code) !== 0) {
      throw new BusinessException(5002, `飞书 API 错误: ${String(res.json.msg ?? '')}`);
    }
    return String(res.json.app_access_token ?? '');
  }

  private async getUserAccessToken(code: string, appAccessToken: string): Promise<string> {
    const res = await this.http.postJson(
      FEISHU_TOKEN_URL,
      { grant_type: 'authorization_code', code },
      { Authorization: `Bearer ${appAccessToken}` },
    );
    if (!res.ok) {
      throw new BusinessException(5002, '获取用户 Token 失败');
    }
    if (Number(res.json.code) !== 0) {
      throw new BusinessException(5002, `飞书 API 错误: ${String(res.json.msg ?? '')}`);
    }
    const data = (res.json.data ?? {}) as Record<string, unknown>;
    return String(data.access_token ?? '');
  }

  private async getUserInfo(userAccessToken: string): Promise<Record<string, unknown>> {
    const res = await this.http.getJson(FEISHU_USER_INFO_URL, { Authorization: `Bearer ${userAccessToken}` });
    if (!res.ok) {
      throw new BusinessException(5002, '获取用户信息失败');
    }
    if (Number(res.json.code) !== 0) {
      throw new BusinessException(5002, `飞书 API 错误: ${String(res.json.msg ?? '')}`);
    }
    return (res.json.data ?? {}) as Record<string, unknown>;
  }

  private isExpired(oauthState: FeishuOauthState): boolean {
    if (!oauthState.expiresAt) {
      return true;
    }
    return isShanghaiExpired(oauthState.expiresAt);
  }

  private markStateExpired(state: string): Promise<number> {
    return this.stateRepo.updateByState(state, FEISHU_PENDING, {
      status: FEISHU_EXPIRED,
      errorMessage: '飞书登录二维码已过期',
    });
  }

  private markStateFailed(state: string, message: string): Promise<number> {
    return this.stateRepo.updateByState(state, FEISHU_PENDING, {
      status: FEISHU_FAILED,
      errorMessage: hasText(message) ? message : '飞书登录失败',
    });
  }

  private async ensureAppIdConfigured(): Promise<void> {
    const cfg = await this.getConfig();
    if (!hasText(cfg.appId) || cfg.appId === '1234567890') {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '飞书应用未配置');
    }
  }

  private async ensureEnabled(): Promise<void> {
    if (!(await this.isEnabled())) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '飞书登录未启用');
    }
  }

  private async ensureFullyConfigured(): Promise<void> {
    const cfg = await this.getConfig();
    await this.ensureAppIdConfigured();
    if (!hasText(cfg.appSecret) || cfg.appSecret === '1234567890') {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '飞书应用未配置');
    }
  }
}

function text(node: Record<string, unknown>, field: string): string {
  const value = node[field];
  if (value == null) {
    return '';
  }
  return String(value).trim();
}

function plusSeconds(sec: number): string {
  return formatNowOffset(sec * 1000);
}

function formatNowOffset(ms: number): string {
  const d = new Date(Date.now() + ms);
  const tz = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Shanghai' }));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${tz.getFullYear()}-${pad(tz.getMonth() + 1)}-${pad(tz.getDate())} ${pad(tz.getHours())}:${pad(tz.getMinutes())}:${pad(tz.getSeconds())}`;
}

function uuidName(input: string): string {
  const hex = createHash('md5').update(input, 'utf8').digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function htmlPage(title: string, message: string, success: boolean, mobile = false): string {
  const color = success ? '#16a34a' : '#dc2626';
  // 桌面 Web：登录页用 window.open 弹出的授权页在成功后关掉自己，浏览器会回到原来的标签。
  // 安卓系统浏览器（mobile）：标签页非 JS 打开关不掉自己，成功页改渲染「返回 Mao App」
  // deep link 按钮（App 内登录页靠轮询完成登录，这里只负责把 App 拉回前台；
  // scheme 与 desktop/src/utils/app-return.ts 的 APP_RETURN_DEEP_LINK 保持一致）。
  // 失败页留着，让用户能看到原因。
  const closeScript = success && !mobile ? '<script>window.close()</script>' : '';
  const returnBlock = mobile
    ? `<a class="btn" href="mao://return">返回 Mao App</a><p class="hint">按钮无效（旧版 App）时，请手动切换回 Mao App。</p>`
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f6f7f9; color: #1f2937; }
    main { width: min(420px, calc(100vw - 40px)); padding: 32px; border: 1px solid #e5e7eb; border-radius: 12px; background: #fff; text-align: center; box-shadow: 0 10px 30px rgba(15, 23, 42, .08); }
    h1 { margin: 0 0 12px; color: ${color}; font-size: 24px; }
    p { margin: 0; line-height: 1.7; }
    .btn { display: block; margin: 18px 0 0; padding: 12px 0; border-radius: 8px; background: #2563eb; color: #fff; text-decoration: none; font-size: 15px; }
    .btn:active { opacity: .85; }
    .hint { margin-top: 12px; font-size: 12px; color: #9ca3af; }
  </style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${returnBlock}</main>${closeScript}</body>
</html>`;
}

function escapeHtml(value: string | null | undefined): string {
  if (value == null) {
    return '';
  }
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function defaultFeishuHttp(): FeishuHttp {
  return {
    async postJson(url, body, headers = {}) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok, json };
    },
    async getJson(url, headers = {}) {
      const res = await fetch(url, { headers });
      const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok, json };
    },
  };
}
