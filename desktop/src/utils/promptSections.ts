/**
 * IM 入站消息的展示口径：剥掉「给模型看的」提示段落包装。
 *
 * 飞书 / 钉钉群聊落库的是 composePromptText / buildMessage 的产物
 * （backend-ts/src/feishu/agent-inbound-handler.ts、dingtalk/agent-inbound-handler.ts）：
 *
 *    【群内最近消息】\n{群上下文}
 *
 *    【引用的消息】\n{被引用正文}
 *
 *    【用户消息】\n{发送人}：{用户正文}
 *
 * 这些段落与「{发送人}：」前缀是引擎语境，不是用户写的内容；气泡、复制、编辑回填、
 * 会话列表副标题、吸顶问题条都只该显示用户正文。不剥的直接后果是长会话里每条用户消息
 * 都以「【用户消息】 杨佳毅：」开头（截断后甚至只剩包装段）。
 *
 * 与后端 backend-ts/src/feishu/inbound-queue-view.ts 的 stripPromptSections 同一口径、
 * 各自实现（与 imageUrlAnnotation.ts 同一约定：展示层语法不进 shared/contracts）。
 * 段落用 '\n' 连接、空行分隔，与 composePromptText 逐字节一致。
 */

const USER_MESSAGE_MARKER = '【用户消息】\n'
/** 只出现在【用户消息】之前的背景段。 */
const CONTEXT_MARKERS = ['【群内最近消息】\n', '【引用的消息】\n'] as const
/** 群聊正文首行的发送者前缀（「杨佳毅：」），只剥第一处。 */
const SENDER_PREFIX_LINE = /^[^\n：]*：/

/**
 * 前置内容是否只是段落包装。
 * 空串（【用户消息】在开头）或由背景段开头都算；其余情况说明【用户消息】是用户自己
 * 正文里写出来的字面量，不能截断（截了就是静默改写正文，BUG-5 同款）。
 */
function isOnlySectionPreamble(preamble: string): boolean {
  const trimmed = preamble.trim()
  if (trimmed === '') return true
  return CONTEXT_MARKERS.some(marker => trimmed.startsWith(marker.trim()))
}

/**
 * 剥离 IM 提示段落，只留用户正文。
 *
 * - 有【用户消息】段：取该段之后（群聊的最后一段），并剥发送者前缀；前面若还有
 *   【群内最近消息】/【引用的消息】一并丢掉——那是别人的话与引用上下文，不是这一轮的问题。
 * - 只有【引用的消息】段（私聊带引用）：只丢段标记行，引用正文与用户正文都保留。
 *   引用正文内部可能有空行，无法可靠切分，宁可多留也不误切。
 * - 无包装段：原样返回（同一字符串引用，保证「没有包装的内容保持恒等」）。
 *
 * 取**第一个**标记，而不是最后一个：用户正文里自己写出的「【用户消息】」
 * 字面量（例如让人看一段 IM 日志）会形成第二个标记，按最后一个截就会从那里开头、
 * 静默丢掉前半句。包装段永远在最前，只看首个标记才不会误伤正文。
 */
export function stripPromptSectionsForDisplay(text: string): string {
  if (!text) return text

  const markerAt = text.indexOf(USER_MESSAGE_MARKER)
  if (markerAt >= 0 && isOnlySectionPreamble(text.slice(0, markerAt))) {
    return text.slice(markerAt + USER_MESSAGE_MARKER.length).replace(SENDER_PREFIX_LINE, '')
  }

  const quotedMarker = CONTEXT_MARKERS[1]
  if (text.startsWith(quotedMarker)) return text.slice(quotedMarker.length)

  return text
}
