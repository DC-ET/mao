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
 * - 旁路请求与主请求同源（同 system / tools / messages / promptCacheKey **以及全部生成参数**：
 *   temperature / reasoning_effort / thinking 一律沿用主请求，不另设），仅 stream 改 false 并在
 *   尾部多一条 synthetic user 消息——provider 侧前缀缓存命中共享部分。sub2api 类网关的前缀缓存
 *   按「参数组合 + 前缀」分桶，改任何一个生成参数都会掉出主循环已养热的缓存桶（2026-11-30 实测：
 *   只改 temperature 的首发请求命中 0，第二次才命中；改 stream 不影响分桶）；
 * - 每条播报只描述「上一次播报之后」的增量：上次播报文本不进上下文，必须显式放进尾部 prompt，
 *   否则模型会反复总结整体进度；
 * - 每执行计数（maxPerExecution）只随执行实例销毁重置，不因出现正文而重置（否则间歇性
 *   正文的执行可无上限产出播报）。
 */

/** 旁路调用超时（ms）：代码级防爆阀，不进管理后台。 */
export const PROGRESS_NOTE_TIMEOUT_MS = 45_000;
/** 播报文本长度上限（字符）：代码级防爆阀；prompt 里要求 ≤80 字，这里是硬截断。 */
export const PROGRESS_NOTE_MAX_CHARS = 500;

/** synthetic user 文案（`<system-notice>` 包裹，便于模型区分系统注入）。 */
export const PROGRESS_NOTE_PROMPT = [
  '请基于以上对话，以第一人称（我）用一句话向用户说明当前进展，以及下一步打算怎么做。',
  '只写已经得到的结果和下一步打算；不要用「正在……」描述当前动作，也不要复述任务背景。',
  '要求：使用第一人称（我），不要称呼自己为 Agent；不超过 80 字；跟随用户消息的主要语言；不要复述密钥、token 等敏感信息；',
  '不要输出标题、列表、Markdown 标记或任何解释，只输出这一句话。',
].join('\n');

/** 增量播报的 prompt 上下文（首条播报全部为 null）。 */
export interface ProgressNotePromptContext {
  /** 上一次成功播报的文本；缺省 / null / 空白 = 本次执行的第一条播报。 */
  previousNote?: string | null;
  /** 上次播报所处的轮次，仅用于给模型定位增量区间。 */
  previousRound?: number | null;
  /** 本次播报覆盖的起始轮次（上次播报之后的第一轮）。 */
  roundFrom?: number | null;
  /** 本次播报覆盖的结束轮次（触发轮）。 */
  roundTo?: number | null;
}

/**
 * 构建旁路 prompt：首条播报概述当前状态；后续播报只要求**增量**（上次播报之后的新进展）。
 *
 * 播报文本不进上下文，模型不知道上次对用户说过什么——不把上次文本与覆盖轮次显式放进尾部，
 * 模型就会每 15 轮把整体进度重说一遍，长任务里十条播报几乎同义。
 */
export function buildProgressNotePrompt(ctx: ProgressNotePromptContext = {}): string {
  const previous = ctx.previousNote?.trim();
  if (previous == null || previous === '') return PROGRESS_NOTE_PROMPT;
  const range = ctx.roundFrom != null && ctx.roundTo != null
    ? `覆盖范围：第 ${ctx.roundFrom}–${ctx.roundTo} 轮${ctx.previousRound != null ? `（上次播报在第 ${ctx.previousRound} 轮）` : ''}。`
    : null;
  return [
    '请基于以上对话，以第一人称（我）用一句话向用户说明**上一次播报之后**的最新进展，以及下一步打算怎么做。',
    '只写这段时间新得到的结果和下一步打算；不要用「正在……」描述当前动作，也不要复述任务背景。',
    '要求：使用第一人称（我），不要称呼自己为 Agent；不超过 80 字；跟随用户消息的主要语言；不要复述密钥、token 等敏感信息；',
    '不要输出标题、列表、Markdown 标记或任何解释，只输出这一句话。',
    '只写新增进展：不要重复已经播报过的内容，也不要从头总结整个任务；最近几轮如果只是重复动作或没有实质进展，就说明卡在哪里、下一步打算怎么做，不要编造新结论。',
    ...(range == null ? [] : [range]),
    `上一次播报（已对用户说过，勿复述）：${previous}`,
  ].join('\n');
}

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
 *
 * 除 `stream` 外**所有字段原样保留**：system / tools / messages / promptCacheKey 决定前缀是否逐字节
 * 一致，temperature / reasoning / thinking 决定网关的缓存分桶——sub2api 类网关按「参数组合 + 前缀」
 * 缓存，任何一处另设都会掉出主循环已养热的桶，首条播报按全价输入计费（2026-11-30 实测）。`stream`
 * 改 false 只为拿完整 usage 并简化解析，实测不参与分桶。原 request 与其 messages 不被 mutate。
 */
export function buildProgressNoteRequest(
  request: ChatRequest,
  prompt: string = PROGRESS_NOTE_PROMPT,
): ChatRequest {
  const messages = [
    ...(request.messages ?? []),
    { role: 'user', content: wrapNotice(prompt) },
  ];
  return {
    ...request,
    messages,
    stream: false,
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
 * 清洗播报文本：剥行首标签 / Markdown 标记 / 包裹引号，折叠连续空白，超 500 字截断加 `…`。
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
