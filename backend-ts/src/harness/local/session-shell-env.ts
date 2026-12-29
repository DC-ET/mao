/**
 * 会话 shell 环境包构建器（技术方案 2026-12-04-unified-local-shell-env）。
 *
 * CLOUD 的三条注入链路（Agent shell 工具 `injectMaoToken`、云端交互终端 `TerminalManager.buildEnv`、
 * 容器 `SessionEnvelopeBuilder`）共用同一套取数逻辑；本模块把它抽成**非容器版**，供 LOCAL
 * 执行端（桌面 Electron / 桌面内嵌终端 / 中继终端 / mao-agent）复用同一口径：
 *
 * - 只输出「本机也成立」的键：凭据、站点地址、任务名、三级环境变量、会话标识；
 * - 明确不含容器专属项：`depsEnv`（NPM_CONFIG_PREFIX / PIP_TARGET 等 POSIX 路径）、虚拟 `HOME`、
 *   `runtimeDir` —— LOCAL 保留用户本机的 `HOME` / `PATH` / `process.env`；
 * - 逐项 try/catch + 告警，任何一项失败只跳过该项，绝不阻断工具派发 / 终端创建
 *   （与 `shell-session-tool.ts:injectMaoToken` 的 fail-open 口径一致）。
 *
 * ECP 注入器必须是**只读**实例（`createEcpCredentialsInjector(repo, () => null)`）：
 * LOCAL 链路不得写/清用户 shell 的 AccessOne 布局。
 */

import { ASKPASS, gitAskpassEnv, gitTokenEnvKey } from '../../common/git-askpass.js';
import { harnessLog } from '../log.js';
import type { SessionShellEnv } from '@mao/contracts';

/** `ShellTokenIssuer` 的最小面 + 解析 exp：JwtService 结构兼容。 */
export interface ShellEnvTokenIssuer {
  generateShellToken(userId: number, username: string): string;
  getAccessTokenMetadata(token: string): { expiresAt: number } | null;
}

export interface ShellEnvUserLookup {
  findById(userId: number): Promise<{ username?: string | null } | null>;
}

export interface ShellEnvEcpInjector {
  injectForUser(userId: number): Promise<string | null>;
}

export interface ShellEnvCompanySsoInjector {
  injectForUser(userId: number): Promise<string | null>;
}

export interface ShellEnvLarkUatInjector {
  injectForUser(userId: number): Promise<{ appId: string; uat: string } | null>;
}

export interface ShellEnvVariableLookup {
  resolveForSession(userId: number, workspace: string | null): Promise<Record<string, string>>;
}

export interface ShellEnvBaseUrlLookup {
  getSiteBaseUrl(): Promise<string | null>;
}

export interface SessionShellEnvBuildInput {
  userId: number;
  sessionId: number | null;
  workspace: string | null | undefined;
  /** 会话标题：派发方已有快照时直接传入，避免再查一次库。 */
  taskName?: string | null;
}

export interface SessionShellEnvBuilderDeps {
  tokenIssuer?: ShellEnvTokenIssuer | null;
  userLookup?: ShellEnvUserLookup | null;
  gitTokenResolver?: {
    resolveForSession(userId: number, sessionId: number | null): Promise<Record<string, string>>;
  } | null;
  ecpInjector?: ShellEnvEcpInjector | null;
  companySsoInjector?: ShellEnvCompanySsoInjector | null;
  larkUatInjector?: ShellEnvLarkUatInjector | null;
  envVariableService?: ShellEnvVariableLookup | null;
  baseUrlProvider?: ShellEnvBaseUrlLookup | null;
  browserLiveRecordEnabled?: (() => Promise<boolean>) | null;
  now?: () => number;
}

/** 无凭据时的缓存兜底寿命：其余键（站点地址 / 三级变量）不需要像 JWT 那样贴着过期时间重取。 */
const NO_TOKEN_CACHE_MS = 60_000;

/** 任务名进 env 后由 rc 插值到 PS1：去掉控制字符与会被 bash promptvars 展开的字符（与终端同式）。 */
export function normalizeShellTaskName(taskName: string | null | undefined, sessionId: number): string {
  const trimmed = taskName?.trim();
  if (trimmed == null || trimmed === '') return `任务 ${sessionId}`;
  return trimmed.replace(/[\u0000-\u001f\u007f'`$\\]/g, '').slice(0, 60) || `任务 ${sessionId}`;
}

export class SessionShellEnvBuilder {
  private readonly now: () => number;

  constructor(private readonly deps: SessionShellEnvBuilderDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  async build(input: SessionShellEnvBuildInput): Promise<SessionShellEnv> {
    const { userId, sessionId, workspace } = input;
    const env: Record<string, string> = {};
    const unset = new Set<string>();
    let expiresAt = this.now() + NO_TOKEN_CACHE_MS;

    const put = (key: string, value: string | null | undefined): void => {
      if (value == null || value === '') return;
      env[key] = value;
    };

    // ---- 会话标识（LOCAL 侧 localShell 的 injectToken 同名同义） ----
    if (sessionId != null && Number.isSafeInteger(sessionId) && sessionId > 0) {
      put('MAO_SESSION_ID', String(sessionId));
      put('MAO_TASK_NAME', normalizeShellTaskName(input.taskName, sessionId));
    }
    const absoluteWorkspace = typeof workspace === 'string' && workspace.trim() !== ''
      ? workspace.trim()
      : null;
    put('MAO_SESSION_WORKSPACE', absoluteWorkspace);

    // ---- 站点地址 ----
    if (this.deps.baseUrlProvider) {
      try {
        put('MAO_BASE_URL', await this.deps.baseUrlProvider.getSiteBaseUrl());
      } catch (e) {
        harnessLog('warn', `[shell-env] MAO_BASE_URL lookup failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // ---- 浏览器直播录制开关（sidecar 启动时读） ----
    if (this.deps.browserLiveRecordEnabled) {
      try {
        if (await this.deps.browserLiveRecordEnabled()) put('MAO_BROWSER_LIVE_RECORD', '1');
        else unset.add('MAO_BROWSER_LIVE_RECORD');
      } catch (e) {
        // 读取失败保留调用端已有值（与 CLOUD 一致），既不 export 也不 unset
        harnessLog('warn', `[shell-env] browser live record lookup failed: ${(e as Error).message}`);
      }
    }

    // ---- MAO_TOKEN：现签 shell JWT（与 CLOUD 同权、同 TTL） ----
    if (this.deps.tokenIssuer && this.deps.userLookup) {
      try {
        const user = await this.deps.userLookup.findById(userId);
        const username = user?.username;
        if (username && username.trim() !== '') {
          const token = this.deps.tokenIssuer.generateShellToken(userId, username);
          const meta = this.deps.tokenIssuer.getAccessTokenMetadata(token);
          put('MAO_TOKEN', token);
          if (meta?.expiresAt) expiresAt = meta.expiresAt;
        } else {
          harnessLog('warn', `[shell-env] skip MAO_TOKEN: user not found or username empty, userId=${userId}`);
        }
      } catch (e) {
        harnessLog('warn', `[shell-env] MAO_TOKEN issue failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // ---- ECP_TOKEN：只读注入器；无票时不 unset（与 CLOUD 一致，避免清掉仍有效的票） ----
    if (this.deps.ecpInjector) {
      try {
        put('ECP_TOKEN', await this.deps.ecpInjector.injectForUser(userId));
      } catch (e) {
        harnessLog('warn', `[shell-env] ECP_TOKEN lookup failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // ---- COMPANY_SSO_TOKEN：查到空值才 unset；查询失败保留调用端已有值 ----
    if (this.deps.companySsoInjector) {
      try {
        const ssoToken = await this.deps.companySsoInjector.injectForUser(userId);
        if (ssoToken) put('COMPANY_SSO_TOKEN', ssoToken);
        else unset.add('COMPANY_SSO_TOKEN');
      } catch (e) {
        harnessLog('warn', `[shell-env] COMPANY_SSO_TOKEN lookup failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // ---- 飞书 UAT（lark-cli 直接可用） ----
    if (this.deps.larkUatInjector) {
      try {
        const lark = await this.deps.larkUatInjector.injectForUser(userId);
        if (lark) {
          put('LARKSUITE_CLI_USER_ACCESS_TOKEN', lark.uat);
          put('LARKSUITE_CLI_APP_ID', lark.appId);
        }
      } catch (e) {
        harnessLog('warn', `[shell-env] Lark UAT lookup failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // ---- Git 凭据：用户 token ∩ Agent 允许域（会话上下文口径）；askpass 由客户端自行落盘 ----
    if (this.deps.gitTokenResolver) {
      try {
        const tokens = await this.deps.gitTokenResolver.resolveForSession(userId, sessionId);
        for (const [domain, token] of Object.entries(tokens)) {
          put(gitTokenEnvKey(domain), token);
        }
      } catch (e) {
        harnessLog('warn', `[shell-env] git token lookup failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // ---- 三级变量最后合并（保留键已在服务层双保险过滤） ----
    if (this.deps.envVariableService) {
      try {
        const vars = await this.deps.envVariableService.resolveForSession(userId, absoluteWorkspace);
        for (const [key, value] of Object.entries(vars)) put(key, value);
      } catch (e) {
        harnessLog('warn', `[shell-env] three-tier env lookup failed for user=${userId}: ${(e as Error).message}`);
      }
    }

    // 显式 unset 的键不得同时出现在 env（客户端会写出自相矛盾的脚本）
    for (const key of unset) delete env[key];
    const hasGitTokens = Object.keys(env).some((key) => key.startsWith('GIT_TOKEN_'));
    if (hasGitTokens) {
      // 凭据走 askpass，禁止 git 在非 tty 下挂起等输入；同时禁掉 Windows GCM 图形弹窗 /
      // 本机 credential.helper 抢跑（与 CLOUD 同值）
      Object.assign(env, gitAskpassEnv());
    }

    harnessLog('debug',
      `[shell-env] session=${sessionId ?? '-'} keys=${Object.keys(env).length} unset=${unset.size}`);

    return {
      sessionId: sessionId ?? 0,
      workspace: absoluteWorkspace,
      expiresAt,
      env,
      unset: [...unset],
      gitAskpassScript: hasGitTokens ? ASKPASS : null,
    };
  }
}
