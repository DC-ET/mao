import http from 'node:http';
import type { RequestOptions } from 'node:http';
import https from 'node:https';
import { isPrivateOrReservedIp, resolveHostIps } from '../common/ssrf.js';

/**
 * 信号哨兵探针执行器（docs/plan/2026-10/2026-10-11-signal-watcher-technical-design.md §5.2）。
 *
 * 与 `harness/tool/impl/fetch-bytes.ts` 的差异：支持任意方法 + 自定义请求头 + body，
 * 且**任何完成响应的状态码都是合法判定输入**（ok=true），只有网络错误 / 超时 / 超大小
 * 上限 / 重定向才算失败（ok=false）。仿其 node:http 双 timer + 流式上限结构。
 */

const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_READ_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 1024 * 1024;

export interface ProbeRequest {
  url: string;
  /** GET / POST。 */
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface ProbeResult {
  /** 是否取得完成响应（网络/超时/超限为 false；3xx 不跟随但仍是完成响应，没有响应体）。 */
  ok: boolean;
  httpStatus: number | null;
  /** utf8 解码的响应体；失败或超限为 null。 */
  body: string | null;
  /** 响应体原始字节（哈希用，避免解码差异影响判定）；失败或超限为 null。 */
  bodyBytes: Buffer | null;
  error: string | null;
  durationMs: number;
}

export interface ProbeTimeouts {
  connectTimeoutMs?: number;
  readTimeoutMs?: number;
}

/** 错误信息脱敏：只回协议级原因，不拼 URL、不回响应体（防内网探测信息经错误串泄露）。 */
function safeError(err: unknown): string {
  const code = (err as { code?: string } | null)?.code;
  if (typeof code === 'string' && code !== '') return `连接失败: ${code}`;
  const message = (err as { message?: string } | null)?.message;
  return typeof message === 'string' && message !== '' ? message.slice(0, 200) : '连接失败';
}

/** 请求头名大小写不敏感匹配（HTTP 头名大小写不敏感，Content-Length 可能被写成任意变体）。 */
function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

/** URL 主机名是否为 IP 字面量（IPv4 点分 / IPv6 含冒号）：字面量的私网判定由 assertProbeUrl 负责。 */
function isIpLiteralHost(hostname: string): boolean {
  const bare = hostname.replace(/^\[|\]$/g, '');
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare) || bare.includes(':');
}

/**
 * 解析并校验探测目标（SSRF 执行层防线）：域名解析出的每个 IP 都必须是公网地址
 * （逐 IP 判环回/私网/链路本地/元数据段，与 http-api-executor 同口径），
 * 返回钉住的连接地址；字面量 IP 无需解析/钉住。
 */
async function resolveValidatedTarget(parsed: URL): Promise<{ address: string } | { error: string }> {
  if (isIpLiteralHost(parsed.hostname)) {
    // 字面量入口已由 assertProbeUrl 拦截私网/环回（保存与执行前各一次），连接期无需二次解析
    return { address: '' };
  }
  const ips = await resolveHostIps(parsed.hostname);
  if (ips.length === 0) {
    return { error: '域名解析失败，无法校验目标地址' };
  }
  if (ips.some((ip) => isPrivateOrReservedIp(ip))) {
    return { error: '目标地址不允许指向私网/环回/链路本地地址' };
  }
  return { address: ips[0]! };
}

/** 连接期钉住已校验 IP：不再走系统 DNS，防 DNS 重绑定在连接时把地址换回内网。 */
function pinnedLookup(address: string): NonNullable<RequestOptions['lookup']> {
  const family = address.includes(':') ? 6 : 4;
  return ((_hostname: string, _options: unknown, callback: (err: Error | null, addr: string, family: number) => void) => {
    callback(null, address, family);
  }) as unknown as NonNullable<RequestOptions['lookup']>;
}

export async function executeProbe(
  req: ProbeRequest,
  timeouts: ProbeTimeouts = {},
): Promise<ProbeResult> {
  const connectTimeoutMs = timeouts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const readTimeoutMs = timeouts.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  const startedAt = Date.now();
  const elapsed = (): number => Math.max(0, Date.now() - startedAt);
  const failure = (error: string, httpStatus: number | null = null): ProbeResult => ({
    ok: false, httpStatus, body: null, bodyBytes: null, error, durationMs: elapsed(),
  });

  let parsed: URL;
  try {
    parsed = new URL(req.url);
  } catch {
    return failure('URL 不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return failure('URL 仅支持 http/https');
  }

  // SSRF 执行层防线：域名在连接前解析并逐 IP 判定，私网/环回/链路本地一律拒绝；
  // 通过校验后连接只使用已校验 IP（lookup 钉住），防 DNS 重绑定在连接期换回内网地址。
  // 字面量 IP 的私网判定由 assertProbeUrl 负责（保存/执行前已校验），此处直接放行。
  const target = await resolveValidatedTarget(parsed);
  if ('error' in target) {
    return failure(target.error);
  }

  return new Promise<ProbeResult>((resolve) => {
    let settled = false;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let readTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (connectTimer) clearTimeout(connectTimer);
      if (readTimer) clearTimeout(readTimer);
    };
    const finish = (result: Omit<ProbeResult, 'durationMs'>): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve({ ...result, durationMs: elapsed() });
    };

    const lib = parsed.protocol === 'https:' ? https : http;
    // 有 body 时必须显式给 Content-Length：Node 在未指定长度时默认走 chunked，对要求定长的
    // 目标（网关 / 严格的旧服务）会 411 拒绝，而错误页还会被当正常响应建成假基线。
    // content-length 在输入校验里仍属禁填（probe-validate）：长度由服务端按实际发出的
    // body 字节数代填，既不允许用户填错，也不放开这条注入面。
    const headers: Record<string, string> = { ...req.headers };
    if (req.body != null && !hasHeader(headers, 'content-length')) {
      headers['Content-Length'] = String(Buffer.byteLength(req.body, 'utf8'));
    }
    let request: http.ClientRequest;
    try {
      // 注意：`redirect` 不是 http.RequestOptions 的合法字段，禁重定向由响应回调里
      // 对 3xx 直接判失败实现（见下方 response 分支）。
      request = lib.request(parsed, {
        method: req.method,
        headers,
        ...(target.address === '' ? {} : { lookup: pinnedLookup(target.address) }),
      });
    } catch (e) {
      finish({ ok: false, httpStatus: null, body: null, bodyBytes: null, error: safeError(e) });
      return;
    }

    if (req.body != null) {
      request.write(req.body);
    }
    request.end();

    request.on('error', (err) => {
      finish({ ok: false, httpStatus: null, body: null, bodyBytes: null, error: safeError(err) });
    });

    connectTimer = setTimeout(() => {
      request.destroy();
      finish({ ok: false, httpStatus: null, body: null, bodyBytes: null, error: '连接超时，目标服务器无响应' });
    }, connectTimeoutMs);

    request.on('response', (res) => {
      if (connectTimer) clearTimeout(connectTimer);
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400) {
        // 禁重定向（与出站投递口径一致）：跟随会让 URL 校验失效。
        // 3xx 本身是完成响应：STATUS_CODE 模式按状态码判定；HASH / JSON_FIELD 没有可判定正文，
        // 由判定层按失败处理。
        res.resume();
        finish({ ok: true, httpStatus: status, body: null, bodyBytes: null, error: null });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      readTimer = setTimeout(() => {
        request.destroy();
        finish({ ok: false, httpStatus: status, body: null, bodyBytes: null, error: '读取超时，目标服务器无响应' });
      }, readTimeoutMs);

      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          request.destroy();
          finish({
            ok: false,
            httpStatus: status,
            body: null,
            bodyBytes: null,
            error: `响应体超过 ${Math.floor(MAX_BODY_BYTES / (1024 * 1024))}MB 上限`,
          });
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const bytes = Buffer.concat(chunks);
        finish({
          ok: true,
          httpStatus: status,
          body: bytes.toString('utf8'),
          bodyBytes: bytes,
          error: null,
        });
      });
      res.on('error', (err) => {
        finish({ ok: false, httpStatus: status, body: null, bodyBytes: null, error: safeError(err) });
      });
    });
  });
}
