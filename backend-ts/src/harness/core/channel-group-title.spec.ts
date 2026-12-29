import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createChannelGroupTitleLookup } from './channel-group-title.js';

describe('createChannelGroupTitleLookup', () => {
  const root = '/ws';

  it('飞书群工作区解码 accountId / chatId 后查群名称', async () => {
    const feishuGroupTitle = vi.fn(async () => ' 飞书测试群 ');
    const lookup = createChannelGroupTitleLookup({ workspaceRoot: root, feishuGroupTitle });
    const title = await lookup.titleOf(join(root, 'feishu-chat', '2', encodeURIComponent('oc_group/1')));
    expect(title).toBe('飞书测试群');
    expect(feishuGroupTitle).toHaveBeenCalledWith('2', 'oc_group/1');
  });

  it('钉钉群工作区解码 botId / conversationId 后查群名称', async () => {
    const dingtalkGroupTitle = vi.fn(async () => '钉钉测试群');
    const lookup = createChannelGroupTitleLookup({ workspaceRoot: root, dingtalkGroupTitle });
    const title = await lookup.titleOf(join(root, 'dingtalk-chat', '3', 'cid_group_1'));
    expect(title).toBe('钉钉测试群');
    expect(dingtalkGroupTitle).toHaveBeenCalledWith(3, 'cid_group_1');
  });

  it('私聊与普通工作区不查询', async () => {
    const feishuGroupTitle = vi.fn(async () => 'x');
    const dingtalkGroupTitle = vi.fn(async () => 'x');
    const lookup = createChannelGroupTitleLookup({ workspaceRoot: root, feishuGroupTitle, dingtalkGroupTitle });
    for (const workspace of [
      join(root, 'feishu-chat', '2', 'private-9'),
      join(root, 'dingtalk-chat', '3', 'p2p-9'),
      join(root, 'project', 'demo'),
      join(root, 'feishu-chat', '2'),
    ]) {
      expect(await lookup.titleOf(workspace)).toBeNull();
    }
    expect(feishuGroupTitle).not.toHaveBeenCalled();
    expect(dingtalkGroupTitle).not.toHaveBeenCalled();
  });

  it('查询抛错或返回空白时降级为 null', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const throwing = createChannelGroupTitleLookup({
      workspaceRoot: root,
      feishuGroupTitle: async () => { throw new Error('feishu down'); },
    });
    expect(await throwing.titleOf(join(root, 'feishu-chat', '2', 'oc_group_1'))).toBeNull();
    const blank = createChannelGroupTitleLookup({
      workspaceRoot: root,
      dingtalkGroupTitle: async () => '   ',
    });
    expect(await blank.titleOf(join(root, 'dingtalk-chat', '3', 'cid_group_1'))).toBeNull();
    warn.mockRestore();
  });
});
