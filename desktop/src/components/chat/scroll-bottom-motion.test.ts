// 回归：「回到最新」按钮在执行中（.is-running）的光环 + 箭头漂浮动效。
// 两个面板（主会话 ChatPanel / 边路 SideChatPanel）各自维护一份按钮样式，
// 改一处漏一处会出现主面板会动、边路不动。桌面 vitest 是 node 环境、无布局引擎，
// 沿用同目录既有测试的源码结构断言。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const chatPanel = readFileSync(new URL('./ChatPanel.vue', import.meta.url), 'utf8')
const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')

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

describe('「回到最新」执行中动效', () => {
  it('两个面板都按各自的执行状态绑定 .is-running（空闲时不加）', () => {
    expect(chatPanel).toContain(':class="{ \'is-running\': agentRunning }"')
    expect(sidePanel).toContain(':class="{ \'is-running\': mainRunning }"')
  })

  it('光环 / 漂浮动画与 reduced-motion 兜底两边同步', () => {
    for (const [name, src] of [['ChatPanel', chatPanel], ['SideChatPanel', sidePanel]] as const) {
      expect(src, `${name} 缺光环伪元素`).toContain('.scroll-bottom-btn.is-running::after')
      expect(balancedBlock(src, '.scroll-bottom-btn.is-running::after {'), `${name} 光环未驱动 opacity`).toContain('opacity: 0')
      expect(src, `${name} 缺箭头漂浮`).toContain('.scroll-bottom-btn.is-running .el-icon')
      expect(src, `${name} 缺光环 keyframes`).toContain('@keyframes scroll-bottom-ring')
      expect(src, `${name} 缺漂浮 keyframes`).toContain('@keyframes scroll-bottom-float')
      const reduced = balancedBlock(src, '@media (prefers-reduced-motion: reduce) {')
      expect(reduced, `${name} 未在 reduced-motion 下关闭动效`).toContain('animation: none')
      expect(reduced, `${name} reduced-motion 未同时覆盖光环与箭头`).toContain('.scroll-bottom-btn.is-running::after')
      expect(reduced, `${name} reduced-motion 未同时覆盖光环与箭头`).toContain('.scroll-bottom-btn.is-running .el-icon')
    }
  })
})
