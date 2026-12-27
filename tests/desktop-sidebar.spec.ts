import { expect, test, type Page } from '@playwright/test'

const MAO_WORKSPACE = '/opt/mao-data/workspace/1/projects/Mao'

function session(partial: Record<string, unknown>) {
  return {
    agentId: 1,
    agentName: '梁子',
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase: 'COMPLETED',
    running: false,
    messageCount: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...partial,
  }
}

const maoSession = session({
  id: 11,
  title: '双层会话列表设计',
  summary: '只改左侧边栏，其他模块保持现状。',
  phase: 'RUNNING',
  running: true,
  projectKey: 'mao',
  workspace: MAO_WORKSPACE,
})

const signalSession = session({
  id: 21,
  agentId: 8,
  agentName: '信号哨兵',
  title: '监控上报延迟',
  summary: '帮我看一下监控告警为什么延迟了',
  source: 'signal',
  phase: 'WAITING_APPROVAL',
  pendingApprovalCount: 1,
  treePendingApprovalCount: 1,
})

const GROUPS = {
  groups: [
    {
      key: `CLOUD:${MAO_WORKSPACE}`,
      label: 'Mao',
      total: 1,
      hasMore: false,
      sessions: [maoSession],
    },
    {
      key: 'SIGNAL',
      label: '信号哨兵',
      total: 1,
      hasMore: false,
      sessions: [signalSession],
    },
  ],
}

async function mockSidebarApi(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-access-token')
    localStorage.setItem('aw-theme-mode', 'light')
    localStorage.setItem('aw-theme', 'light')
  })
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    const pathname = url.pathname
    let data: unknown = null
    if (pathname.endsWith('/users/me')) {
      data = { id: 1, username: 'admin', displayName: '梁' }
    } else if (pathname.endsWith('/auth/features')) {
      data = { feishuEnabled: false }
    } else if (pathname.endsWith('/sessions/groups')) {
      data = GROUPS
    } else if (pathname.endsWith('/sessions/focus')) {
      data = {
        active: [maoSession, signalSession],
        done: { items: [], total: 0, hasMore: false },
      }
    } else if (pathname.endsWith('/sessions') && url.searchParams.get('status') === 'ACTIVE') {
      data = [maoSession, signalSession]
    } else if (pathname.endsWith('/agents')) {
      data = [
        { id: 1, name: '梁子', enabled: true, executionMode: 'CLOUD', description: '' },
        { id: 8, name: '信号哨兵', enabled: true, executionMode: 'CLOUD', description: '' },
      ]
    } else if (pathname.endsWith('/models/default')) {
      data = { id: 1, name: 'Default Model' }
    } else if (/\/sessions\/\d+$/.test(pathname)) {
      const id = Number(pathname.split('/').pop())
      data = id === 21 ? signalSession : maoSession
    }
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, message: 'success', data }),
    })
  })
}

function rgb(hex: string) {
  const value = hex.replace('#', '')
  const r = parseInt(value.slice(0, 2), 16)
  const g = parseInt(value.slice(2, 4), 16)
  const b = parseInt(value.slice(4, 6), 16)
  return `rgb(${r}, ${g}, ${b})`
}

test.describe('左侧双层任务栏', () => {
  test('分组列表、推入会话层和聚焦模式与设计稿一致', async ({ page }) => {
    await mockSidebarApi(page)
    await page.goto('/')
    const panel = page.locator('.task-index-panel')
    await expect(panel).toBeVisible({ timeout: 20_000 })
    // 进入应用会打开最近会话，侧栏随之推进到该分组；退回后再测第一层。
    await expect(panel.locator('.sidebar-track')).toHaveClass(/is-detail/, { timeout: 15_000 })
    await panel.locator('.back-pill-btn').click()
    await expect(panel.locator('.sidebar-track')).not.toHaveClass(/is-detail/)
    await expect(panel.locator('.pane-title')).toHaveText('工作区')
    // 标准模式第一层 2 个分组 + 末尾「已归档」伪工作区入口
    await expect(panel.locator('.count-pill')).toHaveText('3')

    const mao = panel.locator('.pane-groups .group-item', { hasText: 'Mao' })
    const signal = panel.locator('.pane-groups .group-item', { hasText: '信号哨兵' })
    await expect(mao).toBeVisible()
    await expect(mao.locator('.row-sub')).toContainText('只改左侧边栏')
    await expect(mao.locator('.status-pill.running')).toHaveText('执行中')
    await expect(signal.locator('.status-pill.waiting')).toHaveText('待审批')
    await expect(panel.locator('.new-session-btn').first()).toContainText('新会话')

    const metrics = await panel.evaluate(el => {
      const title = el.querySelector('.pane-title') as HTMLElement
      const avatar = el.querySelector('.pane-groups .avatar') as HTMLElement
      const row = el.querySelector('.group-item') as HTMLElement
      const pill = el.querySelector('.status-pill.waiting') as HTMLElement
      const style = getComputedStyle(el)
      const titleStyle = getComputedStyle(title)
      const avatarStyle = getComputedStyle(avatar)
      const rowStyle = getComputedStyle(row)
      const pillStyle = getComputedStyle(pill)
      return {
        bg: style.backgroundColor,
        titleSize: titleStyle.fontSize,
        titleWeight: titleStyle.fontWeight,
        avatarWidth: avatarStyle.width,
        avatarRadius: avatarStyle.borderRadius,
        rowRadius: rowStyle.borderRadius,
        pillColor: pillStyle.color,
        pillRadius: pillStyle.borderRadius,
      }
    })
    expect(metrics.bg).toBe(rgb('f5f5f7'))
    expect(metrics.titleSize).toBe('17px')
    expect(Number(metrics.titleWeight)).toBeGreaterThanOrEqual(600)
    expect(metrics.avatarWidth).toBe('40px')
    expect(metrics.avatarRadius).toBe('11px')
    expect(metrics.rowRadius).toBe('10px')
    expect(metrics.pillColor).toBe(rgb('c27803'))
    expect(metrics.pillRadius).toBe('999px')

    const panelBox = await panel.boundingBox()
    expect(panelBox!.width).toBeGreaterThanOrEqual(300)
    expect(panelBox!.width).toBeLessThanOrEqual(360)

    await mao.click()
    await expect(panel.locator('.sidebar-track')).toHaveClass(/is-detail/)
    await expect(panel.locator('.back-pill-btn')).toBeVisible()
    await expect(panel.locator('.l2-title')).toHaveText('Mao')
    // 5998d536 起第二层标题下只显示会话数，渠道类型说明已移除
    await expect(panel.locator('.l2-meta')).toContainText('1 个会话')
    await expect(panel.locator('.l2-meta')).not.toContainText('云端项目')
    const detailRow = panel.locator('.pane-detail .session-item', { hasText: '双层会话列表设计' })
    await expect(detailRow).toBeVisible()
    await expect(detailRow.locator('.session-title')).toContainText('只改左侧边栏')
    await expect(detailRow.locator('.status-pill.running')).toHaveText('执行中')
    await expect(detailRow.locator('.row-sub')).toContainText('双层会话列表设计')

    await expect.poll(async () => {
      const currentPanel = await panel.boundingBox()
      const backBox = await panel.locator('.back-pill-btn').boundingBox()
      if (!currentPanel || !backBox) return false
      const inside = backBox.x >= currentPanel.x
        && backBox.x < currentPanel.x + 48
        && backBox.x + backBox.width < currentPanel.x + currentPanel.width
      return inside
    }).toBe(true)

    await panel.locator('.back-pill-btn').click()
    await expect(panel.locator('.sidebar-track')).not.toHaveClass(/is-detail/)
    await expect(mao).toBeVisible()

    await panel.locator('.mode-toggle-btn').click()
    await expect(panel.locator('.pane-title')).toHaveText('聚焦')
    await expect(panel.locator('.focus-banner')).toHaveCount(0)
    const focusBack = panel.locator('.pane-groups .back-pill-btn')
    await expect(focusBack).toContainText('返回')
    await expect(panel.locator('.pane-groups .cta-wrap .new-session-btn')).toBeVisible()
    await expect(panel.locator('.focus-group-label', { hasText: '需要你处理' })).toBeVisible()
    await expect(panel.locator('.focus-group-label', { hasText: '执行中' })).toBeVisible()
    await expect(panel.locator('.pane-groups .session-item', { hasText: '监控上报延迟' }).locator('.status-pill.waiting')).toBeVisible()
    await focusBack.click()
    await expect(panel.locator('.pane-title')).toHaveText('工作区')
  })

  test('暗色主题使用设计稿的侧栏底色和选中态', async ({ page }) => {
    await mockSidebarApi(page)
    await page.addInitScript(() => {
      localStorage.setItem('aw-theme-mode', 'dark')
      localStorage.setItem('aw-theme', 'dark')
    })
    await page.goto('/')
    const panel = page.locator('.task-index-panel')
    await expect(panel.locator('.group-item', { hasText: 'Mao' })).toBeVisible({ timeout: 20_000 })
    const colors = await panel.evaluate(el => {
      const row = el.querySelector('.group-item') as HTMLElement
      row.classList.add('is-active-group')
      return {
        bg: getComputedStyle(el).backgroundColor,
        selected: getComputedStyle(row).backgroundColor,
        ink: getComputedStyle(el.querySelector('.pane-title') as HTMLElement).color,
      }
    })
    expect(colors.bg).toBe(rgb('1c1c1f'))
    expect(colors.ink).toBe(rgb('f5f5f7'))
    expect(colors.selected).not.toBe(colors.bg)
  })
})
