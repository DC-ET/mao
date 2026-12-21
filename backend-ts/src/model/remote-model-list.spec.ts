import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { fetchRemoteModelList } from './remote-model-list.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

describe('fetchRemoteModelList', () => {
  it('OpenAI 兼容：GET {baseUrl}/models 带 Bearer，解析 data[].id 并去重', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      data: [
        { id: 'gpt-4o' },
        { id: 'claude-x' },
        { id: 'gpt-4o' },
        { id: '  ' },
        { name: 'fallback-name' },
      ],
    }));
    const ids = await fetchRemoteModelList({
      baseUrl: 'https://api.example.test/v1/',
      apiProtocol: '',
      apiKey: 'sk-test',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      'https://api.example.test/v1/models',
      expect.objectContaining({ method: 'GET' }),
    );
    const headers = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-test');
    expect(ids).toEqual(['gpt-4o', 'claude-x', 'fallback-name']);
  });

  it('Anthropic：带 x-api-key 与 anthropic-version，兼容 models 数组与裸数组', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ models: [{ id: 'claude-sonnet' }] }));
    const ids = await fetchRemoteModelList({
      baseUrl: 'https://api.anthropic.test/v1',
      apiProtocol: 'anthropic',
      apiKey: 'sk-ant',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const headers = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].headers as Record<string, string>;
    expect(headers['x-api-key']).toBe('sk-ant');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(ids).toEqual(['claude-sonnet']);

    const arrayFetch = vi.fn(async () => jsonResponse(['m1', { id: 'm2' }]));
    await expect(fetchRemoteModelList({
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: '',
      apiKey: 'k',
      fetchImpl: arrayFetch as unknown as typeof fetch,
    })).resolves.toEqual(['m1', 'm2']);
  });

  it('上游非 2xx 时抛可读错误', async () => {
    const fetchImpl = vi.fn(async () => new Response('invalid key', { status: 401 }));
    await expect(fetchRemoteModelList({
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: '',
      apiKey: 'bad',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow(/拉取模型列表失败: HTTP 401/);
  });

  it('非 JSON 或无模型数组时报可读错误', async () => {
    const nonJson = vi.fn(async () => new Response('<html>oops</html>', { status: 200 }));
    await expect(fetchRemoteModelList({
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: '',
      apiKey: 'k',
      fetchImpl: nonJson as unknown as typeof fetch,
    })).rejects.toBeInstanceOf(BusinessException);

    const unknownShape = vi.fn(async () => jsonResponse({ ok: true }));
    await expect(fetchRemoteModelList({
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: '',
      apiKey: 'k',
      fetchImpl: unknownShape as unknown as typeof fetch,
    })).rejects.toThrow(/未返回可识别的模型列表/);
  });

  it('超时转成可读提示', async () => {
    const fetchImpl = vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    await expect(fetchRemoteModelList({
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: '',
      apiKey: 'k',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    })).rejects.toThrow(/超时/);
  });
});
