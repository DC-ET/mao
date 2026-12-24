import { sessionDispatch, type DispatchOutcome, type SessionDispatchCoordinator } from '../session/session-dispatch-coordinator.js';
import { randomUUID } from 'node:crypto';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Message, Session } from '../domain/types.js';
import type { TaskNotifySource } from '../session/task-terminal.service.js';
import type { SessionSource } from '../session/session.repository.js';
import { acquireSessionLock } from '../schedule/scheduled-task.service.js';
import { isActivePhase } from '../session/session-vo.js';
import type { MessageQueueSource } from '../session/types.js';
import type { SignalBusyMode } from '@mao/contracts';
import type { SignalEnqueueMode, SignalEnqueueOutcome, SignalQueueInput } from '../session/message-queue.service.js';
import { OPEN_RUN_MESSAGE_MAX_LENGTH } from '../common/limits.js';

/**
 * 开放触发支持的消息长度上限（技术方案 §5.3）。
 * 常量已下沉到无依赖公共模块：队列合并需要同一上限，又不能反向依赖 openapi 域。
 */
export { OPEN_RUN_MESSAGE_MAX_LENGTH };

/** 内部哨兵触发身份（技术方案 2026-12-15 §3.1）：只由 WatcherService 生成，外部请求体不能指定。 */
export interface OpenRunSignal {
  /** 稳定的哨兵主键：同名、同模板、同 Agent 都不能代替 */
  watcherId: number;
  /** 本次触发时间（上海时间、秒精度），仅在合并时写入正文时间头 */
  triggeredAt: string;
  /**
   * 触发种类（V243）：缺省/'CHANGE'=普通变化触发（参与同源合并与空闲队尾探测）；
   * 'CHECK'=自动停用后的排查触发——独立成条，不参与合并、不探测队尾。
   */
  kind?: 'CHANGE' | 'CHECK';
  /**
   * 忙时行为（V244）：缺省/'QUEUE'=排队等待；'INTERRUPT'=插队纠偏（队首插入并打断当前主执行）。
   * 非法值归一为 QUEUE，不影响整条身份的有效性。
   */
  busyMode?: SignalBusyMode;
}

/** 入队成功的统一结果：不启动新一轮，由原调度器继续消费。 */
function queuedResult(sessionId: number): OpenRunResult {
  return { sessionId, messageId: null, queued: true, terminalPhase: 'COMPLETED' };
}

/** 只有 source=SIGNAL 且身份完整的内部触发参与合并；其余一律按原逻辑入队。 */
function normalizeSignal(signal: OpenRunSignal | null | undefined): OpenRunSignal | null {
  if (signal == null) return null;
  if (!Number.isInteger(signal.watcherId) || signal.watcherId <= 0) return null;
  if (typeof signal.triggeredAt !== 'string' || signal.triggeredAt.trim() === '') return null;
  // kind 缺省归一为 'CHANGE'（普通变化触发）；CHECK 排查触发原样保留
  const kind = signal.kind === 'CHECK' ? 'CHECK' : 'CHANGE';
  // 忙时行为白名单归一：只有显式 INTERRUPT 保留，其余一律 QUEUE；不得因非法值把整条 signal 判 null
  const busyMode: SignalBusyMode = signal.busyMode === 'INTERRUPT' ? 'INTERRUPT' : 'QUEUE';
  return { watcherId: signal.watcherId, triggeredAt: signal.triggeredAt, kind, busyMode };
}

/** 与 ScheduledTaskService.executeTask 同构的精简执行依赖（决策 2：不重构 schedule 域）。 */
export interface OpenRunDeps {
  sessionService: {
    /** 生产契约对已删会话抛 SESSION_NOT_FOUND（OD-1 契约收口后收窄为非空）。 */
    getSession(id: number): Promise<Session>;
    updatePhase(sessionId: number, phase: string): Promise<void>;
    /** 偏好注入需要写回会话模型；可选以兼容精简测试桩。 */
    updateModelId?(sessionId: number, modelId: number): Promise<void>;
    saveMessage(sessionId: number, role: string, content: unknown, a: null, b: null, c: null, d: number, e: null): Promise<Message>;
    /**
     * 位置签名必须与 SessionService.createSession（session.service.ts:97-114）逐位一致：
     * 装配层是 `sessionService as unknown as OpenRunDeps['sessionService']` 强转，
     * 两边不一致编译期不报警，调用处数错位参会把 source 静默写进 workspace/gitCloneUrl。
     * source 是第 16 个位置参数，中间 11 个位置传 undefined。
     */
    createSession(
      userId: number,
      agentId: number | null | undefined,
      title: string | null | undefined,
      executionMode?: string | null,
      workspace?: string | null,
      permissionLevel?: string | null,
      isGit?: boolean | null,
      platform?: string | null,
      shellPath?: string | null,
      osVersion?: string | null,
      modelId?: number | null,
      cloudProjectKey?: string | null,
      workspaceMode?: string | null,
      gitCloneUrl?: string | null,
      gitBranch?: string | null,
      source?: SessionSource | null,
    ): Promise<Session>;
  };
  messageQueueService: {
    enqueue(sessionId: number, userId: number, content: string, images: string | null, scheduledTaskId?: number | null, source?: MessageQueueSource | null, openTriggerId?: number | null, openCallLogId?: number | null): Promise<unknown>;
    /** 哨兵专用入队（技术方案 2026-12-15 §4.1）：同事务内决定追加队尾还是另插一条。 */
    enqueueSignal(
      input: SignalQueueInput,
      mode: SignalEnqueueMode,
    ): Promise<SignalEnqueueOutcome>;
    /**
     * 哨兵插队入队（V244）：插到插队带末尾/普通消息之前并重排 sort_order，返回队列项 id。
     * 可选以兼容精简测试桩；缺失时 OpenRun 降级为按排队处理。
     */
    enqueueSignalInterrupt?(input: SignalQueueInput): Promise<{ queueId: number }>;
  };
  harnessService: {
    executeFromEvent(sessionId: number, executionId: string, listener: unknown): Promise<void>;
  };
  taskTerminalService: {
    finishExecution(sessionId: number, userId: number, phase: string, executionId: string, reason?: string, notifySource?: TaskNotifySource): Promise<void>;
  };
  agentLookup: {
    findById(id: number): Promise<{ id?: number; name?: string | null; enabled?: number | null } | null>;
  };
  /** 用户级 Agent 模型偏好（2026-12-15）：新会话/复用会话都按发起用户解析。 */
  userAgentModelService?: {
    resolveForUser(userId: number | null | undefined, agentId: number | null | undefined): Promise<number | null>;
  } | null;
  /** WS handler 在途执行判定（hasExecutionClaim），与 schedule 域同源注入。 */
  isSessionBusy: (sessionId: number) => boolean;
  /**
   * 用量预算 BLOCK 闸门（技术方案 §5.7，可选注入）：会话锁之前检查，
   * 命中抛 BusinessException(BUDGET_EXCEEDED) → Result 信封 code≠0。
   */
  budgetCheck?: (target: { userId: number; agentId: number }) => Promise<{ message: string } | null>;
  /**
   * 队列快照刷新回调（技术方案 2026-12-15 §5）：哨兵新增或合并提交后调用一次，
   * 由装配层接 StreamingWsHandler 的队列推送入口。失败只记录，不回滚已提交的触发。
   */
  onQueueChanged?: ((sessionId: number, userId: number) => Promise<void>) | null;
  /**
   * 插队纠偏启动回调（V244）：消息插到队首后调用，装配层接 StreamingWsHandler.interruptQueued。
   * 只做内存标记与异步提交，必须同步返回；缺失或抛错只记日志，消息留在队首由队列消费。
   */
  interruptQueued?: (sessionId: number, userId: number, queueId: number) => void;
  /** 注入的 live WS 执行路径（createScheduledLiveExecution）；null 时走 no-op listener 兜底。 */
  liveExecution: ((session: Session, userId: number, executionId: string, savedMessage: Message, startedAt?: number, scheduledTaskId?: number | null, source?: 'SCHEDULED' | 'WEBHOOK' | 'API' | 'SIGNAL' | null, triggerMeta?: { kind: 'SCHEDULED' | 'SIGNAL'; refId: number | null } | null) => Promise<void>) | null;
}

export interface OpenRunInput {
  userId: number;
  agentId: number;
  message: string;
  /** 给定则复用该会话（归属/主会话/云端校验），否则每次新建会话。 */
  sessionId?: number | null;
  source: Extract<TaskNotifySource, 'API' | 'WEBHOOK' | 'SIGNAL'>;
  /** WEBHOOK 来源时的触发器绑定（busy 入队后由消费侧回写失败计数）。 */
  triggerId?: number | null;
  /** 入站调用流水 id，busy 入队后由消费侧回写终态。 */
  callLogId?: number | null;
  /**
   * 内部哨兵身份（技术方案 2026-12-15 §3.1）：仅有 WatcherService 传值，外部请求体不能指定。
   * 满足 source=SIGNAL 且身份完整时才参与相邻排队消息追加合并（kind='CHECK' 除外）。
   */
  signal?: OpenRunSignal | null;
  /**
   * 准入回调（V243，仅内部构造使用）：直跑路径在锁释放、prepareExecution 完成后、
   * 进入长执行前调用一次；入队路径在队列提交并刷新快照后调用一次；准入失败不调用。
   * 执行失败/取消不回退为启动失败（执行本身走既有终态）；回调异常只记日志。
   */
  onAdmitted?: (sessionId: number) => void;
}

export interface OpenRunResult {
  sessionId: number;
  messageId: number | null;
  queued: boolean;
  /**
   * 直跑路径的真实终态（回读会话 phase；FAILED/CANCELLED 不得标 COMPLETED）。
   * queued=true 时为占位值——该执行尚未发生，真实终态由队列消费侧回写，此处无人消费。
   */
  terminalPhase: 'COMPLETED' | 'FAILED' | 'CANCELLED';
}

function noopListener(): Record<string, () => void> {
  return { onContentDelta() {}, onToolCallStart() {}, onToolCallResult() {}, onMessageEnd() {}, onError() {} };
}

/**
 * 开放接口统一触发执行流：API Token（P1）与入站 Webhook 触发器（P2）共用。
 * 与 ScheduledTaskService.executeTask 精简同构——无 cron 档期推进/在飞守卫/IM 回流，
 * 会话锁复用 schedule 域导出的 acquireSessionLock（决策 16），且只覆盖准入临界区。
 */
export class OpenRunService {
  constructor(private readonly deps: OpenRunDeps) {}

  async run(input: OpenRunInput): Promise<OpenRunResult> {
    const message = input.message ?? '';
    const trimmed = message.trim();
    if (trimmed.length === 0 || message.length > OPEN_RUN_MESSAGE_MAX_LENGTH) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `message 需为 1~${OPEN_RUN_MESSAGE_MAX_LENGTH} 字`);
    }
    const agent = await this.deps.agentLookup.findById(input.agentId);
    if (agent == null || agent.id == null) {
      throw new BusinessException(ErrorCode.AGENT_NOT_FOUND);
    }
    if (agent.enabled === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 已停用，无法触发');
    }
    // 预算 BLOCK 在会话创建/复用与准入锁之前：拒绝时不留下孤儿空会话（技术方案 §5.7）
    if (this.deps.budgetCheck != null) {
      const blocked = await this.deps.budgetCheck({ userId: input.userId, agentId: input.agentId });
      if (blocked != null) {
        throw new BusinessException(ErrorCode.BUDGET_EXCEEDED, blocked.message);
      }
    }

    let session: Session;
    if (input.sessionId != null) {
      // getSession 对已删会话抛 SESSION_NOT_FOUND（OD-1 契约收口后收窄为非空），口径不变
      const loaded = await this.deps.sessionService.getSession(input.sessionId);
      // 归属不匹配按不存在处理：不向机器身份泄露会话存在性
      if (loaded.userId !== input.userId) {
        throw new BusinessException(ErrorCode.SESSION_NOT_FOUND);
      }
      if (loaded.sharedWorkspaceId != null) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '共享会话不支持开放接口触发');
      }
      if (loaded.sessionType === 'SUBAGENT' || loaded.sessionType === 'SIDE_TASK') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '开放触发仅支持主会话');
      }
      if (loaded.executionMode === 'LOCAL') {
        // 决策 13：LOCAL 依赖桌面在线，机器触发场景失败只会累积触发器自动停用计数
        throw new BusinessException(ErrorCode.PARAM_INVALID, '开放触发仅支持云端执行会话');
      }
      if (loaded.agentId !== input.agentId) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '只能触发该会话所属的 Agent');
      }
      session = loaded;
    } else {
      // 显式 CLOUD（不依赖 createSession 默认值）；权限档位/工作区留空走默认。
      // source 是 createSession 的第 16 个位置参数，中间 11 个位置全部显式传 undefined
      // （装配层 as unknown as 强转，接口与真实签名不一致编译期不报警，错位=静默丢 source）。
      // 映射：SIGNAL → 'signal'（独立分组，技术方案 2026-10-27 §3.3.1）；
      // API/WEBHOOK 共用此调用点，统一落 'openapi'（技术方案 2026-10-29 §2.1-2），不再回落 'web'。
      session = await this.deps.sessionService.createSession(
        input.userId,
        agent.id,
        null,
        'CLOUD',
        undefined, // workspace
        undefined, // permissionLevel
        undefined, // isGit
        undefined, // platform
        undefined, // shellPath
        undefined, // osVersion
        undefined, // modelId
        undefined, // cloudProjectKey
        undefined, // workspaceMode
        undefined, // gitCloneUrl
        undefined, // gitBranch
        input.source === 'SIGNAL' ? 'signal' : 'openapi',
      );
    }
    const sessionId = session.id;
    if (sessionId == null) {
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '会话创建失败');
    }

    // 内部哨兵身份：只有 source=SIGNAL 且 WatcherService 传了完整身份才参与合并。
    // kind='CHECK' 的排查触发（V243）不参与合并也不探测队尾，恒独立成条。
    const signal = input.source === 'SIGNAL' ? normalizeSignal(input.signal) : null;
    const isCheck = signal?.kind === 'CHECK';
    // 准入回调只发一次：直跑在准入完成时调用；入队路径由 enqueueBusy 调用。
    const onAdmitted = input.onAdmitted;
    let admitted = false;
    const admitOnce = (id: number): void => {
      if (admitted) return;
      admitted = true;
      try {
        onAdmitted?.(id);
      } catch (e) {
        console.warn(`onAdmitted 回调失败, sessionId=${id}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };

    const dispatch = sessionDispatch();
    // undefined = 未装配 dispatch（精简桩），与原始逻辑一致：不做预约直接执行。
    let runId: string | null | undefined;
    let outcome: DispatchOutcome = 'RELEASED';
    let prepared: PreparedExecution | null = null;
    try {
      // 会话锁只包准入临界区（读状态 → 判忙 → 入队/预约 → 落 USER 消息并置 RUNNING）。
      // 锁不能覆盖 liveExecution：定时任务/开放触发的同会话执行会长时间持锁时，
      // 哨兵触发会卡在等锁上，既不入队也不报错（会话 4147 故障根因）。
      const releaseLock = await acquireSessionLock(sessionId);
      try {
        // 锁内重读：排队期间会话可能被并发改相位/删除（已删由 getSession 抛 SESSION_NOT_FOUND，口径不变）
        const latest = await this.deps.sessionService.getSession(sessionId);
        if (latest.agentId !== input.agentId) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, '只能触发该会话所属的 Agent');
        }
        const busy = this.deps.isSessionBusy(sessionId) || isActivePhase(latest.phase);
        if (busy) {
          // 忙则排队：哨兵命中同源队尾就追加（CHECK 不参与合并），否则原样入队。
          return await this.enqueueBusy(input, sessionId, message, signal, admitOnce);
        }
        // 已有会话且看似空闲：先看当时的队尾是否有同源触发在等（上轮刚结束、队列尚未取走的场景）。
        // 只处理已在排队的同源消息，不改变其它来源的调度优先级；新建会话不可能命中，跳过探测。
        // 队列接下来不会被自动消费时（失败暂停 / 调度暂停 / 子任务结果在等）也不追加：
        // 否则这次触发会被记为成功却一直留在队列里，保持原「直接执行」口径更安全。
        // CHECK（排查触发）跳过同源队尾探测，独立成条直跑；
        // INTERRUPT（V244 插队纠偏）同样跳过探测：空闲时直接执行新一轮，不并入旧排队消息。
        if (signal != null && !isCheck && signal.busyMode !== 'INTERRUPT' && input.sessionId != null
          && await this.queueWillDrain(dispatch, sessionId)) {
          const probe = await this.enqueueSignal(input, sessionId, message, signal, 'onlyIfMatching');
          if (probe !== 'miss') {
            admitOnce(sessionId);
            return queuedResult(sessionId);
          }
        }
        // source 由 WatcherService / 开放路由分别写死；不接受请求体指定准入级别。
        runId = await dispatch?.tryStart(sessionId, input.source === 'SIGNAL' ? 'FRESH_SIGNAL' : 'OTHER');
        if (runId === null) {
          // 预约被拒：必须在锁内重新读取队尾（不复用上面探测的结果），一次事务完成合并或插入。
          return await this.enqueueBusy(input, sessionId, message, signal, admitOnce);
        }
        prepared = await this.prepareExecution(input, sessionId, session, latest);
      } finally {
        releaseLock();
      }
      // 准入完成（已占 run 占位 + 已落 USER 消息）：进入长执行前回调并释放会话锁。
      admitOnce(sessionId);
      outcome = 'FAILED';
      const result = await this.completeExecution(input, sessionId, session, prepared!);
      outcome = result.terminalPhase;
      return result;
    } finally {
      if (runId != null) await dispatch!.finish(sessionId, runId, outcome);
    }
  }

  /**
   * 队列接下来是否会被自动消费（技术方案 2026-12-15 §4.1 实施取舍）：与调度器 sweep 的
   * AUTO_DRAIN 判定同源——失败暂停 / 调度暂停 / 有未处理子任务结果时不合并没有意义。
   * 未装配调度器（精简测试桩）按「会消费」处理，保持既有行为。
   */
  private async queueWillDrain(
    dispatch: SessionDispatchCoordinator | null | undefined, sessionId: number,
  ): Promise<boolean> {
    if (dispatch == null) return true;
    try {
      return await dispatch.canAutoDrain(sessionId);
    } catch (e) {
      // 判定失败按「不会消费」保守处理：宁可直跑一轮，也不让触发滞留在队列里。
      console.warn(`队列自动消费判定失败, sessionId=${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  /**
   * 入队出口：忙或预约被拒时使用。哨兵带内部身份时一次事务完成合并或插入
   * （CHECK 排查触发走「不合并」的插入分支），否则沿用原有 enqueue
   * （source/trigger/callLog 三列照旧落库）。入队提交后调用准入回调。
   */
  private async enqueueBusy(
    input: OpenRunInput, sessionId: number, message: string, signal: OpenRunSignal | null, admitOnce: (id: number) => void,
  ): Promise<OpenRunResult> {
    if (signal == null) {
      // 落 source_type + open_trigger_id 两列（类比 scheduledTaskId 回写绑定）
      await this.deps.messageQueueService.enqueue(
        sessionId, input.userId, message, null, null, input.source, input.triggerId ?? null, input.callLogId ?? null,
      );
      admitOnce(sessionId);
      return queuedResult(sessionId);
    }
    // 插队纠偏（V244）：会话忙或预约被拒时把消息插到队首并启动打断流程
    if (signal.busyMode === 'INTERRUPT') {
      return this.enqueueInterrupt(input, sessionId, message, signal, admitOnce);
    }
    await this.enqueueSignal(input, sessionId, message, signal, 'always');
    admitOnce(sessionId);
    return queuedResult(sessionId);
  }

  /**
   * 插队纠偏入队（V244）：消息插到队首（插队带末尾/普通消息之前），提交后刷新队列快照、
   * 调用准入回调，再同步启动打断流程并立即返回（不在 60 秒窗口里等旧任务收尾）。
   * `enqueueSignalInterrupt` 缺失（精简测试桩）降级为按排队处理；打断启动抛错只记日志，
   * 消息已留在队首由队列后续消费，不判触发失败、不丢消息。
   */
  private async enqueueInterrupt(
    input: OpenRunInput, sessionId: number, message: string, signal: OpenRunSignal, admitOnce: (id: number) => void,
  ): Promise<OpenRunResult> {
    const queue = this.deps.messageQueueService;
    if (queue.enqueueSignalInterrupt == null) {
      console.warn(`哨兵插队入队未装配，降级为排队, sessionId=${sessionId}, watcherId=${signal.watcherId}`);
      await this.enqueueSignal(input, sessionId, message, signal, 'always');
      admitOnce(sessionId);
      return queuedResult(sessionId);
    }
    const { queueId } = await queue.enqueueSignalInterrupt({
      sessionId,
      userId: input.userId,
      content: message,
      watcherId: signal.watcherId,
      triggeredAt: signal.triggeredAt,
      // kind 必须透传：队列层用它把 CHECK 排查触发排除在合并身份之外（V243）
      kind: signal.kind,
    });
    await this.notifyQueueChanged(sessionId, input.userId);
    // admitOnce 不能漏：排查触发只认 onAdmitted，漏调会让排查会话 60 秒后误判「未能启动」
    admitOnce(sessionId);
    if (this.deps.interruptQueued == null) {
      console.warn(`哨兵插队打断未装配，消息留在队首由队列消费, sessionId=${sessionId}, queueId=${queueId}`);
      return queuedResult(sessionId);
    }
    try {
      this.deps.interruptQueued(sessionId, input.userId, queueId);
    } catch (e) {
      console.warn(`哨兵插队打断启动失败, sessionId=${sessionId}, queueId=${queueId}: ${e instanceof Error ? e.message : String(e)}`);
    }
    return queuedResult(sessionId);
  }

  /** 哨兵入队：merged/inserted 已提交（提交后刷新队列快照），miss 表示未写任何数据。 */
  private async enqueueSignal(
    input: OpenRunInput, sessionId: number, message: string, signal: OpenRunSignal, mode: SignalEnqueueMode,
  ): Promise<SignalEnqueueOutcome> {
    const outcome = await this.deps.messageQueueService.enqueueSignal({
      sessionId,
      userId: input.userId,
      content: message,
      watcherId: signal.watcherId,
      triggeredAt: signal.triggeredAt,
      // kind 必须透传：队列层用它把 CHECK 排查触发排除在合并之外（V243）
      kind: signal.kind,
    }, mode);
    if (outcome !== 'miss') await this.notifyQueueChanged(sessionId, input.userId);
    return outcome;
  }

  /** 队列刷新推送：失败只记录会话与错误（不打印正文），不回滚已经提交的触发。 */
  private async notifyQueueChanged(sessionId: number, userId: number): Promise<void> {
    if (this.deps.onQueueChanged == null) return;
    try {
      await this.deps.onQueueChanged(sessionId, userId);
    } catch (e) {
      console.warn(`队列刷新推送失败, sessionId=${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** 准入段（锁内）：接收模型偏好、置 RUNNING 并落 USER 消息。 */
  private async prepareExecution(input: OpenRunInput, sessionId: number, session: Session, latest: Session):
    Promise<PreparedExecution> {
    // 未显式携带模型的开放触发：偏好优先于会话旧模型（复用会话时 session.model_id 往往非空）。
    const preferenceModelId = await this.deps.userAgentModelService?.resolveForUser(input.userId, latest.agentId) ?? null;
    if (preferenceModelId != null) {
      await this.deps.sessionService.updateModelId?.(sessionId, preferenceModelId);
      session.modelId = preferenceModelId;
    }

    const executionId = randomUUID();
    const startedAt = Date.now();
    await this.deps.sessionService.updatePhase(sessionId, 'RUNNING');
    let savedMessage: Message;
    try {
      savedMessage = await this.deps.sessionService.saveMessage(sessionId, 'USER', input.message, null, null, null, 0, null);
    } catch (e) {
      await this.deps.sessionService.updatePhase(sessionId, 'IDLE').catch(() => undefined);
      throw e;
    }
    return { executionId, startedAt, savedMessage };
  }

  /** 执行段（会话锁外）：跑 Agent 并回读真实终态。 */
  private async completeExecution(
    input: OpenRunInput, sessionId: number, session: Session, prepared: PreparedExecution,
  ): Promise<OpenRunResult> {
    const { executionId, startedAt, savedMessage } = prepared;
    let terminalPhase: 'COMPLETED' | 'FAILED' | 'CANCELLED';
    if (this.deps.liveExecution != null) {
      // liveExecution 内部吞掉失败/取消，回读真实终态。
      // 哨兵触发透传 watcherId（方案 2026-12-19 §4.1）：触发卡据此展示「信号哨兵「名称」触发」。
      const signal = input.source === 'SIGNAL' ? normalizeSignal(input.signal) : null;
      await this.deps.liveExecution(session, input.userId, executionId, savedMessage, startedAt, null, input.source,
        input.source === 'SIGNAL' ? { kind: 'SIGNAL', refId: signal?.watcherId ?? null } : null);
      const after = await this.deps.sessionService.getSession(sessionId);
      const actual = after.phase;
      terminalPhase = actual === 'FAILED' || actual === 'CANCELLED' ? actual : 'COMPLETED';
    } else {
      await this.deps.harnessService.executeFromEvent(sessionId, executionId, noopListener());
      await this.deps.taskTerminalService.finishExecution(sessionId, input.userId, 'COMPLETED', executionId, undefined, input.source);
      terminalPhase = 'COMPLETED';
    }
    return { sessionId, messageId: savedMessage.id ?? null, queued: false, terminalPhase };
  }
}

interface PreparedExecution {
  executionId: string;
  startedAt: number;
  savedMessage: Message;
}
