import { randomUUID } from 'node:crypto';
import { harnessLog } from '../log.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import { boolish, wsEvent } from '../deps.js';
import type {
  ActivityService, LlmModelMapper, Session, SessionActivityHeartbeat, SessionMapper,
  SessionService, StreamingWsRegistry, TaskTerminalService,
} from '../deps.js';
import type { AgentEventListener } from './agent-event-listener.js';
import { AgentExecutorRejectedError } from './agent-executor.js';
import type { AgentLoop } from './agent-loop.js';
import type { HarnessService } from './harness-service.js';
import { CompositeAgentEventListener } from './composite-agent-event-listener.js';
import type { SessionTodoMapper } from '../todo/session-todo.mapper.js';
import type { SubagentRecoveryCoordinator } from '../delegate/subagent-recovery-coordinator.js';
import {
  deployDrainSec,
  isRecentDeployLock,
  isSessionActiveDuringDeploy,
  parseSqlDateTime,
  readActiveBackendPort,
  readDeployLock,
  shouldDeferAllRecoveryDuringDeploy,
} from './deploy-lock.js';
import { stripCitationMarkers } from '../../session/util/citation-markers.js';
import { isDeployResumingPhase } from './deploy-interrupt.js';

export interface RecoveryExtraListener extends AgentEventListener {
  /** 恢复续跑被取消时的终态通知（如飞书进度卡片 PATCH「已取消」）。 */
  cancel?(interrupted?: boolean): Promise<boolean>;
  /** 恢复续跑成功结束时的终态通知（如飞书进度卡片 PATCH「已完成」）。 */
  complete?(finalContent: string): Promise<boolean>;
  /** 恢复续跑失败时的终态通知（如飞书进度卡片 PATCH「已失败」）。 */
  fail?(message: string): Promise<boolean>;
}

/** 批量恢复单会话受理结果：accepted 为空壳，skipped 携带原因（§4.7）。 */
export type FailedRecoverySubmitOutcome =
  | { kind: 'accepted' }
  | { kind: 'skipped'; reason: 'NOT_FAILED' | 'LOCAL_MODE' | 'ALREADY_RUNNING' | 'RECOVERING' | 'EXECUTOR_BUSY' | 'SUBMIT_FAILED' };

/** 恢复续跑结果：终态相位 + 是否挂上了渠道卡片续更监听（供降级推送判定，§4.8）。 */
export interface RecoveryRunOutcome {
  terminalPhase: 'COMPLETED' | 'FAILED' | 'CANCELLED';
  hadExtraListeners: boolean;
}

// selectByPhase 和 selectById 都读取 session 全行；调度字段不属于通用的 harness Session 接口。
function dispatchBlocksRecovery(session: Session): boolean {
  // 唤醒即使租约已过期也只能由调度器处置，不能重放用户消息。
  if ('dispatchKind' in session && session.dispatchKind === 'RESULT_WAKE') return true;
  if (!('dispatchLeaseUntil' in session) || session.dispatchLeaseUntil == null) return false;
  const until = session.dispatchLeaseUntil;
  const expiry = typeof until === 'string' ? parseSqlDateTime(until) : until;
  return expiry instanceof Date && expiry.getTime() > Date.now();
}

export class CrashRecoveryRunner {
  private deferredTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private sweeping = false;
  private missingActivePortLogged = false;
  /**
   * 初始扫描时被推迟恢复的会话快照。蓝绿部署下延迟恢复首次只重放该快照，不重新扫描
   * DB——否则会把「重启后刚创建并正在活跃执行的会话」误判为崩溃遗留的 RUNNING 会话，
   * 对同一会话再次启动一次 harness 执行，造成消息重复执行。
   * 快照重放完成后（runPass 内）会触发一次全库补扫（deferredScan），此时部署窗口
   * 已过、旧实例已停，补扫兜住「窗口内新建、随后随旧实例排空死亡」的漏网会话。
   */
  private deferredCandidates: Session[] = [];
  /** 延迟恢复是否已完成快照后的全库补扫（仅补扫一次，避免把活跃会话误判为遗留）。 */
  private deferredScan = false;
  /**
   * 本实例正在恢复中的会话。延迟恢复的「快照重放」与随后的「全库补扫」两轮可能命中同一会话：
   * 首轮恢复已把 phase 置回 RUNNING，recoverSession 的 phase 重查无法识别，会对同一会话
   * 并发跑两次 harness 执行（同一批消息重复执行、终态互相覆盖）。
   */
  private readonly recovering = new Set<number>();
  /** 快照重放与全库补扫的间隔秒数：补扫前旧实例 drain 必须已收尾。 */
  private static readonly RESCAN_DELAY_SEC = 15;
  /**
   * 孤儿会话巡检间隔。启动期的一次性扫描（run/deferred）只能覆盖"扫描那一刻已存在"的
   * 遗留会话；会话可能是扫描窗口之后才在旧实例上进入 RUNNING 的（消息落到待排空实例），
   * 此时必须靠周期巡检兜住——它不依赖"旧实例几秒后死"这一时序假设。
   */
  private static readonly ORPHAN_SWEEP_INTERVAL_SEC = 30;
  /**
   * RUNNING 会话被判定为孤儿所需的静默时长。必须显著大于心跳间隔（30s），
   * 否则会把"另一实例正在执行、只是恰好未刷新"的会话抢过来重复执行。
   * RESUMING 是显式中断标记，不受此阈值约束。
   */
  private static readonly RUNNING_ORPHAN_STALE_SEC = 120;
  /**
   * RESUMING 会话被判定为孤儿所需的静默时长。标记方（排空中的旧实例）可能刚刚写入
   * RESUMING 而进程尚未退出，其执行的心跳仍在刷新 last_activity_at（`touchLastActivity`
   * 对 RUNNING/RESUMING 都会写）。阈值取得比心跳间隔（30s）大，确保"静默"意味着
   * 那个仍在收尾的实例真的没了，避免两边同时跑同一会话。
   */
  private static readonly RESUMING_ORPHAN_STALE_SEC = 45;
  /**
   * 巡检对"部署仍在进行"的让路上限 = 排空窗口 + 本余量。超过即认为 drain 脚本已异常
   * （例如没写成 `drained`），不再无限让路，否则孤儿会话会被压住 15 分钟。
   */
  private static readonly DEPLOY_SWEEP_GRACE_SEC = 60;
  /** deferred pass 被部署窗口推迟后的重试间隔（重试本身不查库，成本很低）。 */
  private static readonly DEFERRED_RETRY_DELAY_SEC = 15;
  /** 崩溃恢复允许进入的相位（现有行为，不得改动）。 */
  private static readonly DEFAULT_ALLOWED_PHASES: readonly string[] = ['RUNNING', 'RESUMING'];
  /**
   * 批量恢复失败会话允许进入的相位：仅 FAILED，且重查时仍要求 FAILED——
   * 预览到执行之间用户可能已手动重试（phase 变 RUNNING）或会话被收尾，重查是最后一道闸（§4.7 L2）。
   */
  private static readonly FAILED_ALLOWED_PHASES: readonly string[] = ['FAILED'];

  constructor(
    private readonly sessionMapper: SessionMapper,
    private readonly sessionService: SessionService,
    private readonly taskTerminalService: TaskTerminalService,
    private readonly harnessService: HarnessService,
    private readonly agentLoop: AgentLoop,
    private readonly registry: StreamingWsRegistry,
    private readonly activityService: ActivityService,
    private readonly activityHeartbeat: SessionActivityHeartbeat,
    private readonly sessionTodoMapper: SessionTodoMapper,
    private readonly llmModelMapper: LlmModelMapper,
    private readonly runtimeDir: string,
    private readonly agentExecutor: { submit(fn: () => Promise<void>): void } = {
      submit: (fn) => { void fn(); },
    },
    private readonly onExecutionFinished?: (sessionId: number, userId: number, phase: 'COMPLETED' | 'FAILED' | 'CANCELLED') => Promise<void>,
    private readonly subagentCoordinator?: SubagentRecoveryCoordinator,
    /** 恢复续跑时的额外事件监听（如飞书进度卡片续更）；返回 null 表示该会话无需额外监听。 */
    private readonly createExtraListeners?: (sessionId: number, userId: number | null, executionId: string) => Promise<RecoveryExtraListener | null>,
    /**
     * 本实例内存中是否正在执行该会话（如 AgentLoop 已挂 cancel flag）。
     * 延迟全库补扫据此排除「本实例正常执行中」的会话——它们 phase 同样是 RUNNING，
     * 仅凭 DB 无法与崩溃遗留区分，不排除会对同一会话并发跑两次执行。
     */
    private readonly isSessionLocallyActive?: (sessionId: number) => boolean,
    /** 本实例监听的后端端口；与 active-backend-port 一致时才允许执行孤儿巡检。 */
    private readonly selfPort?: number,
    /**
     * LOCAL 会话执行端可达性判定（恢复前预检）。可选以兼容既有装配与单测；
     * 缺省时视为可达，恢复按原路径走（由技能同步处自然失败）。
     */
    private readonly localToolSessions?: { isConnected(sessionId: number | null): Promise<boolean> },
    /**
     * 崩溃恢复已提交终态后，代际安全地释放旧实例遗留的 dispatch 租约
     * （技术方案 2026-12-29 D4/D5）。入参 runId 为恢复开始时快照的 activeRunId；
     * outcome 取释放前重查到的已提交终态。实现必须复用 dispatch.finish 的 CAS：
     * runId 不匹配时静默 0 行返回，不得抛错打断收尾。
     */
    private readonly releaseDispatch?: (
      sessionId: number,
      recoveredRunId: string,
      outcome: 'COMPLETED' | 'FAILED' | 'CANCELLED',
    ) => Promise<void>,
  ) {}

  async run(): Promise<void> {
    await this.runPass(false);
  }


  /**
   * 启动孤儿会话巡检。与启动期的一次性恢复不同，它周期性复查 DB，
   * 兜住"恢复扫描窗口之后才进入 RUNNING"的漏网会话（消息落到待排空实例的典型时序）。
   */
  startPeriodicSweep(): void {
    if (this.sweepTimer != null) return;
    this.sweepTimer = setInterval(() => {
      void this.sweepOrphans().catch((e) => harnessLog('error', 'Orphan session sweep failed', e));
    }, CrashRecoveryRunner.ORPHAN_SWEEP_INTERVAL_SEC * 1000);
    this.sweepTimer.unref?.();
  }

  /** 停止巡检；同时取消尚未触发的延迟恢复 pass，避免进程关闭后仍去访问已关闭的 DB。 */
  stopPeriodicSweep(): void {
    if (this.sweepTimer != null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.deferredTimer != null) {
      clearTimeout(this.deferredTimer);
      this.deferredTimer = null;
    }
  }

  /**
   * 孤儿会话巡检（单次）。
   * 只有承接流量的实例执行，且部署进行中必须让路——排空中的旧实例仍可能在跑会话，
   * 此时抢过来会并发重复执行。RESUMING 是"执行被中断、等待恢复"的显式标记，立即可恢复；
   * RUNNING 无法与"别的实例正在跑"区分，必须等静默超过阈值。
   */
  async sweepOrphans(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      if (!this.isActiveInstance()) return;
      if (this.isDeployBlockingSweep()) return;
      const blocked = await this.listCoordinatorBlocked();
      const candidates = await this.collectOrphanCandidates(blocked);
      if (candidates.length === 0) return;
      harnessLog('warn', `Found ${candidates.length} orphan session(s) outside deploy window, initiating recovery`);
      for (const session of candidates) this.agentExecutor.submit(() => this.recoverSession(session));
    } finally {
      this.sweeping = false;
    }
  }

  private isActiveInstance(): boolean {
    if (this.selfPort == null) return false;
    const active = readActiveBackendPort(this.runtimeDir);
    if (active != null) return active === this.selfPort;
    // 单实例/非蓝绿安装（start-backend.sh、Docker 首次启动）不写 active-backend-port：
    // 此时没有第二个实例可抢，允许照常巡检（部署窗口仍由 isDeployBlockingSweep 挡住）。
    // 缺失即停摆会让修复在单实例环境静默失效。
    const lock = readDeployLock(this.runtimeDir);
    if (lock != null && lock.oldPort === this.selfPort) {
      // 端口文件缺失时无法用 active-backend-port 判断谁是承接方；此时若本实例正是被替换掉的
      // 旧端口，就不能巡检，否则会与新实例并发重跑同一批会话（drain 脚本被跳过时会走到这里）。
      return false;
    }
    if (!this.missingActivePortLogged) {
      this.missingActivePortLogged = true;
      harnessLog('info', `active-backend-port missing under ${this.runtimeDir}; treating port ${this.selfPort} as the only instance for orphan sweep`);
    }
    return true;
  }

  /**
   * 巡检视角的"部署仍在进行"判定：超过排空窗口后不再无限让路。
   * drain 脚本异常时不会写 `drained`，状态可能永远停在 `switched`，
   * 若只按状态判断，孤儿巡检会被压住最长 `DEPLOY_LOCK_MAX_AGE_SEC`（15 分钟），
   * 用户侧就是"消息一直是没反应"。
   */
  private isDeployBlockingSweep(): boolean {
    const lock = readDeployLock(this.runtimeDir);
    if (!shouldDeferAllRecoveryDuringDeploy(lock)) return false;
    const elapsedSec = Math.floor(Date.now() / 1000) - (lock?.startedAt ?? 0);
    return elapsedSec <= deployDrainSec(lock) + CrashRecoveryRunner.DEPLOY_SWEEP_GRACE_SEC;
  }

  /** 只读查询被在途子代理执行占用的会话；查询失败按"无阻塞"处理，避免巡检整体失效。 */
  private async listCoordinatorBlocked(): Promise<Set<number>> {
    if (this.subagentCoordinator == null) return new Set<number>();
    try {
      return await this.subagentCoordinator.listBlockedSessionIds();
    } catch (e) {
      harnessLog('warn', 'Failed to list subagent-blocked sessions for orphan sweep', e);
      return new Set<number>();
    }
  }

  private async collectOrphanCandidates(blocked: Set<number>): Promise<Session[]> {
    const candidates = await this.collectCandidates(blocked, true);
    const now = Date.now();
    return candidates.filter((session) => {
      const threshold = session.phase === 'RESUMING'
        ? CrashRecoveryRunner.RESUMING_ORPHAN_STALE_SEC
        : CrashRecoveryRunner.RUNNING_ORPHAN_STALE_SEC;
      const last = parseSqlDateTime(session.lastActivityAt);
      if (last == null) return true;
      return (now - last.getTime()) / 1000 >= threshold;
    });
  }

  /**
   * 启动期一次性 pass（deferred=false）与部署后的延迟恢复 pass（deferred=true）。
   *
   * deferred pass（快照重放 + 全库补扫）必须等"旧实例确实已消失"才能执行：它的候选来自
   * 「部署窗口内仍活跃的会话」快照，而快照重放不做静默校验，若在旧实例仍存活时执行，
   * 就会与旧实例正在跑的执行并发重跑同一会话（补写 tool output + 双跑）。
   * 因此这里与孤儿巡检共用同一把闸门；被推迟时重新排期，不推进 deferredScan 阶段。
   */
  private async runPass(deferred: boolean): Promise<boolean> {
    if (deferred && (!this.isActiveInstance() || this.isDeployBlockingSweep())) {
      harnessLog(
        'info',
        `Postponing deferred crash recovery: deploy still in flight or this instance is not serving traffic (status=${readDeployLock(this.runtimeDir)?.status ?? 'none'})`,
      );
      this.scheduleDeferredRecovery(CrashRecoveryRunner.DEFERRED_RETRY_DELAY_SEC);
      return false;
    }
    const deployLock = readDeployLock(this.runtimeDir);
    const recentDeploy = isRecentDeployLock(deployLock);
    const deferAll = !deferred && shouldDeferAllRecoveryDuringDeploy(deployLock);
    const skipDeployActive = !deferred && recentDeploy;
    // 蓝绿部署窗口内不得执行子代理协调器恢复：协调器会直接 claim RUNNING 中的
    // 子代理 execution 并重跑父会话，绕过 deploy defer 守卫导致新旧实例对同一会话
    // 双实例并发执行。统一推迟到 deferred pass（此时 deployLock 已过窗口）。
    const deferCoordinator = !deferred && (deferAll || skipDeployActive);
    const blocked = !deferCoordinator && this.subagentCoordinator
      ? await this.subagentCoordinator.schedule((session) => this.recoverSession(session))
      : new Set<number>();
    // 延迟恢复分两步：首次 pass 只重放初始扫描快照（deferredScan=false），避免把
    // 重启后新建的活跃会话误判为崩溃遗留；第二次 pass（deferredScan=true，旧实例
    // drain 收尾后触发）做全库补扫，兜住「部署窗口内新建、随旧实例排空死亡」的会话。
    const candidates = deferred && !this.deferredScan
      ? this.deferredCandidates
      : await this.collectCandidates(blocked, deferred && this.deferredScan);
    const { recover, skipped } = deferAll
      ? { recover: [], skipped: candidates }
      : this.partitionForDeploy(candidates, skipDeployActive, deployLock);

    if (deferAll && candidates.length > 0) {
      // 快照被推迟的会话，供延迟恢复复用，避免重新扫描 DB 误抓重启后新建的活跃会话。
      this.deferredCandidates = candidates;
      harnessLog(
        'info',
        `Deferring crash recovery for ${candidates.length} session(s) during blue-green deploy (status=${deployLock?.status})`,
      );
    } else if (skipped.length > 0) {
      // 蓝绿部署中仍在排空实例上活跃的会话：记录快照，延迟恢复只重试这批，不重新全库扫描。
      this.deferredCandidates = skipped;
      harnessLog(
        'info',
        `Skipping crash recovery for ${skipped.length} session(s) still active on draining instance during blue-green deploy`,
      );
    }
    // 部署窗口内必须调度一次延迟恢复，哪怕初始扫描候选为空：会话可能在旧实例上创建、
    // 恰在 drain 时才随旧实例被 kill，新实例启动时刻扫描根本看不到它（phase 尚未写入），
    // 只有延迟恢复的全库补扫能兜住这类漏网会话。
    if (!deferred && recentDeploy) {
      this.scheduleDeferredRecovery(deployDrainSec(deployLock));
    }

    if (recover.length === 0) return true;
    const label = deferred ? 'deferred' : 'initial';
    harnessLog('warn', `Found ${recover.length} sessions stuck in RUNNING after restart, initiating ${label} recovery`);
    for (const session of recover) this.agentExecutor.submit(() => this.recoverSession(session));
    return true;
  }

  /**
   * 从 DB 收集崩溃遗留的 RUNNING/RESUMING 会话候选（排除子代理、被协调器阻塞的会话），
   * 并按 session.id 去重。
   */
  private async collectCandidates(blocked: Set<number>, excludeLocallyActive = false): Promise<Session[]> {
    const running = this.sessionMapper.selectByPhase ? await this.sessionMapper.selectByPhase('RUNNING') : [];
    const resuming = this.sessionMapper.selectByPhase ? await this.sessionMapper.selectByPhase('RESUMING') : [];
    return [...running, ...resuming].filter((session, index, all) =>
      session.sessionType !== 'SUBAGENT'
      && session.id != null
      && !blocked.has(session.id)
      && !dispatchBlocksRecovery(session)
      // 本实例已在恢复中的会话：其 phase 被恢复流程置为 RUNNING，重查无法与「崩溃遗留」区分
      && !this.recovering.has(session.id)
      // 全库补扫时排除本实例正常执行中的会话：它们 phase 同样为 RUNNING，但并非崩溃遗留，
      // 纳入会对同一会话并发跑两次 harness 执行。
      && !(excludeLocallyActive && this.isSessionLocallyActive?.(session.id) === true)
      && all.findIndex((item) => item.id === session.id) === index);
  }

  private partitionForDeploy(
    candidates: Session[],
    skipDeployActive: boolean,
    deployLock: ReturnType<typeof readDeployLock>,
  ): { recover: Session[]; skipped: Session[] } {
    if (!skipDeployActive || deployLock == null) {
      return { recover: candidates, skipped: [] };
    }
    const recover: Session[] = [];
    const skipped: Session[] = [];
    for (const session of candidates) {
      if (isSessionActiveDuringDeploy(session, deployLock)) skipped.push(session);
      else recover.push(session);
    }
    return { recover, skipped };
  }

  private scheduleDeferredRecovery(delaySec: number): void {
    if (this.deferredTimer != null) return;
    harnessLog('info', `Scheduling deferred crash recovery in ${delaySec}s after blue-green drain`);
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = null;
      // 第一步：重放初始扫描快照（此时 deferredScan 仍为 false，runPass 用快照作候选）。
      void this.runPass(true).then((ran) => {
        // 被推迟（部署仍在进行/本实例未承接流量）时不推进阶段：由 runPass 自行重新排期。
        if (!ran) return;
        // 第二步：快照重放完成后置位并延迟一轮全库补扫——此时旧实例 drain 已收尾，
        // 补扫才能安全捕获窗口内新建、随旧实例排空死亡但不在快照里的会话。
        if (!this.deferredScan) {
          this.deferredScan = true;
          this.deferredTimer = setTimeout(() => {
            this.deferredTimer = null;
            void this.runPass(true).catch((e) => harnessLog('error', 'Post-drain crash rescan failed', e));
          }, CrashRecoveryRunner.RESCAN_DELAY_SEC * 1000);
        }
      }).catch((e) => {
        harnessLog('error', 'Deferred crash recovery failed', e);
        // 异常也要重新排期：否则这次部署的补扫从此丢失（会话只能等下一轮重启）。
        this.scheduleDeferredRecovery(CrashRecoveryRunner.DEFERRED_RETRY_DELAY_SEC);
      });
    }, delaySec * 1000);
  }

  private async recoverSession(snapshot: Session): Promise<void> {
    const sessionId = snapshot.id!;
    // 同一实例内的恢复去重：延迟恢复的快照重放与全库补扫两轮可能命中同一会话，
    // 首轮已把 phase 置回 RUNNING，靠下面的 phase 重查无法拦住并发第二次执行。
    if (this.recovering.has(sessionId)) {
      harnessLog('info', `Skip recovery for session ${sessionId}: recovery already in flight`);
      return;
    }
    this.recovering.add(sessionId);
    try {
      await this.runRecovery(snapshot, sessionId);
    } finally {
      this.recovering.delete(sessionId);
    }
  }

  /**
   * 批量恢复已被人工选中的失败会话。
   * 与崩溃恢复共用 runRecovery 的续跑流程，差异仅在于：
   *   1) 允许进入时 phase=FAILED（且任务开跑重查时仍要求 FAILED，防预览后状态变化）；
   *   2) 执行前额外校验「实例内不在恢复 / 不在跑」；
   *   3) 执行池拒绝（AgentExecutorRejectedError）以 skipped 回报而不是抛出。
   * 渠道卡片续更（createExtraListeners）照常挂载，与崩溃恢复完全一致。
   *
   * @param opts.onSessionFinished 单会话执行终态回调（供降级推送判定：完成且未挂卡片 → 推送最终回复）
   */
  async recoverFailedSessions(
    sessionIds: number[],
    opts: {
      onSessionFinished?: (
        sessionId: number,
        outcome: { phase: 'COMPLETED' | 'FAILED' | 'CANCELLED'; hadProgressCard: boolean },
      ) => Promise<void>;
    } = {},
  ): Promise<{ accepted: number[]; skipped: Array<{ id: number; reason: string }> }> {
    const accepted: number[] = [];
    const skipped: Array<{ id: number; reason: string }> = [];
    const seen = new Set<number>();
    for (const id of sessionIds) {
      // 请求内去重（§4.7 L1）；非法 id 直接忽略。
      if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
      seen.add(id);
      const skip = (reason: string): void => {
        harnessLog('info', `[failed-session-recovery] Session ${id}: skipped, reason=${reason}`);
        skipped.push({ id, reason });
      };
      // L3/L4：同一实例内在恢复中（提交后、开跑前的窗口由本 Set 兜住）。
      // 检查与占位必须同步相邻：中间若隔 await（如 selectById），两笔并发请求会在
      // 对方 add 之前都通过 has 检查，同一会话被提交两次（执行池多 worker 下并发双跑）。
      if (this.recovering.has(id)) {
        skip('RECOVERING');
        continue;
      }
      this.recovering.add(id);
      const releaseClaim = (): void => {
        this.recovering.delete(id);
      };
      // L2：执行前重查当前状态——预览后用户可能已手动重试或会话已收尾。
      let current: Session | null = null;
      try {
        current = await this.sessionMapper.selectById(id);
      } catch (e) {
        harnessLog('warn', `[failed-session-recovery] Session ${id}: reload failed, skipped`, e);
        releaseClaim();
        skip('NOT_FAILED');
        continue;
      }
      if (current == null || current.phase !== 'FAILED') {
        releaseClaim();
        skip('NOT_FAILED');
        continue;
      }
      if (current.executionMode === 'LOCAL') {
        // 服务端无法续跑 LOCAL 会话（工具在桌面端执行），预览已排除，此处兜底。
        releaseClaim();
        skip('LOCAL_MODE');
        continue;
      }
      // 本实例已在执行（AgentLoop 挂了 cancel flag）或任务已在跑：防并发双跑。
      if (dispatchBlocksRecovery(current) || this.isSessionLocallyActive?.(id) === true) {
        releaseClaim();
        skip('ALREADY_RUNNING');
        continue;
      }
      try {
        const session = current;
        this.agentExecutor.submit(() => this.runFailedRecovery(session, opts.onSessionFinished));
        accepted.push(id);
      } catch (e) {
        releaseClaim();
        skip(e instanceof AgentExecutorRejectedError ? 'EXECUTOR_BUSY' : 'SUBMIT_FAILED');
      }
    }
    return { accepted, skipped };
  }

  /** 批量恢复单会话的执行壳：claim 已在提交前持有，结束后释放并回报终态。 */
  private async runFailedRecovery(
    session: Session,
    onSessionFinished?: (
      sessionId: number,
      outcome: { phase: 'COMPLETED' | 'FAILED' | 'CANCELLED'; hadProgressCard: boolean },
    ) => Promise<void>,
  ): Promise<void> {
    const sessionId = session.id!;
    let outcome: RecoveryRunOutcome | null;
    try {
      outcome = await this.runRecovery(session, sessionId, CrashRecoveryRunner.FAILED_ALLOWED_PHASES);
    } finally {
      this.recovering.delete(sessionId);
    }
    if (outcome == null || onSessionFinished == null) return;
    try {
      await onSessionFinished(sessionId, {
        phase: outcome.terminalPhase,
        hadProgressCard: outcome.hadExtraListeners,
      });
    } catch (e) {
      harnessLog('warn', `[failed-session-recovery] Session ${sessionId}: post-finish callback failed`, e);
    }
  }

  private async runRecovery(
    snapshot: Session,
    sessionId: number,
    allowedPhases: readonly string[] = CrashRecoveryRunner.DEFAULT_ALLOWED_PHASES,
  ): Promise<RecoveryRunOutcome | null> {
    const userId = snapshot.userId ?? null;
    let extra: RecoveryExtraListener | null = null;
    // 恢复前重查当前状态：候选来自启动时（或延迟恢复的初始）快照，蓝绿排空期间
    // 会话可能已被旧实例正常收尾进入终态，直接重放会把已完成会话误判为 FAILED。
    const current = await this.sessionMapper.selectById(sessionId);
    // 排队期间可能已切换为唤醒或续租；在 try/finally 前退出，连心跳、队列和批量终态回调也不能碰。
    if (current != null && dispatchBlocksRecovery(current)) return null;
    if (current == null || !allowedPhases.includes(current.phase ?? '')) {
      harnessLog('info', `Skip recovery for session ${sessionId}: current phase=${current?.phase ?? 'deleted'}`);
      return { terminalPhase: 'FAILED', hadExtraListeners: false };
    }
    const session = current;
    // 旧实例被强杀时遗留的调度 runId；恢复不 tryStart，该值在本次恢复期间稳定。
    // mapper 整行经 toCamel 返回（键为 activeRunId）；Session 接口未声明该字段，结构断言读取。
    const recoveredRunId =
      (current as Session & { activeRunId?: string | null }).activeRunId ?? null;
    let released = false;
    // 释放旧实例遗留的 dispatch 占用（技术方案 2026-12-29 D4/D5）：紧跟 finishExecution 返回后调用，
    // 早于 extra.* 与 finally 的 onExecutionFinished；只在已提交终态上释放，RESUMING/活动相位跳过。
    const releaseOnce = async (): Promise<void> => {
      if (released || recoveredRunId == null || this.releaseDispatch == null) return;
      released = true;
      try {
        const phase = (await this.sessionService.getSession(sessionId)).phase;
        if (phase !== 'COMPLETED' && phase !== 'FAILED' && phase !== 'CANCELLED') return;
        harnessLog('info', `Session ${sessionId}: releasing recovered dispatch run=${recoveredRunId} outcome=${phase}`);
        await this.releaseDispatch(sessionId, recoveredRunId, phase);
      } catch (e) {
        harnessLog('warn', `release dispatch after recovery failed sid=${sessionId}`, e);
      }
    };
    const executionId = randomUUID();
    // 恢复续跑的实际终态：默认 FAILED，供收尾回调（onExecutionFinished）按终态决定队列是否接力消费。
    let terminalPhase: 'COMPLETED' | 'FAILED' | 'CANCELLED' = 'FAILED';
    // 部署排空复用取消标记停循环，但相位已是 RESUMING。不能 PATCH 卡片为已取消，
    // 也不能走终态回调（那会删进度卡映射、按失败/取消收敛定时任务并接力队列）。
    let deployResume = false;
    try {
      // LOCAL 会话恢复前先确认执行端可达：设备离线时恢复跑起来也只会在技能同步处失败，
      // 而失败路径会把 60 秒等待、错误横幅一起带给用户。提前判定可直接给出可执行文案。
      // 放在 try 内：这条 FAILED 终态也必须走下面的 finally 收尾（定时任务运行记录收敛、
      // IM 队列接力），与异常 / 成功路径口径一致。
      if (session.executionMode === 'LOCAL' && !(await this.isLocalTargetReachable(sessionId))) {
        const reason = '本地执行端未连接（桌面端 / mao-agent 未连接或已掉线），恢复执行已取消；请启动客户端后重试';
        harnessLog('warn', `Session ${sessionId}: recovery skipped, local target unreachable`);
        await this.taskTerminalService.finishExecution(sessionId, userId, 'FAILED', executionId, reason);
        await releaseOnce();
        this.notifyClient(userId, sessionId, 'FAILED', undefined, session.sessionType, session.sharedWorkspaceId != null);
        return { terminalPhase: 'FAILED', hadExtraListeners: false };
      }
      const deleted = await this.sessionService.cleanupIncompleteTail(sessionId);
      if (deleted > 0) {
        harnessLog('info', `Session ${sessionId}: filled ${deleted} missing tool output(s)`);
      }
      await this.sessionService.updatePhase(sessionId, 'RESUMING');
      this.notifyClient(userId, sessionId, 'RUNNING', executionId, session.sessionType, session.sharedWorkspaceId != null);
      const cancelFlag = this.agentLoop.registerCancelFlag(sessionId);
      const { WsStreamingEventListener } = await import('../../session/ws/ws-streaming-event-listener.js');
      const listener = new WsStreamingEventListener({
        registry: this.registry as never,
        activityService: this.activityService as never,
        activityHeartbeat: this.activityHeartbeat,
        sessionTodoMapper: this.sessionTodoMapper,
        sessionService: this.sessionService as never,
      }, sessionId, userId ?? 0, executionId, await this.resolveSupportsVision(session), session.sharedWorkspaceId != null);
      // 挂载额外监听（如飞书进度卡片）：失败不阻断恢复，仅丢失该次续跑的卡片续更。
      try {
        extra = await this.createExtraListeners?.(sessionId, userId, executionId) ?? null;
      } catch (e) {
        harnessLog('warn', `Recovery extra listener failed for session ${sessionId}`, e);
      }
      harnessLog('info', `Session ${sessionId}: starting recovery execution`);
      await this.sessionService.updatePhase(sessionId, 'RUNNING');
      this.notifyClient(userId, sessionId, 'RUNNING', executionId, session.sessionType, session.sharedWorkspaceId != null);
      const executionListener = extra == null ? listener as never : CompositeAgentEventListener.of(listener, extra);
      // 恢复的是同一次执行（技术方案 2026-11-04 §5.8）：按持久化的运行身份续跑，缺失回落 owner。
      // resumedAfterInterrupt（技术方案 2026-12-19 §4.2-5）：崩溃恢复 / 批量失败恢复 / 子代理
      // 父会话恢复三场景全部经 runRecovery 收口，首轮请求统一注入中断告知。
      await this.harnessService.execute(
        sessionId, null, executionListener as never, cancelFlag,
        session.lastRuntimeUserId ?? null,
        { resumedAfterInterrupt: true },
      );
      if (cancelFlag.get()) {
        deployResume = await isDeployResumingPhase(
          async (id) => (await this.sessionService.getSession(id)).phase,
          sessionId,
        );
        if (!deployResume) {
          try { await extra?.cancel?.(); } catch (e) {
            harnessLog('warn', `Recovery extra cancel failed for session ${sessionId}`, e);
          }
          await this.taskTerminalService.finishExecution(sessionId, userId, 'CANCELLED', executionId);
          terminalPhase = 'CANCELLED';
          await releaseOnce();
        }
      } else {
        await this.taskTerminalService.finishExecution(sessionId, userId, 'COMPLETED', executionId);
        terminalPhase = 'COMPLETED';
        await releaseOnce();
        // 成功终态必须 PATCH 飞书进度卡片：执行中的 round/tool 事件不会把卡片收成「已完成」，
        // 漏掉 complete 会让蓝绿/重启后续跑成功后卡片永久停在「正在处理」。
        try { await extra?.complete?.(await this.latestAssistantReply(sessionId)); } catch (e) {
          harnessLog('warn', `Recovery extra complete failed for session ${sessionId}`, e);
        }
      }
      harnessLog('info', `Session ${sessionId}: recovery completed`);
    } catch (e) {
      // 恢复续跑异常：额外监听（如飞书卡片）同步收到 FAILED 终态，避免停留在「正在处理」。
      const failMessage = (e as Error).message ?? 'Recovery failed';
      try {
        if (extra?.fail != null) await extra.fail(failMessage);
        else extra?.onError(e);
      } catch { /* extra 已尽力 */ }
      harnessLog('error', `Recovery failed for session ${sessionId}`, e);
      terminalPhase = 'FAILED';
      try {
        await this.taskTerminalService.finishExecution(
          sessionId, userId, 'FAILED', executionId, failMessage);
      } catch { /* ignore */ }
      await releaseOnce();
    } finally {
      this.agentLoop.removeCancelFlag(sessionId);
      this.activityHeartbeat.clear(sessionId);
      if (userId != null && !deployResume) {
        try {
          await this.onExecutionFinished?.(sessionId, userId, terminalPhase);
        } catch (e) {
          harnessLog('warn', `Auto-consume after recovery failed for session ${sessionId}`, e);
        }
      }
    }
    // hadExtraListeners：渠道卡片续更监听是否挂载成功——无卡片会话完成后的降级推送据此判定（§4.8）。
    return { terminalPhase, hadExtraListeners: extra != null };
  }

  /** LOCAL 会话的执行端是否可达：绑定设备在线，或（未绑定时）存在可用的本地客户端连接。 */
  private async isLocalTargetReachable(sessionId: number): Promise<boolean> {
    if (this.localToolSessions == null) return true;
    try {
      return await this.localToolSessions.isConnected(sessionId);
    } catch (e) {
      harnessLog('warn', `Local target reachability check failed for session ${sessionId}`, e);
      return true;
    }
  }

  private notifyClient(userId: number | null, sessionId: number, phase: string, executionId?: string, sessionType?: string | null, fanout = false): void {
    if (userId == null) return;
    try {
      const isTerminal = phase === 'COMPLETED' || phase === 'FAILED' || phase === 'CANCELLED';
      const statusData: Record<string, unknown> = isTerminal
        ? { phase, unread: true }
        : { phase };
      statusData.sessionType = sessionType ?? 'NORMAL';
      // RUNNING 必须带上本次恢复执行的新 executionId：前端据此把陈旧的 activeExecutionId
      // 换掉，否则恢复执行的流式帧会被 isStaleExecution 当陈旧帧全部丢弃（进度卡住）。
      if (!isTerminal && executionId != null && executionId !== '') statusData.executionId = executionId;
      if (this.registry.sendToSessionAudience != null) {
        this.registry.sendToSessionAudience(sessionId, userId, wsEvent('session_status', sessionId, statusData), fanout);
        this.registry.sendToSessionAudience(sessionId, userId, wsEvent('session_list_update', sessionId, {
          phase,
          sessionType: sessionType ?? 'NORMAL',
        }), fanout);
      } else {
        this.registry.send(userId, wsEvent('session_status', sessionId, statusData));
        this.registry.send(userId, wsEvent('session_list_update', sessionId, {
          phase,
          sessionType: sessionType ?? 'NORMAL',
        }));
      }
    } catch { /* client may not be connected */ }
  }

  private async latestAssistantReply(sessionId: number): Promise<string> {
    // 只取最近 20 条 ASSISTANT（新→旧）：长会话上万条时不再全量加载，找最后一条有可见正文的回复。
    const messages = await this.sessionService.getLatestAssistantMessages?.(sessionId, 20) ?? [];
    for (const message of messages) {
      const text = this.sessionService.extractVisibleText?.(message.content ?? null) ?? message.content;
      if (text != null && text.trim() !== '') {
        // 渠道卡片不渲染来源区，[^n^] 标记原样露出会像没渲染干净的模板变量（与正常终态的
        // getLatestAssistantReply 同口径）
        return stripCitationMarkers(text);
      }
    }
    return '任务已完成。';
  }

  private async resolveSupportsVision(session: Session): Promise<boolean> {
    let model = session.modelId != null ? await this.llmModelMapper.selectById(session.modelId) : null;
    if (model == null && this.llmModelMapper.selectDefault) {
      model = await this.llmModelMapper.selectDefault();
    }
    return boolish(model?.supportsVision) === true;
  }
}
