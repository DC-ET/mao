/**
 * 把任意会话 id 解析成工作台可打开的目标。
 * 主会话直接打开；边路任务 / 子代理沿父链走到根主会话，再打开对应 Tab。
 * 设置页「打开会话」、通知深链、刷新 `/tasks/{childId}` 都走这一层，避免把子会话当成主会话加载。
 */

export interface SessionOpenDetail {
  id: number | string
  sessionType?: string | null
  parentSessionId?: number | string | null
  title?: string | null
  phase?: string | null
}

export interface SessionOpenChild {
  id: number
  title: string
  parentSessionId: number | null
  phase?: string | null
}

export interface SessionOpenTarget {
  rootSessionId: string
  sideTask?: SessionOpenChild
  subagent?: SessionOpenChild
}

const MAX_PARENT_HOPS = 20

export function isChildSessionType(sessionType?: string | null): boolean {
  return sessionType === 'SIDE_TASK' || sessionType === 'SUBAGENT'
}

function toPositiveId(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null
  const id = Number(value)
  return Number.isFinite(id) && id > 0 ? id : null
}

function childFromDetail(detail: SessionOpenDetail): SessionOpenChild | null {
  const id = toPositiveId(detail.id)
  if (id == null) return null
  return {
    id,
    title: (detail.title && String(detail.title).trim()) || (detail.sessionType === 'SUBAGENT' ? '子代理' : '任务'),
    parentSessionId: toPositiveId(detail.parentSessionId),
    phase: detail.phase ?? null,
  }
}

/**
 * 解析打开目标。fetchDetail 失败、父链断裂或成环时返回 null。
 */
export async function resolveSessionOpenTarget(
  sessionId: string | number,
  fetchDetail: (id: string) => Promise<SessionOpenDetail | null>,
): Promise<SessionOpenTarget | null> {
  const startId = toPositiveId(sessionId)
  if (startId == null) return null

  const visited = new Set<number>()
  let currentId = startId
  let origin: SessionOpenDetail | null = null

  for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
    if (visited.has(currentId)) return null
    visited.add(currentId)

    const detail: SessionOpenDetail | null = await fetchDetail(String(currentId))
    if (!detail) return null
    if (hop === 0) origin = detail

    if (!isChildSessionType(detail.sessionType)) {
      const rootId = toPositiveId(detail.id) ?? currentId
      const target: SessionOpenTarget = { rootSessionId: String(rootId) }
      if (origin && origin.sessionType === 'SIDE_TASK') {
        const child = childFromDetail(origin)
        if (!child) return null
        target.sideTask = child
      } else if (origin && origin.sessionType === 'SUBAGENT') {
        const child = childFromDetail(origin)
        if (!child) return null
        target.subagent = child
      }
      return target
    }

    const parentId = toPositiveId(detail.parentSessionId)
    if (parentId == null) return null
    currentId = parentId
  }

  return null
}
