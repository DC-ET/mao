import { describe, expect, it, vi } from 'vitest';
import { FeishuChatTitleService } from './chat-title.service.js';
import type { FeishuChatMetaStore } from './chat-title.service.js';

type MetaRow = { title: string | null; avatar: string | null; titleUpdatedAt: string | null } | null;

function makeStore(row?: MetaRow) {
  const store: FeishuChatMetaStore = {
    findGroupChatMeta: vi.fn(async () => row ?? null),
    saveGroupChatMeta: vi.fn(async () => undefined),
  };
  return store;
}

/** 库内时间格式（服务器本地时区）：用本地时间字符串避免测试受时区影响。 */
function localDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

describe('FeishuChatTitleService（群元数据）', () => {
  const now = Date.parse('2026-12-07T10:00:00');
  const fresh = localDateTime(now - 60 * 1000);
  const stale = localDateTime(now - 25 * 60 * 60 * 1000);

  it('TTL 内直接读库（名称 + 头像），不发飞书请求', async () => {
    const store = makeStore({ title: '项目群', avatar: 'https://cdn/group.png', titleUpdatedAt: fresh });
    const fetchMeta = vi.fn(async () => ({ name: '新群名', avatar: 'https://cdn/new.png' }));
    const service = new FeishuChatTitleService(store, fetchMeta, 24 * 60 * 60 * 1000, () => now);
    expect(await service.metaOf('2', 'oc_a')).toEqual({ title: '项目群', avatar: 'https://cdn/group.png' });
    expect(fetchMeta).not.toHaveBeenCalled();
  });

  it('已过期：拉取成功并回写名称与头像', async () => {
    const store = makeStore({ title: '旧群名', avatar: 'https://cdn/old.png', titleUpdatedAt: stale });
    const service = new FeishuChatTitleService(
      store,
      async () => ({ name: '新群名', avatar: 'https://cdn/new.png' }),
      24 * 60 * 60 * 1000,
      () => now,
    );
    expect(await service.metaOf('2', 'oc_a')).toEqual({ title: '新群名', avatar: 'https://cdn/new.png' });
    expect(store.saveGroupChatMeta).toHaveBeenCalledWith('2', 'oc_a', { title: '新群名', avatar: 'https://cdn/new.png' });
  });

  it('本次只拉到名称/头像之一时，保留库内另一字段', async () => {
    const store = makeStore({ title: '旧群名', avatar: 'https://cdn/old.png', titleUpdatedAt: stale });
    const service = new FeishuChatTitleService(
      store,
      async () => ({ name: '', avatar: 'https://cdn/new.png' }),
      24 * 60 * 60 * 1000,
      () => now,
    );
    expect(await service.metaOf('2', 'oc_a')).toEqual({ title: '旧群名', avatar: 'https://cdn/new.png' });
    expect(store.saveGroupChatMeta).toHaveBeenCalledWith('2', 'oc_a', { title: '旧群名', avatar: 'https://cdn/new.png' });
  });

  it('无缓存时拉取失败回退 null，不落库', async () => {
    const store = makeStore();
    const service = new FeishuChatTitleService(store, async () => ({ name: '', avatar: '' }), 24 * 60 * 60 * 1000, () => now);
    expect(await service.metaOf('2', 'oc_a')).toEqual({ title: null, avatar: null });
    expect(store.saveGroupChatMeta).not.toHaveBeenCalled();
  });

  it('拉取抛错时保留库内旧值', async () => {
    const store = makeStore({ title: '旧群名', avatar: 'https://cdn/old.png', titleUpdatedAt: stale });
    const service = new FeishuChatTitleService(
      store,
      async () => { throw new Error('api down'); },
      24 * 60 * 60 * 1000,
      () => now,
    );
    expect(await service.metaOf('2', 'oc_a')).toEqual({ title: '旧群名', avatar: 'https://cdn/old.png' });
  });

  it('同一群并发刷新单飞：只发一次飞书请求', async () => {
    const store = makeStore();
    const fetchMeta = vi.fn(async () => ({ name: '群A', avatar: 'https://cdn/a.png' }));
    const service = new FeishuChatTitleService(store, fetchMeta, 24 * 60 * 60 * 1000, () => now);
    const [a, b] = await Promise.all([service.refresh('2', 'oc_a'), service.refresh('2', 'oc_a')]);
    expect(a).toEqual({ title: '群A', avatar: 'https://cdn/a.png' });
    expect(b).toEqual({ title: '群A', avatar: 'https://cdn/a.png' });
    expect(fetchMeta).toHaveBeenCalledTimes(1);
  });

  it('库读取失败按无缓存处理，仍可刷新出元数据', async () => {
    const store: FeishuChatMetaStore = {
      findGroupChatMeta: vi.fn(async () => { throw new Error('db down'); }),
      saveGroupChatMeta: vi.fn(async () => undefined),
    };
    const service = new FeishuChatTitleService(store, async () => ({ name: '群A', avatar: '' }), 24 * 60 * 60 * 1000, () => now);
    expect(await service.metaOf('2', 'oc_a')).toEqual({ title: '群A', avatar: null });
  });
});
