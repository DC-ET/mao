import { describe, expect, it, vi } from 'vitest';
import { createFeishuSessionHelper, createPinnedSessionAdapter } from './feishu-session.js';
import type { FeishuInboundContext } from './feishu/types.js';

function makeContext(overrides: Partial<FeishuInboundContext> = {}): FeishuInboundContext {
  return {
    eventId: 'evt1', messageId: 'om_1', chatId: 'oc_group', chatType: 'group',
    senderId: 'ou_user', senderUnionId: 'on_user', senderType: 'user', messageType: 'text',
    text: 'hello', mentions: [], isBotMentioned: true, content: {}, rawEvent: {},
    accountId: '1', ...overrides,
  };
}

function makeHelper() {
  const refreshChatTitle = vi.fn();
  const helper = createFeishuSessionHelper({
    feishuBots: { findById: vi.fn(async () => null) } as never,
    sessionService: {} as never,
    sessionRepo: { updateFields: vi.fn() } as never,
    agentService: {} as never,
    modelService: {} as never,
    refreshChatTitle,
  });
  return { helper, refreshChatTitle };
}

describe('refreshFeishuChatTitle', () => {
  it('refreshes the group display name for group contexts', () => {
    const { helper, refreshChatTitle } = makeHelper();
    helper.refreshFeishuChatTitle('1', makeContext());
    expect(refreshChatTitle).toHaveBeenCalledWith('1', 'oc_group');
  });

  it('skips p2p contexts and missing chat ids', () => {
    const { helper, refreshChatTitle } = makeHelper();
    helper.refreshFeishuChatTitle('1', makeContext({ chatType: 'p2p' }));
    helper.refreshFeishuChatTitle('1', makeContext({ chatId: null }));
    expect(refreshChatTitle).not.toHaveBeenCalled();
  });
});

describe('createPinnedSessionAdapter', () => {
  const context = {
    eventId: 'evt1', messageId: 'om_1', chatId: 'oc_group', chatType: 'group' as const,
    senderId: 'ou_user', senderUnionId: 'on_user', senderType: 'user', messageType: 'text',
    text: 'hello', mentions: [], isBotMentioned: true, content: {}, rawEvent: {}, accountId: '1',
  };

  function makeDeps() {
    return {
      resolveFeishuUserId: vi.fn(async () => 42),
      applyFeishuBotConfig: vi.fn(async () => undefined),
      refreshFeishuChatTitle: vi.fn(),
    };
  }

  it('keeps all adapter side effects on the pinned path (R9 regression guard)', async () => {
    const deps = makeDeps();
    const pinnedSession = createPinnedSessionAdapter(deps);
    const session = await pinnedSession('1', context as never, 9, '/ws/group');
    // 三步副作用缺一不可：漏掉机器人热切换/群名称刷新会让所有非话题群消息静默回归。
    expect(deps.resolveFeishuUserId).toHaveBeenCalledWith('1', context);
    expect(deps.applyFeishuBotConfig).toHaveBeenCalledWith(9, 1, 42);
    expect(deps.refreshFeishuChatTitle).toHaveBeenCalledWith('1', context);
    // 钉住值与执行身份原样返回：不读新指针，workspace 为 null 时回落 null。
    expect(session).toEqual({ id: 9, workspace: '/ws/group', executionUserId: 42 });
    expect(await createPinnedSessionAdapter(makeDeps())('1', context as never, 9, null)).toEqual({ id: 9, workspace: null, executionUserId: 42 });
  });
});
