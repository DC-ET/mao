import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { BaseTool } from '../tool.js';
import { asInt, asText, errorJson, parseObject, toJson } from '../json.js';
import type { PathSandbox } from '../../safety/path-sandbox.js';
import { SecurityException } from '../../safety/path-sandbox.js';
import type { ShellSession, ShellSessionManager, OutputManager, OutputResult } from '../../shell/shell-session-manager.js';
import type { BackgroundTaskManager } from '../../core/background-task-manager.js';
import type { GitTokenResolver } from '../../../session/types.js';
import { matchShellDenyList } from '../../shell/command-deny-list.js';
import { harnessLog } from '../../log.js';
import type { CompanySsoTokenInjector } from '../../../auth/company-sso-token-injector.js';

const MAX_COMMAND_LENGTH = 20000;
const MARKER_PREFIX = '__CMD_DONE_';
const MARKER_SUFFIX = '__';
const WORKDIR_TIMEOUT_MS = 5000;
const DEFAULT_EXEC_YIELD_MS = 300_000;
const DEFAULT_STDIN_YIELD_MS = 5000;
const DEFAULT_AWAIT_YIELD_MS = 60_000;
/**
 * yield_time_ms 上限：与 wait_subagents 同口径（24h）。
 * 巨型值让 readUntilMarker 的 deadline 永不到期、工具轮被挂到命令真正结束；
 * 超过 2^31 还会在 Node setTimeout 里溢出回绕成 1ms。负值钳到 0（立即交付已产出的输出），
 * 避免把刚发出的命令误报成「等待超时，命令仍在运行」。
 */
const MAX_YIELD_MS = 24 * 60 * 60 * 1000;
/** wait_for 由模型给出并在服务端执行匹配，限制长度以压缩灾难性回溯的空间。 */
const MAX_WAIT_FOR_LENGTH = 200;
/** MAO_BASE_URL 注入的站点地址缓存：避免每条命令都查一次系统设置。 */
const SITE_BASE_URL_CACHE_TTL_MS = 60_000;
/** host 模式录制开关缓存：后台切换后最多一分钟生效，避免每条命令查一次设置。 */
const BROWSER_LIVE_RECORD_CACHE_TTL_MS = 60_000;

/** 为 CLOUD shell 签发短效 token 所需的最小依赖。 */
export interface ShellTokenIssuer {
  generateShellToken(userId: number, username: string): string;
}

export interface ShellUserLookup {
  findById(userId: number): Promise<{ username?: string | null } | null>;
}

export interface ShellEcpInjector {
  injectForUser(userId: number): Promise<string | null>;
}

export interface ShellLarkUatCredentials {
  uat: string;
  appId: string;
}

export interface ShellLarkUatInjector {
  injectForUser(userId: number): Promise<ShellLarkUatCredentials | null>;
}

/** 站点地址提供者：用于向 shell 注入 MAO_BASE_URL（mao / mao-agent 不再内置默认地址）。 */
export interface ShellBaseUrlProvider {
  getSiteBaseUrl(): Promise<string | null>;
}

/**
 * 浏览器直播录制开关（V202）：host 模式 shell 注入 MAO_BROWSER_LIVE_RECORD，
 * wrapper 拉起的 sidecar 读该 env 决定是否落盘回放。容器模式由 envelope.envVars 下发。
 */
export interface ShellBrowserLiveRecordProvider {
  getBrowserLiveRecordEnabled(): Promise<boolean>;
}

/** bash 单引号转义，避免 JWT 等特殊字符破坏命令 */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 会话工作区的绝对路径。空白视为没有工作区。 */
function absoluteSessionWorkspace(workspace: string | null): string | null {
  if (workspace == null) return null;
  const trimmed = workspace.trim();
  if (trimmed === '') return null;
  return path.resolve(trimmed);
}

export class ShellSessionTool extends BaseTool {
  /** 注入 MAO_BASE_URL 的站点地址缓存（60s TTL，避免每条命令都查系统设置）。 */
  private siteBaseUrlCache: { value: string | null; at: number } | null = null;
  /** 录制开关缓存（60s TTL，与站点地址同口径）：后台切换后最多一分钟生效。 */
  private browserLiveRecordCache: { value: boolean; at: number } | null = null;

  constructor(
    private readonly pathSandbox: PathSandbox,
    private readonly sessionManager: ShellSessionManager,
    private readonly outputManager: OutputManager,
    private readonly backgroundTaskManager: BackgroundTaskManager,
    private readonly gitTokenResolver?: GitTokenResolver | null,
    private readonly jwtService?: ShellTokenIssuer | null,
    private readonly userLookup?: ShellUserLookup | null,
    private readonly ecpInjector?: ShellEcpInjector | null,
    private readonly larkUatInjector?: ShellLarkUatInjector | null,
    private readonly baseUrlProvider?: ShellBaseUrlProvider | null,
    private readonly companySsoInjector?: CompanySsoTokenInjector | null,
    /** host 模式录制开关（容器模式不传：envelope.envVars 已下发）。 */
    private readonly browserLiveRecordProvider?: ShellBrowserLiveRecordProvider | null,
  ) { super(); }

  getName(): string { return 'shell'; }
  getDescription(): string {
    return '执行 shell 命令，支持一次性执行和持久会话。\n'
      + '动作：\n'
      + '- exec：执行命令（如果省略 session_id，则创建新会话）\n'
      + '- write_stdin：向正在运行的会话 stdin 写入输入\n'
      + '- await_async：继续等待会话中未结束的命令（长时构建、后台任务）\n'
      + '- close：关闭 shell 会话\n'
      + '- list：列出活跃会话\n'
      + '参数：\n'
      + '- keep_session：是否保留会话（默认 false），执行后自动关闭会话以释放资源。\n'
      + '- wait_for：正则；命中输出即提前返回（completed=false），命令继续在后台运行。\n'
      + '返回 completed=false 时命令仍在运行，会话被保留，用 await_async + session_id 继续等待；'
      + '完整输出始终写入 output_file。'
      + '命令默认在当前工作区根目录执行；传 workdir 时工具会自动 cd，无需在 command 里再写 cd。'
      + '工作区内的任务不要在 command 里 cd 到绝对路径，直接用相对路径即可。'
      + '环境变量 MAO_SESSION_WORKSPACE 是当前会话工作区的绝对路径。命令的 workdir 和 shell 里的 cd 只改变当前目录，这个变量始终指向会话工作区；没有工作区时会 unset。'
      + '常驻会话里不要用 exit/exec 结束循环（会杀掉整个 bash）；应使用 break。'
      + '若进程已退出，await_async 会交付剩余输出并 completed=true，不要再续等。'
      + 'CLOUD 执行时，若当前用户有未过期的公司 SSO 换票凭证，环境变量 COMPANY_SSO_TOKEN 即该凭证，每条命令前刷新为最近一次换票的值。';
  }
  getInputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['exec', 'write_stdin', 'await_async', 'close', 'list'], description: '要执行的动作（默认：exec）' },
        command: { type: 'string', description: '要执行的命令（用于 exec 动作）' },
        session_id: { type: 'string', description: '会话 ID。省略时执行一次性命令；提供时复用已有会话。' },
        input: { type: 'string', description: '要写入 stdin 的输入（用于 write_stdin 动作）' },
        workdir: { type: 'string', description: '工作目录。省略时默认在当前工作区根目录执行，仅当任务需要其他目录时才传' },
        yield_time_ms: { type: 'integer', description: '等待输出的最长时间，单位毫秒（exec 默认 300000，write_stdin 默认 5000，await_async 默认 60000）' },
        wait_for: { type: 'string', description: `正则，命中输出即提前返回（最长 ${MAX_WAIT_FOR_LENGTH} 字符）。例如等服务启动打印 "Listening on"。若命中后进程已退出（命令含 exit）则 completed=true，不要再 await_async。` },
        async: { type: 'boolean', description: '是否在后台运行并立即返回 task_id（默认 false，仅用于 exec 动作）' },
        task_id: { type: 'string', description: '后台任务 ID（用于 await_async 动作，领取 async 提交的任务结果；结果取走后不再可用，继续等待请改用 session_id）' },
        keep_session: { type: 'boolean', description: '是否保留会话（默认 false）。执行后自动关闭会话以释放资源。' },
      },
    };
  }
  getOutputSchema(): Record<string, unknown> {
    return {
      type: 'object',
      properties: {
        exit_code: { type: 'integer' },
        session_id: { type: 'string' },
        output: { type: 'string' },
        current_workdir: { type: 'string' },
        truncated: { type: 'boolean' },
        completed: { type: 'boolean' },
        matched: { type: 'string' },
        output_file: { type: 'string' },
        async: { type: 'boolean' },
        task_id: { type: 'string' },
      },
    };
  }

  protected async executeWithUser(
    argumentsJson: string, sessionId: number | null, userId: number | null, workspace: string | null,
  ): Promise<string> {
    try {
      const args = this.parseArgsOrError(argumentsJson);
      let action = asText(args.action) ?? 'exec';
      if (action.trim() === '') action = 'exec';
      switch (action) {
        case 'exec': return await this.handleExec(args, sessionId, userId, workspace);
        case 'write_stdin': return await this.handleWriteStdin(args, sessionId, userId, workspace);
        case 'await_async': return await this.handleAwaitAsync(args, sessionId);
        case 'close': return this.handleClose(args, sessionId);
        case 'list': return this.handleList(sessionId);
        default: return errorJson('未知动作：' + action);
      }
    } catch (e) {
      if (e instanceof SecurityException) harnessLog('warn', `ShellSessionTool blocked by sandbox: ${(e as Error).message}`);
      else harnessLog('error', 'ShellSessionTool execution failed', e);
      return errorJson('错误：' + (e as Error).message);
    }
  }

  /** wait_for 由模型提供，非法正则要作为参数错误反馈而不是抛异常。 */
  private parseWaitFor(args: Record<string, unknown>): RegExp | null | string {
    const raw = asText(args.wait_for);
    if (!raw || raw === '') return null;
    if (raw.length > MAX_WAIT_FOR_LENGTH) return `wait_for 过长（最多 ${MAX_WAIT_FOR_LENGTH} 个字符）`;
    try {
      return new RegExp(raw);
    } catch (e) {
      return `wait_for 不是合法正则：${(e as Error).message}`;
    }
  }

  private async handleExec(
    args: Record<string, unknown>, conversationId: number | null, userId: number | null, workspace: string | null,
  ): Promise<string> {
    const command = asText(args.command);
    if (!command || command.trim() === '') return errorJson('exec 动作必须提供 command');
    if (command.length > MAX_COMMAND_LENGTH) return errorJson(`命令过长（最多 ${MAX_COMMAND_LENGTH} 个字符）`);
    const denied = matchShellDenyList(command);
    if (denied) {
      harnessLog('warn', `Shell command blocked by deny-list [${denied.id}]: ${command}`);
      return errorJson(`命令被拒绝：${denied.reason}`);
    }
    const waitFor = this.parseWaitFor(args);
    if (typeof waitFor === 'string') return errorJson(waitFor);
    const keepSession = args.keep_session === true;
    const isAsync = args.async === true;
    const yieldTimeMs = resolveYieldTimeMs(args.yield_time_ms, DEFAULT_EXEC_YIELD_MS);
    let workdir = workspace;
    const workdirArg = asText(args.workdir);
    // workdir 保持宽松解析（d554a3b8 起的有意决策）：任务常需 cd 到同用户其他项目 /
    // deps 等会话工作区之外的目录。docker 模式下越界由挂载清单兜底（未挂载的路径在
    // 容器内不存在）；host 模式的跨用户越界靠 REST/MCP 收口与 deny-list，与 8-26 前一致
    if (workdirArg) workdir = this.pathSandbox.resolveLenient(workdirArg, workspace);
    // 凭据可见域收敛（技术方案 2026-11-06）：按会话上下文解析 = 用户 token ∩ Agent 允许域
    const tokenMap = userId != null && this.gitTokenResolver
      ? await this.gitTokenResolver.resolveForSession(userId, conversationId) : {};
    // 工作区变量按「会话创建时的工作区」绑定（workdir 参数可能是子目录，不能作为绑定键）
    const envVars = await this.sessionManager.resolveEnvVarsFor(userId, workspace);
    const shellId = asText(args.session_id);
    const session = this.sessionManager.getOrCreate(
      conversationId ?? 0, shellId, userId, workdir, tokenMap, envVars, workspace,
    );
    const releaseCommand = await session.acquireCommand?.() ?? (() => undefined);
    // 上一条命令未结束时再写新命令会让两条命令的输出交织，且新命令要排在它之后才执行
    if (session.pendingCommand) {
      releaseCommand();
      return errorJson(`会话仍有未结束的命令：${session.sessionId}。请先用 action:'await_async' 收取结果，或 close 该会话。`);
    }
    try {
      // 持久会话的用户环境不会自动更新，执行前按当前触发者刷新 Git/Home 环境。
      this.sessionManager.refreshUserEnvironment?.(session, userId, tokenMap, null, envVars);
      await this.injectMaoToken(session, userId, conversationId, workspace);
      // 复用已有会话时 getOrCreate 不会改变 cwd，必须显式 cd
      if (workdirArg && workdir) {
        const cd = await this.executeWithMarker(session, 'cd ' + shellSingleQuote(workdir), WORKDIR_TIMEOUT_MS);
        if (!cd.completed) {
          // cd 超时：会话里残留未结束的协议命令、状态未知，关闭回收，
          // 避免残留 pending 被后续命令覆盖后把 cd 输出写进别人的 output_file
          this.closeOwned(session);
          return errorJson(`工作目录切换超时：${workdir}`);
        }
        if (cd.exitCode != null && cd.exitCode != 0) {
          // cd 失败（目录不存在等）：命令绝不能仍在错误目录里静默执行
          return errorJson(`工作目录切换失败：${workdir}${cd.output.trim() ? '：' + cd.output.trim() : ''}`);
        }
      }
      const marker = this.newMarker();
      if (isAsync) {
        let taskId: string;
        try {
          taskId = this.backgroundTaskManager.submit(conversationId, async () => {
            try {
              const r = await this.outputManager.readUntilMarker(session, marker, yieldTimeMs, waitFor);
              // 与同步路径同序：先向 shell 补 pwd 刷新工作目录，再按 keep_session
              // 决定是否回收会话。settleSession 在命令完成且 keepSession=false（默认）
              // 时会关闭会话，resolver 首行 !session.isAlive() 直接返回陈旧值，
              // 反序会让异步 `cd sub && …` 刷新不到 current_workdir（该字段随结果
              // 一起交付，陈旧即误导后续相对路径解析）
              const workdirNow = await this.resolveCurrentWorkdir(session, r);
              const payload = this.formatResult(session, r, workdirNow);
              this.settleSession(session, r, keepSession);
              return toJson(payload);
            } finally {
              // 后台任务退出后读取权交还会话，后续 await_async 才能接着读
              if (session.pendingCommand) session.pendingCommand.taskId = null;
              releaseCommand();
            }
          });
        } catch (error) {
          releaseCommand();
          throw error;
        }
        this.writeCommand(session, command, marker, keepSession, taskId);
        return toJson({
          async: true,
          task_id: taskId,
          session_id: session.sessionId,
          output_file: session.outputFile,
          message: '命令已提交到后台执行。',
        });
      }
      this.writeCommand(session, command, marker, keepSession, null);
      const result = await this.outputManager.readUntilMarker(session, marker, yieldTimeMs, waitFor);
      const workdirNow = await this.resolveCurrentWorkdir(session, result);
      const payload = this.formatResult(session, result, workdirNow);
      this.settleSession(session, result, keepSession);
      return toJson(payload);
    } finally {
      if (!isAsync) releaseCommand();
    }
  }

  /** 写入命令并登记为等待中；提前返回后仍能凭 marker 继续读。 */
  private writeCommand(
    session: ShellSession, command: string, marker: string, keepSession: boolean, taskId: string | null,
  ): void {
    session.beginCommand(marker, keepSession, true, taskId);
    session.writeStdin(command + '\necho ' + marker + ' $?\n');
    session.incrementCommandCount();
    session.touch();
  }

  /**
   * 命令已结束才按 keep_session 决定是否回收；仍在运行时必须保留会话，
   * 否则关闭会 SIGKILL 掉进程组，模型再也拿不到剩余输出。
   * bash 已退出时 keep_session 也无法复用，必须回收。
   */
  private settleSession(session: ShellSession, result: OutputResult, keepSession: boolean): void {
    if (!session.isAlive() || (result.completed && !keepSession)) this.closeOwned(session);
  }

  /** 关闭调用方自己持有/刚创建的会话：按会话自身归属关闭，绝不应关掉他人的 shell。 */
  private closeOwned(session: ShellSession): void {
    this.sessionManager.close(session.sessionId, { conversationId: session.conversationId });
  }

  private formatResult(
    session: ShellSession, result: OutputResult, currentWorkdir: string,
  ): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      exit_code: this.resolveExitCode(result),
      session_id: session.sessionId,
      output: result.output,
      truncated: result.truncated,
      completed: result.completed,
      current_workdir: currentWorkdir,
      output_file: session.outputFile,
    };
    if (result.matched != null) payload.matched = result.matched;
    if (result.shellExited) {
      payload.message = 'shell 进程已退出，会话已关闭。常驻 bash 里的 exit/exec 会结束整个会话。';
    } else if (!result.completed) {
      payload.message = result.matched != null
        ? `wait_for 已命中，命令仍在运行。用 action:'await_async' + session_id:'${session.sessionId}' 继续等待。`
        : `等待超时，命令仍在运行。用 action:'await_async' + session_id:'${session.sessionId}' 继续等待。`;
    }
    return payload;
  }

  private async handleWriteStdin(
    args: Record<string, unknown>, conversationId: number | null, userId: number | null, workspace: string | null,
  ): Promise<string> {
    const shellId = asText(args.session_id);
    const input = asText(args.input) ?? '';
    if (!shellId) return errorJson('write_stdin 必须提供 session_id');
    const denied = matchShellDenyList(input);
    if (denied) {
      harnessLog('warn', `Shell stdin blocked by deny-list [${denied.id}]: ${input}`);
      return errorJson(`命令被拒绝：${denied.reason}`);
    }
    const waitFor = this.parseWaitFor(args);
    if (typeof waitFor === 'string') return errorJson(waitFor);
    const session = this.sessionManager.getSession(shellId, { conversationId: conversationId ?? 0 });
    if (!session) return errorJson('会话不存在或已失效（可能因切换 Agent 或容器回收）：' + shellId + '，请用 action:"create" 重新创建 shell 会话');
    const pending = session.pendingCommand;
    if (pending?.taskId != null) {
      return errorJson(`会话的输出正由后台任务 ${pending.taskId} 读取，请先 await_async 该任务。`);
    }
    const releaseCommand = await session.acquireCommand?.() ?? (() => undefined);
    try {
      const yieldTimeMs = resolveYieldTimeMs(args.yield_time_ms, DEFAULT_STDIN_YIELD_MS);
      // 拿锁可能排队（后台任务/并行调用持有锁），必须以拿锁后的实时状态为准，进锁前的快照可能已过期
      const livePending = session.pendingCommand;
      if (livePending) {
        if (session.peekBuffer().includes(livePending.marker)) {
          // 命令已结束但结果尚未被收取：此时写入的输入会被 bash 当作新命令执行，
          // 而续读会立刻命中旧 marker，把旧输出误当成输入的应答
          return errorJson(`上一条命令已结束但结果尚未收取：${shellId}。请先 action:'await_async' 收取结果，再发送新输入。`);
        }
        // 有命令正在运行：输入交给它，不能再插入 marker（marker 只会排在该命令之后被执行）
        session.writeStdin(input.endsWith('\n') ? input : input + '\n');
        session.touch();
        const answered = await this.outputManager.readUntilMarker(session, livePending.marker, yieldTimeMs, waitFor);
        const workdirNow = await this.resolveCurrentWorkdir(session, answered);
        const payload = this.formatResult(session, answered, workdirNow);
        this.settleSession(session, answered, livePending.keepSession);
        return toJson(payload);
      }
      // 与 exec 一致：刷新环境前按会话上下文重新解析（收紧白名单后下一条命令即生效）
      const tokenMap = userId != null && this.gitTokenResolver
        ? await this.gitTokenResolver.resolveForSession(userId, conversationId) : {};
      this.sessionManager.refreshUserEnvironment?.(
        session, userId, tokenMap, null, await this.sessionManager.resolveEnvVarsForSession(session, userId),
      );
      // 与 exec 一致：写命令前重新注入短效 MAO_TOKEN
      await this.injectMaoToken(session, userId, conversationId, workspace);
      // 输入本身不带结束标记，必须额外回显 marker，否则只能空等到超时
      const marker = this.newMarker();
      this.writeCommand(session, input, marker, true, null);
      const result = await this.outputManager.readUntilMarker(session, marker, yieldTimeMs, waitFor);
      const payload = this.formatResult(session, result, await this.resolveCurrentWorkdir(session, result));
      // 与 exec / pending 分支一致：输入含 exit 让 bash 退出时必须回收会话，
      // 否则返回文案说「会话已关闭」而死会话仍占着会话数配额。
      this.settleSession(session, result, true);
      return toJson(payload);
    } finally {
      releaseCommand();
    }
  }

  /** 继续等待未结束的命令：按 task_id 等后台任务，或按 session_id 直接续读会话。 */
  private async handleAwaitAsync(args: Record<string, unknown>, conversationId: number | null): Promise<string> {
    const waitFor = this.parseWaitFor(args);
    if (typeof waitFor === 'string') return errorJson(waitFor);
    const yieldTimeMs = resolveYieldTimeMs(args.yield_time_ms, DEFAULT_AWAIT_YIELD_MS);
    const taskId = asText(args.task_id);
    const shellId = asText(args.session_id);
    // 任务分支降级到会话分支时记录来源：delivered 要按「结果已取走」归因，
    // 不能把正常路径报成「会话失效 / 切换 Agent」（会话 2696 事故的同类误判）。
    let fallbackFrom: 'delivered' | 'not_found' | null = null;
    if (taskId) {
      const awaited = await this.backgroundTaskManager.awaitResult(taskId, yieldTimeMs, conversationId);
      if (awaited.status === 'pending') {
        return toJson({
          task_id: taskId,
          completed: false,
          message: `后台任务仍在执行（已等待 ${yieldTimeMs} ms），可继续 await_async 或等待结果自动注入。`,
        });
      }
      if (awaited.status === 'done') return awaited.result;
      // 任务不可用时若还带了 session_id，直接降级按会话续等：模型常把 task_id 与
      // session_id 一起带上，不能把仍在跑的命令误报成「任务丢失」（会话 2696 事故）。
      if (!shellId) {
        if (awaited.status === 'delivered') {
          return errorJson(
            `后台任务 ${taskId} 的结果此前已取走（task_id 不再可用）。`
            + `如需继续等待该命令，改用 action:'await_async' + session_id:'<任务返回的 session_id>'；`
            + '完整输出也可从任务返回的 output_file 读取。',
          );
        }
        return errorJson('后台任务不存在或已失效（可能因切换 Agent 或容器回收）：' + taskId + '，请重新提交后台任务');
      }
      fallbackFrom = awaited.status;
    }
    if (!shellId) return errorJson("await_async 必须提供 session_id 或 task_id");
    // 进程可能刚因 exit 退出，仍要读出最后输出，不能把死会话当成「不存在」
    const session = this.sessionManager.getSession(shellId, { allowDead: true, conversationId: conversationId ?? 0 });
    if (!session) {
      if (fallbackFrom === 'delivered' && taskId) {
        return errorJson(
          `后台任务 ${taskId} 的结果此前已取走（task_id 不再可用），会话 ${shellId} 也不存在。`
          + '可先读任务返回的 output_file 确认输出是否完整；确认命令未结束再重新提交。',
        );
      }
      return errorJson('会话不存在或已失效（可能因切换 Agent 或容器回收）：' + shellId + '，请用 action:"create" 重新创建 shell 会话');
    }
    const pending = session.pendingCommand;
    if (!pending) {
      if (fallbackFrom === 'delivered' && taskId) {
        return errorJson(
          `后台任务 ${taskId} 的结果此前已取走（task_id 不再可用），该会话也没有待收的输出。`
          + '可先读任务返回的 output_file 确认输出是否完整；确认命令未结束再重新提交。',
        );
      }
      return errorJson('该会话没有未结束的命令：' + shellId);
    }
    if (pending.taskId != null) {
      return errorJson(`会话的输出正由后台任务 ${pending.taskId} 读取，请用 task_id:'${pending.taskId}' 等待。`);
    }
    // 并行工具调用下两个 await_async 同时轮询同一缓冲区会互相吃掉输出，这里串行化
    const releaseCommand = await session.acquireCommand?.() ?? (() => undefined);
    try {
      // 拿锁可能排队，期间命令可能已被并行调用方收取完毕；按旧快照续读只会登记假 marker 卡死会话
      const livePending = session.pendingCommand;
      if (!livePending) return errorJson('该会话没有未结束的命令：' + shellId);
      const result = await this.outputManager.readUntilMarker(session, livePending.marker, yieldTimeMs, waitFor);
      const workdirNow = await this.resolveCurrentWorkdir(session, result);
      const payload = this.formatResult(session, result, workdirNow);
      // 与续读同源用 livePending：锁等待期间命令可能已被替换，过期快照的 keepSession
      // 会把新命令方要保留的会话错误关闭（write_stdin 路径 line 331 同口径）
      this.settleSession(session, result, livePending.keepSession);
      return toJson(payload);
    } finally {
      releaseCommand();
    }
  }

  private resolveExitCode(result: OutputResult): number {
    if (result.exitCode != null) return result.exitCode;
    return result.completed ? 0 : -1;
  }

  /**
   * 命令仍在运行时不能再向同一 shell 写 pwd：它会排在当前命令之后，
   * 读取过程反而会消费当前命令的后续输出并把日志末行误判为工作目录。
   */
  private async resolveCurrentWorkdir(session: ShellSession, result: OutputResult): Promise<string> {
    if (!result.completed || !session.isAlive()) return session.currentWorkdir;
    try {
      const marker = this.newMarker();
      // pwd 属协议命令，输出不进 output_file
      session.beginCommand(marker, true, false);
      session.writeStdin('pwd\necho ' + marker + '\n');
      const pwd = await this.outputManager.readUntilMarker(session, marker, WORKDIR_TIMEOUT_MS);
      if (pwd.completed) {
        const lines = pwd.output.split('\n').map((l) => l.trim()).filter((l) => l !== '');
        const last = lines[lines.length - 1];
        if (last && last.startsWith('/')) {
          session.setCurrentWorkdir(last);
          return last;
        }
      }
    } catch (e) {
      harnessLog('debug', `Failed to refresh shell workdir: ${(e as Error).message}`);
    }
    return session.currentWorkdir;
  }

  private async executeWithMarker(session: ShellSession, command: string, timeoutMs: number): Promise<OutputResult> {
    const marker = this.newMarker();
    session.beginCommand(marker, true, false);
    session.writeStdin(command + '\necho ' + marker + ' $?\n');
    return this.outputManager.readUntilMarker(session, marker, timeoutMs);
  }

  /** 为 CLOUD shell 注入站点地址、会话 id、工作区路径与短效 JWT，供 mao / mao-agent CLI 使用。必须在写入命令前完成，否则 export 会排到命令之后。 */
  private async injectMaoToken(
    session: ShellSession, userId: number | null, conversationId: number | null, workspace: string | null,
  ): Promise<void> {
    await this.injectMaoBaseUrl(session);
    await this.injectBrowserLiveRecord(session);
    // 会话 ID：与交互终端同名（MAO_SESSION_ID），CLI 的 --session-id current 依赖它。
    // 同一 shell 可能被不同会话复用，无有效会话时显式 unset，避免残留上一个会话的 id。
    if (conversationId != null && Number.isInteger(conversationId) && conversationId > 0) {
      session.writeStdin('export MAO_SESSION_ID=' + conversationId + '\n');
    } else {
      session.writeStdin('unset MAO_SESSION_ID\n');
    }
    // 会话工作区绝对路径。workdir / cd 只改 cwd，这个变量始终指向会话工作区；没有工作区时清掉残留。
    const sessionWorkspace = absoluteSessionWorkspace(workspace);
    if (sessionWorkspace) {
      session.writeStdin('export MAO_SESSION_WORKSPACE=' + shellSingleQuote(sessionWorkspace) + '\n');
    } else {
      session.writeStdin('unset MAO_SESSION_WORKSPACE\n');
    }
    if (userId == null) return;
    if (this.ecpInjector) {
      try {
        const ecpToken = await this.ecpInjector.injectForUser(userId);
        if (ecpToken) {
          session.writeStdin('export ECP_TOKEN=' + shellSingleQuote(ecpToken) + '\n');
        }
      } catch (e) {
        harnessLog('warn', `Failed to inject ECP credentials for userId=${userId}: ${(e as Error).message}`);
      }
    }
    if (this.companySsoInjector) {
      try {
        const ssoToken = await this.companySsoInjector.injectForUser(userId);
        // 查到空值才 unset：查询失败保留上一条命令注入的票，避免一次库抖动把仍有效的凭证清掉。
        if (ssoToken) {
          session.writeStdin('export COMPANY_SSO_TOKEN=' + shellSingleQuote(ssoToken) + '\n');
        } else {
          session.writeStdin('unset COMPANY_SSO_TOKEN\n');
        }
      } catch (e) {
        harnessLog('warn', `Failed to inject COMPANY_SSO_TOKEN for userId=${userId}: ${(e as Error).message}`);
      }
    }
    if (this.larkUatInjector) {
      try {
        const lark = await this.larkUatInjector.injectForUser(userId);
        if (lark) {
          session.writeStdin('export LARKSUITE_CLI_USER_ACCESS_TOKEN=' + shellSingleQuote(lark.uat) + '\n');
          session.writeStdin('export LARKSUITE_CLI_APP_ID=' + shellSingleQuote(lark.appId) + '\n');
        }
      } catch (e) {
        harnessLog('warn', `Failed to inject Lark UAT for userId=${userId}: ${(e as Error).message}`);
      }
    }
    if (!this.jwtService || !this.userLookup) return;
    try {
      const user = await this.userLookup.findById(userId);
      const username = user?.username;
      if (!username || username.trim() === '') {
        harnessLog('warn', `Skip MAO_TOKEN inject: user not found or username empty, userId=${userId}`);
        return;
      }
      const token = this.jwtService.generateShellToken(userId, username);
      session.writeStdin('export MAO_TOKEN=' + shellSingleQuote(token) + '\n');
    } catch (e) {
      harnessLog('warn', `Failed to inject MAO_TOKEN for userId=${userId}: ${(e as Error).message}`);
    }
  }

  /**
   * 注入 MAO_BASE_URL：shell 内的 mao / mao-agent 显式指向本站，不再依赖代码内置默认地址。
   * 站点地址取系统设置（site.baseUrl → upload.baseUrl 回落）；未配置时不注入。
   */
  private async injectMaoBaseUrl(session: ShellSession): Promise<void> {
    if (!this.baseUrlProvider) return;
    try {
      const now = Date.now();
      if (!this.siteBaseUrlCache || now - this.siteBaseUrlCache.at > SITE_BASE_URL_CACHE_TTL_MS) {
        this.siteBaseUrlCache = { value: await this.baseUrlProvider.getSiteBaseUrl(), at: now };
      }
      const baseUrl = this.siteBaseUrlCache.value;
      if (baseUrl) {
        session.writeStdin('export MAO_BASE_URL=' + shellSingleQuote(baseUrl) + '\n');
      }
    } catch (e) {
      harnessLog('warn', `Failed to inject MAO_BASE_URL: ${(e as Error).message}`);
    }
  }

  /**
   * 注入浏览器直播录制开关（host 模式）：wrapper 拉起的 sidecar 只在启动时读
   * `MAO_BROWSER_LIVE_RECORD`，必须在命令前 export。关闭时 unset，避免常驻 shell
   * 残留上一条命令的导出；sidecar 已在跑时改动要等它退出（2h 上限/空闲退出）后生效。
   */
  private async injectBrowserLiveRecord(session: ShellSession): Promise<void> {
    if (!this.browserLiveRecordProvider) return;
    try {
      const now = Date.now();
      if (!this.browserLiveRecordCache || now - this.browserLiveRecordCache.at > BROWSER_LIVE_RECORD_CACHE_TTL_MS) {
        this.browserLiveRecordCache = {
          value: await this.browserLiveRecordProvider.getBrowserLiveRecordEnabled(),
          at: now,
        };
      }
      session.writeStdin(this.browserLiveRecordCache.value
        ? 'export MAO_BROWSER_LIVE_RECORD=1\n'
        : 'unset MAO_BROWSER_LIVE_RECORD\n');
    } catch (e) {
      harnessLog('warn', `Failed to inject MAO_BROWSER_LIVE_RECORD: ${(e as Error).message}`);
    }
  }

  private newMarker(): string {
    return MARKER_PREFIX + randomUUID().replace(/-/g, '').slice(0, 12) + MARKER_SUFFIX;
  }

  private handleClose(args: Record<string, unknown>, conversationId: number | null): string {
    const shellId = asText(args.session_id);
    if (!shellId) return errorJson('close 必须提供 session_id');
    // 归属不一致（持他人 id）或会话已不在时按「不存在」处理：既避免越权关闭，
    // 也不泄露会话是否存在，与 write_stdin / await_async 口径一致
    const owned = this.sessionManager.getSession(shellId, { allowDead: true, conversationId: conversationId ?? 0 });
    if (!owned) return errorJson('会话不存在或已失效（可能因切换 Agent 或容器回收）：' + shellId + '，请用 action:"create" 重新创建 shell 会话');
    this.sessionManager.close(shellId, { conversationId: conversationId ?? 0 });
    return toJson({ success: true, session_id: shellId });
  }

  private handleList(conversationId: number | null): string {
    const sessions = conversationId != null ? this.sessionManager.listByConversation(conversationId) : [];
    return toJson({
      sessions: sessions.map((s) => ({
        session_id: s.sessionId,
        current_workdir: s.currentWorkdir,
        alive: s.isAlive(),
      })),
    });
  }
}

/** yield_time_ms 归一：缺省走默认值，负值钳到 0，上限 {@link MAX_YIELD_MS}（exec/write_stdin/await_async 三入口共用）。 */
function resolveYieldTimeMs(raw: unknown, fallback: number): number {
  const value = raw != null ? asInt(raw, fallback) : fallback;
  return Math.min(Math.max(0, value), MAX_YIELD_MS);
}
