import { describe, expect, it } from 'vitest';
import { collectRecentApprovalCalls } from './recent-approval-calls.js';
import type { ChatMessage } from '../llm/chat-request.js';

function call(id: string, tool: string, args: string) {
  return { id, function: { name: tool, arguments: args } };
}

function msg(role: ChatMessage['role'], toolCalls?: ReturnType<typeof call>[]): ChatMessage {
  return { role, content: '', ...(toolCalls ? { toolCalls } : {}) } as ChatMessage;
}

describe('云端审批历史快照（最近 5 次需审批调用）', () => {
  it('倒序取需审调用并恢复时间正序；免审动作过滤', () => {
    const messages: ChatMessage[] = [
      msg('assistant', [call('1', 'read_file', '{"path":"a"}')]), // 免审
      msg('assistant', [call('2', 'shell', '{"action":"exec","command":"c1"}')]),
      msg('assistant', [call('3', 'shell', '{"action":"list"}')]), // 免审
      msg('assistant', [call('4', 'shell', '{"action":"exec","command":"c2"}')]),
      msg('assistant', [call('5', 'mcp_call', '{"server":"s","tool":"t","arguments":{}}')]),
    ];
    const picked = collectRecentApprovalCalls(messages, new Set());
    expect(picked.map((c) => (c.arguments as { command?: string }).command ?? c.tool)).toEqual(['c1', 'c2', 'mcp_call']);
    expect(picked[0].tool).toBe('shell');
    expect(picked[2].tool).toBe('mcp_call');
  });

  it('整批待执行 ID 排除（防同批自引用）', () => {
    const messages: ChatMessage[] = [
      msg('assistant', [
        call('a', 'shell', '{"action":"exec","command":"in-batch-1"}'),
        call('b', 'shell', '{"action":"exec","command":"in-batch-2"}'),
      ]),
      msg('assistant', [call('c', 'shell', '{"action":"exec","command":"older"}')]),
    ];
    const picked = collectRecentApprovalCalls(messages, new Set(['a', 'b']));
    expect(picked).toHaveLength(1);
    expect((picked[0].arguments as { command: string }).command).toBe('older');
  });

  it('上限 5 条；不足时少传；无 TOOL 消息返回空', () => {
    const many = Array.from({ length: 9 }, (_, i) =>
      msg('assistant', [call(`k${i}`, 'shell', `{"action":"exec","command":"c${i}"}`)]));
    expect(collectRecentApprovalCalls(many, new Set())).toHaveLength(5);
    const picked = collectRecentApprovalCalls(many, new Set());
    expect((picked[0].arguments as { command: string }).command).toBe('c4');
    expect((picked[4].arguments as { command: string }).command).toBe('c8');

    expect(collectRecentApprovalCalls([msg('user', ), msg('assistant')], new Set())).toHaveLength(0);
  });

  it('压缩后不足五次就少传，不跨边界补齐', () => {
    const messages: ChatMessage[] = [
      msg('assistant', [call('x', 'shell', '{"action":"exec","command":"after-compaction"}')]),
    ];
    expect(collectRecentApprovalCalls(messages, new Set())).toHaveLength(1);
  });
});
