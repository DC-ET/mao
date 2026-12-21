import { refreshAccessToken } from './token-refresh'
import { getToken } from './auth-storage'
import { isTokenExpiring } from './token-expiry'
import { apiBaseUrl } from './api-base'

/** skill_sync_done 的统一载荷（发送 / 排队 / 重连重放共用）。 */
export interface SkillSyncDonePayload {
  sessionId: number
  success: boolean
  error?: string
  syncId?: string | null
  /** 执行端实际技能目录（主进程给的 `~` 展示路径）：服务端据此拼提示词 SKILL.md 路径。 */
  localSkillsDir?: string | null
  /** 客户端整轮耗时（收到 required → 回报完成）：服务端打点定位慢在哪端。 */
  durationMs?: number | null
  /** 失败阶段（download / extract / report）；成功为 null。 */
  stage?: string | null
}

/** 主进程 skill-sync IPC 的结构化返回（失败至少带 HTTP 状态码与失败阶段）。 */
export interface SkillSyncIpcResult {
  sessionId: number
  success: boolean
  status?: number | null
  stage?: string | null
  downloadMs?: number
  extractMs?: number
  durationMs?: number
  error?: string
  localSkillsDir?: string | null
}

/** 登录过期等可读失败文案：不再把原始 401 JSON 塞进会话失败原因。 */
export const SKILL_SYNC_AUTH_EXPIRED_ERROR = '登录已过期，请重新登录后重试'

export interface SkillSyncRunnerDeps {
  /** 主进程下载解压入口（window.electronAPI.skillSync）。 */
  skillSync(sessionId: number, syncUrl: string, token: string, workspace: string, apiBase: string): Promise<SkillSyncIpcResult | undefined>
  /** done 上报出口（发送 / WS 断线时排队重连重放）。 */
  report(payload: SkillSyncDonePayload): void
}

export interface SkillSyncRunRequest {
  sessionId: number
  syncUrl: string
  workspace: string
  syncId: string | null
  /** 收到 skill_sync_required 的时刻：durationMs 的起点。 */
  receivedAt: number
}

/**
 * 取技能同步用 token：过期/快过期（提前 5 分钟，与 WS connect() 同口径）先换票；
 * 换票失败仍用旧 token 试一次，由服务端裁决，避免刷新接口偶发失败就提前放弃。
 */
export async function resolveSkillSyncToken(): Promise<string> {
  const token = getToken() || ''
  if (!token || isTokenExpiring(token)) {
    try {
      return await refreshAccessToken()
    } catch (e) {
      console.warn('[skill-sync] token refresh before sync failed, fallback to current token:', (e as Error).message)
    }
  }
  return token
}

/**
 * 技能同步执行编排（skill_sync_required → 主进程下载解压 → 回报 done）：
 * - 换票预检 + 401 重试一次（只覆盖预检与请求之间刚好过期的窗口）；
 * - 按 sessionId 在途去重：同一 syncId 正在同步时忽略重发（重连补发场景）；
 * - refresh 也失效时回报可读文案，不循环重试、不触发 forceRelogin（那是 axios 拦截器行为，
 *   会把进行中的会话连带踢回登录页）。
 * 依赖注入以便单测；调用方负责 completed 缓存与活跃 syncId 校验（依赖 WS 状态）。
 */
export function createSkillSyncRunner(deps: SkillSyncRunnerDeps) {
  /** 正在同步的轮次（sessionId → syncId）。 */
  const inFlight = new Map<number, string>()

  async function run(req: SkillSyncRunRequest): Promise<void> {
    const { sessionId, syncUrl, workspace, syncId, receivedAt } = req
    if (syncId && inFlight.get(sessionId) === syncId) return
    inFlight.set(sessionId, syncId ?? '')
    try {
      const token = await resolveSkillSyncToken()
      const apiBase = apiBaseUrl()
        .replace(/\/v1\/?$/, '')
      let result = await deps.skillSync(sessionId, syncUrl, token, workspace, apiBase)
      // 401：换票后重试一次，同一 syncId 不变；refresh 也失效则回报可读文案，不循环重试
      if (result?.success === false && result?.status === 401) {
        try {
          const freshToken = await refreshAccessToken()
          result = await deps.skillSync(sessionId, syncUrl, freshToken, workspace, apiBase)
        } catch (e) {
          console.warn('[skill-sync] refresh after 401 failed:', (e as Error).message)
          deps.report({
            sessionId, success: false, error: SKILL_SYNC_AUTH_EXPIRED_ERROR,
            stage: 'download', syncId, durationMs: Date.now() - receivedAt
          })
          return
        }
        if (result?.success === false && result?.status === 401) {
          deps.report({
            sessionId, success: false, error: SKILL_SYNC_AUTH_EXPIRED_ERROR,
            stage: 'download', syncId, durationMs: Date.now() - receivedAt
          })
          return
        }
      }
      if (result) {
        deps.report({
          ...result,
          syncId,
          durationMs: result.durationMs ?? Date.now() - receivedAt
        })
      }
    } catch (e) {
      deps.report({
        sessionId, success: false,
        error: (e as Error)?.message || 'Skill sync failed',
        stage: 'report', syncId, durationMs: Date.now() - receivedAt
      })
    } finally {
      inFlight.delete(sessionId)
    }
  }

  return {
    run,
    isInFlight(sessionId: number, syncId: string): boolean {
      return inFlight.get(sessionId) === syncId
    },
    clear(): void {
      inFlight.clear()
    },
  }
}
