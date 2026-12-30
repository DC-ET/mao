import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  hostKeyFromBaseUrl,
  saveAttachmentFromUrl,
  sanitizeAttachmentName,
} from '../src/local/attachment-save';
import { executeFileOp, FILE_OP_CAPABILITIES } from '../src/local/file-ops';

const homes: string[] = [];
const servers: http.Server[] = [];

function makeHome(): string {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mao-attach-cli-')));
  homes.push(home);
  return home;
}

async function startServer(handler: http.RequestListener): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const home of homes.splice(0)) {
    await fsp.rm(home, { recursive: true, force: true });
  }
});

describe('attachment-save（CLI 附件中继落盘）', () => {
  it('sanitize 与 hostKey 口径', () => {
    expect(sanitizeAttachmentName('../../x.txt')).toBe('x.txt');
    expect(sanitizeAttachmentName('CON.txt')).toBe('_CON.txt');
    expect(sanitizeAttachmentName('')).toBe('attachment');
    expect(hostKeyFromBaseUrl('https://mao.example.com/api')).toBe('mao.example.com');
    expect(hostKeyFromBaseUrl('http://127.0.0.1:9080/api')).toBe('127.0.0.1_9080');
    expect(hostKeyFromBaseUrl('not a url')).toBe('default');
  });

  it('成功下载并落到 ~/.mao/attachments/<hostKey>/<sid>/，重名 -1 递增', async () => {
    const home = makeHome();
    const payload = Buffer.from('relayed attachment');
    const base = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/api/v1/files/local-attachment-staged' && url.searchParams.get('ticket') === 't1') {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': payload.length,
        });
        res.end(payload);
        return;
      }
      res.writeHead(403);
      res.end();
    });
    const params = {
      url: '/api/v1/files/local-attachment-staged?id=u1&ticket=t1',
      fileName: 'a.txt',
      size: payload.length,
      maxSizeMb: 10,
      sessionId: 12,
      apiBase: base,
      homeDir: home,
    };
    const first = await saveAttachmentFromUrl(params);
    expect(first.ok).toBe(true);
    const expectedDir = path.join(home, '.mao', 'attachments', hostKeyFromBaseUrl(base), '12');
    expect(first).toEqual({
      ok: true,
      absolutePath: path.join(expectedDir, 'a.txt'),
      fileName: 'a.txt',
    });
    if (first.ok) expect(fs.readFileSync(first.absolutePath)).toEqual(payload);

    const second = await saveAttachmentFromUrl(params);
    expect(second).toMatchObject({ ok: true, fileName: 'a-1.txt' });
  });

  it('校验：文件名无效 / 会话无效 / 空 / 超限直接拒绝且不建目录', async () => {
    const home = makeHome();
    const base = {
      url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
      fileName: 'a.txt',
      size: 1,
      maxSizeMb: 1,
      sessionId: 3,
      apiBase: 'http://127.0.0.1:1',
      homeDir: home,
    };
    expect(await saveAttachmentFromUrl({ ...base, fileName: ' ' })).toMatchObject({ ok: false, error: '文件名无效' });
    expect(await saveAttachmentFromUrl({ ...base, sessionId: 0 })).toMatchObject({ ok: false, error: '会话无效' });
    expect(await saveAttachmentFromUrl({ ...base, size: 0 })).toMatchObject({ ok: false, error: '文件为空，无法发送' });
    expect(await saveAttachmentFromUrl({ ...base, size: 2 * 1024 * 1024 }))
      .toMatchObject({ ok: false, error: '文件超过 1MB 限制' });
    expect(fs.existsSync(path.join(home, '.mao'))).toBe(false);
  });

  it('HTTP 非 2xx / 字节数不符 / 超过声明大小：拒绝且不留临时文件', async () => {
    const home = makeHome();
    const notFoundBase = await startServer((_req, res) => {
      res.writeHead(403);
      res.end('nope');
    });
    const denied = await saveAttachmentFromUrl({
      url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
      fileName: 'a.txt',
      size: 4,
      maxSizeMb: 10,
      sessionId: 3,
      apiBase: notFoundBase,
      homeDir: home,
    });
    expect(denied).toMatchObject({ ok: false, error: '附件下载凭据无效或已过期' });
    const dir = path.join(home, '.mao', 'attachments', hostKeyFromBaseUrl(notFoundBase), '3');
    expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);

    const shortBase = await startServer((_req, res) => {
      res.writeHead(200);
      res.end(Buffer.from('abc'));
    });
    const short = await saveAttachmentFromUrl({
      url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
      fileName: 'a.txt',
      size: 5,
      maxSizeMb: 10,
      sessionId: 3,
      apiBase: shortBase,
      homeDir: home,
    });
    expect(short).toMatchObject({ ok: false, error: '附件内容不完整' });
    const dir2 = path.join(home, '.mao', 'attachments', hostKeyFromBaseUrl(shortBase), '3');
    expect(fs.existsSync(dir2) ? fs.readdirSync(dir2) : []).toEqual([]);

    const longBase = await startServer((_req, res) => {
      res.writeHead(200);
      res.end(Buffer.from('abcdefgh'));
    });
    const long = await saveAttachmentFromUrl({
      url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
      fileName: 'a.txt',
      size: 4,
      maxSizeMb: 10,
      sessionId: 3,
      apiBase: longBase,
      homeDir: home,
    });
    expect(long).toMatchObject({ ok: false, error: '附件内容不完整' });
  });

  it('executeFileOp：attachment_upload 不依赖 workspace，能力常量含 attachment_upload', async () => {
    const home = makeHome();
    const payload = Buffer.from('from relay');
    const base = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x');
      if (url.pathname === '/api/v1/files/local-attachment-staged') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(payload);
        return;
      }
      res.writeHead(403);
      res.end();
    });
    expect(FILE_OP_CAPABILITIES).toEqual(['file_op', 'file_op_write', 'attachment_upload', 'git_op']);
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    let frame;
    try {
      frame = await executeFileOp(
        11,
        {
          requestId: 'r1',
          op: 'attachment_upload',
          workspace: '',
          params: {
            sessionId: 12,
            fileName: 'a.txt',
            size: payload.length,
            maxSizeMb: 10,
            url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
          },
        },
        { apiBase: base },
      );
    } finally {
      if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
    }
    expect(frame.ok).toBe(true);
    const dir = path.join(home, '.mao', 'attachments', hostKeyFromBaseUrl(base), '12');
    expect(frame.data).toEqual({
      absolutePath: path.join(dir, 'a.txt'),
      fileName: 'a.txt',
    });
  });
});

describe('attachment-save 总时长超时', () => {
  it('持续有字节但超过总 deadline：中断并清理临时文件，不落盘', async () => {
    const home = makeHome();
    const base = await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.from('pa'));
    });
    const started = Date.now();
    const result = await saveAttachmentFromUrl({
      url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
      fileName: 'slow.bin',
      size: 4,
      maxSizeMb: 10,
      sessionId: 3,
      apiBase: base,
      homeDir: home,
      totalTimeoutMs: 300,
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false ? result.error : '').toContain('附件下载超时');
    expect(Date.now() - started).toBeLessThan(3000);
    const dir = path.join(home, '.mao', 'attachments', hostKeyFromBaseUrl(base), '3');
    const listing = await fsp.readdir(dir).catch(() => []);
    expect(listing).toEqual([]);
  });
});
