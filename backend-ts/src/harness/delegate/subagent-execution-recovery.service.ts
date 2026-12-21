import type { AtomicBoolean } from '../atomic-boolean.js';
import type { ChildLease } from './subagent-execution-lease.js';
import { background, current } from './subagent-result-ledger.js';
import { nowSql } from '../../common/datetime.js';

/** 桌面端重连 LOCAL 子代理的上限。超时后失败该子执行，避免父会话恢复被无限挂起。 */
const LOCAL_RECOVERY_CONNECT_WAIT_MS = 60_000;
import type { SubagentExecution } from '../../session/types.js';
import type { AgentLoop } from '../core/agent-loop.js';
import type { Message, Session, SessionCompactionService, SessionMapper, SessionService } from '../deps.js';
import type { LocalToolSessionRegistry } from '../local/local-tool-session-registry.js';
import { harnessLog } from '../log.js';
import type { AgentExecutionContext } from '../core/agent-execution-context.js';
import type { AgentDefinition, AgentDefinitionRegistry } from './agent-definition-registry.js';
import type { SubagentExecutionMapper } from './subagent-execution.mapper.js';
import type { SubAgentVisibilityService } from './subagent-visibility-service.js';

export class SubagentExecutionRecoveryService {
  constructor(
    private readonly executionMapper: SubagentExecutionMapper,
    private readonly sessionMapper: SessionMapper,
    private readonly sessionService: SessionService,
    private readonly compactionService: SessionCompactionService,
    private readonly definitionRegistry: AgentDefinitionRegistry,
    private readonly buildSubContext: (childSession: Session, definition: AgentDefinition) => Promise<AgentExecutionContext>,
    private readonly agentLoop: AgentLoop,
    private readonly visibilityService: SubAgentVisibilityService,
    private readonly localRegistry: LocalToolSessionRegistry,
    private readonly localConnectWaitMs = LOCAL_RECOVERY_CONNECT_WAIT_MS,
  ) {}

  async recover(execution: SubagentExecution): Promise<void> {
    if (execution.id == null || execution.childSessionId == null) return;
    if (!['RUNNING', 'RECOVERING'].includes(execution.status ?? '')) return;
    const parent = execution.parentSessionId != null
      ? await this.sessionMapper.selectById(execution.parentSessionId) : null;
    if (!current(parent, execution)) return;
    // 所有恢复副作用（包括失败收敛）必须排在认领之后，不能使用扫描到的旧持有者令牌。
    if (!(await this.executionMapper.claimRecovering(execution))) {
      harnessLog('info', `subagent_recovery_skip executionId=${execution.id} reason=claim_lost`);
      return;
    }
    const lease = this.executionMapper.keepAlive(execution);
    try {
      const child = await this.sessionMapper.selectById(execution.childSessionId);
      if (!background(execution) && isTerminal(parent.phase)) {
        const applied = await this.executionMapper.updateTerminal(execution, {
          status: 'CANCELLED', result: '子代理已随父会话取消', completedAt: nowSql(),
        });
        if (applied && child?.id != null && !isTerminal(child.phase)) {
          await this.sessionService.updatePhase(child.id, 'CANCELLED');
        }
        return;
      }
      if (!child) {
        await this.fail(execution, '子代理恢复失败：原子会话不存在');
        return;
      }
      const definition = this.definitionRegistry.getDefinition(execution.agentType ?? '');
      if (!definition) {
        await this.fail(execution, `子代理恢复失败：未知的子代理类型 ${execution.agentType ?? ''}`);
        return;
      }
      await this.recoverOwned(execution, parent, child, definition, lease);
    } finally {
      lease.close();
    }
  }

  private async recoverOwned(execution: SubagentExecution, parent: Session, child: Session,
    definition: AgentDefinition, lease: ChildLease): Promise<void> {
    let cancel: AtomicBoolean | undefined;
    harnessLog('info', `subagent_recovery_start executionId=${execution.id} parent=${execution.parentSessionId} child=${child.id} invocation=${execution.invocationType ?? 'legacy'}`);
    try {
      if (execution.cancelRequested) {
        if (await this.executionMapper.updateTerminal(execution, { status: 'CANCELLED', result: '后台子代理已取消' })) {
          await this.sessionService.updatePhase(child.id!, 'CANCELLED');
        }
        return;
      }
      const existingFinal = await this.findPersistedFinal(execution);
      if (existingFinal) {
        const status = terminalStatus(existingFinal.metadata);
        const applied = await this.executionMapper.updateTerminal(execution, {
          status, result: existingFinal.content ?? '(子代理未产生文本输出)',
          finalMessageId: existingFinal.id, completedAt: nowSql(),
        });
        if (applied) await this.sessionService.updatePhase(child.id!, status);
        return;
      }
      const compaction = await this.compactionService.loadValidated(child.id!);
      if (!await lease.check()) return;
      const boundary = this.compactionService.boundaryOf(compaction);
      await this.sessionService.cleanupIncompleteTailAfterId?.(child.id!, boundary);
      await this.sessionService.updatePhase(child.id!, 'RESUMING');
      const context = await this.buildSubContext(child, definition);
      if (!await lease.check()) return;
      cancel = this.agentLoop.registerCancelFlag(child.id!);
      lease.bind(cancel);
      context.cancelFlag = cancel;
      if (child.executionMode?.toUpperCase() === 'LOCAL') {
        if (parent.userId != null) {
          this.localRegistry.setTargetForSession(parent.id!, parent.userId, parent.targetDeviceId ?? null);
          this.localRegistry.setTargetForSession(child.id!, parent.userId, child.targetDeviceId ?? parent.targetDeviceId ?? null);
        }
        const connected = await this.waitForLocal(child.id!, cancel);
        if (!connected) throw new Error('LOCAL 客户端未在恢复等待期内连接');
      }
      if (!await lease.check()) return;
      const run = await this.visibilityService.executeVisible(child, context, cancel.get());
      if (!await lease.check()) return;
      const collector = run.collector;
      const cancelled = cancel.get();
      // 蓝绿排空复用取消标记停循环（DRAIN）：中断语义由下一轮恢复还原，台账不得落终态，
      // 否则 recover 只认 RUNNING/RECOVERING，恢复链路永久跳过（2026-12-21 部署排空事故）。
      // 保持 RECOVERING，租约关闭失效后由恢复协调器重新入队。
      if (cancelled && this.agentLoop.getCancelReason(child.id!) === 'DRAIN') return;
      const status = cancelled ? 'CANCELLED' : collector.error ? 'FAILED' : 'COMPLETED';
      let result = cancelled ? '后台子代理已取消' : collector.getResult();
      if (!result) {
        result = status === 'COMPLETED'
          ? '(子代理未产生文本输出)'
          : `子代理恢复失败：${collector.error instanceof Error ? collector.error.message : '子代理执行异常'}`;
        await this.sessionService.saveMessage(
          child.id!, 'ASSISTANT', result, collector.getThinkingContent(), null, null, 0,
          context.modelConfig?.id ?? null,
          status === 'FAILED' ? JSON.stringify({ subagentTerminalStatus: 'FAILED' }) : null,
        );
      }
      const final = await this.findLastAssistant(child.id!, execution.executionStartMessageId ?? 0);
      const applied = await this.executionMapper.updateTerminal(execution, {
        status, result, finalMessageId: final?.id ?? null,
        totalRounds: context.currentRound,
        totalPromptTokens: collector.totalUsage?.promptTokens ?? 0,
        totalCompletionTokens: collector.totalUsage?.completionTokens ?? 0,
        totalToolCalls: collector.toolCallCount,
        completedAt: nowSql(),
      });
      if (!applied) return;
      await this.visibilityService.finishSubagent(
        child.id!, parent.userId, status, run.executionId,
        status === 'FAILED' ? result : undefined,
      );
    } catch (error) {
      if (!await lease.check()) return;
      if (cancel?.get()) {
        if (this.agentLoop.getCancelReason(child.id!) === 'DRAIN') return;
        if (await this.executionMapper.updateTerminal(execution, { status: 'CANCELLED', result: '后台子代理已取消' })) {
          await this.sessionService.updatePhase(child.id!, 'CANCELLED');
        }
        return;
      }
      if (await this.fail(execution, `子代理恢复失败：${(error as Error).message}`)) {
        await this.visibilityService.finishSubagent(child.id!, parent.userId, 'FAILED', '', (error as Error).message);
      }
    } finally {
      if (cancel && this.agentLoop.getCancelFlag(child.id!) === cancel) {
        this.agentLoop.removeCancelFlag(child.id!);
        this.localRegistry.removeSession?.(child.id!);
      }
      harnessLog('info', `subagent_recovery_complete executionId=${execution.id}`);
    }
  }

  private async findPersistedFinal(execution: SubagentExecution): Promise<Message | null> {
    // 只采纳「本次尝试」产生的终态：消息 created_at 必须不早于本轮 startedAt。
    // 重试复用同一 execution 行，上一轮尝试的 finalMessageId 与 executionStartMessageId
    // 边界内的旧 ASSISTANT 消息都可能还躺在库里——采纳它们等于把用户已经放弃的旧结论
    // 当成本轮终态落库并跳过重跑。无法验证归属（缺 startedAt，或消息没有 created_at）
    // 时一律不采纳：重新执行永远正确，代价至多重跑一遍已经完成的工作。
    const ofThisAttempt = (message: Message): boolean =>
      execution.startedAt != null && message.createdAt != null && message.createdAt >= execution.startedAt;
    if (execution.finalMessageId != null) {
      const messages = await this.sessionService.getMessagesAfterId(execution.childSessionId!, execution.finalMessageId - 1);
      const found = messages.find((message) => message.id === execution.finalMessageId && message.role === 'ASSISTANT') ?? null;
      return found != null && ofThisAttempt(found) ? found : null;
    }
    if (execution.executionStartMessageId == null) return null;
    const messages = await this.sessionService.getMessagesAfterId(execution.childSessionId!, execution.executionStartMessageId);
    const lastAssistant = [...messages].reverse().find((message) => message.role === 'ASSISTANT' && !message.toolCalls) ?? null;
    return lastAssistant != null && ofThisAttempt(lastAssistant) ? lastAssistant : null;
  }

  private async findLastAssistant(childSessionId: number, startMessageId: number): Promise<Message | null> {
    const messages = await this.sessionService.getMessagesAfterId(childSessionId, startMessageId);
    return [...messages].reverse().find((message) => message.role === 'ASSISTANT' && !message.toolCalls) ?? null;
  }

  private async waitForLocal(
    childSessionId: number,
    cancel: { get(): boolean },
  ): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, this.localConnectWaitMs);
    while (!cancel.get()) {
      if (await this.localRegistry.isConnected(childSessionId)) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await sleep(Math.min(1000, remaining));
    }
    return false;
  }

  private async fail(execution: SubagentExecution, message: string): Promise<boolean> {
    if (!await this.executionMapper.updateTerminal(execution, {
      status: 'FAILED', result: message, completedAt: nowSql(),
    })) return false;
    const childId = execution.childSessionId;
    if (childId != null) {
      const existing = await this.findLastAssistant(childId, execution.executionStartMessageId ?? 0);
      if (!existing) {
        await this.sessionService.saveMessage(
          childId, 'ASSISTANT', message, null, null, null, 0, null,
          JSON.stringify({ subagentTerminalStatus: 'FAILED' }),
        );
      }
      await this.sessionService.updatePhase(childId, 'FAILED');
    }
    return true;
  }
}

function terminalStatus(metadata: string | null | undefined): 'COMPLETED' | 'FAILED' | 'CANCELLED' {
  if (!metadata) return 'COMPLETED';
  try {
    const status = (JSON.parse(metadata) as { subagentTerminalStatus?: string }).subagentTerminalStatus;
    return status === 'FAILED' || status === 'CANCELLED' ? status : 'COMPLETED';
  } catch {
    return 'COMPLETED';
  }
}

function isTerminal(phase: string | null | undefined): boolean {
  return phase === 'COMPLETED' || phase === 'FAILED' || phase === 'CANCELLED';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
