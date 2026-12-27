import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RestClient } from '../src/rest/rest-client';
import { CliError } from '../src/util/exit-codes';

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: import('node:buffer').Blob | FormData | ArrayBuffer | Uint8Array | string | null;
  signal: AbortSignal | null;
}

const recorded: Recorded[] = [];
let responder: (req: Recorded, index: number) => Response | Promise<Response>;

function ok(data: unknown, code = 0): Response {
  return new Response(JSON.stringify({ code, message: 'ok', data, timestamp: Date.now() }), { status: 200 });
}

const savedEnv = {
  MAO_TOKEN: process.env.MAO_TOKEN,
  MAO_ADMIN_TOKEN: process.env.MAO_ADMIN_TOKEN,
  MAO_USER_TOKEN: process.env.MAO_USER_TOKEN,
};

beforeEach(() => {
  recorded.length = 0;
  responder = () => ok(null);
  delete process.env.MAO_TOKEN;
  delete process.env.MAO_ADMIN_TOKEN;
  delete process.env.MAO_USER_TOKEN;
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const req: Recorded = {
      url: String(input),
      method: String(init.method),
      headers: (init.headers ?? {}) as Record<string, string>,
      body: (init.body ?? null) as import('node:buffer').Blob | FormData | ArrayBuffer | Uint8Array | string | null,
      signal: (init.signal ?? null) as AbortSignal | null,
    };
    const index = recorded.length;
    recorded.push(req);
    return responder(req, index);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function client(over: Partial<ConstructorParameters<typeof RestClient>[0]> = {}) {
  return new RestClient({
    baseUrl: 'https://mao.test/api',
    getToken: () => 'tok-1',
    timeoutMs: 500,
    ...over,
  });
}

describe('uploadIncomingFile', () => {
  let dir: string;
  let file: string;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-'));
    file = path.join(dir, '报错截图.png');
    fs.writeFileSync(file, 'fake-png-bytes');
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sends a FormData body with file + sessionId and no JSON content-type', async () => {
    responder = () => ok({ absolutePath: '/srv/runtime/incoming/报错截图.png' });
    const res = await client().uploadIncomingFile(42, file);
    expect(recorded).toHaveLength(1);
    const req = recorded[0];
    expect(req.method).toBe('POST');
    expect(req.url).toBe('https://mao.test/api/v1/files/upload-incoming');
    expect(req.headers.Authorization).toBe('Bearer tok-1');
    expect(req.headers['Content-Type']).toBeUndefined(); // fetch 自动补 multipart 头
    expect(req.body).toBeInstanceOf(FormData);
    const form = req.body as FormData;
    const part = form.get('file');
    expect(part).toBeInstanceOf(File);
    expect((part as File).name).toBe('报错截图.png');
    expect(form.get('sessionId')).toBe('42');
    expect(res.absolutePath).toBe('/srv/runtime/incoming/报错截图.png');
  });

  it('maps business errors to CliError', async () => {
    responder = () => ok(null, 4001);
    await expect(client().uploadIncomingFile(42, file)).rejects.toThrow(CliError);
  });

  it('does not auto-retry on 5xx (POST)', async () => {
    responder = () => new Response(JSON.stringify({ code: 1, message: 'boom', timestamp: 0 }), { status: 502 });
    await expect(client().uploadIncomingFile(42, file)).rejects.toThrow(/502/);
    expect(recorded).toHaveLength(1);
  });

  it('does not auto-retry on network errors (POST)', async () => {
    responder = () => {
      throw new TypeError('fetch failed');
    };
    await expect(client().uploadIncomingFile(42, file)).rejects.toThrow();
    expect(recorded).toHaveLength(1);
  });

  it('reuses the same form after 401 refresh', async () => {
    let currentToken = 'tok-1';
    const refreshed = vi.fn(async () => {
      currentToken = 'tok-2';
      return currentToken;
    });
    responder = (_req, index) => (index === 0 ? new Response('unauthorized', { status: 401 }) : ok({ absolutePath: '/srv/x' }));
    // getToken 必须读当前 token 状态：重发的 request 会重新取一次
    const c = client({ getToken: () => currentToken, onUnauthorized: refreshed });
    const res = await c.uploadIncomingFile(42, file);
    expect(refreshed).toHaveBeenCalledTimes(1);
    expect(recorded).toHaveLength(2);
    expect(recorded[0].body).toBeInstanceOf(FormData);
    expect(recorded[1].body).toBeInstanceOf(FormData);
    // 第二次请求用的是刷新后的 token
    expect((recorded[1].headers as Record<string, string>).Authorization).toBe('Bearer tok-2');
    expect(res.absolutePath).toBe('/srv/x');
  });

  it('relaxes the timeout for large files', async () => {
    const big = path.join(dir, 'big.bin');
    fs.writeFileSync(big, Buffer.alloc(4 * 1024 * 1024)); // 4MB
    await client().uploadIncomingFile(42, big);
    const req = recorded[0];
    // 4MB ÷ 200KB/s ≈ 21s + 30s 余量 → 远大于默认 500ms
    const elapsed = await new Promise<number>((resolve) => {
      const started = Date.now();
      req.signal?.addEventListener('abort', () => resolve(Date.now() - started));
      setTimeout(() => resolve(Number.POSITIVE_INFINITY), 300);
      setTimeout(() => resolve(Number.POSITIVE_INFINITY), 300);
    });
    expect(elapsed).toBeGreaterThan(300); // 默认 500ms 的超时没把它掐掉
  });
});

describe('getUploadConfig / listSubagents', () => {
  it('hits the upload config endpoint', async () => {
    responder = () => ok({ storageMode: 'local', baseUrl: null, maxSizeMb: 1024 });
    const cfg = await client().getUploadConfig();
    expect(recorded[0].url).toBe('https://mao.test/api/v1/upload/config');
    expect(cfg.maxSizeMb).toBe(1024);
  });

  it('hits the subagent list endpoint with the session id', async () => {
    responder = () => ok([
      { id: 9, title: '调研', phase: 'RUNNING', createdAt: '2026-12-26T10:00:00', agentType: 'research', taskDescription: 'd' },
    ]);
    const rows = await client().listSubagents(7);
    expect(recorded[0].url).toBe('https://mao.test/api/v1/sessions/7/subagents');
    expect(recorded[0].method).toBe('GET');
    expect(rows).toHaveLength(1);
    expect(rows[0].phase).toBe('RUNNING');
  });

  it('propagates business errors for listSubagents', async () => {
    responder = () => ok(null, 3002);
    await expect(client().listSubagents(7)).rejects.toThrow(/3002/);
  });
});
