import type { Router } from 'vue-router'
import { ElMessage } from 'element-plus'
import { getSession } from '../api'
import { openSideTaskTabFor, openSubagentTabFor } from '../composables/useCenterTabs'
import { useSessionStore } from '../stores/session'
import type { TaskPhase } from '../stores/session'
import { persistActiveTab } from './center-active-tab'
import { unmarkSideTaskClosed } from './side-task-tabs'
import {
  resolveSessionOpenTarget,
  type SessionOpenDetail,
  type SessionOpenTarget,
} from './sessionOpenTarget'

async function fetchSessionDetail(id: string): Promise<SessionOpenDetail | null> {
  try {
    const data = await getSession(Number(id), { skipErrorToast: true })
    if (!data || typeof data !== 'object') return null
    return data as SessionOpenDetail
  } catch {
    return null
  }
}

/** 把子会话登记进对应缓存，并记下根主会话应激活的 Tab，供随后 loadSession 还原。 */
export function prepareChildSessionOpen(target: SessionOpenTarget): void {
  const sessionStore = useSessionStore()
  const rootId = target.rootSessionId
  if (target.sideTask) {
    sessionStore.addSideTask(rootId, {
      id: target.sideTask.id,
      title: target.sideTask.title,
      phase: (target.sideTask.phase || 'IDLE') as TaskPhase,
      parentSessionId: target.sideTask.parentSessionId ?? undefined,
    })
    unmarkSideTaskClosed(rootId, target.sideTask.id)
    persistActiveTab(rootId, { type: 'side_task', sideSessionId: target.sideTask.id })
  }
  if (target.subagent) {
    sessionStore.addSubagent(rootId, {
      id: target.subagent.id,
      title: target.subagent.title,
      phase: (target.subagent.phase || 'IDLE') as TaskPhase,
    })
    persistActiveTab(rootId, { type: 'subagent', sideSessionId: target.subagent.id })
  }
}

function activateChildTab(target: SessionOpenTarget): void {
  if (target.sideTask) {
    openSideTaskTabFor(target.rootSessionId, target.sideTask.id, target.sideTask.title)
  }
  if (target.subagent) {
    openSubagentTabFor(target.rootSessionId, target.subagent.id, target.subagent.title)
  }
}

export async function resolveNavigateSessionTarget(sessionId: string | number): Promise<SessionOpenTarget | null> {
  return resolveSessionOpenTarget(sessionId, fetchSessionDetail)
}

/**
 * 打开会话：主会话进 `/tasks/{id}`；边路任务 / 子代理进根主会话并打开对应 Tab。
 * 会话不存在或父链无法解析时提示并返回 false。
 */
export async function navigateToSession(
  router: Router,
  sessionId: string | number,
  options?: { replace?: boolean; missingMessage?: string },
): Promise<boolean> {
  const target = await resolveNavigateSessionTarget(sessionId)
  if (!target) {
    ElMessage.warning(options?.missingMessage || '会话不存在或已删除')
    return false
  }

  if (target.sideTask || target.subagent) {
    prepareChildSessionOpen(target)
  }

  const path = `/tasks/${target.rootSessionId}`
  const alreadyThere = router.currentRoute.value.path === path
  if (options?.replace) await router.replace(path)
  else await router.push(path)

  if (alreadyThere || target.sideTask || target.subagent) {
    activateChildTab(target)
  }
  return true
}
