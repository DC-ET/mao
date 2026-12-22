import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiSpeechChatClient, OpenAiSpeechLlmAdapter } from './openai-speech-llm-adapter.js';
import type { ChatRequest, LlmModelConfig, LlmRetryConfig } from './chat-request.js';
import { DEFAULT_LLM_RETRY } from './chat-request.js';
import type { LlmAuthResolver } from './llm-auth.js';
import type { LlmModelConfig as ChatClientModelConfig } from '../../model/types.js';

const WAV = Buffer.from('RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00data\x00\x00\x00\x00', 'binary');
const B64 = WAV.toString('base64');

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

class SpeechServer {
  requests: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = [];
  private queue: Handler[] = [];
  private server!: http.Server;
  private sockets = new Set<Socket>();

  enqueue(handler: Handler): void { this.queue.push(handler); }

  enqueueAudio(bytes: Buffer = WAV, contentType = 'audio/wav', status = 200): void {
    this.enqueue((_req, res) => {
      res.writeHead(status, { 'Content-Type': contentType });
      res.end(bytes);
    });
  }

  enqueueJson(raw: unknown, status = 200): void {
    this.enqueue((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(raw));
    });
  }

  enqueueError(status: number, body: string): void {
    this.enqueue((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(body);
    });
  }

  enqueueHang(): void {
    this.enqueue(() => { /* never respond */ });
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        this.requests.push({ path: req.url ?? '', headers: req.headers, body });
        const handler = this.queue.shift();
        if (handler) handler(req, res, body);
        else { res.writeHead(500); res.end('no handler'); }
      });
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  url(): string {
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}/v1`;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

function config(baseUrl: string, overrides: Partial<LlmModelConfig> = {}): LlmModelConfig {
  return {
    baseUrl,
    apiKey: 'sk-test-secret-12345678',
    modelId: 'tts-1',
    apiProtocol: 'openai-speech',
    ...overrides,
  };
}

function retry(overrides: Partial<LlmRetryConfig> = {}): LlmRetryConfig {
  return {
    ...DEFAULT_LLM_RETRY,
    rateLimitMaxRetries: 1,
    rateLimitRetryDelaySeconds: 0,
    rateLimitMaxRetryDelaySeconds: 0,
    ...overrides,
  };
}

function request(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    messages: [{ role: 'assistant', content: '你好，世界' }],
    audio: { format: 'wav' },
    ...overrides,
  };
}

const servers: SpeechServer[] = [];
async function makeServer(): Promise<SpeechServer> {
  const server = new SpeechServer();
  await server.start();
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

describe('OpenAiSpeechLlmAdapter', () => {
  it('POST /audio/speech 映射请求体并解析二进制音频响应', async () => {
    const server = await makeServer();
    server.enqueueAudio();
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    const response = await adapter.chat(request({ audio: { format: 'wav', speed: 1.5 } }), config(server.url()));
    expect(server.requests[0].path).toBe('/v1/audio/speech');
    expect(server.requests[0].headers.authorization).toBe('Bearer sk-test-secret-12345678');
    expect(JSON.parse(server.requests[0].body)).toEqual({
      model: 'tts-1', input: '你好，世界', voice: 'alloy', response_format: 'wav', speed: 1.5,
    });
    expect(response.model).toBe('tts-1');
    expect(response.choices?.[0]?.message?.audio).toEqual({ data: B64, format: 'wav' });
    expect(response.usage).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  });

  it('speed 缺省不发送；response_format 由 audio.format 映射', async () => {
    const server = await makeServer();
    server.enqueueAudio();
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    await adapter.chat(request({ audio: { format: 'audio/mp3' } }), config(server.url()));
    const body = JSON.parse(server.requests[0].body);
    expect(body.response_format).toBe('mp3');
    expect('speed' in body).toBe(false);
  });

  it('voice 优先级：工具 voice > 模型 ttsVoice > alloy', async () => {
    const server = await makeServer();
    server.enqueueAudio();
    server.enqueueAudio();
    server.enqueueAudio();
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    await adapter.chat(request({ audio: { format: 'wav', voice: 'nova' } }), config(server.url(), { ttsVoice: 'shimmer' }));
    await adapter.chat(request(), config(server.url(), { ttsVoice: 'shimmer' }));
    await adapter.chat(request(), config(server.url(), { ttsVoice: '  ' }));
    expect(server.requests.map((r) => JSON.parse(r.body).voice)).toEqual(['nova', 'shimmer', 'alloy']);
  });

  it('input 取首条非空文本并支持 parts 拼接；空输入直接报错不发请求', async () => {
    const server = await makeServer();
    server.enqueueAudio();
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    await adapter.chat(request({
      messages: [
        { role: 'user', content: '   ' },
        { role: 'assistant', content: [{ type: 'text', text: '第一段' }, { type: 'text', text: '第二段' }] },
      ],
    }), config(server.url()));
    expect(JSON.parse(server.requests[0].body).input).toBe('第一段第二段');
    await expect(adapter.chat(request({ messages: [{ role: 'assistant', content: '  ' }] }), config(server.url())))
      .rejects.toThrow('语音合成输入文本为空');
    expect(server.requests).toHaveLength(1);
  });

  it('speed 非法（非有限数或超出 0.25~4）直接报错不发请求', async () => {
    const server = await makeServer();
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    await expect(adapter.chat(request({ audio: { format: 'wav', speed: 5 } }), config(server.url())))
      .rejects.toThrow('0.25~4');
    await expect(adapter.chat(request({ audio: { format: 'wav', speed: Number.NaN } }), config(server.url())))
      .rejects.toThrow('0.25~4');
    expect(server.requests).toHaveLength(0);
  });

  it('非 audio Content-Type 的二进制响应（application/octet-stream）也能解析', async () => {
    const server = await makeServer();
    server.enqueueAudio(WAV, 'application/octet-stream');
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    const response = await adapter.chat(request(), config(server.url()));
    expect(response.choices?.[0]?.message?.audio).toEqual({ data: B64, format: 'wav' });
  });

  it('兼容 JSON 字符串变体 {audio: "<base64>"}', async () => {
    const server = await makeServer();
    server.enqueueJson({ audio: `data:audio/wav;base64,${B64}` });
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    const response = await adapter.chat(request(), config(server.url()));
    expect(response.choices?.[0]?.message?.audio).toEqual({ data: B64, format: 'wav' });
  });

  it('兼容 JSON 变体：audio.data / data / b64_json 与 data URI 前缀剥离', async () => {
    const server = await makeServer();
    server.enqueueJson({ audio: { data: `data:audio/mp3;base64,${B64}`, format: 'mp3' } });
    server.enqueueJson({ data: B64 });
    server.enqueueJson({ b64_json: B64, format: 'audio/ogg' });
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    const r1 = await adapter.chat(request(), config(server.url()));
    expect(r1.choices?.[0]?.message?.audio).toEqual({ data: B64, format: 'mp3' });
    const r2 = await adapter.chat(request(), config(server.url()));
    expect(r2.choices?.[0]?.message?.audio).toEqual({ data: B64, format: 'wav' });
    const r3 = await adapter.chat(request(), config(server.url()));
    expect(r3.choices?.[0]?.message?.audio).toEqual({ data: B64, format: 'ogg' });
  });

  it('200 内嵌 error 按业务错误抛出并脱敏；空响应报错', async () => {
    const server = await makeServer();
    server.enqueueJson({ error: { message: 'quota exceeded sk-other-secret-123' } });
    server.enqueueAudio(Buffer.alloc(0), 'audio/wav');
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    await expect(adapter.chat(request(), config(server.url()))).rejects.toThrow('LLM API returned error: quota exceeded sk-***');
    await expect(adapter.chat(request(), config(server.url()))).rejects.toThrow('语音合成接口未返回音频数据');
  });

  it('stream() 抛含 unsupported_protocol 的错误', async () => {
    const adapter = new OpenAiSpeechLlmAdapter(retry());
    await expect(adapter.stream(request(), config('http://127.0.0.1:1/v1'), {
      onChunk: () => {}, onComplete: () => {}, onError: () => {},
    })).rejects.toThrow('unsupported_protocol');
  });

  it('ECP 凭证：每轮重试重新解析，请求头使用解析结果', async () => {
    const server = await makeServer();
    server.enqueueError(500, '{"error":"boom"}');
    server.enqueueAudio();
    const resolveApiKey = vi.fn()
      .mockResolvedValueOnce('ecp-token-1')
      .mockResolvedValueOnce('ecp-token-2');
    const authResolver: LlmAuthResolver = { resolveApiKey };
    const adapter = new OpenAiSpeechLlmAdapter(retry(), authResolver);
    const response = await adapter.chat(request(), config(server.url(), { authType: 'ecp' }));
    expect(resolveApiKey).toHaveBeenCalledTimes(2);
    expect(server.requests.map((r) => r.headers.authorization)).toEqual(['Bearer ecp-token-1', 'Bearer ecp-token-2']);
    expect(response.choices?.[0]?.message?.audio?.data).toBe(B64);
  });

  it('非 2xx 错误脱敏且 400/404 不重试', async () => {
    const server = await makeServer();
    server.enqueueError(400, JSON.stringify({
      error: 'bad key sk-other-secret-123 Bearer abc.def https://user:pass@audio.example',
    }));
    server.enqueueError(404, '{"error":"not found"}');
    const adapter = new OpenAiSpeechLlmAdapter(retry({ rateLimitMaxRetries: 3 }));
    const bad = await adapter.chat(request(), config(server.url())).catch((e: Error) => e.message);
    expect(bad).toContain('LLM API returned 400');
    expect(bad).not.toContain('sk-test-secret-12345678');
    expect(bad).not.toContain('sk-other-secret-123');
    expect(bad).not.toContain('abc.def');
    expect(bad).not.toContain('user:pass');
    await expect(adapter.chat(request(), config(server.url()))).rejects.toThrow('LLM API returned 404');
    expect(server.requests).toHaveLength(2);
  });

  it('429/5xx 按重试额度重试并回调 onRetry；耗尽后报状态码与错误体', async () => {
    const server = await makeServer();
    server.enqueueError(429, 'rate limited');
    server.enqueueAudio();
    const adapter = new OpenAiSpeechLlmAdapter(retry({ rateLimitMaxRetries: 1 }));
    const onRetry = vi.fn();
    const response = await adapter.chat(request(), config(server.url()), null, { onRetry });
    expect(server.requests).toHaveLength(2);
    expect(onRetry).toHaveBeenCalledWith('http_status', 429, 1, 1, expect.any(Number));
    expect(response.choices?.[0]?.message?.audio?.data).toBe(B64);

    const exhausted = await makeServer();
    exhausted.enqueueError(503, 'down');
    exhausted.enqueueError(503, 'down');
    await expect(adapter.chat(request(), config(exhausted.url())))
      .rejects.toThrow('LLM API returned 503 after 1 retries: down');
    expect(exhausted.requests).toHaveLength(2);
  });

  it('响应头超时沿用 callTimeoutSeconds 配置', async () => {
    const server = await makeServer();
    server.enqueueHang();
    const adapter = new OpenAiSpeechLlmAdapter(retry({ rateLimitMaxRetries: 0, callTimeoutSeconds: 0.05 }));
    await expect(adapter.chat(request(), config(server.url()))).rejects.toThrow('LLM call failed: response_header_timeout');
  });

  it('OpenAiSpeechChatClient 薄委托透传 ttsVoice 并返回音频形态', async () => {
    const server = await makeServer();
    server.enqueueAudio();
    const client = new OpenAiSpeechChatClient(retry());
    const clientConfig: ChatClientModelConfig = {
      baseUrl: server.url(), apiKey: 'sk-client-secret-12345678', modelId: 'tts-1',
      apiProtocol: 'openai-speech', ttsVoice: 'nova',
    };
    const response = await client.chat({ messages: [{ role: 'assistant', content: '测试' }], audio: { format: 'wav' } }, clientConfig);
    expect(JSON.parse(server.requests[0].body).voice).toBe('nova');
    expect(response.choices?.[0]?.message?.audio?.data).toBe(B64);
    expect(response.usage?.totalTokens).toBe(0);
  });

  it('OpenAiSpeechChatClient 透传 authType=ecp 并使用解析出的凭证', async () => {
    const server = await makeServer();
    server.enqueueAudio();
    const resolveApiKey = vi.fn(async () => 'ecp-token');
    const client = new OpenAiSpeechChatClient(retry(), { resolveApiKey });
    const clientConfig: ChatClientModelConfig = {
      baseUrl: server.url(), apiKey: '', modelId: 'tts-1',
      apiProtocol: 'openai-speech', authType: 'ecp',
    };
    await client.chat({ messages: [{ role: 'assistant', content: '测试' }], audio: { format: 'wav' } }, clientConfig);
    expect(resolveApiKey).toHaveBeenCalledWith(expect.objectContaining({ authType: 'ecp' }));
    expect(server.requests[0].headers.authorization).toBe('Bearer ecp-token');
  });
});
