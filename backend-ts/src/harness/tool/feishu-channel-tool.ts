export interface FeishuChannelTool {
  readonly feishuChannelTool: true;
}

export function isFeishuChannelTool(tool: unknown): boolean {
  return tool != null && typeof tool === 'object' && (tool as FeishuChannelTool).feishuChannelTool === true;
}

/**
 * 判断会话是否属于飞书通道。
 *
 * 传入非空 `source` 时只认 `session.source === 'feishu'`。客户端在飞书通道工作区新建的
 * 会话会得到同样的 `feishu-{botId}-private-{userId}` / `/feishu-chat/` 路径，但 source
 * 仍是 web / desktop / android，没有 `feishu_session_channel` 绑定。
 *
 * 未传 source（null / undefined / 空串）时保持旧口径：私聊 projectKey，或工作区路径含
 * `/feishu-chat/`。记忆等还没带 source 的调用走这条兜底。
 */
export function isFeishuChannelSession(
  projectKey: string | null | undefined,
  workspace: string | null | undefined,
  source?: string | null,
): boolean {
  if (source != null && source !== '') return source === 'feishu';
  if (projectKey != null && /^feishu-\d+-private-\d+$/.test(projectKey)) return true;
  return (workspace ?? '').replace(/\\/g, '/').includes('/feishu-chat/');
}
