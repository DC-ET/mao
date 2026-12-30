import readline from 'node:readline';
import type { WsClient } from '../ws/ws-client';
import {
  canPrompt,
  evaluateApproval,
  formatApprovalPrompt,
  recordAlwaysAllow,
  type ApprovalPolicy,
  type ApprovalRequest,
} from './approval';
import { isWorkspaceWithin } from './sandbox';
import {
  chunkBuffer,
  FILE_FETCH_MAX_CHUNKS,
  DELIVERY_READ_CHUNK_BYTES,
  DELIVERY_READ_MAX_BYTES,
  digestDeliveryFile,
  openDeliveryFile,
  readDeliveryChunk,
  readWorkspaceImageBytes,
  type DeliveryOpenHandle,
} from './file-fetch';
import { persistToolResult } from './truncate';
import { executeFileOp } from './file-ops';
import { handleEditFile, handleReadFile, handleWriteFile, handleWriteLocalTextFile } from './tools/files';
import { handleGlobSearch, handleGrepSearch } from './tools/search';
import { createCliShellRuntime, type LocalShellRuntime } from './tools/shell';
import { McpManager, parseMcpToolName, type McpServerSpec } from './tools/mcp';
import { syncSkills } from './skills';
import { formatRuntimeDisplay, isAbsoluteLocalPath } from './paths';

export type ApprovalChoice = 'allow' | 'deny' | 'always';

/** 投票后等回声：5s 未到且连接在线则重发同一帧，最多 2 次（技术方案 2026-11-06 §4.5-6）。 */
export const APPROVAL_ECHO_RETRY_MS = 5000;
export const APPROVAL_ECHO_MAX_RETRIES = 2;
/** 回声总等待上限：回声只是服务端对本连接投票的认领回执，重发窗口之外仍不到即视为
 *  丢失（服务端重启丢 pending / 断线）——继续等只会把工具拖到服务端工具超时，超上限
 *  后按本地选择收尾；时长与 Ink 模态 30s 兜底语义衔接（模态兜底只关 UI，这里保证
 *  executor 侧等待同样收敛）。 */
export const APPROVAL_ECHO_DEADLINE_MS = 30_000;
/** 已完成决策的 requestId 记录上限（shell 复用一个 requestId，跨请求淘汰即可）。 */
const APPROVAL_DECIDED_LIMIT = 200;

/** 等回声的投票；重连成功后要按这份上下文把同一帧再补发一次。 */
interface ApprovalEchoWaiter {
  sessionId: number;
  approved: boolean;
  alwaysAllow: boolean;
  resolve: (choice: ApprovalChoice) => void;
  /** 总等待上限定时器：回声丢失时按本地选择收尾（raceVoteAndEcho 登记）。 */
  deadline: ReturnType<typeof setTimeout>;
}

export interface LocalExecutorOptions {
  ws: WsClient;
  getToken: () => Promise<string | null>;
  baseUrl: string;
  workspace: string;
  policy: ApprovalPolicy;
  askApproval?: (req: ApprovalRequest, reason: string) => Promise<ApprovalChoice>;
  onApprovalDenied?: () => void;
  /**
   * 多端审批：本地选择确定后的收尾（关模态 + 让 requestApproval 解挂）。
   * chat.ts 里接到 Ink 的 deliverApproval；无 Ink（readline / 打印模式）时省略即可。
   */
  deliverApproval?: (requestId: string, choice: ApprovalChoice) => void;
  /**
   * 工作区收窄策略（技术方案 2026-12-23 D10/D11）：
   * - trust-root：附着 `--local`，下发路径必须落在启动工作区内；
   * - session：daemon，以该次请求的会话 workspace 为根，不再持有机器级信任根。
   */
  workspacePolicy?: 'trust-root' | 'session';
}

class ArgumentsParseError extends Error {}

/** 工具结果已经用 tool_error 送出，调用方不要再补一帧 tool_result。 */
class ToolOutcomeSent extends Error {
  constructor() {
    super('tool outcome already sent');
    this.name = 'ToolOutcomeSent';
  }
}

type RemoteWaitResult =
  | { kind: 'choice'; choice: ApprovalChoice }
  | { kind: 'timeout' }
  | { kind: 'disconnected' };

interface RemoteWaiter {
  resolve: (result: RemoteWaitResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** stdio MCP 拉起没有服务端 requestId，用同步 id + 服务器名登记远端等待。 */
export function mcpSpawnApprovalId(sessionId: number, syncId: string | null, serverName: string): string {
  return `mcp-spawn:${sessionId}:${syncId ?? ''}:${serverName}`;
}

function parseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    if (raw.trim() === '') return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      throw new ArgumentsParseError(`工具参数不是合法 JSON，已拒绝执行：${e instanceof Error ? e.message : String(e)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new ArgumentsParseError('工具参数必须是 JSON 对象，已拒绝执行');
    }
    return parsed as Record<string, unknown>;
  }
  if (raw == null) return {};
  throw new ArgumentsParseError(`工具参数类型非法（${typeof raw}），已拒绝执行`);
}

function toolDescription(toolName: string, args: Record<string, unknown>): string {
  if (toolName === 'shell') {
    // 审批文本必须是真正会交给 bash 的那段：exec 是 command，write_stdin 是 input。
    const text = args.action === 'write_stdin' ? args.input : args.command;
    if (typeof text === 'string') return text;
  }
  if (typeof args.path === 'string') return args.path;
  try {
    return JSON.stringify(args).slice(0, 200);
  } catch {
    return toolName;
  }
}

async function defaultAsk(prompt: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  try {
    const answer = await new Promise<string>((resolve) => rl.question(prompt + '> ', resolve));
    return /^\s*y(es)?\s*$/i.test(answer);
  } finally {
    rl.close();
  }
}

export class LocalExecutor {
  private shell: LocalShellRuntime | null = null;
  private readonly mcp = new McpManager();
  private closed = false;
  /** 服务端 connected 帧声明的审批中继能力；旧后端 / 未连接为 false（投票后立即本地放行）。 */
  private approvalRelaySupported = false;
  /** requestId → sessionId：按键后的投票要用（onToolExecute 期间登记）。 */
  private readonly approvalSessions = new Map<string, number>();
  /** requestId → resolved 回声的收尾函数（等回声期间）。 */
  private readonly approvalEchoWaiters = new Map<string, ApprovalEchoWaiter>();
  /** requestId → 回声重发定时器。 */
  private readonly approvalResendTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** 已完成多端决策（含远端直接决策）的 requestId：shell 后续动作只在本地判定，不再投票。 */
  private readonly approvalDecided = new Set<string>();
  /** 回声先到、本地还没走到 ask() 时暂存，ask() 时取用。 */
  private readonly approvalRemoteChoices = new Map<string, ApprovalChoice>();
  /** `--on-approval=remote`：还没投票、只等别人的 tool_approval_resolved。 */
  private readonly remoteWaiters = new Map<string, RemoteWaiter>();
  /** delivery_read：streamId → 已打开的句柄（服务端按区间拉取，空闲 60 秒关闭）。 */
  private readonly deliveryHandles = new Map<string, DeliveryOpenHandle & { lastUsedAt: number }>();
  private deliverySweep: ReturnType<typeof setInterval> | null = null;
  /** sessionId → 服务端随 tool_execute 下发的会话 shell 环境包（技术方案 2026-12-04）。 */
  private readonly shellEnvBySession = new Map<number, unknown>();

  constructor(private readonly opts: LocalExecutorOptions) {}

  /**
   * 连接已断开。等待远端审批的请求立刻失败，不等满超时。
   * 服务端会对这条连接上的 pending 做自己的失败收敛；这里是为了清掉本地定时器，
   * 避免迟到回声在服务端已经放弃之后又把工具跑起来。
   */
  onWsClosed(): void {
    this.failRemoteWaits();
  }

  failRemoteWaits(): void {
    for (const waiter of this.remoteWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.resolve({ kind: 'disconnected' });
    }
    this.remoteWaiters.clear();
    // 投票回声路径同样要收尾（对齐 onWsClosed 注释契约「等待远端审批的请求立刻失败，
    // 不等满超时」）：断线 = 单机离线，无人抢认领，按本地已投的选择收尾，并清掉重发 /
    // 上限定时器，避免迟到回声在服务端已放弃之后又把工具跑起来。
    for (const [requestId, waiter] of this.approvalEchoWaiters) {
      this.disposeApprovalEchoWaiter(requestId);
      waiter.resolve(waiter.approved ? (waiter.alwaysAllow ? 'always' : 'allow') : 'deny');
    }
  }

  /** 关掉 shell 与全部会话的 MCP。不改变 close(sessionId) 的附着形态语义。 */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.failRemoteWaits();
    this.closeDeliveryHandles();
    try {
      this.shell?.closeAll();
    } catch {
      // ignore
    }
    await this.mcp.closeAll();
  }

  /** 关闭全部 delivery_read 句柄（断开 / 退出时调用）。 */
  closeDeliveryHandles(): void {
    for (const entry of this.deliveryHandles.values()) {
      void entry.handle.close().catch(() => undefined);
    }
    this.deliveryHandles.clear();
    if (this.deliverySweep != null) {
      clearInterval(this.deliverySweep);
      this.deliverySweep = null;
    }
  }

  /** 服务端能力位（connected 帧）同步：false = 旧后端 / 未连接。 */
  setApprovalRelaySupported(supported: boolean): void {
    this.approvalRelaySupported = supported;
    // connected 帧每次到达都会走到这里：重连成功立即补发未闭合的投票，
    // 服务端对已认领的帧会按近期结果只给本连接补发回声（技术方案 §4.5-6）。
    if (supported) this.replayApprovalVotes();
  }

  async handleEvent(evt: { type: string; sessionId: number | null; data: Record<string, unknown> | null }): Promise<void> {
    if (this.closed || evt.sessionId == null || !evt.data) return;
    const sessionId = evt.sessionId;
    const d = evt.data;
    try {
      if (evt.type === 'tool_execute') {
        await this.onToolExecute(sessionId, d);
      } else if (evt.type === 'file_fetch') {
        await this.onFileFetch(sessionId, d);
      } else if (evt.type === 'delivery_read') {
        await this.onDeliveryRead(sessionId, d);
      } else if (evt.type === 'file_op_request') {
        await this.onFileOpRequest(sessionId, d);
      } else if (evt.type === 'skill_sync_required') {
        if (this.isOutsideTrust(d.workspace)) return;
        await this.onSkillSync(sessionId, d);
      } else if (evt.type === 'mcp_sync_required') {
        if (this.isOutsideTrust(d.workspace)) return;
        await this.onMcpSync(sessionId, d);
      } else if (evt.type === 'tool_approval_resolved') {
        this.onRemoteApprovalResolved(d);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      if (evt.type === 'tool_execute' && typeof d.requestId === 'string') {
        await this.failTool(sessionId, d.requestId, message);
      } else if (evt.type === 'file_op_request' && typeof d.requestId === 'string') {
        await this.failFileOp(sessionId, d.requestId, message);
      } else if (evt.type === 'skill_sync_required') {
        await this.opts.ws.sendReliable({
          type: 'skill_sync_done',
          sessionId,
          syncId: typeof d.syncId === 'string' ? d.syncId : null,
          success: false,
          error: message,
        });
      }
    }
  }

  async close(sessionId?: number): Promise<void> {
    this.closed = true;
    try {
      this.shell?.closeAll();
    } catch {
      // ignore
    }
    // 会话结束即弃用该会话的环境包（2026-12-04）：凭据不跨会话残留
    if (sessionId != null) this.shellEnvBySession.delete(sessionId);
    if (sessionId != null) await this.mcp.close(sessionId);
  }

  /**
   * 服务端下发的 workspace 只做收窄用：必须等于本地启动时校验并信任过的工作区，或位于其内部。
   * 否则服务端可以把 workspace 指到 `/` 从而绕过本地信任边界。
   */
  private resolveWorkspace(raw: unknown): string {
    if (this.opts.workspacePolicy === 'session') {
      if (typeof raw !== 'string' || raw.trim() === '' || !isAbsoluteLocalPath(raw.trim())) {
        throw new Error('拒绝服务端下发的工作区：daemon 模式要求绝对路径会话 workspace');
      }
      return raw.trim();
    }
    const local = this.opts.workspace;
    if (typeof raw !== 'string' || raw.trim() === '') return local;
    if (isWorkspaceWithin(raw, local)) return raw;
    throw new Error(`拒绝服务端下发的工作区 ${raw}：不在本地工作区 ${local} 内`);
  }

  /**
   * 信任根外的技能 / MCP 同步不回包。失败回包会让服务端把整轮判负，
   * 同机桌面端后到的成功就被丢掉。缺省 workspace 视为本地信任根，照常处理。
   * daemon（session 策略）改为：有绝对路径会话 workspace 就处理，不再按启动目录丢弃。
   */
  private isOutsideTrust(raw: unknown): boolean {
    if (this.opts.workspacePolicy === 'session') {
      if (typeof raw !== 'string' || raw.trim() === '') return true;
      return !isAbsoluteLocalPath(raw.trim());
    }
    if (typeof raw !== 'string' || raw.trim() === '') return false;
    return !isWorkspaceWithin(raw, this.opts.workspace);
  }

  /**
   * LOCAL 正文图片按需委托读取（方案 2026-11-18 §5.3）：读工作区图片字节并分片回传。
   * 一切失败静默不回包（对齐 isOutsideTrust 口径）：未绑定会话是用户级广播，异机多执行端
   * 都会收到 file_fetch，失败回包会与合法执行端的分片竞争误杀拼装；服务端 15s 超时自然收敛。
   * 分片单片序列化后 < 900KB（ws-client serializePayload 对 data 键不截断、超限整体替换为存根）。
   */
  private async onFileFetch(sessionId: number, d: Record<string, unknown>): Promise<void> {
    try {
      const requestId = typeof d.requestId === 'string' ? d.requestId : '';
      const relativePath = typeof d.path === 'string' ? d.path : '';
      if (!requestId || relativePath.trim() === '') return;
      const workspace = this.resolveWorkspace(d.workspace);
      const bytes = await readWorkspaceImageBytes(workspace, relativePath);
      const chunks = chunkBuffer(bytes);
      if (chunks.length === 0 || chunks.length > FILE_FETCH_MAX_CHUNKS) return; // 10MB / 512KB = 20 片，超限静默
      for (let seq = 1; seq <= chunks.length; seq++) {
        const sent = await this.opts.ws.sendReliable({
          type: 'file_fetch_result',
          sessionId,
          requestId,
          seq,
          total: chunks.length,
          data: chunks[seq - 1].toString('base64'),
        });
        if (!sent) return;
      }
    } catch (e) {
      console.warn(`[file_fetch] ignored: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * LOCAL 发送字节委托读取（2026-11-25 send_file 1GB R2）：服务端按区间拉取。
   * open 校验路径并回 size / mtimeMs，read 按 offset 读一片，close 释放句柄。
   * 错误显式回包（`ok:false`）——服务端要区分「文件过大」和「执行端版本过旧」；
   * 旧执行端不认识新帧，静默不回到服务端 10 秒首帧超时。
   */
  private async onDeliveryRead(sessionId: number, d: Record<string, unknown>): Promise<void> {
    const requestId = typeof d.requestId === 'string' ? d.requestId : '';
    const action = typeof d.action === 'string' ? d.action : '';
    const streamId = typeof d.streamId === 'string' ? d.streamId : '';
    if (!requestId || !streamId) return;
    const reply = (payload: Record<string, unknown>) =>
      this.opts.ws.sendReliable({ type: 'delivery_read_result', sessionId, requestId, ...payload });
    try {
      if (action === 'open') {
        const filePath = typeof d.path === 'string' ? d.path : '';
        if (filePath.trim() === '') return;
        const maxBytes = typeof d.maxBytes === 'number' && Number.isInteger(d.maxBytes) && d.maxBytes > 0
          ? Math.min(d.maxBytes, DELIVERY_READ_MAX_BYTES)
          : DELIVERY_READ_MAX_BYTES;
        const workspace = this.resolveWorkspace(d.workspace);
        const opened = await openDeliveryFile(workspace, filePath, maxBytes);
        this.deliveryHandles.set(streamId, { ...opened, lastUsedAt: Date.now() });
        this.ensureDeliverySweep();
        await reply({ ok: true, size: opened.size, mtimeMs: opened.mtimeMs });
        return;
      }
      if (action === 'read') {
        const opened = this.deliveryHandles.get(streamId);
        if (opened == null) {
          await reply({ ok: false, error: '读取流已关闭或不存在' });
          return;
        }
        const offset = typeof d.offset === 'number' && Number.isFinite(d.offset) ? Math.floor(d.offset) : -1;
        const length = typeof d.length === 'number' && Number.isFinite(d.length) ? Math.floor(d.length) : -1;
        if (offset < 0 || length < 0 || length > DELIVERY_READ_CHUNK_BYTES) {
          await reply({ ok: false, error: '读取区间不合法' });
          return;
        }
        const chunk = await readDeliveryChunk(opened, offset, length);
        opened.lastUsedAt = Date.now();
        await reply({
          ok: true,
          data: chunk.bytes.toString('base64'),
          size: chunk.size,
          mtimeMs: chunk.mtimeMs,
        });
        return;
      }
      if (action === 'digest') {
        const opened = this.deliveryHandles.get(streamId);
        if (opened == null) {
          await reply({ ok: false, error: '读取流已关闭或不存在' });
          return;
        }
        const sha256 = await digestDeliveryFile(opened, () => { opened.lastUsedAt = Date.now(); });
        opened.lastUsedAt = Date.now();
        await reply({ ok: true, sha256, size: opened.size, mtimeMs: opened.mtimeMs });
        return;
      }
      if (action === 'close') {
        const opened = this.deliveryHandles.get(streamId);
        this.deliveryHandles.delete(streamId);
        if (opened != null) await opened.handle.close().catch(() => undefined);
        // close 的回包服务端不等待；仍回一帧便于排障
        await reply({ ok: true });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.warn(`[delivery_read] ${action || 'unknown'}: ${message}`);
      await reply({ ok: false, error: message });
    }
  }

  private ensureDeliverySweep(): void {
    if (this.deliverySweep != null) return;
    this.deliverySweep = setInterval(() => {
      const now = Date.now();
      for (const [streamId, entry] of [...this.deliveryHandles]) {
        if (now - entry.lastUsedAt <= 60_000) continue;
        this.deliveryHandles.delete(streamId);
        void entry.handle.close().catch(() => undefined);
      }
    }, 30_000);
    this.deliverySweep.unref?.();
  }

  private async onToolExecute(sessionId: number, d: Record<string, unknown>): Promise<void> {
    const requestId = typeof d.requestId === 'string' ? d.requestId : '';
    if (!requestId) return;
    const toolName = String(d.toolName ?? '');
    // 会话 shell 环境包（技术方案 2026-12-04）：随帧下发即按会话缓存，shell 执行前整包 export。
    // 脏帧 / 过期由使用侧再次校验，这里只做形状守卫。
    if (d.env != null && typeof d.env === 'object') this.shellEnvBySession.set(sessionId, d.env);
    let args: Record<string, unknown>;
    let workspace: string;
    try {
      args = parseArgs(d.arguments);
      workspace = this.resolveWorkspace(d.workspace);
    } catch (e) {
      await this.failTool(sessionId, requestId, e instanceof Error ? e.message : String(e));
      return;
    }
    const needApproval = Boolean(d.needApproval);
    const dangerReason = d.dangerReason != null ? String(d.dangerReason) : null;
    const req: ApprovalRequest = {
      toolName,
      args,
      workspace,
      needApproval,
      dangerReason,
      description: toolDescription(toolName, args),
      requestId,
    };
    const decision = evaluateApproval(req, this.opts.policy);
    if (decision.action === 'deny') {
      await this.opts.ws.sendReliable({ type: 'tool_approval', sessionId, requestId });
      await this.failTool(sessionId, requestId, decision.reason);
      if (decision.exitApproval) this.opts.onApprovalDenied?.();
      return;
    }
    // shell 的每个动作（exec / write_stdin）都在 runtime 内单独过一次策略，这里不重复提问，
    // 否则同一条命令会被问两遍；硬门禁（信任 + 默认拒绝清单）已在上面的 deny 分支生效。
    // 会在 runtime 里提问的 shell 不能在这里提前发 tool_approval：那一帧表示用户已经表态，
    // 发早了服务端会立刻取消「3 分钟无人处理」的审批提醒，人还停在确认提示上。
    const delegatedToShell = toolName === 'shell';
    const shellAction = typeof args.action === 'string' && args.action !== '' ? args.action : 'exec';
    const shellPrompts = delegatedToShell && (shellAction === 'exec' || shellAction === 'write_stdin');
    this.approvalSessions.set(requestId, sessionId);
    try {
      // 无审批请求先回一条空 tool_approval 作为「执行端已接手」ack：
      // 服务端据此关闭 60 秒 ack 窗口，长命令可正常等满总超时（900s）。
      // 需审批的请求不能发：空表态会被服务端当成无人决策直接摘卡。
      if (!needApproval) {
        await this.opts.ws.sendReliable({ type: 'tool_approval', sessionId, requestId });
      }
      if (decision.action === 'ask' && !delegatedToShell) {
        const localChoice = await this.ask(req, decision.reason);
        const choice = await this.finalizeApproval(sessionId, requestId, localChoice);
        if (choice === 'always') recordAlwaysAllow(this.opts.policy, req);
        if (choice === 'deny') {
          await this.failTool(sessionId, requestId, '用户拒绝执行该工具');
          this.opts.onApprovalDenied?.();
          return;
        }
      } else if (decision.action === 'await-remote' && !shellPrompts) {
        // 不发不带 approved 的 tool_approval：服务端会把那一帧当成「无人决策」并直接执行。
        const waited = await this.awaitRemoteApproval(sessionId, requestId, decision.timeoutMs);
        if (!waited.allowed) return;
      } else if ((needApproval || decision.action === 'ask') && !shellPrompts) {
        await this.opts.ws.sendReliable({ type: 'tool_approval', sessionId, requestId });
      }

      try {
        const result = await this.runTool(toolName, args, sessionId, workspace, req, requestId);
        const payload = persistToolResult(sessionId, requestId, result);
        const sent = await this.opts.ws.sendReliable({ type: 'tool_result', sessionId, requestId, result: payload });
        if (!sent) {
          console.error(`Failed to send tool result session=${sessionId} requestId=${requestId}`);
        }
      } catch (e) {
        if (e instanceof ToolOutcomeSent) return;
        throw e;
      }
    } finally {
      this.approvalSessions.delete(requestId);
      this.disposeApprovalEchoWaiter(requestId);
      this.approvalRemoteChoices.delete(requestId);
    }
  }

  private async ask(req: ApprovalRequest, reason: string): Promise<ApprovalChoice> {
    const requestId = req.requestId;
    if (requestId) {
      // 远端决策早于本地提问：直接采用，不再弹模态（服务端已认领，也不需要再投票）
      const remote = this.takeRemoteChoice(requestId);
      if (remote != null) {
        this.markApprovalDecided(requestId);
        return remote;
      }
    }
    if (this.opts.askApproval) return this.opts.askApproval(req, reason);
    return (await defaultAsk(formatApprovalPrompt(req, reason))) ? 'allow' : 'deny';
  }

  /**
   * 本地按键（Ink 模态）后由宿主转来的投票：先上行，再等 resolved 回声；
   * 旧后端 / 断线直接按本地选择收尾。收尾动作是 deliverApproval（关模态 + 解挂 ask）。
   */
  async submitApprovalVote(requestId: string, choice: ApprovalChoice): Promise<void> {
    const sessionId = this.approvalSessions.get(requestId);
    if (sessionId == null || this.approvalDecided.has(requestId)) {
      // 无上下文 / 本请求已决策过（如 shell 后续动作）：本地选择直接生效
      this.opts.deliverApproval?.(requestId, choice);
      return;
    }
    const final = await this.raceVoteAndEcho(sessionId, requestId, choice);
    this.opts.deliverApproval?.(requestId, final);
  }

  /**
   * ask() 返回后的收口：远端先到以远端为准；本请求已经投过票（submit 路径）直接采用；
   * 其余（readline / 无模态层）在这里完成投票 + 等回声。
   */
  private async finalizeApproval(sessionId: number, requestId: string, localChoice: ApprovalChoice): Promise<ApprovalChoice> {
    const remote = this.takeRemoteChoice(requestId);
    if (remote != null) {
      this.markApprovalDecided(requestId);
      return remote;
    }
    if (this.approvalDecided.has(requestId)) return localChoice;
    const final = await this.raceVoteAndEcho(sessionId, requestId, localChoice);
    this.opts.deliverApproval?.(requestId, final);
    return final;
  }

  /** 上行投票并等待回声；不可用时按本地选择返回（旧后端 / 断线 = 单机离线，无人抢认领）。 */
  private async raceVoteAndEcho(sessionId: number, requestId: string, localChoice: ApprovalChoice): Promise<ApprovalChoice> {
    const approved = localChoice !== 'deny';
    const alwaysAllow = localChoice === 'always';
    const sent = await this.opts.ws.sendReliable({
      type: 'tool_approval',
      sessionId,
      requestId,
      approved,
      ...(alwaysAllow ? { alwaysAllow: true } : {}),
    });
    if (!sent || !this.approvalRelaySupported) {
      this.markApprovalDecided(requestId);
      return localChoice;
    }
    // 回声可能恰好在这一步之前先到（无等待者，已进 remoteChoices）：直接采用
    const early = this.takeRemoteChoice(requestId);
    if (early != null) {
      this.markApprovalDecided(requestId);
      return early;
    }
    const echoed = await new Promise<ApprovalChoice>((resolve) => {
      // 总等待上限：回声丢失（服务端重启丢 pending / 断线 / 重发用尽）时按本地选择收尾，
      // 不把工具拖到服务端工具超时（与 failRemoteWaits 的断线收尾同口径）。
      const deadline = setTimeout(() => {
        if (this.approvalEchoWaiters.get(requestId) !== waiter) return;
        this.disposeApprovalEchoWaiter(requestId);
        resolve(localChoice);
      }, APPROVAL_ECHO_DEADLINE_MS);
      deadline.unref?.();
      const waiter: ApprovalEchoWaiter = { sessionId, approved, alwaysAllow, resolve, deadline };
      this.approvalEchoWaiters.set(requestId, waiter);
      this.scheduleApprovalResend(sessionId, requestId, approved, alwaysAllow);
    });
    this.markApprovalDecided(requestId);
    return echoed;
  }

  /** 清掉该 requestId 的回声等待登记（重发定时器 + 总等待上限 + 映射项），不触发 resolve。 */
  private disposeApprovalEchoWaiter(requestId: string): void {
    this.clearApprovalResend(requestId);
    const waiter = this.approvalEchoWaiters.get(requestId);
    if (waiter) {
      clearTimeout(waiter.deadline);
      this.approvalEchoWaiters.delete(requestId);
    }
  }

  /** 服务端认领结果（含超时 / 中止的 null）：闭合等待者；早到或收尾帧按需转给模态收尾。 */
  private onRemoteApprovalResolved(d: Record<string, unknown>): void {
    const requestId = typeof d.requestId === 'string' ? d.requestId : '';
    if (!requestId) return;
    const approved = typeof d.approved === 'boolean' ? d.approved : null;
    const choice: ApprovalChoice | null = approved == null
      ? null
      : (approved ? (d.alwaysAllow === true ? 'always' : 'allow') : 'deny');
    const remoteWaiter = this.remoteWaiters.get(requestId);
    if (remoteWaiter) {
      // null 是超时/中止收尾，不是远端投票，继续等真正的布尔结果或本地超时。
      if (choice == null) return;
      clearTimeout(remoteWaiter.timer);
      this.remoteWaiters.delete(requestId);
      this.markApprovalDecided(requestId);
      remoteWaiter.resolve({ kind: 'choice', choice });
      return;
    }
    const waiter = this.approvalEchoWaiters.get(requestId);
    if (waiter) {
      this.disposeApprovalEchoWaiter(requestId);
      waiter.resolve(choice ?? 'deny');
      return;
    }
    if (choice == null) {
      // 没有人工决策（超时 / 中止 / 通知收尾）：只按拒绝关闭可能开着的模态，不算远端决策
      this.opts.deliverApproval?.(requestId, 'deny');
      return;
    }
    if (this.approvalDecided.has(requestId)) return;
    this.markApprovalDecided(requestId);
    this.approvalRemoteChoices.set(requestId, choice);
    if (this.approvalRemoteChoices.size > APPROVAL_DECIDED_LIMIT) {
      const oldest = this.approvalRemoteChoices.keys().next();
      if (!oldest.done) this.approvalRemoteChoices.delete(oldest.value);
    }
    this.opts.deliverApproval?.(requestId, choice);
  }

  private takeRemoteChoice(requestId: string): ApprovalChoice | null {
    const choice = this.approvalRemoteChoices.get(requestId);
    if (choice == null) return null;
    this.approvalRemoteChoices.delete(requestId);
    return choice;
  }

  private markApprovalDecided(requestId: string): void {
    this.approvalDecided.add(requestId);
    if (this.approvalDecided.size > APPROVAL_DECIDED_LIMIT) {
      const oldest = this.approvalDecided.values().next();
      if (!oldest.done) this.approvalDecided.delete(oldest.value);
    }
    this.disposeApprovalEchoWaiter(requestId);
  }

  private clearApprovalResend(requestId: string): void {
    const timer = this.approvalResendTimers.get(requestId);
    if (timer) clearTimeout(timer);
    this.approvalResendTimers.delete(requestId);
  }

  /** 重连成功（connected 帧）后立即补发所有仍未闭合的投票一次。 */
  private replayApprovalVotes(): void {
    for (const [requestId, waiter] of this.approvalEchoWaiters) {
      void this.opts.ws.sendReliable({
        type: 'tool_approval',
        sessionId: waiter.sessionId,
        requestId,
        approved: waiter.approved,
        ...(waiter.alwaysAllow ? { alwaysAllow: true } : {}),
      });
    }
  }

  private scheduleApprovalResend(sessionId: number, requestId: string, approved: boolean, alwaysAllow: boolean): void {
    const attempt = (left: number): void => {
      if (left <= 0) return;
      const timer = setTimeout(() => {
        this.approvalResendTimers.delete(requestId);
        if (!this.approvalEchoWaiters.has(requestId)) return;
        void this.opts.ws.sendReliable({
          type: 'tool_approval',
          sessionId,
          requestId,
          approved,
          ...(alwaysAllow ? { alwaysAllow: true } : {}),
        });
        attempt(left - 1);
      }, APPROVAL_ECHO_RETRY_MS);
      timer.unref?.();
      this.approvalResendTimers.set(requestId, timer);
    };
    attempt(APPROVAL_ECHO_MAX_RETRIES);
  }


  private async runTool(
    toolName: string,
    args: Record<string, unknown>,
    sessionId: number,
    workspace: string,
    req: ApprovalRequest,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    switch (toolName) {
      case 'shell':
        return this.runShell(args, sessionId, workspace, req, requestId);
      case 'read_file':
        return handleReadFile(args, workspace, sessionId);
      case 'write_file':
        return handleWriteFile(args, workspace, sessionId);
      case 'edit_file':
        return handleEditFile(args, workspace, sessionId);
      case 'glob_search':
        return handleGlobSearch(args, workspace, sessionId);
      case 'grep_search':
        return handleGrepSearch(args, workspace, sessionId);
      case 'write_local_text_file':
        // 服务端 dump_user_messages 委托：把消息原文写进会话 runtime 的 userMessages/ 目录
        // （无审批：落点固定为 Mao 自管目录，服务端下发时 needApproval=false）。
        return handleWriteLocalTextFile(args, sessionId);
      default: {
        const mcp = parseMcpToolName(toolName);
        if (mcp) {
          try {
            const result = await this.mcp.call(sessionId, mcp.serverName, mcp.toolName, args);
            return { result };
          } catch (e) {
            return { error: e instanceof Error ? e.message : String(e) };
          }
        }
        return { error: `Unknown tool: ${toolName}` };
      }
    }
  }

  /**
   * 复用 shell 会话与 write_stdin 都会把新文本交给同一个 bash，因此每次动作都必须重新过策略：
   * 首次批准不得解锁后续命令（对齐 desktop ensureShellApproval）。
   */
  private async runShell(
    args: Record<string, unknown>,
    sessionId: number,
    workspace: string,
    req: ApprovalRequest,
    requestId: string,
  ): Promise<Record<string, unknown>> {
    if (!this.shell) this.shell = createCliShellRuntime();
    return this.shell.handle(args, {
      conversationId: sessionId,
      workspace,
      needApproval: true,
      approve: (description) => this.approveShellText(req, description, sessionId, requestId),
      // 会话 shell 环境包（技术方案 2026-12-04）：与 CLOUD shell 同注入面，
      // shell 运行时在每条命令前整包 export（MAO_TOKEN / ECP_TOKEN / 三级变量等）。
      shellEnv: this.shellEnvBySession.get(sessionId) ?? null,
    });
  }

  private async approveShellText(
    req: ApprovalRequest,
    description: string,
    sessionId: number,
    requestId: string,
  ): Promise<boolean> {
    const stepReq: ApprovalRequest = {
      ...req,
      args: { ...req.args, command: description },
      description,
    };
    const decision = evaluateApproval(stepReq, this.opts.policy);
    if (decision.action === 'allow') {
      await this.opts.ws.sendReliable({ type: 'tool_approval', sessionId, requestId });
      return true;
    }
    if (decision.action === 'deny') {
      process.stderr.write(`${decision.reason}\n`);
      if (decision.exitApproval) this.opts.onApprovalDenied?.();
      await this.opts.ws.sendReliable({ type: 'tool_approval', sessionId, requestId });
      return false;
    }
    if (decision.action === 'await-remote') {
      const waited = await this.awaitRemoteApproval(sessionId, requestId, decision.timeoutMs);
      if (!waited.allowed) throw new ToolOutcomeSent();
      return true;
    }
    const choice = await this.ask(stepReq, decision.reason);
    const finalChoice = await this.finalizeApproval(sessionId, requestId, choice);
    if (finalChoice === 'always') recordAlwaysAllow(this.opts.policy, stepReq);
    if (finalChoice === 'deny') {
      this.opts.onApprovalDenied?.();
      return false;
    }
    return true;
  }

  private async onSkillSync(sessionId: number, d: Record<string, unknown>): Promise<void> {
    // syncId 必须回带：后端 handleSkillSyncDone 只认与 pending 相同的 syncId，缺失会走 60s 超时并判会话失败。
    const syncId = typeof d.syncId === 'string' ? d.syncId : null;
    const syncUrl = String(d.syncUrl ?? '');
    try {
      await syncSkills({
        sessionId,
        syncUrl,
        removed: d.removed,
        baseUrl: this.opts.baseUrl,
        token: await this.opts.getToken(),
      });
      // 执行端技能目录随同步结果上报：服务端据此拼提示词里的 SKILL.md 路径（CLI 不走桌面的 hostKey 布局）。
      await this.opts.ws.sendReliable({
        type: 'skill_sync_done',
        sessionId,
        syncId,
        success: true,
        localSkillsDir: formatRuntimeDisplay(sessionId, 'skills'),
      });
    } catch (e) {
      await this.opts.ws.sendReliable({
        type: 'skill_sync_done',
        sessionId,
        syncId,
        success: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  private async onMcpSync(sessionId: number, d: Record<string, unknown>): Promise<void> {
    const syncId = typeof d.syncId === 'string' ? d.syncId : null;
    const servers = (Array.isArray(d.servers) ? d.servers : []) as McpServerSpec[];
    let workspace: string;
    try {
      workspace = this.resolveWorkspace(d.workspace);
    } catch {
      // 信任根外不回包（handleEvent 已提前返回；这里再挡一层，避免以后调用点漏判）。
      return;
    }
    const reports = await this.mcp.sync(sessionId, servers, {
      approveSpawn: (server) => this.approveMcpSpawn(server, workspace, sessionId, syncId),
    });
    await this.opts.ws.sendReliable({
      type: 'mcp_tools_report',
      sessionId,
      syncId,
      servers: reports,
    });
  }

  /** stdio MCP 会执行服务端指定的可执行文件，按变更类操作走同一套审批策略。 */
  private async approveMcpSpawn(
    server: McpServerSpec,
    workspace: string,
    sessionId: number,
    syncId: string | null,
  ): Promise<{ allowed: boolean; reason: string }> {
    const commandLine = [server.command ?? '', ...(Array.isArray(server.args) ? server.args.map(String) : [])].join(' ').trim();
    const req: ApprovalRequest = {
      toolName: `mcp__${server.name}`,
      args: { command: commandLine },
      workspace,
      needApproval: true,
      dangerReason: `启动 MCP 本地进程：${commandLine}`,
      description: commandLine,
    };
    const decision = evaluateApproval(req, this.opts.policy);
    if (decision.action === 'allow') return { allowed: true, reason: decision.reason };
    if (decision.action === 'deny') {
      if (decision.exitApproval) this.opts.onApprovalDenied?.();
      return { allowed: false, reason: decision.reason };
    }
    if (decision.action === 'await-remote') {
      const requestId = mcpSpawnApprovalId(sessionId, syncId, server.name);
      this.approvalSessions.set(requestId, sessionId);
      try {
        // 同步没有服务端 pending，不能补发 tool_approval（没有可认领的审批，补发也变不成投票卡）。
        const waited = await this.awaitRemoteApproval(sessionId, requestId, decision.timeoutMs, false);
        return { allowed: waited.allowed, reason: waited.reason };
      } finally {
        this.approvalSessions.delete(requestId);
      }
    }
    if (!this.opts.askApproval && !canPrompt(this.opts.policy)) {
      return { allowed: false, reason: '需要审批但当前无法交互提问，已拒绝启动 MCP 进程' };
    }
    const choice = await this.ask(req, decision.reason);
    if (choice === 'always') recordAlwaysAllow(this.opts.policy, req);
    if (choice === 'deny') {
      this.opts.onApprovalDenied?.();
      return { allowed: false, reason: '用户拒绝启动该 MCP 进程' };
    }
    return { allowed: true, reason: '用户批准' };
  }

  private async failTool(sessionId: number, requestId: string, error: string): Promise<void> {
    await this.opts.ws.sendReliable({ type: 'tool_error', sessionId, requestId, error });
  }

  /**
   * 文件代理请求（技术方案 2026-11-18 §4.2-3）：信任收窄后交给 file-ops 模块执行并回帧。
   * 只读 op，无审批弹窗（与桌面一致）；requestId 缺失直接忽略（与 onToolExecute 同款）。
   */
  private async onFileOpRequest(sessionId: number, d: Record<string, unknown>): Promise<void> {
    const requestId = typeof d.requestId === 'string' ? d.requestId : '';
    if (!requestId) return;
    const params = d.params != null && typeof d.params === 'object' && !Array.isArray(d.params)
      ? d.params as Record<string, unknown>
      : {};
    const op = typeof d.op === 'string' ? d.op : '';
    // 浏览器端附件中继（技术方案 2026-12-29 §4.2.2）：该 op 不使用 workspace，信任边界由设备端
    // 固定 ~/.mao/attachments 落点 + sanitize + hostKey/sessionId 校验按构造保证，跳过 resolveWorkspace。
    let workspace = '';
    if (op !== 'attachment_upload') {
      try {
        workspace = this.resolveWorkspace(d.workspace);
      } catch (e) {
        await this.failFileOp(sessionId, requestId, e instanceof Error ? e.message : String(e));
        return;
      }
    }
    const frame = await executeFileOp(
      sessionId,
      { requestId, op: op as never, params, workspace },
      { apiBase: this.opts.baseUrl },
    );
    const sent = await this.opts.ws.sendReliable(frame, { raw: true });
    if (!sent) {
      console.error(`Failed to send file_op_result session=${sessionId} requestId=${requestId}`);
    }
  }

  private async failFileOp(sessionId: number, requestId: string, error: string): Promise<void> {
    await this.opts.ws.sendReliable({ type: 'file_op_result', sessionId, requestId, ok: false, error }, { raw: true });
  }

  /**
   * 等一条 approved 为布尔的回声。`approved: null` 不当作决策。
   * 「总是允许」只放行这一次，不写入进程级 alwaysAllow（daemon 上那张表跨会话）。
   */
  private async awaitRemoteApproval(
    sessionId: number,
    requestId: string,
    timeoutMs: number,
    reportToolError = true,
  ): Promise<{ allowed: boolean; reason: string }> {
    const result = await this.waitForRemoteDecision(requestId, timeoutMs);
    if (result.kind === 'choice' && result.choice !== 'deny') {
      return { allowed: true, reason: result.choice === 'always' ? '远端选择总是允许（仅本次）' : '远端已批准' };
    }
    const reason = result.kind === 'timeout'
      ? formatRemoteTimeout(timeoutMs)
      : result.kind === 'disconnected'
        ? '等待远端审批时连接已断开'
        : '用户拒绝执行该工具';
    if (reportToolError) {
      await this.failTool(sessionId, requestId, reason);
      if (!this.closed) this.opts.onApprovalDenied?.();
    }
    return { allowed: false, reason };
  }

  private waitForRemoteDecision(requestId: string, timeoutMs: number): Promise<RemoteWaitResult> {
    const early = this.takeRemoteChoice(requestId);
    if (early != null) {
      this.markApprovalDecided(requestId);
      return Promise.resolve({ kind: 'choice', choice: early });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.remoteWaiters.has(requestId)) return;
        this.remoteWaiters.delete(requestId);
        resolve({ kind: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
      this.remoteWaiters.set(requestId, { resolve, timer });
    });
  }
}

function formatRemoteTimeout(timeoutMs: number): string {
  if (timeoutMs >= 1000 && timeoutMs % 1000 === 0) {
    return `等待远端审批超时（${timeoutMs / 1000} 秒内无人投票）`;
  }
  if (timeoutMs >= 1000) {
    return `等待远端审批超时（${Math.round(timeoutMs / 1000)} 秒内无人投票）`;
  }
  return `等待远端审批超时（${timeoutMs} 毫秒内无人投票）`;
}
