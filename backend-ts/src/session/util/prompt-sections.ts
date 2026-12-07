/**
 * 用户消息展示口径：剥掉 IM 入站时写入的「给模型看的」提示段落包装。
 *
 * 飞书 / 钉钉群聊落库的是 composePromptText / buildMessage 的产物：
 *
 *    【群内最近消息】\n{群上下文}
 *
 *    【引用的消息】\n{被引用正文}
 *
 *    【用户消息】\n{发送人}：{用户正文}
 *
 * 这些段落是引擎语境，不是用户写的字面内容。会话列表副标题、run 轨迹预览、站内通知
 * 只该显示用户正文；不剥的直接观感是每一条都变成「【用户消息】 杨佳毅：……」。
 *
 * 与桌面端 desktop/src/utils/promptSections.ts 同一口径（两端各自实现，展示层语法
 * 不进 shared/contracts，与 image-url-annotation.ts 同一约定）。
 * 注意与 feishu/inbound-queue-view.ts 的 stripPromptSections 分工不同：那份服务排队卡片
 * （入站原文与 quotedContext 交叉定位），本文件服务已落库消息的展示预览。
 */

const USER_MESSAGE_MARKER = '【用户消息】\n';
/** 只出现在【用户消息】之前的背景段。 */
const CONTEXT_MARKERS = ['【群内最近消息】\n', '【引用的消息】\n'] as const;
/** 群聊正文首行的发送者前缀（「杨佳毅：」），只剥第一处。 */
const SENDER_PREFIX_LINE = /^[^\n：]*：/;

/**
 * 前置内容是否只是段落包装：空串（【用户消息】在开头）或由背景段开头都算。
 * 其余情况说明【用户消息】是用户正文里的字面量，不能截断（截了就是静默改写正文）。
 */
function isOnlySectionPreamble(preamble: string): boolean {
  const trimmed = preamble.trim();
  if (trimmed === '') return true;
  return CONTEXT_MARKERS.some((marker) => trimmed.startsWith(marker.trim()));
}

/**
 * 剥离 IM 提示段落，只留用户正文。
 *
 * - 有【用户消息】段：取该段之后，并剥发送者前缀；前面的【群内最近消息】/【引用的消息】
 *   一并丢掉（那是别人的话与引用上下文，不是这一轮的问题）。
 * - 只有【引用的消息】段（私聊带引用）：只丢段标记行，引用正文与用户正文都保留
 *   （引用正文内部可能有空行，无法可靠切分，宁可多留也不误切）。
 * - 无包装段：原样返回。
 *
 * 取**第一个**标记，而不是最后一个：用户正文里自己写出的「【用户消息】」
 * 字面量（例如让人看一段 IM 日志）会形成第二个标记，按最后一个截就会从那里开头、
 * 静默丢掉前半句。包装段永远在最前，只看首个标记才不会误伤正文。
 */
export function stripPromptSectionsForDisplay(text: string): string {
  if (!text) return text;

  const markerAt = text.indexOf(USER_MESSAGE_MARKER);
  if (markerAt >= 0 && isOnlySectionPreamble(text.slice(0, markerAt))) {
    return text.slice(markerAt + USER_MESSAGE_MARKER.length).replace(SENDER_PREFIX_LINE, '');
  }

  const quotedMarker = CONTEXT_MARKERS[1];
  if (text.startsWith(quotedMarker)) return text.slice(quotedMarker.length);

  return text;
}
