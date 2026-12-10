// 回归：边路任务 / 子代理两个面板必须复用主会话的 useChatScroll，禁止再各自复制一套滚动实现。
// 背景：两处手工复制的实现缺少 generation / 恢复期保护 / 发送即跟随等语义，长期与主会话漂移，
// 表现为「发送消息后停在页面中部、后续流式也不再跟随」。
//
// 这是「禁止重复实现」的架构守卫：行为本身由 useChatScroll.test.ts 覆盖，这里只需证明
// 三个面板确实复用了同一份实现（而非各自又抄了一份）。滚动行为依赖真实布局，
// jsdom 没有布局引擎，挂载也测不出跟随/贴底，故保留源码结构断言。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')
const subagentPanel = readFileSync(new URL('./SubagentChatPanel.vue', import.meta.url), 'utf8')
const chatPanel = readFileSync(new URL('./ChatPanel.vue', import.meta.url), 'utf8')
const useChatScroll = readFileSync(new URL('../../composables/useChatScroll.ts', import.meta.url), 'utf8')

/** 取出某个函数的函数体（到下一个顶层 `}` 为止） */
function fnBody(src: string, signature: string): string {
  const start = src.indexOf(signature)
  expect(start, `未找到 ${signature}`).toBeGreaterThanOrEqual(0)
  const end = src.indexOf('\n}', start)
  return src.slice(start, end)
}

/** 取出签名处花括号配平的整段（含嵌套） */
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

describe('对话区自动滚动共用 useChatScroll', () => {
  it('三个面板都调用同一个组合式函数，不再各自维护 userScrolledUp 状态机', () => {
    for (const [name, src] of [['ChatPanel', chatPanel], ['SideChatPanel', sidePanel], ['SubagentChatPanel', subagentPanel]] as const) {
      expect(src, `${name} 未复用 useChatScroll`).toContain('useChatScroll(messagesContainer')
      expect(src, `${name} 仍自带 userScrolledUp 状态`).not.toContain('const userScrolledUp = ref(false)')
      expect(src, `${name} 仍自带 scrollToBottom 实现`).not.toContain('function scrollToBottom()')
      // 触发源统一由 ResizeObserver 观察，禁止再回到「枚举高度来源」的 anchor 字符串
      expect(src, `${name} 仍在用 buildScrollAnchor 枚举触发源`).not.toContain('buildScrollAnchor')
    }
  })

  it('useChatScroll 用 ResizeObserver 观察尺寸，手势窗口只认手势后的 scroll', () => {
    expect(useChatScroll).toContain('new ResizeObserver(')
    expect(useChatScroll).toContain('GESTURE_WINDOW_MS')
    expect(useChatScroll).toContain('new MutationObserver(')
    // 程序写入与恢复期替换缓存产生的 scroll 必须被吞掉
    expect(useChatScroll).toContain('if (programmatic || (restoring && !userScrolledUp.value))')
    // 上滑要取消已排队的定位帧，避免「上滑第一下被吃掉」
    expect(useChatScroll).toContain('cancelScheduledFollow()')
  })

  it('useChatScroll 暴露 resumeFollow：显式恢复跟随（发送 / 回到最新）', () => {
    expect(useChatScroll).toContain('function resumeFollow()')
    // 必须先复位再定位，否则 scrollToBottom 内部的上滑守卫会把这次定位吞掉
    const body = fnBody(useChatScroll, 'function resumeFollow()')
    expect(body).toContain('userScrolledUp.value = false')
    expect(body).toContain('scrollToBottom()')
    expect(useChatScroll).toContain('resumeFollow, restoreAfterActivate, cancelRestoreAfterActivate, pauseFollow: stopFollowing, prefetchNewer: () => requestNewer(true), scrollToMessage')
  })

  it('切回 Tab 按离开前状态恢复：跟随则贴底，上滑则写回原位置', () => {
    expect(useChatScroll).toContain('function restoreAfterActivate()')
    expect(useChatScroll).toContain('function cancelRestoreAfterActivate()')
    const body = balancedBlock(useChatScroll, 'function restoreAfterActivate()')
    expect(body).toContain('savedScrollTop')
    expect(body).toContain('userScrolledUp.value')
    // 清基准必须发生在「这次切回仍有效」的判断之后，不能在调用当帧就改掉
    const guardAt = body.indexOf('serial !== activateSerial')
    const resetAt = body.indexOf('resetScrollBaseline()')
    expect(guardAt, '写回前没有核对切回代际').toBeGreaterThanOrEqual(0)
    expect(resetAt, '仍在确认有效之前清掉滚动基准').toBeGreaterThan(guardAt)
    for (const [name, src] of [['ChatPanel', chatPanel], ['SideChatPanel', sidePanel], ['SubagentChatPanel', subagentPanel]] as const) {
      const activated = balancedBlock(src, 'onActivated(() => {')
      // 同一次切回只能调用一次
      expect(activated.match(/restoreAfterActivate\(\)/g) ?? [], `${name} 切回只能恢复一次`).toHaveLength(1)
      expect(activated, `${name} 切回仍无条件贴底`).not.toContain('resumeFollow()')
      expect(activated, `${name} 切回仍清掉上滑标记`).not.toContain('userScrolledUp.value = false')
      const deactivated = balancedBlock(src, 'onDeactivated(() => {')
      expect(deactivated.match(/cancelRestoreAfterActivate\(\)/g) ?? [], `${name} 切走未取消排队的写回`).toHaveLength(1)
    }
  })

  it('搜索定位属于显式暂停跟随：两个可定位面板都接入 onLocate', () => {
    for (const [name, src] of [['ChatPanel', chatPanel], ['SideChatPanel', sidePanel]] as const) {
      expect(src, `${name} 未把定位与跟随联动（会被后续增长拽回底部）`).toContain('onLocate')
    }
  })

  it('边路发送链路（首发 / 普通 / 入队）都恢复跟随并补定位', () => {
    const send = fnBody(sidePanel, 'async function handleChatSend(')
    // 发送即跟随：入口先复位，尾部与入队分支各补一次定位
    expect(send).toContain('resumeFollow()')
    expect(send.match(/scrollToBottom\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2)
    // 入队分支（执行中发送）不能漏：QueuePanel 出现会压缩消息区
    const enqueueStart = send.indexOf('enqueueMessage(')
    expect(enqueueStart).toBeGreaterThanOrEqual(0)
    expect(send.slice(enqueueStart, enqueueStart + 700)).toContain('scrollToBottom()')
  })

  it('两个复用方都正确绑定手势与销毁，避免监听泄漏', () => {
    for (const [name, src] of [['SideChatPanel', sidePanel], ['SubagentChatPanel', subagentPanel]] as const) {
      expect(src, `${name} 未绑定 wheel`).toContain("addEventListener('wheel', handleWheel")
      expect(src, `${name} 未绑定触摸手势`).toContain('handleTouchStart')
      expect(src, `${name} 未绑定按压手势（中键自动滚动等）`).toContain('handlePointerDown')
      expect(src, `${name} 未解绑 wheel`).toContain("removeEventListener('wheel', handleWheel")
      expect(src, `${name} 未释放滚动生命周期`).toContain('disposeScroll()')
      expect(src, `${name} 未在切回时按离开前状态恢复位置`).toContain('restoreAfterActivate()')
    }
  })
})
