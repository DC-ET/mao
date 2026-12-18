export interface DingtalkChannelTool {
  readonly dingtalkChannelTool: true;
}

export function isDingtalkChannelTool(tool: unknown): boolean {
  return tool != null && typeof tool === 'object' && (tool as DingtalkChannelTool).dingtalkChannelTool === true;
}

/**
 * 判断会话是否属于钉钉通道。传入非空 `source` 时只认 `session.source === 'dingtalk'`
 * （客户端在钉钉通道工作区新建的会话 source 不是 dingtalk）。未传时按私聊 projectKey
 * 或工作区路径含 `/dingtalk-chat/` 兜底，与飞书 helper 同一口径。
 */
export function isDingtalkChannelSession(
  projectKey: string | null | undefined,
  workspace: string | null | undefined,
  source?: string | null,
): boolean {
  if (source != null && source !== '') return source === 'dingtalk';
  if (projectKey != null && /^dingtalk-\d+-private-\d+$/.test(projectKey)) return true;
  return (workspace ?? '').replace(/\\/g, '/').includes('/dingtalk-chat/');
}
