'use strict';

const {
  createCliError,
  requireString,
  optionalString,
  hasHelp,
} = require('../args');
const { request, hasConfiguredBaseUrl } = require('../http');
const { saveAuth, clearAuth, resolveRefreshToken, loadAuth } = require('../auth-store');
const { outputResult } = require('../output');

const HELP = `用法:
  mao auth login --username <用户名> --password <密码>
  mao auth admin-login --username <用户名> --password <密码>   # 管理后台登录（账号密码开关关闭时仍可用）
  mao auth refresh
  mao auth logout
  mao auth me
  mao auth whoami
  mao auth update-profile [--display-name] [--email] [--avatar-url]   # 自助改资料（LDAP/飞书账号仅可改头像）
  mao auth change-password --old-password <旧密码> --new-password <新密码> --confirm-password <新密码>
  mao auth features
  mao auth feishu-qrcode
  mao auth feishu-status --state <state>
  mao auth feishu-callback --code <code>
`;

async function handle(ctx) {
  const { subcommand, flags, globals } = ctx;
  if (!subcommand || hasHelp(flags)) {
    process.stdout.write(HELP);
    return;
  }

  const common = {
    baseUrl: globals.baseUrl,
    token: globals.token,
    timeoutMs: globals.timeoutMs,
  };

  switch (subcommand) {
    case 'login':
    case 'admin-login': {
      const username = requireString(flags, 'username', '用户名');
      const password = requireString(flags, 'password', '密码');
      const result = await request({
        ...common,
        method: 'POST',
        path: subcommand === 'admin-login' ? '/auth/admin/login' : '/auth/login',
        body: { username, password },
        token: undefined,
      });
      saveAuth({
        accessToken: result.data.accessToken,
        refreshToken: result.data.refreshToken,
        expiresIn: result.data.expiresIn,
        user: result.data.user,
      });
      outputResult(result, globals);
      return;
    }
    case 'refresh': {
      const refreshToken = resolveRefreshToken(optionalString(flags, 'refresh-token'));
      if (!refreshToken) {
        throw createCliError('未找到 refreshToken，请先 login 或设置 MAO_REFRESH_TOKEN');
      }
      const result = await request({
        ...common,
        method: 'POST',
        path: '/auth/refresh',
        body: { refreshToken },
        token: undefined,
      });
      const prev = loadAuth() || {};
      saveAuth({
        accessToken: result.data.accessToken,
        refreshToken: result.data.refreshToken || refreshToken,
        expiresIn: result.data.expiresIn,
        user: result.data.user || prev.user,
      });
      outputResult(result, globals);
      return;
    }
    case 'logout': {
      if (!hasConfiguredBaseUrl(common.baseUrl)) {
        // 未配置站点地址时也要能退出：服务端 logout 无副作用，直接清理本地登录态。
        clearAuth();
        outputResult({ code: 0, message: 'ok', data: null }, globals);
        return;
      }
      try {
        const result = await request({
          ...common,
          method: 'POST',
          path: '/auth/logout',
          body: {},
        });
        clearAuth();
        outputResult(result, globals);
      } catch (err) {
        clearAuth();
        throw err;
      }
      return;
    }
    case 'me':
    case 'whoami': {
      const result = await request({ ...common, method: 'GET', path: '/users/me' });
      outputResult(result, globals);
      return;
    }
    case 'update-profile': {
      const displayName = optionalString(flags, 'display-name');
      const email = optionalString(flags, 'email');
      const avatarUrl = optionalString(flags, 'avatar-url');
      const body = {};
      if (displayName !== undefined) body.displayName = displayName;
      if (email !== undefined) body.email = email;
      if (avatarUrl !== undefined) body.avatarUrl = avatarUrl;
      if (Object.keys(body).length === 0) {
        throw createCliError('请至少提供 --display-name / --email / --avatar-url 之一');
      }
      const result = await request({ ...common, method: 'PUT', path: '/users/me/profile', body });
      outputResult(result, globals);
      return;
    }
    case 'change-password': {
      const oldPassword = requireString(flags, 'old-password', '当前密码');
      const newPassword = requireString(flags, 'new-password', '新密码');
      const confirmPassword = requireString(flags, 'confirm-password', '确认新密码');
      if (newPassword !== confirmPassword) {
        throw createCliError('两次输入的新密码不一致');
      }
      const result = await request({
        ...common,
        method: 'PUT',
        path: '/users/me/password',
        body: { oldPassword, newPassword, confirmPassword },
      });
      outputResult(result, globals);
      return;
    }
    case 'features': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/auth/features',
        token: undefined,
      });
      outputResult(result, globals);
      return;
    }
    case 'feishu-qrcode': {
      const result = await request({
        ...common,
        method: 'GET',
        path: '/auth/feishu/qrcode',
        token: undefined,
      });
      outputResult(result, globals);
      return;
    }
    case 'feishu-status': {
      const state = requireString(flags, 'state', '飞书登录 state');
      const result = await request({
        ...common,
        method: 'GET',
        path: '/auth/feishu/status',
        query: { state },
        token: undefined,
      });
      const status = String(result?.data?.status || '').toUpperCase();
      if (status === 'SUCCESS' && result.data.login) {
        saveAuth({
          accessToken: result.data.login.accessToken,
          refreshToken: result.data.login.refreshToken,
          expiresIn: result.data.login.expiresIn,
          user: result.data.login.user,
        });
      }
      outputResult(result, globals);
      return;
    }
    case 'feishu-callback': {
      const code = requireString(flags, 'code', '飞书授权码');
      const result = await request({
        ...common,
        method: 'POST',
        path: '/auth/feishu/callback',
        body: { code },
        token: undefined,
      });
      saveAuth({
        accessToken: result.data.accessToken,
        refreshToken: result.data.refreshToken,
        expiresIn: result.data.expiresIn,
        user: result.data.user,
      });
      outputResult(result, globals);
      return;
    }
    default:
      throw createCliError(`未知 auth 子命令: ${subcommand}\n${HELP}`);
  }
}

module.exports = { handle, HELP };
