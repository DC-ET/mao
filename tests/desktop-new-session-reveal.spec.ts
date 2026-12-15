import { test, expect, type Page } from '@playwright/test'

/**
 * 回归：发送新会话首条消息后，左侧分组详情（第二层）应回到顶部露出新会话行。
 *
 * 根因（2026-12-04）：POST /v1/sessions 的响应 VO 曾缺 createdAt/updatedAt（DB 默认值
 * 不回读），桌面端把无时间戳的实体写入列表后，组内排序（updatedAt DESC）按 0 值沉底，
 * 「定位当前会话」的居中滚动把视口拉到列表中下部——用户看到新会话后列表跳到中间段。
 * 修复：后端 createSession 回填内存对象时间戳 + 桌面端 store 创建时兜底，两端任一生效
 * 本用例都能过；跑真后端（desktop project）以同时守住两端。
 *
 * 连隔离后端 :9180 真实登录与建会话。种子会话在 mao_e2e 留存（仅运行库，不触生产）：
 * 分组里不足 40 条时补种，之后复用存量。
 */

const API = 'http://localhost:9180/api/v1'
const SEED_COUNT = 40
const SEED_TITLE = 'E2E 新会话回顶种子'

async function login(page: Page) {
  await page.goto('/login')
  await page.fill('input[placeholder="用户名"]', 'admin')
  await page.fill('input[placeholder="密码"]', 'admin123')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForSelector('.task-layout, .task-index-panel', { timeout: 15_000 })
}

// 部分 E2E 根目录含 /feishu-chat/，每个自动目录会被单独分组，且多个组显示同名。
// 复用首条种子的真实目录，用种子 ID 进入详情，不依赖最近会话或同名分组的顺序。
async function seedSessions(page: Page, token: string, agentId: string) {
  const headers = { Authorization: `Bearer ${token}` }
  const { data: sessions } = await (await page.request.get(`${API}/sessions?status=ACTIVE`, { headers })).json()
  let seed = sessions.find((s: { title: string }) => s.title === SEED_TITLE)
  const existing = seed ? sessions.filter((s: { workspace: string }) => s.workspace === seed.workspace).length : 0
  for (let i = existing; i < SEED_COUNT; i++) {
    const res = await page.request.post(`${API}/sessions`, {
      headers,
      data: { agentId, executionMode: 'CLOUD', workspace: seed?.workspace, title: SEED_TITLE, source: 'desktop' },
    })
    const body = await res.json()
    expect(body?.data?.id, '种子会话创建成功').toBeTruthy()
    seed ??= body.data
  }
  return seed
}

test('发送新会话首条消息后左侧分组详情列表回到顶部', async ({ page }) => {
  await login(page)
  const token = await page.evaluate(() => localStorage.getItem('token'))
  expect(token).toBeTruthy()

  const agents = await (await page.request.get(`${API}/agents?scope=client`, {
    headers: { Authorization: `Bearer ${token}` },
  })).json()
  const agentId = String(agents?.data?.[0]?.id ?? 1)

  const seed = await seedSessions(page, token, agentId)
  await page.goto(`/tasks/${seed.id}`)
  await expect(page.locator('.task-index-panel')).toBeVisible({ timeout: 15_000 })
  const groupLabel = page.locator('.group-header.is-active-group .group-label')
  await expect(groupLabel).toHaveText(/\S/)
  const expectedTitle = /\/(feishu|dingtalk)-chat\//.test(seed.workspace) ? await groupLabel.innerText() : '临时工作区'
  await expect(page.locator('.l2-title')).toHaveText(expectedTitle, { timeout: 10_000 })
  const scroller = page.locator('.pane-detail .pane-list')
  const rows = scroller.locator('[data-session-id]')
  await expect(scroller.locator(`[data-session-id="${seed.id}"].active`)).toContainText(SEED_TITLE)
  await expect(rows.first()).toBeVisible({ timeout: 10_000 })

  // 真实分组是分页加载：滚到底触发 loadMore，直到行数稳定（全部加载完）
  let initialCount = 0
  for (let i = 0; i < 40; i++) {
    const count = await rows.count()
    if (count === initialCount && count > 0 && i > 0) break
    initialCount = count
    await scroller.evaluate(el => { el.scrollTop = el.scrollHeight })
    await page.waitForTimeout(400)
  }
  expect(initialCount).toBeGreaterThanOrEqual(SEED_COUNT, '分组会话应全部加载，足以形成可滚动列表')

  // 把第二层列表滚到中部，模拟用户正在翻历史
  const box = await scroller.boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let i = 0; i < 8; i++) await page.mouse.wheel(0, 400)
  await expect.poll(async () => scroller.evaluate(el => el.scrollTop), { timeout: 5_000 }).toBeGreaterThan(200)

  // 新会话 → 发送首条消息
  await page.locator('.new-session-btn.new-chat-btn.group-add-btn').click()
  const editor = page.locator('.chat-input-card .rich-editor').first()
  await expect(editor).toBeVisible({ timeout: 10_000 })
  await editor.click()
  await page.keyboard.type('你好吗')
  // 用发送按钮而不是 Enter：Enter 发送在全新种子库上偶发静默不触发（预存问题，与本用例
  // 验证的 reveal 行为无关），按钮与 Enter 走同一 handleSend，能达到相同的「首条消息已发送」状态
  const created = page.waitForResponse(res => res.url() === `${API}/sessions` && res.request().method() === 'POST')
  await page.locator('.chat-input-card .send-btn.active').click()
  const newId = (await (await created).json()).data.id

  // 会话创建后列表行数 +1，并核对首行就是本次创建的会话。
  await expect(rows).toHaveCount(initialCount + 1, { timeout: 15_000 })
  await expect(rows.first()).toHaveAttribute('data-session-id', String(newId))

  // 给 reveal / 定位链路留出稳定窗口
  await page.waitForTimeout(1500)

  const state = await page.evaluate(() => {
    const list = [...document.querySelectorAll('.pane-list.panel-content')]
      .find(el => el.querySelector('[data-session-id]')) as HTMLElement | null
    const row = list?.querySelector('[data-session-id]') as HTMLElement | null
    const rowRect = row?.getBoundingClientRect()
    const listRect = list?.getBoundingClientRect()
    return {
      scrollTop: list?.scrollTop ?? -1,
      rowTop: rowRect?.top ?? -1,
      listTop: listRect?.top ?? -1,
      listBottom: listRect?.bottom ?? -1,
    }
  })

  const rowVisible = state.rowTop >= state.listTop && state.rowTop < state.listBottom
  // 用户预期：列表回顶、新会话行在首行且可见
  expect(state.scrollTop, '列表应回到顶部').toBe(0)
  expect(rowVisible, '新会话行应在可视区域内').toBe(true)
})
