import { test, expect, type Page } from '@playwright/test'

/**
 * 多选批量归档，以及 IM 入站消息的展示口径（技术方案 2026-10-26-session-list-navigation）：
 * 标题过滤、「只看回复」、轮次目录三个入口已先后移除，本文件覆盖保留的批量归档
 * 与群聊消息包装段的剥离（气泡里不出现【用户消息】/发送者前缀）。
 *
 * 全部接口页面级 mock（desktop-visual project），不连隔离后端：只校验交互闭环，
 * 服务端口径（ARCHIVED 过滤、排序）由 backend-ts 单测覆盖。
 * 与 desktop.spec.ts 的 mockLoggedInDesktopApi 不共享：那里的 /sessions/groups 固定返空，
 * 扩它会影响既有搜索/定位用例；本文件自给自足，且批量归档全程 mock，不写种子库。
 */

const SESSION_ID = '101'

interface SessionFixture {
  id: number
  title: string
  summary: string
  agentId: number
  agentName: string
  executionMode: string
  status: string
  phase: string
  messageCount: number
  elapsedMs: number
  running: boolean
  workspace: string
  projectKey: string
  createdAt: string
  updatedAt: string
}

function sessionFixture(id: string, title: string, phase = 'COMPLETED'): SessionFixture {
  return {
    id: Number(id),
    title,
    summary: title,
    agentId: 1,
    agentName: '默认 Agent',
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase,
    messageCount: 4,
    elapsedMs: 0,
    running: phase === 'RUNNING',
    workspace: '',
    projectKey: '',
    createdAt: '2026-10-20T10:00:00',
    updatedAt: '2026-10-20T10:00:00',
  }
}

/** 标准模式三条会话：两条已完成（可批量归档）、一条运行中（必须被跳过）。 */
const STANDARD_SESSIONS: SessionFixture[] = [
  sessionFixture('101', '重构登录流程'),
  sessionFixture('102', '修复登录 500 报错'),
  sessionFixture('103', '跑批回归验证', 'RUNNING'),
]

/** 三段历史：轮1 带工具步骤、轮2 回复内嵌工具、轮3 纯文字。轮2 是飞书群聊入站的包装段形态。 */
function chatMessages(): Array<Record<string, unknown>> {
  return [
    { id: 1, role: 'user', content: '帮我重构登录流程', createdAt: '2026-10-20T10:00:00' },
    { id: 2, role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'read_file', input: { path: 'login.ts' }, status: 'success' }], createdAt: '2026-10-20T10:00:05' },
    { id: 3, role: 'tool', toolCallId: 'tc1', content: 'const login = () => {}', createdAt: '2026-10-20T10:00:06' },
    { id: 4, role: 'assistant', content: '第一轮完成：已读取登录模块', createdAt: '2026-10-20T10:00:10' },
    { id: 5, role: 'user', content: '【群内最近消息】\n[10:00] 张三：讨论1\n\n【用户消息】\n杨佳毅：把单元测试也补上', createdAt: '2026-10-20T10:01:00' },
    { id: 6, role: 'assistant', content: '第二轮完成：测试已补齐', toolCalls: [{ id: 'tc2', name: 'run_tests', input: {}, status: 'success' }], createdAt: '2026-10-20T10:01:10' },
    { id: 7, role: 'user', content: '跑一下全量回归', createdAt: '2026-10-20T10:02:00' },
    { id: 8, role: 'assistant', content: '第三轮完成：回归全部通过', createdAt: '2026-10-20T10:02:10' },
  ]
}

interface MockOptions {
  /** 已归档会话 id 集合：PUT /archive 写入，/sessions/groups?status=ARCHIVED 读出 */
  archived?: Set<string>
}

async function mockApi(page: Page, options: MockOptions = {}) {
  const { archived } = options
  await page.addInitScript(() => {
    localStorage.setItem('token', 'test-access-token')
  })
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    const params = url.searchParams
    const method = route.request().method()
    const fulfill = (data: unknown) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, message: 'success', data }),
    })

    if (path.endsWith('/auth/features')) return fulfill({ feishuEnabled: false })
    if (path.endsWith('/users/me')) return fulfill({ id: 1, username: 'admin', displayName: 'Admin' })
    if (path === '/api/v1/sessions/groups') {
      // 服务端口径模拟：status=ARCHIVED 只回归档桶
      if (params.get('status') === 'ARCHIVED') {
        const sessions = STANDARD_SESSIONS.filter(s => archived?.has(String(s.id)))
        return fulfill(sessions.length > 0
          ? { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: sessions.length, hasMore: false, sessions }] }
          : { groups: [] })
      }
      return fulfill({ groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: STANDARD_SESSIONS.length, hasMore: false, sessions: STANDARD_SESSIONS }] })
    }
    const archiveMatch = path.match(/^\/api\/v1\/sessions\/(\d+)\/archive$/)
    if (archiveMatch && method === 'PUT') {
      archived?.add(archiveMatch[1])
      return fulfill(null)
    }
    if (path === '/api/v1/sessions') return fulfill([])
    if (path === '/api/v1/sessions/search') return fulfill({ items: [], truncated: false })
    if (path === '/api/v1/models/default') return fulfill({ id: 1, name: 'Default Model' })
    if (path === '/api/v1/agents') return fulfill([])
    if (path === `/api/v1/sessions/${SESSION_ID}`) return fulfill(sessionFixture(SESSION_ID, '重构登录流程'))
    if (path === `/api/v1/sessions/${SESSION_ID}/messages`) {
      return fulfill({ messages: chatMessages(), hasMore: false, nextBeforeMessageId: null, compactionEvents: [] })
    }
    if (path === `/api/v1/sessions/${SESSION_ID}/todos`) return fulfill([])
    if (path.endsWith('/side-tasks') || path.endsWith('/subagents')) return fulfill([])
    return fulfill(null)
  })
}

async function openTaskPanel(page: Page) {
  await page.goto('/')
  await expect(page.locator('.task-index-panel')).toBeVisible({ timeout: 15_000 })
  // '/' 会自动恢复最近会话（resolveInitialRoute → navigateToLatestSession）并推开其所在分组的二级页
  await expect(page.locator('.pane-detail .session-item')).toHaveCount(3, { timeout: 15_000 })
  // 恢复流程还会 revealActiveSession（滚动定位 + 关闭已打开的浮层）。等活跃行落定再交互，
  // 否则右键菜单会被随后这次 reveal 关掉（表现为「菜单一闪而过」）。
  await expect(page.locator('.pane-detail .session-item.active')).toHaveCount(1, { timeout: 15_000 })
}

/**
 * 进入工作区分组二级页（多选归档的右键入口只在这里出现）。
 * 先回第一层再点分组头：直接依赖自动恢复落到的二级页会踩到「reveal 关掉刚打开的菜单」的时序。
 */
async function openWorkspaceGroupDetail(page: Page) {
  await page.locator('.pane-header--detail .back-pill-btn').click()
  await page.locator('.session-group .group-header', { hasText: '临时工作区' }).first().click()
  await expect(page.locator('.pane-detail .session-item')).toHaveCount(3)
}

async function openChatPanel(page: Page) {
  await page.goto(`/tasks/${SESSION_ID}`)
  // 直达会话页先等应用壳挂载：会话数据未就绪时路由守卫可能把地址改回 '/'，
  // .chat-panel 就再也不会出现（2026-12-22 全量回归出现过一次，重试即过）。壳就绪后
  // 若地址已被改走，再直达一次；两次都失败才是真问题。
  await expect(page.locator('.top-nav')).toBeVisible({ timeout: 20_000 })
  if (!/\/tasks\/\d+/.test(page.url())) await page.goto(`/tasks/${SESSION_ID}`)
  await expect(page.locator('.chat-panel')).toBeVisible({ timeout: 20_000 })
}

test.describe('Desktop - 多选批量归档', () => {
  test('运行中任务自动跳过，成功者迁入已归档区', async ({ page }) => {
    const archived = new Set<string>()
    await mockApi(page, { archived })
    await openTaskPanel(page)

    // 先回第一层进入「已归档」伪工作区（懒加载置 archivedLoaded；归档完成后 store 会静默刷新归档桶）
    await page.locator('.pane-header--detail .back-pill-btn').click()
    await page.locator('.session-group--archive-entry .archive-entry-row').click()
    await expect(page.locator('.pane-detail .session-item')).toHaveCount(0)
    await page.locator('.pane-header--detail .back-pill-btn').click()

    // 重新进入分组二级页做批量归档
    await page.locator('.session-group .group-header', { hasText: '临时工作区' }).first().click()
    await expect(page.locator('.pane-detail .session-item')).toHaveCount(3)

    await page.locator('.pane-detail .session-item', { hasText: '重构登录流程' }).click({ button: 'right' })
    await page.locator('.task-context-menu .context-menu-item', { hasText: '多选归档' }).click()
    await expect(page.locator('.select-action-bar')).toBeVisible()

    // 运行中的会话复选框禁用（与 archiveSessions 的 targets 过滤同口径）
    const runningRow = page.locator('.pane-detail .session-item', { hasText: '跑批回归验证' })
    await expect(runningRow.locator('.session-select-checkbox')).toBeDisabled()
    // 点行也不会选中它
    await runningRow.click()
    await expect(page.locator('.select-count')).toHaveText('已选 0 项')

    // 勾选两条已完成
    await page.locator('.pane-detail .session-item', { hasText: '重构登录流程' }).click()
    await page.locator('.pane-detail .session-item', { hasText: '修复登录 500 报错' }).click()
    await expect(page.locator('.select-count')).toHaveText('已选 2 项')

    await page.locator('.select-archive-btn').click()
    const box = page.locator('.el-message-box')
    await expect(box).toBeVisible()
    await expect(box).toContainText('运行中的任务将自动跳过')
    // 按按钮文案点，不依赖按钮 DOM 顺序；scope 到弹窗，避免误点操作条上同名按钮
    await box.getByRole('button', { name: '归档' }).click()

    // 两条成功入库
    await expect(page.locator('.el-message__content')).toHaveText('已归档 2 个')
    await expect(page.locator('.select-action-bar')).toHaveCount(0)

    // 归档含当前活跃会话（101）：reveal 自动进入「已归档」伪工作区第二层并滚到该行
    await expect(page.locator('.pane-detail .session-item').filter({ hasText: '重构登录流程' })).toHaveCount(1, { timeout: 10_000 })
    await expect(page.locator('.pane-detail .session-item').filter({ hasText: '修复登录 500 报错' })).toHaveCount(1)

    // 运行中原位保留：回第一层后重新进入分组二级页校验
    await page.locator('.pane-header--detail .back-pill-btn').click()
    await page.locator('.session-group .group-header', { hasText: '临时工作区' }).first().click()
    await expect(page.locator('.pane-detail .session-item')).toHaveCount(1)
    await expect(page.locator('.pane-detail .session-item')).toContainText('跑批回归验证')
  })

  test('取消确认框不发起任何归档请求', async ({ page }) => {
    const archived = new Set<string>()
    await mockApi(page, { archived })
    await openTaskPanel(page)
    // 多选归档入口只在工作区会话列表（未聚焦）提供，且要避开恢复流程的 reveal 时序
    await openWorkspaceGroupDetail(page)

    await page.locator('.pane-detail .session-item', { hasText: '重构登录流程' }).click({ button: 'right' })
    await page.locator('.task-context-menu .context-menu-item', { hasText: '多选归档' }).click()
    await page.locator('.pane-detail .session-item', { hasText: '重构登录流程' }).click()
    await page.locator('.select-archive-btn').click()
    // 点「取消」：不发起任何归档请求，选择态保留
    await page.locator('.el-message-box').getByRole('button', { name: '取消' }).click()
    await expect(page.locator('.el-message-box')).toHaveCount(0)
    await expect(page.locator('.pane-detail .session-item')).toHaveCount(3)
    await expect(page.locator('.select-action-bar')).toBeVisible()
    expect(archived.size).toBe(0)
  })
})

test.describe('Desktop - IM 入站消息的展示口径', () => {
  test('群聊包装段不显示在用户气泡里，只显示用户正文', async ({ page }) => {
    await mockApi(page)
    await openChatPanel(page)

    const wrappedBubble = page.locator('.message-bubble.user', { hasText: '把单元测试也补上' })
    await expect(wrappedBubble).toHaveCount(1)
    await expect(wrappedBubble).not.toContainText('【用户消息】')
    await expect(wrappedBubble).not.toContainText('【群内最近消息】')
    await expect(wrappedBubble).not.toContainText('杨佳毅：')
  })

  test('带群上下文的用户消息在气泡上方出现「群内消息」折叠入口（技术方案 2026-12-17）', async ({ page }) => {
    await mockApi(page)
    await openChatPanel(page)

    const wrappedBubble = page.locator('.message-bubble.user', { hasText: '把单元测试也补上' })
    await expect(wrappedBubble).toHaveCount(1)
    // 折叠入口存在且默认收起（该 mock 正文有实质内容，不满足裸 @ 展开条件）
    const toggle = wrappedBubble.locator('.im-context-toggle')
    await expect(toggle).toBeVisible()
    await expect(toggle).toContainText('群内消息')
    await expect(toggle).toContainText('展开')
    // 点击展开后内容为 mock 里的群上下文原文，气泡正文仍不含包装段
    await toggle.click()
    await expect(wrappedBubble.locator('.im-context-panel')).toContainText('讨论1')
    await expect(wrappedBubble).not.toContainText('【群内最近消息】')
  })
})
