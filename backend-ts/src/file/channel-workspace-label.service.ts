import { listVisibleChannelWorkspaceDirs } from '../harness/container/channel-workspace.js';
import type { SessionRepository } from '../session/session.repository.js';

/**
 * 通道工作区展示信息（桌面端工作区名称/头像）：
 * 飞书私聊 = 机器人名称 + 机器人头像，飞书群聊 = 群名称 + 群头像。
 */
export interface ChannelWorkspaceLabel {
  path: string;
  name: string;
  /** 头像 URL（飞书 CDN / 用户上传）；解析不到时不下发，前端回退默认图标。 */
  avatar?: string;
}

export interface ChannelWorkspaceLabelDeps {
  pathSandbox: { getWorkspaceRoot(): string };
  sessionRepo: Pick<SessionRepository, 'listWorkspacesByUser'>;
  /** 机器人名称（飞书 botId → feishu_bot.name）。未装配时私聊条目不下发名称。 */
  feishuBotName?: (botId: string) => Promise<string | null>;
  /** 机器人头像（application.get → avatar_url）。未装配/权限不足时不下发。 */
  feishuBotAvatar?: (botId: string) => Promise<string | null>;
  /** 群元数据（名称 + 头像）。未装配时群聊条目不下发名称/头像。 */
  feishuChatMeta?: (botId: string, chatId: string) => Promise<{ title: string | null; avatar: string | null }>;
}

/**
 * 枚举本人可见的通道工作区并解析展示信息：
 * - 可见性复用 listVisibleChannelWorkspaceDirs（私聊只列本人、群聊只列本人参与过的）；
 * - 名称/头像任一解析成功即下发，前端拿不到时回退路径推导名与默认图标；
 * - 单个条目解析失败只丢该字段，不影响整表。
 */
export class ChannelWorkspaceLabelService {
  constructor(private readonly deps: ChannelWorkspaceLabelDeps) {}

  async list(userId: number): Promise<ChannelWorkspaceLabel[]> {
    const { pathSandbox, sessionRepo } = this.deps;
    const dirs = listVisibleChannelWorkspaceDirs(
      pathSandbox.getWorkspaceRoot(),
      userId,
      await sessionRepo.listWorkspacesByUser(userId),
    );
    const labels = await Promise.all(dirs.map(async (dir): Promise<ChannelWorkspaceLabel | null> => {
      // 本期只做飞书：钉钉条目继续走前端路径推导名与默认图标。
      if (dir.ref.channel !== 'feishu') return null;
      const accountId = decodeSegment(dir.ref.accountId);
      const meta = dir.ref.chatType === 'private'
        ? {
            name: await this.botName(accountId),
            avatar: await this.botAvatar(accountId),
          }
        : await this.chatMeta(accountId, decodeSegment(dir.leaf));
      const name = meta.name?.trim() ?? '';
      const avatar = meta.avatar?.trim() ?? '';
      if (name === '' && avatar === '') return null;
      return { path: dir.path, name, ...(avatar === '' ? {} : { avatar }) };
    }));
    return labels.filter((label): label is ChannelWorkspaceLabel => label != null);
  }

  private async botName(botId: string): Promise<string | null> {
    if (this.deps.feishuBotName == null) return null;
    try {
      return await this.deps.feishuBotName(botId);
    } catch (error) {
      console.warn(`解析飞书机器人名称失败, botId=${botId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async botAvatar(botId: string): Promise<string | null> {
    if (this.deps.feishuBotAvatar == null) return null;
    try {
      return await this.deps.feishuBotAvatar(botId);
    } catch (error) {
      console.warn(`解析飞书机器人头像失败, botId=${botId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  private async chatMeta(botId: string, chatId: string): Promise<{ name: string | null; avatar: string | null }> {
    if (this.deps.feishuChatMeta == null) return { name: null, avatar: null };
    try {
      const meta = await this.deps.feishuChatMeta(botId, chatId);
      return { name: meta.title, avatar: meta.avatar };
    } catch (error) {
      console.warn(`解析飞书群元数据失败, botId=${botId}, chatId=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
      return { name: null, avatar: null };
    }
  }
}

/** 目录名是 encodeURIComponent 后的落盘名；还原通道原始 id（非法编码原样返回）。 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}
