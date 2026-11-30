import { clipByCodePoints } from './utf8.js';

/**
 * 通道卡片正文上限（UTF-16 码元）：飞书、钉钉进度卡共用。
 * 飞书单张卡片 JSON 上限 30KB，6000 字中文（约 18KB）加卡片结构与转义后留有余量。
 */
export const CARD_BODY_MAX = 6000;

/**
 * 正文超长时的截断提示。计入 CARD_BODY_MAX 预算，截断后总长不超过上限。
 * 飞书 / 钉钉进度卡都带「会话详情」按钮，文案可直接指向它。
 */
export const CARD_TRUNCATE_NOTICE = '\n\n…（正文过长，此处仅展示开头部分，完整内容请点「会话详情」查看）';

/** 段落边界回退的下限：回退超过上限 40% 就丢太多内容，改退到行边界。 */
const PARAGRAPH_KEEP_RATIO = 0.6;

/** 行边界回退的下限：整段无换行时上一个换行可能远在开头，回退太多就改为硬切。 */
const LINE_KEEP_RATIO = 0.5;

/**
 * 卡片正文截断：超长时先把切点回退到最近的段落（空行）或行边界，再追加截断提示。
 *
 * 2026-11-30 线上巡检报告案例：9336 字的报告被按码点硬切在 goods-hulk 表格行中间，
 * 且没有任何「已截断」提示，用户看起来像内容凭空消失了一半。现在：
 * 1. 切点不落在半行/半条表格记录中间；
 * 2. 末尾显式说明只展示了开头，完整内容去会话详情看。
 *
 * @param source 原始正文
 * @param max 上限（UTF-16 码元），默认 CARD_BODY_MAX
 * @param notice 截断提示，默认 CARD_TRUNCATE_NOTICE
 * @returns 未超长时原样返回；超长时返回「边界截断后的正文 + 提示」，长度不超过 max
 */
export function clipCardText(
  source: string,
  max = CARD_BODY_MAX,
  notice = CARD_TRUNCATE_NOTICE,
): string {
  const limit = Math.max(0, Math.trunc(max));
  if (source.length <= limit) return source;
  // 已带提示的串（调用方先截过一次）先摘掉提示按原文重算，避免提示叠加。
  const bare = source.endsWith(notice) ? source.slice(0, source.length - notice.length) : source;
  const budget = Math.max(0, limit - notice.length);
  return `${cutAtTextBoundary(bare, budget)}${notice}`;
}

/**
 * 在 [0, limit) 内裁剪文本：
 * 1. 优先空行（段落）边界，但回退位置不早于 limit 的 60%；
 * 2. 其次换行（行）边界（不早于 limit 的 50%），保证不把一行 / 一条表格记录切成两半；
 * 3. 全无边界时按码点硬切（不产出孤立代理）。
 */
function cutAtTextBoundary(text: string, limit: number): string {
  if (limit <= 0) return '';
  const paragraph = text.lastIndexOf('\n\n', limit);
  if (paragraph >= 0 && paragraph >= limit * PARAGRAPH_KEEP_RATIO) {
    return trimTrailingBlank(text.slice(0, paragraph));
  }
  const line = text.lastIndexOf('\n', limit);
  if (line >= 0 && line >= limit * LINE_KEEP_RATIO) return trimTrailingBlank(text.slice(0, line));
  return clipByCodePoints(text, limit);
}

/** 去掉边界前的尾随空白（空行/缩进），避免卡片底部多出空白段。 */
function trimTrailingBlank(value: string): string {
  return value.replace(/\s+$/, '');
}