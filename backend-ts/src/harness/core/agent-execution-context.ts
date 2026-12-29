import type { ChatMessage, ChatRequest, ChatUsage, ContentPart, LlmModelConfig, ToolCall } from '../llm/chat-request.js';
import { emptyUsage } from '../llm/chat-request.js';
import type { CompactionConfig } from './compaction-config.js';
import type { LocalSkillRef } from '../skill/skill-document.js';
import type { SkillDocument } from '../skill/skill-document.js';
import type { MemoryHint } from '../../memory/types.js';
import type { Tool } from '../tool/tool.js';
import type { ToolAttachment } from './tool-attachment.js';
import type { ContextManifest } from './context-manifest.js';
import type { NoProgressNotice, NoProgressTail } from './no-progress-notice.js';
import type { McpWorkingSet } from '../mcp/workingset/mcp-working-set.js';
import type { CustomHttpToolCatalog } from './custom-http-tools-catalog.js';
import { privateSubagentNotice } from './subagent-history.js';
import { AtomicBoolean } from '../atomic-boolean.js';

export class AgentExecutionContext {
  /** 仅由外层 RESULT_WAKE 设置；真实输入顺带接收后台结果时保持关闭。 */
  backgroundReview?: boolean;
  /**
   * 后台唤醒最终自然语言回复（非空字符串），由外层在事务内连同触发来源元数据、
   * IM 待投递记录与 session_activity 原子落库。已移除 null 静默成功路径。
   */
  backgroundReviewReply?: string;
  /** 后台唤醒最终回复对应的思考内容（可选）。 */
  backgroundReviewThinking?: string | null;
  /** 后台唤醒期间是否已落库过中间工具轮（供外层通知前端按需补拉折叠步骤）。 */
  backgroundReviewHasToolRounds?: boolean;
  sessionId?: number | null;
  userId?: number | null;
  /** 本次外部消息触发者；群聊会话的 userId 仍保留为 owner。 */
  executionUserId?: number | null;
  /**
   * 运行身份（技术方案 2026-11-04 §5.2）：executionUserId ?? session.userId（owner 开关下恒为后者）。
   * 执行期资源（技能路径、上传目录、工具读写、记忆）一律取它；userId 保留会话归属语义。
   */
  runtimeUserId?: number | null;
  /** 运行身份的显示名（best-effort，仅身份段渲染用；查不到为 null）。 */
  runtimeUserDisplayName?: string | null;
  agentId?: number | null;
  projectKey?: string | null;
  /**
   * 会话来源（session.source）。飞书 / 钉钉通道判定以它为准：入站会话是 feishu / dingtalk，
   * 客户端在通道工作区新建的会话仍是 web / desktop / android。
   */
  source?: string | null;
  systemPrompt?: string | null;
  experiences: string[] = [];
  /**
   * 团队经验库（技术方案 2026-10-24）：Agent 开关启用且 CLOUD 会话时非 null，
   * 提示词据此渲染「团队经验库」路标节（非 null 必渲染；null 零输出，前缀缓存前提）。
   */
  experienceLibrary: { agentId: number } | null = null;
  /** 跨会话长期记忆（查询失败降级为 null，不产生注入段落）。 */
  memories: MemoryHint[] | null = null;
  agentName?: string | null;
  modelConfig?: LlmModelConfig | null;
  executionMode?: string | null;
  permissionLevel?: string | null;
  workspace?: string | null;
  /**
   * 当前通道群聊工作区对应的群名称（飞书读 feishu_chat.title，钉钉读 dingtalk_chat.title）。
   * buildContext 经 ChannelGroupTitleLookup 解析，非群聊 / 未注入 / 查不到时为 null；
   * PromptEngine 仅在「工作环境」节渲染飞书 / 钉钉群聊字段时消费。
   */
  channelGroupTitle: string | null = null;
  isGit?: boolean | null;
  platform?: string | null;
  shellPath?: string | null;
  osVersion?: string | null;
  /** LOCAL 执行端技能目录（客户端上报的 `~` 展示路径）：只有它知道桌面 hostKey / CLI 布局。 */
  localSkillsDir?: string | null;
  messages: ChatMessage[] = [];
  tools: Tool[] = [];
  availableSkillNames: string[] = [];
  availableSkillDocs = new Map<string, SkillDocument>();
  localUnsyncedSkills: LocalSkillRef[] = [];
  /**
   * MCP 工作集结构化数据（技术方案 2026-10-18 §5.3）。全量模式 / 无 MCP server 时为 null，
   * 提示词 section 据此决定是否渲染（空值必须零输出，前缀缓存前提）。
   */
  mcpWorkingSet: McpWorkingSet | null = null;
  /**
   * 自定义 HTTP 工具目录（技术方案 2026-10-19 §5.2）。用户无启用工具 / 未装配时为 null，
   * 提示词 section 据此决定是否渲染（空值必须零输出，前缀缓存前提）。
   */
  customHttpTools: CustomHttpToolCatalog | null = null;
  /**
   * 系统提示 current-date 节的日期锚点：本会话首条现存用户消息的日期，跨天不重算
   * （技术方案 2026-10-12 §5.1）。无用户消息的会话回落服务器当天（shanghaiYmd）。
   * 真实日期推进由用户消息前的 `<date-change>` 标签承载，见 session-date-notice.ts。
   */
  sessionBaseYmd?: string | null;
  /**
   * 压缩边界前最后一条现存用户消息的日期：`applyHistory` 装载时解析，供跨天提示与
   * 窗口内第一条用户消息比较（跨过压缩边界也能判出日期变化）。窗口内无用户消息时为 null。
   */
  previousUserYmdBefore?: string | null;
  sessionSummary?: string | null;
  /** 本次主执行的排队数快照；不读队列正文，不把未知当成 0。 */
  backgroundQueuedCount?: number;
  ephemeralSystemMessages: ChatMessage[] = [];
  lastPromptTokens = 0;
  contextAnchorMsgId = 0;
  messagesCoveredByAnchor = -1;
  /** 最近一次 buildRequest 估算的请求体字节数（与 manifest.requestBytes 同源）。 */
  lastRequestBytes = 0;
  /** 本次执行已因体积触发过一次压缩（防止压缩后仍超阈值时重复压缩）。 */
  payloadCompactionDone = false;
  /** 本次执行已发起的体积压缩次数（含失败），用于限制重试。 */
  payloadCompactionAttempts = 0;
  /** 达到重试上限的告警只打一次。 */
  payloadCompactionCapLogged = false;
  compactionConfig?: CompactionConfig | null;
  preparedRequest?: ChatRequest | null;
  /** 最近一次 buildRequest 同源产出的上下文构成清单（技术方案 5.2），随 onContextWindow 推送。 */
  contextManifest?: ContextManifest | null;
  pendingToolCalls?: ToolCall[] | null;
  totalUsage: ChatUsage = emptyUsage();
  currentRound = 0;
  cancelFlag?: AtomicBoolean | null;
  toolAttachments = new Map<string, ToolAttachment>();
  /**
   * 渲染期重放的提醒锚点（不落库）。执行开始 / 压缩重载时由历史扫描重建，运行中增量追加。
   * 只在 PromptEngine.buildRequest 的请求副本上生效，不进入 context.messages。
   */
  noProgressNotices: NoProgressNotice[] = [];
  /**
   * 历史扫描得到的尾部状态：执行开始 / 压缩重载时 seed guard，避免运行时与重放分叉。
   * 每轮结束不回写；只有 applyHistory 重算后才更新。
   */
  noProgressTail: NoProgressTail | null = null;
  /**
   * applyHistory 每次重算提醒锚点 / 尾部状态时自增。执行循环据此判断「压缩是否真的重载了
   * 历史」——不能用 tail 是否为 null 当哨兵：窗口内没有完整工具轮时 tail 恒为 null，
   * 压缩前后都为 null 会让 resetFrom 被跳过，运行时 streak 与重放结果分叉。
   */
  noProgressEpoch = 0;
  /**
   * 执行进展播报配置（技术方案 2026-11-30 §3.4）：buildContext 时从 system_setting 快照，
   * 执行中不改（admin 改完下一轮会话生效）。null = 全局关闭或渠道门禁命中（微信 /
   * 子代理）——agent-loop 见 null 即整个机制短路，连状态机都不建。
   */
  progressNote?: {
    enabled: boolean;
    silentRounds: number;
    cooldownRounds: number;
    maxPerExecution: number;
  } | null;
  /**
   * 当前任务台账 notice 文案（null = 无待办 / 尚未构建）。请求副本注入用，不落库
   * （技术方案 2026-11-25 §3.2.2）。刷新点：applyHistory（执行开始 + 压缩重载，以 DB
   * 为权威）与 agent-loop task_* 工具执行后（以最近一次工具结果为权威，解析成功一律
   * 覆盖，台账删空置 null）；PromptEngine.buildRequest 在请求尾部追加，不改本字段。
   */
  todoStateNotice: string | null = null;
  /**
   * 恢复续跑中断告知（技术方案 2026-12-19 §4）：恢复执行（崩溃恢复/批量失败恢复/子代理父会话
   * 恢复）首次 LLM 请求注入一次的 notice，解释历史中「没有对应输出」占位的含义并约束非幂等
   * 操作先核实再重试。只注入请求副本、不落库、不进压缩边界判定；消费即清（buildRequest）。
   */
  interruptionNotice?: string | null = null;
  agentsMdContent?: string | null;
  /**
   * 云端审批（2026-12-16）：本次执行内已被拒绝的 (toolName, argumentsJson) 精确键。
   * 拒绝后同参重试不再评分、直接返回同内容拒绝（精确短路）。执行生命周期与
   * cancelFlag 对齐——buildContext 重建 context 时自然归零，不跨执行、不落库。
   */
  cloudDeniedApprovalKeys: Set<string> = new Set();
  /**
   * 云端审批历史快照缓存（懒构建一次；技术方案 §3.1「按需构建」）。构建时机 =
   * 第一次需要评分的调用（gate 返回需评分前由 dispatchTool 触发）。null = 未构建；
   * 空数组 = 构建过但没有可用的历史样本。压缩重载不主动失效——样本是「调用尝试」
   * 而非上下文，压缩后仍成立，只是窗口外的样本拿不到（不足五次就少传）。
   */
  cloudApprovalRecentCache: Array<{ tool: string; arguments: unknown }> | null = null;

  addUserMessage(content: string | ContentPart[]): void {
    this.messages.push({ role: 'user', content });
  }

  addSystemMessage(content: string, runOnly = false): void {
    // 使用 user role 避免许多模型不支持中途 system message 的问题；
    // 外裹 <system-notice> 标签帮助模型区分系统注入的通知与真实用户输入。
    const msg: ChatMessage = {
      role: 'user',
      content: `<system-notice>\n${content}\n</system-notice>`,
    };
    if (runOnly) Object.assign(msg, { [privateSubagentNotice]: true });
    this.messages.push(msg);
    this.ephemeralSystemMessages.push(msg);
  }

  addAssistantMessage(content: string | null | undefined, toolCalls?: ToolCall[] | null, reasoningContent?: string | null): void {
    const hasToolCalls = toolCalls != null && toolCalls.length > 0;
    this.messages.push({
      role: 'assistant',
      content: content ?? '',
      toolCalls: hasToolCalls ? toolCalls : undefined,
      reasoningContent: reasoningContent != null && reasoningContent !== '' ? reasoningContent : undefined,
    });
  }

  addToolResult(toolCallId: string, result: string | null | undefined): void {
    this.messages.push({
      role: 'tool',
      toolCallId,
      content: result ?? '',
    });
  }

  registerToolAttachment(toolCallId: string | null | undefined, attachment: ToolAttachment | null | undefined): void {
    if (toolCallId != null && attachment != null) {
      this.toolAttachments.set(toolCallId, attachment);
    }
  }

  addUsage(usage: ChatUsage | null | undefined): void {
    if (!usage) return;
    this.totalUsage = {
      promptTokens: this.totalUsage.promptTokens + usage.promptTokens,
      completionTokens: this.totalUsage.completionTokens + usage.completionTokens,
      totalTokens: this.totalUsage.totalTokens + usage.totalTokens,
    };
  }

  clearPendingToolCalls(): void {
    this.pendingToolCalls = null;
  }
}
