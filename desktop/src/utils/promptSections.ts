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
 *
 * 拆出 splitPromptSections 后本文件同时服务两类消费方：
 * - 只关心正文的（气泡、编辑、复制）继续走 stripPromptSectionsForDisplay；
 * - 需要原始背景段的（群上下文折叠块，MessageBubble.vue）直接取 groupContext。
 * 两者同一次解析产出，不存在口径漂移。
 */

const USER_MESSAGE_MARKER = '【用户消息】\n'
/** 只出现在【用户消息】之前的背景段。 */
const CONTEXT_MARKERS = ['【群内最近消息】\n', '【引用的消息】\n'] as const
/** 群聊正文首行的发送者前缀（「杨佳毅：」），只剥第一处。 */
const SENDER_PREFIX_LINE = /^[^\n：]*：/

/**
 * 前置内容是否只是段落包装。
 * 空串（【用户消息】在开头）或由背景段开头都算；其余情况说明【用户消息】是用户自己
 * 正文里写出的字面量，不能截断（截了就是静默改写正文，BUG-5 同款）。
 */
function isOnlySectionPreamble(preamble: string): boolean {
  const trimmed = preamble.trim()
  if (trimmed === '') return true
  return CONTEXT_MARKERS.some(marker => trimmed.startsWith(marker.trim()))
}

/** splitPromptSections 的切分产物（技术方案 2026-12-17 §3.2）。 */
export interface PromptSections {
  /** 【群内最近消息】段原文（含「[更早历史消息摘要]」等子段，仅首尾 trim）；不存在为 null。 */
  groupContext: string | null
  /** 【引用的消息】段原文（仅首尾 trim）；不存在为 null。本次只解析不渲染，为「引用块」预留。 */
  quoted: string | null
  /** 用户正文（已剥「发送人：」前缀）；无包装段时为原文。 */
  body: string
}

/**
 * 把落库文本切分为背景段与用户正文（技术方案 2026-12-17 §3.2）。
 *
 * - 有【用户消息】段：标记之后剥发送者前缀得 body；前面的【群内最近消息】/【引用的消息】
 *   按出现顺序切出 groupContext / quoted（各自 trim，空串归 null）。
 * - 只有【引用的消息】段开头（私聊带引用旧形态）：quoted 恒为 null，body 为去掉标记行
 *   后的全文——引用正文内部可能有空行，无法可靠切分，宁可多留也不误切（与现状逐字节一致）。
 * - 无包装段：body 为原文（尾随空行不裁，恒等，BUG-5 约束）。
 *
 * 值恒等契约：stripPromptSectionsForDisplay(text) === splitPromptSections(text).body
 * 对所有输入成立（单测护栏），两者永远共用同一条解析路径，不会各自漂移。
 */
export function splitPromptSections(text: string): PromptSections {
  if (!text) return { groupContext: null, quoted: null, body: text }

  const markerAt = text.indexOf(USER_MESSAGE_MARKER)
  if (markerAt >= 0 && isOnlySectionPreamble(text.slice(0, markerAt))) {
    const preamble = text.slice(0, markerAt)
    const body = text.slice(markerAt + USER_MESSAGE_MARKER.length).replace(SENDER_PREFIX_LINE, '')
    // preamble 是「背景段 + 空行分隔」的前缀，按两个背景段标记顺序切出各段原文。
    // 查找必须锚定行首：段标记只会出现在 preamble 开头或 '\n' 之后；裸 indexOf 会命中
    // 群上下文正文里恰好含标记字面量的行（脏数据），把 groupContext 从那里截断。
    // 返回标记行的起始下标（行首），未命中返回 -1。
    const groupMarker = CONTEXT_MARKERS[0]
    const quotedMarker = CONTEXT_MARKERS[1]
    const findSectionStart = (src: string, marker: string, from: number): number => {
      let at = src.indexOf(marker, from)
      while (at >= 0) {
        if (at === 0 || src[at - 1] === '\n') return at
        at = src.indexOf(marker, at + 1)
      }
      return -1
    }
    const groupAt = findSectionStart(preamble, groupMarker, 0)
    const quotedAt = groupAt >= 0 ? findSectionStart(preamble, quotedMarker, groupAt + groupMarker.length) : findSectionStart(preamble, quotedMarker, 0)
    let groupContext: string | null = null
    let quoted: string | null = null
    if (groupAt >= 0) {
      const groupEnd = quotedAt >= 0 ? quotedAt : preamble.length
      const raw = preamble.slice(groupAt + groupMarker.length, groupEnd)
      groupContext = raw.trim() === '' ? null : raw.trim()
    }
    if (quotedAt >= 0) {
      const raw = preamble.slice(quotedAt + quotedMarker.length)
      quoted = raw.trim() === '' ? null : raw.trim()
    }
    return { groupContext, quoted, body }
  }

  const quotedMarker = CONTEXT_MARKERS[1]
  if (text.startsWith(quotedMarker)) {
    return { groupContext: null, quoted: null, body: text.slice(quotedMarker.length) }
  }

  return { groupContext: null, quoted: null, body: text }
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
  return splitPromptSections(text).body
}
