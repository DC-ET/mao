import { test, expect, type Page } from '@playwright/test'

/** 移动端会话搜索弹窗必须能滚动到末条结果，不能被结果区裁切。 */
async function mockSearchApi(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-access-token')
  })
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname
    let data: unknown = null
    if (path.endsWith('/users/me')) {
      data = { id: 1, username: 'admin', displayName: 'Admin' }
    } else if (path.endsWith('/auth/features')) {
      data = { feishuEnabled: false }
    } else if (path.endsWith('/agents')) {
      data = []
    } else if (path.endsWith('/sessions/groups')) {
      data = { groups: [] }
    } else if (path.endsWith('/models/default')) {
      data = { id: 1, name: 'Default Model' }
    } else if (path.endsWith('/sessions/search')) {
      data = {
        truncated: false,
        items: Array.from({ length: 20 }, (_, index) => ({
          sessionId: index + 1,
          title: `会话 ${index + 1}`,
          sessionType: 'NORMAL',
          parentSessionId: null,
          rootSessionId: index + 1,
          updatedAt: '2026-08-07T10:00:00',
          phase: 'COMPLETED',
          status: 'ACTIVE',
          agentName: '默认 Agent',
          hitCount: 2,
          hits: [1, 2].map(hit => ({
            messageId: index * 2 + hit,
            role: 'USER',
            snippet: `登录命中示例 ${index + 1}-${hit}`,
            createdAt: '2026-08-07T10:00:00',
          })),
        })),
      }
    }
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, message: 'success', data }),
    })
  })
}

test('移动端日期面板为单月模式且不横向溢出', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await mockSearchApi(page)
  await page.goto('/')
  await page.locator('.search-toggle').first().click()

  const dialog = page.locator('.session-search-dialog')
  await expect(dialog.locator('.search-input input')).toBeFocused()
  await dialog.locator('.search-filter-date').click()
  const panel = page.locator('.el-picker-panel').first()
  await expect(panel).toBeVisible()
  const box = await panel.boundingBox()
  expect(box).not.toBeNull()
  // 单月面板必须完整落在视口内：双月 646px 会在手机上撑出横向滚动并把弹窗顶出屏幕
  expect(box!.x).toBeGreaterThanOrEqual(0)
  expect(box!.x + box!.width).toBeLessThanOrEqual(375)
})

test('移动端搜索弹窗可滚动到末条结果', async ({ page }) => {  await page.setViewportSize({ width: 375, height: 812 })
  await mockSearchApi(page)
  await page.goto('/')
  await page.locator('.search-toggle').first().click()

  const dialog = page.locator('.session-search-dialog')
  await expect(dialog.locator('.search-input input')).toBeFocused()
  const start = dialog.getByRole('combobox', { name: '开始日期' })
  const end = dialog.getByRole('combobox', { name: '结束日期' })
  await start.fill('2026-08-01')
  await start.press('Enter')
  await end.fill('2026-08-07')
  await end.press('Enter')
  // 日期面板提交后仍浮在弹窗上盖住搜索框，用 focus 收起（不经过命中测试，不会被拦截）
  await dialog.locator('.search-input input').focus()
  await expect(page.locator('.el-picker-panel:visible')).toHaveCount(0)
  await dialog.locator('.search-input input').fill('登录')

  await expect(dialog.locator('.search-result-item')).toHaveCount(40)
  const metrics = await dialog.evaluate(element => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
    overflowY: getComputedStyle(element).overflowY,
  }))
  expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)
  expect(metrics.overflowY).toBe('auto')

  const last = dialog.locator('.search-result-item').last()
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport()
})
