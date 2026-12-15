// 回归：边路任务补齐主会话的两处滚动交互 ——「我的问题」吸顶摘要条与「回到最新」浮动按钮。
// 背景：两者原先只写在主会话 ChatPanel，边路任务长回答滚过本轮问题、或上滑后新内容在视口外
// 生成时，用户既回不到问题也收不到「有更新」提示。补法必须复用既有实现，不得就地重造：
// - 吸顶条复用 StickyRoundQuestion（定位走 useMessageLocate.flash，与全局搜索同构）；
// - 按钮复用 useChatScroll 的 userScrolledUp / resumeFollow；
// - 吸顶条与按钮都是 absolute，宿主必须是滚动容器之外的 .messages-wrap，挂在 .messages 里
//   会随内容滚走（0.0.337 教训）。
// 桌面 vitest 是 node 环境、无布局引擎，故与 chat-scroll-shared 同法做源码结构断言。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')
const chatPanel = readFileSync(new URL('./ChatPanel.vue', import.meta.url), 'utf8')

/** 源码中出现位置（<0 即未找到，调用处需断言存在） */
function at(src: string, needle: string): number {
  const i = src.indexOf(needle)
  expect(i, `源码中未找到 ${needle}`).toBeGreaterThanOrEqual(0)
  return i
}

/** 取出签名处花括号配平的整段（含嵌套），用于检查某个模板块内部结构 */
function balancedBlock(src: string, signature: string): string {
  const start = src.indexOf(signature)
  expect(start, `未找到 ${signature}`).toBeGreaterThanOrEqual(0)
  const open = src.indexOf('{', start)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++
    else if (src[i] === '}') {
      depth--
      if (depth === 0) return src.slice(open, i + 1)
    }
  }
  expect.fail(`未闭合 ${signature}`)
  return ''
}

describe('边路任务：吸顶问题条与「回到最新」', () => {
  it('渲染 StickyRoundQuestion，数据取自 displayMessages 且复用定位链路', () => {
    expect(sidePanel).toContain('<StickyRoundQuestion')
    // 占位 Tab 无真实会话时不显示（与主会话 sessionId 门槛同义）
    expect(sidePanel).toContain('v-if="hasRealSession && !isMobileViewport"')
    expect(sidePanel).toContain(':container="messagesContainer"')
    expect(sidePanel).toContain(':messages="displayMessages"')
    // 点击定位必须走 useMessageLocate 的 flash（内含 pauseFollow + 滚动 + 2s 自清）
    expect(sidePanel).toContain('@locate="locateMessage"')
    expect(sidePanel).toContain('flash: locateMessage')
  })

  it('「回到最新」复用 useChatScroll 的 userScrolledUp / resumeFollow，不自造状态', () => {
    // 解构列表在 `} = useChatScroll(...)` 之前的 `const {` 段里
    const destructureAt = at(sidePanel, '} = useChatScroll(messagesContainer')
    const destructure = sidePanel.slice(sidePanel.lastIndexOf('const {', destructureAt), destructureAt)
    expect(destructure).toContain('userScrolledUp')
    expect(destructure).toContain('resumeFollow')
    expect(sidePanel).toContain('v-if="userScrolledUp"')
    expect(sidePanel).toContain('class="scroll-bottom-btn"')
    expect(sidePanel).toContain('@click="resumeFollow"')
  })

  it('浮层宿主是滚动容器外的 .messages-wrap，且带定位上下文', () => {
    // absolute 挂在 .messages 内会随内容滚走，缺定位祖先则回落视口
    const wrapCss = balancedBlock(sidePanel, '.messages-wrap {')
    expect(wrapCss).toContain('position: relative')
    expect(balancedBlock(sidePanel, '.scroll-bottom-btn {')).toContain('position: absolute')

    // 结构：.messages-wrap > .messages（滚动容器）… </div> 吸顶条 / 返回最新按钮
    const wrapOpen = at(sidePanel, '<div class="messages-wrap">')
    const messages = at(sidePanel, 'class="messages" ref="messagesContainer"')
    const sticky = at(sidePanel, '<StickyRoundQuestion')
    const backToLatest = at(sidePanel, 'class="scroll-bottom-btn"')
    const queuePanel = at(sidePanel, '<!-- 消息队列面板 -->')
    expect(messages).toBeGreaterThan(wrapOpen)
    expect(sticky).toBeGreaterThan(messages)
    expect(backToLatest).toBeGreaterThan(sticky)
    // 两个浮层都在包裹层内、队列面板之前
    expect(sticky).toBeLessThan(queuePanel)
    expect(backToLatest).toBeLessThan(queuePanel)
  })

  it('主会话仍是同一套实现（避免边路补完就分叉）', () => {
    for (const needle of ['<StickyRoundQuestion', 'class="scroll-bottom-btn"', 'v-if="userScrolledUp"', '@click="resumeFollow"']) {
      expect(chatPanel).toContain(needle)
    }
  })
})
