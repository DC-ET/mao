import { describe, expect, it } from 'vitest';
import { isDingtalkChannelSession } from './dingtalk-channel-tool.js';
import { isFeishuChannelSession } from './feishu-channel-tool.js';

describe('isFeishuChannelSession', () => {
  it('有 source 时只认 feishu，通道工作区里的客户端会话不是飞书会话', () => {
    expect(isFeishuChannelSession('feishu-2-private-51', '/opt/mao-data/workspace/feishu-chat/2/private-51', 'web')).toBe(false);
    expect(isFeishuChannelSession('feishu-chat-2-oc_group', '/opt/mao-data/workspace/feishu-chat/2/oc_group', 'desktop')).toBe(false);
    expect(isFeishuChannelSession('my-project', '/ws/my-project', 'feishu')).toBe(true);
    expect(isFeishuChannelSession('feishu-2-private-51', '/opt/mao-data/workspace/feishu-chat/2/private-51', 'android')).toBe(false);
  });

  it('未传 source 时仍按 projectKey / workspace 兜底', () => {
    expect(isFeishuChannelSession('feishu-2-private-51', null)).toBe(true);
    expect(isFeishuChannelSession('oc_group', '/opt/mao-data/workspace/feishu-chat/2/oc_group')).toBe(true);
    expect(isFeishuChannelSession('feishu-2-private-51', '/ws', null)).toBe(true);
    expect(isFeishuChannelSession('feishu-2-private-51', '/ws', '')).toBe(true);
    expect(isFeishuChannelSession('my-project', '/ws/my-project')).toBe(false);
  });
});

describe('isDingtalkChannelSession', () => {
  it('有 source 时只认 dingtalk，通道工作区里的客户端会话不是钉钉会话', () => {
    expect(isDingtalkChannelSession('dingtalk-2-private-9', '/opt/mao-data/workspace/dingtalk-chat/2/p2p-9', 'web')).toBe(false);
    expect(isDingtalkChannelSession('my-project', '/ws/my-project', 'dingtalk')).toBe(true);
    expect(isDingtalkChannelSession('dingtalk-chat-2-cid', '/opt/mao-data/workspace/dingtalk-chat/2/cid', 'desktop')).toBe(false);
  });

  it('未传 source 时仍按 projectKey / workspace 兜底', () => {
    expect(isDingtalkChannelSession('dingtalk-2-private-9', null)).toBe(true);
    expect(isDingtalkChannelSession('cid', '/data/workspace/dingtalk-chat/2/cid')).toBe(true);
    expect(isDingtalkChannelSession('dingtalk-2-private-9', '/ws', null)).toBe(true);
    expect(isDingtalkChannelSession('my-project', '/ws')).toBe(false);
  });
});
