// 回归：边路任务首次打开真实会话时先从服务端拉历史，必须有加载占位。
// 此前只有「创建会话中」「Fork 预览加载中」两种 loading，fetchMessages 期间无缓存消息
// 就是白屏；主会话 ChatPanel 一直有「正在加载历史对话…」。SideChatPanel 体量大、注入项多，
// 这里按仓库既有做法守住模板与状态机不退化。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')
const chatPanel = readFileSync(new URL('./ChatPanel.vue', import.meta.url), 'utf8')

function at(src: string, needle: string): number {
  const index = src.indexOf(needle)
  expect(index, `源码中未找到 ${needle}`).toBeGreaterThanOrEqual(0)
  return index
}

describe('边路任务历史加载态', () => {
  it('模板：无缓存消息时显示「正在加载历史对话…」，并标记 aria-busy', () => {
    expect(sidePanel).toContain(':aria-busy="sideHistoryLoading"')
    const loadingBlock = sidePanel.slice(
      at(sidePanel, '<!-- 边路会话历史加载中'),
      at(sidePanel, '<!-- 创建会话中 loading -->'),
    )
    expect(loadingBlock).toContain('v-if="sideHistoryLoading && displayMessages.length === 0"')
    expect(loadingBlock).toContain('正在加载历史对话…')
  })

  it('fetchMessages：请求前置 loading，finally 收敛（抛错也不会一直转圈）', () => {
    const fetchBlock = sidePanel.slice(
      at(sidePanel, 'async function fetchMessages()'),
      at(sidePanel, 'const sideMessageHasMore = computed'),
    )
    const loadingAt = fetchBlock.indexOf('sideHistoryLoading.value = true')
    const awaitAt = fetchBlock.indexOf('const { data } = await fetchSessionMessagePage')
    expect(loadingAt).toBeGreaterThanOrEqual(0)
    expect(awaitAt).toBeGreaterThan(loadingAt)
    expect(fetchBlock).toContain('} finally {')
    expect(fetchBlock).toContain('sideHistoryLoading.value = false')
  })

  it('主会话对照：保持「正在加载历史对话…」提示', () => {
    expect(chatPanel).toContain('正在加载历史对话…')
    expect(chatPanel).toContain(
      'const historyLoading = computed(() => initialLoading.value || switchingSession.value)',
    )
  })
})
