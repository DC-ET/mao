import { describe, expect, it, vi } from 'vitest';
import { SessionShellEnvBuilder, normalizeShellTaskName } from './session-shell-env.js';
import { gitTokenEnvKey } from '../../common/git-askpass.js';

/** 一份最小可用的签发器：exp 与 shell JWT 一致（2h），测试只关心透出值。 */
function tokenIssuer(ttlMs = 7_200_000) {
  return {
    generateShellToken: (userId: number, username: string) => `shell-jwt:${userId}:${username}`,
    getAccessTokenMetadata: () => ({ expiresAt: Date.now() + ttlMs }),
  };
}

describe('SessionShellEnvBuilder', () => {
  it('输出与 CLOUD 同口径的凭据 / 站点 / 会话标识', async () => {
    const builder = new SessionShellEnvBuilder({
      tokenIssuer: tokenIssuer(),
      userLookup: { findById: async () => ({ username: 'alice' }) },
      ecpInjector: { injectForUser: async () => 'ecp-token' },
      companySsoInjector: { injectForUser: async () => 'sso-token' },
      larkUatInjector: { injectForUser: async () => ({ appId: 'cli_app', uat: 'uat-token' }) },
      baseUrlProvider: { getSiteBaseUrl: async () => 'https://mao.example.com' },
      browserLiveRecordEnabled: async () => true,
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: '/ws/a', taskName: '修 bug' });
    expect(env.sessionId).toBe(42);
    expect(env.workspace).toBe('/ws/a');
    expect(env.expiresAt).toBeGreaterThan(Date.now());
    expect(env.env).toMatchObject({
      MAO_TOKEN: 'shell-jwt:7:alice',
      ECP_TOKEN: 'ecp-token',
      COMPANY_SSO_TOKEN: 'sso-token',
      LARKSUITE_CLI_APP_ID: 'cli_app',
      LARKSUITE_CLI_USER_ACCESS_TOKEN: 'uat-token',
      MAO_BASE_URL: 'https://mao.example.com',
      MAO_SESSION_ID: '42',
      MAO_SESSION_WORKSPACE: '/ws/a',
      MAO_TASK_NAME: '修 bug',
      MAO_BROWSER_LIVE_RECORD: '1',
    });
    expect(env.unset).toEqual([]);
  });

  it('不含容器专属项（deps env / 虚拟 HOME / runtimeDir）', async () => {
    const builder = new SessionShellEnvBuilder({
      tokenIssuer: tokenIssuer(),
      userLookup: { findById: async () => ({ username: 'alice' }) },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.env.HOME).toBeUndefined();
    expect(env.env.NPM_CONFIG_PREFIX).toBeUndefined();
    expect(env.env.PIP_TARGET).toBeUndefined();
    expect(env.env.MAO_DEPS_BIN).toBeUndefined();
    expect(env.workspace).toBeNull();
    expect(env.env.MAO_SESSION_WORKSPACE).toBeUndefined();
  });

  it('git 凭据映射为 GIT_TOKEN_* 并附 GIT_TERMINAL_PROMPT / askpass 脚本', async () => {
    const builder = new SessionShellEnvBuilder({
      gitTokenResolver: {
        resolveForSession: async () => ({ 'git.example.com': 'git-token', 'a-b.c': 'other' }),
      },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.env.GIT_TOKEN_git_example_com).toBe('git-token');
    expect(env.env.GIT_TOKEN_a_b_c).toBe('other');
    expect(env.env.GIT_TERMINAL_PROMPT).toBe('0');
    // Windows GCM 非交互 + 清空本机 credential.helper（否则 GCM GUI 抢在 askpass 前弹窗）
    expect(env.env.GCM_INTERACTIVE).toBe('never');
    expect(env.env.GIT_CONFIG_PARAMETERS).toBe("'credential.helper'=''");
    // askpass 内容由客户端落盘（LOCAL 无服务端路径）
    expect(env.gitAskpassScript).toContain('GIT_TOKEN_');
    expect(gitTokenEnvKey('git.example.com')).toBe('GIT_TOKEN_git_example_com');
  });

  it('无 git 凭据时不注入 GIT_ASKPASS 与 GIT_TERMINAL_PROMPT', async () => {
    const builder = new SessionShellEnvBuilder({
      gitTokenResolver: { resolveForSession: async () => ({}) },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.gitAskpassScript).toBeNull();
    expect(env.env.GIT_TERMINAL_PROMPT).toBeUndefined();
    expect(env.env.GCM_INTERACTIVE).toBeUndefined();
    expect(env.env.GIT_CONFIG_PARAMETERS).toBeUndefined();
  });

  it('三级变量最后合并，可覆盖非保留键', async () => {
    const builder = new SessionShellEnvBuilder({
      envVariableService: { resolveForSession: async () => ({ NPM_REGISTRY: 'https://mirror.internal' }) },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: '/ws/a' });
    expect(env.env.NPM_REGISTRY).toBe('https://mirror.internal');
  });

  it('公司 SSO 查到空值时显式 unset（且不与 env 并存）', async () => {
    const builder = new SessionShellEnvBuilder({
      companySsoInjector: { injectForUser: async () => null },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.unset).toContain('COMPANY_SSO_TOKEN');
    expect(env.env.COMPANY_SSO_TOKEN).toBeUndefined();
  });

  it('公司 SSO 查询失败保留调用端已有值（既不 export 也不 unset）', async () => {
    const builder = new SessionShellEnvBuilder({
      companySsoInjector: { injectForUser: async () => { throw new Error('db down'); } },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.unset).not.toContain('COMPANY_SSO_TOKEN');
    expect(env.env.COMPANY_SSO_TOKEN).toBeUndefined();
  });

  it('ECP 无票不 unset（避免清掉仍有效的票，与 CLOUD 一致）', async () => {
    const builder = new SessionShellEnvBuilder({
      ecpInjector: { injectForUser: async () => null },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.unset).not.toContain('ECP_TOKEN');
    expect(env.env.ECP_TOKEN).toBeUndefined();
  });

  it('录制开关关闭时 unset，读取失败时两者皆无', async () => {
    const off = new SessionShellEnvBuilder({ browserLiveRecordEnabled: async () => false });
    expect((await off.build({ userId: 7, sessionId: 42, workspace: null })).unset)
      .toContain('MAO_BROWSER_LIVE_RECORD');

    const failed = new SessionShellEnvBuilder({
      browserLiveRecordEnabled: async () => { throw new Error('settings down'); },
    });
    const env = await failed.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.unset).not.toContain('MAO_BROWSER_LIVE_RECORD');
    expect(env.env.MAO_BROWSER_LIVE_RECORD).toBeUndefined();
  });

  it('单项依赖失败只跳过该项，其余照常（fail-open）', async () => {
    const builder = new SessionShellEnvBuilder({
      tokenIssuer: tokenIssuer(),
      userLookup: { findById: async () => ({ username: 'alice' }) },
      ecpInjector: { injectForUser: async () => { throw new Error('ecp down'); } },
      baseUrlProvider: { getSiteBaseUrl: async () => { throw new Error('setting down'); } },
      envVariableService: { resolveForSession: async () => { throw new Error('db down'); } },
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.env.MAO_TOKEN).toBe('shell-jwt:7:alice');
    expect(env.env.ECP_TOKEN).toBeUndefined();
    expect(env.env.MAO_BASE_URL).toBeUndefined();
  });

  it('username 为空时跳过 MAO_TOKEN，缓存寿命用兜底值', async () => {
    const now = Date.now();
    const builder = new SessionShellEnvBuilder({
      tokenIssuer: tokenIssuer(),
      userLookup: { findById: async () => ({ username: '' }) },
      now: () => now,
    });
    const env = await builder.build({ userId: 7, sessionId: 42, workspace: null });
    expect(env.env.MAO_TOKEN).toBeUndefined();
    expect(env.expiresAt).toBe(now + 60_000);
  });
});

describe('normalizeShellTaskName', () => {
  it('空标题回落「任务 {id}」', () => {
    expect(normalizeShellTaskName(null, 9)).toBe('任务 9');
    expect(normalizeShellTaskName('   ', 9)).toBe('任务 9');
  });

  it('剥离控制字符与 promptvars 展开字符并截断', () => {
    expect(normalizeShellTaskName("a'b`c$d\\e", 9)).toBe('abcde');
    expect(normalizeShellTaskName('x'.repeat(80), 9).length).toBe(60);
  });
});
