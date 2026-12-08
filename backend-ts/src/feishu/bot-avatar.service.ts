import type * as Lark from '@larksuiteoapi/node-sdk';
import type { FeishuBot } from './types.js';
import { errorText } from '../common/errors.js';

/**
 * 飞书机器人（应用）头像：application.v6.application.get 的 avatar_url。
 *
 * 需要应用开通「获取应用信息」权限；未开通或调用失败返回 null（前端回退默认图标/用户上传）。
 * 内存缓存 1h，失败不缓存：多用户并发首次加载时只发一次请求。
 */
export interface FeishuBotAvatarDeps {
  getFeishuClient: (botId: number) => Promise<Lark.Client | null>;
  findBot: (botId: number) => Promise<FeishuBot | null>;
}

const DEFAULT_TTL_MS = 60 * 60 * 1000;

export class FeishuBotAvatarService {
  private readonly cache = new Map<string, { value: Promise<string | null>; at: number }>();

  constructor(
    private readonly deps: FeishuBotAvatarDeps,
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  async avatarOf(botId: string): Promise<string | null> {
    const cached = this.cache.get(botId);
    if (cached != null && this.now() - cached.at < this.ttlMs) return cached.value;
    const promise = this.fetch(botId);
    this.cache.set(botId, { value: promise, at: this.now() });
    // 失败不缓存：权限刚开通/网络抖动后下一次调用可立即重试。
    void promise.then((avatar) => {
      if (avatar == null && this.cache.get(botId)?.value === promise) this.cache.delete(botId);
    });
    return promise;
  }

  private async fetch(botId: string): Promise<string | null> {
    try {
      const bot = await this.deps.findBot(Number(botId));
      if (bot == null || bot.appId == null || bot.appId === '') return null;
      const client = await this.deps.getFeishuClient(Number(botId));
      if (client == null) return null;
      const response = await client.application.v6.application.get({
        path: { app_id: bot.appId },
        params: { lang: 'zh_cn' },
      });
      const avatar = (response as { data?: { app?: { avatar_url?: string } } }).data?.app?.avatar_url?.trim() ?? '';
      return avatar === '' ? null : avatar;
    } catch (error) {
      console.warn(`获取飞书机器人头像失败, botId=${botId}: ${errorText(error)}`);
      return null;
    }
  }
}
