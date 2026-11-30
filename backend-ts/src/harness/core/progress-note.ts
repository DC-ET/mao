import type { ChatRequest } from '../llm/chat-request.js';
import { clipByCodePoints } from '../../common/utf8.js';
import { wrapNotice } from './no-progress-notice.js';

/**
 * Agent 执行进展播报（静默轮旁路摘要，技术方案 2026-11-30）。
 *
 * 本模块只放纯函数与无副作用状态机：触发口径（静默轮判定 / 冷却 / 上限）与旁路请求构建、
 * 文本清洗都在这里，运行时（agent-loop 挂点）与测试共用同一份口径——和 no-progress-notice
 * 分层理由相同：任何一处单独改口径都会让执行行为与测试预期分叉。
 *
 * 关键不变量：
 * - 播报文本只经 listener 旁路出口展示，不进 context.messages、不进消息表、不进压缩边界判定；
 * - 旁路请求与主请求同源（同 system / tools / messages / promptCacheKey），仅尾部多一条
 *   synthetic user 消息——provider 侧前缀缓存命中共享部分；
 * - 每执行计数（maxPerExecution）只随执行实例销毁重置，不因出现正文而重置（否则间歇性
 *   正文的执行可无上限产出播报）。
 */

/** 旁路调用超时（ms）：代码级防爆阀，不进管理后台。 */
export const PROGRESS_NOTE_TIMEOUT_MS = 45_000;
/** 播报文本长度上限（字符）：代码级防爆阀；prompt 里要求 ≤80 字，这里是硬截断。 */
export const PROGRESS_NOTE_MAX_CHARS = 120;

/** synthetic user 文案（`<system-notice>` 包裹，便于模型区分系统注入）。 */
export const PROGRESS_NOTE_PROMPT = [
  '请基于以上对话，用 1-2 句话向用户简述当前任务进展：正在做什么、已经得到什么结果、下一步做什么。',
  '要求：不超过 80 字；跟随用户消息的主要语言；不要复述密钥、token 等敏感信息；',
  '不要输出标题、列表、Markdown 标记或任何解释，只输出进展说明本身。',
].join('\n');

export interface ProgressNoteConfig {
  /** 连续静默轮阈值（settings `harness.progressNote.silentRounds`，clamp [3,100]）。 */
  silentRounds: number;
  /** 两次播报的最小间隔轮数（clamp [1,50]）。 */
  cooldownRounds: number;
  /** 单次执行内播报条数上限（硬顶；只随执行实例销毁重置）。 */
  maxPerExecution: number;
}

/**
 * 每次执行一个实例的静默轮状态机。压缩不重置——播报针对的是模型行为，不是窗口内容。
 *
 * 口径：一轮「有说明」= 该轮 assistant content 去空白后非空（thinking 不算，IM 不展示）。
 * 空响应轮（无 content 无 tool_calls，走退避重试）不进入 observe——由调用方只挂在工具轮路径。
 */
export class ProgressNoteTrigger {
  private silentStreak = 0;
  /** 已观察的轮数（含静默轮与有正文轮）：冷却按它计量。 */
  private observedRounds = 0;
  /** 上次触发（或有正文重置）时的 observedRounds；-1 表示从未发生。 */
  private cooldownBase = -1;
  /** 本次执行已触发次数（硬顶计数）。 */
  private emitted = 0;

  observeRound(hadNarration: boolean): void {
    this.observedRounds += 1;
    if (hadNarration) {
      // 有正文：静默轮归零、冷却基点重置到本轮；每执行计数不重置（硬顶只随执行实例销毁重置）。
      this.silentStreak = 0;
      this.cooldownBase = this.observedRounds;
      return;
    }
    this.silentStreak += 1;
  }

  /**
   * 是否触发一次播报。命中即记账（触发轮、条数）——上限计数在触发时已记，
   * 空结果同样占额度：限额针对 LLM 调用次数而非展示条数，避免模型持续返空时
   * 每阈值轮都白烧一次调用。
   */
  takeAction(config: ProgressNoteConfig): boolean {
    if (this.silentStreak < config.silentRounds) return false;
    if (this.emitted >= config.maxPerExecution) return false;
    if (this.cooldownBase >= 0 && this.observedRounds - this.cooldownBase < config.cooldownRounds) return false;
    this.cooldownBase = this.observedRounds;
    this.emitted += 1;
    return true;
  }

  /** 当前连续静默轮数（测试与日志用）。 */
  get streak(): number {
    return this.silentStreak;
  }

  /** 本次执行已触发次数（测试与日志用）。 */
  get emittedCount(): number {
    return this.emitted;
  }
}

/**
 * 由主请求构建旁路请求：浅拷贝 + 尾部追加一条 synthetic user 消息。
 * system / tools / promptCacheKey 原样保留（tools 留在请求里是为了前缀逐字节一致，缓存友好；
 * 响应若带 tool_calls 由调用方忽略，只取 content）。原 request 与其 messages 不被 mutate。
 */
export function buildProgressNoteRequest(request: ChatRequest): ChatRequest {
  const messages = [
    ...(request.messages ?? []),
    { role: 'user', content: wrapNotice(PROGRESS_NOTE_PROMPT) },
  ];
  return {
    ...request,
    messages,
    stream: false,
    temperature: 0.3,
    reasoning: { effort: 'none' },
    thinking: { type: 'disabled' },
    enableThinking: false,
  };
}

/**
 * 行首噪声（循环剥到稳定）：Markdown 结构标记（标题/引用/列表）、强调标记（`**`/`__`）、
 * 中文括号（【】）、带终止符的「进展：」类标签、裸冒号。
 *
 * 标签必须带终止符（冒号 / 强调标记 / 右括号）才剥——否则「状态正常」会被误剥成「正常」。
 * 例：`# **当前进展说明**：- 正在查日志` → `正在查日志`。
 */
const LEADING_NOISE = new RegExp(
  '^(?:'
  + '\\*\\*|__'
  + '|【|】'
  + '|#{1,6}\\s*'
  + '|>\\s?'
  + '|[-*+]\\s+'
  + '|\\d+[.、)]\\s+'
  + '|(?:当前)?(?:进展|进度|状态)(?:说明|报告|小结|总结)?\\s*(?:[:：]|\\*\\*|__|】)'
  + '|[:：]\\s*'
  + ')',
);

/**
 * 剥行首标签与 Markdown 结构标记（循环到稳定）：`# 进展：- xxx` → `xxx`。
 * 只剥行首——正文里的 Markdown 由展示层 MarkdownContent 渲染，无需在此处理。
 */
function stripLeadingNoise(text: string): string {
  let out = text;
  for (let i = 0; i < 8; i += 1) {
    const before = out;
    out = out.replace(LEADING_NOISE, '');
    if (out === before) break;
  }
  return out.trim();
}

/** 剥成对包裹引号（中英文引号均可，循环两层）：`"xxx"` / 「xxx」 / 『xxx』 → xxx。 */
function stripWrappingQuotes(text: string): string {
  const pairs: Array<[string, string]> = [['"', '"'], ['\'', '\''], ['「', '」'], ['『', '』'], ['《', '》']];
  let out = text;
  for (let i = 0; i < 2; i += 1) {
    const hit = pairs.find(([open, close]) => out.length >= 2 && out.startsWith(open) && out.endsWith(close));
    if (hit == null) break;
    out = out.slice(hit[0].length, out.length - hit[1].length).trim();
  }
  return out;
}

/**
 * 清洗播报文本：剥行首标签 / Markdown 标记 / 包裹引号，折叠连续空白，超 120 字截断加 `…`。
 * 只做形式清洗，不做语义质检（误杀成本高于空话成本——弱模型可能输出「正在处理中…」类空话，
 * 接受为已知限制）。同输入逐字节确定；结果为空返回 null（调用方丢弃）。
 */
export function cleanProgressNote(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  if (raw.trim() === '') return null;
  const stripped = stripWrappingQuotes(stripLeadingNoise(raw).replace(/\s+/g, ' ').trim());
  if (stripped === '') return null;
  const clipped = clipByCodePoints(stripped, PROGRESS_NOTE_MAX_CHARS);
  return clipped.length < stripped.length ? `${clipped}…` : clipped;
}
