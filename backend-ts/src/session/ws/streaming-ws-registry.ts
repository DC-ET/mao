import type { SubagentResultWakeupTrigger, WsClientType } from '@mao/contracts';

import type { WsEvent } from './ws-event.js';

import { wsEvent } from './ws-event.js';

export interface WsSocket {
  id: string;
  readyState: number;
  /** Buffer 形态供直播二进制帧直发（方案 2026-11-28 §6.2），ws 库原生支持 */
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  /** 协议层 ping（ws 库原生）：/ws/stream 空闲看护周期保活（ws-idle-watch.ts）。
   *  可选——测试桩/非 ws 载体没有该能力，看护侧 ping?.() 容错。 */
  ping?: () => void;
}

/**
 * LOCAL 执行端设备信息：由 electron / cli 在 WS auth 帧自报；缺省或非法视为旧客户端，
 * 不进入设备索引（其 LOCAL 会话保持用户级广播回退）。
 */
export interface WsDeviceInfo {
  id: string;
  name: string;
  platform: string;
}

export const WS_OPEN = 1;

/** 能作为 LOCAL 模式本机执行端的 WS client 类型。 */
export const LOCAL_CAPABLE_CLIENTS = new Set(['electron', 'cli']);

export interface WsDeliveryResult {
  targetCount: number;
  successCount: number;
  failureCount: number;
}

/**
 * 文件代理请求投递结果（技术方案 2026-11-17 D11 / 2026-11-18 分层改造）：四态。
 * delivered 携带实际接收连接（断线清理按「请求 → 下发连接」精确失败）；
 * cliOnly = 仅剩旧版 CLI（未声明能力，升级提示）；noCapable = 连接都在且均显式声明
 * 但无 file_op（版本过旧提示）；offline = 设备无任何可写连接。git_op 档的 cliOnly 含义是
 * 「该设备无 electron 连接、仅有 CLI 连接」（含已声明 file_op 的现行 CLI，技术方案 2026-12-30 §4.3.3）。
 * 新版 CLI（mao-agent）亦可声明 git_op（2026-12-30 CLI 执行端方案）：命中时 electron 优先、其次 CLI；
 * 此时 cliOnly 仅代表未声明 git_op 的旧 CLI / 旧端。
 */
export type FileCapableDelivery =
  | { status: 'delivered'; socket: WsSocket }
  | { status: 'offline' }
  | { status: 'cliOnly' }
  | { status: 'noCapable' };

export function delivered(result: WsDeliveryResult): boolean {
  return result.successCount > 0;
}

export interface WsAuthMetadata {
  userId: number;
  authSource?: string;
  expiresAt: number;
}

/** 单条在线连接的只读快照（管理后台在线设备页用，技术方案 2026-11-10）。 */
export interface WsConnectionSnapshot {
  wsSessionId: string;
  userId: number;
  clientType: WsClientType;
  /** 连接建立（最近一次 auth 成功 register）时间，epoch ms；同 socket 重复 register 以最后一次为准。 */
  connectedAt: number;
  /** 认证到期时间，epoch ms；company_sso 有值，本地登录为 null。 */
  authExpiresAt: number | null;
  authSource: string | null;
  /** 连接自报的客户端版本；缺省或非法为 null（旧客户端不带该字段）。 */
  clientVersion: string | null;
  /** 连接自报设备信息，仅 electron / cli 携带；android / browser / embed 为 null。 */
  device: WsDeviceInfo | null;
}

interface ConnectionAuth {
  metadata: WsAuthMetadata;
  timer: ReturnType<typeof setTimeout> | null;
  refreshes: Map<string, number>;
}

type SendTarget = 'ALL' | 'LOCAL_ONLY' | 'CLIENT_TYPES';

interface OutboundItem {
  userId: number;
  event: WsEvent | null;
  rawJson: string | null;
  /** 直播二进制帧直发载荷（方案 2026-11-28 §6.2）：非空时跳过 stringify 原样 send */
  rawBinary?: Buffer | null;
  target: SendTarget;
  /** target=CLIENT_TYPES 时生效：只投这些 clientType 的连接（如浏览器直播帧排除安卓省带宽）。 */
  clientTypes?: ReadonlySet<string>;
  /**
   * 直播帧投递（方案 2026-11-28 §6.2）：同一逻辑帧的 2 个 item（meta 事件 + 二进制帧）
   * 在 handler 内相邻入队，flush FIFO 保序 → 客户端 meta→binary 相邻。
   */
  resultFuture: { resolve: (r: WsDeliveryResult) => void } | null;
}

/**
 * 关键帧类型：终态、错误与工具结果。队列满时增量帧（content_delta / thinking_delta 等）可丢，
 * 这些帧一旦丢失，客户端等待方（pendingCallbacks / activeExecutionIds / 执行态）会永久悬挂，
 * 因此必须与普通帧分队列存放，不受普通队列容量限制。
 */
const CRITICAL_EVENT_TYPES = new Set([
  'session_status',
  // 决定后台恢复操作和输入区忙闲，不能在普通增量队列满时丢掉最终空闲快照。
  'session_dispatch_updated',
  'message_end',
  'message_start',
  'error',
  'cancelled',
  'tool_call_result',
  'ask_user_questions',
  'ask_user_questions_cancelled',
  'queue_updated',
  // 飞书入站排队队列变化（web 面板可见性）：与 queue_updated 同量级，丢失会让面板停在旧状态。
  'inbound_queue_updated',
  'queue_message_consumed',
  'session_already_running',
  // 多端审批（技术方案 2026-11-06）：卡片入场 / 撤卡与执行端放行信号。丢帧会让各端卡片
  // 或执行端 IPC / TUI 等待悬挂到超时，与 ask_user_questions 同级走关键队列。
  'tool_approval_request',
  'tool_approval_resolved',
  // 任务面板偏好（分组头像 / 别名 / 折叠）变更：CLI、别端或飞书写入后，已打开的面板
  // 靠这一帧触发重拉；丢失会让工作区头像停在旧图直到手动刷新，且没有其他补救入口。
  // 事件频率极低（人工改头像/别名时才写），不挤占关键通道。
  'task_panel_updated',
  // 共享工作区改名 / 换头像：名称与头像归工作区所有、成员共用一份，丢帧会让其他成员
  // 一直停在旧名字旧头像直到下次刷新，且没有其他补救入口。人工操作才触发，不挤占关键通道。
  'shared_workspace_updated',
  // 后台子代理完成通知：丢失后客户端只能等下次 REST 重拉（刷新/切会话）才补上卡片，
  // 用户盯屏期间完全看不到通知。事件量与任务面板偏好帧同量级。
  'assistant_message_saved',
  // LOCAL 执行端上下线（技术方案 2026-11-05 §4.1-7 的实时化）：丢失后其他端的
  // 「在 xxx 上执行」横幅 / 发送前拦截会停在陈旧在线态，直到下次刷新才纠正。
  // 设备连接变更低频，不挤占关键通道。
  'device_status',
  // 浏览器直播窗态（方案 2026-11-20 v2）：started/stopped 丢失会让画中画窗卡在
  // 弹出/收起态直到下一帧或刷新；事件低频（每会话至多一次），走关键队列。
  // browser_frame 有意不在列：帧可丢，普通队列满时优先保会话流。
  'browser_live_started',
  'browser_live_stopped',
]);

function isCriticalItem(item: OutboundItem): boolean {
  return item.event != null && CRITICAL_EVENT_TYPES.has(item.event.type);
}

export class StreamingWsRegistry {
  /** 增量帧队列：容量有限，满则可丢弃（丢一帧文本不影响执行态收敛）。 */
  private readonly outboundQueue: OutboundItem[] = [];
  /** 关键帧队列：不受 capacity 限制，满时优先保证这些帧送达。 */
  private readonly criticalQueue: OutboundItem[] = [];
  private readonly capacity: number;
  private running = true;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly connectionAuth = new Map<string, ConnectionAuth>();
  private readonly closedConnections = new WeakSet<WsSocket>();
  private readonly userSessions = new Map<number, Set<WsSocket>>();
  private readonly sessionToUser = new Map<string, number>();
  private readonly sessionToClientType = new Map<string, string>();
  private readonly userSubscriptions = new Map<number, Set<number>>();
  private readonly sessionSubscribers = new Map<number, Set<number>>();
  private readonly activeToolCalls = new Map<number, Map<string, Record<string, unknown>>>();
  /** 当前处于思考阶段（thinking_start ~ thinking_end）的会话，重连快照恢复用。 */
  private readonly thinkingSessions = new Set<number>();
  /** 会话当前在途执行的 executionId：订阅快照据此把新 executionId 告知重连客户端（含崩溃恢复、通道入站等不经 WS handler 提交的执行）。 */
  private readonly sessionExecutions = new Map<number, string>();
  /**
   * 唤醒 run 的实时触发来源（方案 2026-12-26 §3.2，2026-12-27 三轮修订）：按 executionId 归属。
   * RUNNING 广播时写入；终态/release/执行切换时按归属清理；订阅快照在活动相位且 executionId
   * 匹配时带回，使刷新/重连/审批恢复后分隔条不丢。trigger 只在唤醒 run 期间存活，不持久化于此。
   */
  private readonly sessionWakeupTriggers = new Map<number, { executionId: string; trigger: SubagentResultWakeupTrigger }>();
  /** socket.id → 连接自报的设备信息（仅 LOCAL capable 客户端且字段合法时登记）。 */
  private readonly connectionDevice = new Map<string, WsDeviceInfo>();
  /** socket.id → 连接建立时间（register 时刷新）：在线设备页展示连接时长用。 */
  private readonly connectionConnectedAt = new Map<string, number>();
  /** socket.id → 客户端自报版本（auth 帧 clientVersion，在线设备页展示）。 */
  private readonly connectionClientVersion = new Map<string, string>();
  /** userId → deviceId → 当前执行连接（同设备覆盖为最新一条，避免多窗口/多实例重复执行）。 */
  private readonly deviceExecutors = new Map<number, Map<string, WsSocket>>();
  /** agent sessionId → 绑定的 embed 连接（页面执行端）。每个会话只绑定一个页面连接。 */
  private readonly embedSessionBindings = new Map<number, WsSocket>();
  /** embed 连接 → 该连接绑定的 agent sessionId 集合（断线清理用）。 */
  private readonly embedConnectionSessions = new Map<string, Set<number>>();
  /** 连接级页面操作能力声明：socket.id → pageEnabled（auth 首帧定格，缺省 true）。 */
  private readonly sessionPageEnabled = new Map<string, boolean>();
  /** 连接级客户端能力声明（auth 帧 capabilities，技术方案 2026-11-18）：socket.id → 能力名集合（缺省空集 = 旧客户端未声明）。 */
  private readonly connectionCapabilities = new Map<string, Set<string>>();
  /** 连接级直播观看意图能力（auth 帧 watchIntent，按需推流方案 §4.1）：缺省 false = 旧客户端 =
   * 恒视为观看（legacy 在场恒推恒不挂起，混连保守正确）。 */
  private readonly connectionWatchIntent = new Map<string, boolean>();
  /** 连接级执行端审批策略自述（auth 帧 approvalPolicy，2026-12-30）：只存 'yolo'，缺省不存。 */
  private readonly connectionApprovalPolicy = new Map<string, string>();

  constructor(outboundQueueCapacity = 10000) {
    this.capacity = outboundQueueCapacity;
    this.scheduleDrain();
  }

  shutdown(): void {
    this.running = false;
    for (const auth of this.connectionAuth.values()) {
      if (auth.timer) clearTimeout(auth.timer);
    }
    this.connectionAuth.clear();
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = null;
    }
    // 停机时仍在队列里的关键帧必须给等待方一个确定结果，否则 sendWithResult 的
    // resultFuture 永不 resolve，调用方的通知抑制/状态回写会被永久挂起。
    for (const item of [...this.criticalQueue, ...this.outboundQueue]) {
      if (item.resultFuture) {
        item.resultFuture.resolve({ targetCount: 0, successCount: 0, failureCount: 0 });
      }
    }
    this.criticalQueue.length = 0;
    this.outboundQueue.length = 0;
  }

  getOutboundQueueSize(): number {
    return this.outboundQueue.length + this.criticalQueue.length;
  }

  register(
    session: WsSocket,
    userId: number,
    clientType: string | null | undefined,
    metadata?: WsAuthMetadata,
    pageEnabled = true,
    device?: WsDeviceInfo | null,
    capabilities?: ReadonlySet<string>,
    clientVersion?: string | null,
    watchIntent = false,
    approvalPolicy?: string | null,
  ): void {
    if (this.closedConnections.has(session)) return;
    // 同一 socket 重复 auth / 重连注册：先释放旧设备映射，避免旧 deviceId 指向已失效连接
    this.releaseDevice(session);
    const previous = this.connectionAuth.get(session.id);
    if (previous?.timer) clearTimeout(previous.timer);
    this.connectionAuth.delete(session.id);
    if (metadata) {
      const auth: ConnectionAuth = { metadata: { ...metadata }, timer: null, refreshes: new Map() };
      this.connectionAuth.set(session.id, auth);
      this.scheduleAuthExpiry(session, auth);
    }
    this.sessionToUser.set(session.id, userId);
    const normalizedClientType = this.normalizeClientType(clientType);
    this.sessionToClientType.set(session.id, normalizedClientType);
    this.sessionPageEnabled.set(session.id, pageEnabled);
    this.connectionCapabilities.set(session.id, capabilities ? new Set(capabilities) : new Set());
    this.connectionWatchIntent.set(session.id, watchIntent);
    if (approvalPolicy) this.connectionApprovalPolicy.set(session.id, approvalPolicy);
    else this.connectionApprovalPolicy.delete(session.id);
    this.connectionConnectedAt.set(session.id, Date.now());
    if (clientVersion) this.connectionClientVersion.set(session.id, clientVersion);
    else this.connectionClientVersion.delete(session.id);
    let set = this.userSessions.get(userId);
    if (!set) {
      set = new Set();
      this.userSessions.set(userId, set);
    }
    set.add(session);
    // 只有本地执行端（electron / cli）的设备身份参与定向；browser / android / embed 不登记
    if (device?.id && LOCAL_CAPABLE_CLIENTS.has(normalizedClientType)) {
      this.connectionDevice.set(session.id, { ...device });
      let executors = this.deviceExecutors.get(userId);
      if (!executors) {
        executors = new Map();
        this.deviceExecutors.set(userId, executors);
      }
      // 同 deviceId 覆盖为最新连接：同机多窗口 / 快速重连时只保留一个执行连接
      executors.set(device.id, session);
    }
    console.info(`WS stream registered: userId=${userId}, wsSessionId=${session.id}, clientType=${normalizedClientType}, clientVersion=${clientVersion || '-'}, pageEnabled=${pageEnabled}, deviceId=${device?.id ?? '-'}`);
  }

  unregister(session: WsSocket): void {
    this.closedConnections.add(session);
    const auth = this.connectionAuth.get(session.id);
    if (auth?.timer) clearTimeout(auth.timer);
    this.connectionAuth.delete(session.id);
    this.sessionPageEnabled.delete(session.id);
    this.connectionCapabilities.delete(session.id);
    this.connectionWatchIntent.delete(session.id);
    this.connectionApprovalPolicy.delete(session.id);
    this.connectionConnectedAt.delete(session.id);
    this.connectionClientVersion.delete(session.id);
    this.releaseEmbedConnection(session);
    this.releaseDevice(session);
    const userId = this.sessionToUser.get(session.id);
    this.sessionToUser.delete(session.id);
    this.sessionToClientType.delete(session.id);
    if (userId != null) {
      const sessions = this.userSessions.get(userId);
      if (sessions) {
        sessions.delete(session);
        if (sessions.size === 0) {
          this.userSessions.delete(userId);
          this.userSubscriptions.delete(userId);
        }
      }
    }
  }

  /**
   * 释放连接上的设备映射：仅当该设备当前执行连接正是本 socket 时才处理，
   * 避免同一设备的旧连接（被新连接覆盖后）断开时误删新连接。
   * 执行连接断开时回落同设备的其它存活连接（同机多窗口 / 多个 CLI 进程）——
   * 否则仍存活的那条不再收到定向投递，设备被整体误判离线。
   */
  private releaseDevice(session: WsSocket): void {
    const device = this.connectionDevice.get(session.id);
    if (!device) return;
    this.connectionDevice.delete(session.id);
    const userId = this.sessionToUser.get(session.id);
    if (userId == null) return;
    const executors = this.deviceExecutors.get(userId);
    if (!executors) return;
    if (executors.get(device.id) !== session) return;
    const fallback = [...(this.userSessions.get(userId) ?? [])].find((candidate) =>
      candidate !== session
      && this.connectionDevice.get(candidate.id)?.id === device.id
      && candidate.readyState === WS_OPEN
      && this.isConnectionAuthorized(candidate),
    );
    if (fallback != null) {
      executors.set(device.id, fallback);
      return;
    }
    executors.delete(device.id);
    if (executors.size === 0) this.deviceExecutors.delete(userId);
  }

  /** 收发入口均检查墙上时间，不依赖到期回调获得调度。 */
  isConnectionAuthorized(session: WsSocket): boolean {
    if (this.closedConnections.has(session)) return false;
    const auth = this.connectionAuth.get(session.id);
    if (auth?.metadata.authSource === 'company_sso' && auth.metadata.expiresAt <= Date.now()) {
      this.closeConnection(session, 'Authentication expired');
      return false;
    }
    return true;
  }

  closeConnection(session: WsSocket, reason: string): void {
    if (this.closedConnections.has(session)) return;
    this.closedConnections.add(session);
    const auth = this.connectionAuth.get(session.id);
    if (auth?.timer) clearTimeout(auth.timer);
    this.connectionAuth.delete(session.id);
    session.close(1003, reason);
  }

  getRefreshResult(session: WsSocket, requestId: string): number | undefined {
    return this.connectionAuth.get(session.id)?.refreshes.get(requestId);
  }

  /** 调用方提供已验证元数据；同步完成校验、替换及计时器更新。 */
  refreshAuthentication(session: WsSocket, requestId: string, metadata: WsAuthMetadata): boolean {
    if (!this.isConnectionAuthorized(session)) return false;
    const auth = this.connectionAuth.get(session.id);
    if (!auth || metadata.userId !== auth.metadata.userId
      || metadata.authSource !== auth.metadata.authSource || metadata.expiresAt <= Date.now()) return false;
    if (auth.refreshes.has(requestId)) return true;
    auth.metadata = { ...metadata };
    auth.refreshes.set(requestId, metadata.expiresAt);
    this.scheduleAuthExpiry(session, auth);
    return true;
  }

  /** 认证确认只属于当前连接，不能广播到同一用户的其他客户端。 */
  sendToConnection(session: WsSocket, frame: unknown): void {
    if (this.isConnectionAuthorized(session) && session.readyState === WS_OPEN) {
      session.send(JSON.stringify(frame));
    }
  }

  private scheduleAuthExpiry(session: WsSocket, auth: ConnectionAuth): void {
    if (auth.timer) clearTimeout(auth.timer);
    auth.timer = null;
    if (auth.metadata.authSource !== 'company_sso') return;
    auth.timer = setTimeout(() => {
      auth.timer = null;
      if (this.isConnectionAuthorized(session)) this.scheduleAuthExpiry(session, auth);
    }, Math.max(0, Math.min(auth.metadata.expiresAt - Date.now(), 2_147_483_647)));
    auth.timer.unref?.();
  }

  subscribe(userId: number, sessionId: number): void {
    let set = this.userSubscriptions.get(userId);
    if (!set) {
      set = new Set();
      this.userSubscriptions.set(userId, set);
    }
    set.add(sessionId);
    let users = this.sessionSubscribers.get(sessionId);
    if (!users) {
      users = new Set();
      this.sessionSubscribers.set(sessionId, users);
    }
    users.add(userId);
  }

  unsubscribe(userId: number, sessionId: number): void {
    this.userSubscriptions.get(userId)?.delete(sessionId);
    const users = this.sessionSubscribers.get(sessionId);
    users?.delete(userId);
    if (users != null && users.size === 0) this.sessionSubscribers.delete(sessionId);
  }

  listSessionSubscribers(sessionId: number): number[] {
    return [...(this.sessionSubscribers.get(sessionId) ?? [])];
  }

  sendToSessionAudience(sessionId: number, fallbackUserId: number, event: WsEvent, fanout: boolean): void {
    if (!fanout) {
      this.send(fallbackUserId, event);
      return;
    }
    const subscribers = this.listSessionSubscribers(sessionId);
    const targets = subscribers.length > 0 ? subscribers : [fallbackUserId];
    for (const uid of new Set(targets)) this.send(uid, event);
  }

  async sendToSessionAudienceWithResult(
    sessionId: number,
    fallbackUserId: number,
    event: WsEvent,
    fanout: boolean,
  ): Promise<WsDeliveryResult> {
    if (!fanout) return this.sendWithResult(fallbackUserId, event);
    const subscribers = this.listSessionSubscribers(sessionId);
    const targets = subscribers.length > 0 ? [...new Set(subscribers)] : [fallbackUserId];
    let targetCount = 0;
    let successCount = 0;
    let failureCount = 0;
    for (const uid of targets) {
      const result = await this.sendWithResult(uid, event);
      targetCount += result.targetCount;
      successCount += result.successCount;
      failureCount += result.failureCount;
    }
    return { targetCount, successCount, failureCount };
  }

  isSubscribed(userId: number, sessionId: number): boolean {
    return this.userSubscriptions.get(userId)?.has(sessionId) ?? false;
  }

  trackActiveToolCall(sessionId: number, executionId: string, toolCallId: string, toolName: string, args: string): void {
    if (!toolCallId) return;
    let calls = this.activeToolCalls.get(sessionId);
    if (!calls) {
      calls = new Map();
      this.activeToolCalls.set(sessionId, calls);
    }
    // started_at 只认首次 sighting：参数增量到达时 onToolCallStart 会对同一 id 再次进来，
    // 不能重置起表——订阅重放据此算「已耗时」，刷新/重连后前端计时才接得上真正的开始时刻
    const startedAt = calls.get(toolCallId)?.started_at ?? Date.now();
    calls.set(toolCallId, {
      tool_call_id: toolCallId,
      tool_name: toolName,
      arguments: args,
      executionId,
      started_at: startedAt,
    });
  }

  updateActiveToolCallArguments(sessionId: number, toolCallId: string, args: string): void {
    const call = this.activeToolCalls.get(sessionId)?.get(toolCallId);
    if (call) call.arguments = args;
  }

  completeActiveToolCall(sessionId: number, toolCallId: string): void {
    const calls = this.activeToolCalls.get(sessionId);
    if (!calls) return;
    calls.delete(toolCallId);
    if (calls.size === 0) this.activeToolCalls.delete(sessionId);
  }

  getActiveToolCalls(sessionId: number): Array<Record<string, unknown>> {
    return [...(this.activeToolCalls.get(sessionId)?.values() ?? [])].map((call) => ({ ...call }));
  }

  clearActiveToolCalls(sessionId: number): void {
    this.activeToolCalls.delete(sessionId);
  }

  /** 会话当前是否处于模型思考阶段（thinking_start / thinking_end 之间），供断线重连快照恢复。 */
  isSessionThinking(sessionId: number): boolean {
    return this.thinkingSessions.has(sessionId);
  }

  setSessionThinking(sessionId: number, thinking: boolean): void {
    if (thinking) this.thinkingSessions.add(sessionId);
    else this.thinkingSessions.delete(sessionId);
  }

  /** 执行启动时登记当前 executionId（WsStreamingEventListener 构造时调用）。 */
  setSessionExecution(sessionId: number, executionId: string): void {
    if (executionId === '') return;
    const previous = this.sessionExecutions.get(sessionId);
    // 新执行接管（executionId 切换）：丢弃归属上一执行的唤醒 trigger，避免旧分隔条残留到新执行。
    // 仅清归属仍是旧 id 的记录；新 trigger 在本次 set 之后才写入，不会被误删。
    if (previous && previous !== executionId) {
      this.clearSessionWakeupTrigger(sessionId, previous);
    }
    this.sessionExecutions.set(sessionId, executionId);
  }

  getSessionExecution(sessionId: number): string | undefined {
    return this.sessionExecutions.get(sessionId);
  }

  /** 执行终态时清除，避免订阅快照回放已结束执行的 executionId。 */
  clearSessionExecution(sessionId: number): void {
    // 先按当前 executionId 清对应唤醒 trigger，避免陈旧清理误删已接管的新执行 trigger。
    const currentId = this.sessionExecutions.get(sessionId);
    if (currentId) this.clearSessionWakeupTrigger(sessionId, currentId);
    this.sessionExecutions.delete(sessionId);
  }

  /** 写入/覆盖会话唤醒 trigger，并绑定归属 executionId（RUNNING 广播时）。 */
  setSessionWakeupTrigger(sessionId: number, executionId: string, trigger: SubagentResultWakeupTrigger): void {
    if (executionId === '') return;
    this.sessionWakeupTriggers.set(sessionId, { executionId, trigger });
  }

  /** 读取唤醒 trigger 记录（含归属 id）；无记录返回 undefined。 */
  getSessionWakeupTrigger(sessionId: number): { executionId: string; trigger: SubagentResultWakeupTrigger } | undefined {
    return this.sessionWakeupTriggers.get(sessionId);
  }

  /**
   * 清除唤醒 trigger。带 executionId 时仅当记录归属匹配才删（陈旧 release/清理不误删新执行）；
   * 不带 executionId 时无条件删除该会话记录（终态/会话删除）。
   */
  clearSessionWakeupTrigger(sessionId: number, executionId?: string): void {
    if (executionId === undefined) {
      this.sessionWakeupTriggers.delete(sessionId);
      return;
    }
    const record = this.sessionWakeupTriggers.get(sessionId);
    if (record && record.executionId === executionId) {
      this.sessionWakeupTriggers.delete(sessionId);
    }
  }

  send(userId: number, event: WsEvent): void {
    this.enqueue(userId, event, 'ALL');
  }

  sendWithResult(userId: number, event: WsEvent): Promise<WsDeliveryResult> {
    return new Promise((resolve) => {
      // 已跟踪（等待 resultFuture）的事件一律走关键队列：等待方必须拿到确定结果，
      // 不能因普通队列满而被静默丢弃成「假成功」。
      this.enqueueItem({ userId, event, rawJson: null, target: 'ALL', resultFuture: { resolve } });
    });
  }

  /**
   * 用户级广播到所有本地执行连接（同步直发，不走增量队列，返回投递结果）。
   *
   * 用途与 sendToDeviceFamily 同类：技能 / MCP 同步这类「必须有人响应」的帧——
   * 走异步增量队列会吞掉 send 异常（假成功），让等待方空等到超时；
   * 同步直发才能像定向路径一样用 successCount 判空立即失败。
   */
  sendToLocalClients(userId: number, event: WsEvent): WsDeliveryResult {
    const result: WsDeliveryResult = { targetCount: 0, successCount: 0, failureCount: 0 };
    let json: string;
    try {
      json = JSON.stringify(event);
    } catch {
      return result;
    }
    for (const session of this.userSessions.get(userId) ?? []) {
      if (session.readyState !== WS_OPEN) continue;
      if (!this.isConnectionAuthorized(session)) continue;
      if (!LOCAL_CAPABLE_CLIENTS.has(this.sessionToClientType.get(session.id) ?? '')) continue;
      result.targetCount++;
      try {
        session.send(json);
        result.successCount++;
      } catch {
        result.failureCount++;
      }
    }
    return result;
  }

  /**
   * 定向投递到声明了指定 clientType 的连接（普通队列，可丢）。
   * 浏览器直播帧用：只发给 electron / browser，安卓（带宽敏感、无观看 UI）不收。
   */
  sendToClientTypes(userId: number, event: WsEvent, clientTypes: ReadonlySet<string>): void {
    this.enqueue(userId, event, 'CLIENT_TYPES', clientTypes);
  }

  /**
   * 同一台机器上的所有本地执行连接（同步直发，不走增量队列）。
   *
   * 用途：技能 / MCP 同步这类「必须有人响应」的帧。设备身份统一后（桌面端与 mao-agent
   * 共用 `~/.mao/agent-cli/device.json`），同机两端是同一个 deviceId，但它们是两条独立
   * WS 连接——mao-agent 退出后它的连接可能仍在（半死状态：活着但 `LocalExecutor` 没有
   * 该会话上下文，收到请求也不回报）。只按 `deviceExecutors` 里那一条投递就会空等到超时，
   * 因此这里把同 deviceId 的存活连接全部纳入，桌面端可直接接手。
   *
   * 只覆盖同一个 deviceId：另一台机器（Mac + Windows 各开一个桌面端）不会收到，
   * 也就不会在本地落一份用不了的技能副本、或抢先回报让服务端误判同步完成。
   */
  sendToDeviceFamily(userId: number, deviceId: string, event: WsEvent): WsDeliveryResult {
    const result: WsDeliveryResult = { targetCount: 0, successCount: 0, failureCount: 0 };
    let json: string;
    try {
      json = JSON.stringify(event);
    } catch {
      return result;
    }
    const delivered = new Set<WsSocket>();
    for (const session of this.userSessions.get(userId) ?? []) {
      if (session.readyState !== WS_OPEN) continue;
      if (!this.isConnectionAuthorized(session)) continue;
      if (this.connectionDevice.get(session.id)?.id !== deviceId) continue;
      if (delivered.has(session)) continue;
      delivered.add(session);
      result.targetCount++;
      try {
        session.send(json);
        result.successCount++;
      } catch {
        result.failureCount++;
      }
    }
    return result;
  }

  /**
   * 定向投递到指定设备的执行连接（同步直发，不走增量队列）。
   * 工具指令 / 技能同步这类帧丢失会让服务端等待方悬挂，不能随普通增量帧一起被丢弃。
   */
  sendToDevice(userId: number, deviceId: string, event: WsEvent): WsDeliveryResult {
    const result: WsDeliveryResult = { targetCount: 0, successCount: 0, failureCount: 0 };
    const socket = this.deviceExecutors.get(userId)?.get(deviceId);
    if (!socket) return result;
    let json: string;
    try {
      json = JSON.stringify(event);
    } catch {
      return { targetCount: 1, successCount: 0, failureCount: 1 };
    }
    if (socket.readyState !== WS_OPEN || !this.isConnectionAuthorized(socket)) {
      // 主执行连接已不可写：同设备多窗口 / 多实例时回退到另一条存活连接，
      // 避免整个设备被误判离线（与 releaseDevice 的 fallback 同口径）。
      const fallback = [...(this.userSessions.get(userId) ?? [])].find((candidate) =>
        candidate !== socket
        && this.connectionDevice.get(candidate.id)?.id === deviceId
        && candidate.readyState === WS_OPEN
        && this.isConnectionAuthorized(candidate),
      );
      if (fallback == null) return result;
      result.targetCount = 1;
      try {
        fallback.send(json);
        result.successCount = 1;
      } catch {
        result.failureCount = 1;
      }
      return result;
    }
    result.targetCount = 1;
    try {
      socket.send(json);
      result.successCount = 1;
    } catch {
      result.failureCount = 1;
    }
    return result;
  }

  /**
   * 定向投递到指定连接（按 `socket.id` 精确匹配，同步直发）。
   *
   * 用途：未绑定设备的会话（`target_device_id` 为空）走用户级广播，`open` 帧由首个
   * 成功的执行端认领之后，`read` / `digest` / `close` 必须只发给这一条连接——
   * 否则另一台在线设备（没有该 streamId）回的「读取流已关闭或不存在」会抢先结算，
   * 把一次正常的发送打断（2026-11-25 send_file 1GB R2）。
   */
  sendToLocalSocket(userId: number, socketId: string, event: WsEvent): boolean {
    const socket = [...(this.userSessions.get(userId) ?? [])].find((candidate) => candidate.id === socketId);
    if (socket == null || socket.readyState !== WS_OPEN || !this.isConnectionAuthorized(socket)) return false;
    try {
      socket.send(JSON.stringify(event));
      return true;
    } catch {
      return false;
    }
  }

  /** 连接自报的设备 id（浏览器 / 旧客户端返回 null）。 */
  getDeviceId(session: WsSocket): string | null {
    return this.connectionDevice.get(session.id)?.id ?? null;
  }

  /** 连接 auth 帧声明的能力（技术方案 2026-11-18 D2）：未声明 / 旧客户端为空集。 */
  hasCapability(session: WsSocket, name: string): boolean {
    return this.connectionCapabilities.get(session.id)?.has(name) ?? false;
  }

  /** 连接是否声明直播观看意图能力（auth 帧 watchIntent，按需推流方案 §4.1）：未声明 = false（旧客户端恒视为观看）。 */
  hasWatchIntent(session: WsSocket): boolean {
    return this.connectionWatchIntent.get(session.id) ?? false;
  }

  /** 连接自述的审批策略（auth 帧 approvalPolicy，2026-12-30）：缺省 / 未声明返回 null。 */
  getConnectionApprovalPolicy(session: { id: string } | null | undefined): string | null {
    if (!session) return null;
    return this.connectionApprovalPolicy.get(session.id) ?? null;
  }

  /** 连接是否整体自动放行（approvalPolicy === 'yolo'）：只按连接判定，不跨重连粘滞。 */
  isConnectionAutoApprove(session: { id: string } | null | undefined): boolean {
    return this.getConnectionApprovalPolicy(session) === 'yolo';
  }

  /**
   * 用户当前是否存在未声明观看意图的直播端连接（按需推流方案 §4.3 零观看判定的保守项）：
   * 旧客户端按 userId 全量接收其名下所有会话的帧（无法按会话收窄），在场即恒视为观看——
   * 任何会话都不丢帧、不挂起。这是「旧客户端在场被掐死」风险（方案 §7 首行）的唯一防线。
   */
  hasLegacyLiveClient(userId: number, clientTypes: ReadonlySet<string>): boolean {
    for (const session of this.userSessions.get(userId) ?? []) {
      if (session.readyState !== WS_OPEN || !this.isConnectionAuthorized(session)) continue;
      if (!clientTypes.has(this.sessionToClientType.get(session.id) ?? '')) continue;
      if (!this.connectionWatchIntent.get(session.id)) return true;
    }
    return false;
  }

  /** 直播二进制帧直发（零 parse / 零 stringify）。 */
  sendBrowserFrameBinary(userId: number, raw: Buffer, clientTypes: ReadonlySet<string>): void {
    this.enqueueItem({ userId, event: null, rawJson: null, rawBinary: raw, target: 'CLIENT_TYPES', clientTypes, resultFuture: null });
  }

  /**
   * 文件代理请求投递（技术方案 2026-11-17 D11 / 2026-11-18 分层改造）：只投给执行端设备上
   * 声明了 file_op 能力的连接；electron 未声明任何能力时按 legacy 回退视为可投递
   * （11-17~now 桌面端有 handler 但 auth 帧不带 capabilities）。档序见 FileCapableDelivery。
   * deviceExecutors 每设备只存一条执行连接（同 deviceId 最新覆盖），Electron 与 CLI 并存时
   * 该槽可能被 CLI 占住——直接 sendToDevice 会把 file_op_request 发给 CLI 被静默忽略、
   * 白等超时。因此这里扫描该设备的全部存活连接按档取首条命中；无连接返回 offline。
   */
  sendToFileCapableDevice(
    userId: number,
    deviceId: string,
    event: WsEvent,
    capability: 'file_op' | 'file_op_write' | 'attachment_upload' | 'git_op' = 'file_op',
  ): FileCapableDelivery {
    const connections = [...(this.userSessions.get(userId) ?? [])].filter((s) =>
      s.readyState === WS_OPEN
      && this.isConnectionAuthorized(s)
      && this.connectionDevice.get(s.id)?.id === deviceId,
    );
    if (connections.length === 0) return { status: 'offline' };
    let json: string;
    try {
      json = JSON.stringify(event);
    } catch {
      return { status: 'offline' };
    }
    // 档序（技术方案 2026-11-18 §4.1-3）：显式声明优先于 legacy 推断，声明端内部 electron 优先。
    // 若 legacy electron 先于声明的 cli 命中，同机「旧桌面（无 handler）+ 新 CLI」会白等超时。
    const typeOf = (s: WsSocket) => this.sessionToClientType.get(s.id);
    const declared = (s: WsSocket) => (this.connectionCapabilities.get(s.id)?.size ?? 0) > 0;
    if (capability === 'git_op') {
      // Git op（技术方案 2026-12-30 §4.3.3）：无 legacy 档，只投给显式声明 git_op 的连接；electron 优先，
      // 其次声明 git_op 的 CLI（新版 mao-agent，2026-12-30 CLI 执行端方案）。
      const gitTarget = connections.find((s) => typeOf(s) === 'electron' && this.hasCapability(s, 'git_op'))
        ?? connections.find((s) => typeOf(s) === 'cli' && this.hasCapability(s, 'git_op'));
      if (gitTarget != null) {
        try {
          gitTarget.send(json);
          return { status: 'delivered', socket: gitTarget };
        } catch {
          return { status: 'offline' };
        }
      }
      // 无命中专属判定：有 electron 连接（旧壳，只声明了 file_op 等）→ 升级桌面提示；
      // 无 electron、仅有 CLI 连接（含已声明 file_op 的现行 CLI）→ 终端 CLI 文案；
      // 通用分支按「未声明能力才算 cliOnly」会把这批现行 CLI 误判成 noCapable。
      if (connections.some((s) => typeOf(s) === 'electron')) return { status: 'noCapable' };
      if (connections.some((s) => typeOf(s) === 'cli')) return { status: 'cliOnly' };
      return { status: 'noCapable' };
    }
    if (capability !== 'file_op') {
      // 非读能力（写 op / attachment_upload）无 legacy 档（技术方案 2026-12-28 D3 / 2026-12-29 D3）：
      // 旧端不认识该能力，投出去只会白等或报误导文案。
      const writeTarget = connections.find((s) => typeOf(s) === 'electron' && this.hasCapability(s, capability))
        ?? connections.find((s) => typeOf(s) === 'cli' && this.hasCapability(s, capability));
      if (writeTarget != null) {
        try {
          writeTarget.send(json);
          return { status: 'delivered', socket: writeTarget };
        } catch {
          return { status: 'offline' };
        }
      }
      if (connections.some((s) => typeOf(s) === 'cli' && !declared(s))) return { status: 'cliOnly' };
      return { status: 'noCapable' };
    }
    const target = connections.find((s) => typeOf(s) === 'electron' && this.hasCapability(s, 'file_op'))
      ?? connections.find((s) => typeOf(s) === 'cli' && this.hasCapability(s, 'file_op'))
      ?? connections.find((s) => typeOf(s) === 'electron' && !declared(s));
    if (target != null) {
      try {
        target.send(json);
        return { status: 'delivered', socket: target };
      } catch {
        return { status: 'offline' };
      }
    }
    // 档 4：仅剩旧版 CLI（未声明）→ 升级提示；档 5：连接都在且都显式声明但均无 file_op → 版本过旧
    if (connections.some((s) => typeOf(s) === 'cli' && !declared(s))) return { status: 'cliOnly' };
    return { status: 'noCapable' };
  }

  /** 连接自报的设备信息（浏览器 / 旧客户端返回 null）。 */
  getDeviceInfo(session: WsSocket): WsDeviceInfo | null {
    return this.connectionDevice.get(session.id) ?? null;
  }

  /**
   * 按 deviceId 取设备信息（认领时写设备名快照用）。
   */
  getDevice(userId: number, deviceId: string): WsDeviceInfo | null {
    const socket = this.deviceExecutors.get(userId)?.get(deviceId);
    if (!socket) return null;
    return this.connectionDevice.get(socket.id) ?? null;
  }

  /** 设备重命名 / 按自定义名登记时，同步该设备全部在线连接上的设备名（同机多窗口 / 附带连接）。 */
  updateDeviceName(userId: number, deviceId: string, deviceName: string): void {
    if (deviceId === '' || deviceName === '') return;
    for (const session of this.userSessions.get(userId) ?? []) {
      const info = this.connectionDevice.get(session.id);
      if (info?.id !== deviceId || info.name === deviceName) continue;
      this.connectionDevice.set(session.id, { ...info, name: deviceName });
    }
  }

  /** 指定设备当前是否有可用的执行连接。 */
  hasDeviceConnection(userId: number, deviceId: string | null | undefined): boolean {
    if (deviceId == null || deviceId === '') return false;
    const socket = this.deviceExecutors.get(userId)?.get(deviceId);
    return socket != null && socket.readyState === WS_OPEN && this.isConnectionAuthorized(socket);
  }

  /**
   * 指定设备当前可用的执行连接（工具请求下发时记录归属）：断线清理按「请求 → 下发连接」
   * 精确失败，执行连接交接后旧连接上的在途请求不会被误杀。
   */
  getDeviceExecutorSocket(userId: number, deviceId: string | null | undefined): WsSocket | null {
    if (deviceId == null || deviceId === '') return null;
    const socket = this.deviceExecutors.get(userId)?.get(deviceId);
    if (socket == null || socket.readyState !== WS_OPEN || !this.isConnectionAuthorized(socket)) return null;
    return socket;
  }

  /** 当前用户在线执行设备的 deviceId 集合（Map key 天然去重；仅统计带设备身份的 local 连接）。 */
  getOnlineDeviceIds(userId: number): string[] {
    const executors = this.deviceExecutors.get(userId);
    if (!executors) return [];
    const ids: string[] = [];
    for (const [deviceId, socket] of executors) {
      if (socket.readyState === WS_OPEN && this.isConnectionAuthorized(socket)) ids.push(deviceId);
    }
    return ids;
  }

  getClientType(session: WsSocket): string | null {
    return this.sessionToClientType.get(session.id) ?? null;
  }

  /**
   * 指定设备上存活流连接的 clientType 去重集合（终端主机可用性状态机，技术方案
   * 2026-11-18 §4.5）：该设备有没有 Electron / CLI 的 `/ws/stream` 连接，决定
   * 「unsupported / upgrade-cli / upgrade-either」文案。只读现成的连接表与 clientType，
   * 不读文件代理的 connectionCapabilities。
   */
  listDeviceClientTypes(userId: number, deviceId: string | null | undefined): Array<'electron' | 'cli'> {
    if (deviceId == null || deviceId === '') return [];
    const types = new Set<'electron' | 'cli'>();
    for (const session of this.userSessions.get(userId) ?? []) {
      if (session.readyState !== WS_OPEN) continue;
      if (!this.isConnectionAuthorized(session)) continue;
      if (this.connectionDevice.get(session.id)?.id !== deviceId) continue;
      const type = this.sessionToClientType.get(session.id);
      if (type === 'electron' || type === 'cli') types.add(type);
    }
    return [...types];
  }

  /**
   * 全量在线连接只读快照（管理后台在线设备页，技术方案 2026-11-10）。
   * 纯读：不调用 isConnectionAuthorized（它对过期 company_sso 连接有顺手 close 的副作用），
   * 过期未关连接照常出现在快照里，由既有惰性关闭机制（下一帧收发时关闭）兜底。
   * device 直接取 connectionDevice（含同机多窗口的非执行连接）；设备去重口径由聚合层负责。
   */
  listConnections(): WsConnectionSnapshot[] {
    const snapshots: WsConnectionSnapshot[] = [];
    for (const [userId, sessions] of this.userSessions) {
      for (const session of sessions) {
        const auth = this.connectionAuth.get(session.id);
        snapshots.push({
          wsSessionId: session.id,
          userId,
          clientType: this.sessionToClientType.get(session.id) as WsClientType,
          connectedAt: this.connectionConnectedAt.get(session.id) ?? 0,
          authExpiresAt: auth?.metadata.expiresAt ?? null,
          authSource: auth?.metadata.authSource ?? null,
          clientVersion: this.connectionClientVersion.get(session.id) ?? null,
          device: this.connectionDevice.get(session.id) ?? null,
        });
      }
    }
    return snapshots;
  }

  /**
   * 把 agent 会话绑定到具体的 embed 连接（浏览器标签页/页面实例）。
   * 页面工具请求只发往该连接，同一用户的其他标签页不会收到，也不会接管结果。
   */
  bindEmbedSession(sessionId: number, session: WsSocket): void {
    const previous = this.embedSessionBindings.get(sessionId);
    if (previous && previous !== session) {
      this.embedConnectionSessions.get(previous.id)?.delete(sessionId);
    }
    this.embedSessionBindings.set(sessionId, session);
    let sessions = this.embedConnectionSessions.get(session.id);
    if (!sessions) {
      sessions = new Set();
      this.embedConnectionSessions.set(session.id, sessions);
    }
    sessions.add(sessionId);
  }

  unbindEmbedSession(sessionId: number, session: WsSocket): void {
    if (this.embedSessionBindings.get(sessionId) === session) {
      this.embedSessionBindings.delete(sessionId);
    }
    this.embedConnectionSessions.get(session.id)?.delete(sessionId);
  }

  getEmbedSessionConnection(sessionId: number): WsSocket | null {
    const socket = this.embedSessionBindings.get(sessionId);
    if (!socket) return null;
    if (socket.readyState !== WS_OPEN || !this.isConnectionAuthorized(socket)) return null;
    return socket;
  }

  /** 原始绑定（不检查连接是否 OPEN）：换绑时用于识别被顶掉的旧连接。 */
  getEmbedSessionBinding(sessionId: number): WsSocket | null {
    return this.embedSessionBindings.get(sessionId) ?? null;
  }

  isEmbedSession(sessionId: number): boolean {
    return this.getEmbedSessionConnection(sessionId) != null;
  }

  /** 连接的页面操作能力声明；缺省 true（未命中 map 时按开启处理，兼容不发送该字段的客户端）。 */
  getPageEnabled(session: WsSocket): boolean {
    return this.sessionPageEnabled.get(session.id) ?? true;
  }

  /**
   * embed 会话且连接声明了写/操作能力（page.enabled）：写类页面工具的过滤与门控口径。
   * 读类工具不受此开关控制，只看 isEmbedSession（见 contracts/page.ts）。
   * 连接非 OPEN / 未鉴权时 getEmbedSessionConnection 返回 null，即向「关闭」收敛。
   */
  isEmbedPageSession(sessionId: number): boolean {
    const socket = this.getEmbedSessionConnection(sessionId);
    return socket != null && this.getPageEnabled(socket);
  }

  /** 某 embed 连接当前绑定的 agent 会话（断线时用于清理 pending 页面请求）。 */
  getEmbedSessionsForConnection(session: WsSocket): number[] {
    return [...(this.embedConnectionSessions.get(session.id) ?? [])];
  }

  private releaseEmbedConnection(session: WsSocket): void {
    const sessions = this.embedConnectionSessions.get(session.id);
    if (!sessions) return;
    this.embedConnectionSessions.delete(session.id);
    for (const sessionId of sessions) {
      if (this.embedSessionBindings.get(sessionId) === session) {
        this.embedSessionBindings.delete(sessionId);
      }
    }
  }

  /** 定向发送页面工具请求；返回是否成功投递到绑定的页面连接。 */
  sendPageToolRequest(sessionId: number, requestId: string, tool: string, args: unknown): boolean {
    const socket = this.getEmbedSessionConnection(sessionId);
    if (!socket) return false;
    this.sendToConnection(socket, wsEvent('page_tool_request', sessionId, { requestId, tool, arguments: args }));
    return true;
  }

  sendRaw(userId: number, json: string): void {
    // 只入队、不立即冲刷：raw 帧沿用增量帧语义，由后续 send / 定时 drain 驱动投递，
    // 到期检查发生在 deliver 入口（与改造前一致）。
    if (this.outboundQueue.length < this.capacity) {
      this.outboundQueue.push({ userId, event: null, rawJson: json, target: 'ALL', resultFuture: null });
    } else {
      console.warn(`WS outbound queue full (capacity reached), dropping raw message for userId=${userId}`);
    }
  }

  hasConnection(userId: number): boolean {
    const sessions = this.userSessions.get(userId);
    return sessions != null && [...sessions].some((s) => s.readyState === WS_OPEN && this.isConnectionAuthorized(s));
  }

  hasLocalClientConnection(userId: number): boolean {
    const sessions = this.userSessions.get(userId);
    return sessions != null && [...sessions].some(
      (s) => s.readyState === WS_OPEN && this.isConnectionAuthorized(s) && LOCAL_CAPABLE_CLIENTS.has(this.sessionToClientType.get(s.id) ?? ''),
    );
  }

  getSubscribedSessionIds(userId: number): Set<number> {
    const subs = this.userSubscriptions.get(userId);
    return subs ? new Set(subs) : new Set();
  }

  getUserId(session: WsSocket): number | null {
    return this.sessionToUser.get(session.id) ?? null;
  }

  /**
   * 统一入队：关键帧（终态 / 错误 / 结果 / 已跟踪事件）走独立关键队列，不受 capacity 限制；
   * 增量帧走普通队列，满时才丢弃——丢一帧文本不会让客户端的执行态失去收敛路径。
   */
  private enqueueItem(item: OutboundItem): void {
    if (item.userId == null) return;
    if (item.event == null && item.rawJson == null && item.rawBinary == null) return;
    if (isCriticalItem(item) || item.resultFuture != null) {
      this.criticalQueue.push(item);
    } else if (this.outboundQueue.length >= this.capacity) {
      console.warn(`WS outbound queue full (capacity reached), dropping event type=${item.event?.type} for userId=${item.userId}`);
      return;
    } else {
      this.outboundQueue.push(item);
    }
    this.flushNow();
  }

  private enqueue(userId: number, event: WsEvent, target: SendTarget, clientTypes?: ReadonlySet<string>): void {
    this.enqueueItem({ userId, event, rawJson: null, target, clientTypes, resultFuture: null });
  }

  private scheduleDrain(): void {
    if (!this.running) return;
    this.drainTimer = setTimeout(() => {
      this.flushNow();
      this.scheduleDrain();
    }, 50);
  }

  private flushNow(): void {
    // 关键帧优先冲刷，保证积压时终态/错误帧仍能及时到达并释放等待方。
    while (this.criticalQueue.length > 0) {
      this.deliver(this.criticalQueue.shift()!);
    }
    while (this.outboundQueue.length > 0) {
      const item = this.outboundQueue.shift()!;
      this.deliver(item);
    }
  }

  private deliver(item: OutboundItem): void {
    const sessions = this.userSessions.get(item.userId);
    if (!sessions || sessions.size === 0) {
      this.completeResult(item, 0, 0, 0);
      return;
    }
    const targets = item.target === 'ALL'
      ? [...sessions]
      : [...sessions].filter((s) => {
        if (item.target === 'LOCAL_ONLY') return LOCAL_CAPABLE_CLIENTS.has(this.sessionToClientType.get(s.id) ?? '');
        if (!(item.clientTypes?.has(this.sessionToClientType.get(s.id) ?? '') ?? false)) return false;
        return true;
      });
    if (targets.length === 0) {
      this.completeResult(item, 0, 0, 0);
      return;
    }
    // rawBinary 直发字节（零 stringify）；JSON 路径每 item 至多 stringify 一次
    const binary = item.rawBinary ?? null;
    let json: string | null = null;
    if (binary == null) {
      if (item.rawJson != null) {
        json = item.rawJson;
      } else {
        try {
          json = JSON.stringify(item.event);
        } catch {
          this.completeResult(item, targets.length, 0, targets.length);
          return;
        }
      }
    }
    let targetCount = 0;
    let successCount = 0;
    let failureCount = 0;
    for (const session of targets) {
      if (session.readyState === WS_OPEN && this.isConnectionAuthorized(session)) {
        targetCount++;
        try {
          session.send(binary ?? json!);
          successCount++;
        } catch {
          failureCount++;
        }
      }
    }
    this.completeResult(item, targetCount, successCount, failureCount);
  }

  private completeResult(item: OutboundItem, targetCount: number, successCount: number, failureCount: number): void {
    item.resultFuture?.resolve({ targetCount, successCount, failureCount });
  }

  private normalizeClientType(clientType: string | null | undefined): string {
    if (clientType?.toLowerCase() === 'electron') return 'electron';
    if (clientType?.toLowerCase() === 'android') return 'android';
    if (clientType?.toLowerCase() === 'cli') return 'cli';
    // 与 StreamingWsHandler.normalizeClient 口径一致：embed 连接不应被记成 browser
    if (clientType?.toLowerCase() === 'embed') return 'embed';
    return 'browser';
  }
}

type SessionAudienceEvent = {
  type: string;
  sessionId: number | null;
  data: unknown;
};

type SessionAudienceRegistry = {
  send(userId: number, event: SessionAudienceEvent): void;
  sendWithResult?(userId: number, event: SessionAudienceEvent): Promise<WsDeliveryResult>;
  sendToSessionAudience?(sessionId: number, fallbackUserId: number, event: SessionAudienceEvent, fanout: boolean): void;
  sendToSessionAudienceWithResult?(
    sessionId: number,
    fallbackUserId: number,
    event: SessionAudienceEvent,
    fanout: boolean,
  ): Promise<WsDeliveryResult>;
};

/** 生产走订阅扇出；单测桩只有 send 时回落属主投递。 */
export function sendToSessionAudienceCompat(
  registry: SessionAudienceRegistry,
  sessionId: number,
  fallbackUserId: number,
  event: SessionAudienceEvent,
  fanout: boolean,
): void {
  if (typeof registry.sendToSessionAudience === 'function') {
    registry.sendToSessionAudience(sessionId, fallbackUserId, event, fanout);
    return;
  }
  registry.send(fallbackUserId, event);
}

export async function sendToSessionAudienceWithResultCompat(
  registry: SessionAudienceRegistry,
  sessionId: number,
  fallbackUserId: number,
  event: SessionAudienceEvent,
  fanout: boolean,
): Promise<WsDeliveryResult> {
  if (typeof registry.sendToSessionAudienceWithResult === 'function') {
    return registry.sendToSessionAudienceWithResult(sessionId, fallbackUserId, event, fanout);
  }
  if (typeof registry.sendWithResult === 'function') {
    return registry.sendWithResult(fallbackUserId, event);
  }
  registry.send(fallbackUserId, event);
  return { targetCount: 1, successCount: 1, failureCount: 0 };
}
