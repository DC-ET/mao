/**
 * 飞书群元数据（名称 + 头像）存取（桌面端通道工作区展示）。
 *
 * 只用于「展示」：落库 feishu_chat.title / avatar，TTL 内直接读库，过期或为空时拉一次
 * 飞书 API 并回写；拉取失败保留库内旧值（前端再回退路径推导名 / 默认图标）。写入时机：
 * 群会话创建、群入站消息顺带刷新、展示接口读取补齐。不做独立定时任务（成本收益不划算，
 * 群改名/换头像最多延迟一个 TTL）。
 */
export interface FeishuChatMetaStore {
  findGroupChatMeta(appId: string, chatId: string): Promise<{
    title: string | null;
    avatar: string | null;
    titleUpdatedAt: string | null;
  } | null>;
  saveGroupChatMeta(appId: string, chatId: string, meta: { title: string; avatar: string }): Promise<void>;
}

export interface FeishuChatMeta {
  title: string | null;
  avatar: string | null;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;

export class FeishuChatTitleService {
  /** 同一群并发刷新单飞：建会话 + 首条消息 + 面板接口同时触发时只发一次飞书 API。 */
  private readonly inflight = new Map<string, Promise<FeishuChatMeta | null>>();

  constructor(
    private readonly store: FeishuChatMetaStore,
    private readonly fetchMeta: (botId: number, chatId: string) => Promise<{ name: string; avatar: string }>,
    private readonly ttlMs: number = DEFAULT_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** 展示/消费入口：TTL 内读库，过期则刷新；刷新失败回退库内旧值。 */
  async metaOf(botId: string, chatId: string): Promise<FeishuChatMeta> {
    const cached = await this.read(botId, chatId);
    if (this.isFresh(cached)) return { title: cached!.title, avatar: cached!.avatar };
    const refreshed = await this.refresh(botId, chatId);
    return refreshed ?? { title: cached?.title ?? null, avatar: cached?.avatar ?? null };
  }

  /** 仅取群名（会话标题之外的历史调用点）。 */
  async titleOf(botId: string, chatId: string): Promise<string | null> {
    return (await this.metaOf(botId, chatId)).title;
  }

  /** 刷新群元数据（不阻塞调用方）：同一 (bot, chat) 并发调用复用同一个请求。 */
  refresh(botId: string, chatId: string): Promise<FeishuChatMeta | null> {
    const key = `${botId}:${chatId}`;
    const running = this.inflight.get(key);
    if (running != null) return running;
    const task = (async (): Promise<FeishuChatMeta | null> => {
      const cached = await this.read(botId, chatId);
      // TTL 内直接复用库内元数据：入站消息每条都会顺带刷新，避免把飞书 API 打成每消息一次。
      if (this.isFresh(cached)) return { title: cached!.title, avatar: cached!.avatar };
      try {
        const fetched = await this.fetchMeta(Number(botId), chatId);
        const title = fetched.name.trim() !== '' ? fetched.name.trim() : (cached?.title ?? '');
        const avatar = fetched.avatar.trim() !== '' ? fetched.avatar.trim() : (cached?.avatar ?? '');
        if (title === '' && avatar === '') {
          return cached == null ? null : { title: cached.title, avatar: cached.avatar };
        }
        try {
          await this.store.saveGroupChatMeta(botId, chatId, { title, avatar });
        } catch (error) {
          console.warn(`飞书群元数据落库失败, botId=${botId}, chatId=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
        }
        return { title: title === '' ? null : title, avatar: avatar === '' ? null : avatar };
      } catch (error) {
        console.warn(`刷新飞书群元数据失败, botId=${botId}, chatId=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
        return cached == null ? null : { title: cached.title, avatar: cached.avatar };
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, task);
    return task;
  }

  /** 顺带刷新（建会话/入站消息路径）：不等待、不抛错。 */
  refreshInBackground(botId: string, chatId: string): void {
    void this.refresh(botId, chatId);
  }

  private async read(botId: string, chatId: string): Promise<{
    title: string | null;
    avatar: string | null;
    titleUpdatedAt: string | null;
  } | null> {
    try {
      return await this.store.findGroupChatMeta(botId, chatId);
    } catch (error) {
      console.warn(`读取飞书群元数据失败, botId=${botId}, chatId=${chatId}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** 库内时间格式 'YYYY-MM-DD HH:mm:ss'（服务器本地时区）：按本地时间解析比较 TTL。 */
  private isFresh(
    cached: { title: string | null; avatar: string | null; titleUpdatedAt: string | null } | null,
  ): boolean {
    if (cached == null) return false;
    if ((cached.title ?? '') === '' && (cached.avatar ?? '') === '') return false;
    const updatedAt = cached.titleUpdatedAt;
    if (updatedAt == null || updatedAt.trim() === '') return false;
    const at = Date.parse(updatedAt.trim().replace(' ', 'T'));
    return Number.isFinite(at) && this.now() - at < this.ttlMs;
  }
}
