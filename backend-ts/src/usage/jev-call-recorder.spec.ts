import { describe, expect, it, vi } from 'vitest';
import type { JevCallRecordInput } from '../harness/tool/jev-risk-assessor.js';
import { createJevCallRecorder } from './jev-call-recorder.js';
import { LlmCallContext, LLM_CALL_SCENES } from './llm-call-context.js';
import type { LlmCallRecordInput, LlmCallService } from './llm-call.service.js';

function stubService() {
  const record = vi.fn<(input: LlmCallRecordInput) => Promise<void>>(async () => {});
  return { record, service: { record } as unknown as LlmCallService };
}

const baseInput: JevCallRecordInput = {
  userId: 9,
  sessionId: 7,
  agentId: 3,
  configuredModel: 'jev-latest',
  responseModel: 'jev-1.13.0',
  usage: { promptTokens: 427, completionTokens: 22, totalTokens: 449 },
  costMicros: 18,
  success: true,
  errorMessage: null,
  durationMs: 821,
};

describe('createJevCallRecorder', () => {
  it('records with scene=jev_prefilter and upstream model/usage/cost', async () => {
    const { record, service } = stubService();
    await createJevCallRecorder(service).record(baseInput);

    expect(record).toHaveBeenCalledTimes(1);
    const input = record.mock.calls[0]![0];
    expect(input.stream).toBe(false);
    expect(input.success).toBe(true);
    expect(input.durationMs).toBe(821);
    expect(input.costMicros).toBe(18);
    expect(input.usage).toEqual({ promptTokens: 427, completionTokens: 22, totalTokens: 449 });
    expect(input.modelConfig).toEqual({
      id: undefined,
      name: 'jev-latest',
      provider: null,
      apiProtocol: 'jev-decisions',
      modelId: 'jev-1.13.0',
    });
  });

  it('records protocol as jev-decisions so protocol distribution does not show 未知', async () => {
    const { record, service } = stubService();
    await createJevCallRecorder(service).record(baseInput);

    const input = record.mock.calls[0]![0];
    // NULL 协议会被聚合 SQL 归 'unknown'（前端显示「未知」），Jev 直连 Decisions API
    // 必须带专属协议码，与场景分布的 jev_prefilter 行对得上。
    expect(input.modelConfig.apiProtocol).toBe('jev-decisions');
  });

  it('publishes user/session/agent through LlmCallContext so record can read them', async () => {
    let seen: ReturnType<typeof LlmCallContext.get>;
    const record = vi.fn(async (input: LlmCallRecordInput) => {
      seen = LlmCallContext.get();
      void input;
    });

    await createJevCallRecorder({ record } as unknown as LlmCallService).record(baseInput);

    expect(seen).toEqual({ scene: 'jev_prefilter', userId: 9, sessionId: 7, agentId: 3 });
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('keeps the scene constant in LLM_CALL_SCENES (no string drift)', async () => {
    const { service } = stubService();
    await createJevCallRecorder(service).record(baseInput);
    expect(LLM_CALL_SCENES.JEV_PREFILTER).toBe('jev_prefilter');
  });

  it('falls back to configured model, zero cost and failure fields when response lacks them', async () => {
    const { record, service } = stubService();
    await createJevCallRecorder(service).record({
      ...baseInput,
      responseModel: null,
      usage: null,
      costMicros: null,
      success: false,
      errorMessage: 'http 500',
    });

    const input = record.mock.calls[0]![0];
    expect(input.success).toBe(false);
    expect(input.errorMessage).toBe('http 500');
    expect(input.usage).toBeNull();
    // 旁路决策接口无 llm_model 价格兜底：未返回成本时显式 0，而不是 undefined/NULL 价格查询。
    expect(input.costMicros).toBe(0);
    expect(input.modelConfig).toMatchObject({ name: 'jev-latest', modelId: 'jev-latest' });
  });

  it('swallows a record failure instead of propagating it', async () => {
    const boom = vi.fn(async () => { throw new Error('db down'); });
    const recorder = createJevCallRecorder({ record: boom } as unknown as LlmCallService);

    await expect(recorder.record(baseInput)).resolves.toBeUndefined();
    expect(boom).toHaveBeenCalledTimes(1);
  });
});
