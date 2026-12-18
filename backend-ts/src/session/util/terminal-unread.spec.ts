import { describe, expect, it } from 'vitest';
import { countsUnreadOnTerminal } from './terminal-unread.js';

describe('countsUnreadOnTerminal', () => {
  it('通道 / 哨兵来源终态不计未读', () => {
    for (const source of ['feishu', 'dingtalk', 'weixin', 'signal']) {
      expect(countsUnreadOnTerminal({ source, projectKey: 'my-project' }), `source=${source}`).toBe(false);
    }
  });

  it('人工来源即使在通道工作区里也计未读', () => {
    for (const source of ['desktop', 'web', 'cli', 'android', 'embed', 'openapi', 'mobile']) {
      expect(countsUnreadOnTerminal({ source, projectKey: 'feishu-chat-2-oc_group' }), `source=${source}`).toBe(true);
      // 私聊 projectKey 与机器人私聊同形，有 source 时不再按 key 排除
      expect(countsUnreadOnTerminal({ source, projectKey: 'feishu-2-private-51' }), `private source=${source}`).toBe(true);
      expect(countsUnreadOnTerminal({ source, projectKey: 'dingtalk-2-private-9' }), `dingtalk source=${source}`).toBe(true);
    }
  });

  it('未写 source 的历史通道会话按固定 projectKey 兜住', () => {
    expect(countsUnreadOnTerminal({ source: null, projectKey: 'feishu-1-private-2' })).toBe(false);
    expect(countsUnreadOnTerminal({ source: null, projectKey: 'dingtalk-1-private-2' })).toBe(false);
    expect(countsUnreadOnTerminal({ source: null, projectKey: 'weixin-bot' })).toBe(false);
  });

  it('来源未知 / 群聊 projectKey 一律计未读', () => {
    expect(countsUnreadOnTerminal({})).toBe(true);
    expect(countsUnreadOnTerminal({ source: null, projectKey: 'oc_group' })).toBe(true);
  });
});
