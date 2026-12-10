/**
 * 中心区域 Pane 尺寸的布局回归（纯 CSS，无需后端）。
 *
 * 背景（2026-12-10 用户反馈「中间对话列怎么变得这么窄」）：双 Pane 分屏 MVP 引入
 * `.center-pane-layout(row) > .center-pane-section` 后，section 只有 min-width:0，
 * 没有 flex 尺寸，作为 row 主轴项目退化成内容宽度——单 Pane 时对话列被压成窄栏，
 * 右侧留大片空白；`ratio` 也从未落到任何样式上，拖动分隔条不改变宽度。
 *
 * 本用例从真实组件抽取 <style> 渲染，锁定两件事：
 *   1. 单 Pane 的 section 必须吃满中央区域；
 *   2. 双 Pane 的内联 flex 比例能压过基础规则，按 ratio 分配宽度。
 */
import { test, expect } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const SFC = readFileSync(
  join(process.cwd(), 'desktop/src/components/center/CenterPaneLayout.vue'),
  'utf8',
)

/** 抽取 <style scoped> 内容（scoped 的 data 属性在无组件环境下不影响这几条规则） */
function styleBlock(): string {
  const m = SFC.match(/<style scoped>([\s\S]*?)<\/style>/)
  expect(m, '应存在 <style scoped> 块').toBeTruthy()
  return m![1]
}

/** 与组件模板同构的 pane 内容：显式小宽度，确保 max-content 明显小于容器 */
const PANE_BODY = `
  <div class="center-pane">
    <div class="chat-panel">
      <div class="chat-scroll"><p>读取 incoming/pasted-text-1.txt (39 行)</p></div>
      <div class="chat-composer">正在运行，消息将进入队列...</div>
    </div>
  </div>`

const BASE_CSS = `
  html, body { margin: 0; }
  .task-layout { display: flex; width: ${1600}px; height: 900px; }
  .task-container { display: flex; flex-direction: column; flex: 1; min-width: 0; width: 100%; }
  .center-pane { flex: 1; display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
  .chat-panel { flex: 1; display: flex; flex-direction: column; min-height: 0; overflow: hidden; padding: 0 20px; }
  .chat-scroll { flex: 1; overflow: hidden; }
  .chat-scroll p { width: 200px; margin: 0; }
  .chat-composer { width: 200px; border: 1px solid #ccc; border-radius: 8px; padding: 8px; margin: 8px 0; }
`

function pageHtml(layoutInner: string): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>
${BASE_CSS}
${styleBlock()}
</style></head><body>
<div class="task-layout"><div class="task-container">
  <div class="center-pane-layout horizontal">${layoutInner}</div>
</div></div>
</body></html>`
}

test('单 Pane 吃满中央区域，不按内容收缩成窄栏', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  await page.setContent(pageHtml(`
    <section class="center-pane-section is-single">${PANE_BODY}</section>
  `))

  const layout = (await page.locator('.center-pane-layout').boundingBox())!
  const section = (await page.locator('.center-pane-section').boundingBox())!
  const chatPanel = (await page.locator('.chat-panel').boundingBox())!

  expect(layout.width).toBeGreaterThan(1500)
  // section 与内部聊天列都必须铺满整个中央区域（修复前 section ≈ 240px）
  expect(section.width).toBeCloseTo(layout.width, 0)
  expect(chatPanel.width).toBeCloseTo(layout.width, 0)
})

test('双 Pane 按 ratio 分配宽度（内联 flex 压过基础规则）', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 900 })
  // 与模板 paneFlexStyle(ratio) 同形：basis 0 + grow 比例
  const html = `
    <section class="center-pane-section" style="flex: 0.3 1 0">${PANE_BODY}</section>
    <div class="center-split-divider"></div>
    <section class="center-pane-section" style="flex: 0.7 1 0">${PANE_BODY}</section>`
  await page.setContent(pageHtml(html))

  const layout = (await page.locator('.center-pane-layout').boundingBox())!
  const first = (await page.locator('.center-pane-section').nth(0).boundingBox())!
  const divider = (await page.locator('.center-split-divider').boundingBox())!
  const second = (await page.locator('.center-pane-section').nth(1).boundingBox())!

  const contentWidth = layout.width - divider.width
  expect(first.width / contentWidth).toBeCloseTo(0.3, 2)
  expect(second.width / contentWidth).toBeCloseTo(0.7, 2)
})

test('模板把 ratio 绑到两个 Pane 的 flex 上，而不是只用于 aria / 拖拽计算', () => {
  // 两个 section 各有一处 :style="paneFlexStyle(...)"，第二个用 1 - ratio 取补
  expect(SFC).toMatch(/paneFlexStyle\(ratio\)/)
  expect(SFC).toMatch(/paneFlexStyle\(1 - ratio\)/)
  // 基础规则给出单 Pane 的撑满尺寸
  expect(styleBlock()).toMatch(/\.center-pane-section\s*\{[^}]*flex:\s*1 1 0/s)
})
