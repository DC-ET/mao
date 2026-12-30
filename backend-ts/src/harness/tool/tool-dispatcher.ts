import { harnessLog } from '../log.js';
import type { LlmModelConfig } from '../llm/chat-request.js';
import type { Session, SessionMapper, StreamingWsRegistry } from '../deps.js';
import { wsEvent } from '../deps.js';
import { sendToSessionAudienceCompat } from '../../session/ws/streaming-ws-registry.js';
import { isFeishuChannelSession } from './feishu-channel-tool.js';
import type { LocalToolExecutor } from '../local/local-tool-executor.js';
import type { LocalToolSessionRegistry } from '../local/local-tool-session-registry.js';
import { LOCAL_CLIENT_OFFLINE_TOOL_ERROR } from '../local/local-tool-session-registry.js';
import type { SessionTreeSignalPublisher } from '../approval/session-tree-signal-publisher.js';
import type { AskUserQuestionsRegistry } from './ask-user-questions-registry.js';
import { normalizeAskUserQuestionsArgs } from './ask-user-questions-normalize.js';
import { ToolCallContext } from './tool-call-context.js';
import type { DangerAssessor } from './danger-assessor.js';
import type { JevRiskAssessor, JevRiskResult } from './jev-risk-assessor.js';
import type { ApprovalModelResolver } from './approval-model-resolver.js';
import type { ProxyApprover } from './proxy-approver.js';
import type { Tool } from './tool.js';
import { callTool } from './tool.js';
import { sendToolRoundContext } from './impl/send-file-bytes.js';
import type { ToolRegistry } from './tool-registry.js';
import type { ToolDescriptor } from './tool-descriptor.js';
import type { ToolInvocation } from './tool-invocation.js';
import type { ToolResult, ToolApprovalMark } from './tool-result.js';
import { normalizeToolResult } from './tool-result.js';
import { permissionLevelFromString, type PermissionLevel } from './permission-level.js';
import type { BackgroundTaskManager } from '../core/background-task-manager.js';
import { parseObject } from './json.js';
import type { TaskNotificationDelivery } from '../../notification/task/types.js';
import { PENDING_ESCALATION_DELAY_MS } from '../../notification/task/delivery.service.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../../usage/llm-call-context.js';
import type { DockerToolRouter } from '../container/docker-tool-router.js';
import { isDockerOnlyTool } from '../container/docker-tool-router.js';
import type { ApprovalHint, ApprovalRuleFacade, ApprovalRuleMatchHit } from '../approval/approval-hint.js';
import { restoreMcpCallForLocal } from '../mcp/workingset/impl/mcp-call-tool.js';
import { errorText } from '../../common/errors.js';
import type { CloudApprovalGate } from '../cloud-approval/cloud-approval-gate.js';
import type { CloudApprovalRecentCall } from '../cloud-approval/cloud-approval-assessor.js';
import { denyKeyOf } from '../cloud-approval/cloud-approval-gate.js';

/**
 * 飞书进度卡上的提问表单。
 * 只有本会话正在执行的进度卡可以挂；挂上之后跳过离线 Webhook。
 */
export interface FeishuAskMount {
  hasRunningProgress(sessionId: number): boolean;
  /** 写入表单并刷新卡片。返回 true 表示卡片上已经带上这组提问。 */
  mount(sessionId: number, requestId: string, questions: Array<Record<string, unknown>>): Promise<boolean>;
  /** 这组提问结束（提交、超时、取消、另一端作答）后清掉表单。已不在时不得再刷一张执行中的卡。 */
  clearRequest(sessionId: number, requestId: string): void;
}

/** 提问（以及同一服务上的审批）等待外推。运行时传入 TaskNotificationDeliveryService。 */
export interface AskUserOfflineNotifier {
  prepareEscalation(input: {
    session: Session | null;
    phase: 'ASK_USER' | 'APPROVAL';
    requestId: string;
    delayMs: number;
  }): Promise<TaskNotificationDelivery | null>;
  suppressPending(delivery: TaskNotificationDelivery | null): Promise<void>;
}

/** 提问待答出站订阅分发（可选注入；失败由调用侧吞掉，不阻断提问等待）。 */
export type QuestionPendingDispatcher = (input: { userId: number; sessionId: number; requestId: string }) => void;

const ASK_USER_QUESTIONS = 'ask_user_questions';
const MCP_TOOL_PREFIX = 'mcp__';
/** 工作集模式的执行入口（LOCAL 需先还原成全名再下发桌面端）。 */
const MCP_CALL = 'mcp_call';
const SERVER_ONLY_TOOLS = new Set([
  'task_create', 'task_update', 'task_list', 'task_delete',
  'create_scheduled_task', 'update_scheduled_task', 'list_scheduled_tasks', 'get_scheduled_task', 'delete_scheduled_task',
  'spawn_subagent', 'subagent_followup', 'check_subagent', 'cancel_subagent', 'wait_subagents',
  'web_search', 'open_web_page', 'generate_image', 'edit_image',
  // 语音合成（技术方案 2026-11-27 §5.4.4）：模型凭证与 uploadDir 都在服务端，LOCAL 也不下发。
  'text_to_speech',
  // 用户消息文件化（技术方案 2026-10-29）：两种模式都由服务端读消息并决定落点，
  // LOCAL 会话的落盘再经 LocalToolExecutor 委托桌面端 write_local_text_file。
  'dump_user_messages',
  // Agent 静默问题上报（技术方案 2026-11-27）：服务端直连写库，无审批门，LOCAL 不下发桌面。
  'report_issue',
  // 统一发送图片 / 文件（2026-11-18-unified-send-media）：SERVER_ONLY，LOCAL 不再下发执行端
  'send_image', 'send_file',
  // mcp_describe 是纯本地查询（读会话缓存清单），两种执行模式都不进 LOCAL 委托分支。
  'mcp_describe',
  // 自定义 HTTP 工具（2026-10-20 方案二）：后端 fetch 直连，全模式无审批门，
  // 与 web_search / send_image 同口径；SSRF 判定是这条路径上的服务端强制闸口。
  'http_describe', 'http_call',
]);
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);
/**
 * 消费 SendBytesSupport（loadSendFileBytes → read_bytes）的工具全集（2026-11-07
 * 复合容器方案 §5.6）：这些工具在容器用户的执行路径上需要按轮快照的 agentId 路由
 * read_bytes。统一发送图片 / 文件后全部落在 SERVER_ONLY 分支（send_image / send_file /
 * edit_image），仍经 dispatchWithRoundAgent 注入。
 */
const SEND_BYTES_TOOLS = new Set([
  'send_image', 'send_file',
  'edit_image',
]);

/**
 * 执行期资源类工具（技术方案 2026-11-04 §5.5）：读/写按「运行身份」寻址
 * （产物目录、缓存、发送字节），与执行环境的文件视图保持一致。
 * 其余工具保持会话归属身份（task_*、定时任务、ask_user_questions、web_search、http_*）。
 */
const RUNTIME_SCOPED_TOOLS = new Set<string>([
  'dump_user_messages', 'open_web_page', 'generate_image', 'edit_image',
  'send_image', 'send_file', 'text_to_speech',
]);
/** host 模式文件工具（D10）：toolUserId 走运行身份，避免附件落到会话创建人目录。 */
const HOST_FILE_TOOLS = new Set(['read_file', 'write_file', 'edit_file', 'glob_search', 'grep_search']);

export class IllegalArgumentException extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IllegalArgumentException';
  }
}

/** AI 审批拍板结果。via=llm 审批模型；via=jev 前置决策（只会是 approved=true 的低风险放行）。 */
interface ApprovalVerdict {
  approved: boolean;
  reason: string;
  via: 'llm' | 'jev';
}

interface ApprovalDecision {
  needApproval: boolean;
  dangerReason: string | null;
  /** 仅 PROXY 级经 AI 拍板后非空；null/缺省表示未经过 AI 审批。 */
  llmVerdict?: ApprovalVerdict | null;
}

interface DispatchOutcome {
  raw: string;
  llmVerdict: ApprovalVerdict | null;
  /**
   * 规则放行的直通标记（V135）：命中规则即短路，不经 llmVerdict 推导。
   * 非 null 时 dispatchInvocation 直接把它落 ToolResult.approvalMark。
   */
  approvalMark?: ToolApprovalMark | null;
}

export class ToolDispatcher {
  constructor(
    private readonly toolRegistry: ToolRegistry,
    private readonly localToolExecutor: LocalToolExecutor,
    private readonly dangerAssessor: DangerAssessor,
    private readonly sessionMapper: SessionMapper,
    private readonly streamingWsRegistry: StreamingWsRegistry,
    private readonly askUserQuestionsRegistry: AskUserQuestionsRegistry,
    private readonly localToolSessionRegistry: LocalToolSessionRegistry,
    private readonly treeSignalPublisher: SessionTreeSignalPublisher,
    private readonly backgroundTaskManager?: BackgroundTaskManager | null,
    private readonly askUserOfflineNotifier?: AskUserOfflineNotifier | null,
    private readonly feishuAsk: FeishuAskMount | null = null,
    private readonly proxyApprover?: ProxyApprover | null,
    private readonly jevRiskAssessor?: JevRiskAssessor | null,
    private readonly approvalModelResolver?: ApprovalModelResolver | null,
    private readonly questionPendingDispatcher?: QuestionPendingDispatcher | null,
    /** 审批规则域（V135）：可选注入，未注入时行为与旧版完全一致（零规则查询）。 */
    private readonly approvalRules?: ApprovalRuleFacade | null,
    /** docker 运行时路由（技术方案 §5.7.1）：可选注入，host 模式 / 未注入时零行为差异。 */
    private readonly dockerRouter?: DockerToolRouter | null,
    /**
     * MCP 只读注解查询（工作集审批用）：fullToolName → 是否 readOnlyHint===true。
     * 可选注入，未注入时一律按可写处理（现状行为）。解析器需自行判断当前会话是否工作集模式——
     * 全量模式必须保持改造前「MCP 一律审批」的行为（设计 §5.6）。
     */
    private readonly mcpReadOnlyLookup?: ((sessionId: number | null, fullToolName: string) => boolean | Promise<boolean>) | null,
    /**
     * 云端审批门（2026-12-16 技术方案）：可选注入，未注入或 null 时零行为差异。
     * 插在所有执行分支之前，仅 CLOUD 生效；LOCAL 的审批仍走 shouldRequireApproval 链。
     */
    private readonly cloudApprovalGate?: CloudApprovalGate | null,
  ) {}

  /** 出站订阅分发：失败只 warn，不阻断提问等待。 */
  private dispatchQuestionPending(input: { userId: number; sessionId: number; requestId: string }): void {
    if (this.questionPendingDispatcher == null) return;
    try {
      this.questionPendingDispatcher(input);
    } catch (e) {
      harnessLog('warn', `question pending outbound dispatch failed: ${(e as Error).message}`);
    }
  }

  /**
   * Overloads match Java ToolDispatcher:
   * (name, args)
   * (name, args, workspace)
   * (name, args, mode, sessionId, workspace)
   * (name, args, mode, sessionId, workspace, perm, model)
   * (name, args, mode, sessionId, userId, workspace, perm, model)
   * (name, args, mode, sessionId, userId, workspace, perm, model, sessionTools)
   */
  dispatch(toolName: string, argumentsJson: string, a?: unknown, b?: unknown, c?: unknown, d?: unknown, e?: unknown, f?: unknown, g?: unknown, h?: unknown): Promise<string> | string {
    const n = arguments.length;
    if (n <= 2) return this.dispatchCloud(toolName, argumentsJson, null);
    if (n === 3) return this.dispatchCloud(toolName, argumentsJson, a as string | null);
    if (n === 5) {
      return this.dispatchFull(toolName, argumentsJson, a as string, b as number, null, c as string, null, null, null);
    }
    if (n === 7) {
      return this.dispatchFull(toolName, argumentsJson, a as string, b as number, null, c as string, d as string, e as LlmModelConfig | null, null);
    }
    if (n === 8) {
      return this.dispatchFull(toolName, argumentsJson, a as string, b as number, c as number, d as string, e as string, f as LlmModelConfig | null, null, null);
    }
    if (n === 9) {
      return this.dispatchFull(toolName, argumentsJson, a as string, b as number, c as number, d as string, e as string, f as LlmModelConfig | null, g as Tool[] | null, null);
    }
    return this.dispatchFull(toolName, argumentsJson, a as string, b as number, c as number, d as string, e as string, f as LlmModelConfig | null, g as Tool[] | null, h as number | null);
  }

  /**
   * 统一执行入口：显式 ToolInvocation → ToolResult。
   * 异常统一归一为 status:'error' 的 ToolResult，不向上抛给调用方。
   */
  async dispatchInvocation(invocation: ToolInvocation): Promise<ToolResult> {
    const started = Date.now();
    try {
      // 云端审批门（2026-12-16）：在所有执行分支之前。注入且 CLOUD 模式才生效；
      // LOCAL / 未注入保持零行为差异。拒绝与黑名单直接返回工具错误，不进入执行链。
      if (this.cloudApprovalGate && invocation.executionMode !== 'LOCAL') {
        const gate = await this.cloudApprovalGate.check({
          toolName: invocation.toolName,
          argumentsJson: invocation.argumentsJson,
          userId: invocation.runtimeUserId ?? invocation.executionUserId ?? invocation.userId,
          sessionId: invocation.sessionId,
          agentId: invocation.agentId ?? null,
          recentCalls: invocation.recentCalls ?? null,
          deniedKeys: invocation.deniedApprovalKeys ?? null,
        });
        if (gate.outcome !== 'allowed') {
          return normalizeToolResult(invocation.callId, gate.raw ?? '', Date.now() - started);
        }
      }
      const outcome = await this.dispatchFullOutcome(
        invocation.toolName, invocation.argumentsJson, invocation.executionMode,
        invocation.sessionId, invocation.userId, invocation.workspace,
        invocation.permissionLevel, invocation.modelConfig, invocation.sessionTools,
        invocation.executionUserId ?? null, invocation.contextSnapshot ?? null,
        invocation.runtimeUserId ?? null,
        invocation.agentId ?? null,
      );
      const result = normalizeToolResult(invocation.callId, outcome.raw, Date.now() - started);
      if (outcome.approvalMark) {
        // 规则放行直通位（V135）：不经 llmVerdict 推导
        result.approvalMark = outcome.approvalMark;
      } else if (outcome.llmVerdict) {
        result.approvalMark = {
          mode: outcome.llmVerdict.via,
          approved: outcome.llmVerdict.approved,
          reason: outcome.llmVerdict.reason,
        };
      }
      return result;
    } catch (e) {
      const message = errorText(e);
      return {
        callId: invocation.callId,
        status: 'error',
        content: 'Tool execution failed: ' + message,
        errorMessage: message,
        durationMs: Date.now() - started,
      };
    }
  }

  private resolveDescriptor(toolName: string, sessionTools: Tool[] | null): ToolDescriptor {
    const tool = this.toolRegistry.getTool(toolName);
    const instance = tool ?? sessionTools?.find((t) => t.getName() === toolName);
    const getter = (instance as { getDescriptor?: () => ToolDescriptor } | null | undefined)?.getDescriptor;
    if (typeof getter === 'function') {
      return getter.call(instance);
    }
    return { name: toolName, source: 'builtin', executor: 'server' };
  }

  private async dispatchCloud(toolName: string, argumentsJson: string, workspace: string | null): Promise<string> {
    harnessLog('debug', `Dispatching tool call (cloud): ${toolName}`);
    const tool = this.toolRegistry.getTool(toolName);
    if (tool) {
      return await callTool(tool, argumentsJson, undefined, undefined, workspace);
    }
    throw new IllegalArgumentException('Unknown tool: ' + toolName);
  }

  private async dispatchFull(
    toolName: string,
    argumentsJson: string,
    executionMode: string | null,
    sessionId: number | null,
    userId: number | null,
    workspace: string | null,
    permissionLevel: string | null,
    modelConfig: LlmModelConfig | null,
    sessionTools: Tool[] | null,
    executionUserId: number | null = null,
  ): Promise<string> {
    const outcome = await this.dispatchFullOutcome(
      toolName, argumentsJson, executionMode, sessionId, userId, workspace,
      permissionLevel, modelConfig, sessionTools, executionUserId, null,
    );
    return outcome.raw;
  }

  private async dispatchFullOutcome(
    toolName: string,
    argumentsJson: string,
    executionMode: string | null,
    sessionId: number | null,
    userId: number | null,
    workspace: string | null,
    permissionLevel: string | null,
    modelConfig: LlmModelConfig | null,
    sessionTools: Tool[] | null,
    executionUserId: number | null = null,
    contextSnapshot: string | null = null,
    /** 运行身份（技术方案 2026-11-04 §5.5）：由 ToolInvocation 透传；缺省回落执行用户/归属。 */
    runtimeIdentity: number | null = null,
    /**
     * 容器键第二维（2026-11-07 复合容器方案 §5.6）：ToolInvocation.agentId 按轮快照；
     * 缺省时按 sessionId 查库兜底（防调用方漏传），仍缺则 docker 分支明确报错。
     */
    routeAgentId: number | null = null,
  ): Promise<DispatchOutcome> {
    const descriptor = this.resolveDescriptor(toolName, sessionTools);
    // 运行身份口径（§5.5）：runtimeIdentity 优先（buildContext 统一算好），否则旧口径。
    const runtimeUserId = runtimeIdentity ?? executionUserId ?? userId;
    const runtimeToolUserId = RUNTIME_SCOPED_TOOLS.has(toolName) ? runtimeUserId : userId;
    if (toolName === ASK_USER_QUESTIONS) {
      return { raw: await this.dispatchAskUserQuestions(argumentsJson, sessionId), llmVerdict: null };
    }
    if (SERVER_ONLY_TOOLS.has(toolName) || toolName.startsWith('page_')) {
      const tool = this.toolRegistry.getTool(toolName);
      if (tool) {
        // 产物/缓存类工具按运行身份寻址（§5.5）：dump_user_messages、open_web_page、
        // generate_image、edit_image、send_image / send_file 均在 SERVER_ONLY 分支。
        // agentId 透传（技术方案 2026-11-24 D5）：图片调用流水靠它归因到 Agent。
        const raw = await this.dispatchWithRoundAgent(toolName, runtimeUserId, sessionId, routeAgentId,
          () => callTool(tool, argumentsJson, sessionId, runtimeToolUserId, workspace, routeAgentId));
        return { raw, llmVerdict: null };
      }
      throw new IllegalArgumentException('Unknown tool: ' + toolName);
    }
    if (executionMode === 'LOCAL') {
      let latest = permissionLevel;
      if (sessionId != null) {
        const session = await this.sessionMapper.selectById(sessionId);
        if (session?.permissionLevel) latest = session.permissionLevel;
      }
      const level = permissionLevelFromString(latest);
      // 工作集模式：mcp_call 只是外壳，LOCAL 会话必须还原成 mcp__server__tool 才能被桌面端路由，
      // 审批规则 / hint / denylist 也才能沿现有链路命中。还原发生在 shouldRequireApproval 之前。
      const restoredMcpCall = toolName === MCP_CALL ? restoreMcpCallForLocal(argumentsJson) : null;
      const effectiveToolName = restoredMcpCall?.fullToolName ?? toolName;
      const executeArgumentsJson = restoredMcpCall?.argumentsJson ?? argumentsJson;
      const isMcpCall = toolName === MCP_CALL;
      const isMcpTool = isMcpCall || descriptor?.source === 'mcp'
        || (effectiveToolName != null && effectiveToolName.startsWith(MCP_TOOL_PREFIX));
      // 只读标记只对能取得全名的 MCP 工具生效；还原失败（无 mcp__ 前缀）保守按可写处理。
      const mcpReadOnly = isMcpTool && effectiveToolName.startsWith(MCP_TOOL_PREFIX)
        ? (await this.mcpReadOnlyLookup?.(sessionId, effectiveToolName)) === true
        : false;
      // 参数非法导致无法还原时，仍按 MCP 工具保守审批（不能因为还原失败就绕过审批）。
      const approvalDescriptor = isMcpCall && restoredMcpCall == null
        ? { ...descriptor, source: 'mcp' as const }
        : descriptor;
      const rules = this.approvalRules;
      const triggerUserId = executionUserId ?? userId;
      // 规则准入（V135 决策 11）：仅对「本来需要审批」的调用查规则——
      // READ_ONLY 的写/shell/MCP 审批是边界本身，规则免疫；FULL 无审批可放行（零查询零行为差异）；
      // READ_WRITE/SMART/PROXY 下仅 shell/MCP 会弹卡，write_file/edit_file 不查不计数不打标；
      // 触发人未知（userId=null，规则按用户隔离）同样不查。
      const ruleEligible = rules != null && triggerUserId != null
        && level !== 'READ_ONLY' && level !== 'FULL'
        && (effectiveToolName === 'shell' || isMcpTool);
      if (rules && ruleEligible) {
        const hit = await rules.match({
          userId: triggerUserId, sessionId, toolName: effectiveToolName, argumentsJson,
        });
        if (hit) {
          // 命中即短路：静默放行 + 计数 + rule 徽标；Jev 前置/DangerAssessor/ProxyApprover 均不运行
          rules.recordHit(hit.ruleId);
          const approvalMark: ToolApprovalMark = {
            mode: 'rule', approved: true, reason: `规则放行：${hit.ruleValue}`, ruleId: hit.ruleId,
          };
          if (toolName === 'shell' && this.backgroundTaskManager && isLocalShellAsyncExec(argumentsJson)) {
            const shellOutcome = await this.dispatchLocalShellAsync(argumentsJson, sessionId, workspace, false, null, null);
            return {
              raw: shellOutcome.raw,
              llmVerdict: null,
              approvalMark,
            };
          }
          return {
            raw: (await this.localToolExecutor.executeWithMeta(
              sessionId, effectiveToolName, executeArgumentsJson, workspace, false, null,
            )).raw,
            llmVerdict: null,
            approvalMark,
          };
        }
      }
      const decision = await this.shouldRequireApproval(
        approvalDescriptor, effectiveToolName, level, argumentsJson, modelConfig, sessionId,
        executionUserId ?? userId, contextSnapshot, mcpReadOnly, routeAgentId,
      );
      // PROXY 级 AI 审批拒绝：不下发执行，直接把拒绝理由作为工具错误返回给主模型
      if (decision.llmVerdict && !decision.llmVerdict.approved) {
        return {
          raw: JSON.stringify({ error: `工具调用被 AI 审批拒绝：${decision.llmVerdict.reason}` }),
          llmVerdict: decision.llmVerdict,
        };
      }
      // 需审批且可规则化 → 生成「总是允许」hint 随 tool_execute 下发（denylist 命中 → null，卡片两按钮不变）
      const approvalHint = rules && decision.needApproval && ruleEligible
        ? await rules.buildHint(effectiveToolName, argumentsJson)
        : null;
      if (toolName === 'shell' && this.backgroundTaskManager && isLocalShellAsyncExec(argumentsJson)) {
        const shellOutcome = await this.dispatchLocalShellAsync(
          argumentsJson, sessionId, workspace, decision.needApproval, decision.dangerReason, approvalHint,
        );
        return {
          raw: shellOutcome.raw,
          llmVerdict: decision.llmVerdict ?? null,
          approvalMark: shellOutcome.approvalMark,
        };
      }
      const executed = await this.localToolExecutor.executeWithMeta(
        sessionId, effectiveToolName, executeArgumentsJson, workspace, decision.needApproval, decision.dangerReason,
        ...(approvalHint ? [approvalHint] : []),
      );
      return {
        raw: executed.raw,
        llmVerdict: decision.llmVerdict ?? null,
        approvalMark: executed.approvalMark,
      };
    }

    // docker 运行时分支（§5.7.1）：审批/危险评估/规则命中已在宿主机完成，
    // 这里只把已放行的执行动作派发到该用户的容器。host 模式整体短路。
    const routeUserId = runtimeUserId;
    if (this.dockerRouter && routeUserId != null && isDockerOnlyTool(toolName)) {
      try {
        if (await this.dockerRouter.enabledFor(routeUserId)) {
          // 容器键第二维（2026-11-07 复合容器方案 §5.6）：快照优先，缺省按会话查库兜底；
          // 仍缺（会话不存在）则明确报错，不静默降级到宿主机执行
          const agentId = routeAgentId
            ?? (sessionId != null ? (await this.sessionMapper.selectById(sessionId))?.agentId ?? null : null);
          if (agentId == null) {
            harnessLog('warn', `Docker route missing agent dimension: tool=${toolName}, sessionId=${sessionId}`);
            return { raw: JSON.stringify({ error: '容器执行环境不可用：无法确定会话 Agent，无法派发到容器' }), llmVerdict: null };
          }
          return {
            raw: await this.dockerRouter.dispatch(toolName, argumentsJson, {
              userId: routeUserId, agentId, sessionId, workspace,
            }),
            llmVerdict: null,
          };
        }
      } catch (e) {
        // 容器不可达不静默降级到宿主机执行（§8 第 6 条）：错误以工具结果口径回传
        harnessLog('warn', `Docker route failed, tool not executed on host: tool=${toolName}, error=${(e as Error).message}`);
        return { raw: JSON.stringify({ error: `容器执行环境不可用：${(e as Error).message}` }), llmVerdict: null };
      }
    }
    let tool = this.toolRegistry.getTool(toolName);
    if (!tool && sessionTools) {
      tool = sessionTools.find((t) => t.getName() === toolName);
    }
    if (tool) {
      // shell、执行期资源类工具与 host 文件工具按运行身份寻址；其余保持会话归属（§5.5 / D10）。
      const toolUserId = (toolName === 'shell' || RUNTIME_SCOPED_TOOLS.has(toolName) || HOST_FILE_TOOLS.has(toolName))
        ? runtimeUserId
        : userId;
      // agentId 透传（技术方案 2026-11-24 D5）：与上面 SERVER_ONLY 分支同款，一次改齐，
      // 未来工具免再 plumbing。
      const raw = await this.dispatchWithRoundAgent(toolName, runtimeUserId, sessionId, routeAgentId,
        () => callTool(tool, argumentsJson, sessionId, toolUserId, workspace, routeAgentId));
      return { raw, llmVerdict: null };
    }
    throw new IllegalArgumentException('Unknown tool: ' + toolName);
  }

  /**
   * send 工具的容器键快照注入（2026-11-07 复合容器方案 §5.6）：docker 用户的
   * SEND_BYTES_TOOLS 执行包在 AsyncLocalStorage 里，read-bytes-bridge 读取快照路由
   * read_bytes——轮中切 Agent 后与同轮 docker-only 工具路由到同一容器；快照缺失按
   * 会话查库兜底一次。host 用户 / 非 send 工具直通，零额外开销。
   */
  private async dispatchWithRoundAgent(
    toolName: string,
    runtimeUserId: number | null,
    sessionId: number | null,
    routeAgentId: number | null,
    run: () => Promise<string>,
  ): Promise<string> {
    if (this.dockerRouter && runtimeUserId != null && SEND_BYTES_TOOLS.has(toolName)
      && await this.dockerRouter.enabledFor(runtimeUserId)) {
      const roundAgentId = routeAgentId
        ?? (sessionId != null ? (await this.sessionMapper.selectById(sessionId))?.agentId ?? null : null);
      if (roundAgentId != null) {
        return sendToolRoundContext.run({ agentId: roundAgentId }, run);
      }
    }
    return run();
  }

  private async dispatchAskUserQuestions(argumentsJson: string, sessionId: number | null): Promise<string> {
    let userId = sessionId != null ? await this.localToolSessionRegistry.getUserIdForSession(sessionId) : null;
    let session: Session | null = null;
    if (userId == null && sessionId != null) {
      session = await this.sessionMapper.selectById(sessionId);
      if (session == null) return JSON.stringify({ error: `Session not found: ${sessionId}` });
      userId = session.userId ?? null;
    }
    if (userId == null) {
      return JSON.stringify({ error: 'No connected client to receive questions' });
    }
    // 飞书会话屏蔽提问（工具列表已滤掉，这里兜底拦截历史/幻觉调用，避免再次挂起任务）
    if (sessionId != null) {
      session ??= await this.sessionMapper.selectById(sessionId);
      if (isFeishuChannelSession(session?.projectKey, session?.workspace, session?.source)) {
        return JSON.stringify({ error: '当前通道不支持向用户提问，请在回复中直接说明' });
      }
    }
    if (session == null && sessionId != null) {
      session = await this.sessionMapper.selectById(sessionId);
    }
    const feishuChannel = this.feishuAsk != null && sessionId != null
      && isFeishuChannelSession(session?.projectKey, session?.workspace, session?.source);
    const sharedSession = session?.sharedWorkspaceId != null;
    const subscriberIds = sharedSession && typeof this.streamingWsRegistry.listSessionSubscribers === 'function'
      ? this.streamingWsRegistry.listSessionSubscribers(sessionId!)
      : [];
    const userOnline = subscriberIds.some((uid) => this.streamingWsRegistry.hasConnection(uid))
      || this.streamingWsRegistry.hasConnection(userId);
    let questions: Array<Record<string, unknown>> = [];
    let metadata: Record<string, unknown> | null = null;
    try {
      // 模型偶发把 questions 输出成字符串化 JSON / unicode 转义，统一在此归一化
      const args = normalizeAskUserQuestionsArgs(argumentsJson);
      questions = args.questions;
      metadata = args.metadata;
      if (questions.length === 0) {
        harnessLog('warn', `ask_user_questions normalized to 0 questions, raw: ${argumentsJson.slice(0, 200)}`);
      }
    } catch (e) {
      harnessLog('warn', `Failed to parse ask_user_questions arguments: ${(e as Error).message}`);
    }
    if (questions.length === 0) {
      return JSON.stringify({ error: 'questions 不能为空，请提供至少 1 个问题' });
    }
    // 飞书没有进度卡、桌面也不在线：不要在内存里空等。模型改用文字继续。
    if (feishuChannel && !userOnline && !this.feishuAsk!.hasRunningProgress(sessionId!)) {
      harnessLog('info', `ask_user_questions skipped: feishu session ${sessionId} has no progress card and no websocket`);
      return JSON.stringify({ error: '当前通道无法向用户提问' });
    }
    const preferredRequestId = ToolCallContext.getToolCallId();
    const requestId = this.askUserQuestionsRegistry.register(sessionId!, questions, metadata, preferredRequestId);
    this.treeSignalPublisher.publishForSession(sessionId!);
    // 先挂上 wait，再把问题交给用户。否则飞书 PATCH 返回后用户立刻提交时，complete 会先于
    // waitForAnswer 删掉登记，等待方会当成「没有这道题」。WebSocket 也要在刷新卡片之前发出，
    // 避免用户已经在卡片上答完，桌面端却又被推开一块已结束的提问面板。
    const waiting = this.askUserQuestionsRegistry.waitForAnswer(sessionId!, requestId);
    const data: Record<string, unknown> = { requestId, questions };
    if (metadata) data.metadata = metadata;
    sendToSessionAudienceCompat(
      this.streamingWsRegistry,
      sessionId!,
      userId,
      wsEvent('ask_user_questions', sessionId, data),
      sharedSession,
    );
    // 出站订阅 question.pending：独立于通道开关与场景开关
    this.dispatchQuestionPending({ userId, sessionId: sessionId!, requestId });
    let formMounted = false;
    if (feishuChannel && questions.length > 0 && this.feishuAsk!.hasRunningProgress(sessionId!)) {
      try {
        formMounted = await this.feishuAsk!.mount(sessionId!, requestId, questions);
      } catch (e) {
        harnessLog('warn', `Failed to mount feishu ask form: sessionId=${sessionId}, error=${(e as Error).message}`);
      }
    }
    // 没挂上飞书表单：复用任务通知提醒用户回来回答。
    // 离线下一轮即发；桌面仍连接则等 3 分钟。进度卡已经带上表单时不再发，避免用户在飞书里就能答还被叫去网页。
    let pendingDelivery: TaskNotificationDelivery | null = null;
    if (!formMounted && sessionId != null && this.askUserOfflineNotifier) {
      session ??= await this.sessionMapper.selectById(sessionId);
      const delayMs = userOnline ? PENDING_ESCALATION_DELAY_MS : 0;
      try {
        pendingDelivery = await this.askUserOfflineNotifier.prepareEscalation({
          session, phase: 'ASK_USER', requestId, delayMs,
        });
      } catch (e) {
        harnessLog('warn', `Failed to prepare ask_user webhook notification: sessionId=${sessionId}, error=${(e as Error).message}`);
      }
    }
    const result = await waiting;
    if (pendingDelivery) {
      const deliveryToSuppress = pendingDelivery;
      try {
        await this.askUserOfflineNotifier?.suppressPending(deliveryToSuppress);
      } catch (e) {
        harnessLog('warn', `Failed to suppress ask_user webhook notification: deliveryId=${deliveryToSuppress.id}, error=${(e as Error).message}`);
      }
    }
    if (feishuChannel) {
      try {
        this.feishuAsk!.clearRequest(sessionId!, requestId);
      } catch (e) {
        harnessLog('warn', `Failed to clear feishu ask form: sessionId=${sessionId}, requestId=${requestId}, error=${(e as Error).message}`);
      }
    }
    if (!result.answered || result.cancelled) {
      sendToSessionAudienceCompat(
        this.streamingWsRegistry,
        sessionId!,
        userId,
        wsEvent('ask_user_questions_cancelled', sessionId, { requestId }),
        sharedSession,
      );
      this.treeSignalPublisher.publishForSession(sessionId!);
    }
    return result.resultJson;
  }

  private async shouldRequireApproval(
    descriptor: ToolDescriptor,
    toolName: string,
    level: PermissionLevel,
    argumentsJson: string,
    modelConfig: LlmModelConfig | null,
    sessionId: number | null,
    userId: number | null,
    contextSnapshot: string | null = null,
    /** MCP annotations.readOnlyHint === true：仅让「明确只读」的工具免审，不扩大任何风险面。 */
    mcpReadOnly = false,
    /** ToolInvocation.agentId 按轮快照；仅用于 Jev 旁路记账归因，审批 LLM 场景仍保持 agentId=null。 */
    approvalAgentId: number | null = null,
  ): Promise<ApprovalDecision> {
    // MCP 识别：descriptor.source 优先，mcp__ 前缀保留为 fallback（缺 descriptor 的直接实现/旧名场景）
    const isMcpTool = descriptor?.source === 'mcp' || (toolName != null && toolName.startsWith(MCP_TOOL_PREFIX));
    const writableMcp = isMcpTool && !mcpReadOnly;
    switch (level) {
      case 'READ_ONLY':
        return { needApproval: this.isWriteOrShellTool(toolName) || writableMcp, dangerReason: null };
      case 'READ_WRITE':
        return { needApproval: toolName === 'shell' || writableMcp, dangerReason: null };
      case 'SMART': {
        if (toolName !== 'shell' && !isMcpTool) return { needApproval: false, dangerReason: null };
        // MCP 无 LLM 推理阶段，维持一律人工审批，不经过前置决策（只读注解也不放宽 SMART）
        if (isMcpTool) return { needApproval: true, dangerReason: 'MCP 工具调用需要用户确认' };
        // Jev 前置：低风险直接放行；高风险或未配置/失败（null）则继续走 DangerAssessor
        const pre = await this.tryJevPrefilter(toolName, argumentsJson, {
          userId, sessionId, agentId: approvalAgentId,
        });
        if (pre && !pre.highRisk) return { needApproval: false, dangerReason: null };
        const approvalModel = await this.resolveApprovalModel(modelConfig);
        if (approvalModel == null) {
          harnessLog('warn', 'SMART mode: no modelConfig available, defaulting to approval required');
          return { needApproval: true, dangerReason: '无法进行安全评估，默认需要审批' };
        }
        const result = await LlmCallContext.runAsync({
          scene: LLM_CALL_SCENES.DANGER_ASSESS,
          userId,
          sessionId,
          agentId: null,
        }, async () => this.dangerAssessor.assess(argumentsJson, approvalModel));
        return { needApproval: result.dangerous, dangerReason: result.reason };
      }
      case 'PROXY': {
        if (toolName !== 'shell' && !isMcpTool) return { needApproval: false, dangerReason: null };
        // Jev 前置：低风险直接放行（带标记）；高风险或未配置/失败（null）则交由审批 LLM 带上下文拍板
        const pre = await this.tryJevPrefilter(toolName, argumentsJson, {
          userId, sessionId, agentId: approvalAgentId,
        });
        if (pre && !pre.highRisk) {
          return {
            needApproval: false,
            dangerReason: null,
            llmVerdict: { approved: true, reason: `前置决策判定低风险（P=${pre.probability.toFixed(2)}）`, via: 'jev' },
          };
        }
        const approver = this.proxyApprover;
        if (!approver) {
          harnessLog('warn', 'PROXY mode: ProxyApprover not wired, defaulting to approval required');
          return { needApproval: true, dangerReason: '无法进行 AI 审批，默认需要审批' };
        }
        const approvalModel = await this.resolveApprovalModel(modelConfig);
        if (approvalModel == null) {
          harnessLog('warn', 'PROXY mode: no modelConfig available, defaulting to approval required');
          return { needApproval: true, dangerReason: '无法进行 AI 审批，默认需要审批' };
        }
        const verdict = await LlmCallContext.runAsync({
          scene: LLM_CALL_SCENES.PROXY_APPROVE,
          userId,
          sessionId,
          agentId: null,
        }, async () => approver.decide({ toolName, argumentsJson, contextSnapshot }, approvalModel));
        if (!verdict.ok) {
          return { needApproval: true, dangerReason: `AI 审批异常（${verdict.reason}），转人工审批` };
        }
        return {
          needApproval: false,
          dangerReason: null,
          llmVerdict: { approved: verdict.approved, reason: verdict.reason, via: 'llm' },
        };
      }
      case 'FULL':
        return { needApproval: false, dangerReason: null };
    }
  }

  /** Jev 前置决策：仅返回成功解析的结果；未配置/调用失败/响应畸形一律返回 null（降级为直接走 LLM）。 */
  private async tryJevPrefilter(
    toolName: string,
    argumentsJson: string,
    context: { userId: number | null; sessionId: number | null; agentId: number | null },
  ): Promise<JevRiskResult | null> {
    if (!this.jevRiskAssessor) return null;
    try {
      const result = await this.jevRiskAssessor.assessRisk({ toolName, argumentsJson, ...context });
      return result.ok ? result : null;
    } catch (e) {
      harnessLog('warn', `Jev prefilter threw unexpectedly, degrading to LLM: ${(e as Error).message}`);
      return null;
    }
  }

  /** 审批模型解析：admin 配置优先；未注入 resolver 或未配置时回落 session 的 modelConfig。 */
  private async resolveApprovalModel(fallback: LlmModelConfig | null): Promise<LlmModelConfig | null> {
    if (!this.approvalModelResolver) return fallback;
    return this.approvalModelResolver.resolve(fallback);
  }

  private isWriteOrShellTool(toolName: string): boolean {
    return toolName === 'shell' || WRITE_TOOLS.has(toolName);
  }

  /**
   * 对齐云端：先把命令下发到已连接的桌面端（会话已创建、stdin 已写入），
   * 再把「等待输出」提交到后台任务。未连接时与同步路径一样立即报错。
   */
  private async dispatchLocalShellAsync(
    argumentsJson: string,
    sessionId: number | null,
    workspace: string | null,
    needApproval: boolean,
    dangerReason: string | null,
    approvalHint: ApprovalHint | null = null,
  ): Promise<{ raw: string; approvalMark: ToolApprovalMark | null }> {
    if (!(await this.localToolSessionRegistry.isConnected(sessionId))) {
      return {
        raw: JSON.stringify({
          error: LOCAL_CLIENT_OFFLINE_TOOL_ERROR,
        }),
        approvalMark: null,
      };
    }
    const start = await this.localToolExecutor.executeWithMeta(
      sessionId, 'shell', argumentsJson, workspace, needApproval, dangerReason,
      ...(approvalHint ? [approvalHint] : []),
    );
    const startResult = start.raw;
    const parsed = parseObject(startResult);
    if (!parsed || parsed.error || parsed.async !== true || typeof parsed.session_id !== 'string' || parsed.session_id.trim() === '') {
      return { raw: startResult, approvalMark: start.approvalMark };
    }
    const shellId = parsed.session_id;
    // 桌面端的 await_async 默认 yield 是它自己的值，必须把本次调用的等待语义透传过去
    const startArgs = parseObject(argumentsJson) ?? {};
    const awaitArgs: Record<string, unknown> = { action: 'await_async', session_id: shellId };
    if (startArgs.yield_time_ms != null) awaitArgs.yield_time_ms = startArgs.yield_time_ms;
    if (typeof startArgs.wait_for === 'string' && startArgs.wait_for !== '') awaitArgs.wait_for = startArgs.wait_for;
    const awaitArgsJson = JSON.stringify(awaitArgs);
    const taskId = this.backgroundTaskManager!.submit(sessionId, async () => {
      const awaited = await this.localToolExecutor.execute(
        sessionId, 'shell', awaitArgsJson, workspace, false, null,
      );
      // 桌面端返回的是结构化 JSON（exit_code/completed/output），原样交给后台任务管理器归一化
      return awaited;
    });
    return {
      raw: JSON.stringify({
        async: true,
        task_id: taskId,
        session_id: shellId,
        output_file: parsed.output_file ?? null,
        message: typeof parsed.message === 'string' ? parsed.message : '命令已提交到后台执行。',
      }),
      approvalMark: start.approvalMark,
    };
  }
}

function isLocalShellAsyncExec(argumentsJson: string): boolean {
  const args = parseObject(argumentsJson || '{}');
  if (!args || args.async !== true) return false;
  let action = typeof args.action === 'string' ? args.action : 'exec';
  if (action.trim() === '') action = 'exec';
  return action === 'exec';
}
