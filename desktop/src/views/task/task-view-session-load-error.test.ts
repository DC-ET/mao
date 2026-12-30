// 回归：会话加载失败卡曾与 CenterPaneLayout 同为 flex:1 → 上下各占半屏，
// 缓存的消息和输入框仍露在下方。现在改为覆盖整个中央会话区的绝对定位层
// （不参与 flex 高度分配），并提供「关闭提示」查看缓存内容；下次 loadSession 复位关闭态。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const taskView = readFileSync(new URL('./TaskView.vue', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

describe('TaskView 会话加载失败提示', () => {
  it('提示层覆盖整个中央区域，不再作为 flex 子项与 CenterPaneLayout 平分高度', () => {
    const styleIndex = taskView.indexOf('<style scoped>')
    expect(styleIndex).toBeGreaterThan(0)
    const style = taskView.slice(styleIndex)
    const overlay = style.match(/\.index-error-overlay\s*\{([^}]*)\}/)
    expect(overlay, '缺少 .index-error-overlay 样式').toBeTruthy()
    expect(overlay![1]).toContain('position: absolute')
    expect(overlay![1]).toContain('inset: 0')
    expect(taskView).toContain('<div class="task-container">\n      <CenterPaneLayout')
    const card = style.match(/\.index-error-card\s*\{([^}]*)\}/)
    expect(card).toBeTruthy()
    expect(card![1]).not.toMatch(/flex:\s*1\b/)
  })

  it('提供「关闭提示」按钮，关闭态在下次 loadSession 开始时复位', () => {
    expect(taskView).toContain('@click="dismissLoadError"')
    expect(taskView).toContain('>关闭提示</button>')
    expect(taskView).toContain('!loadErrorDismissed')
    const loadSessionStart = taskView.indexOf('async function loadSession(')
    const reset = taskView.indexOf('loadErrorDismissed.value = false', loadSessionStart)
    expect(reset).toBeGreaterThan(loadSessionStart)
  })

  it('agent 详情加载失败不再把已加载成功的会话判成「会话加载失败」', () => {
    expect(taskView).toContain('await agentStore.fetchAgent(normalizedAgentId).catch(() => null)')
  })
})
