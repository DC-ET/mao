import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { OpenAiLlmAdapter } from './openai-llm-adapter.js';
import type { ChatRequest, ChatUsage, LlmModelConfig, LlmRetryConfig, StreamCallback, StreamChunk } from './chat-request.js';
import { DEFAULT_LLM_RETRY } from './chat-request.js';
import { resetPromptCacheSupportForTest } from './prompt-cache-key-support.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);

class QueueServer {
  requestCount = 0;
  bodies: string[] = [];
  paths: string[] = [];
  headers: http.IncomingHttpHeaders[] = [];
  private queue: Array<(req: http.IncomingMessage, res: http.ServerResponse, body: string) => void> = [];
  private server!: http.Server;

  enqueue(handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void): void {
    this.queue.push(handler);
  }

  enqueueJson(body: string, status = 200, extraHeaders?: Record<string, string>): void {
    this.enqueue((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(body);
    });
  }

  enqueueSse(body: string, status = 200): void {
    this.enqueue((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'text/event-stream' });
      res.end(body);
    });
  }

  enqueueChunkedSse(chunks: Buffer[]): void {
    this.enqueue((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      const writeNext = (index: number) => {
        if (index >= chunks.length) {
          res.end();
          return;
        }
        res.write(chunks[index]);
        setTimeout(() => writeNext(index + 1), 10);
      };
      writeNext(0);
    });
  }

  enqueueBytes(bytes: Buffer, contentType: string, status = 200): void {
    this.enqueue((_req, res) => {
      res.writeHead(status, { 'Content-Type': contentType });
      res.end(bytes);
    });
  }

  enqueueHang(): void {
    this.enqueue(() => { /* never respond */ });
  }

  enqueueDelayedJson(body: string, delayMs: number): void {
    this.enqueue((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.flushHeaders();
      setTimeout(() => res.end(body), delayMs);
    });
  }

  enqueueDelayedHeadersJson(body: string, delayMs: number): void {
    this.enqueue((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      }, delayMs);
    });
  }

  enqueueDelayedSse(body: string, delayMs: number): void {
    this.enqueue((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.flushHeaders();
      setTimeout(() => res.end(body), delayMs);
    });
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      this.requestCount++;
      this.paths.push(req.url ?? '');
      this.headers.push(req.headers);
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        this.bodies.push(body);
        const handler = this.queue.shift();
        if (handler) handler(req, res, body);
        else {
          res.writeHead(500);
          res.end('no queued response');
        }
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
  }

  url(): string {
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  async close(): Promise<void> {
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

class CapturingCallback implements StreamCallback {
  chunks: StreamChunk[] = [];
  waitingPhases: string[] = [];
  retryReasons: string[] = [];
  retryStatuses: number[] = [];
  usage?: ChatUsage;
  error?: unknown;
  streamResetCount = 0;

  onChunk(chunk: StreamChunk): void { this.chunks.push(chunk); }
  onStreamReset(): void { this.streamResetCount++; this.chunks = []; }
  onComplete(usage: ChatUsage): void { this.usage = usage; }
  onUsage(usage: ChatUsage): void { this.usage = usage; }
  onError(t: unknown): void { this.error = t; }
  onWaiting(phase: string): void { this.waitingPhases.push(phase); }
  onRetry(reason: string, statusCode: number | null): void {
    this.retryReasons.push(reason);
    if (statusCode != null) this.retryStatuses.push(statusCode);
  }
}

function adapter(
  maxRetries: number, retryDelaySeconds: number,
  responseHeaderTimeoutSeconds = 120, streamIdleTimeoutSeconds = 120, httpCallTimeoutSeconds = 180,
): OpenAiLlmAdapter {
  const retry: LlmRetryConfig = {
    ...DEFAULT_LLM_RETRY,
    rateLimitMaxRetries: maxRetries,
    rateLimitRetryDelaySeconds: retryDelaySeconds,
    callTimeoutSeconds: responseHeaderTimeoutSeconds,
    streamIdleTimeoutSeconds,
    httpCallTimeoutSeconds,
  };
  return new OpenAiLlmAdapter(retry);
}

function request(content: string): ChatRequest {
  return {
    temperature: 0.2,
    messages: [{ role: 'user', content }],
    tools: [{ type: 'function', function: { name: 'lookup', description: 'lookup', parameters: {} } }],
  };
}

function configOf(server: QueueServer, extra?: Partial<LlmModelConfig>): LlmModelConfig {
  return { baseUrl: server.url(), apiKey: 'key', modelId: 'gpt-test', ...extra };
}

describe('OpenAiLlmAdapter', () => {
  let server: QueueServer;

  afterEach(async () => {
    await server?.close();
  });

  it('chatIncludesEmptyContentForAssistantToolOnlyMessages', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat({
      messages: [{
        role: 'assistant',
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }],
    }, configOf(server));
    expect(server.bodies[0]).toContain('"content":""');
  });

  it('chatPostsOpenAiRequestAndParsesResponse', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"chat-1","model":"gpt-test","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":2,"total_tokens":3}}');
    await server.start();
    const response = await adapter(0, 0).chat(request('hello'), configOf(server));
    expect(response.id).toBe('chat-1');
    expect(response.usage?.totalTokens).toBe(3);
    expect(server.paths[0]).toBe('/chat/completions');
    expect(server.headers[0].authorization).toBe('Bearer key');
    expect(server.bodies[0]).toContain('"model":"gpt-test"');
    expect(server.bodies[0]).toContain('"stream":false');
    expect(server.bodies[0]).toContain('"temperature":0.2');
  });

  it('injectsCodexHeadersWhenConfigured', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat(request('hi'), configOf(server, { clientImpersonation: 'codex' }));
    const headers = server.headers[0];
    expect(headers['user-agent']).toBe('codex_cli_rs/0.146.0 (Linux 6.1.0; x86_64) xterm-256color');
    expect(headers.originator).toBe('codex_cli_rs');
    expect(headers['x-codex-window-id']).toBe('019e9e6a-e81e-7442-bac0-d3bc42cc1b45');
  });

  it('injectsClaudeCodeHeadersWhenConfigured', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat(request('hi'), configOf(server, { clientImpersonation: 'claude_code' }));
    const headers = server.headers[0];
    expect(headers['user-agent']).toBe('claude-cli/999.0.0-restored (external, cli)');
    expect(headers['x-app']).toBe('cli');
    expect(headers['x-claude-code-session-id']).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
    expect(headers['x-client-request-id']).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });

  it('doesNotInjectImpersonationHeadersForNoneEvenIfModelNameLooksLikeGptOrClaude', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat(
      request('hi'),
      configOf(server, { modelId: 'gpt-claude-proxy', clientImpersonation: 'none' }),
    );
    const headers = server.headers[0];
    expect(headers['user-agent']).toBeUndefined();
    expect(headers.originator).toBeUndefined();
    expect(headers['x-codex-window-id']).toBeUndefined();
    expect(headers['x-app']).toBeUndefined();
    expect(headers['x-claude-code-session-id']).toBeUndefined();
    expect(headers['x-client-request-id']).toBeUndefined();
  });

  it('chatParsesNullableCachedTokensAndSendsNoOutputLimit', async () => {
    server = new QueueServer();
    server.enqueueJson('{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":0}}}');
    server.enqueueJson('{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}');
    await server.start();
    const a = adapter(0, 0);
    const zero = await a.chat(request('zero'), configOf(server));
    const missing = await a.chat(request('missing'), configOf(server));
    expect(zero.usage?.promptTokensDetails?.cachedTokens).toBe(0);
    expect(missing.usage?.promptTokensDetails).toBeUndefined();
    expect(server.bodies[0]).not.toContain('max_tokens');
    expect(server.bodies[0]).not.toContain('max_completion_tokens');
  });

  it('cancellableChatStopsWaitingForResponse', async () => {
    server = new QueueServer();
    server.enqueueHang();
    await server.start();
    const cancelled = { v: false, get: () => cancelled.v };
    setTimeout(() => { cancelled.v = true; }, 200);
    await expect(adapter(0, 0).chat(request('cancel'), configOf(server), cancelled)).rejects.toThrow(/Cancelled by user/);
  }, 10_000);

  it('chatSendsReasoningEffortAsStringWhenPresentOnRequest', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat({
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'high' },
    }, configOf(server));
    // ChatCompletions API 规格为顶层字符串参数 reasoning_effort，而非 reasoning 对象
    expect(server.bodies[0]).toContain('"reasoning_effort":"high"');
    expect(server.bodies[0]).not.toContain('"reasoning":');
  });

  it('chatParsesOpenRouterReasoningFields', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"gen-1","model":"stealth/ox-alpha","choices":[{"index":0,"message":{"role":"assistant","content":"答案","reasoning":"思考过程","reasoning_details":[{"type":"reasoning.text","text":"思考过程","format":"unknown","index":0}]},"finish_reason":"stop"}]}');
    await server.start();
    const response = await adapter(0, 0).chat(request('hello'), configOf(server));
    expect(response.choices?.[0]?.message?.reasoningContent).toBe('思考过程');
    expect(response.choices?.[0]?.message?.content).toBe('答案');
  });

  it('chatParsesDeepSeekReasoningContentField', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"gen-2","choices":[{"index":0,"message":{"role":"assistant","content":"答案","reasoning_content":"思考过程"},"finish_reason":"stop"}]}');
    await server.start();
    const response = await adapter(0, 0).chat(request('hello'), configOf(server));
    expect(response.choices?.[0]?.message?.reasoningContent).toBe('思考过程');
  });

  it('chatSendsBackReasoningContentForDeepSeekAssistantMessages', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat({
      messages: [{
        role: 'assistant',
        content: '答案',
        reasoningContent: '思考过程',
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }],
    }, configOf(server, { modelId: 'deepseek-chat' }));
    expect(server.bodies[0]).toContain('"reasoning_content":"思考过程"');
  });

  it('chatStripsReasoningContentForNonDeepSeekModels', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    // GLM 等网关把 reasoning_content 视为自家签发的载体，客户端回传会被 400 拒绝。
    for (const modelId of ['glm-5.3', 'gpt-test', 'kimi-k2']) {
      server.enqueueJson('{"id":"ok","choices":[]}');
      await adapter(0, 0).chat({
        messages: [{
          role: 'assistant',
          content: '答案',
          reasoningContent: '思考过程',
          toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
        }],
      }, configOf(server, { modelId }));
      expect(server.bodies.at(-1)).not.toContain('reasoning_content');
    }
  });

  it('chatOmitsReasoningContentWhenAbsent', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat({
      messages: [{ role: 'assistant', content: '答案' }],
    }, configOf(server));
    expect(server.bodies[0]).not.toContain('reasoning_content');
  });

  it('chatAlwaysEchoesReasoningContentKeyForDeepSeekEvenWhenThinkingMissing', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat({
      messages: [{
        role: 'assistant',
        content: '',
        toolCalls: [{ id: 'call-1', type: 'function', function: { name: 'read_file', arguments: '{}' } }],
      }, {
        role: 'tool',
        toolCallId: 'call-1',
        content: 'ok',
      }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    }, configOf(server, { modelId: 'deepseek-v4-flash' }));
    expect(server.bodies[0]).toContain('"reasoning_content":""');
  });

  it('chatIncludesThinkingDisableFieldsWhenPresentOnRequest', async () => {
    server = new QueueServer();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    await adapter(0, 0).chat({
      messages: [{ role: 'user', content: 'hello' }],
      reasoning: { effort: 'none' },
      thinking: { type: 'disabled' },
      enableThinking: false,
    }, configOf(server));
    expect(server.bodies[0]).toContain('"reasoning_effort":"none"');
    expect(server.bodies[0]).toContain('"thinking":{"type":"disabled"}');
    expect(server.bodies[0]).toContain('"enable_thinking":false');
  });

  it('chatRetries429And5xxAndThrowsAfterRetriesExhausted', async () => {
    server = new QueueServer();
    server.enqueueJson('slow down', 429, { 'Retry-After': 'bad' });
    server.enqueueJson('{"id":"ok","choices":[]}');
    server.enqueueJson('gateway timeout', 524);
    server.enqueueJson('{"id":"ok-5xx","choices":[]}');
    server.enqueueJson('unavailable', 503);
    server.enqueueJson('unavailable', 503);
    await server.start();
    const a = adapter(1, 0);
    expect((await a.chat(request('retry-429'), configOf(server))).id).toBe('ok');
    expect((await a.chat(request('retry-5xx'), configOf(server))).id).toBe('ok-5xx');
    await expect(a.chat(request('fail'), configOf(server))).rejects.toThrow(/LLM API returned 503/);
    expect(server.requestCount).toBe(6);
  });

  it('chatConvertsImageUrlsToBase64AndKeepsFailedDownloadsAsUrl', async () => {
    server = new QueueServer();
    server.enqueueBytes(PNG_MAGIC, 'image/png');
    server.enqueueJson('{"id":"ok","choices":[]}');
    server.enqueueJson('no image', 404);
    server.enqueueJson('{"id":"fallback","choices":[]}');
    await server.start();
    const imageUrl = `${server.url()}/image.png`;
    const imagePart = { type: 'image_url', imageUrl: { url: imageUrl } };
    const req: ChatRequest = { messages: [{ role: 'user', content: [imagePart] }] };
    expect((await adapter(0, 0).chat(req, configOf(server, { supportsVision: true }))).id).toBe('ok');
    expect(imagePart.imageUrl.url).toMatch(/^data:image\/png;base64,/);

    const imageMap: Record<string, unknown> = { type: 'image_url', image_url: { url: `${server.url()}/missing.png` } };
    const mapRequest: ChatRequest = { messages: [{ role: 'user', content: [imageMap] }] };
    expect((await adapter(0, 0).chat(mapRequest, configOf(server, { supportsVision: true }))).id).toBe('fallback');
    expect((imageMap.image_url as { url: string }).url).toContain('/missing.png');
  });

  it('chatCorrectsOctetStreamImageMimeFromMagicBytes', async () => {
    server = new QueueServer();
    server.enqueueBytes(JPEG_MAGIC, 'application/octet-stream');
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    const imageUrl = `${server.url()}/uploads/1784513683408_vsg_output_1784513632639`;
    const part = { type: 'image_url', imageUrl: { url: imageUrl } };
    await adapter(0, 0).chat(
      { messages: [{ role: 'user', content: [part] }] },
      configOf(server, { supportsVision: true }),
    );
    expect(part.imageUrl.url).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('streamParsesSseChunksUsageErrorsAndCancellation', async () => {
    server = new QueueServer();
    server.enqueueSse(
      'data: {"choices":[{"delta":{"content":"hel"}}]}\n\n'
      + 'data: bad-json\n\n'
      + 'data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}\n\n'
      + 'data: [DONE]\n\n',
    );
    server.enqueueJson('bad', 500);
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('stream'), configOf(server), callback, { get: () => false });
    expect(callback.chunks).toHaveLength(2);
    expect(callback.usage?.totalTokens).toBe(7);
    expect(callback.error).toBeUndefined();

    const errorCallback = new CapturingCallback();
    await adapter(0, 0).stream(request('error'), configOf(server), errorCallback, { get: () => false });
    expect((errorCallback.error as Error).message).toContain('LLM API returned 500');

    server.enqueueJson('timeout', 524);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"retried"}}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n');
    const retried = new CapturingCallback();
    await adapter(1, 0).stream(request('retry-stream'), configOf(server), retried, { get: () => false });
    expect(retried.error).toBeUndefined();
    expect(retried.chunks).toHaveLength(1);
    expect(retried.usage?.totalTokens).toBe(2);

    const cancelled = new CapturingCallback();
    await adapter(0, 0).stream(request('cancel'), configOf(server), cancelled, { get: () => true });
    expect((cancelled.error as Error).message).toContain('Cancelled by user');
  });

  it('streamDecodesUtf8CharactersSplitAcrossBufferChunks', async () => {
    server = new QueueServer();
    const sse = Buffer.from(
      'data: {"choices":[{"delta":{"content":"你好"}}]}\n\ndata: [DONE]\n\n',
      'utf8',
    );
    const character = Buffer.from('好', 'utf8');
    const characterStart = sse.indexOf(character);
    expect(characterStart).toBeGreaterThanOrEqual(0);
    server.enqueueChunkedSse([
      sse.subarray(0, characterStart + 1),
      sse.subarray(characterStart + 1),
    ]);
    await server.start();

    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('utf8'), configOf(server), callback, { get: () => false });

    expect(callback.error).toBeUndefined();
    expect(callback.chunks[0]?.choices?.[0]?.delta?.content).toBe('你好');
    expect(callback.chunks[0]?.choices?.[0]?.delta?.content).not.toContain('\uFFFD');
  });

  it('streamParsesFinalLineWithoutTrailingNewline', async () => {
    server = new QueueServer();
    server.enqueueSse('data: {"choices":[{"delta":{"content":"hi"}}]}\ndata: [DONE]');
    await server.start();

    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('tail'), configOf(server), callback, { get: () => false });

    expect(callback.error).toBeUndefined();
    expect(callback.usage).toBeDefined();
    expect(callback.chunks[0]?.choices?.[0]?.delta?.content).toBe('hi');
  });

  it('streamParsesFinalDataLineWithoutTrailingNewline', async () => {
    server = new QueueServer();
    server.enqueueSse('data: [DONE]\ndata: {"choices":[{"delta":{"content":"tail"}}]}');
    await server.start();

    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('tail2'), configOf(server), callback, { get: () => false });

    // [DONE] 先到，剩余残行不应再被解析
    expect(callback.error).toBeUndefined();
    expect(callback.chunks).toHaveLength(0);
  });

  it('streamRejectsIncompleteUtf8AtEndOfBody', async () => {
    server = new QueueServer();
    const validSse = Buffer.from('data: [DONE]\n\n', 'utf8');
    server.enqueueChunkedSse([Buffer.concat([validSse, Buffer.from([0xe4])])]);
    await server.start();

    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('invalid-utf8'), configOf(server), callback, { get: () => false });

    expect(callback.usage).toBeUndefined();
    expect(callback.error).toBeInstanceOf(TypeError);
    expect((callback.error as Error).message).toMatch(/encoded data|UTF-8/i);
  });

  it('streamRetries404ThenSucceedsAndReportsStatus', async () => {
    server = new QueueServer();
    server.enqueueJson('model not ready', 404);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0).stream(request('404'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.retryReasons).toEqual(['http_status']);
    expect(callback.retryStatuses).toEqual([404]);
  });

  it('streamRetries504ThenSucceedsAndReportsStatus', async () => {
    server = new QueueServer();
    server.enqueueJson('gw', 504);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0).stream(request('504'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.retryReasons).toEqual(['http_status']);
    expect(callback.retryStatuses).toEqual([504]);
  });

  it('chatWaitsForDelayedResponseHeadersWithoutTreatingSocketInactivityAsConnectTimeout', async () => {
    server = new QueueServer();
    server.enqueueDelayedHeadersJson('{"id":"delayed","choices":[]}', 200);
    await server.start();
    const response = await adapter(0, 0, 2, 3, 3).chat(request('slow-reasoning'), configOf(server));
    expect(response.id).toBe('delayed');
    expect(server.requestCount).toBe(1);
  });

  it('chatKeepsHttpCallTimeoutAndReportsItsReason', async () => {
    server = new QueueServer();
    server.enqueueDelayedJson('{"id":"late","choices":[]}', 2000);
    await server.start();
    await expect(adapter(0, 0, 5, 3, 1).chat(request('slow-chat'), configOf(server)))
      .rejects.toThrow(/http_call_timeout|timeout/);
  }, 10_000);

  it('streamIsNotLimitedByNonStreamingHttpCallTimeout', async () => {
    server = new QueueServer();
    server.enqueueDelayedSse('data: {"choices":[{"delta":{"content":"late"}}]}\n\ndata: [DONE]\n\n', 2000);
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0, 5, 3, 1).stream(request('long-stream'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.chunks).toHaveLength(1);
    expect(callback.retryReasons).toEqual([]);
  }, 10_000);

  it('streamRetriesWhenIdleTimeoutOccursBeforeAnyOutput', async () => {
    server = new QueueServer();
    server.enqueueDelayedSse('data: {"choices":[{"delta":{"content":"late"}}]}\n\n', 2000);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"recovered"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0, 5, 1).stream(request('idle'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.retryReasons).toContain('stream_idle_timeout');
    expect(callback.chunks).toHaveLength(1);
  }, 10_000);

  it('streamRetriesWithoutResetAfterMetadataOnlyChunk', async () => {
    server = new QueueServer();
    server.enqueueSse('data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n');
    server.enqueueSse('data: {"choices":[{"delta":{"content":"complete"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0, 5, 1).stream(request('metadata'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.streamResetCount).toBe(0);
    expect(callback.retryReasons).toEqual(['unexpected_eof']);
    expect(server.requestCount).toBe(2);
  }, 10_000);

  it('streamRetriesThinkingTruncatedAndSucceedsWithFreshOutput', async () => {
    server = new QueueServer();
    // 第 1 次：只有 thinking（reasoning_content），finish_reason=length，思考被截断
    server.enqueueSse(
      'data: {"choices":[{"delta":{"reasoning_content":"let me think deeply about this very long analysis..."}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'
      + 'data: [DONE]\n\n',
    );
    // 第 2 次：正常输出 content
    server.enqueueSse('data: {"choices":[{"delta":{"content":"review complete"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0).stream(request('truncated-thinking'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.retryReasons).toContain('thinking_truncated');
    expect(callback.streamResetCount).toBe(1);
    expect(callback.chunks).toHaveLength(1);
    expect(callback.chunks[0]?.choices?.[0]?.delta?.content).toBe('review complete');
    expect(callback.usage).toBeDefined();
  });

  it('streamParsesOpenRouterReasoningDelta', async () => {
    server = new QueueServer();
    // OpenRouter 风格：思考阶段走 delta.reasoning / delta.reasoning_details，答案阶段走 delta.content
    server.enqueueSse(
      'data: {"choices":[{"delta":{"role":"assistant","content":"","reasoning":"思考","reasoning_details":[{"type":"reasoning.text","text":"思考","format":"unknown","index":0}]}}]}\n\n'
      + 'data: {"choices":[{"delta":{"content":"答案"}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
      + 'data: [DONE]\n\n',
    );
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('reasoning-delta'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    const reasoning = callback.chunks.map((c) => c.choices?.[0]?.delta?.reasoningContent ?? '').join('');
    const content = callback.chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join('');
    expect(reasoning).toBe('思考');
    expect(content).toBe('答案');
  });

  it('streamReportsFriendlyErrorWhenThinkingTruncatedRetriesExhausted', async () => {
    server = new QueueServer();
    const truncatedSse =
      'data: {"choices":[{"delta":{"reasoning_content":"thinking..."}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'
      + 'data: [DONE]\n\n';
    server.enqueueSse(truncatedSse);
    server.enqueueSse(truncatedSse);
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0).stream(request('truncated-exhausted'), configOf(server), callback, { get: () => false });
    expect(callback.usage).toBeUndefined();
    expect((callback.error as Error).message).toContain('模型思考被输出上限截断，自动重试已耗尽，请重试');
    expect(server.requestCount).toBe(2);
  });

  it('streamDoesNotTreatContentTruncationAsThinkingTruncation', async () => {
    server = new QueueServer();
    // finish_reason=length 但有正式 content：属于内容截断，按正常流完成
    server.enqueueSse(
      'data: {"choices":[{"delta":{"content":"partial answer"}}]}\n\n'
      + 'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n'
      + 'data: [DONE]\n\n',
    );
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('content-truncated'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.usage).toBeDefined();
    expect(callback.retryReasons).toEqual([]);
    expect(server.requestCount).toBe(1);
  });

  it('streamRetriesAfterVisibleOutputAndResetsPartialChunks', async () => {
    server = new QueueServer();
    server.enqueueSse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
    server.enqueueSse('data: {"choices":[{"delta":{"content":"replacement"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0, 5, 1).stream(request('partial'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.streamResetCount).toBe(1);
    expect(callback.chunks).toHaveLength(1);
  }, 10_000);

  it('streamDoesNotRetryHttp400EvenIfOnErrorThrows', async () => {
    server = new QueueServer();
    server.enqueueJson('{"error":{"message":"Invalid schema"}}', 400);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"should-not-run"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    callback.onError = (t: unknown) => {
      callback.error = t;
      throw t;
    };
    await expect(adapter(3, 0).stream(request('bad-schema'), configOf(server), callback, { get: () => false }))
      .rejects.toBeTruthy();
    expect(callback.retryReasons).toEqual([]);
    expect(server.requestCount).toBe(1);
    expect((callback.error as Error).message).toContain('400');
  });

  it('streamRetriesUpstreamGrpcErrorWrappedIn400', async () => {
    const grpcBody = '{"error":{"message":"Request was rejected due to reason: rpc error: code = Unavailable desc =  .","type":"invalid_request_error"}}';
    server = new QueueServer();
    server.enqueueJson(grpcBody, 400);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    await server.start();

    const callback = new CapturingCallback();
    await adapter(2, 0).stream(request('retry-grpc'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(server.requestCount).toBe(2);
    expect(callback.retryReasons).toEqual(['http_status']);
    expect(callback.retryStatuses).toEqual([400]);
  });

  it('streamRetriesMidStreamRateLimitErrorEventAndSucceeds', async () => {
    // OpenRouter 等网关在流已开始后触发限流时，HTTP 状态码已是 200，
    // 错误只能内嵌在 SSE 事件里下发；必须识别并重试，否则会被误判为空响应。
    const rateLimited = 'data: {"id":"gen-1","error":{"message":"Provider returned error","code":429,'
      + '"metadata":{"raw":"stealth/ox-alpha is temporarily rate-limited upstream."}},'
      + '"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}\n\ndata: [DONE]\n\n';
    server = new QueueServer();
    server.enqueueSse(rateLimited);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"recovered"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(2, 0).stream(request('mid-429'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(callback.usage).toBeDefined();
    expect(callback.retryReasons).toEqual(['stream_error_event']);
    expect(callback.retryStatuses).toEqual([429]);
    expect(callback.chunks).toHaveLength(1);
    expect(server.requestCount).toBe(2);
  });

  it('streamReportsRateLimitWhenMidStreamErrorEventRetriesExhausted', async () => {
    const rateLimited = 'data: {"error":{"message":"Provider returned error","code":429},'
      + '"choices":[{"index":0,"delta":{},"finish_reason":"error"}]}\n\ndata: [DONE]\n\n';
    server = new QueueServer();
    server.enqueueSse(rateLimited);
    server.enqueueSse(rateLimited);
    await server.start();
    const callback = new CapturingCallback();
    await adapter(1, 0).stream(request('mid-429-exhausted'), configOf(server), callback, { get: () => false });
    // 必须报出限流原因，而不是让上层看到一次内容为空的“正常”响应
    expect(callback.usage).toBeUndefined();
    expect((callback.error as Error).message).toContain('429');
    expect((callback.error as Error).message).toContain('限流');
    expect(server.requestCount).toBe(2);
  });

  it('streamDoesNotRetryNonRetryableMidStreamErrorEvent', async () => {
    server = new QueueServer();
    server.enqueueSse('data: {"error":{"message":"No auth credentials found","code":401}}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(3, 0).stream(request('mid-401'), configOf(server), callback, { get: () => false });
    expect(callback.usage).toBeUndefined();
    expect(callback.retryReasons).toEqual([]);
    expect((callback.error as Error).message).toContain('401');
    expect(server.requestCount).toBe(1);
  });

  it('streamDiscardsPartialOutputBeforeMidStreamErrorEvent', async () => {
    server = new QueueServer();
    server.enqueueSse('data: {"choices":[{"delta":{"reasoning":"thinking"}}]}\n\n'
      + 'data: {"error":{"message":"rate limited","code":429},"choices":[{"delta":{},"finish_reason":"error"}]}\n\n'
      + 'data: [DONE]\n\n');
    server.enqueueSse('data: {"choices":[{"delta":{"content":"clean"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(2, 0).stream(request('mid-429-partial'), configOf(server), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    // 失败前的思考片段必须被丢弃，避免与重试后的输出叠加
    expect(callback.streamResetCount).toBe(1);
    expect(callback.chunks).toHaveLength(1);
    expect(callback.chunks[0].choices?.[0]?.delta?.content).toBe('clean');
  });

  it('streamSendsPromptCacheKeyWhenRequestCarriesOne', async () => {
    server = new QueueServer();
    server.enqueueSse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0).stream(
      { messages: [{ role: 'user', content: 'hello' }], promptCacheKey: 'mao-session-42' },
      configOf(server), callback, { get: () => false },
    );
    expect(callback.error).toBeUndefined();
    expect(server.bodies[0]).toContain('"prompt_cache_key":"mao-session-42"');
  });

  it('chatRetriesWithoutPromptCacheKeyAfterGatewayRejectsItWith400', async () => {
    // 网关不认 prompt_cache_key：首个请求 400 点名该字段，去掉字段后第二次必须成功。
    // 且 400 不消耗限流重试额度（rateLimitMaxRetries=0 也应完成降级重试）。
    resetPromptCacheSupportForTest();
    server = new QueueServer();
    server.enqueueJson('{"error":{"message":"unknown field: prompt_cache_key"}}', 400);
    server.enqueueJson('{"id":"ok-no-key","choices":[]}');
    await server.start();
    const response = await adapter(0, 0).chat(
      { messages: [{ role: 'user', content: 'hello' }], promptCacheKey: 'mao-session-42' },
      configOf(server),
    );
    expect(response.id).toBe('ok-no-key');
    expect(server.requestCount).toBe(2);
    expect(server.bodies[0]).toContain('"prompt_cache_key":"mao-session-42"');
    expect(server.bodies[1]).not.toContain('prompt_cache_key');
  });

  it('streamRetriesWithoutPromptCacheKeyAfterGatewayRejectsItWith400', async () => {
    resetPromptCacheSupportForTest();
    server = new QueueServer();
    server.enqueueJson('{"error":{"message":"unknown field: prompt_cache_key"}}', 400);
    server.enqueueSse('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n');
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0).stream(
      { messages: [{ role: 'user', content: 'hello' }], promptCacheKey: 'mao-session-42' },
      configOf(server), callback, { get: () => false },
    );
    expect(callback.error).toBeUndefined();
    expect(server.requestCount).toBe(2);
    expect(server.bodies[1]).not.toContain('prompt_cache_key');
  });

  it('degradedModelOmitsPromptCacheKeyOnLaterRequestsAndKeysStayIsolated', async () => {
    // 同一模型降级后不再发该字段；换 modelId / baseUrl 仍是新键，重新试发。
    resetPromptCacheSupportForTest();
    server = new QueueServer();
    server.enqueueJson('{"error":{"message":"unknown field: prompt_cache_key"}}', 400);
    server.enqueueJson('{"id":"ok-no-key","choices":[]}');
    server.enqueueJson('{"id":"ok-again-no-key","choices":[]}');
    server.enqueueJson('{"id":"ok-other-model","choices":[]}');
    await server.start();
    const a = adapter(0, 0);
    const req = { messages: [{ role: 'user', content: 'hello' }], promptCacheKey: 'mao-session-42' };
    await a.chat(req, configOf(server));
    await a.chat(req, configOf(server));
    expect(server.bodies[1]).not.toContain('prompt_cache_key');
    expect(server.bodies[2]).not.toContain('prompt_cache_key');
    // 另一模型 ID：未降级，仍携带 key
    await a.chat(req, configOf(server, { modelId: 'gpt-other' }));
    expect(server.bodies[3]).toContain('"prompt_cache_key":"mao-session-42"');
  });

  it('doesNotDegradeOn400ForUnrelatedSchemaErrors', async () => {
    resetPromptCacheSupportForTest();
    server = new QueueServer();
    server.enqueueJson('{"error":{"message":"invalid schema for tools"}}', 400);
    await server.start();
    await expect(adapter(0, 0).chat(
      { messages: [{ role: 'user', content: 'hello' }], promptCacheKey: 'mao-session-42' },
      configOf(server),
    )).rejects.toThrow(/LLM API returned 400/);
    expect(server.requestCount).toBe(1);
  });

  it('chatRetriesUpstreamGrpcErrorWrappedIn400', async () => {
    // sub2api 把上游 gRPC 故障包成 400（rpc error: code = Unavailable）：
    // 这属于服务端瞬断，按限流/5xx 同一套预算重试，而不是当作请求错误直接失败。
    const grpcBody = '{"error":{"message":"Request was rejected due to reason: rpc error: code = Unavailable desc =  .","type":"invalid_request_error"}}';
    server = new QueueServer();
    server.enqueueJson(grpcBody, 400);
    server.enqueueJson('{"id":"ok-after-grpc-retry","choices":[]}');
    await server.start();

    const response = await adapter(2, 0).chat(request('retry-grpc'), configOf(server));
    expect(response.id).toBe('ok-after-grpc-retry');
    expect(server.requestCount).toBe(2);
  });

  it('chatExhaustsRetryBudgetForPersistentUpstreamGrpcError400', async () => {
    const grpcBody = '{"error":{"message":"Request was rejected due to reason: rpc error: code = Unavailable desc =  ."}}';
    server = new QueueServer();
    server.enqueueJson(grpcBody, 400);
    server.enqueueJson(grpcBody, 400);
    await server.start();

    await expect(adapter(1, 0).chat(request('retry-grpc-exhaust'), configOf(server)))
      .rejects.toThrow(/LLM API returned 400 after 1 retries/);
    expect(server.requestCount).toBe(2);
  });

  it('中断前已经到达的 usage 仍通过 onUsage 暴露', async () => {
    server = new QueueServer();
    server.enqueueSse(
      'data: {"id":"c","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
      + 'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1000,"completion_tokens":200,"total_tokens":1200,"prompt_tokens_details":{"cached_tokens":400}}}\n\n',
    );
    await server.start();
    const callback = new CapturingCallback();
    await adapter(0, 0).stream(request('hi'), configOf(server), callback);
    expect(callback.error).toBeDefined();
    expect(callback.usage).toMatchObject({
      promptTokens: 1000,
      completionTokens: 200,
      promptTokensDetails: { cachedTokens: 400 },
    });
  });

  it('ecp 凭证解析失败：不发起网络请求，错误经 onError 透出', async () => {
    server = new QueueServer();
    await server.start();
    const ecpAdapter = new OpenAiLlmAdapter(
      { ...DEFAULT_LLM_RETRY, rateLimitMaxRetries: 0 },
      {
        resolveApiKey: async () => {
          throw new Error('该模型使用「当前用户 ECP Token」，请先完成 ECP 飞书登录后再试');
        },
      },
    );
    const callback = new CapturingCallback();
    await ecpAdapter.stream(request('hi'), configOf(server, { authType: 'ecp', apiKey: 'sk-should-not-use' }), callback);
    expect(server.requestCount).toBe(0);
    expect(String((callback.error as Error | undefined)?.message)).toContain('ECP 飞书登录');
  });

  it('ecp 模式：请求头使用解析出的凭证而非配置 Key', async () => {
    server = new QueueServer();
    server.enqueueSse(
      'data: {"id":"c","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
      + 'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
    );
    await server.start();
    const ecpAdapter = new OpenAiLlmAdapter(
      { ...DEFAULT_LLM_RETRY, rateLimitMaxRetries: 0 },
      { resolveApiKey: async () => 'ecp-plain-token' },
    );
    const callback = new CapturingCallback();
    await ecpAdapter.stream(request('hi'), configOf(server, { authType: 'ecp', apiKey: 'sk-should-not-use' }), callback);
    expect(server.headers[0].authorization).toBe('Bearer ecp-plain-token');
  });

  it('ecp 模式：重试前重新解析凭证，续期后的第二次请求不能用旧票', async () => {
    // 2026-12-14 会话 2450：第一次请求 60s 响应头超时期间 ECP token 被续期，
    // 重试复用调用开始时解析的旧票 → 401 INVALID_ECP_TOKEN。
    server = new QueueServer();
    server.enqueueHang();
    server.enqueueSse(
      'data: {"id":"c","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n'
      + 'data: {"id":"c","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'
      + 'data: [DONE]\n\n',
    );
    await server.start();
    let resolveCount = 0;
    const ecpAdapter = new OpenAiLlmAdapter(
      {
        ...DEFAULT_LLM_RETRY,
        rateLimitMaxRetries: 1,
        rateLimitRetryDelaySeconds: 0,
        rateLimitMaxRetryDelaySeconds: 0,
        callTimeoutSeconds: 0.2,
        streamIdleTimeoutSeconds: 5,
        httpCallTimeoutSeconds: 5,
      },
      { resolveApiKey: async () => `ecp-token-${++resolveCount}` },
    );
    const callback = new CapturingCallback();
    await ecpAdapter.stream(request('renew-retry'), configOf(server, { authType: 'ecp' }), callback, { get: () => false });
    expect(callback.error).toBeUndefined();
    expect(server.requestCount).toBe(2);
    expect(server.headers[0].authorization).toBe('Bearer ecp-token-1');
    expect(server.headers[1].authorization).toBe('Bearer ecp-token-2');
  });

  it('ecp 模式：chat 重试前同样重新解析凭证', async () => {
    server = new QueueServer();
    server.enqueueHang();
    server.enqueueJson('{"id":"ok","choices":[]}');
    await server.start();
    let resolveCount = 0;
    const ecpAdapter = new OpenAiLlmAdapter(
      {
        ...DEFAULT_LLM_RETRY,
        rateLimitMaxRetries: 1,
        rateLimitRetryDelaySeconds: 0,
        rateLimitMaxRetryDelaySeconds: 0,
        callTimeoutSeconds: 0.2,
        streamIdleTimeoutSeconds: 5,
        httpCallTimeoutSeconds: 5,
      },
      { resolveApiKey: async () => `ecp-chat-${++resolveCount}` },
    );
    await ecpAdapter.chat(request('renew-chat'), configOf(server, { authType: 'ecp' }));
    expect(server.requestCount).toBe(2);
    expect(server.headers[0].authorization).toBe('Bearer ecp-chat-1');
    expect(server.headers[1].authorization).toBe('Bearer ecp-chat-2');
  });

  it('records a single terminal error when onError throws (agent loop semantics)', async () => {
    server = new QueueServer();
    server.enqueueJson('{"code":"INVALID_ECP_TOKEN","message":"Invalid ECP bearer token"}', 401);
    await server.start();
    let errorCount = 0;
    const callback: StreamCallback = {
      onChunk: () => {},
      onComplete: () => {},
      onError: (t) => {
        errorCount += 1;
        // AgentLoop 的 onError 实现就是 throw t；适配器不能因此把同一次失败再记一遍
        throw t;
      },
    };
    await expect(
      adapter(10, 0).stream(request('401-onerror-throws'), configOf(server), callback, { get: () => false }),
    ).rejects.toThrow(/401/);
    expect(errorCount).toBe(1);
    expect(server.requestCount).toBe(1);
  });
});
