import type { Session } from '../stores/session'
import { compareSessionsByRecentActivity } from '../components/task/sidebarVisual'

/**
 * 组内排序（标准模式）：任务树活跃优先 → 树活跃时间 DESC → id DESC。
 *
 * 「任务树活跃」= 主任务自身或边路任务处于活跃相位，或整树有待审批 / 待回答
 * （判定口径见 TaskIndexPanel.vue isTreeActive，与圆点 / 转圈同源）。
 *
 * 时间档与行内展示时间同源（sidebarVisual.sessionActivityTime：
 * treeLastActivityAt 优先，缺省 updatedAt / createdAt）。排序不得另用 updatedAt：
 * last_activity_at 随执行结束冻结，而 updated_at 会被已读清理 / 摘要回填等
 * 非执行写入刷新，两口径分叉会出现「显示 12/2 的会话排在新会话前面」的乱序
 * （2026-12-05 修复）。
 *
 * 活跃集合由调用方一次性预计算后传入：判定依赖 store 实时表与边路缓存，
 * 收在纯函数外既保 comparator 内只做 Set 查询，也避免两套口径漂移。
 */
export function sortSessionsInGroup(
  sessions: readonly Session[],
  treeActiveIds: ReadonlySet<string>,
): Session[] {
  return [...sessions].sort((a, b) => {
    const activeA = treeActiveIds.has(String(a.id))
    const activeB = treeActiveIds.has(String(b.id))
    if (activeA !== activeB) return activeA ? -1 : 1
    return compareSessionsByRecentActivity(a, b)
  })
}
