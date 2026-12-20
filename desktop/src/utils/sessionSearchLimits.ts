import { fetchSessionSearchLimits, type SessionSearchLimits } from '../api'

/** 与服务端缺省值一致：阈值接口不可用（旧后端 / 断网）时按它提示，不阻塞搜索。 */
export const DEFAULT_SESSION_SEARCH_LIMITS: SessionSearchLimits = { maxDays: 90, scanSessions: 500 }

const CACHE_TTL_MS = 60_000

let cached: SessionSearchLimits | null = null
let cachedAt = 0
let inflight: Promise<SessionSearchLimits> | null = null

/**
 * 会话搜索阈值（系统设置，管理员可改）：搜索时现读，这里只做 60 秒缓存，
 * 同一轮搜索 / 同一面板内的多次取用不重复请求。
 */
export async function getSessionSearchLimits(): Promise<SessionSearchLimits> {
  if (cached && Date.now() - cachedAt < CACHE_TTL_MS) return cached
  if (inflight) return inflight
  // 取数放进 promise 链：接口层同步抛错（如测试里的模块 mock 缺导出）也走回落，不冒泡成未处理异常
  inflight = Promise.resolve()
    .then(() => fetchSessionSearchLimits())
    .then((data) => {
      cached = normalizeLimits(data)
      cachedAt = Date.now()
      return cached
    })
    .catch(() => cached ?? DEFAULT_SESSION_SEARCH_LIMITS)
    .finally(() => { inflight = null })
  return inflight
}

/** 换号 / 退出登录后不同用户可能连到不同站点：清掉缓存下次重新取。 */
export function resetSessionSearchLimitsCache(): void {
  cached = null
  cachedAt = 0
}

function normalizeLimits(data: Partial<SessionSearchLimits> | null | undefined): SessionSearchLimits {
  return {
    maxDays: positiveInt(data?.maxDays) ?? DEFAULT_SESSION_SEARCH_LIMITS.maxDays,
    scanSessions: positiveInt(data?.scanSessions) ?? DEFAULT_SESSION_SEARCH_LIMITS.scanSessions,
  }
}

function positiveInt(value: unknown): number | null {
  const num = Number(value)
  return Number.isInteger(num) && num > 0 ? num : null
}
