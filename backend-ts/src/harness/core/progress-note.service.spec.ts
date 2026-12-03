import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest, ChatResponse, LlmAdapter, LlmModelConfig } from '../llm/chat-request.js';
import { AtomicBoolean } from '../atomic-boolean.js';
import { LlmCallContext } from '../../usage/llm-call-context.js';
import type { AgentEventListener, ProgressNote } from './agent-event-listener.js';
import { ProgressNoteService } from './progress-note.service.js';
import { PROGRESS_NOTE_PROMPT, PROGRESS_NOTE_TIMEOUT_MS } from './progress-note.js';

const REQUEST = {
  model: 'gpt-test',
  messages: [{ role: 'user', content: '帮我查一下' }],
  stream: true,
} as unknown as ChatRequest;
const MODEL = { model: 'gpt-test' } as unknown as LlmModelConfig;

function stubAdapter(chat: LlmAdapter['chat']): LlmAdapter {
  return { chat } as unknown as LlmAdapter;
}

function stubActivity(recordProgressNote = vi.fn(async () => ({ id: 42 }))) {
  return { recordProgressNote } as unknown as ConstructorParameters<typeof ProgressNoteService>[1];
}

function stubListener(): AgentEventListener & { notes: ProgressNote[] } {
  const notes: ProgressNote[] = [];
  return {
    notes,
    onContentDelta: () => {},
    onToolCallStart: () => {},
    onToolCallResult: () => {},
    onMessageEnd: () => {},
    onError: () => {},
    onProgressNote: (note) => notes.push(note),
  };
}

function generate(
  service: ProgressNoteService,
  overrides: Partial<Parameters<ProgressNoteService['generate']>[0]> = {},
): Promise<string | null> {
  return service.generate({
    sessionId: 7,
    request: REQUEST,
    modelConfig: MODEL,
    listener: stubListenerHolder.listener,
    round: 16,
    anchorMsgId: 900,
    cancelFlag: null,
    userId: 3,
    agentId: 5,
    ...overrides,
  });
}

/** generate 默认建一个新 listener；需要断言通知内容时由调用方覆盖。 */
type NotingListener = AgentEventListener & { notes: ProgressNote[] };

const stubListenerHolder: { listener: NotingListener } = { listener: stubListener() };

afterEach(() => {
  vi.useRealTimers();
  stubListenerHolder.listener = stubListener();
});

describe('progress-note.service', () => {
  it('清洗后落库，并把行 id 带回实时通知', async () => {
    const chat = vi.fn(async () => ({ choices: [{ message: { content: '# 进展：正在查日志' } }] }));
    const recordProgressNote = vi.fn(async () => ({ id: 4242 }));
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity(recordProgressNote));
    const listener = stubListener();
    stubListenerHolder.listener = listener;

    await generate(service);

    expect(recordProgressNote).toHaveBeenCalledWith(7, '正在查日志', 900, 16);
    expect(listener.notes).toEqual([{ id: 4242, text: '正在查日志', round: 16, anchorMsgId: 900 }]);
  });

  it('非流式 chat 带上 session_progress 场景与身份', async () => {
    let seen: ReturnType<typeof LlmCallContext.get> | undefined;
    const chat = vi.fn(async () => {
      seen = LlmCallContext.get();
      return { choices: [{ message: { content: '正在编译' } }] };
    });
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity());

    await generate(service, { sessionId: 77, userId: 9, agentId: 11 });

    expect(seen?.scene).toBe('session_progress');
    expect(seen?.sessionId).toBe(77);
    expect(seen?.userId).toBe(9);
    expect(seen?.agentId).toBe(11);
  });

  it('旁路请求关流式并附带 synthetic user（与主请求同前缀）', async () => {
    let sent: ChatRequest | undefined;
    const chat = vi.fn(async (req: ChatRequest) => {
      sent = req;
      return { choices: [{ message: { content: 'ok' } }] };
    });
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity());

    await generate(service);

    expect(sent?.stream).toBe(false);
    expect(sent?.messages).toHaveLength(REQUEST.messages!.length + 1);
    const tail = sent!.messages![sent!.messages!.length - 1];
    expect(String(tail.content)).toContain(PROGRESS_NOTE_PROMPT);
  });

  it('增量播报：上次文本与覆盖轮次进入尾部 prompt，成功后回传文本', async () => {
    let sent: ChatRequest | undefined;
    const chat = vi.fn(async (req: ChatRequest) => {
      sent = req;
      return { choices: [{ message: { content: '刚跑完集成测试，接下来发布' } }] };
    });
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity());

    const text = await generate(service, {
      previousNote: '已完成代码改造',
      previousRound: 15,
      roundFrom: 16,
      roundTo: 30,
    });

    expect(text).toBe('刚跑完集成测试，接下来发布');
    const tail = sent!.messages![sent!.messages!.length - 1];
    const content = String(tail.content);
    expect(content).toContain('已完成代码改造');
    expect(content).toContain('第 16–30 轮');
    expect(content).toContain('不要重复已经播报过的内容');
    // 生成参数沿用主请求（不再另设 temperature / reasoning / thinking）
    expect(sent?.temperature).toBeUndefined();
    expect(sent?.reasoning).toBeUndefined();
    expect(sent?.thinking).toBeUndefined();
  });

  it('清洗后为空：不落库、不通知', async () => {
    const recordProgressNote = vi.fn(async () => ({ id: 1 }));
    const service = new ProgressNoteService(stubAdapter(vi.fn(async () => ({ choices: [{ message: { content: '   ' } }] }))), stubActivity(recordProgressNote));

    await generate(service);

    expect(recordProgressNote).not.toHaveBeenCalled();
    expect(stubListenerHolder.listener.notes).toEqual([]);
  });

  it('ContentPart 数组响应拼接 text 段', async () => {
    const chat = vi.fn(async () => ({
      choices: [{ message: { content: [{ type: 'text', text: '正在' }, { type: 'text', text: '部署' }] } }],
    }));
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity());
    const listener = stubListener();
    stubListenerHolder.listener = listener;

    await generate(service);

    expect(listener.notes[0]?.text).toBe('正在部署');
  });

  it('响应无 content：不落库、不通知', async () => {
    const recordProgressNote = vi.fn(async () => ({ id: 1 }));
    const service = new ProgressNoteService(stubAdapter(vi.fn(async () => ({ choices: [{ message: {} }] }))), stubActivity(recordProgressNote));

    await generate(service);

    expect(recordProgressNote).not.toHaveBeenCalled();
    expect(stubListenerHolder.listener.notes).toEqual([]);
  });

  it('落库失败仅记 warn：id 置 null 但实时通知照发', async () => {
    const recordProgressNote = vi.fn(async () => { throw new Error('db down'); });
    const service = new ProgressNoteService(stubAdapter(vi.fn(async () => ({ choices: [{ message: { content: '正在查日志' } }] }))), stubActivity(recordProgressNote));
    const listener = stubListener();
    stubListenerHolder.listener = listener;

    await generate(service);

    expect(listener.notes).toEqual([{ id: null, text: '正在查日志', round: 16, anchorMsgId: 900 }]);
  });

  it('sessionId 为 null：不落库，实时通知照发', async () => {
    const recordProgressNote = vi.fn(async () => ({ id: 1 }));
    const service = new ProgressNoteService(stubAdapter(vi.fn(async () => ({ choices: [{ message: { content: '正在查日志' } }] }))), stubActivity(recordProgressNote));

    await generate(service, { sessionId: null });

    expect(recordProgressNote).not.toHaveBeenCalled();
    expect(stubListenerHolder.listener.notes).toHaveLength(1);
  });

  it('未装配 activityService：不落库，实时通知照发', async () => {
    const service = new ProgressNoteService(stubAdapter(vi.fn(async () => ({ choices: [{ message: { content: '正在查日志' } }] }))), null);

    await generate(service);

    expect(stubListenerHolder.listener.notes).toHaveLength(1);
  });

  it('落库后调用前取消：丢弃通知（已落库的行保留）', async () => {
    const cancelFlag = new AtomicBoolean(false);
    const recordProgressNote = vi.fn(async () => {
      cancelFlag.set(true);
      return { id: 5 };
    });
    const service = new ProgressNoteService(stubAdapter(vi.fn(async () => ({ choices: [{ message: { content: '正在查日志' } }] }))), stubActivity(recordProgressNote));
    const listener = stubListener();
    stubListenerHolder.listener = listener;

    await generate(service, { cancelFlag });

    expect(recordProgressNote).toHaveBeenCalled();
    expect(listener.notes).toEqual([]);
  });

  it('LLM 调用抛错：全捕获，不通知不抛出', async () => {
    const chat = vi.fn(async () => { throw new Error('provider 500'); });
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity());
    const listener = stubListener();
    stubListenerHolder.listener = listener;

    await expect(generate(service)).resolves.toBeNull();
    expect(listener.notes).toEqual([]);
  });

  it('45s 超时中止旁路调用：不通知、不置会话取消标志', async () => {
    vi.useFakeTimers();
    const cancelFlag = new AtomicBoolean(false);
    const chat = vi.fn((_req: ChatRequest, _model: LlmModelConfig, flag?: { get(): boolean } | null): Promise<ChatResponse> =>
      new Promise<ChatResponse>((_resolve, reject) => {
        const timer = setInterval(() => {
          if (flag?.get()) {
            clearInterval(timer);
            reject(new Error('aborted'));
          }
        }, 10);
      }),
    );
    const recordProgressNote = vi.fn(async () => ({ id: 1 }));
    const service = new ProgressNoteService(stubAdapter(chat), stubActivity(recordProgressNote));
    const listener = stubListener();
    stubListenerHolder.listener = listener;

    const done = generate(service, { cancelFlag });
    await vi.advanceTimersByTimeAsync(PROGRESS_NOTE_TIMEOUT_MS + 50);
    await expect(done).resolves.toBeNull();

    expect(listener.notes).toEqual([]);
    expect(recordProgressNote).not.toHaveBeenCalled();
    // 超时只用本地标志：会话级取消标志绝不被旁路超时置位
    expect(cancelFlag.get()).toBe(false);
  });
});
