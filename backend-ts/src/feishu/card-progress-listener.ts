import type { AgentEventListener, ProgressNote } from '../harness/core/agent-event-listener.js';
import type { ChatUsage, ToolCall } from '../harness/llm/chat-request.js';
import { ToolResultSummarizer } from '../session/util/tool-result-summarizer.js';
import { maskCloudApprovalDenial } from '../session/util/cloud-approval-mask.js';
import { USER_HIDDEN_TOOL_NAMES } from '../harness/tool/user-hidden-tools.js';
import { stripCitationMarkers } from '../session/util/citation-markers.js';
import { clipByCodePoints } from '../common/utf8.js';
import { CARD_BODY_MAX, clipCardText } from '../common/card-text.js';
import { formatFeishuDuration } from './progress-card.js';
import { errorText } from '../common/errors.js';

export interface FeishuCardProgress {
  /**
   * @param terminalMessageId 仅 COMPLETED 终态携带：该卡终态回复对应的 ASSISTANT 消息 ID，
   *                          由调用方在读取终态回复的同一时刻确定（与卡片正文同源），
   *                          供完成卡快照按卡归属落库；其余状态不传。
   */
  update(status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED', round: number, content: string, tools: string[], terminalMessageId?: number): Promise<void>;
}

type ToolProgress = { name: string; argumentsJson: string | null; summary: string | null; startedAtMs: number | null };

/** 进度卡在途工具耗时刷新的默认间隔：与 app-config `feishu.bot.cardToolTickMs` 默认值一致。 */
const DEFAULT_TOOL_TICK_MS = 3000;
/** 展示阈值：耗时满 1s 才显示（亚秒一闪而过只是噪音；与桌面端 0.0.465 口径一致）。 */
const MIN_ELAPSED_DISPLAY_MS = 1000;

/**
 * Collects one LLM loop round and updates a Feishu progress card at round boundaries.
 *
 * 轮次只有工具调用时（如轮询登录状态），卡片回退展示上一轮最近的正文：
 * Agent 常把登录链接写在 content 里、再用 shell 轮询状态，不兜底的话用户看不到链接，
 * 任务看起来卡住（`carriedContent`）。
 */
export class FeishuCardProgressListener implements AgentEventListener {
  private round = 0;
  private readonly roundOffset: number;
  private content = '';
  /** 本轮流式正文已超卡片上限：内容冻结，后续增量不再累积（卡片展示不了更多）。 */
  private contentTruncated = false;
  /** 上一轮收尾时留下的正文：本轮没有 assistant content 时用它撑住卡片。 */
  private carriedContent = '';
  /**
   * 最近一条执行进展播报（2026-11-30 §3.5.1）：静默轮旁路生成的一句进展说明。
   * 优先级低于本轮真实 content、高于 carriedContent；跨轮保留，被新播报替换。
   */
  private progressNote: string | null = null;
  /** 首个轮次的「正在思考…」占位是否已推送：仅首次思考推送，后续轮次不重刷（避免进度重置感）。 */
  private initialThinkingPushed = false;
  /** 首次思考的起表时刻：占位「正在思考…」显示期间用于耗时刷新；思考结束（首段内容/工具/轮收尾）置 null。 */
  private thinkingStartedAtMs: number | null = null;
  private readonly tools = new Map<string, ToolProgress>();
  /** 用户隐藏工具（report_issue，2026-11-27 §6.3 #7）：start 早退登记 id，result/args 据此跳过，卡片无痕迹。 */
  private readonly hiddenToolCallIds = new Set<string>();
  private pending: Promise<void> = Promise.resolve();
  /** 在途工具耗时的周期刷新定时器；仅在有工具在跑期间存在（见 ensureTicker/stopTicker）。 */
  private ticker: ReturnType<typeof setInterval> | null = null;
  /** 终局标志：complete/cancel/fail/onError 后置位，tick 回调里二次把关，防止极端路径下定时器复活。 */
  private finished = false;

  /**
   * @param roundOffset 崩溃恢复/重试时，当前任务已完成的 LLM 轮数。
   *                    AgentLoop 仍从 1 计本趟循环，卡片展示 offset+loopRound。
   * @param tickMs 在途工具耗时刷新间隔（ms）；0 关闭周期刷新（仅事件推送）。
   * @param now 时钟注入点，供测试确定性驱动 tick；生产用 Date.now。
   */
  constructor(
    private readonly progress: FeishuCardProgress,
    roundOffset = 0,
    private readonly tickMs: number = DEFAULT_TOOL_TICK_MS,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.roundOffset = normalizeRoundOffset(roundOffset);
    this.round = this.roundOffset;
  }

  /** 当前展示轮次（含崩溃恢复 offset）；供终态降级卡片保持「共 N 轮」口径一致。 */
  get currentRound(): number {
    return this.round;
  }

  onRoundStart(round: number): void {
    this.round = this.displayRound(round);
    // 仅首个轮次推送「正在思考…」占位：把首卡的「任务已接收，正在准备执行。」推进到思考态，
    // 首次调用常要几十秒才产出内容，卡片不动会让用户以为任务卡住；
    // 占位带耗时后缀并挂周期刷新（与在途工具耗时同一间隔），等待期间用户能看到时间在走。
    // 后续轮次保持卡片现状（已展示的进展与轮次）不再重刷——每轮开始都重刷成「正在思考…」
    // 会抹掉已完成的轮次记录（如第 36 轮时正文只剩「正在思考…」），让人误以为进度重置。
    if (this.initialThinkingPushed) return;
    this.initialThinkingPushed = true;
    this.thinkingStartedAtMs = this.now();
    this.queue('RUNNING', this.displayContent(), this.toolsList(this.now()), this.round);
    this.ensureTicker();
  }

  onContentDelta(delta: string): void {
    // 换行、空行经常单独成为一个 delta。累积时不能 trim，否则段末换行被吃掉，
    // 下一段会粘在上一句后面。询问态卡片会停在这份正文上，标题和列表就挤成一段。
    if (delta === '' || this.contentTruncated) return;
    // 首个非空白增量到达：模型已开始输出（首 token），首次思考结束、停耗时刷新；
    // 纯空白 delta（换行等）不算产出，思考计时继续。
    if (this.thinkingStartedAtMs != null && delta.trim() !== '') {
      this.thinkingStartedAtMs = null;
      if (!this.hasRunningTool()) this.stopTicker();
    }
    const next = this.content + delta;
    if (next.length > CARD_BODY_MAX) {
      // 超过卡片上限：按段落/行边界截断并附「正文过长」提示，随后冻结。
      // 不提示而按码点硬切会让用户以为内容凭空少了一半（2026-11-30 线上巡检报告案例）。
      this.content = clipCardText(next, CARD_BODY_MAX);
      this.contentTruncated = true;
      return;
    }
    this.content = next;
  }

  onToolCallStart(toolCall: ToolCall): void {
    const toolCallId = toolCall.id ?? `tool-${this.tools.size}`;
    const name = toolCall.function?.name ?? '未知工具';
    // 用户隐藏工具：登记 id 后早退——不建工具行、不推卡片、不挂耗时刷新。
    if (USER_HIDDEN_TOOL_NAMES.has(name)) {
      this.hiddenToolCallIds.add(toolCallId);
      return;
    }
    const previous = this.tools.get(toolCallId);
    // 起表时刻只在首次登记时打点：同 id 的重复 start / 参数增量都不重置，否则耗时永远走不起来。
    this.tools.set(toolCallId, {
      name,
      argumentsJson: toolCall.function?.arguments ?? previous?.argumentsJson ?? null,
      summary: previous?.summary ?? null,
      startedAtMs: previous?.startedAtMs ?? this.now(),
    });
    // 工具已开始：思考占位让位给工具行（思考耗时停止累加）。
    this.thinkingStartedAtMs = null;
    // 工具触发即推送一次进度，长耗时工具执行期间用户可见"执行中"状态，而不是等结果返回。
    this.queue('RUNNING', this.displayContent(), this.toolValues(this.now()), this.round);
    // 首个在途工具出现即挂周期刷新；后续 tick 每 tickMs 重推一次带耗时的卡。
    this.ensureTicker();
  }

  onToolCallArgsDelta(toolCallId: string, argumentsJson: string): void {
    if (this.hiddenToolCallIds.has(toolCallId)) return;
    const tool = this.tools.get(toolCallId);
    if (tool == null) return;
    const before = formatToolLine(tool, this.now());
    tool.argumentsJson = argumentsJson;
    // 流式参数拼完后（尤其是 shell command）立刻刷新卡片，不必等整轮 LLM 流结束。
    if (formatToolLine(tool, this.now()) !== before) {
      this.queue('RUNNING', this.displayContent(), this.toolValues(this.now()), this.round);
    }
  }

  onToolCallResult(toolCallId: string, result: string): void {
    // 用户隐藏工具：start 已早退，result 同样跳过（下方乱序兜底对它不建卡片）。
    if (this.hiddenToolCallIds.delete(toolCallId)) return;
    const tool = this.tools.get(toolCallId);
    if (tool == null) {
      // 乱序兜底：结果先于 start 到达的 entry 没有起表时刻，不参与计时。
      // 云端审批拒绝（2026-12-16）：飞书卡片摘要同样基于脱敏文本，不透出评分/阈值
      this.tools.set(toolCallId, { name: `工具 ${toolCallId}`, argumentsJson: null, summary: clipByCodePoints(maskCloudApprovalDenial(result).replace(/\s+/g, ' ').trim(), 240), startedAtMs: null });
      return;
    }
    const displayResult = maskCloudApprovalDenial(result);
    tool.summary = ToolResultSummarizer.summarize(tool.name, tool.argumentsJson, displayResult)
      ?? clipByCodePoints(displayResult.replace(/\s+/g, ' ').trim(), 240);
    // 最后一个在途工具结束即停刷新；模型思考阶段卡片静止是既有行为。
    if (!this.hasRunningTool()) this.stopTicker();
  }

  onMessageEnd(_usage: ChatUsage): void {}

  onProgressNote(note: ProgressNote): void {
    // 终态守卫（§3.5.1，必填）：播报是即发即忘的 45s 旁路调用，完全可能在
    // complete()/cancel()/fail() 之后才回来；而 queue/safeUpdate/progress.update 全链都不检查
    // 终态（finished 只被 tick/ensureTicker 消费），终态后再排一个 RUNNING 会把已完成的卡片
    // 打回运行态（丢弃 terminalElapsedMs，飞书侧 lastSubagents/clearAsks 按运行中重算）。
    // complete() 内的 flush() 只排空此前入队的更新，挡不住之后到来的——只能在此入口拦。
    // 该守卫同时覆盖无进展中止路径（NoProgressLoopException 不置 cancelFlag，在途播报只能在此拦截）。
    if (this.finished) return;
    this.progressNote = note.text;
    this.queue('RUNNING', this.displayContent(), this.toolValues(this.now()), this.round);
  }

  onRoundEnd(round: number): void {
    this.round = this.displayRound(round);
    this.thinkingStartedAtMs = null;
    this.stopTicker();
    this.queue('RUNNING', this.displayContent(), this.toolsList(this.now()), this.round);
    // 本轮正文留给下一轮兜底（如登录链接），随后清空本轮累积。
    if (this.content.trim() !== '') this.carriedContent = this.content;
    this.content = '';
    this.contentTruncated = false;
    this.tools.clear();
    this.hiddenToolCallIds.clear();
  }

  onError(error: unknown): void {
    this.finished = true;
    this.stopTicker();
    const message = error instanceof Error ? error.message : 'Agent 执行异常';
    this.queue('FAILED', message);
  }

  async complete(finalContent: string, terminalMessageId?: number): Promise<boolean> {
    this.finished = true;
    this.stopTicker();
    await this.flush();
    // 渠道卡片不渲染来源区，终态正文同样剥掉 [^n^]（与 displayContent 同口径）：
    // 正常路径的入参已由 getLatestAssistantReply 剥过，这里兜住崩溃恢复等其他调用方
    return this.updateTerminal('COMPLETED', this.round, trimCardText(stripCitationMarkers(finalContent)), [], terminalMessageId);
  }

  async cancel(interrupted = false): Promise<boolean> {
    this.finished = true;
    this.stopTicker();
    await this.flush();
    const message = interrupted ? '已被下一条指令中断。' : '任务已取消。';
    return this.updateTerminal('CANCELLED', this.round, message, []);
  }

  async fail(message: string): Promise<boolean> {
    this.finished = true;
    this.stopTicker();
    await this.flush();
    // 终态卡不展示执行中耗时（耗时是 RUNNING 态的专属语义）：nowMs 传 null 关闭耗时后缀。
    return this.updateTerminal('FAILED', this.round, trimCardText(message), this.toolValues(null));
  }

  private queue(status: 'RUNNING' | 'FAILED', content = this.content, tools = this.toolValues(this.now()), round = this.round): void {
    this.pending = this.pending.then(async () => { await this.safeUpdate(status, round, content, tools); });
  }

  /**
   * 卡片正文（§3.5.1 优先级）：本轮真实 content > 执行进展播报 > 上一轮 carriedContent >
   * 首次思考占位。真实 content 到达即自然接管（onContentDelta 累积后此处优先返回）；
   * complete()/cancel()/fail() 传终态正文，播报自然退场。
   * 空串视为没有正文（只有换行的 delta 不兜底），保证纯工具轮仍显示上轮的链接/说明。
   * 渠道卡片不渲染来源区，[^n^] 标记在此统一剥掉（与最终文本出口同口径）。
   */
  private displayContent(): string {
    const raw = this.content.trim() !== '' ? this.content
      : (this.progressNote != null && this.progressNote.trim() !== '' ? this.progressNote : this.carriedContent);
    const text = stripCitationMarkers(raw);
    if (text.trim() !== '') return text;
    return this.thinkingText() ?? '';
  }

  /** 首次思考占位文案：起表后满 1s 附耗时（`正在思考…（3 秒）`，与工具耗时同口径）；未在思考返回 null。 */
  private thinkingText(): string | null {
    if (this.thinkingStartedAtMs == null) return null;
    const elapsedMs = this.now() - this.thinkingStartedAtMs;
    if (elapsedMs < MIN_ELAPSED_DISPLAY_MS) return THINKING_TEXT;
    return `${THINKING_TEXT}（${formatFeishuDuration(elapsedMs)}）`;
  }

  private async safeUpdate(status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED', round: number, content: string, tools: string[], terminalMessageId?: number): Promise<boolean> {
    try {
      await this.progress.update(status, round, trimCardText(content), tools, terminalMessageId);
      return true;
    } catch (error) {
      console.warn(`飞书进度卡片更新失败: ${errorText(error)}`);
      return false;
    }
  }

  private async updateTerminal(status: 'COMPLETED' | 'FAILED' | 'CANCELLED', round: number, content: string, tools: string[], terminalMessageId?: number): Promise<boolean> {
    return this.safeUpdate(status, round, content, tools, terminalMessageId);
  }

  /**
   * @param nowMs 计时基准：事件/tick 推送传当前时刻（在途行带耗时后缀）；
   *              null 用于终态卡（FAILED 可能残留未结束工具），不展示执行中耗时。
   */
  private toolValues(nowMs: number | null): string[] {
    return [...this.tools.values()].map((tool) => formatToolLine(tool, nowMs));
  }

  private toolsList(nowMs: number | null): string[] {
    return this.toolValues(nowMs);
  }

  /** 是否有在途工具：无 summary 且已起表（乱序兜底 entry 无起表时刻，不算在途）。 */
  private hasRunningTool(): boolean {
    for (const tool of this.tools.values()) {
      if (tool.summary == null && tool.startedAtMs != null) return true;
    }
    return false;
  }

  private ensureTicker(): void {
    if (this.finished || this.ticker != null || this.tickMs <= 0) return;
    this.ticker = setInterval(() => this.tick(), this.tickMs);
    // 双保险：即使异常路径漏了 stopTicker，也不拖住 Node 进程退出。
    this.ticker.unref?.();
  }

  private stopTicker(): void {
    if (this.ticker == null) return;
    clearInterval(this.ticker);
    this.ticker = null;
  }

  private tick(): void {
    if (this.finished) return;
    // 有在途工具或仍在首次思考：按 tickMs 重推带耗时的卡；两态都没有则无内容可刷新。
    if (!this.hasRunningTool() && this.thinkingStartedAtMs == null) return;
    this.queue('RUNNING', this.displayContent(), this.toolValues(this.now()), this.round);
  }

  private displayRound(loopRound: number): number {
    const n = Number.isFinite(loopRound) ? Math.max(0, Math.floor(loopRound)) : 0;
    return this.roundOffset + n;
  }

  private async flush(): Promise<void> {
    await this.pending;
  }
}

/** 首次思考占位文案：区别于首卡「正在准备执行」，明确 agent 已进入思考；满 1s 后附耗时后缀（如 `正在思考…（1 分 30 秒）`）。 */
const THINKING_TEXT = '正在思考…';

/** 只去掉整段首尾空白。内部换行必须保留，发出卡片时再调用。超限时按段落/行边界截断并附提示。 */
function trimCardText(value: string): string {
  return clipCardText(value.trim(), CARD_BODY_MAX);
}

function normalizeRoundOffset(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

/**
 * 当前任务已完成的 LLM 轮数：最后一条 USER 之后的 ASSISTANT 条数。
 * 崩溃恢复与失败重试用来把飞书卡片轮次接上，避免从 0/1 重计。
 */
export function countCompletedAgentRounds(messages: Array<{ role?: string | null }> | null | undefined): number {
  if (messages == null || messages.length === 0) return 0;
  let start = 0;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'USER') start = i + 1;
  }
  let count = 0;
  for (let i = start; i < messages.length; i++) {
    if (messages[i].role === 'ASSISTANT') count++;
  }
  return count;
}

/** 飞书工作区命令常以 `cd …/oc_<id> &&` 开头，前缀约 80 字；留出后面的实际命令。 */
const RUNNING_COMMAND_MAX = 240;

/**
 * 工具行文案：
 * - 已结束（有 summary）：`name：摘要`，不带耗时（耗时是执行中专属语义，摘要保持结果语义纯净）。
 * - 在途且有 detail：`name：detail（执行中 · 1 分 30 秒）`；无 detail：`name：执行中…（1 分 30 秒）`。
 * - 耗时满 1s 才显示；nowMs 为 null（终态卡）不显示。
 */
function formatToolLine(tool: ToolProgress, nowMs: number | null): string {
  if (tool.summary) return `${tool.name}：${tool.summary}`;
  const elapsed = runningElapsedText(tool, nowMs);
  const running = runningToolDetail(tool);
  if (running) {
    const base = `${tool.name}：${running}（执行中）`;
    return elapsed == null ? base : `${tool.name}：${running}（执行中 · ${elapsed}）`;
  }
  const base = `${tool.name}：执行中…`;
  return elapsed == null ? base : `${base}（${elapsed}）`;
}

/** 在途耗时文案：未起表 / 不足 1s / 非计时场景（nowMs=null）返回 null，不追加后缀。 */
function runningElapsedText(tool: ToolProgress, nowMs: number | null): string | null {
  if (nowMs == null || tool.startedAtMs == null) return null;
  const elapsedMs = nowMs - tool.startedAtMs;
  if (elapsedMs < MIN_ELAPSED_DISPLAY_MS) return null;
  return formatFeishuDuration(elapsedMs);
}

/** 执行中优先展示 shell 命令；其它工具复用摘要器的无结果预览（有具体参数时）。 */
function runningToolDetail(tool: ToolProgress): string | null {
  if (tool.name.toLowerCase() === 'shell') {
    const command = extractShellCommand(tool.argumentsJson);
    if (command) return `\`${escapeInlineCode(truncateCard(command, RUNNING_COMMAND_MAX))}\``;
  }
  const preview = ToolResultSummarizer.summarize(tool.name, tool.argumentsJson, null);
  if (preview == null || preview.trim() === '') return null;
  if (preview.toLowerCase() === tool.name.toLowerCase()) return null;
  if (GENERIC_RUNNING_LABELS.has(preview)) return null;
  return preview;
}

const GENERIC_RUNNING_LABELS = new Set([
  'Shell 命令',
  '读取 文件',
  '写入 文件',
  '编辑 文件',
]);

function extractShellCommand(argumentsJson: string | null): string | null {
  const args = parseArgsObject(argumentsJson);
  if (args == null) return null;
  const command = args.command;
  if (typeof command !== 'string') return null;
  const normalized = command.replace(/\s+/g, ' ').trim();
  return normalized === '' ? null : normalized;
}

function parseArgsObject(argumentsJson: string | null): Record<string, unknown> | null {
  if (argumentsJson == null || argumentsJson.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(argumentsJson);
    if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function escapeInlineCode(text: string): string {
  return text.replace(/`/g, "'");
}

function truncateCard(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
