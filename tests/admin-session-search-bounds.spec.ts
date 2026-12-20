import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import mysql, { type Connection, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise'
import { test, expect, type APIRequestContext } from '@playwright/test'

const API = 'http://localhost:9180/api/v1'
const DATE_FROM = '2026-08-01'
const DATE_TO = '2026-08-07'

interface ApiResult<T> {
  code: number
  message: string
  data: T
}

interface SearchGroup {
  sessionId: number
  hitCount: number
  hits: Array<{ messageId: number; snippet: string }>
}

interface SearchData {
  items: SearchGroup[]
  truncated: boolean
}

interface FilterData {
  items: Array<{ id: number; title: string }>
  matches: Record<string, { titleHit: boolean; snippet?: string }>
  partial: boolean
  scannedSessions: number
}

function readE2eEnv(): Record<string, string> {
  const text = readFileSync(resolve(__dirname, '../backend-ts/.env.e2e'), 'utf8')
  const env: Record<string, string> = {}
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line)
    if (match == null) continue
    env[match[1]!] = match[2]!.trim().replace(/^(['"])(.*)\1$/, '$2')
  }
  return env
}

function shanghaiTimestamp(secondsAgo: number): string {
  return new Date(Date.UTC(2026, 7, 7, 4, 0, 0) - secondsAgo * 1000)
    .toISOString().slice(0, 19).replace('T', ' ')
}

async function login(request: APIRequestContext, username: string, password: string): Promise<string> {
  const path = username === 'admin' ? '/auth/admin/login' : '/auth/login'
  const response = await request.post(`${API}${path}`, { data: { username, password } })
  expect(response.ok()).toBeTruthy()
  const body = await response.json() as ApiResult<{ accessToken: string }>
  expect(body.code).toBe(0)
  return body.data.accessToken
}

async function getJson<T>(
  request: APIRequestContext,
  token: string,
  path: string,
  params: Record<string, string> = {},
): Promise<ApiResult<T>> {
  const response = await request.get(`${API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    params,
  })
  return await response.json() as ApiResult<T>
}

function search(
  request: APIRequestContext,
  token: string,
  keyword: string,
  dateFrom = DATE_FROM,
  dateTo = DATE_TO,
): Promise<ApiResult<SearchData>> {
  return getJson<SearchData>(request, token, '/sessions/search', { keyword, dateFrom, dateTo })
}

/** 管理员改一项系统设置（阈值改完即生效的验证用）。 */
async function putSetting(request: APIRequestContext, adminToken: string, key: string, value: string): Promise<void> {
  const response = await request.put(`${API}/system-settings/${key}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: { value },
  })
  const body = await response.json() as ApiResult<unknown>
  expect(body.code, `${key}=${value}: ${body.message}`).toBe(0)
}

test('隔离库验证高频词不再截断、候选上限与阈值设置即时生效、USER-only、每会话 2 条示例与列表过滤', async ({ request }) => {
  test.setTimeout(60_000)
  const env = readE2eEnv()
  expect(env.MAO_TS_PORT).toBe('9180')
  expect(env.MYSQL_URL).toContain('/mao_e2e?')

  const jdbc = new URL(env.MYSQL_URL!.replace(/^jdbc:/, ''))
  let db: Connection | null = null
  let userId: number | null = null
  let adminToken: string | null = null
  const username = `search_bounds_${Date.now()}`
  const password = 'SearchBounds123!'

  try {
    db = await mysql.createConnection({
      host: jdbc.hostname,
      port: Number(jdbc.port || 3306),
      user: env.MYSQL_USERNAME,
      password: env.MYSQL_PASSWORD,
      database: jdbc.pathname.slice(1),
      timezone: '+08:00',
    })
    const [agents] = await db.execute<RowDataPacket[]>('SELECT id FROM agent WHERE deleted = 0 ORDER BY id LIMIT 1')
    expect(agents).toHaveLength(1)
    const agentId = Number(agents[0]!.id)

    adminToken = await login(request, 'admin', 'admin123')
    const created = await request.post(`${API}/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      data: { username, password, displayName: '搜索有界性验证', roleIds: [2], status: 1 },
    })
    expect(created.ok()).toBeTruthy()
    const createdBody = await created.json() as ApiResult<{ id: number }>
    expect(createdBody.code).toBe(0)
    userId = createdBody.data.id
    const token = await login(request, username, password)

    // 121 个会话（1 最近活跃、121 最久）：1..21 命中 result_kw，22..120 为噪声，121 命中 candidate_kw。
    // 所有消息都含 hot_kw：结果条数上限已取消，应全部返回。
    for (let index = 1; index <= 121; index++) {
      const at = shanghaiTimestamp(index)
      const [inserted] = await db.execute<ResultSetHeader>(
        `INSERT INTO session
           (user_id, agent_id, title, status, phase, execution_mode, created_at, last_activity_at)
         VALUES (?, ?, ?, 'ACTIVE', 'COMPLETED', 'CLOUD', ?, ?)`,
        [userId, agentId, `搜索有界性 ${index}`, at, at],
      )
      let content = 'hot_kw noise'
      if (index <= 21) content = 'hot_kw result_kw'
      if (index === 121) content = 'hot_kw candidate_kw'
      await db.execute(
        'INSERT INTO message (session_id, role, content, created_at) VALUES (?, ?, ?, ?)',
        [inserted.insertId, 'USER', content, at],
      )
      if (index === 1) {
        for (let hit = 1; hit <= 3; hit++) {
          await db.execute(
            'INSERT INTO message (session_id, role, content, created_at) VALUES (?, ?, ?, ?)',
            [inserted.insertId, 'USER', `hot_kw hit_kw 示例 ${hit}`, at],
          )
        }
        await db.execute(
          'INSERT INTO message (session_id, role, content, created_at) VALUES (?, ?, ?, ?)',
          [inserted.insertId, 'ASSISTANT', 'hot_kw role_kw 仅助手消息', at],
        )
      }
    }

    // 阈值接口：给客户端的两项按系统设置现值下发（隔离库为缺省值）
    const limits = await getJson<{ maxDays: number; scanSessions: number }>(request, token, '/sessions/search-limits')
    expect(limits.code, limits.message).toBe(0)
    expect(limits.data).toEqual({ maxDays: 90, scanSessions: 500 })

    const hot = await search(request, token, 'hot_kw')
    expect(hot.code, hot.message).toBe(0)
    expect(hot.data.items).toHaveLength(121)
    expect(hot.data.truncated).toBe(false)

    const resultKeyword = await search(request, token, 'result_kw')
    expect(resultKeyword.code).toBe(0)
    expect(resultKeyword.data.items).toHaveLength(21)
    expect(resultKeyword.data.truncated).toBe(false)

    // 121 在 500 个候选之内：单点命中可见，不标记截断
    const withinCandidates = await search(request, token, 'candidate_kw')
    expect(withinCandidates.code).toBe(0)
    expect(withinCandidates.data.items).toHaveLength(1)
    expect(withinCandidates.data.truncated).toBe(false)

    const assistantOnly = await search(request, token, 'role_kw')
    expect(assistantOnly.code).toBe(0)
    expect(assistantOnly.data).toEqual({ items: [], truncated: false })

    const perSession = await search(request, token, 'hit_kw')
    expect(perSession.code).toBe(0)
    expect(perSession.data.items).toHaveLength(1)
    expect(perSession.data.items[0]!.hitCount).toBe(2)
    expect(perSession.data.items[0]!.hits).toHaveLength(2)

    // V241 上限已放开到 90 天：8 天区间合法，须用 91 天区间才触发拒绝
    const withinCap = await search(request, token, 'hot_kw', DATE_FROM, '2026-08-08')
    expect(withinCap.code).toBe(0)
    const tooLong = await search(request, token, 'hot_kw', DATE_FROM, '2026-10-31')
    expect(tooLong.code).not.toBe(0)

    // ── 左侧任务列表过滤（技术方案 2026-12-20）：不需要日期，标题或用户消息正文命中即可 ──
    // 标题通道：字面量匹配标题 / 摘要，不限时间
    const filterTitle = await getJson<FilterData>(request, token, '/sessions/filter', { keyword: '搜索有界性 12' })
    expect(filterTitle.code, filterTitle.message).toBe(0)
    expect(filterTitle.data.items).toHaveLength(3)
    for (const item of filterTitle.data.items) {
      expect(filterTitle.data.matches[String(item.id)]).toEqual({ titleHit: true })
    }
    expect(filterTitle.data.partial).toBe(false)
    // 这批会话造在 8 月：不带 groupKey（全部工作区）时正文通道只看最近 maxDays（缺省 90）天内
    // 活跃的会话，没有候选可扫，覆盖数是 0——标题命中照常完整返回
    expect(filterTitle.data.scannedSessions).toBe(0)

    // 正文通道：标题不含关键词的会话凭消息正文命中，并带回一行摘要。
    // 用工作区范围验证（正文不限时间）：这批会话都是 CLOUD 且没有 workspace，归「临时工作区」分组
    const filterBody = await getJson<FilterData>(request, token, '/sessions/filter', {
      keyword: 'result_kw', groupKey: 'CLOUD:临时工作区',
    })
    expect(filterBody.code, filterBody.message).toBe(0)
    expect(filterBody.data.items).toHaveLength(21)
    expect(filterBody.data.partial).toBe(false)
    expect(filterBody.data.scannedSessions).toBe(121)
    const bodyMatch = filterBody.data.matches[String(filterBody.data.items[0]!.id)]!
    expect(bodyMatch.titleHit).toBe(false)
    expect(bodyMatch.snippet).toContain('result_kw')

    // 同一关键词换成全部工作区：8 月的会话在正文窗口之外，标题也不含关键词 → 空，且不是「没扫完」
    const filterStale = await getJson<FilterData>(request, token, '/sessions/filter', { keyword: 'result_kw' })
    expect(filterStale.code).toBe(0)
    expect(filterStale.data).toEqual({ items: [], matches: {}, partial: false, scannedSessions: 0 })

    // 补一条刚刚活跃的会话：全部工作区范围下窗口内的正文命中能搜到，窗口外的不搜
    const [freshInserted] = await db.execute<ResultSetHeader>(
      `INSERT INTO session
         (user_id, agent_id, title, status, phase, execution_mode, created_at, last_activity_at)
       VALUES (?, ?, '最近活跃的新任务', 'ACTIVE', 'COMPLETED', 'CLOUD', NOW(), NOW())`,
      [userId, agentId],
    )
    await db.execute(
      'INSERT INTO message (session_id, role, content, created_at) VALUES (?, ?, ?, NOW())',
      [freshInserted.insertId, 'USER', 'fresh_kw 只有这一条'],
    )
    const filterFresh = await getJson<FilterData>(request, token, '/sessions/filter', { keyword: 'fresh_kw' })
    expect(filterFresh.code, filterFresh.message).toBe(0)
    const freshId = String(freshInserted.insertId)
    expect(filterFresh.data.items.map((item) => String(item.id))).toEqual([freshId])
    expect(filterFresh.data.matches[freshId]!.titleHit).toBe(false)
    expect(filterFresh.data.matches[freshId]!.snippet).toContain('fresh_kw')
    expect(filterFresh.data.scannedSessions).toBe(1)
    expect(filterFresh.data.partial).toBe(false)

    // IM 入站消息落库带提示段落包装：命中摘要只显示用户正文，不带「【用户消息】 发送人：」
    const [wrappedInserted] = await db.execute<ResultSetHeader>(
      `INSERT INTO session
         (user_id, agent_id, title, status, phase, execution_mode, created_at, last_activity_at)
       VALUES (?, ?, '群聊里的登录问题', 'ACTIVE', 'COMPLETED', 'CLOUD', NOW(), NOW())`,
      [userId, agentId],
    )
    await db.execute(
      'INSERT INTO message (session_id, role, content, created_at) VALUES (?, ?, ?, NOW())',
      [wrappedInserted.insertId, 'USER', '【群内最近消息】\n张三：昨天也超时了\n\n【用户消息】\n李四：wrap_kw 登录回调偶尔超时'],
    )
    const filterWrapped = await getJson<FilterData>(request, token, '/sessions/filter', { keyword: 'wrap_kw' })
    expect(filterWrapped.code, filterWrapped.message).toBe(0)
    const wrappedId = String(wrappedInserted.insertId)
    expect(filterWrapped.data.items.map((item) => String(item.id))).toEqual([wrappedId])
    expect(filterWrapped.data.matches[wrappedId]).toEqual({ titleHit: false, snippet: 'wrap_kw 登录回调偶尔超时' })

    // ── 阈值是系统设置，改完即生效 ──
    // 正文扫描上限调到 100：第 101 个之后（含 121）的候选不再扫描，标记截断
    await putSetting(request, adminToken, 'session.searchScanSessions', '100')
    try {
      const limited = await getJson<{ maxDays: number; scanSessions: number }>(request, token, '/sessions/search-limits')
      expect(limited.data).toEqual({ maxDays: 90, scanSessions: 100 })

      const capped = await search(request, token, 'hot_kw')
      expect(capped.code).toBe(0)
      expect(capped.data.items).toHaveLength(100)
      expect(capped.data.truncated).toBe(true)

      const outsideCandidates = await search(request, token, 'candidate_kw')
      expect(outsideCandidates.code).toBe(0)
      expect(outsideCandidates.data).toEqual({ items: [], truncated: true })

      // 超出取值范围被拒绝，原值保持
      const rejected = await request.put(`${API}/system-settings/session.searchScanSessions`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        data: { value: '0' },
      })
      expect((await rejected.json() as ApiResult<unknown>).code).not.toBe(0)
      const afterReject = await getJson<{ scanSessions: number }>(request, token, '/sessions/search-limits')
      expect(afterReject.data.scanSessions).toBe(100)
    } finally {
      await putSetting(request, adminToken, 'session.searchScanSessions', '500')
    }

    const missingDates = await request.get(`${API}/admin/sessions`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      params: { keyword: 'hot_kw' },
    })
    const missingDatesBody = await missingDates.json() as ApiResult<unknown>
    expect(missingDatesBody.code).not.toBe(0)
  } finally {
    // 阈值改动即使中途断言失败也要还原，不污染后续用例
    if (adminToken != null) {
      await request.put(`${API}/system-settings/session.searchScanSessions`, {
        headers: { Authorization: `Bearer ${adminToken}` },
        data: { value: '500' },
      }).catch(() => {})
    }
    if (db != null) {
      try {
        if (userId != null) {
          await db.execute('DELETE m FROM message m JOIN session s ON s.id = m.session_id WHERE s.user_id = ?', [userId])
          await db.execute('DELETE FROM session WHERE user_id = ?', [userId])
          await db.execute('DELETE FROM user_role WHERE user_id = ?', [userId])
          await db.execute('DELETE FROM user WHERE id = ?', [userId])
        }
      } finally {
        await db.end()
      }
    }
  }
})
