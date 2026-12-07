import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelWorkspaceLabelService } from './channel-workspace-label.service.js';

const roots: string[] = [];

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'mao-channel-labels-'));
  roots.push(root);
  return root;
}

function makeService(root: string, deps: {
  feishuBotName?: (botId: string) => Promise<string | null>;
  feishuBotAvatar?: (botId: string) => Promise<string | null>;
  feishuChatMeta?: (botId: string, chatId: string) => Promise<{ title: string | null; avatar: string | null }>;
  workspaces?: string[];
} = {}) {
  const workspaces = deps.workspaces ?? [];
  return new ChannelWorkspaceLabelService({
    pathSandbox: { getWorkspaceRoot: () => root },
    sessionRepo: { listWorkspacesByUser: vi.fn(async () => workspaces) },
    feishuBotName: deps.feishuBotName,
    feishuBotAvatar: deps.feishuBotAvatar,
    feishuChatMeta: deps.feishuChatMeta,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('ChannelWorkspaceLabelService', () => {
  it('私聊返回机器人名称/头像、群聊返回群名称/群头像，按本人可见性过滤', async () => {
    const root = makeRoot();
    const groupDir = join(root, 'feishu-chat', '2', 'oc_group_a');
    mkdirSync(groupDir, { recursive: true });
    mkdirSync(join(root, 'feishu-chat', '2', 'private-7'), { recursive: true });
    mkdirSync(join(root, 'feishu-chat', '2', 'private-8'), { recursive: true });
    mkdirSync(join(root, 'dingtalk-chat', '3', 'p2p-7'), { recursive: true });

    const service = makeService(root, {
      workspaces: [groupDir],
      feishuBotName: async (botId) => (botId === '2' ? '梁子' : null),
      feishuBotAvatar: async (botId) => (botId === '2' ? 'https://cdn/bot.png' : null),
      feishuChatMeta: async (_botId, chatId) => (chatId === 'oc_group_a'
        ? { title: 'VTN研发群', avatar: 'https://cdn/group.png' }
        : { title: null, avatar: null }),
    });

    const labels = await service.list(7);
    expect(labels).toEqual([
      { path: groupDir, name: 'VTN研发群', avatar: 'https://cdn/group.png' },
      { path: join(root, 'feishu-chat', '2', 'private-7'), name: '梁子', avatar: 'https://cdn/bot.png' },
    ]);
    // 他人私聊（private-8）、未参与群、钉钉条目均不下发。
    expect(labels.some((l) => l.path.includes('private-8'))).toBe(false);
    expect(labels.some((l) => l.path.includes('dingtalk-chat'))).toBe(false);
  });

  it('名称解析失败但头像可用时仍下发（name 为空串）', async () => {
    const root = makeRoot();
    const groupDir = join(root, 'feishu-chat', '2', 'oc_group_a');
    mkdirSync(groupDir, { recursive: true });
    const service = makeService(root, {
      workspaces: [groupDir],
      feishuChatMeta: async () => ({ title: null, avatar: 'https://cdn/group.png' }),
    });
    expect(await service.list(7)).toEqual([{ path: groupDir, name: '', avatar: 'https://cdn/group.png' }]);
  });

  it('头像解析失败只丢 avatar 字段，不影响名称', async () => {
    const root = makeRoot();
    mkdirSync(join(root, 'feishu-chat', '2', 'private-7'), { recursive: true });
    const service = makeService(root, {
      feishuBotName: async () => '梁子',
      feishuBotAvatar: async () => { throw new Error('permission denied'); },
    });
    expect(await service.list(7)).toEqual([
      { path: join(root, 'feishu-chat', '2', 'private-7'), name: '梁子' },
    ]);
  });

  it('未装配名称/头像解析时返回空表（不抛错）', async () => {
    const root = makeRoot();
    mkdirSync(join(root, 'feishu-chat', '2', 'private-7'), { recursive: true });
    const service = makeService(root);
    expect(await service.list(7)).toEqual([]);
  });
});
