import fs from 'node:fs';
import path from 'node:path';
import { CliError, EXIT } from '../util/exit-codes';
import { stripModelSecrets } from '../util/redact';
import { tokenFromEnv } from '../auth/auth-store';
import type { AgentVO, CloudProject, CreateSessionRequest, FileVO, LoginVO, MessagePage, Result, SafeModelVO, SessionVO, SubagentVO, UploadConfigVO, UserInfoVO } from './types';

export interface RestClientOptions {
  baseUrl: string;
  getToken: () => Promise<string | null> | string | null;
  onUnauthorized?: () => Promise<string | null>;
  timeoutMs?: number;
  debug?: (msg: string, extra?: unknown) => void;
}

function classifyNetworkError(err: unknown, timeoutMs: number, url: string): CliError {
  const e = err as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e.name === 'AbortError') {
    return new CliError(`请求超时（${timeoutMs}ms）: ${url}`);
  }
  const code = e.cause?.code || '';
  const msg = e.message || String(err);
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /getaddrinfo/i.test(msg)) {
    return new CliError(`DNS 解析失败: ${url}`);
  }
  if (code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(msg)) {
    return new CliError(`连接被拒绝: ${url}`);
  }
  const cause = e.cause?.message ? `（${e.cause.message}）` : '';
  return new CliError(`网络请求失败: ${msg}${cause}`);
}

function unauthorizedHint(): string {
  if (tokenFromEnv()) {
    return (
      '未登录或登录已过期（HTTP 401）\n' +
      '  云端/微信场景：请确认 MAO_TOKEN 已注入（echo ${MAO_TOKEN:+injected}），必要时重开 shell 会话。'
    );
  }
  return '未登录或登录已过期（HTTP 401）。请执行 mao-agent login 或设置 MAO_TOKEN。';
}

/** 仅幂等方法允许自动重试，避免 POST 等请求在服务端已生效后重试造成重复副作用。 */
function isRetryableMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD' || method === 'PUT' || method === 'DELETE';
}

export class RestClient {
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(private readonly opts: RestClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.timeoutMs = opts.timeoutMs ?? 30000;
  }

  async login(username: string, password: string): Promise<LoginVO> {
    return this.request<LoginVO>('POST', '/v1/auth/login', { body: { username, password }, auth: false });
  }

  async refresh(refreshToken: string): Promise<LoginVO> {
    return this.request<LoginVO>('POST', '/v1/auth/refresh', { body: { refreshToken }, auth: false });
  }

  async logout(): Promise<void> {
    await this.request<unknown>('POST', '/v1/auth/logout', { body: {} });
  }

  async me(): Promise<UserInfoVO> {
    return this.request<UserInfoVO>('GET', '/v1/users/me');
  }

  async listAgents(keyword?: string): Promise<AgentVO[]> {
    return this.request<AgentVO[]>('GET', '/v1/agents', { query: { keyword, scope: 'client' } });
  }

  /**
   * 启用中的文本模型。clientVisibleOnly=true 时只取客户端可选（scope=client）：
   * 客户端选择器与按名解析用它；按 id 显式指定不受可见性限制（技术方案 2026-11-24 §9）。
   */
  async listActiveModels(options?: { clientVisibleOnly?: boolean }): Promise<SafeModelVO[]> {
    const list = await this.request<Array<SafeModelVO & { apiKey?: string }>>('GET', '/v1/models/active', {
      query: options?.clientVisibleOnly ? { scope: 'client' } : undefined,
    });
    return stripModelSecrets(list ?? []);
  }

  async createSession(req: CreateSessionRequest): Promise<SessionVO> {
    return this.request<SessionVO>('POST', '/v1/sessions', { body: req });
  }

  async getSession(id: number): Promise<SessionVO> {
    return this.request<SessionVO>('GET', `/v1/sessions/${id}`);
  }

  async listSessions(params?: { keyword?: string; status?: string }): Promise<SessionVO[]> {
    const data = await this.request<SessionVO[] | { items: SessionVO[] }>('GET', '/v1/sessions', { query: params });
    return Array.isArray(data) ? data : (data?.items ?? []);
  }

  async listMessages(id: number, params?: { roundLimit?: number; beforeMessageId?: number }): Promise<MessagePage> {
    return this.request<MessagePage>('GET', `/v1/sessions/${id}/messages`, { query: params });
  }

  async markRead(id: number): Promise<void> {
    await this.request<unknown>('PUT', `/v1/sessions/${id}/read`);
  }

  async listCloudProjects(): Promise<CloudProject[]> {
    return this.request<CloudProject[]>('GET', '/v1/sessions/cloud-projects');
  }

  /**
   * 上传到会话 runtime incoming（CLOUD，与桌面端 chatFileUpload 同一条接口）。
   * 超时按文件大小放宽（技术方案 2026-12-26 M6）：防挂死时间而非限速，
   * 服务端默认允许 1024MB，按 200KB/s 满传约 88 分钟。
   */
  async uploadIncomingFile(sessionId: number, absPath: string): Promise<FileVO & { absolutePath: string }> {
    const { size } = await fs.promises.stat(absPath);
    // Node ≥ 20：文件转 Blob，mimetype 按扩展名自动判定；Blob 可重复读取，401 重发同一份表单没有问题
    const blob = await fs.openAsBlob(absPath);
    const form = new FormData();
    form.append('file', blob, path.basename(absPath));
    form.append('sessionId', String(sessionId));
    return this.request<FileVO & { absolutePath: string }>('POST', '/v1/files/upload-incoming', {
      rawBody: form,
      timeoutMs: uploadTimeoutMs(size),
    });
  }

  /** 上传配置（桌面端同款接口）；上传前的大小预检用。 */
  async getUploadConfig(): Promise<UploadConfigVO> {
    return this.request<UploadConfigVO>('GET', '/v1/upload/config');
  }

  /** 当前会话的子代理（含边路任务下的子代理），按创建时间倒序。 */
  async listSubagents(sessionId: number): Promise<SubagentVO[]> {
    return this.request<SubagentVO[]>('GET', `/v1/sessions/${sessionId}/subagents`);
  }

  private async request<T>(
    method: string,
    apiPath: string,
    options: {
      query?: Record<string, unknown>;
      body?: unknown;
      /** multipart 等：原样作为 fetch body，不设 Content-Type、不 JSON.stringify。 */
      rawBody?: import('node:buffer').Blob | FormData | ArrayBuffer | Uint8Array | string;
      /** 覆盖本次请求的超时（默认用构造时的 timeoutMs）。 */
      timeoutMs?: number;
      auth?: boolean;
      _retried401?: boolean;
      _retriedNet?: number;
    } = {},
  ): Promise<T> {
    const url = this.buildUrl(apiPath, options.query);
    // 生效超时覆盖到超时文案（请求超时（Nms））：否则覆盖后 abort，报的却是默认值
    const effectiveTimeoutMs = options.timeoutMs ?? this.timeoutMs;
    const headers: Record<string, string> = { Accept: 'application/json' };
    const needAuth = options.auth !== false;
    let token: string | null = null;
    if (needAuth) {
      token = await Promise.resolve(this.opts.getToken());
      if (token) headers.Authorization = `Bearer ${token}`;
    }
    // rawBody（FormData）不带 Content-Type：fetch 会自动补带 boundary 的头
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';

    const debugExtra = options.rawBody !== undefined
      ? { rawBody: 'multipart' }
      : options.body !== undefined ? { body: options.body } : undefined;
    this.opts.debug?.(`${method} ${url}`, debugExtra);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers,
        body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
        signal: controller.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      // 仅幂等方法自动重试；POST 等非幂等请求可能已在服务端生效，重试会产生重复副作用
      if (isRetryableMethod(method)) {
        const netRetries = options._retriedNet ?? 0;
        if (netRetries < 2) {
          await sleep(200 * 2 ** netRetries);
          return this.request<T>(method, apiPath, { ...options, _retriedNet: netRetries + 1 });
        }
      }
      throw classifyNetworkError(err, effectiveTimeoutMs, url);
    }

    // 定时器不在响应头到达时就清除：signal 必须同时覆盖 body 读取（同 local/tools/mcp.ts
    // 对 HTTP MCP 的修复契约）——服务端挂死或持续 trickle body 时，只等响应头的 fetch 会
    // 正常返回，text() 却可能永不返回，整轮任务/收尾（如 /exit 的 markRead）随之卡死。
    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      throw classifyNetworkError(err, effectiveTimeoutMs, url);
    } finally {
      clearTimeout(timer);
    }

    let json: Result<T> | null = null;
    let parseFailure: CliError | null = null;
    if (text) {
      try {
        json = JSON.parse(text) as Result<T>;
      } catch {
        // 非 JSON body 先挂起，等 401 分支处理完再抛：反代/网关返回自己的 401 HTML 页时
        // 必须照常走 onUnauthorized 刷新/重登链——与空 body / JSON body 的 401 行为一致；
        // 提前抛 `HTTP 401: <原文>` 会让交互终端错过重新登录流程。
        parseFailure = response.ok
          ? new CliError(`响应不是合法 JSON: ${text.slice(0, 200)}`)
          : response.status === 401
            ? new CliError(unauthorizedHint())
            : new CliError(`HTTP ${response.status}: ${text.slice(0, 500)}`);
      }
    }

    this.opts.debug?.(`${method} ${url} -> ${response.status}`, json ? { code: json.code, message: json.message } : text.slice(0, 200));

    if (response.status === 401 && needAuth && !options._retried401 && this.opts.onUnauthorized) {
      const next = await this.opts.onUnauthorized();
      if (next && next !== token) {
        return this.request<T>(method, apiPath, { ...options, _retried401: true });
      }
      throw new CliError(unauthorizedHint());
    }

    if (parseFailure) throw parseFailure;

    if (!response.ok) {
      const msg = json?.message || response.statusText || '请求失败';
      if (response.status === 401) throw new CliError(unauthorizedHint());
      if (response.status >= 500 && isRetryableMethod(method)) {
        const netRetries = options._retriedNet ?? 0;
        if (netRetries < 2) {
          await sleep(200 * 2 ** netRetries);
          return this.request<T>(method, apiPath, { ...options, _retriedNet: netRetries + 1 });
        }
      }
      throw new CliError(`HTTP ${response.status}: ${msg}`);
    }

    if (json && typeof json === 'object' && Object.prototype.hasOwnProperty.call(json, 'code')) {
      if (json.code !== 0) {
        throw new CliError(`业务错误 code=${json.code}: ${json.message || '未知错误'}`, EXIT.GENERAL, json.code);
      }
      return json.data as T;
    }

    return (json as unknown as T) ?? (undefined as T);
  }

  private buildUrl(apiPath: string, query?: Record<string, unknown>): string {
    const normalized = apiPath.startsWith('/') ? apiPath : `/${apiPath}`;
    const url = new URL(this.baseUrl + normalized);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null || v === '') continue;
        url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const UPLOAD_BASE_TIMEOUT_MS = 60_000;
const UPLOAD_HEADROOM_MS = 30_000;
const UPLOAD_MAX_TIMEOUT_MS = 90 * 60 * 1000;
/** 防挂死估速下限：服务端默认允许 1024MB，按 200KB/s 满传约 88 分钟（技术方案 2026-12-26 M6）。 */
const UPLOAD_MIN_BYTES_PER_SEC = 200 * 1024;

function uploadTimeoutMs(sizeBytes: number): number {
  const est = UPLOAD_HEADROOM_MS + (sizeBytes / UPLOAD_MIN_BYTES_PER_SEC) * 1000;
  return Math.min(Math.max(est, UPLOAD_BASE_TIMEOUT_MS), UPLOAD_MAX_TIMEOUT_MS);
}
