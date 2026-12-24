import { test, expect, type Page } from '@playwright/test'

async function mockDesktopApiFallback(page: Page) {
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    let data: unknown = null
    if (url.pathname.endsWith('/auth/features')) {
      data = { feishuEnabled: false }
    } else if (url.pathname.endsWith('/users/me')) {
      data = { id: 1, username: 'admin', displayName: 'Admin' }
    } else if (url.pathname.endsWith('/sessions/groups')) {
      data = { groups: [] }
    } else if (url.pathname.endsWith('/sessions/search')) {
      data = { items: [], truncated: false }
    } else if (url.pathname.endsWith('/agents') || url.pathname.endsWith('/sessions')) {
      data = []
    } else if (url.pathname.endsWith('/models/default')) {
      data = { id: 1, name: 'Default Model' }
    }
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, message: 'success', data })
    })
  })
}

const SEARCH_RESULTS = {
  items: [
    {
      sessionId: 11,
      title: '修复登录 Bug',
      sessionType: 'NORMAL',
      rootSessionId: 11,
      updatedAt: '2026-08-07T10:30',
      phase: 'COMPLETED',
      status: 'ACTIVE',
      agentName: '默认 Agent',
      hitCount: 1,
      hits: [{
        messageId: 1100,
        role: 'USER',
        snippet: '……帮我看看登录页面为什么报 500 错误……',
        createdAt: '2026-08-07T10:30'
      }]
    },
    {
      sessionId: 22,
      title: '边路整理文档',
      sessionType: 'SIDE_TASK',
      parentSessionId: 3,
      rootSessionId: 3,
      updatedAt: '2026-08-07T09:00',
      phase: 'RUNNING',
      status: 'ACTIVE',
      agentName: '默认 Agent',
      hitCount: 1,
      hits: [{
        messageId: 2200,
        role: 'USER',
        snippet: '……把登录流程整理成文档……',
        createdAt: '2026-08-07T09:00'
      }]
    }
  ],
  truncated: false
}

/** 已登录 + 全量 API mock：/sessions/search 返回固定结果，/sessions/{id} 系列返回空对象兜底。 */
async function mockLoggedInDesktopApi(page: Page, onSearch?: (keyword: string, dateFrom: string | null, dateTo: string | null) => void) {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-access-token')
  })
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    const pathname = url.pathname
    let data: unknown = null
    if (pathname.endsWith('/users/me')) {
      data = { id: 1, username: 'admin', displayName: 'Admin' }
    } else if (pathname.endsWith('/sessions/search')) {
      onSearch?.(url.searchParams.get('keyword') || '', url.searchParams.get('dateFrom'), url.searchParams.get('dateTo'))
      data = SEARCH_RESULTS
    } else if (pathname.endsWith('/sessions/groups')) {
      data = { groups: [] }
    } else if (pathname.endsWith('/sessions/local-workspaces')) {
      data = []
    } else if (pathname.endsWith('/users/me/devices')) {
      data = { localDevices: [], onlineClients: [] }
    } else if (pathname.endsWith('/agents') || pathname.endsWith('/models/default')) {
      data = pathname.endsWith('/models/default') ? { id: 1, name: 'Default Model' } : []
    } else if (pathname.endsWith('/scheduled-tasks') || pathname.endsWith('/signal-watchers')) {
      data = []
    } else if (/\/sessions\/\d+\/messages$/.test(pathname)) {
      // 定位流程：搜索命中跳转后，任务页按 aroundMessageId 拉取命中消息所在轮次（useMessageLocate）
      const around = url.searchParams.get('aroundMessageId')
      const sessionId = Number(pathname.match(/\/sessions\/(\d+)\/messages$/)?.[1] ?? 0)
      data = around
        ? {
            messages: [{ id: Number(around), sessionId, role: 'USER', content: '……帮我看看登录页面为什么报 500 错误……', createdAt: '2026-08-07T10:30' }],
            hasMore: false,
            nextBeforeMessageId: null,
            compactionEvents: [],
          }
        : {}
    } else if (pathname.includes('/sessions/')) {
      // /sessions/{id}、/sessions/{id}/side-tasks、/sessions/{id}/subagents 等
      data = {}
    }
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, message: 'success', data })
    })
  })
}

// ─────────────────────────────────────────────────────────
// Desktop Login Page（未登录）
// ─────────────────────────────────────────────────────────
test.describe('Desktop App - Not Logged In', () => {
  test('should redirect to login page when not authenticated', async ({ page }) => {
    await mockDesktopApiFallback(page)
    await page.goto('/')
    await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 })
    await expect(page.locator('.login-card')).toBeVisible({ timeout: 10_000 })
    // 未登录不允许看到主布局
    await expect(page.locator('.layout')).toHaveCount(0)
  })

  test('should carry redirect query for deep links', async ({ page }) => {
    await mockDesktopApiFallback(page)
    await page.goto('/tasks/1')
    await expect(page).toHaveURL(/\/login\?redirect=\/tasks\/1$/, { timeout: 15_000 })
  })

  test('should have the correct document title', async ({ page }) => {
    await page.goto('/')
    const title = await page.title()
    expect(title).toBe('Mao')
  })

  test('should have proper viewport meta', async ({ page }) => {
    await page.goto('/')
    const viewport = await page.locator('meta[name="viewport"]').getAttribute('content')
    expect(viewport).toContain('width=device-width')
  })

  test('should hide Feishu login when auth feature is disabled', async ({ page }) => {
    await mockDesktopApiFallback(page)
    await page.goto('/')
    await expect(page.locator('.login-card')).toBeVisible({ timeout: 10_000 })
    await expect(page.getByRole('button', { name: '飞书登录' })).toHaveCount(0)
  })

  test('should login with Feishu QR polling', async ({ page }) => {
    await mockDesktopApiFallback(page)
    await page.route('**/api/v1/auth/features', async route => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'success',
          data: { feishuEnabled: true }
        })
      })
    })
    await page.route('**/api/v1/auth/feishu/qrcode', async route => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            authUrl: 'https://open.feishu.test/authorize?state=state-1',
            qrCodeUrl: 'https://open.feishu.test/authorize?state=state-1',
            state: 'state-1',
            expiresIn: 300,
            pollInterval: 1
          }
        })
      })
    })

    let statusCalls = 0
    await page.route('**/api/v1/auth/feishu/status?state=state-1', async route => {
      statusCalls += 1
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'success',
          data: statusCalls === 1
            ? { status: 'PENDING' }
            : statusCalls === 2
              ? { status: 'PROCESSING' }
              : {
                status: 'SUCCESS',
                login: {
                  accessToken: 'access',
                  refreshToken: 'refresh',
                  expiresIn: 86400,
                  user: {
                    id: 1,
                    username: 'feishu_ou_1',
                    displayName: 'Feishu User',
                    email: 'feishu@example.test',
                    avatarUrl: ''
                  }
                }
              }
        })
      })
    })

    // window.open 新开页会导航到未路由的 https://open.feishu.test（ERR_ABORTED），
    // Playwright 下返回的 WindowProxy 不可靠导致 openExternalUrl 误判弹窗被拦截。
    // mock 成 noopener 成功窗口（truthy，非 null），只验证进入轮询流程。
    await page.addInitScript(() => {
      window.open = () => ({ closed: false }) as Window
    })

    await page.goto('/')
    await expect(page.locator('.login-card')).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: '飞书登录' }).first().click()
    await expect(page.locator('.feishu-status')).toBeVisible({ timeout: 5_000 })

    await expect.poll(() => page.evaluate(() => localStorage.getItem('token')), {
      timeout: 8_000
    }).toBe('access')
    // 登录成功后离开登录页
    await expect(page).not.toHaveURL(/\/login/, { timeout: 8_000 })
    await expect(page.locator('.layout')).toBeVisible({ timeout: 10_000 })
  })

  test('should open Feishu auth URL in browser fallback', async ({ page }) => {
    await mockDesktopApiFallback(page)
    await page.route('**/api/v1/auth/features', async route => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'success',
          data: { feishuEnabled: true }
        })
      })
    })
    await page.addInitScript(() => {
      window.open = (url?: string | URL) => {
        localStorage.setItem('opened-url', String(url))
        return null
      }
    })
    await page.route('**/api/v1/auth/feishu/qrcode', async route => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'success',
          data: {
            authUrl: 'https://open.feishu.test/authorize?state=state-2',
            qrCodeUrl: 'https://open.feishu.test/authorize?state=state-2',
            state: 'state-2',
            expiresIn: 300,
            pollInterval: 1
          }
        })
      })
    })
    await page.route('**/api/v1/auth/feishu/status?state=state-2', async route => {
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({
          code: 0,
          message: 'success',
          data: { status: 'PENDING' }
        })
      })
    })

    await page.goto('/')
    await expect(page.locator('.login-card')).toBeVisible({ timeout: 10_000 })
    await page.getByRole('button', { name: '飞书登录' }).first().click()

    // window.open 返回 null 即弹窗被拦截：登录页提示错误并退回密码登录模式，
    // feishu-status 面板随之卸载。这里断言拦截文案以 ElMessage 形式弹出。
    await expect.poll(() => page.evaluate(() => localStorage.getItem('opened-url')), {
      timeout: 5_000
    }).toBe('https://open.feishu.test/authorize?state=state-2')
    await expect(page.locator('.el-message--error').first()).toContainText('授权页面被浏览器拦截')
  })
})

// ─────────────────────────────────────────────────────────
// Desktop App（已登录）
// ─────────────────────────────────────────────────────────
test.describe('Desktop App - Logged In', () => {
  test('should load the app shell', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    // The app container should render
    await expect(page.locator('#app')).toBeVisible({ timeout: 15_000 })
    // Layout component should be mounted
    await expect(page.locator('.layout')).toBeVisible({ timeout: 15_000 })
  })

  test('should render top navigation bar', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    // 顶栏右侧的动作图标（面板开关 / 搜索 / 用量 / 我的指令 / 终端 / 刷新 / 设置 / 主题色）
    await expect(page.locator('.theme-toggle').first()).toBeVisible()
    // 设置齿轮在头像左侧，主题色图标紧挨头像、位于齿轮右侧
    await expect(page.locator('.inbox-bell')).toHaveCount(0)
    await expect(page.locator('.nav-right .settings-toggle')).toBeVisible()
    await expect(page.locator('.nav-right .theme-mode-toggle')).toBeVisible()
    await expect(page.locator('.nav-right .commands-toggle')).toBeVisible()
  })

  test('should show task layout with panels', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.task-layout', { timeout: 15_000 })
    // Main layout areas
    await expect(page.locator('.task-layout')).toBeVisible()
  })

  test('should leave login page immediately when already authenticated', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/login')
    await expect(page).not.toHaveURL(/\/login/, { timeout: 10_000 })
    await expect(page.locator('.layout')).toBeVisible({ timeout: 10_000 })
  })

  test('should ignore unsafe redirect targets', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/login?redirect=//evil.test')
    await expect(page).toHaveURL(/:\/\/[^/]+\/$|localhost:\d+\/$/, { timeout: 10_000 })
    await expect(page.locator('.layout')).toBeVisible({ timeout: 10_000 })
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - Task View
// ─────────────────────────────────────────────────────────
test.describe('Task View', () => {
  test('should show task index panel', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.task-layout', { timeout: 15_000 })
    // Left panel - task index
    await expect(page.locator('.task-index-panel, .task-panel-left')).toBeVisible({ timeout: 10_000 })
  })

  test('should show workspace area in center', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.task-layout', { timeout: 15_000 })
    // Center task container
    await expect(page.locator('.task-container')).toBeVisible({ timeout: 10_000 })
  })

  test('should show task inspector on right', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.task-layout', { timeout: 15_000 })
    // Right inspector panel
    await expect(page.locator('.task-inspector')).toBeVisible({ timeout: 10_000 })
  })
})

// ─────────────────────────────────────────────────────────
// Desktop Theme
// ─────────────────────────────────────────────────────────
test.describe('Desktop Theme', () => {
  test('should apply theme class from localStorage', async ({ page }) => {
    // Use addInitScript to set localStorage before page loads
    await page.addInitScript(() => {
      localStorage.setItem('aw-theme-mode', 'dark')
    })
    await page.goto('/')
    // Dark class should be set on html element（未登录停在登录页，主题同样生效）
    await page.waitForSelector('#app > *', { timeout: 15_000 })
    const hasDark = await page.locator('html').evaluate(el =>
      el.classList.contains('dark')
    )
    expect(hasDark).toBeTruthy()
  })

  test('should follow system preference when theme mode is auto', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.removeItem('aw-theme-mode')
      localStorage.removeItem('aw-theme')
    })
    await page.goto('/')
    await page.waitForSelector('#app > *', { timeout: 15_000 })
    const prefersDark = await page.evaluate(() =>
      window.matchMedia('(prefers-color-scheme: dark)').matches
    )
    const hasDark = await page.locator('html').evaluate(el =>
      el.classList.contains('dark')
    )
    expect(hasDark).toBe(prefersDark)
  })

  test('设置页与顶栏都可切换主题色并立即生效', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/settings/profile')
    await expect(page.getByRole('heading', { name: '个人信息' })).toBeVisible({ timeout: 15_000 })

    const themeCard = page.locator('.theme-card')
    await expect(themeCard).toBeVisible()
    await expect(themeCard.getByRole('radio', { name: '深色' })).toBeVisible()
    // 设置页隐藏齿轮，主题图标仍留在头像左侧
    await expect(page.locator('.nav-right .settings-toggle')).toHaveCount(0)
    const themeToggle = page.locator('.nav-right .theme-mode-toggle')
    await expect(themeToggle).toBeVisible()

    // el-radio-button 的可点区域是包裹隐藏 input 的 .el-radio-button 容器
    const pickTheme = (label: string) =>
      themeCard.locator(`.el-radio-button:has(input[value="${label}"])`).click()

    await pickTheme('dark')
    await expect(page.locator('html')).toHaveClass(/dark/)
    expect(await page.evaluate(() => localStorage.getItem('aw-theme-mode'))).toBe('dark')
    await expect(themeToggle).toHaveAttribute('aria-label', '深色（点击跟随系统）')

    await pickTheme('light')
    await expect(page.locator('html')).not.toHaveClass(/dark/)
    expect(await page.evaluate(() => localStorage.getItem('aw-theme-mode'))).toBe('light')
    await expect(themeToggle).toHaveAttribute('aria-label', '浅色（点击切换深色）')

    // 顶栏图标与单选组同一单例：点图标切到深色，页内选中态跟着变
    await themeToggle.click()
    await expect(page.locator('html')).toHaveClass(/dark/)
    expect(await page.evaluate(() => localStorage.getItem('aw-theme-mode'))).toBe('dark')
    await expect(themeCard.locator('input[value="dark"]')).toBeChecked()

    await pickTheme('auto')
    expect(await page.evaluate(() => localStorage.getItem('aw-theme-mode'))).toBe('auto')
    const prefersDark = await page.evaluate(() =>
      window.matchMedia('(prefers-color-scheme: dark)').matches
    )
    expect(await page.locator('html').evaluate(el => el.classList.contains('dark'))).toBe(prefersDark)
    await expect(themeToggle).toHaveAttribute('aria-label', '跟随系统（点击切换浅色）')
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - Root Route Redirect and Task Route
// ─────────────────────────────────────────────────────────
test.describe('Desktop Routes', () => {
  test('should render task view on default route', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.task-layout, .task-index-panel', { timeout: 15_000 })
    // The main task view component should be rendered
    await expect(page.locator('.task-layout')).toBeVisible({ timeout: 10_000 })
  })
})

test.describe('Desktop Notification Settings', () => {
  test('should configure and test one webhook channel', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('token', 'test-access-token')
    })

    let savedPayload: Record<string, unknown> | null = null
    let testPayload: Record<string, unknown> | null = null
    await page.route('**/api/v1/**', async route => {
      const request = route.request()
      const pathname = new URL(request.url()).pathname
      let data: unknown = null
      if (pathname.endsWith('/user-preferences/task-notification/test')) {
        testPayload = request.postDataJSON()
      } else if (pathname.endsWith('/user-preferences/task-notification')) {
        if (request.method() === 'PUT') savedPayload = request.postDataJSON()
        data = savedPayload
          ? { enabled: true, channel: 'DINGTALK', webhookConfigured: true,
              maskedWebhook: 'https://oapi.dingtalk.com/robot/send?access_token=****oken' }
          : { enabled: false, channel: null, webhookConfigured: false, maskedWebhook: null }
      } else if (pathname.endsWith('/auth/features')) {
        data = { feishuEnabled: false }
      } else if (pathname.endsWith('/users/me')) {
        data = { id: 1, username: 'admin', displayName: 'Admin' }
      }
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'success', data })
      })
    })

    await page.goto('/settings/notifications')
    await expect(page.getByRole('heading', { name: '消息通知' })).toBeVisible()
    // 开启「任务完成通知」总开关（页面 header 内唯一一个 el-switch）
    await page.locator('.page-header .el-switch').click()
    await page.getByText('钉钉', { exact: true }).click()

    const webhook = 'https://oapi.dingtalk.com/robot/send?access_token=test-token'
    await page.getByRole('textbox', { name: 'Webhook 地址' }).fill(webhook)
    await expect(page.getByRole('button', { name: '发送测试通知' })).toBeEnabled()
    await page.getByRole('button', { name: '发送测试通知' }).click()
    await expect.poll(() => testPayload).toEqual({ channel: 'DINGTALK', webhookUrl: webhook })

    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(() => savedPayload).toEqual({
      enabled: true,
      channel: 'DINGTALK',
      webhookUrl: webhook
    })
  })

  test('should configure and test the email channel without webhook input', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('token', 'test-access-token')
    })

    let savedPayload: Record<string, unknown> | null = null
    let testPayload: Record<string, unknown> | null = null
    await page.route('**/api/v1/**', async route => {
      const request = route.request()
      const pathname = new URL(request.url()).pathname
      let data: unknown = null
      if (pathname.endsWith('/user-preferences/task-notification/test')) {
        testPayload = request.postDataJSON()
      } else if (pathname.endsWith('/user-preferences/task-notification')) {
        if (request.method() === 'PUT') savedPayload = request.postDataJSON()
        data = savedPayload
          ? { enabled: true, channel: 'EMAIL', webhookConfigured: true,
              maskedWebhook: 'u***@corp.com' }
          : { enabled: false, channel: null, webhookConfigured: false, maskedWebhook: null }
      } else if (pathname.endsWith('/auth/features')) {
        data = { feishuEnabled: false }
      } else if (pathname.endsWith('/users/me')) {
        data = { id: 1, username: 'admin', displayName: 'Admin', email: 'admin@corp.com' }
      }
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'success', data })
      })
    })

    await page.goto('/settings/notifications')
    await expect(page.getByRole('heading', { name: '消息通知' })).toBeVisible()
    await page.locator('.page-header .el-switch').click()
    await page.getByText('邮件', { exact: true }).click()

    // EMAIL 分支：隐藏 Webhook 输入，展示个人资料邮箱作为收件地址
    await expect(page.getByRole('textbox', { name: 'Webhook 地址' })).toHaveCount(0)
    await expect(page.getByText('将发送到：admin@corp.com')).toBeVisible()
    // 有邮箱即可测试/保存（门禁旁路：不要求 webhook 输入）
    await expect(page.getByRole('button', { name: '发送测试通知' })).toBeEnabled()
    await page.getByRole('button', { name: '发送测试通知' }).click()
    await expect.poll(() => testPayload).toEqual({ channel: 'EMAIL' })

    await page.getByRole('button', { name: '保存', exact: true }).click()
    await expect.poll(() => savedPayload).toEqual({
      enabled: true,
      channel: 'EMAIL'
    })
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - Session Search
// ─────────────────────────────────────────────────────────
async function selectSearchDateRange(page: Page, from = '2026-08-01', to = '2026-08-07') {
  const dialog = page.locator('.session-search-dialog')
  // 等弹窗 opened 后的自动聚焦完成，避免日期输入过程中焦点被搜索框抢走。
  await expect(dialog.locator('.search-input input')).toBeFocused()
  const start = dialog.getByRole('combobox', { name: '开始日期' })
  const end = dialog.getByRole('combobox', { name: '结束日期' })
  await start.fill(from)
  await start.press('Enter')
  await expect(start).toHaveValue(from)
  await end.fill(to)
  await end.press('Enter')
  await expect(end).toHaveValue(to)
  // 日历可能向上展开并盖住标题 / 搜索框；用 Tab 离开日期控件，提交区间并收起面板。
  // 别改用 Escape：面板未提交时按 Esc 会把刚填的区间回滚成空值，后续搜索直接落到
  // 「请选择时间范围」。
  await end.press('Tab')
  await expect(page.locator('.el-picker-panel:visible')).toHaveCount(0)
  // 面板收起后补一次真实点击：只有 click 经过命中测试，能证明搜索框没被别的东西盖住
  await dialog.locator('.search-input input').click()
}

test.describe('Session Search', () => {
  test('should default to the last 7 Shanghai calendar days', async ({ page }) => {
    let searchDateFrom: string | null = null
    let searchDateTo: string | null = null
    await mockLoggedInDesktopApi(page, (_keyword, from, to) => {
      searchDateFrom = from
      searchDateTo = to
    })

    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    await page.locator('.search-toggle').first().click()
    const dialog = page.locator('.session-search-dialog')
    await expect(dialog.locator('.search-input input')).toBeFocused()
    await dialog.locator('.search-input input').fill('登录')
    await expect.poll(() => searchDateFrom, { timeout: 8_000 }).not.toBeNull()
    expect(searchDateTo).not.toBeNull()

    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date())
    const part = (type: string) => parts.find((item) => item.type === type)?.value ?? ''
    const today = `${part('year')}-${part('month')}-${part('day')}`
    expect(searchDateTo).toBe(today)
    const days = Math.round((Date.parse(`${searchDateTo}T00:00:00Z`) - Date.parse(`${searchDateFrom}T00:00:00Z`)) / 86_400_000) + 1
    expect(days).toBe(7)
  })

  test('should search by user message and jump to main session', async ({ page }) => {
    let searchKeyword = ''
    let searchDateFrom: string | null = null
    let searchDateTo: string | null = null
    await mockLoggedInDesktopApi(page, (kw, from, to) => {
      searchKeyword = kw
      searchDateFrom = from
      searchDateTo = to
    })

    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    await page.locator('.search-toggle').first().click()
    await expect(page.locator('.session-search-dialog .search-input input')).toBeVisible({ timeout: 5_000 })
    await selectSearchDateRange(page)

    await page.locator('.session-search-dialog .search-input input').fill('登录')
    await expect.poll(() => searchKeyword, { timeout: 8_000 }).toBe('登录')
    expect(searchDateFrom).toBe('2026-08-01')
    expect(searchDateTo).toBe('2026-08-07')
    await expect(page.locator('.search-result-item')).toHaveCount(2)
    await expect(page.locator('.snippet-hit').first()).toContainText('登录')

    await page.locator('.search-result-item').first().click()
    await expect(page).toHaveURL(/\/tasks\/11(\?|$)/, { timeout: 8_000 })
    // locateMessageId 是一次性信号：useMessageLocate 消费后即从 URL 清除，
    // 断言落到效果——命中的那条消息高亮闪烁
    // locateMessageId 是一次性信号，高亮约 2s 后撤掉；先等到闪烁出现，再断言命中正文仍在。
    const flashed = page.locator('.message-bubble.message-locate-flash')
    await expect(flashed).toBeVisible({ timeout: 8_000 })
    await expect(page.locator('.message-bubble.user').filter({ hasText: '登录' })).toBeVisible()
  })

  test('should jump to parent session and open side task tab', async ({ page }) => {
    await mockLoggedInDesktopApi(page)

    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    await page.locator('.search-toggle').first().click()
    await selectSearchDateRange(page)
    await page.locator('.session-search-dialog .search-input input').fill('登录')
    await expect(page.locator('.search-result-item')).toHaveCount(2)

    // 第二个结果为边路会话（parentSessionId=3）→ 跳父会话并打开边路 Tab
    await page.locator('.search-result-item').nth(1).click()
    await expect(page).toHaveURL(/\/tasks\/3(\?|$)/, { timeout: 8_000 })
    await expect(page.locator('.center-tab-bar .tab-item').filter({ hasText: '边路整理文档' }))
      .toBeVisible({ timeout: 8_000 })
  })

  test('should stay on login page when not logged in', async ({ page }) => {
    let searchCalled = false
    await page.route('**/api/v1/sessions/search', async route => {
      searchCalled = true
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'success', data: { items: [], truncated: false } })
      })
    })

    await page.goto('/')
    // 未登录到不了顶栏，只能停在登录页；搜索接口不应被调用
    await expect(page).toHaveURL(/\/login$/, { timeout: 15_000 })
    await page.keyboard.press('Control+k')
    await page.waitForTimeout(500)
    expect(searchCalled).toBeFalsy()
    await expect(page.locator('.top-nav')).toHaveCount(0)
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - Signal Watcher form（V189 脚本探针）
// ─────────────────────────────────────────────────────────
test.describe('Desktop - Signal watcher form', () => {
  test('探针类型切换分流：HTTP 区与脚本区互斥显示', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/settings/automation?tab=signal')
    await expect(page.getByRole('heading', { name: '信号哨兵' })).toBeVisible({ timeout: 15_000 })

    // 新建对话框。自动化页同时挂着定时任务与信号哨兵两个子页（v-show），两边都有 .create-btn。
    await page.getByRole('button', { name: '新建哨兵' }).click()
    const dialog = page.locator('.signal-dialog')
    await expect(dialog).toBeVisible()

    // 默认 HTTP：探测地址可见、脚本区不可见、状态码判定可选
    expect(dialog.locator('input[placeholder^="http://"]')).toBeVisible()
    await expect(dialog.getByText('脚本路径')).toHaveCount(0)
    await expect(dialog.locator('.el-radio:has(input[value="STATUS_CODE"])')).toBeVisible()

    // 切到 Shell 脚本：HTTP 区隐藏、脚本区出现（路径 + 选择按钮 + 超时）、状态码选项移除
    await dialog.locator('.el-radio:has(input[value="SCRIPT"])').click()
    await expect(dialog.locator('input[placeholder^="http://"]')).toHaveCount(0)
    await expect(dialog.locator('.script-path-row')).toBeVisible()
    await expect(dialog.locator('.script-pick-btn')).toBeVisible()
    await expect(dialog.locator('.el-radio:has(input[value="STATUS_CODE"])')).toHaveCount(0)

    // 切回 HTTP：恢复
    await dialog.locator('.el-radio:has(input[value="HTTP"])').click()
    expect(dialog.locator('input[placeholder^="http://"]')).toBeVisible()
    await expect(dialog.locator('.script-path-row')).toHaveCount(0)

    // 触发方式第三态（V197）：指定会话出现执行会话下拉，其余模式收起
    await expect(dialog.locator('.el-radio:has(input[value="SPECIFIED_SESSION"])')).toBeVisible()
    await dialog.locator('.el-radio:has(input[value="SPECIFIED_SESSION"])').click()
    // el-select 占位符渲染为 .el-select__placeholder 文本节点而非 input placeholder（同 admin.spec.ts）
    await expect(dialog.locator('.el-select__placeholder', { hasText: '请先选择 Agent，再搜索用户消息' })).toBeVisible()
    await dialog.locator('.el-radio:has(input[value="NEW_SESSION"])').click()
    await expect(dialog.locator('.el-select__placeholder', { hasText: '请先选择 Agent，再搜索用户消息' })).toHaveCount(0)
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - Settings entry
// ─────────────────────────────────────────────────────────
test.describe('Desktop - Settings entry', () => {
  test('should open settings page directly by url', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/settings/profile')
    await expect(page.locator('.settings-layout')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.settings-title')).toHaveText('设置')
    await expect(page.getByRole('heading', { name: '个人信息' })).toBeVisible()
  })

  test('should open settings from avatar menu', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: '今天想完成什么？' })).toBeVisible({ timeout: 15_000 })
    await page.getByRole('button', { name: '用户菜单' }).click()
    await page.getByRole('menuitem', { name: '设置' }).click()
    await expect(page.locator('.settings-layout')).toBeVisible({ timeout: 10_000 })
    // 设置页内隐藏仅工作台有效的入口：齿轮、左侧面板、右侧面板
    await expect(page.locator('.settings-toggle')).toHaveCount(0)
    await expect(page.locator('[aria-label="左侧面板"]')).toHaveCount(0)
    await expect(page.locator('[aria-label="右侧面板"]')).toHaveCount(0)
    // 「返回工作台」移至顶栏左侧，侧边栏不再重复出现
    const backBtn = page.locator('.top-nav .nav-back-btn')
    await expect(backBtn).toBeVisible()
    await expect(backBtn).toContainText('返回工作台')
    await expect(page.locator('.settings-sidebar .settings-back')).toHaveCount(0)
    await expect(page.locator('.settings-title')).toHaveText('设置')
    // 点击顶栏「返回工作台」回到工作台并恢复面板图标
    await backBtn.click()
    await expect(page.getByRole('heading', { name: '今天想完成什么？' })).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('[aria-label="左侧面板"]')).toBeVisible()
    await expect(page.locator('[aria-label="右侧面板"]')).toBeVisible()
  })

  test('should open settings from top-nav gear icon left of avatar', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await expect(page.getByRole('heading', { name: '今天想完成什么？' })).toBeVisible({ timeout: 15_000 })
    // 齿轮位于头像左侧：在头像菜单按钮之前的最后一个 theme-toggle
    const gear = page.locator('.nav-right .settings-toggle')
    await expect(gear).toBeVisible()
    await gear.click()
    await expect(page.locator('.settings-layout')).toBeVisible({ timeout: 10_000 })
    await expect(page.locator('.settings-title')).toHaveText('设置')
  })

  test('avatar menu should carry commands, settings, profile and logout', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    await page.getByRole('button', { name: '用户菜单' }).click()
    await expect(page.getByRole('menuitem', { name: '我的指令' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '站内收件箱' })).toHaveCount(0)
    await expect(page.getByRole('menuitem', { name: '设置' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '个人信息' })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '退出登录' })).toBeVisible()
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - 任务分组右键重命名
// 依赖 e2e 种子：一条 LOCAL 会话（workspace=/home/mao-e2e/demo-project，分组名 demo-project）
// ─────────────────────────────────────────────────────────
test.describe('Task Group Rename', () => {
  /** 真实登录（连隔离后端 :9180），返回带 token 的已登录上下文。 */
  async function loginDesktop(page: Page) {
    await page.goto('/login')
    await page.waitForSelector('.login-card', { timeout: 15_000 })
    await page.fill('input[placeholder="用户名"]', 'admin')
    await page.fill('input[placeholder="密码"]', 'admin123')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForSelector('.task-layout, .task-index-panel', { timeout: 15_000 })
  }

  // 别名落库是前端 300ms 防抖，测试一结束页面就关，写不写得全看时序。
  // 残留会让下一轮首条断言（要求显示推导名 demo-project）必失败，因此每条用例后主动清 key。
  const TASK_PANEL_PREF_URL = 'http://localhost:9180/api/v1/user-preferences/task-panel'
  /** 本组两个用例会写上的分组别名 key：演示分组、系统桶「未设置」。 */
  const MUTATED_GROUP_KEYS = ['LOCAL:/home/mao-e2e/demo-project', 'LOCAL:未设置']

  /** 直连隔离后端清掉本组用例写过的别名；groupOrder / collapsedGroups 原样保留，不误伤别处状态。 */
  async function clearGroupAliases(page: Page) {
    const token = await page.evaluate(() => localStorage.getItem('token'))
    if (!token) return
    const headers = { Authorization: `Bearer ${token}` }
    // 每次重新 GET：页面在途的防抖写可能把别名又写回来，不能复用旧快照。
    const clearOnce = async () => {
      const current = await (await page.request.get(TASK_PANEL_PREF_URL, { headers })).json()
      const data = current?.data ?? {}
      const aliases: Record<string, string> = { ...(data.groupAliases ?? {}) }
      for (const key of MUTATED_GROUP_KEYS) delete aliases[key]
      // 不传 expectedVersion：service 以当前行为基线做读-改-写，避免与页面在途写撞版本号
      await page.request.put(TASK_PANEL_PREF_URL, {
        headers,
        data: {
          groupOrder: data.groupOrder ?? [],
          collapsedGroups: data.collapsedGroups ?? [],
          groupAliases: aliases,
        },
      })
    }

    await clearOnce()
    // 页面可能还有一笔 300ms 防抖写在途：等它落定后确认一次，被写回就再清
    await page.waitForTimeout(600)
    const settled = await (await page.request.get(TASK_PANEL_PREF_URL, { headers })).json()
    if (MUTATED_GROUP_KEYS.some(key => settled?.data?.groupAliases?.[key] != null)) await clearOnce()
  }

  // afterEach 挂在 describe 内：只清理本组用例的写操作，不影响其他 33 条用例
  test.afterEach(async ({ page }) => { await clearGroupAliases(page) })

  test('should rename group via context menu and persist after reload', async ({ page }) => {
    await loginDesktop(page)
    // 显式新建任务路由：不走 '/' 的自动恢复 + reveal，二级页不会推入，分组行稳定可点
    await page.goto('/?newTask=1')

    const groupHeader = page.locator('.session-group .group-header').filter({ hasText: 'demo-project' }).first()
    await expect(groupHeader).toBeVisible({ timeout: 10_000 })
    // 分组按最近活跃排序，此前用例留下的「临时工作区」会话可能把它挤到视口外
    await groupHeader.scrollIntoViewIfNeeded()

    // 右键分组头出现菜单 → 重命名
    await groupHeader.click({ button: 'right' })
    const menuItem = page.locator('.task-context-menu .context-menu-item', { hasText: '重命名' })
    await expect(menuItem).toBeVisible()
    await menuItem.click()

    // 行内编辑：输入别名并回车
    const renameInput = page.locator('.group-header .group-rename-input')
    await expect(renameInput).toBeVisible()
    await renameInput.fill('演示项目')
    await renameInput.press('Enter')

    // 标题变为别名，且 hover tooltip 显示推导名
    const renamedHeader = page.locator('.session-group .group-header').filter({ hasText: '演示项目' }).first()
    await expect(renamedHeader).toBeVisible()
    await expect(renamedHeader.locator('.group-label')).toHaveAttribute('title', /demo-project/)

    // 偏好已持久化（300ms 防抖后发出 PUT）：直连隔离后端 :9180 轮询校验
    await expect.poll(async () =>
      page.evaluate(async () => {
        const token = localStorage.getItem('token')
        if (!token) return {}
        try {
          const r = await fetch('http://localhost:9180/api/v1/user-preferences/task-panel', {
            headers: { Authorization: `Bearer ${token}` },
          })
          const d = await r.json()
          return d?.data?.groupAliases ?? {}
        } catch {
          return {}
        }
      })
    , { timeout: 10_000 }).toEqual(expect.objectContaining({ 'LOCAL:/home/mao-e2e/demo-project': '演示项目' }))

    // 刷新后别名仍生效（reload 保留 ?newTask=1 查询，不走自动恢复）
    await page.reload()
    await page.waitForSelector('.task-index-panel', { timeout: 15_000 })
    await expect(page.locator('.session-group .group-header').filter({ hasText: '演示项目' }).first())
      .toBeVisible({ timeout: 10_000 })

    // 右键 → 重置名称，恢复默认名
    const renamedAgain = page.locator('.session-group .group-header').filter({ hasText: '演示项目' }).first()
    await renamedAgain.scrollIntoViewIfNeeded()
    await renamedAgain.click({ button: 'right' })
    const resetItem = page.locator('.task-context-menu .context-menu-item', { hasText: '重置名称' })
    await expect(resetItem).toBeVisible()
    await resetItem.click()
    await expect(page.locator('.session-group .group-header').filter({ hasText: 'demo-project' }).first())
      .toBeVisible({ timeout: 10_000 })
  })

  test('should offer rename for system bucket groups (方案 A)', async ({ page }) => {
    await loginDesktop(page)
    await page.goto('/?newTask=1')

    // 种子里无 workspace 的 LOCAL 会话落入「未设置」分组；方案 A 下系统桶也可改名
    const unassignedHeader = page.locator('.session-group .group-header').filter({ hasText: '未设置' }).first()
    if (await unassignedHeader.count() === 0) return // 无系统桶分组可见时跳过
    await unassignedHeader.scrollIntoViewIfNeeded()
    await unassignedHeader.click({ button: 'right' })
    const menuItem = page.locator('.task-context-menu .context-menu-item', { hasText: '重命名' })
    await expect(menuItem).toBeVisible()
    await menuItem.click()

    const renameInput = page.locator('.group-header .group-rename-input')
    await expect(renameInput).toBeVisible()
    await renameInput.fill('杂项')
    await renameInput.press('Enter')
    await expect(page.locator('.session-group .group-header').filter({ hasText: '杂项' }).first()).toBeVisible()

    // 重置恢复「未设置」
    const renamed = page.locator('.session-group .group-header').filter({ hasText: '杂项' }).first()
    await renamed.scrollIntoViewIfNeeded()
    await renamed.click({ button: 'right' })
    const resetItem = page.locator('.task-context-menu .context-menu-item', { hasText: '重置名称' })
    await expect(resetItem).toBeVisible()
    await resetItem.click()
    await expect(page.locator('.session-group .group-header').filter({ hasText: '未设置' }).first())
      .toBeVisible({ timeout: 10_000 })
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - Memory Settings（长期记忆）
// ─────────────────────────────────────────────────────────
test.describe('Memory Settings', () => {
  interface MemoryRow {
    id: number
    scope: 'USER' | 'PROJECT'
    projectKey: string | null
    content: string
    source: 'AUTO' | 'MANUAL'
    status: 'ACTIVE' | 'DISMISSED'
    originSessionId: number | null
    createdAt: string
    updatedAt: string
  }

  function memory(id: number, content: string): MemoryRow {
    return {
      id,
      scope: 'USER',
      projectKey: null,
      content,
      source: 'MANUAL',
      status: 'ACTIVE',
      originSessionId: null,
      createdAt: '2026-10-02 10:00:00',
      updatedAt: '2026-10-02 10:00:00'
    }
  }

  test('should create, list and delete user memory, and keep auto-capture toggle', async ({ page }) => {
    let items: MemoryRow[] = [memory(1, '输出报告用中文')]
    // 默认关闭：关闭状态下现有功能零影响，开启是用户显式动作
    let autoCapture = false
    let nextId = 2
    let rules: Array<{ id: number; content: string; enabled: boolean; createdAt: string; updatedAt: string }> = []
    let nextRuleId = 1

    await page.addInitScript(() => {
      localStorage.setItem('token', 'test-access-token')
    })
    await page.route('**/api/v1/**', async route => {
      const request = route.request()
      const url = new URL(request.url())
      const pathname = url.pathname
      const method = request.method()
      let data: unknown = null
      if (pathname === '/api/v1/memory' && method === 'GET') {
        data = { records: items, total: items.length, current: 1, size: 20 }
      } else if (pathname === '/api/v1/memory' && method === 'POST') {
        const payload = request.postDataJSON() as { content: string; scope: string }
        const created = memory(nextId++, payload.content)
        items = [created, ...items]
        data = created
      } else if (pathname === '/api/v1/memory/settings' && method === 'GET') {
        data = { autoCaptureEnabled: autoCapture }
      } else if (pathname === '/api/v1/memory/settings' && method === 'PATCH') {
        autoCapture = (request.postDataJSON() as { autoCaptureEnabled: boolean }).autoCaptureEnabled
        data = { autoCaptureEnabled: autoCapture }
      } else if (pathname === '/api/v1/memory/rules' && method === 'GET') {
        data = { rules }
      } else if (pathname === '/api/v1/memory/rules' && method === 'POST') {
        const payload = request.postDataJSON() as { content: string }
        const created = {
          id: nextRuleId++,
          content: payload.content,
          enabled: true,
          createdAt: '2026-12-23 10:00:00',
          updatedAt: '2026-12-23 10:00:00'
        }
        rules = [...rules, created]
        data = created
      } else if (/^\/api\/v1\/memory\/rules\/\d+$/.test(pathname) && method === 'PATCH') {
        const id = Number(pathname.split('/').pop())
        const payload = request.postDataJSON() as { content?: string; enabled?: boolean }
        rules = rules.map(rule => rule.id === id ? { ...rule, ...payload } : rule)
        data = rules.find(rule => rule.id === id)
      } else if (/^\/api\/v1\/memory\/rules\/\d+$/.test(pathname) && method === 'DELETE') {
        const id = Number(pathname.split('/').pop())
        rules = rules.filter(rule => rule.id !== id)
        data = null
      } else if (/^\/api\/v1\/memory\/\d+$/.test(pathname) && method === 'DELETE') {
        const id = Number(pathname.split('/').pop())
        items = items.filter(item => item.id !== id)
        data = null
      } else if (pathname.endsWith('/users/me')) {
        data = { id: 1, username: 'admin', displayName: 'Admin' }
      } else if (pathname.endsWith('/auth/features')) {
        data = { feishuEnabled: false }
      }
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'success', data })
      })
    })

    await page.goto('/settings/memory')
    await expect(page.locator('.page-title')).toHaveText('长期记忆')

    // 列表可见
    await expect(page.locator('.memory-card')).toHaveCount(1)
    await expect(page.locator('.memory-card').first()).toContainText('输出报告用中文')

    // 新增一条用户级记忆
    await page.getByRole('button', { name: '新增记忆' }).click()
    await expect(page.locator('.memory-dialog')).toBeVisible()
    await page.locator('.memory-dialog textarea').fill('习惯使用 pnpm 管理依赖')
    await page.locator('.memory-dialog').getByRole('button', { name: '创建' }).click()
    await expect(page.locator('.memory-card')).toHaveCount(2)
    await expect(page.locator('.memory-card').first()).toContainText('习惯使用 pnpm 管理依赖')

    // 删除成功
    await page.locator('.memory-card').first().getByText('删除', { exact: true }).click()
    await page.getByText('确认删除', { exact: true }).click()
    await expect(page.locator('.memory-card')).toHaveCount(1)

    // 自动收集开关：默认关闭，切换后状态保持
    await expect(page.locator('.memory-toolbar .el-switch:not(.is-checked)')).toBeVisible()
    await page.locator('.memory-toolbar .el-switch').click()
    await expect.poll(() => autoCapture).toBe(true)
    await page.reload()
    await expect(page.locator('.memory-toolbar .el-switch.is-checked')).toBeVisible()

    // 采集规则：默认折叠，展开后新增 / 停用 / 删除
    await expect(page.locator('.rule-body')).toHaveCount(0)
    await page.locator('.rule-section-toggle').click()
    await expect(page.locator('.rule-body')).toBeVisible()
    await expect(page.locator('.rule-empty')).toBeVisible()
    await page.locator('.rule-input input').fill('别记分支名')
    await page.locator('.rule-add-btn').click()
    await expect(page.locator('.rule-row')).toHaveCount(1)
    await expect(page.locator('.rule-row .rule-text')).toHaveText('别记分支名')
    await page.locator('.rule-row .el-switch').click()
    await expect.poll(() => rules[0]?.enabled).toBe(false)
    await page.locator('.rule-row').getByRole('button', { name: '删除' }).click()
    await page.locator('.rule-row').getByRole('button', { name: '确认删除' }).click()
    await expect(page.locator('.rule-row')).toHaveCount(0)
    await expect(page.locator('.rule-count')).toHaveText('0 条')
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - 消息通知场景开关 / 收件箱拆除
// ─────────────────────────────────────────────────────────
const DEFAULT_EVENT_PREFERENCE = {
  taskCompletedEnabled: true,
  taskFailedEnabled: true,
  questionPendingEnabled: true,
  approvalPendingEnabled: true,
  budgetWarnEnabled: true,
  openApiCallFailedEnabled: false,
  scheduledTaskPausedEnabled: true,
  triggerDisabledEnabled: true,
  watcherDisabledEnabled: true,
  tokenDisabledEnabled: true,
  weixinReplyWindowClosedEnabled: true,
}

async function mockNotificationSettingsApi(page: Page, eventPreference = DEFAULT_EVENT_PREFERENCE) {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-access-token')
  })
  let savedEvents = { ...eventPreference }
  await page.route('**/api/v1/**', async route => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    const method = request.method()
    let data: unknown = null
    if (pathname.endsWith('/users/me')) {
      data = { id: 1, username: 'admin', displayName: 'Admin' }
    } else if (pathname.endsWith('/auth/features')) {
      data = { feishuEnabled: false }
    } else if (pathname.endsWith('/user-preferences/task-notification') && method === 'GET') {
      data = { enabled: false, channel: null, webhookConfigured: false, maskedWebhook: null, notifyWhenOnline: false }
    } else if (pathname.endsWith('/user-preferences/notification-events') && method === 'GET') {
      data = savedEvents
    } else if (pathname.endsWith('/user-preferences/notification-events') && method === 'PUT') {
      savedEvents = { ...savedEvents, ...request.postDataJSON() }
      data = savedEvents
    } else if (pathname.endsWith('/sessions/groups')) {
      data = { groups: [] }
    } else if (pathname.endsWith('/agents') || pathname.endsWith('/sessions')) {
      data = []
    } else if (pathname.endsWith('/me/budgets') || pathname.endsWith('/me/usage/summary')) {
      data = pathname.endsWith('/me/budgets') ? [] : { totalCalls: 0 }
    }
    await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'success', data }) })
  })
}

test.describe('Desktop Notification Settings', () => {
  test('设置页展示 11 个场景开关，不再出现收件箱与每日运营摘要', async ({ page }) => {
    await mockNotificationSettingsApi(page)
    await page.goto('/settings/notifications')
    await expect(page.getByRole('heading', { name: '消息通知' })).toBeVisible({ timeout: 10_000 })
    await expect(page.getByText('每日运营摘要')).toHaveCount(0)
    await expect(page.getByText('站内收件箱')).toHaveCount(0)
    const section = page.locator('.event-list')
    await expect(section).toBeVisible()
    for (const name of ['任务完成', '任务失败', '提问待答', '审批待办', '预算提醒', '开放调用失败', '定时任务暂停', '触发器停用', '哨兵停用', 'Token 停用', '微信超窗']) {
      // Element Plus 把 role=switch 放在隐藏的原生 checkbox 上，可见性看外层开关。
      await expect(section.locator(`.el-switch:has(input[aria-label="${name}"])`)).toBeVisible()
      await expect(section.getByRole('switch', { name })).toHaveCount(1)
    }
    await expect(section.getByRole('switch', { name: '开放调用失败' })).toHaveAttribute('aria-checked', 'false')
    await expect(section.getByRole('switch', { name: '任务完成' })).toHaveAttribute('aria-checked', 'true')
  })

  test('关闭任务失败开关会立即保存', async ({ page }) => {
    await mockNotificationSettingsApi(page)
    await page.goto('/settings/notifications')
    await expect(page.getByRole('heading', { name: '消息通知' })).toBeVisible({ timeout: 10_000 })
    const section = page.locator('.event-list')
    const put = page.waitForRequest(req => req.method() === 'PUT' && req.url().includes('/user-preferences/notification-events'))
    await section.locator('.el-switch:has(input[aria-label="任务失败"])').click()
    const req = await put
    expect(req.postDataJSON()).toMatchObject({ taskFailedEnabled: false })
    await expect(section.getByRole('switch', { name: '任务失败' })).toHaveAttribute('aria-checked', 'false')
  })

  test('打开 /?usage=budget 会打开用量抽屉预算 Tab 并清掉 query', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/?usage=budget')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    const drawer = page.locator('.usage-drawer')
    await expect(drawer).toBeVisible({ timeout: 10_000 })
    await expect(drawer.getByRole('tab', { name: '预算' })).toHaveAttribute('aria-selected', 'true')
    await expect(page).not.toHaveURL(/usage=budget/)
  })

  test('顶栏「我的指令」图标与相邻图标垂直对齐，且不与聚焦模式铃铛重复', async ({ page }) => {
    await mockLoggedInDesktopApi(page)

    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 30_000 })

    const centers = await page.evaluate(() => {
      const centerY = (el: Element) => {
        const r = el.getBoundingClientRect()
        return r.top + r.height / 2
      }
      const toggle = document.querySelector('.nav-right .commands-toggle')!
      const sibling = document.querySelector('.nav-right .search-toggle')!
      const toggleIcon = toggle.querySelector('svg')!
      const siblingIcon = sibling.querySelector('svg')!
      return { toggle: centerY(toggleIcon), sibling: centerY(siblingIcon) }
    })
    expect(Math.abs(centers.toggle - centers.sibling)).toBeLessThan(0.5)

    const toggleIconPath = await page.locator('.nav-right .commands-toggle .el-icon svg').innerHTML()
    const bellPath = 'M512 64a64 64 0 0 1 64 64v64H448v-64a64 64 0 0 1 64-64'
    expect(toggleIconPath).not.toContain(bellPath)

    const taskPanel = page.locator('.task-index-panel')
    if (await taskPanel.count()) {
      await expect(taskPanel.locator('.mode-toggle-btn .el-icon svg')).toBeVisible()
    }
  })

  test('「我的指令」图标打开抽屉，展示指令管理内容', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.route('**/api/v1/user-commands', async route => {
      const method = route.request().method()
      await route.fulfill({
        contentType: 'application/json',
        body: JSON.stringify({ code: 0, message: 'success', data: method === 'GET' ? [] : null })
      })
    })
    await page.route('**/api/v1/user-commands/system', async route => {
      await route.fulfill({ contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'success', data: [] }) })
    })

    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })

    await page.locator('.nav-right .commands-toggle').click()
    const drawer = page.locator('.command-manager-drawer')
    await expect(drawer).toBeVisible({ timeout: 10_000 })
    await expect(drawer.getByText('我的指令', { exact: true }).first()).toBeVisible()
    await expect(drawer.getByRole('tab', { name: '系统指令' })).toBeVisible()
    await expect(drawer.getByRole('button', { name: '新建指令' })).toBeVisible()
  })
})

// ─────────────────────────────────────────────────────────
// Desktop - 我的用量抽屉：统计周期（弹层式选择器）
// ─────────────────────────────────────────────────────────
test.describe('Usage Drawer - 统计周期', () => {
  test('弹层分组选择周期，请求按 range 语义下发', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    await page.locator('.usage-bell').click()
    const drawer = page.locator('.usage-drawer')
    await expect(drawer).toBeVisible()

    // 打开弹层：「日历周期 / 最近」两组平铺，自定义区间入口收在底部
    await drawer.locator('.period-trigger').click()
    const panel = page.locator('.usage-period-picker-popper')
    await expect(panel).toBeVisible()
    await expect(panel.locator('.period-group-title')).toHaveText(['日历周期', '最近'])
    await expect(panel.locator('.period-chip')).toHaveCount(8)
    await expect(panel.locator('.period-custom-entry')).toContainText('自定义区间')

    // 选「本周」：弹层收起，摘要请求带 range=week（窗口由服务端按上海日历解析）。
    // 请求监听要先于点击挂上，否则请求在 expect 轮询间隙就发完了
    const weekRequest = page.waitForRequest(req => new URL(req.url()).searchParams.get('range') === 'week')
    await panel.locator('.period-chip', { hasText: '本周' }).click()
    await weekRequest
    await expect(panel).toBeHidden()
    await expect(drawer.locator('.period-trigger-label')).toHaveText('本周')
  })

  test('自定义区间内联两个日期选择器，改起点后按 custom + 新起止日重拉', async ({ page }) => {
    await mockLoggedInDesktopApi(page)
    await page.goto('/')
    await page.waitForSelector('.top-nav', { timeout: 15_000 })
    await page.locator('.usage-bell').click()
    const drawer = page.locator('.usage-drawer')
    await expect(drawer).toBeVisible()

    await drawer.locator('.period-trigger').click()
    // 自定义区间：抽屉头部内联出现起止两个日期选择器，请求带 range=custom + 起止日
    const customRequest = page.waitForRequest(req => new URL(req.url()).searchParams.get('range') === 'custom')
    await page.locator('.usage-period-picker-popper .period-custom-entry').click()
    const first = await customRequest
    await expect(drawer.locator('.period-date')).toHaveCount(2)
    const firstStart = new URL(first.url()).searchParams.get('startDate')
    expect(firstStart).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(new URL(first.url()).searchParams.get('endDate')).toMatch(/^\d{4}-\d{2}-\d{2}$/)

    // 起点改成今天（区间收敛成一天），请求按新起止日重拉
    const nextRequest = page.waitForRequest(
      req => new URL(req.url()).searchParams.get('range') === 'custom'
        && new URL(req.url()).searchParams.get('startDate') !== firstStart
    )
    await drawer.locator('.period-date').first().locator('input').click()
    // 两个日期选择器的面板都会挂在 DOM 里（未展开的靠父级 display:none 隐藏），必须限定可见的那个
    const visiblePanel = page.locator('.el-picker-panel:visible')
    await expect(visiblePanel).toBeVisible()
    // 面板定位在已选起点所在月：默认近 7 天区间的起点是「今天-6」，跨月时会停在上个月；
    // 而「今天」只出现在今天所在月，先翻到下个月再点，避免跨月时 td.available.today 一直等不到而超时。
    const todayCell = visiblePanel.locator('td.available.today')
    if ((await todayCell.count()) === 0) {
      await visiblePanel.locator('.el-picker-panel__icon-btn.arrow-right').click()
      await expect(todayCell).toHaveCount(1)
    }
    await todayCell.first().click()
    await nextRequest
  })
})

test.describe('Android Back Gesture (Capacitor BackNav)', () => {
  /** 真实登录（连隔离后端 :9180），与 Task Group Rename 组的 loginDesktop 同款（该辅助作用域在其 describe 内）。 */
  async function loginDesktop(page: Page) {
    await page.goto('/login')
    await page.waitForSelector('.login-card', { timeout: 15_000 })
    await page.fill('input[placeholder="用户名"]', 'admin')
    await page.fill('input[placeholder="密码"]', 'admin123')
    await page.getByRole('button', { name: '登录', exact: true }).click()
    await page.waitForSelector('.task-layout, .task-index-panel', { timeout: 15_000 })
  }

  /**
   * 注入安卓壳伪 Capacitor：isAndroidCapacitor() 判定为安卓，BackNav 插件把返回回调
   * 挂到 __androidBackInvoke（模拟原生 backButton 事件）；启用 / 退后台 / 原生默认返回
   * 的调用分别记录到 __androidEnabled / __androidMinimize / __androidDefaultBack。
   */
  async function stubAndroidBackNav(page: Page) {
    await page.addInitScript(() => {
      const w = window as any
      const enabledCalls: boolean[] = []
      const minimizeCalls: number[] = []
      const defaultBackCalls: number[] = []
      w.__androidEnabled = enabledCalls
      w.__androidMinimize = minimizeCalls
      w.__androidDefaultBack = defaultBackCalls
      w.__androidBackInvoke = null
      let backHandler: (() => void) | null = null
      w.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          BackNav: {
            // 与壳内 JSExport 生成的真实形态一致：addListener **同步返回 { remove } 对象**（非 Promise）。
            // 曾因前端按 npm 版 @capacitor/core（返回 Promise）假设写 .then()，真机上监听静默注册失败。
            addListener: (_event: string, cb: () => void) => {
              backHandler = cb
              w.__androidBackInvoke = () => backHandler?.()
              return { remove: () => Promise.resolve(undefined) }
            },
            setEnabled: (data: { enabled: boolean }) => {
              enabledCalls.push(data.enabled)
              return Promise.resolve()
            },
            minimize: () => {
              minimizeCalls.push(1)
              return Promise.resolve()
            },
            defaultBack: () => {
              defaultBackCalls.push(1)
              return Promise.resolve()
            },
          },
        },
      }
    })
  }

  test('返回手势逐层回退面板：分组详情 → 工作区列表 → 收抽屉', async ({ page }) => {
    await page.setViewportSize({ width: 480, height: 900 })
    await stubAndroidBackNav(page)
    await loginDesktop(page)
    // 显式新建任务路由：不走 '/' 的自动恢复 + reveal，分组行稳定可点
    await page.goto('/?newTask=1')
    // 安卓壳挂载后注册 backButton 监听
    await page.waitForFunction(() => (window as any).__androidBackInvoke != null, undefined, { timeout: 15_000 })

    // 移动断点下抽屉默认收起；经 TopNav「左侧面板」展开
    const panel = page.locator('.task-index-panel')
    await expect(panel).toHaveClass(/collapsed/)
    await page.locator('[aria-label="左侧面板"]').click()
    await expect(panel).not.toHaveClass(/collapsed/)

    // 存在活跃会话时，展开抽屉会自动定位到其分组详情（既有 reveal 行为，即截图中的入口态）。
    // 首按返回手势应从分组详情回到工作区列表（本次核心诉求）。
    for (let i = 0; i < 2; i++) {
      if (!(await panel.evaluate((el) => el.classList.contains('is-detail')))) break
      await page.evaluate(() => (window as any).__androidBackInvoke())
      await expect(panel).not.toHaveClass(/is-detail/)
    }
    await expect(panel).not.toHaveClass(/collapsed/)

    // 显式进入 demo-project 分组详情 → 返回手势回到工作区列表，抽屉保持展开
    const groupHeader = page.locator('.session-group .group-header').filter({ hasText: 'demo-project' }).first()
    await expect(groupHeader).toBeVisible({ timeout: 10_000 })
    await groupHeader.scrollIntoViewIfNeeded()
    await groupHeader.click()
    await expect(panel).toHaveClass(/is-detail/)
    await page.evaluate(() => (window as any).__androidBackInvoke())
    await expect(panel).not.toHaveClass(/is-detail/)
    await expect(panel).not.toHaveClass(/collapsed/)

    // 已停在工作区列表 → 返回手势收起抽屉
    await page.evaluate(() => (window as any).__androidBackInvoke())
    await expect(panel).toHaveClass(/collapsed/)

    // 抽屉收起、停在会话页：返回手势退到后台（minimize），不动浏览器历史、URL 不变
    const urlBefore = page.url()
    await page.evaluate(() => (window as any).__androidBackInvoke())
    await expect.poll(() => page.evaluate(() => (window as any).__androidMinimize as number[])).toHaveLength(1)
    expect(page.url()).toBe(urlBefore)
    expect(await page.evaluate(() => (window as any).__androidDefaultBack as number[])).toHaveLength(0)

    // 启用旗子在监听就绪后置位
    expect(await page.evaluate(() => (window as any).__androidEnabled as boolean[])).toContain(true)
  })
})
