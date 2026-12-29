import { existsSync, mkdirSync, chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { harnessLog } from '../log.js';
import { GitCredentialService } from '../../user/git-credential.service.js';
import { ASKPASS } from '../../file/git-write-operation.service.js';
import { gitAskpassEnv } from '../../common/git-askpass.js';
import type { GitTokenResolver } from '../../session/types.js';
import { RemoteTerminal, nodePtyFactory, type PtyFactory, type RemoteTerminalInfo } from './remote-terminal.js';
import { sanitizeInheritedEnv } from '../../common/sensitive-env.js';
import { errorText } from '../../common/errors.js';

export const DEFAULT_TERMINAL_SHELL = '/bin/bash';
export const DEFAULT_TERMINAL_COLS = 80;
export const DEFAULT_TERMINAL_ROWS = 24;
export const MIN_TERMINAL_COLS = 1;
export const MAX_TERMINAL_COLS = 500;
export const MIN_TERMINAL_ROWS = 1;
export const MAX_TERMINAL_ROWS = 200;

/** PS1 模板：tag 是 bash 参数展开表达式，如 `MAO_SESSION_ID:-session`。 */
function defaultPromptLine(tag: string): string {
  return `PS1='\\[\\e[36m\\][\${${tag}}]\\[\\e[0m\\] \\w \\$ '`;
}

/** 旧默认提示符里的前缀（工作区名 + 任务标题）：rc 里出现时升级成会话 ID。 */
const LEGACY_PROMPT_TAG = '[mao ${MAO_TASK_NAME:-task}]';

/** 当前提示符前缀：只留会话 ID，避免工作区名 + 长标题把整行占满。 */
const CURRENT_PROMPT_TAG = '[${MAO_SESSION_ID:-session}]';

/** 首次创建终端时写入虚拟 HOME 的默认 rc（已存在则不覆盖）。 */
export const DEFAULT_BASHRC = `# Mao 云端终端默认配置（首次创建终端时自动生成，可自行修改；删除后会重新生成）
${defaultPromptLine('MAO_SESSION_ID:-session')}
alias ll='ls -alF'
alias la='ls -A'
alias ls='ls --color=auto'
alias grep='grep --color=auto'
export HISTSIZE=5000
export HISTFILESIZE=10000
`;

export interface TerminalManagerConfig {
  maxSessionsPerTask: number;
  maxSessionsGlobal: number;
  idleTimeoutMinutes: number;
  maxLifetimeHours: number;
  outputBufferBytes: number;
}

export interface TerminalPathSandbox {
  getEffectiveWorkspaceRoot(ws?: string | null): string;
  addAllowedRoot(root: string): void;
}

export interface TerminalRuntimeResolver {
  resolveGitAskpassScript(userId: number, sessionId: number): string;
  resolveUserHomeDir(userId: number | null | undefined): string | null;
}

/** 凭据解析（技术方案 2026-11-06）：按会话上下文解析 = 用户 token ∩ Agent 允许域。 */
export type TerminalGitTokenResolver = GitTokenResolver;

export interface TerminalShellTokenIssuer {
  generateShellToken(userId: number, username: string): string;
}

export interface TerminalUserLookup {
  findById(id: number): Promise<{ id?: number; username: string } | null>;
}

/** 终端生命周期审计事件类型。 */
export type TerminalAuditEvent = 'CREATE' | 'CLOSE' | 'ATTACH' | 'RECLAIM' | 'SESSION_DELETED' | 'HOST_LOST';

/** 终端被服务端关闭的原因，用于向仍连着的前端说明。 */
export type TerminalCloseReason = 'CLOSE' | 'RECLAIM' | 'SESSION_DELETED' | 'HOST_LOST';

export interface TerminalAuditContext {
  ip?: string | null;
  username?: string | null;
  errorMessage?: string | null;
}

export type TerminalAuditRecorder = (
  event: TerminalAuditEvent,
  terminal: { terminalId: string; sessionId: number; userId: number },
  ctx?: TerminalAuditContext,
) => void;

/** 审计字段约定：audit_log 的 action/object_type/method/path 均 NOT NULL，SYSTEM 路径用内部伪路径。 */
export const TERMINAL_AUDIT_META: Record<
  TerminalAuditEvent,
  { action: string; method: string; path: (sessionId: number, terminalId: string) => string }
> = {
  CREATE: { action: 'CREATE', method: 'POST', path: (sessionId) => `/v1/sessions/${sessionId}/terminals` },
  CLOSE: {
    action: 'DELETE',
    method: 'DELETE',
    path: (sessionId, terminalId) => `/v1/sessions/${sessionId}/terminals/${terminalId}`,
  },
  ATTACH: { action: 'EXECUTE', method: 'WS', path: () => '/ws/terminal/attach' },
  RECLAIM: { action: 'DELETE', method: 'SYSTEM', path: () => '/internal/terminal/reclaim' },
  SESSION_DELETED: { action: 'DELETE', method: 'SYSTEM', path: () => '/internal/terminal/session-deleted' },
  HOST_LOST: { action: 'DELETE', method: 'SYSTEM', path: () => '/internal/terminal/host-lost' },
};

export interface CreateTerminalParams {
  sessionId: number;
  userId: number;
  /**
   * 会话 Agent（容器键第二维，2026-11-07 复合容器方案 §5.7）：docker 模式下终端绑定
   * 创建时的 (userId, agentId) 容器，之后不随会话切 Agent 迁移。缺省 undefined 时
   * host 模式不受影响。
   */
  agentId?: number | null;
  workspace: string | null | undefined;
  taskName?: string | null;
  cols?: number | null;
  rows?: number | null;
  ip?: string | null;
  username?: string | null;
}

export class TerminalLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalLimitError';
  }
}

export class TerminalSpawnError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'TerminalSpawnError';
  }
}

export interface TerminalEcpInjector {
  injectForUser(userId: number): Promise<string | null>;
}

export interface TerminalCompanySsoInjector {
  injectForUser(userId: number): Promise<string | null>;
}

export interface TerminalLarkUatCredentials {
  uat: string;
  appId: string;
}

export interface TerminalLarkUatInjector {
  injectForUser(userId: number): Promise<TerminalLarkUatCredentials | null>;
}

/** 三级环境变量解析（结构化依赖，避免终端模块与 env 域耦合）。 */
export interface TerminalEnvVarsLookup {
  resolveForSession(userId: number, workspace: string | null): Promise<Record<string, string>>;
}

/** 站点地址（注入 MAO_BASE_URL）：mao / mao-agent 不再内置默认地址。 */
export interface TerminalBaseUrlProvider {
  getSiteBaseUrl(): Promise<string | null>;
}

export interface TerminalManagerDeps {
  pathSandbox: TerminalPathSandbox;
  runtimeResolver: TerminalRuntimeResolver;
  gitTokenResolver?: TerminalGitTokenResolver;
  shellToken?: TerminalShellTokenIssuer;
  userLookup?: TerminalUserLookup;
  ecpInjector?: TerminalEcpInjector;
  companySsoInjector?: TerminalCompanySsoInjector;
  larkUatInjector?: TerminalLarkUatInjector;
  /** 站点地址（注入 MAO_BASE_URL）：未注入时不写该变量，行为与改造前一致。 */
  baseUrlProvider?: TerminalBaseUrlProvider;
  /**
   * §5.13 依赖持久化 env 提供者（仅容器用户装配层注入）：docker 用户的终端在容器内
   * spawn，pip/npm 安装位置须指向每用户 /deps 挂载。host 用户返回 null，行为零变化。
   */
  depsEnvProvider?: (userId: number) => Record<string, string> | null | Promise<Record<string, string> | null>;
  /**
   * 三级环境变量（§5.7(3)）：PTY 长驻，buildEnv 只在 spawn 时执行一次，
   * 已打开的终端不感知后续配置变更（与 git token / deps env 现状一致）。
   */
  envVariableService?: TerminalEnvVarsLookup;
  config: TerminalManagerConfig;
  audit?: TerminalAuditRecorder;
  ptyFactory?: PtyFactory;
  shell?: string;
}

/**
 * 云端终端注册表与生命周期管理。
 * 与 ShellSessionManager 并列：后者是 Agent 的非交互管道 shell，本类是用户的交互式 PTY。
 */
export class TerminalManager {
  private readonly terminals = new Map<string, RemoteTerminal>();
  private readonly sessionTerminals = new Map<number, Set<string>>();
  private readonly closeListeners: Array<(info: RemoteTerminalInfo, reason: TerminalCloseReason) => void> = [];
  /** 已占位但尚未注册成功的 terminalId：create 内有 await，靠占位避免并发突破上限。 */
  private readonly pendingCreates = new Set<string>();
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private readonly ptyFactory: PtyFactory;
  private readonly shell: string;

  constructor(private readonly deps: TerminalManagerDeps) {
    this.ptyFactory = deps.ptyFactory ?? nodePtyFactory;
    this.shell = deps.shell ?? DEFAULT_TERMINAL_SHELL;
  }

  get config(): TerminalManagerConfig {
    return this.deps.config;
  }

  async create(params: CreateTerminalParams): Promise<RemoteTerminal> {
    const { sessionId, userId } = params;
    this.pruneDead();

    const perTask = this.sessionTerminals.get(sessionId)?.size ?? 0;
    if (perTask >= this.deps.config.maxSessionsPerTask) {
      throw new TerminalLimitError(`该任务的终端数量已达上限 ${this.deps.config.maxSessionsPerTask}，请先关闭已有终端`);
    }
    if (this.terminals.size + this.pendingCreates.size >= this.deps.config.maxSessionsGlobal) {
      throw new TerminalLimitError(`服务器终端总数已达上限 ${this.deps.config.maxSessionsGlobal}，请稍后再试`);
    }

    const cols = clampInt(params.cols, DEFAULT_TERMINAL_COLS, MIN_TERMINAL_COLS, MAX_TERMINAL_COLS);
    const rows = clampInt(params.rows, DEFAULT_TERMINAL_ROWS, MIN_TERMINAL_ROWS, MAX_TERMINAL_ROWS);
    const terminalId = `term-${sessionId}-${Date.now()}-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    // 下面有 await，先占位计入上限，否则并发创建会同时通过上面的检查
    this.reserve(sessionId, terminalId);

    let pty;
    let cwd: string;
    try {
      cwd = this.deps.pathSandbox.getEffectiveWorkspaceRoot(params.workspace);
      const env = await this.buildEnv(params);
      // docker 运行时：ptyFactory 异步经 channel 把 spawn 转发到容器内 node-pty（§5.7.3）
      pty = await this.ptyFactory({ shell: this.shell, args: ['-i'], cwd, cols, rows, env, userId, agentId: params.agentId ?? undefined });
    } catch (e) {
      this.release(sessionId, terminalId);
      harnessLog('error', `Failed to spawn terminal PTY for session ${sessionId}`, e);
      this.deps.audit?.('CREATE', { terminalId, sessionId, userId }, {
        ip: params.ip,
        username: params.username,
        errorMessage: errorText(e),
      });
      throw new TerminalSpawnError('终端启动失败，请检查服务器日志', e);
    }

    const terminal = new RemoteTerminal({
      terminalId, sessionId, userId,
      shell: this.shell, cwd, cols, rows, pty,
      outputBufferBytes: this.deps.config.outputBufferBytes,
    });
    // 占位在创建期间被撤销（任务已删除 / 全局关停）：不再注册，直接回收刚拉起的 PTY
    if (!this.pendingCreates.delete(terminalId)) {
      terminal.close();
      throw new TerminalSpawnError('终端已被关闭，请重试');
    }
    // PTY 自行退出（用户 exit / 进程被杀）时从注册表摘除，避免僵尸条目占用上限
    terminal.onExit(() => this.forget(terminalId));

    this.terminals.set(terminalId, terminal);
    harnessLog('info', `Created remote terminal ${terminalId} (session=${sessionId}, user=${userId}, pid=${terminal.pid})`);
    this.deps.audit?.('CREATE', terminal, { ip: params.ip, username: params.username });
    return terminal;
  }

  get(terminalId: string): RemoteTerminal | null {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return null;
    if (!terminal.isAlive()) {
      this.forget(terminalId);
      return null;
    }
    return terminal;
  }

  /** 归属校验后取终端：sessionId 与 userId 都必须匹配。 */
  getOwned(terminalId: string, sessionId: number, userId: number): RemoteTerminal | null {
    const terminal = this.get(terminalId);
    if (!terminal) return null;
    if (terminal.sessionId !== sessionId || terminal.userId !== userId) return null;
    return terminal;
  }

  getOwnedByUser(terminalId: string, userId: number): RemoteTerminal | null {
    const terminal = this.get(terminalId);
    if (!terminal) return null;
    if (terminal.userId !== userId) return null;
    return terminal;
  }

  list(sessionId: number): RemoteTerminalInfo[] {
    const ids = this.sessionTerminals.get(sessionId);
    if (!ids) return [];
    const result: RemoteTerminalInfo[] = [];
    for (const id of [...ids]) {
      const terminal = this.get(id);
      if (terminal) result.push(terminal.toInfo());
    }
    return result.sort((a, b) => a.createdAt - b.createdAt);
  }

  /** 关闭终端；reason 同时决定审计事件与通知前端的原因（默认主动关闭）。 */
  close(terminalId: string, ctx?: TerminalAuditContext & { event?: TerminalCloseReason }): boolean {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) return false;
    // close() 会清空 sink，快照必须在关闭前取
    const info = terminal.toInfo();
    this.forget(terminalId);
    terminal.close();
    harnessLog('info', `Closed remote terminal ${terminalId}`);
    const reason = ctx?.event ?? 'CLOSE';
    this.deps.audit?.(reason, info, ctx);
    // 主动关闭不会触发 PTY 的 onExit（kill 前已清监听器），统一由此通知 WS handler
    this.notifyClosed(info, reason);
    return true;
  }

  /** 任务被删除时级联关闭该任务的全部终端。 */
  closeBySession(sessionId: number): number {
    const ids = this.sessionTerminals.get(sessionId);
    if (!ids || ids.size === 0) return 0;
    let closed = 0;
    for (const id of [...ids]) {
      if (this.close(id, { event: 'SESSION_DELETED' })) closed++;
      // 正在创建中的占位：撤销后 create 会自行回收 PTY
      else if (this.pendingCreates.delete(id)) ids.delete(id);
    }
    if (ids.size === 0) this.sessionTerminals.delete(sessionId);
    if (closed > 0) harnessLog('info', `Closed ${closed} remote terminals for session ${sessionId}`);
    return closed;
  }

  closeAll(): void {
    for (const id of [...this.terminals.keys()]) {
      const terminal = this.terminals.get(id);
      this.terminals.delete(id);
      terminal?.close();
    }
    this.sessionTerminals.clear();
    this.pendingCreates.clear();
  }

  startCleanup(intervalMs = 60_000): void {
    if (this.cleanupTimer) return;
    this.cleanupTimer = setInterval(() => this.cleanupExpired(), intervalMs);
    // 定时清理不应阻止进程退出
    this.cleanupTimer.unref?.();
  }

  stopCleanup(): void {
    if (!this.cleanupTimer) return;
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = null;
  }

  /** 回收空闲超时 / 超最长存活 / 已死的终端；返回被回收的终端信息用于通知前端。 */
  cleanupExpired(): RemoteTerminalInfo[] {
    const idleTimeout = this.deps.config.idleTimeoutMinutes * 60_000;
    const maxLifetime = this.deps.config.maxLifetimeHours * 3600_000;
    const reclaimed: RemoteTerminalInfo[] = [];
    for (const [terminalId, terminal] of [...this.terminals.entries()]) {
      if (!terminal.isAlive()) {
        this.forget(terminalId);
        continue;
      }
      if (terminal.isIdleTimeout(idleTimeout) || terminal.isExpired(maxLifetime)) {
        reclaimed.push(terminal.toInfo());
        // close 内部会 notifyClosed，WS handler 据此向仍连着的前端发 TERMINAL_RECLAIMED
        this.close(terminalId, { event: 'RECLAIM' });
      }
    }
    if (reclaimed.length > 0) {
      harnessLog('info', `Reclaimed ${reclaimed.length} idle/expired remote terminals`);
    }
    return reclaimed;
  }

  /** 终端被服务端关闭时通知前端的钩子（由 WS handler 注入）。 */
  onClosed(listener: (info: RemoteTerminalInfo, reason: TerminalCloseReason) => void): void {
    this.closeListeners.push(listener);
  }

  private notifyClosed(info: RemoteTerminalInfo, reason: TerminalCloseReason): void {
    for (const listener of this.closeListeners) {
      try {
        listener(info, reason);
      } catch { /* 通知失败不影响回收 */ }
    }
  }

  size(): number {
    return this.terminals.size;
  }

  /**
   * 占用的全局名额（技术方案 2026-11-18 D8）：已登记 + pending。
   * 中继终端与云端终端共用 `terminal.*` 上限，配额合并时用本方法与中继自己的计数相加。
   */
  occupiedCount(): number {
    return this.terminals.size + this.pendingCreates.size;
  }

  /**
   * 某任务占用的名额（含 pending：reserve() 已把占位 id 写进 sessionTerminals）。
   */
  countForSession(sessionId: number): number {
    return this.sessionTerminals.get(sessionId)?.size ?? 0;
  }

  /** create 内 await 前占位，使并发创建也受上限约束。 */
  private reserve(sessionId: number, terminalId: string): void {
    this.pendingCreates.add(terminalId);
    const ids = this.sessionTerminals.get(sessionId);
    if (ids) ids.add(terminalId);
    else this.sessionTerminals.set(sessionId, new Set([terminalId]));
  }

  private release(sessionId: number, terminalId: string): void {
    this.pendingCreates.delete(terminalId);
    const ids = this.sessionTerminals.get(sessionId);
    if (!ids) return;
    ids.delete(terminalId);
    if (ids.size === 0) this.sessionTerminals.delete(sessionId);
  }

  private forget(terminalId: string): void {
    const terminal = this.terminals.get(terminalId);
    this.terminals.delete(terminalId);
    if (!terminal) return;
    this.release(terminal.sessionId, terminalId);
  }

  private pruneDead(): void {
    for (const [terminalId, terminal] of [...this.terminals.entries()]) {
      if (!terminal.isAlive()) this.forget(terminalId);
    }
  }

  private async buildEnv(params: CreateTerminalParams): Promise<NodeJS.ProcessEnv> {
    const { userId, sessionId } = params;
    // 与 Shell 一致：剥离 process.env 中的 GIT_TOKEN_* / 主密钥，避免泄漏给任意用户
    const env: NodeJS.ProcessEnv = {
      ...sanitizeInheritedEnv(process.env),
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      MAO_TASK_NAME: normalizeTaskName(params.taskName, sessionId),
      MAO_SESSION_ID: String(sessionId),
    };
    const home = this.configureUserHome(env, userId);
    if (this.deps.depsEnvProvider) {
      try {
        const depsEnv = await this.deps.depsEnvProvider(userId);
        if (depsEnv && Object.keys(depsEnv).length > 0) {
          Object.assign(env, depsEnv);
          // deps bin 前置 PATH：容器内 npm i -g 的可执行文件在交互终端里直接可用（§5.13）
          if (depsEnv.MAO_DEPS_BIN) {
            env.PATH = env.PATH ? `${depsEnv.MAO_DEPS_BIN}:${env.PATH}` : depsEnv.MAO_DEPS_BIN;
          }
        }
      } catch (e) {
        harnessLog('warn', `Failed to resolve deps env for user ${userId}`, e);
      }
    }
    if (this.deps.envVariableService) {
      try {
        // params.workspace 可为 null；服务内统一归一化为全局根，与 host 侧键一致
        const vars = await this.deps.envVariableService.resolveForSession(userId, params.workspace ?? null);
        Object.assign(env, vars);
      } catch (e) {
        // 变量解析失败不应阻断终端创建
        harnessLog('warn', `Failed to resolve env vars for user ${userId}`, e);
      }
    }
    if (this.deps.gitTokenResolver) {
      try {
        // 技术方案 2026-11-06：按会话上下文解析（用户 token ∩ Agent 允许域）；PTY 仅在创建时注入一次
        const tokenMap = await this.deps.gitTokenResolver.resolveForSession(userId, sessionId);
        if (Object.keys(tokenMap).length > 0) {
          this.configureGitCredentials(env, userId, sessionId, tokenMap);
        }
      } catch (e) {
        // Git 凭据缺失不应阻断终端创建
        harnessLog('warn', `Failed to load git credentials for user ${userId}`, e);
      }
    }
    if (this.deps.ecpInjector) {
      try {
        const ecpToken = await this.deps.ecpInjector.injectForUser(userId);
        if (ecpToken) env.ECP_TOKEN = ecpToken;
      } catch (e) {
        harnessLog('warn', `Failed to inject ECP credentials for user ${userId}`, e);
      }
    }
    if (this.deps.companySsoInjector) {
      try {
        const ssoToken = await this.deps.companySsoInjector.injectForUser(userId);
        if (ssoToken) env.COMPANY_SSO_TOKEN = ssoToken;
      } catch (e) {
        harnessLog('warn', `Failed to inject COMPANY_SSO_TOKEN for user ${userId}`, e);
      }
    }
    if (this.deps.larkUatInjector) {
      try {
        const lark = await this.deps.larkUatInjector.injectForUser(userId);
        if (lark) {
          env.LARKSUITE_CLI_USER_ACCESS_TOKEN = lark.uat;
          env.LARKSUITE_CLI_APP_ID = lark.appId;
        }
      } catch (e) {
        harnessLog('warn', `Failed to inject Lark UAT for user ${userId}`, e);
      }
    }
    if (this.deps.shellToken) {
      try {
        const username = params.username ?? (await this.deps.userLookup?.findById(userId))?.username;
        if (username) env.MAO_TOKEN = this.deps.shellToken.generateShellToken(userId, username);
      } catch (e) {
        harnessLog('warn', `Failed to issue MAO_TOKEN for user ${userId}`, e);
      }
    }
    if (this.deps.baseUrlProvider) {
      try {
        const siteBaseUrl = await this.deps.baseUrlProvider.getSiteBaseUrl();
        if (siteBaseUrl) env.MAO_BASE_URL = siteBaseUrl;
      } catch (e) {
        harnessLog('warn', `Failed to inject MAO_BASE_URL for user ${userId}`, e);
      }
    }
    if (home) this.ensureDefaultRc(home);
    return env;
  }

  /** 与 ShellSessionManager.configureUserHome 等价：HOME 指向每用户虚拟家目录。 */
  private configureUserHome(env: NodeJS.ProcessEnv, userId: number): string | null {
    const userHome = this.deps.runtimeResolver.resolveUserHomeDir(userId);
    if (!userHome) return null;
    mkdirSync(userHome, { recursive: true });
    try {
      chmodSync(userHome, 0o700);
    } catch { /* non-posix */ }
    env.HOME = userHome;
    this.deps.pathSandbox.addAllowedRoot(userHome);
    return userHome;
  }

  /** 与 ShellSessionManager.configureGitCredentials 等价：GIT_TOKEN_* + GIT_ASKPASS。 */
  private configureGitCredentials(
    env: NodeJS.ProcessEnv,
    userId: number,
    sessionId: number,
    domainTokenMap: Record<string, string>,
  ): void {
    for (const [domain, token] of Object.entries(domainTokenMap)) {
      env[GitCredentialService.envVarNameForDomain(domain)] = token;
    }
    const askPassScript = this.deps.runtimeResolver.resolveGitAskpassScript(userId, sessionId);
    mkdirSync(path.dirname(askPassScript), { recursive: true });
    writeFileSync(askPassScript, ASKPASS, 'utf8');
    try {
      chmodSync(askPassScript, 0o700);
    } catch { /* non-posix */ }
    env.GIT_ASKPASS = askPassScript;
    Object.assign(env, gitAskpassEnv());
  }

  private ensureDefaultRc(home: string): void {
    const rcPath = path.join(home, '.bashrc');
    try {
      if (existsSync(rcPath)) {
        this.upgradeLegacyPrompt(rcPath);
        return;
      }
      writeFileSync(rcPath, DEFAULT_BASHRC, 'utf8');
      try {
        chmodSync(rcPath, 0o600);
      } catch { /* non-posix */ }
    } catch (e) {
      // rc 写入失败只影响提示符美观，不阻断终端创建
      harnessLog('warn', `Failed to write default .bashrc at ${rcPath}`, e);
    }
  }

  /**
   * 旧 rc 的提示符升级：只替换旧前缀 `[mao 任务名]`，其余行（别名、自定义配置）原样保留。
   */
  private upgradeLegacyPrompt(rcPath: string): void {
    try {
      const content = readFileSync(rcPath, 'utf8');
      const next = content.replace(LEGACY_PROMPT_TAG, CURRENT_PROMPT_TAG);
      if (next === content) return;
      writeFileSync(rcPath, next, 'utf8');
    } catch (e) {
      harnessLog('warn', `Failed to upgrade legacy .bashrc at ${rcPath}`, e);
    }
  }
}

export function clampInt(value: number | null | undefined, fallback: number, min: number, max: number): number {
  if (value == null) return fallback;
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

function normalizeTaskName(taskName: string | null | undefined, sessionId: number): string {
  const trimmed = taskName?.trim();
  if (trimmed == null || trimmed === '') return `任务 ${sessionId}`;
  // 任务名进 env 后由 rc 插值到 PS1：去掉控制字符与会被 bash promptvars 展开的字符
  return trimmed.replace(/[\u0000-\u001f\u007f'`$\\]/g, '').slice(0, 60) || `任务 ${sessionId}`;
}
