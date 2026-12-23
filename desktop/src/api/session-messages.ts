import { api } from './index'

/**
 * 历史消息分页统一入口（2026-12-23 message_file_change 慢查询优化）。
 *
 * 固定 `fileChangeMode=summary`：只返回文件变更元数据 + id，完整 diff 由
 * `FileChangePanel` 点击时按 id 调 {@link fetchFileChangeDetails} 懒加载。
 * 新增历史消息入口必须走这里，避免漏传又走回 48MB 级全量 diff。
 */
export function fetchSessionMessagePage(
  sessionId: string,
  params: Record<string, unknown> = {},
  config: { skipErrorToast?: boolean } = {},
) {
  return api.get(`/sessions/${sessionId}/messages`, {
    params: { ...params, fileChangeMode: 'summary' },
    ...config,
  })
}

/** Fork 预览分页：数据属于来源会话，同样只取摘要。 */
export function fetchSessionForkPreview(sessionId: string, params: Record<string, unknown> = {}) {
  return api.get(`/sessions/${sessionId}/fork-preview`, {
    params: { ...params, fileChangeMode: 'summary' },
  })
}

/**
 * 文件变更完整 diff 按需加载（ids 由调用方分批，接口上限 50）。
 * 失败由面板给出可重试提示，关闭拦截器默认 toast，避免一次失败弹两条。
 */
export function fetchFileChangeDetails(sessionId: string, ids: number[]) {
  return api.get(`/sessions/${sessionId}/file-changes`, {
    params: { ids: ids.join(',') },
    skipErrorToast: true,
  })
}