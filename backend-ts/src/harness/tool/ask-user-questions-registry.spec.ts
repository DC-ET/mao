import { describe, expect, it } from 'vitest';
import { AskUserQuestionsRegistry } from './ask-user-questions-registry.js';

describe('AskUserQuestionsRegistry', () => {
  it('waitForAnswerReturnsStructuredResultOnClientAnswer', async () => {
    const registry = new AskUserQuestionsRegistry();
    const requestId = registry.register(11, [{ id: 'q1' }], null);
    const waiting = registry.waitForAnswer(11, requestId);
    expect(registry.complete(11, requestId, '{"answers":[{"id":"a"}]}')).toBe(true);
    const result = await waiting;
    expect(result).toEqual({ answered: true, cancelled: false, resultJson: '{"answers":[{"id":"a"}]}' });
  });

  it('waitForAnswerMarksCancelledWhenSessionFailsAll', async () => {
    const registry = new AskUserQuestionsRegistry();
    const requestId = registry.register(11, [{ id: 'q1' }], null);
    const waiting = registry.waitForAnswer(11, requestId);
    registry.failAllForSession(11);
    const result = await waiting;
    // 会话停止/中止走 resolve 通道，但必须带取消标记供 dispatcher 广播事件
    expect(result.answered).toBe(true);
    expect(result.cancelled).toBe(true);
    expect(JSON.parse(result.resultJson)).toMatchObject({ error: 'Session cancelled', cancelled: true });
  });

  it('waitForAnswerReportsMissingEntryWithoutCancel', async () => {
    const registry = new AskUserQuestionsRegistry();
    const result = await registry.waitForAnswer(11, 'missing');
    expect(result).toMatchObject({ answered: false, cancelled: false });
    expect(JSON.parse(result.resultJson)).toHaveProperty('error');
  });

  it('preferredRequestId uses toolCallId when safe, falls back UUID when empty/invalid/too long', () => {
    const registry = new AskUserQuestionsRegistry();
    expect(registry.register(11, [], null, 'call_abc-1:2.3')).toBe('call_abc-1:2.3');
    expect(registry.getPendingForSession(11).map((p) => p.requestId)).toEqual(['call_abc-1:2.3']);

    const emptyId = registry.register(11, [], null, '');
    expect(emptyId).not.toBe('');
    expect(emptyId).toMatch(/^[0-9a-f-]{36}$/);

    const slashId = registry.register(11, [], null, 'a/b');
    expect(slashId).not.toBe('a/b');
    expect(slashId).toMatch(/^[0-9a-f-]{36}$/);

    const longId = registry.register(11, [], null, 'a'.repeat(129));
    expect(longId).toMatch(/^[0-9a-f-]{36}$/);
    const dotId = registry.register(11, [], null, '.');
    expect(dotId).toMatch(/^[0-9a-f-]{36}$/);
    const dotDotId = registry.register(12, [], null, '..');
    expect(dotDotId).toMatch(/^[0-9a-f-]{36}$/);
    expect(registry.getPendingForSession(11)).toHaveLength(5);
  });

  it('duplicate preferredRequestId on same session falls back to a random UUID', () => {
    const registry = new AskUserQuestionsRegistry();
    const first = registry.register(11, [], null, 'dup-id');
    const second = registry.register(11, [], null, 'dup-id');
    expect(first).toBe('dup-id');
    expect(second).not.toBe('dup-id');
    expect(registry.getPendingForSession(11).map((p) => p.requestId)).toEqual(['dup-id', second]);
  });
});
