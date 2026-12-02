// 执行中的三点只保留列表底部一套。气泡里曾另有一套流式点，
// 画在文件卡片之前，和底部这套按「是否正在流式」对调位置。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

function src(name: string): string {
  return readFileSync(new URL(`./${name}`, import.meta.url), 'utf8')
}

describe('执行中的三点只有列表底部一套', () => {
  it('气泡不再画流式点', () => {
    const bubble = src('MessageBubble.vue')
    expect(bubble).not.toContain('stream-indicator')
    expect(bubble).not.toContain('showStreamIndicator')
    expect(src('ChatRoundList.vue')).not.toContain('suppress-stream-indicator')
  })

  it('三个聊天面板都走同一套判断', () => {
    for (const file of ['ChatPanel.vue', 'SideChatPanel.vue', 'SubagentChatPanel.vue']) {
      expect(src(file), file).toContain('shouldShowRunIndicator')
    }
  })
})
