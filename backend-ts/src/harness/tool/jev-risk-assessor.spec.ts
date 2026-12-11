import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JevRiskAssessor } from './jev-risk-assessor.js';
import type { DecisionModelResolver } from './decision-model-resolver.js';

describe('JevRiskAssessor', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function resolver(overrides: { endpoint?: string; model?: string; apiKey?: string; modelRowId?: number } = {}) {
    const config = overrides.apiKey === ''
      ? null
      : {
        modelRowId: overrides.modelRowId ?? 12,
        endpoint: overrides.endpoint ?? 'https://api.typesafe.ai/v1/systemone',
        model: overrides.model ?? 'jev-latest',
        apiKey: overrides.apiKey ?? 'test-key',
      };
    return { resolve: vi.fn(async () => config) } as unknown as DecisionModelResolver;
  }

  function okResponse(probability: number) {
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'jev-1.13.0',
        answers: { high_risk: { type: 'noul', noul: probability } },
        usage: { input_tokens: 427, output_tokens: 22 },
      }),
      text: async () => JSON.stringify({
        model: 'jev-1.13.0',
        answers: { high_risk: { type: 'noul', noul: probability } },
        usage: { input_tokens: 427, output_tokens: 22 },
      }),
    } as unknown as Response;
  }

  it('returns not-configured when no decision model is selected', async () => {
    const assessor = new JevRiskAssessor(resolver({ apiKey: '' }));
    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{"command":"ls"}' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('decision model not configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('records a successful upstream call with usage, model and attribution', async () => {
    fetchMock.mockResolvedValue(okResponse(0.03));
    const record = vi.fn(async () => {});
    const assessor = new JevRiskAssessor(resolver(), { record });

    const result = await assessor.assessRisk({
      toolName: 'shell', argumentsJson: '{"command":"ls"}', userId: 9, sessionId: 7, agentId: 3,
    });

    expect(result.ok).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({
      userId: 9,
      sessionId: 7,
      agentId: 3,
      configuredModel: 'jev-latest',
      modelId: 12,
      responseModel: 'jev-1.13.0',
      usage: { promptTokens: 427, completionTokens: 22, totalTokens: 449 },
      costMicros: null,
      success: true,
      errorMessage: null,
    });
    expect(record.mock.calls[0]![0].durationMs).toEqual(expect.any(Number));
  });

  it('records reported upstream cost in micros', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        model: 'jev-1.13.0',
        answers: { high_risk: { type: 'noul', noul: 0.2 } },
        usage: { input_tokens: 10, output_tokens: 2, cost: 0.0012 },
      }),
      json: async () => ({}),
    } as unknown as Response);
    const record = vi.fn(async () => {});
    const assessor = new JevRiskAssessor(resolver(), { record });
    await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' });
    expect(record.mock.calls[0]![0].costMicros).toBe(1200);
  });

  it('records failures with upstreamAttempted and error message', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' } as unknown as Response);
    const record = vi.fn(async () => {});
    const assessor = new JevRiskAssessor(resolver(), { record });
    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' });
    expect(result.ok).toBe(false);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ success: false, errorMessage: expect.stringContaining('500') }));
  });

  it('swallows recorder failures and still returns the JEV result', async () => {
    fetchMock.mockResolvedValue(okResponse(0.03));
    const record = vi.fn(async () => { throw new Error('db down'); });
    const assessor = new JevRiskAssessor(resolver(), { record });

    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' });

    expect(result.ok).toBe(true);
    expect(result.highRisk).toBe(false);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('marks low risk below threshold', async () => {
    fetchMock.mockResolvedValue(okResponse(0.03));
    const assessor = new JevRiskAssessor(resolver());
    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{"command":"ls"}' });
    expect(result).toMatchObject({ ok: true, highRisk: false, probability: 0.03 });
  });

  it('marks high risk at or above threshold 0.3', async () => {
    const assessor = new JevRiskAssessor(resolver());
    fetchMock.mockResolvedValue(okResponse(0.29));
    expect((await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' })).highRisk).toBe(false);
    fetchMock.mockResolvedValue(okResponse(0.3));
    expect((await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' })).highRisk).toBe(true);
    fetchMock.mockResolvedValue(okResponse(0.98));
    expect((await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' })).highRisk).toBe(true);
  });

  it('sends configured endpoint and model with bearer auth', async () => {
    fetchMock.mockResolvedValue(okResponse(0.5));
    const assessor = new JevRiskAssessor(resolver({
      endpoint: 'https://openrouter.ai/api/alpha/decisions',
      model: 'typesafe/jev-1.13',
      apiKey: 'sk-or-test',
    }));
    await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{"command":"rm -rf /"}' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://openrouter.ai/api/alpha/decisions');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-or-test');
    const body = JSON.parse(String(init.body)) as { model: string; state: { arguments: { command: string } } };
    expect(body.model).toBe('typesafe/jev-1.13');
    expect(body.state.arguments.command).toBe('rm -rf /');
  });

  it('returns ok=false on http error', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => 'unauthorized' } as unknown as Response);
    const assessor = new JevRiskAssessor(resolver());
    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('HTTP 401');
  });

  it('returns ok=false on unparseable response', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ answers: { high_risk: { type: 'choice', choice: 'yes' } } }),
    } as unknown as Response);
    const assessor = new JevRiskAssessor(resolver());
    expect((await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' })).ok).toBe(false);
  });

  it('returns ok=false when fetch throws', async () => {
    fetchMock.mockRejectedValue(new Error('network down'));
    const assessor = new JevRiskAssessor(resolver());
    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('network down');
  });

  it('returns ok=false when resolver fails', async () => {
    const failing = { resolve: vi.fn(async () => { throw new Error('db down'); }) } as unknown as DecisionModelResolver;
    const assessor = new JevRiskAssessor(failing);
    const result = await assessor.assessRisk({ toolName: 'shell', argumentsJson: '{}' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('decision model resolve failed');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('passes raw string state when argumentsJson is not valid JSON', async () => {
    fetchMock.mockResolvedValue(okResponse(0.1));
    const assessor = new JevRiskAssessor(resolver());
    await assessor.assessRisk({ toolName: 'shell', argumentsJson: 'not-json' });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(String(init.body)) as { state: { arguments: unknown } };
    expect(body.state.arguments).toBe('not-json');
  });
});
