import { errorText } from '../../common/errors.js';
import { decodeChannelWorkspaceSegment, parseChannelWorkspace } from '../container/channel-workspace.js';

/**
 * 通道群聊名称查询（工作区 → 群名称）：飞书群读 feishu_chat.title（FeishuChatTitleService 缓存），
 * 钉钉群读 dingtalk_chat.title（群入站回调 conversationTitle 落库）。
 * 未注入（精简装配 / 单测）时不向系统提示词注入群名称。
 */
export interface ChannelGroupTitleLookup {
  /** 非通道群聊工作区、查不到或查询失败时返回 null。 */
  titleOf(workspace: string): Promise<string | null>;
}

export interface ChannelGroupTitleLookupDeps {
  workspaceRoot: string;
  /** 飞书群名称（appId, chatId → title）；缺省时不查飞书群名。 */
  feishuGroupTitle?: (appId: string, chatId: string) => Promise<string | null>;
  /** 钉钉群名称（botId, conversationId → title）；缺省时不查钉钉群名。 */
  dingtalkGroupTitle?: (botId: number, conversationId: string) => Promise<string | null>;
}

export function createChannelGroupTitleLookup(deps: ChannelGroupTitleLookupDeps): ChannelGroupTitleLookup {
  return {
    async titleOf(workspace: string): Promise<string | null> {
      const ref = parseChannelWorkspace(workspace, deps.workspaceRoot);
      if (ref == null || ref.chatType !== 'group') return null;
      const accountId = decodeChannelWorkspaceSegment(ref.accountId);
      const groupId = decodeChannelWorkspaceSegment(ref.leaf);
      try {
        let raw: string | null | undefined;
        if (ref.channel === 'feishu') {
          raw = await deps.feishuGroupTitle?.(accountId, groupId);
        } else {
          const botId = Number(accountId);
          if (!Number.isInteger(botId)) return null;
          raw = await deps.dingtalkGroupTitle?.(botId, groupId);
        }
        const title = (raw ?? '').trim();
        return title === '' ? null : title;
      } catch (error) {
        console.warn(`查询通道群名称失败, channel=${ref.channel}, accountId=${accountId}, groupId=${groupId}: ${errorText(error)}`);
        return null;
      }
    },
  };
}
