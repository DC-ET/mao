import { formatDateTime } from '../../common/json.js';
import { hasText } from '../../common/case.js';
import { clipByCodePoints } from '../../common/utf8.js';
import { limitMarkdownTables } from '../../feishu/progress-card.js';
import { OPS_DETAIL_DISPLAY_MAX } from '../ops/ops-event.js';

/** 通知相位：终态 COMPLETED / FAILED，等待作答 ASK_USER，或等待本地审批 APPROVAL。 */
export type TaskNotificationPhase = 'COMPLETED' | 'FAILED' | 'ASK_USER' | 'APPROVAL';

/** 卡片内任务标题与用户消息的展示上限，超出截断并加省略号。 */
export const NOTIFICATION_TITLE_MAX_CHARS = 80;
export const NOTIFICATION_USER_MESSAGE_MAX_CHARS = 300;
/** 微信回复降级推送的标题：两处出口（卡片 header 与文本前缀）共用，避免文案漂移。 */
export const WEIXIN_FALLBACK_HEADER = 'Mao 微信回复发送失败';
/** 运维卡片头部：与任务完成/失败卡区分。 */
export const OPS_NOTIFICATION_HEADER = 'Mao 运维通知';
/** 微信超窗降级推送正文前缀（D14）。 */
export const WEIXIN_WINDOW_CLOSED_PREFIX =
  '定时任务的回复已生成，但超过 24 小时主动发送窗口，无法从微信推送。以下为回复原文。';

export interface TaskNotificationContentInput {
  phase: TaskNotificationPhase;
  title: string;
  /** 触发本轮任务的用户消息；缺失时不渲染该段。 */
  userMessage?: string | null;
  failureReason?: string | null;
  /** 网页端会话详情深链；缺失时不渲染按钮。 */
  sessionDetailUrl?: string | null;
  now?: Date;
}

interface PhaseMeta {
  header: string;
  /** 卡片头部配色：成功绿、失败红、待处理橙。 */
  template: 'green' | 'red' | 'orange';
  status: string;
}

const PHASE_META: Record<TaskNotificationPhase, PhaseMeta> = {
  COMPLETED: { header: 'Mao 任务完成通知', template: 'green', status: '✅ 已完成' },
  FAILED: { header: 'Mao 任务失败通知', template: 'red', status: '❌ 执行失败' },
  ASK_USER: { header: 'Mao 提问通知', template: 'orange', status: '❓ 等待你的回复' },
  APPROVAL: { header: 'Mao 审批通知', template: 'orange', status: '⏳ 等待你的审批' },
};

/**
 * 任务通知的飞书卡片（卡片 JSON 2.0 结构）。
 *
 * 自定义机器人 webhook 用 `msg_type: interactive` + `card` 发送；2.0 的
 * `schema`/`header`/`body.elements` 在 webhook 与机器人两条链路上都被支持。
 *
 * 必须用 2.0 + 顶层 `tag:'markdown'` 元素，不能用 1.0 的 `div > lark_md`：
 * `lark_md` 是「文本格式」tag，只渲染加粗/斜体/链接等基本语法，Markdown 表格会被
 * 原样吐出管道符；`markdown` 才是「元素」tag，与飞书会话进度卡
 * （buildFeishuProgressCard）同口径。二者仅一字之差。
 *
 * 同样不能用 1.0 独有的 `tag:'note'`（卡片底部小字时间）：2.0 会整体拒绝该卡片，
 * 飞书返回 HTTP 200 + code 11246，表现为 webhook 静默失效。时间行改用
 * `markdown` + `<font color='grey'>` 近似原视觉。
 *
 * 2.0 不支持 1.0 的 `{ tag:'action', actions:[{ url }] }` 交互模块，按钮需放入
 * elements（并排用 column_set）并以 `behaviors.open_url` 跳转。
 */
export function buildTaskNotificationCard(input: TaskNotificationContentInput): Record<string, unknown> {
  const meta = PHASE_META[input.phase];
  const elements: Array<Record<string, unknown>> = [
    markdownElement(`**任务**：${truncate(input.title, NOTIFICATION_TITLE_MAX_CHARS)}`),
    markdownElement(`**状态**：${meta.status}`),
  ];
  const userMessage = trimToEmpty(input.userMessage);
  if (userMessage !== '') {
    elements.push(markdownElement(`**用户消息**\n${truncate(userMessage, NOTIFICATION_USER_MESSAGE_MAX_CHARS)}`));
  }
  const failureReason = trimToEmpty(input.failureReason);
  if (input.phase === 'FAILED' && failureReason !== '') {
    elements.push(markdownElement(`**失败原因**\n${failureReason}`));
  }
  if (input.phase === 'ASK_USER') {
    elements.push(markdownElement('Agent 向你发起了提问，请到会话页面作答。'));
  }
  if (input.phase === 'APPROVAL') {
    elements.push(markdownElement('有一条本地操作待你审批，请回到桌面端处理。'));
  }
  elements.push({ tag: 'hr' });
  // 时间行用 markdown 渲染：note 是 1.0 独有元素，2.0 会整体拒绝（飞书返回 code 11246，
  // 表现为 webhook HTTP 200 但投递失败）。
  elements.push(markdownElement(`<font color='grey'>时间：${formatDateTime(input.now ?? new Date())}</font>`));
  const detailUrl = trimToEmpty(input.sessionDetailUrl);
  if (detailUrl !== '') {
    elements.push({
      tag: 'column_set', flex_mode: 'flow', background_style: 'default',
      columns: [{
        tag: 'column', width: 'auto', vertical_align: 'top',
        elements: [sessionDetailButton(detailUrl)],
      }],
    });
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: meta.template, title: { tag: 'plain_text', content: meta.header } },
    body: { direction: 'vertical', padding: '12px 12px 12px 12px', elements },
  };
}

/** 「会话详情」跳转按钮：2.0 交互模块已移除，按钮入 elements 并用 behaviors.open_url 跳转。 */
function sessionDetailButton(detailUrl: string): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '会话详情' },
    type: 'default',
    size: 'sm',
    behaviors: [{
      type: 'open_url',
      default_url: detailUrl,
      pc_url: detailUrl,
      ios_url: detailUrl,
      android_url: detailUrl,
    }],
  };
}

/**
 * 微信回复降级推送的飞书卡片（卡片 JSON 2.0 结构）。
 *
 * 与任务通知卡片同源但语义不同：这里没有「任务标题/状态相位」概念，主体是
 * Agent 已生成的回复原文，头部固定为告警色。`reply` 由调用方预先按渠道上限
 * 截断（见 WeixinWebhookFallbackService），此处只负责排版，不再裁剪。
 *
 * 必须用 2.0 + 顶层 `tag:'markdown'` 元素，不能沿用任务通知卡的 1.0
 * `div > lark_md`：`lark_md` 是「文本格式」tag，只渲染加粗/斜体/链接等基本语法，
 * Markdown 表格会被原样吐出管道符；`markdown` 才是「元素」tag，与飞书会话进度卡
 * （buildFeishuProgressCard）同口径，表格正常渲染。二者仅一字之差。
 */
export interface OpsNotificationContentInput {
  title: string;
  detail?: string | null;
  actionUrl?: string | null;
  now?: Date;
}

/** 运维事件飞书卡片：标题 + 详情摘要 + 处置链接 + 时间，不渲染任务状态段。 */
export function buildOpsNotificationCard(input: OpsNotificationContentInput): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [
    markdownElement(`**${truncate(input.title, NOTIFICATION_TITLE_MAX_CHARS)}**`),
  ];
  const detail = trimToEmpty(input.detail);
  if (detail !== '') {
    elements.push(markdownElement(truncate(detail, OPS_DETAIL_DISPLAY_MAX)));
  }
  elements.push({ tag: 'hr' });
  elements.push(markdownElement(`<font color='grey'>时间：${formatDateTime(input.now ?? new Date())}</font>`));
  const actionUrl = trimToEmpty(input.actionUrl);
  if (actionUrl !== '') {
    elements.push({
      tag: 'column_set', flex_mode: 'flow', background_style: 'default',
      columns: [{
        tag: 'column', width: 'auto', vertical_align: 'top',
        elements: [opsActionButton(actionUrl)],
      }],
    });
  }
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: OPS_NOTIFICATION_HEADER } },
    body: { direction: 'vertical', padding: '12px 12px 12px 12px', elements },
  };
}

export function buildOpsNotificationText(input: OpsNotificationContentInput): string {
  const time = formatDateTime(input.now ?? new Date());
  let content = `${OPS_NOTIFICATION_HEADER}\n${input.title}`;
  const detail = trimToEmpty(input.detail);
  if (detail !== '') {
    content += `\n${truncate(detail, OPS_DETAIL_DISPLAY_MAX)}`;
  }
  const actionUrl = trimToEmpty(input.actionUrl);
  if (actionUrl !== '') {
    content += `\n${actionUrl}`;
  }
  content += `\n时间：${time}`;
  return content;
}

function opsActionButton(detailUrl: string): Record<string, unknown> {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: '查看详情' },
    type: 'default',
    size: 'sm',
    behaviors: [{
      type: 'open_url',
      default_url: detailUrl,
      pc_url: detailUrl,
      ios_url: detailUrl,
      android_url: detailUrl,
    }],
  };
}

export function buildWeixinFallbackCard(input: { reply: string; now?: Date; intro?: string }): Record<string, unknown> {
  const intro = trimToEmpty(input.intro) || '回复已生成，但无法送达微信。以下为完整内容：';
  const elements: Array<Record<string, unknown>> = [
    markdownElement(intro),
    { tag: 'hr' },
    // 回复原文可能是含多张表格的长报告：飞书卡片 markdown 表格 > 5 会 400/230099，超出部分转代码块。
    markdownElement(limitMarkdownTables(input.reply)),
    { tag: 'hr' },
    // 同 buildTaskNotificationCard：note 是 1.0 独有元素，2.0 会整体拒绝。
    markdownElement(`<font color='grey'>时间：${formatDateTime(input.now ?? new Date())}</font>`),
  ];
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: { template: 'orange', title: { tag: 'plain_text', content: WEIXIN_FALLBACK_HEADER } },
    body: { direction: 'vertical', padding: '12px 12px 12px 12px', elements },
  };
}

/**
 * 纯文本正文（钉钉渠道，以及飞书卡片不可用时的回退）：沿用改造前的文案与字段顺序，
 * 保证钉钉侧通知形态不发生意外变化。
 */
export function buildTaskNotificationText(input: TaskNotificationContentInput): string {
  const time = formatDateTime(input.now ?? new Date());
  if (input.phase === 'ASK_USER') {
    return `Mao 提问通知\n任务：${input.title}\nAgent 向你发起了提问，正在等待回答\n请回到对话页面查看并回复\n时间：${time}`;
  }
  // 必须在失败回退之前认出审批。否则钉钉文本和邮件主题会写成「执行失败」。
  if (input.phase === 'APPROVAL') {
    return `Mao 审批通知\n任务：${input.title}\n有一条本地操作待你审批，请回到桌面端处理\n时间：${time}`;
  }
  const result = input.phase === 'COMPLETED' ? '已完成' : '执行失败';
  let content = `${input.phase === 'COMPLETED' ? 'Mao 任务完成通知' : 'Mao 任务失败通知'}\n任务：${input.title}\n结果：${result}\n时间：${time}`;
  if (input.phase === 'FAILED' && hasText(input.failureReason)) {
    content += `\n原因：${input.failureReason}`;
  }
  return content;
}

/**
 * 卡片 2.0 的富文本元素：顶层 `tag:'markdown'`，支持 Markdown 表格。
 * 勿退回 `{ tag:'div', text:{ tag:'lark_md' } }`：`lark_md` 是「文本格式」tag，
 * 只渲染加粗/斜体/链接等基本语法，表格会被原样吐出管道符。
 */
function markdownElement(content: string): Record<string, unknown> {
  return { tag: 'markdown', content, text_align: 'left', text_size: 'normal_v2' };
}

function trimToEmpty(value: string | null | undefined): string {
  return value == null ? '' : value.trim();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${clipByCodePoints(text, max)}…`;
}
