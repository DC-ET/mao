import http from 'node:http';
import https from 'node:https';
import { URL } from 'node:url';
import { harnessLog } from '../log.js';
import { isPlainObject } from '../../common/object.js';
import { errorText } from '../../common/errors.js';
import type {
  ChatCallback,
  ChatMessage,
  ChatRequest,
  ChatResponse,
  LlmAdapter,
  LlmModelConfig,
  LlmRetryConfig,
  StreamCallback,
} from './chat-request.js';
import { DEFAULT_LLM_RETRY, emptyUsage } from './chat-request.js';
import { applyClientImpersonationHeaders } from './client-impersonation-headers.js';
import { createStaticOnlyAuthResolver, type LlmAuthResolver } from './llm-auth.js';
import type {
  LlmChatClient,
  LlmChatRequest,
  LlmChatResponse,
  LlmModelConfig as ChatClientModelConfig,
} from '../../model/types.js';

const DEFAULT_VOICE = 'alloy';
const MIN_SPEED = 0.25;
const MAX_SPEED = 4;
const ERROR_BODY_MAX_LEN = 500;

interface HttpResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: http.IncomingMessage;
  started: number;
  req: http.ClientRequest;
}

/**
 * OpenAI 专用 TTS（`POST {baseUrl}/audio/speech`）适配器（技术方案 2026-12-22 语音生成双协议）。
 * 实现 LlmAdapter：把请求映射为 `{model,input,voice,response_format,speed?}`，兼容二进制音频与
 * 网关 base64 JSON 变体，统一包装为 `choices[0].message.audio{data,format}`；不实现流式。
 */
export class OpenAiSpeechLlmAdapter implements LlmAdapter {
  constructor(
    private readonly retry: LlmRetryConfig = DEFAULT_LLM_RETRY,
    private readonly authResolver: LlmAuthResolver = createStaticOnlyAuthResolver(),
  ) {}

  async chat(
    request: ChatRequest,
    config: LlmModelConfig,
    cancelFlag?: { get(): boolean } | null,
    callback?: ChatCallback | null,
  ): Promise<ChatResponse> {
    const payload = JSON.stringify(this.buildRequestBody(request, config));
    const totalStarted = process.hrtime.bigint();
    for (let attempt = 1; ; attempt++) {
      if (this.isCancelled(cancelFlag)) throw this.cancelledException();
      // 每轮尝试前重新解析凭证：ECP token 在长请求期间可能已被续期轮换。
      const apiKey = await this.authResolver.resolveApiKey(config);
      const attemptStarted = process.hrtime.bigint();
      try {
        const awaited = await this.awaitResponse(
          payload, config, cancelFlag, callback ?? null, config.modelId ?? '', attempt, apiKey,
        );
        harnessLog('info', `LLM speech response headers model=${config.modelId} phase=response_headers attempt=${attempt}`);
        if (this.isRetryableStatus(awaited.status)) {
          if (attempt > this.retry.rateLimitMaxRetries) {
            const rawDetail = await this.readErrorBody(
              awaited.body, cancelFlag, awaited.started + this.retry.httpCallTimeoutSeconds * 1000, awaited.req,
            );
            const detail = truncateErrorBody(maskSecret(rawDetail, apiKey));
            throw new Error(`LLM API returned ${awaited.status} after ${this.retry.rateLimitMaxRetries} retries: ${detail}`);
          }
          const delaySeconds = this.resolveRetryDelaySeconds(awaited.headers, attempt);
          this.logRetry(config.modelId, 'http_status', awaited.status, attempt, delaySeconds, attemptStarted, totalStarted);
          callback?.onRetry?.('http_status', awaited.status, attempt, this.retry.rateLimitMaxRetries, delaySeconds);
          awaited.body.resume();
          if (!(await this.sleepSecondsRespectingCancel(delaySeconds, cancelFlag))) {
            throw this.cancelledException();
          }
          continue;
        }
        const raw = await this.readBodyRespectingCancel(
          awaited.body, cancelFlag, awaited.started + this.retry.httpCallTimeoutSeconds * 1000, awaited.req,
        );
        if (this.isCancelled(cancelFlag)) throw this.cancelledException();
        if (awaited.status < 200 || awaited.status >= 300) {
          const detail = truncateErrorBody(maskSecret(raw.toString('utf8'), apiKey));
          this.logRequestError(payload, config, `LLM API returned ${awaited.status}: ${detail}`);
          throw new Error(`LLM API returned ${awaited.status}: ${detail}`);
        }
        return this.parseSuccessResponse(raw, awaited.headers, request, config, apiKey);
      } catch (e) {
        if (this.isCancelled(cancelFlag)) throw this.cancelledException();
        if (isTerminalSpeechError(e)) throw e;
        if (!this.isRetryableNetworkFailure(e) || attempt > this.retry.rateLimitMaxRetries) {
          const reason = maskSecret(this.networkReason(e), apiKey);
          this.logRequestError(payload, config, `LLM call failed: ${reason}`);
          throw new Error(`LLM call failed: ${reason}`, { cause: e });
        }
        const delaySeconds = this.resolveRetryDelaySeconds(null, attempt);
        const reason = this.networkReason(e);
        this.logRetry(config.modelId, reason, null, attempt, delaySeconds, attemptStarted, totalStarted);
        callback?.onRetry?.(reason, null, attempt, this.retry.rateLimitMaxRetries, delaySeconds);
        if (!(await this.sleepSecondsRespectingCancel(delaySeconds, cancelFlag))) {
          throw this.cancelledException();
        }
      }
    }
  }

  async stream(
    _request: ChatRequest,
    _config: LlmModelConfig,
    _callback: StreamCallback,
    _cancelFlag?: { get(): boolean } | null,
  ): Promise<void> {
    throw new Error('unsupported_protocol: OpenAI 专用 TTS（openai-speech）不支持流式调用');
  }

  private buildRequestBody(request: ChatRequest, config: LlmModelConfig): Record<string, unknown> {
    const input = extractSpeechInput(request.messages);
    const audio = request.audio ?? {};
    const voice = nonEmptyString(audio.voice) ?? nonEmptyString(config.ttsVoice) ?? DEFAULT_VOICE;
    const format = normalizeSpeechFormat(audio.format);
    const body: Record<string, unknown> = {
      model: config.modelId,
      input,
      voice,
      response_format: format,
    };
    const speed = normalizeSpeechSpeed(audio.speed);
    if (speed !== undefined) body.speed = speed;
    return body;
  }

  private parseSuccessResponse(
    raw: Buffer,
    headers: http.IncomingHttpHeaders,
    request: ChatRequest,
    config: LlmModelConfig,
    apiKey: string,
  ): ChatResponse {
    const requestedFormat = normalizeSpeechFormat(request.audio?.format);
    const contentType = headerString(headers['content-type']).toLowerCase();
    if (contentType.startsWith('audio/')) {
      if (raw.length === 0) throw new Error('语音合成接口未返回音频数据');
      return wrapSpeechResponse(raw.toString('base64'), requestedFormat, config);
    }
    const isJsonContentType = contentType.includes('json');
    if (!isJsonContentType && !startsWithJsonObject(raw)) {
      if (raw.length === 0) throw new Error('语音合成接口未返回音频数据');
      return wrapSpeechResponse(raw.toString('base64'), requestedFormat, config);
    }
    const text = raw.toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new Error('语音合成接口返回了无效 JSON');
    }
    if (!isPlainObject(parsed)) throw new Error('语音合成接口返回了无效 JSON');
    const embedded = parseEmbeddedError(parsed);
    if (embedded != null) {
      throw new Error(`LLM API returned error: ${maskSecret(embedded, apiKey)}`);
    }
    const audio = extractJsonAudio(parsed);
    if (audio == null) throw new Error('语音合成接口未返回音频数据');
    const format = resolveResponseFormat(audio.format, requestedFormat);
    return wrapSpeechResponse(audio.data, format, config);
  }

  private awaitResponse(
    payload: string,
    config: LlmModelConfig,
    cancelFlag: { get(): boolean } | null | undefined,
    callback: Pick<StreamCallback, 'onWaiting'> | null,
    model: string,
    attempt: number,
    apiKey: string,
  ): Promise<HttpResult> {
    return new Promise((resolve, reject) => {
      const url = new URL((config.baseUrl ?? '').replace(/\/$/, '') + '/audio/speech');
      const lib = url.protocol === 'https:' ? https : http;
      const headers: Record<string, string> = {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      };
      applyClientImpersonationHeaders(headers, config.clientImpersonation);
      const started = Date.now();
      const headerDeadline = started + this.retry.callTimeoutSeconds * 1000;
      const callDeadline = started + this.retry.httpCallTimeoutSeconds * 1000;
      let settled = false;
      let nextWaiting = started + 1000;

      let connectTimer: NodeJS.Timeout | null = null;
      const clearConnectTimer = () => {
        if (connectTimer != null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };
      const req = lib.request({
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: url.pathname + url.search,
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(payload).toString() },
      }, (res) => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        clearInterval(poll);
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: res, started, req });
      });

      req.on('socket', (socket) => {
        if (!socket.connecting) return;
        connectTimer = setTimeout(() => {
          abort(Object.assign(new Error('connect timeout'), { name: 'ConnectException' }));
        }, 30_000);
        socket.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', clearConnectTimer);
      });

      const abort = (err: Error) => {
        if (settled) return;
        settled = true;
        clearConnectTimer();
        clearInterval(poll);
        req.destroy();
        reject(err);
      };

      const poll = setInterval(() => {
        if (this.isCancelled(cancelFlag)) {
          abort(this.cancelledException());
          return;
        }
        const now = Date.now();
        if (now >= headerDeadline) {
          harnessLog('warn', `LLM speech timeout model=${model} phase=response_headers attempt=${attempt}`);
          abort(Object.assign(new Error(`response headers timed out after ${this.retry.callTimeoutSeconds}s`), { name: 'TimeoutException' }));
          return;
        }
        if (now >= callDeadline) {
          abort(Object.assign(new Error('timeout'), { name: 'InterruptedIOException', code: 'http_call_timeout' }));
          return;
        }
        if (callback && now >= nextWaiting) {
          callback.onWaiting?.('response_headers', Math.floor((now - started) / 1000));
          nextWaiting = now + 2000;
        }
      }, 100);

      req.on('error', (err) => abort(err));
      req.write(payload);
      req.end();
    });
  }

  /** 请求失败告警日志：记录模型/地址/错误与脱敏后的请求体（input 文本不落日志）。 */
  private logRequestError(payload: string, config: LlmModelConfig, detail: string): void {
    const url = sanitizeBaseUrl((config.baseUrl ?? '').replace(/\/$/, ''), config.apiKey);
    harnessLog(
      'error',
      `LLM speech request failed model=${config.modelId} baseUrl=${url} error=${detail} payload=${redactSpeechPayload(payload)}`,
    );
  }

  private resolveRetryDelaySeconds(headers: http.IncomingHttpHeaders | null, attempt: number): number {
    const maxDelay = this.retry.rateLimitMaxRetryDelaySeconds;
    if (headers) {
      const retryAfter = Array.isArray(headers['retry-after']) ? headers['retry-after'][0] : headers['retry-after'];
      if (retryAfter && retryAfter.trim() !== '') {
        const seconds = Number.parseInt(retryAfter.trim(), 10);
        if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds, maxDelay);
      }
    }
    const baseDelay = this.retry.rateLimitRetryDelaySeconds;
    if (baseDelay <= 0 || maxDelay <= 0) return 0;
    const shift = Math.min(Math.max(attempt - 1, 0), 30);
    const backoff = Math.min(baseDelay * (2 ** shift), maxDelay);
    const lower = Math.max(1, Math.floor((backoff + 1) / 2));
    return lower + Math.floor(Math.random() * (backoff + 1 - lower));
  }

  private async sleepSecondsRespectingCancel(seconds: number, cancelFlag?: { get(): boolean } | null): Promise<boolean> {
    const deadline = Date.now() + seconds * 1000;
    while (Date.now() < deadline) {
      if (this.isCancelled(cancelFlag)) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  }

  private logRetry(
    model: string | undefined,
    reason: string,
    statusCode: number | null,
    attempt: number,
    delaySeconds: number,
    _a: bigint,
    _t: bigint,
  ): void {
    harnessLog(
      'warn',
      `LLM speech retry model=${model} phase=retry reason=${reason} statusCode=${statusCode} attempt=${attempt} maxRetries=${this.retry.rateLimitMaxRetries} delaySeconds=${delaySeconds}`,
    );
  }

  private isRetryableNetworkFailure(failure: unknown): boolean {
    let cause: unknown = failure;
    while (cause) {
      if (cause instanceof Error) {
        const name = cause.name;
        const msg = cause.message ?? '';
        if (name === 'TimeoutException' || name === 'TimeoutError' || name === 'EOFException'
          || name === 'ConnectException' || name === 'InterruptedIOException'
          || (cause as NodeJS.ErrnoException).code === 'ETIMEDOUT'
          || (cause as NodeJS.ErrnoException).code === 'ECONNRESET'
          || (cause as NodeJS.ErrnoException).code === 'ECONNREFUSED'
          || (cause as NodeJS.ErrnoException).code === 'ENOTFOUND'
          || (cause as NodeJS.ErrnoException).code === 'EAI_AGAIN'
          || (cause as NodeJS.ErrnoException).code === 'http_call_timeout'
          || msg.includes('timeout')
          || msg.includes('ECONNRESET')
          || msg.includes('socket hang up')) {
          return true;
        }
        cause = cause.cause;
        continue;
      }
      break;
    }
    return false;
  }

  private networkReason(failure: unknown): string {
    let cause: unknown = failure;
    while (cause) {
      if (cause instanceof Error) {
        if (cause.name === 'TimeoutException') return 'response_header_timeout';
        if (cause.name === 'TimeoutError' || (cause as NodeJS.ErrnoException).code === 'ETIMEDOUT') return 'timeout';
        if (cause.name === 'InterruptedIOException' || (cause as NodeJS.ErrnoException).code === 'http_call_timeout') return 'http_call_timeout';
        if (cause.name === 'ConnectException') return 'connect_failure';
        if ((cause as NodeJS.ErrnoException).code === 'ENOTFOUND') return 'dns_lookup_failure';
        if ((cause as NodeJS.ErrnoException).code === 'EAI_AGAIN') return 'dns_temporary_failure';
        if (cause.name === 'EOFException') return 'unexpected_eof';
        if (cause.cause == null) break;
        cause = cause.cause;
        continue;
      }
      break;
    }
    const message = errorText(cause);
    if (message.toLowerCase().includes('reset')) return 'connection_reset';
    return 'io_failure';
  }

  private cancelledException(): Error {
    return new Error('Cancelled by user');
  }

  private isCancelled(cancelFlag?: { get(): boolean } | null): boolean {
    return cancelFlag != null && cancelFlag.get();
  }

  private isRetryableStatus(code: number): boolean {
    return code === 408 || code === 429 || (code >= 500 && code < 600);
  }

  private async readErrorBody(
    body: http.IncomingMessage,
    cancelFlag?: { get(): boolean } | null,
    callDeadline?: number,
    req?: http.ClientRequest,
  ): Promise<string> {
    try {
      const raw = await this.readBodyRespectingCancel(body, cancelFlag, callDeadline, req, 4096);
      return raw.toString('utf8');
    } catch {
      return '';
    }
  }

  private async readBodyRespectingCancel(
    body: http.IncomingMessage,
    cancelFlag?: { get(): boolean } | null,
    callDeadline?: number,
    req?: http.ClientRequest,
    maxBytes?: number,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    return await new Promise<Buffer>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, data?: Buffer) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        if (err) reject(err);
        else resolve(data ?? Buffer.alloc(0));
      };
      const poll = setInterval(() => {
        if (this.isCancelled(cancelFlag)) {
          body.destroy();
          req?.destroy();
          finish(this.cancelledException());
          return;
        }
        if (callDeadline != null && Date.now() >= callDeadline) {
          body.destroy();
          req?.destroy();
          finish(Object.assign(new Error('timeout'), { name: 'InterruptedIOException', code: 'http_call_timeout' }));
        }
      }, 50);
      body.on('data', (c: Buffer) => {
        if (settled) return;
        chunks.push(c);
        total += c.length;
        if (maxBytes != null && total >= maxBytes) {
          finish(undefined, Buffer.concat(chunks).subarray(0, maxBytes));
          body.destroy();
          req?.destroy();
        }
      });
      body.on('end', () => finish(undefined, Buffer.concat(chunks)));
      body.on('error', (err) => finish(err));
    });
  }
}

/**
 * 连通性测试等非流式链路使用的 LlmChatClient 薄委托：
 * 复用同一 OpenAiSpeechLlmAdapter，只做字段归一（apiProtocol/ttsVoice ?? undefined）。
 */
export class OpenAiSpeechChatClient implements LlmChatClient {
  private readonly adapter: OpenAiSpeechLlmAdapter;

  constructor(
    retry: LlmRetryConfig = DEFAULT_LLM_RETRY,
    authResolver: LlmAuthResolver = createStaticOnlyAuthResolver(),
  ) {
    this.adapter = new OpenAiSpeechLlmAdapter(retry, authResolver);
  }

  async chat(request: LlmChatRequest, config: ChatClientModelConfig): Promise<LlmChatResponse> {
    const response = await this.adapter.chat(
      {
        messages: (request.messages ?? []).map((m) => ({
          role: m.role,
          content: m.content,
          audio: m.audio != null
            ? {
                data: m.audio.data ?? undefined,
                format: m.audio.format ?? undefined,
                transcript: m.audio.transcript ?? undefined,
                duration: m.audio.duration ?? undefined,
              }
            : undefined,
        })),
        audio: request.audio,
        temperature: request.temperature,
        stream: request.stream,
      },
      {
        id: config.id,
        name: config.name ?? undefined,
        provider: config.provider ?? undefined,
        apiProtocol: config.apiProtocol ?? undefined,
        effort: config.effort ?? undefined,
        ttsVoice: config.ttsVoice ?? undefined,
        baseUrl: config.baseUrl,
        apiKey: config.apiKey,
        modelId: config.modelId,
        clientImpersonation: config.clientImpersonation ?? 'none',
        authType: config.authType ?? 'api_key',
        supportsVision: config.supportsVision,
        priceInput: config.priceInput,
        priceOutput: config.priceOutput,
      },
    );
    return {
      choices: (response.choices ?? []).map((choice) => ({
        message: choice.message != null
          ? {
              role: choice.message.role ?? 'assistant',
              content: choice.message.content ?? '',
              audio: choice.message.audio ?? null,
            }
          : null,
        finish_reason: choice.finishReason,
      })),
      usage: response.usage,
    };
  }
}

function extractSpeechInput(messages: ChatMessage[] | undefined): string {
  for (const msg of messages ?? []) {
    const content = msg.content;
    if (typeof content === 'string') {
      const text = content.trim();
      if (text !== '') return text;
      continue;
    }
    if (Array.isArray(content)) {
      let joined = '';
      for (const part of content) {
        if (isPlainObject(part) && part.type === 'text' && typeof part.text === 'string') {
          joined += part.text;
        }
      }
      const text = joined.trim();
      if (text !== '') return text;
    }
  }
  throw new Error('语音合成输入文本为空');
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeSpeechFormat(value: unknown): string {
  if (typeof value !== 'string') return 'wav';
  const raw = value.trim().toLowerCase().replace(/^audio\//, '');
  return /^[a-z0-9]{1,8}$/.test(raw) ? raw : 'wav';
}

function normalizeSpeechSpeed(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const num = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : Number.NaN;
  if (!Number.isFinite(num) || num < MIN_SPEED || num > MAX_SPEED) {
    throw new Error(`语音合成语速必须为 ${MIN_SPEED}~${MAX_SPEED} 之间的数字`);
  }
  return num;
}

function resolveResponseFormat(raw: string | undefined, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const normalized = raw.trim().toLowerCase().replace(/^audio\//, '');
  return /^[a-z0-9]{1,8}$/.test(normalized) ? normalized : fallback;
}

function extractJsonAudio(parsed: Record<string, unknown>): { data: string; format?: string } | null {
  let data: string | undefined;
  let format: string | undefined;
  const audio = parsed.audio;
  if (typeof audio === 'string') {
    data = audio;
  } else if (isPlainObject(audio)) {
    if (typeof audio.data === 'string') data = audio.data;
    if (typeof audio.format === 'string') format = audio.format;
  }
  if (data == null && typeof parsed.data === 'string') data = parsed.data;
  if (data == null && typeof parsed.b64_json === 'string') data = parsed.b64_json;
  if (format == null && typeof parsed.format === 'string') format = parsed.format;
  if (data == null) return null;
  const stripped = stripDataUri(data);
  if (stripped === '') return null;
  return { data: stripped, format };
}

function stripDataUri(data: string): string {
  const text = data.trim();
  if (!text.toLowerCase().startsWith('data:')) return text;
  const comma = text.indexOf(',');
  return comma >= 0 ? text.slice(comma + 1) : text;
}

function wrapSpeechResponse(base64: string, format: string, config: LlmModelConfig): ChatResponse {
  return {
    model: config.modelId,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: '', audio: { data: base64, format } },
      finishReason: 'stop',
    }],
    usage: emptyUsage(),
  };
}

function parseEmbeddedError(parsed: Record<string, unknown>): string | null {
  const error = parsed.error;
  if (error == null) return null;
  if (typeof error === 'string') return error;
  if (isPlainObject(error) && typeof error.message === 'string' && error.message !== '') {
    return error.message;
  }
  return 'upstream returned error';
}

/** 解析阶段/非 2xx 的确定性错误：不再进入网络重试，原样抛给调用方。 */
function isTerminalSpeechError(failure: unknown): boolean {
  if (!(failure instanceof Error)) return false;
  return failure.message.startsWith('LLM API returned') || failure.message.startsWith('语音合成');
}

function maskSecret(message: string, secret: string | null | undefined): string {
  let masked = message;
  if (secret != null && secret !== '') masked = masked.split(secret).join('***');
  return masked
    .replace(/\/\/[^/\s:@]+:[^/\s@]+@/g, '//***:***@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
}

function truncateErrorBody(text: string): string {
  return text.length > ERROR_BODY_MAX_LEN ? text.slice(0, ERROR_BODY_MAX_LEN) : text;
}

/** 仅嗅探前若干字节判断是否为 JSON 对象（避免对二进制音频整包做 UTF-8 解码）。 */
function startsWithJsonObject(raw: Buffer): boolean {
  const limit = Math.min(raw.length, 64);
  for (let i = 0; i < limit; i++) {
    const b = raw[i];
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) continue;
    return b === 0x7b;
  }
  return false;
}

/** 日志用地址脱敏：去掉 userinfo / query / hash，并屏蔽密钥形态。 */
function sanitizeBaseUrl(raw: string, secret: string | null | undefined): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return maskSecret(url.toString(), secret);
  } catch {
    return maskSecret(raw, secret);
  }
}

function headerString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? '';
  return value ?? '';
}

/** 日志脱敏：input 文本用字符数占位，其余结构字段保留。 */
function redactSpeechPayload(payload: string): string {
  try {
    const body = JSON.parse(payload) as Record<string, unknown>;
    const input = typeof body.input === 'string' ? body.input : '';
    body.input = `[${[...input].length} chars]`;
    return JSON.stringify(body);
  } catch {
    return '[unparseable]';
  }
}
