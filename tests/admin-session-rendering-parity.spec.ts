import { test, expect, type Page } from '@playwright/test'

const iso = (second: number) => `2026-12-02T10:00:${String(second).padStart(2, '0')}+08:00`

const session = {
  id: 7,
  title: '执行过程对齐测试',
  userName: '测试用户',
  agentName: '测试 Agent',
  modelName: '测试模型',
  phase: 'COMPLETED',
  executionMode: 'CLOUD',
  source: 'web',
  sessionType: 'NORMAL',
  parentSessionId: null,
  summary: '这是会话摘要',
  createdAt: iso(0),
  lastActivityAt: iso(2),
  updatedAt: iso(2),
}

const messages = [
  { id: 1, role: 'user', content: '检查一下构建', createdAt: iso(0) },
  {
    id: 2,
    role: 'assistant',
    content: null,
    toolCalls: [{
      id: 'tc-shell',
      function: { name: 'shell', arguments: JSON.stringify({ command: 'echo hi' }) },
    }],
    createdAt: iso(0),
    updatedAt: iso(1),
  },
  {
    id: 3,
    role: 'tool',
    toolCallId: 'tc-shell',
    content: JSON.stringify({ exit_code: 0, output: 'hi' }),
    metadata: JSON.stringify({
      approvalMark: { mode: 'llm', approved: true, reason: '只读命令' },
      resultTruncated: true,
    }),
    createdAt: iso(1),
  },
  { id: 4, role: 'assistant', content: '构建检查完成。', createdAt: iso(2), updatedAt: iso(2) },
]

async function setup(page: Page): Promise<void> {
  await page.route('**/api/v1/**', async route => {
    const path = new URL(route.request().url()).pathname
    let data: unknown = []
    if (path.endsWith('/auth/admin/login') || path.endsWith('/auth/login')) {
      data = { accessToken: 'test-token', refreshToken: 'test-refresh' }
    } else if (path.endsWith('/users/me')) {
      data = { id: 1, username: 'admin', isAdmin: true, permissions: ['analytics:read', 'session:read', 'user:read', 'agent:read'] }
    } else if (path.endsWith('/admin/sessions/7/messages')) {
      data = {
        messages,
        hasMore: false,
        nextBeforeMessageId: null,
        progressNotes: [{ id: 10, text: '正在检查构建产物。', round: 1, anchorMsgId: 2, createdAt: iso(1) }],
        compactionEvents: [{
          id: 11,
          triggerMode: 'mid_loop',
          prevBoundaryMsgId: 1,
          boundaryMsgId: 2,
          compactedMessageCount: 3,
          promptTokens: 1000,
          cachedTokens: 200,
          completionTokens: 100,
          summaryTokens: 80,
          savedTokens: 720,
          durationMs: 500,
          compactModel: '测试模型',
          createdAt: iso(1),
        }],
      }
    } else if (path.endsWith('/admin/sessions/7/todos')) {
      data = [
        { id: 1, content: '运行构建', status: 'completed' },
        { id: 2, content: '检查产物', status: 'in_progress' },
      ]
    } else if (path.endsWith('/admin/sessions/7/side-tasks')) {
      data = [{ id: 8, title: '并行检查文档', phase: 'RUNNING', parentSessionId: 7 }]
    } else if (path.endsWith('/admin/sessions/7/subagents')) {
      data = [{ id: 9, title: '后台代码审查', phase: 'COMPLETED', agentType: 'reviewer' }]
    } else if (path.endsWith('/admin/sessions/7')) {
      data = session
    } else if (path.endsWith('/admin/sessions')) {
      data = { records: [session], total: 1 }
    }
    await route.fulfill({ json: { code: 0, message: 'ok', data } })
  })
  await page.goto('/admin/login')
  await page.fill('input[placeholder="用户名"]', 'admin')
  await page.fill('input[placeholder="密码"]', 'admin123')
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.waitForURL(/\/admin\/analytics/)
  await page.goto('/admin/sessions/7')
  await expect(page.locator('.message-group')).toHaveCount(1)
}

test('管理后台会话详情对齐客户端执行过程', async ({ page }) => {
  await setup(page)

  await expect(page.locator('.info-card')).toContainText('这是会话摘要')
  const meta = page.locator('.execution-meta-card')
  await expect(meta).toContainText('任务清单')
  await expect(meta).toContainText('1/2 已完成')
  await expect(meta).toContainText('并行检查文档')
  await expect(meta).toContainText('后台代码审查')

  const steps = page.locator('.steps-summary')
  await expect(steps).toContainText('已执行 1 个步骤')
  await expect(steps).toContainText('任务耗时 2秒')
  await expect(page.locator('.compaction-marker')).toHaveCount(1)
  await expect(page.locator('.progress-note-line')).toHaveCount(0)

  await steps.click()
  await expect(page.locator('.progress-note-line')).toContainText('正在检查构建产物。')
  await expect(page.locator('.compaction-marker')).toHaveCount(1)

  // 单工具组直接展示卡片：一次点击即可看到 shell 富视图。
  await page.locator('.tool-call-card .tool-header').click()
  await expect(page.locator('.tool-shell')).toContainText('echo hi')
  await expect(page.locator('.tool-shell')).toContainText('hi')
  await expect(page.locator('.approval-badge')).toHaveAttribute('aria-label', 'AI 已批准')
  await expect(page.locator('.truncated-badge')).toHaveAttribute('aria-label', '输出已截断')
})
