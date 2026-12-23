import { test, expect } from '@playwright/test'
import type { Page } from '@playwright/test'

/**
 * 收件箱拆除后的入口契约：顶栏与头像菜单都不再出现站内收件箱。
 */

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-access-token')
  })
  await page.route('**/api/v1/**', async route => {
    const pathname = new URL(route.request().url()).pathname
    let data: unknown = null
    if (pathname.endsWith('/users/me')) data = { id: 1, username: 'admin', displayName: 'Admin' }
    else if (pathname.endsWith('/auth/features')) data = { feishuEnabled: false }
    else if (pathname.endsWith('/sessions/groups')) data = { groups: [] }
    else if (pathname.endsWith('/agents') || pathname.endsWith('/sessions')) data = []
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'success', data }) })
  })
  await page.goto('/')
  await page.waitForSelector('.top-nav', { timeout: 15_000 })
}

test.describe('收件箱入口已拆除', () => {
  test('顶栏与头像菜单都不再出现站内收件箱', async ({ page }) => {
    await setup(page)
    await expect(page.locator('.inbox-bell')).toHaveCount(0)
    await expect(page.locator('.inbox-drawer')).toHaveCount(0)
    await page.getByRole('button', { name: '用户菜单' }).click()
    await expect(page.getByRole('menuitem', { name: '站内收件箱' })).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: '我的指令' })).toBeVisible()
  })

  test('命令面板搜不到收件箱', async ({ page }) => {
    await setup(page)
    await page.keyboard.press('Control+Shift+P')
    await expect(page.getByRole('heading', { name: '命令面板' })).toBeVisible({ timeout: 10_000 })
    await page.getByPlaceholder('输入命令或关键词').fill('收件箱')
    await expect(page.getByText('无匹配命令')).toBeVisible()
    await expect(page.getByRole('option', { name: /收件箱/ })).toHaveCount(0)
  })
})
