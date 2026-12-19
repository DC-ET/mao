import { feishuAskCustomName, feishuAskSelectName, feishuAskSubmitName } from './ask-answers.js';
import type { FeishuPendingAsk } from './ask-form-store.js';
import { CARD_BODY_MAX, clipCardText } from '../common/card-text.js';

/** 飞书进度卡片状态：RUNNING 为执行中，其余为终态。 */
export type FeishuCardStatus = 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';

/** 进度卡展示用的运行中子代理摘要（与 harness 层解耦，由装配层映射）。 */
export interface FeishuSubagentSummary {
  taskId: number;
  agentType: string | null;
  title: string;
  status: string;
  round: number;
}

/** 进度卡操作按钮携带的执行归属（点击者须为原发送者）。 */
export interface FeishuProgressCancelAction {
  sessionId: number;
  sender: string;
  /** 失败卡「重试」定位 bot 客户端；缺失时不渲染重试按钮。 */
  botId?: number;
}

/** 完成卡「点踩」按钮文案：同一 act 服务端 toggle，已点踩态为红色高亮。 */
export const FEISHU_DISLIKE_BUTTON = {
  idle: '👎 不满意',
  disliked: '👎 已点踩 · 再点取消',
} as const;

const STATUS_TITLES: Record<FeishuCardStatus, string> = {
  RUNNING: '正在处理',
  COMPLETED: '处理完成',
  FAILED: '处理失败',
  CANCELLED: '任务已取消',
};

/**
 * 飞书卡片 markdown 最多渲染 5 张表格：第 6 张起飞书返回
 * `400/230099 Failed to create card content, ext=ErrCode: 11310`，整张卡发不出去。
 * 2026-11-14~11-20 回看：1497 张完成卡里正文表格 > 5 的 2 张全部终态 PATCH 失败且卡片永久停在
 * 「正在处理」（重试与降级卡片同内容同样失败），故超出部分统一转 fenced code block。
 */
const MAX_CARD_TABLES = 5;

/**
 * 限制卡片正文的 markdown 表格数：前 N 张保持原样，其余表格整体转为 fenced code block
 * （保留列对齐的可读性，又不会被飞书表格计数）。代码块内的 `|` 行不参与识别。
 * 只识别「表格行 + 紧随其后的分隔行（|---|）」这一确定形态，其它内容原样输出。
 */
export function limitMarkdownTables(content: string, max = MAX_CARD_TABLES): string {
  const lines = content.split('\n');
  const out: string[] = [];
  let tables = 0;
  let inFence = false;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isFenceLine(line)) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }
    if (!inFence && isTableRow(line) && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const block = [line, lines[i + 1]];
      i += 2;
      while (i < lines.length && isTableRow(lines[i])) {
        block.push(lines[i]);
        i += 1;
      }
      tables += 1;
      if (tables <= max) {
        out.push(...block);
      } else {
        out.push('```', ...block, '```');
      }
      continue;
    }
    out.push(line);
    i += 1;
  }
  return out.join('\n');
}

/** 代码围栏行（``` 或 ~~~），用于避免把代码块里的管道符误判成表格。 */
function isFenceLine(line: string): boolean {
  return /^\s{0,3}(```|~~~)/.test(line);
}

/** 表格数据/表头行：含管道符的普通行。 */
function isTableRow(line: string): boolean {
  return line.includes('|') && line.trim() !== '';
}

/** 表格分隔行：`|---|---|` / `| --- | :---: |` / `--- | ---` 等。 */
function isTableSeparator(line: string): boolean {
  return /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
}

/** 子代理类型展示文案；未知类型保留原值，避免吞掉自定义 agent 类型。 */
const SUBAGENT_TYPE_LABELS: Record<string, string> = {
  explorer: '调研',
  worker: '开发',
  reviewer: '审查',
  default: '通用',
};

/** 卡片上最多列出的运行中子代理条数，其余折叠为「另有 N 个」。 */
const MAX_CARD_SUBAGENTS = 5;

/**
 * 由网页端/桌面回调地址（或站点根）推导会话详情深链 `…/tasks/{id}`。
 * 无法解析为合法 URL 时返回 undefined，调用方据此不渲染按钮。
 */
export function feishuSessionDetailUrl(webBase: string | null | undefined, sessionId: number): string | undefined {
  const raw = (webBase ?? '').trim();
  if (raw === '' || !Number.isFinite(sessionId)) return undefined;
  try {
    const origin = new URL(raw).origin;
    return `${origin}/tasks/${sessionId}`;
  } catch {
    return undefined;
  }
}

/** 深链站点根来源：可只提供 getSiteBaseUrl()（site.baseUrl → upload.baseUrl）。 */
export interface SessionDetailUrlDeps {
  getSiteBaseUrl(): Promise<string | null>;
}

/**
 * 按站点根推导会话详情深链：优先 site.baseUrl（V170），留空回落 upload.baseUrl。
 * ECP 的 desktopCallbackUrl 只是登录回调占位，即使 ECP 未启用也常有值，
 * 直接取它会把链接指向 mao.example.com 这类假域名，故不再作为来源。
 */
export function createSessionDetailUrlResolver(deps: SessionDetailUrlDeps): (sessionId: number) => Promise<string | undefined> {
  const { getSiteBaseUrl } = deps;
  return async (sessionId: number): Promise<string | undefined> => {
    try {
      const siteBase = await getSiteBaseUrl();
      return feishuSessionDetailUrl(siteBase, sessionId);
    } catch {
      return undefined;
    }
  };
}

/** 「会话详情」跳转按钮：open_url，与 ECP 引导卡同一交互形态。 */
function sessionDetailButton(sessionDetailUrl: string): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '会话详情' },
    type: 'default',
    size: 'sm',
    behaviors: [{
      type: 'open_url',
      default_url: sessionDetailUrl,
      pc_url: sessionDetailUrl,
      ios_url: sessionDetailUrl,
      android_url: sessionDetailUrl,
    }],
  };
}

/**
 * 构建飞书进度卡片（卡片 JSON 2.0）。
 * 状态行：执行中为「第 n 轮」，终态为「共 n 轮 · 耗时 8 分 26 秒」（无耗时数据时只展示轮数）。
 * @param elapsedMs 任务耗时；仅终态展示，执行中传 undefined 避免节流下展示过期读数。
 * @param sessionDetailUrl 网页端会话详情深链；非空时始终附「会话详情」按钮（执行中与「取消任务」并排）。
 * @param action 执行中渲染「取消任务」；FAILED 且带 botId/sender 时渲染「重试」。
 * @param disliked 完成卡点踩态；COMPLETED 且 action != null 时渲染点踩按钮，true 为红色「已点踩 · 再点取消」。
 * @param pendingAsks 执行中尚未提交的提问。终态忽略。每组一个 form，放在工具摘要下方、取消按钮上方。
 * @param subagents 运行中的后台子代理；仅执行中渲染，放在正文下方、本轮工具上方。
 * @param triggerLabel 触发来源行（方案 2026-12-19 §6.4）：仅系统触发路径传入，放在状态行之后、
 *                     正文之前；普通用户消息卡不传（undefined 不渲染，模板兼容）。
 */
export function buildFeishuProgressCard(
  status: FeishuCardStatus, round: number, content: string, tools: string[],
  action?: FeishuProgressCancelAction, elapsedMs?: number, sessionDetailUrl?: string,
  pendingAsks?: FeishuPendingAsk[], disliked = false,
  subagents: FeishuSubagentSummary[] = [],
  triggerLabel?: string,
): Record<string, unknown> {
  const waiting = status === 'RUNNING' && pendingAsks != null && pendingAsks.length > 0;
  const visibleTools = waiting ? tools.filter((tool) => !isAskUserQuestionsToolLine(tool)) : tools;
  const sourceLine = triggerLabel?.trim() ?? '';
  const sections: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: statusLineOf(status, round, elapsedMs, waiting), text_align: 'left', text_size: 'normal_v2' },
  ];
  if (sourceLine !== '') sections.push({ tag: 'markdown', content: `ℹ️ ${sanitizeInlineTitle(sourceLine)}`, text_align: 'left', text_size: 'normal_v2' });
  if (waiting) {
    sections.push({ tag: 'markdown', content: waitingHint(pendingAsks.length), text_align: 'left', text_size: 'normal_v2' });
  }
  if (content.trim() !== '') sections.push({ tag: 'markdown', content: limitMarkdownTables(clipCardText(content, CARD_BODY_MAX)), text_align: 'left', text_size: 'normal_v2' });
  if (status === 'RUNNING') {
    const subagentText = subagentSection(subagents);
    if (subagentText != null) {
      sections.push({ tag: 'markdown', content: subagentText, text_align: 'left', text_size: 'normal_v2' });
    }
  }
  if (visibleTools.length > 0) sections.push({ tag: 'markdown', content: `**本轮工具**\n${visibleTools.map((tool) => `- ${tool}`).join('\n').slice(0, 3000)}`, text_align: 'left', text_size: 'normal_v2' });
  if (waiting) {
    sections.push({ tag: 'hr' });
    pendingAsks.forEach((ask, index) => sections.push(askForm(ask, index)));
  }
  const buttons: Array<Record<string, unknown>> = [];
  // 完成卡提供「点踩」：与桌面端点踩汇入同一张统计表，固定 NO_REASON、来源 feishu。
  if (status === 'COMPLETED' && action != null && action.sender !== '') {
    buttons.push({
      tag: 'button',
      text: { tag: 'plain_text', content: disliked ? FEISHU_DISLIKE_BUTTON.disliked : FEISHU_DISLIKE_BUTTON.idle },
      type: disliked ? 'danger' : 'default',
      size: 'sm',
      value: { kind: 'feishu_progress', act: 'dislike', sessionId: action.sessionId, sender: action.sender },
    });
  }
  // 执行中提供「取消任务」按钮（终态 PATCH 不带按钮，随卡片重写自动消失）。
  if (status === 'RUNNING' && action != null) {
    buttons.push({
      tag: 'button', text: { tag: 'plain_text', content: '取消任务' }, type: 'danger', size: 'sm',
      value: { kind: 'feishu_progress', act: 'cancel', sessionId: action.sessionId, sender: action.sender },
    });
  }
  // 失败卡提供「重试」：与客户端 ExecutionErrorBanner 同语义，基于会话历史续跑。
  if (status === 'FAILED' && action != null && action.sender !== '' && action.botId != null) {
    buttons.push({
      tag: 'button', text: { tag: 'plain_text', content: '重试' }, type: 'primary', size: 'sm',
      value: { kind: 'feishu_progress', act: 'retry', sessionId: action.sessionId, sender: action.sender },
    });
  }
  const detailUrl = sessionDetailUrl?.trim();
  if (detailUrl != null && detailUrl !== '') buttons.push(sessionDetailButton(detailUrl));
  if (buttons.length > 0) {
    sections.push({
      // 卡片 JSON 2.0 不支持 tag:'action' 交互模块，按钮需放入 elements（并排用 column_set）。
      tag: 'column_set', flex_mode: 'flow', background_style: 'default',
      columns: buttons.map((button) => ({ tag: 'column', width: 'auto', vertical_align: 'top', elements: [button] })),
    });
  }
  const card: Record<string, unknown> = {
    schema: '2.0',
    config: { update_multi: true },
    body: { direction: 'vertical', padding: '12px 12px 12px 12px', elements: sections },
  };
  if (waiting) {
    card.header = { template: 'orange', title: { tag: 'plain_text', content: '等待你的回复' } };
  }
  return card;
}

/** 运行中子代理段落：`**子代理 · 2 个运行中**` + 每行类型/标题/轮次。 */
function subagentSection(subagents: FeishuSubagentSummary[]): string | null {
  const visible = subagents.filter((subagent) => subagent.title.trim() !== '').slice(0, MAX_CARD_SUBAGENTS);
  if (visible.length === 0) return null;
  const lines = visible.map((subagent) => {
    const type = SUBAGENT_TYPE_LABELS[subagent.agentType ?? ''] ?? (subagent.agentType ?? '子代理');
    const meta: string[] = [];
    if (subagent.round > 0) meta.push(`第 ${subagent.round} 轮`);
    if (subagent.status === 'RECOVERING') meta.push('恢复中');
    const suffix = meta.length > 0 ? ` · ${meta.join(' · ')}` : '';
    return `- ${type} · ${sanitizeInlineTitle(subagent.title)}${suffix}`;
  });
  const rest = subagents.length - visible.length;
  if (rest > 0) lines.push(`- 另有 ${rest} 个运行中`);
  return `**子代理 · ${subagents.length} 个运行中**\n${lines.join('\n')}`;
}

/** 单行标题清洗：去掉会破坏飞书 markdown 的字符；长度由 harness 侧统一截断。 */
function sanitizeInlineTitle(value: string): string {
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[*_~`\[\]<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 提问进行中时去掉「ask_user_questions：…（执行中）」：表单本身就是这步，再写执行中会让人以为不用操作。 */
function isAskUserQuestionsToolLine(tool: string): boolean {
  return tool.trim().toLowerCase().startsWith('ask_user_questions');
}

function waitingHint(askCount: number): string {
  const lead = askCount > 1
    ? `下面有 ${askCount} 道题，每道题填完后单独点「提交答案」。`
    : '请在下面作答，然后点「提交答案」。';
  return `${lead}\n我会停在这里等你，不用在卡片下面再发一条消息。`;
}

/** 一组提问一个 form。选项说明写在 markdown 里，不塞进下拉项；requestId 只放按钮 value。 */
function askForm(ask: FeishuPendingAsk, formIndex: number): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [];
  ask.questions.forEach((question, index) => {
    const markdown = questionMarkdown(question);
    if (markdown !== '') {
      elements.push({ tag: 'markdown', content: markdown, text_align: 'left', text_size: 'normal_v2' });
    }
    elements.push(selectElement(question, formIndex, index));
    elements.push({
      tag: 'input',
      name: feishuAskCustomName(formIndex, index),
      width: 'fill',
      placeholder: { tag: 'plain_text', content: '其他（可选）' },
    });
  });
  const submitValue = {
    kind: 'feishu_ask',
    act: 'submit',
    sessionId: ask.sessionId,
    requestId: ask.requestId,
    sender: ask.senderOpenId,
  };
  elements.push({
    tag: 'button',
    text: { tag: 'plain_text', content: '提交答案' },
    type: 'primary',
    size: 'medium',
    name: feishuAskSubmitName(formIndex),
    form_action_type: 'submit',
    // 进度卡上其它按钮靠顶层 value 回传；表单提交同时放 behaviors，两种回调形态都能识别。
    value: submitValue,
    behaviors: [{ type: 'callback', value: submitValue }],
  });
  return { tag: 'form', name: `ask_${formIndex}`, elements };
}

function questionMarkdown(question: Record<string, unknown>): string {
  const header = typeof question.header === 'string' ? question.header.trim() : '';
  const text = typeof question.question === 'string' ? question.question.trim() : '';
  const lines: string[] = [];
  if (header !== '') lines.push(`**${header}**`);
  if (text !== '') lines.push(text);
  const optionLines = optionLinesOf(question);
  if (optionLines.length > 0) {
    if (lines.length > 0) lines.push('');
    lines.push(...optionLines);
  }
  return lines.join('\n');
}

function optionLinesOf(question: Record<string, unknown>): string[] {
  if (!Array.isArray(question.options)) return [];
  const lines: string[] = [];
  for (const option of question.options) {
    if (option == null || typeof option !== 'object') continue;
    const label = plain(option, 'label');
    if (label === '') continue;
    const description = plain(option, 'description');
    lines.push(description === '' ? `- ${label}` : `- ${label}：${description}`);
  }
  return lines;
}

function selectElement(question: Record<string, unknown>, formIndex: number, questionIndex: number): Record<string, unknown> {
  const options = Array.isArray(question.options) ? question.options : [];
  const choices = options.flatMap((option, optionIndex) => {
    if (option == null || typeof option !== 'object') return [];
    const label = plain(option, 'label');
    if (label === '') return [];
    return [{ text: { tag: 'plain_text', content: label }, value: String(optionIndex) }];
  });
  return {
    tag: question.multiSelect === true ? 'multi_select_static' : 'select_static',
    name: feishuAskSelectName(formIndex, questionIndex),
    width: 'fill',
    placeholder: { tag: 'plain_text', content: '请选择' },
    options: choices,
  };
}

function plain(record: object, key: string): string {
  const value = (record as Record<string, unknown>)[key];
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** 状态行：`**状态：处理完成** · 共 8 轮 · 耗时 8 分 26 秒`。 */
function statusLineOf(status: FeishuCardStatus, round: number, elapsedMs?: number, waiting = false): string {
  const meta: string[] = [];
  if (round > 0) meta.push(status === 'RUNNING' ? `第 ${round} 轮` : `共 ${round} 轮`);
  if (status !== 'RUNNING' && elapsedMs != null) meta.push(`耗时 ${formatFeishuDuration(elapsedMs)}`);
  const title = waiting ? '等待你的回复' : STATUS_TITLES[status];
  return `**状态：${title}**${meta.length > 0 ? ` · ${meta.join(' · ')}` : ''}`;
}

/** 耗时文本：`45 秒` / `8 分 26 秒` / `1 小时 2 分`（整分、整时省略零头）。 */
export function formatFeishuDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) {
    const rest = seconds % 60;
    return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`;
  }
  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分`;
}
