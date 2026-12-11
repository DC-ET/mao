import { describe, expect, it, vi } from 'vitest';
import { askDecision, JEV_DECISION_TIMEOUT_MS, type JevDecisionConfig } from './jev-decisions.client.js';

const cfg: JevDecisionConfig = {
  endpoint: 'https://decision.example.test/v1/systemone',
  model: 'jev-latest',
  apiKey: 'sk-decision',
};

const question = {
  key: 'probe',
  instructions: 'Is this tool call read-only?',
  criteria: { true: 'Read-only inspection', false: 'Any write or side effect' },
};

const state = { tool: 'read_file', arguments: { path: 'README.md' } };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

describe('askDecision（Jev Decisions 客户端）', () => {
  it('发送 Bearer 与 noul 问题，解析概率 / usage / 成本 / 上游模型', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      model: 'typesafe/jev-1.13',
      answers: { probe: { type: 'noul', noul: 0.12 } },
      usage: { input_tokens: 120, output_tokens: 1, total_tokens: 121, cost: 0.000018 },
    }));
    const result = await askDecision(cfg, question, state, { fetchImpl });

    expect(result).toEqual({
      probability: 0.12,
      model: 'typesafe/jev-1.13',
      usage: { promptTokens: 120, completionTokens: 1, totalTokens: 121 },
      costMicros: 18,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(cfg.endpoint);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-decision');
    expect(JSON.parse(String(init.body))).toEqual({
      model: 'jev-latest',
      state,
      questions: {
        probe: {
          type: 'noul',
          instructions: question.instructions,
          criteria: question.criteria,
        },
      },
    });
  });

  it('上游未返回 model 时回落请求模型', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      answers: { probe: { type: 'noul', noul: 0.5 } },
    }));
    const result = await askDecision(cfg, question, state, { fetchImpl });
    expect(result.model).toBe('jev-latest');
    expect(result.usage).toBeNull();
    expect(result.costMicros).toBeNull();
  });

  it('响应头返回后响应体停滞：超时同样生效（不会挂到 undici 默认超时）', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      return {
        status: 200,
        text: () => new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(abortError()), { once: true });
        }),
      } as unknown as Response;
    });

    await expect(
      askDecision(cfg, question, state, { timeoutMs: 20, fetchImpl }),
    ).rejects.toThrow('决策接口超时');
  });

  it('请求阶段网络异常归一为可读错误', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(askDecision(cfg, question, state, { fetchImpl }))
      .rejects.toThrow('决策接口请求失败: ECONNREFUSED');
  });

  it('401 / 403 提示 Key 无效或无权限', async () => {
    const unauthorized = vi.fn(async () => jsonResponse({ error: 'invalid key' }, 401));
    await expect(askDecision(cfg, question, state, { fetchImpl: unauthorized }))
      .rejects.toThrow('决策 API Key 无效或无权限（HTTP 401）');

    const forbidden = vi.fn(async () => jsonResponse({}, 403));
    await expect(askDecision(cfg, question, state, { fetchImpl: forbidden }))
      .rejects.toThrow('决策 API Key 无效或无权限（HTTP 403）');
  });

  it('非 2xx 带上游错误片段', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 'model not found' } }, 404));
    await expect(askDecision(cfg, question, state, { fetchImpl }))
      .rejects.toThrow('决策接口返回 HTTP 404：model not found');
  });

  it('响应不符合决策协议时报畸形响应', async () => {
    const missingAnswer = vi.fn(async () => jsonResponse({ answers: {} }));
    await expect(askDecision(cfg, question, state, { fetchImpl: missingAnswer }))
      .rejects.toThrow('决策接口已连通，但响应不符合决策协议');

    const outOfRange = vi.fn(async () => jsonResponse({
      answers: { probe: { type: 'noul', noul: 1.2 } },
    }));
    await expect(askDecision(cfg, question, state, { fetchImpl: outOfRange }))
      .rejects.toThrow('响应不符合决策协议');
  });

  it('缺少配置时在发请求前拒绝', async () => {
    const fetchImpl = vi.fn();
    await expect(askDecision({ ...cfg, endpoint: ' ' }, question, state, { fetchImpl }))
      .rejects.toThrow('决策端点不能为空');
    await expect(askDecision({ ...cfg, endpoint: 'decision.example.test' }, question, state, { fetchImpl }))
      .rejects.toThrow('决策端点需以 http:// 或 https:// 开头');
    await expect(askDecision({ ...cfg, model: '' }, question, state, { fetchImpl }))
      .rejects.toThrow('决策模型名不能为空');
    await expect(askDecision({ ...cfg, apiKey: ' ' }, question, state, { fetchImpl }))
      .rejects.toThrow('决策 API Key 不能为空');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('默认超时 10 秒', () => {
    expect(JEV_DECISION_TIMEOUT_MS).toBe(10_000);
  });
});
