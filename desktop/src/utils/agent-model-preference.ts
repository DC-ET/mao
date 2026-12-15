/**
 * 用户级 Agent 默认模型偏好缓存（技术方案 2026-12-15 §7.2）。
 *
 * 新建任务预填只关心「当前用户在每个 Agent 下有效的个人偏好」，因此：
 * - 只把 `modelAvailable && agentAvailable && modelId != null` 的行放进 map；
 * - 缓存全局开关状态，关闭时偏好分支整体不参与；
 * - 进入新建态 / 保存偏好 / 窗口聚焦时由调用方 invalidate 后重拉。
 * 拉取失败按无偏好处理（不阻断新建，服务端 buildContext 仍会兜底）。
 */
import type { UserAgentModelListVO } from '@mao/contracts'
import { api } from '../api'

export interface AgentModelPreferenceSnapshot {
  /** 全局开关；false 时 byAgentId 一定为空。 */
  enabled: boolean
  /** agentId → 有效的个人偏好 modelId。 */
  byAgentId: Map<number, number>
}

const EMPTY_SNAPSHOT: AgentModelPreferenceSnapshot = { enabled: false, byAgentId: new Map() }

let cache: { userId: string; snapshot: AgentModelPreferenceSnapshot } | null = null
let pending: { userId: string; promise: Promise<AgentModelPreferenceSnapshot> } | null = null
/** invalidate 代次：避免失效前发出的旧请求回填缓存。 */
let cacheEpoch = 0

/** 纯函数：把接口响应压成预填可直接消费的快照（导出便于单测）。 */
export function toAgentModelPreferenceSnapshot(data: UserAgentModelListVO | null | undefined): AgentModelPreferenceSnapshot {
  if (!data) return EMPTY_SNAPSHOT
  const byAgentId = new Map<number, number>()
  if (data.enabled === true) {
    for (const item of data.agents || []) {
      if (!item.agentAvailable || !item.modelAvailable || item.modelId == null) continue
      byAgentId.set(item.agentId, item.modelId)
    }
  }
  return { enabled: data.enabled === true, byAgentId }
}

/**
 * 失效偏好缓存。保存 / 清除偏好成功后由设置页调用；进入新建态与窗口聚焦时由 TaskView 调用。
 * 同步清掉 pending，避免进行中的旧请求回填刚刚失效的缓存。
 */
export function invalidateAgentModelPreferenceCache(): void {
  cache = null
  pending = null
  cacheEpoch += 1
}

/** 取当前用户在某 Agent 下的有效偏好 modelId；无偏好/开关关闭/未登录返回 null。 */
export function preferenceModelIdFor(snapshot: AgentModelPreferenceSnapshot, agentId: string | number | null | undefined): number | null {
  if (!snapshot.enabled || agentId == null || agentId === '') return null
  return snapshot.byAgentId.get(Number(agentId)) ?? null
}

/**
 * 拉取偏好快照。并发请求合并；调用方在进入新建态 / 窗口聚焦 / 保存偏好后先 invalidate。
 * 失败返回空快照且不写缓存，避免一次网络抖动把旧偏好长期固化在内存里。
 */
export async function loadAgentModelPreference(
  userId: string | number | null | undefined,
): Promise<AgentModelPreferenceSnapshot> {
  if (userId == null || userId === '') return EMPTY_SNAPSHOT
  const key = String(userId)
  if (cache?.userId === key) return cache.snapshot
  if (pending?.userId === key) return pending.promise
  const requestEpoch = cacheEpoch
  const request = (async () => {
    try {
      const { data } = await api.get('/users/me/agent-models')
      const snapshot = toAgentModelPreferenceSnapshot(data as UserAgentModelListVO)
      // 请求期间被 invalidate：结果作废，避免旧响应回填新缓存
      if (requestEpoch !== cacheEpoch) return snapshot
      cache = { userId: key, snapshot }
      return snapshot
    } catch {
      return EMPTY_SNAPSHOT
    }
  })()
  pending = { userId: key, promise: request }
  void request.finally(() => {
    if (pending?.promise === request) pending = null
  })
  return request
}
