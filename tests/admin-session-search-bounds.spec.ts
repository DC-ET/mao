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

async function search(
  request: APIRequestContext,
  token: string,
  keyword: string,
  dateFrom = DATE_FROM,
  dateTo = DATE_TO,
): Promise<ApiResult<SearchData>> {
  const response = await request.get(`${API}/sessions/search`, {
    headers: { Authorization: `Bearer ${token}` },
    params: { keyword, dateFrom, dateTo },
  })
  return await response.json() as ApiResult<SearchData>
}

test('隔离库验证高频词、100 候选上限、USER-only 与每会话 2 条示例', async ({ request }) => {
  test.setTimeout(60_000)
  const env = readE2eEnv()
  expect(env.MAO_TS_PORT).toBe('9180')
  expect(env.MYSQL_URL).toContain('/mao_e2e?')

  const jdbc = new URL(env.MYSQL_URL!.replace(/^jdbc:/, ''))
  let db: Connection | null = null
  let userId: number | null = null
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

    const adminToken = await login(request, 'admin', 'admin123')
    const created = await request.post(`${API}/users`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      data: { username, password, displayName: '搜索有界性验证', roleIds: [2], status: 1 },
    })
    expect(created.ok()).toBeTruthy()
    const createdBody = await created.json() as ApiResult<{ id: number }>
    expect(createdBody.code).toBe(0)
    userId = createdBody.data.id
    const token = await login(request, username, password)

    // 121 个会话：1..21 命中 result_kw，22..120 为噪声，121 命中 candidate_kw。
    // 所有消息都含 hot_kw，用于验证高频词仍只返回 20 个会话。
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

    const hot = await search(request, token, 'hot_kw')
    expect(hot.code, hot.message).toBe(0)
    expect(hot.data.items).toHaveLength(20)
    expect(hot.data.truncated).toBe(true)

    const resultKeyword = await search(request, token, 'result_kw')
    expect(resultKeyword.code).toBe(0)
    expect(resultKeyword.data.items).toHaveLength(20)
    expect(resultKeyword.data.truncated).toBe(true)

    // 第 101 个候选之外的单点命中不可见，但候选上限本身仍标记截断。
    const outsideCandidates = await search(request, token, 'candidate_kw')
    expect(outsideCandidates.code).toBe(0)
    expect(outsideCandidates.data).toEqual({ items: [], truncated: true })

    const assistantOnly = await search(request, token, 'role_kw')
    expect(assistantOnly.code).toBe(0)
    expect(assistantOnly.data.items).toEqual([])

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

    const missingDates = await request.get(`${API}/admin/sessions`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      params: { keyword: 'hot_kw' },
    })
    const missingDatesBody = await missingDates.json() as ApiResult<unknown>
    expect(missingDatesBody.code).not.toBe(0)
  } finally {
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
