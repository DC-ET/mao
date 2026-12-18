import { WEIXIN_PROJECT_KEY } from '../../domain/types.js';

/** 机器触发的通道 / 哨兵来源：终态不计未读。 */
const MACHINE_SOURCES: ReadonlySet<string> = new Set(['feishu', 'dingtalk', 'weixin', 'signal']);

/** 飞书 / 钉钉私聊会话的 projectKey 固定为 {channel}-{botId}-private-{userId}，精确标识通道会话。 */
const CHANNEL_PRIVATE_KEY = /^(feishu|dingtalk)-\d+-private-\d+$/;

/**
 * 终态是否计未读（桌面端聚焦「待查看」与未读圆点的唯一来源）。
 *
 * 通道机器人（飞书 / 钉钉 / 微信）与信号哨兵会话由机器触发、用户不在桌面端跟随，
 * 终态不计未读，避免聚焦列表被无人工关注的会话置顶；其余来源（desktop / web /
 * cli / android / embed / openapi …）即使在通道工作区里（如 desktop 在飞书群里
 * 新建的会话）也照常计未读——它们是用户主动发起、期待完成提醒的会话。
 *
 * 不能再用 isFeishuChannelSession / isDingtalkChannelSession 的 workspace 路径判定：
 * 那会把整条通道工作区里的桌面端会话一并排除，聚焦「待查看」永远为空。
 * 客户端在私聊通道工作区新建的会话会得到 feishu-{bot}-private-{uid} 这种 projectKey，
 * 与机器人私聊同形，所以只要 source 有值就只认来源，不再按 key 排除。
 * projectKey 兜底只留给没写 source 的历史行。
 *
 * DB（SessionService.updatePhase）与 WS（TaskTerminalService.finishExecution）必须共用本口径。
 */
export function countsUnreadOnTerminal(session: {
  source?: string | null;
  projectKey?: string | null;
}): boolean {
  if (session.source != null && session.source !== '') {
    return !MACHINE_SOURCES.has(session.source);
  }
  if (session.projectKey === WEIXIN_PROJECT_KEY) return false;
  if (session.projectKey != null && CHANNEL_PRIVATE_KEY.test(session.projectKey)) return false;
  return true;
}
