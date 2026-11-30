import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import https from 'node:https';
import { ObjectStorageClient } from './object-storage.client.js';

vi.mock('node:https', () => ({ default: { request: vi.fn() } }));

const roots: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.clearAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('ObjectStorageClient PUT deadline', () => {
  it('连接成功后仍受 5 分钟绝对写时限约束', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'mao-object-storage-'));
    roots.push(root);
    const filePath = path.join(root, 'frame.jpg');
    await writeFile(filePath, Buffer.from('jpg'));

    const req = new Writable({
      write(_chunk, _encoding, callback) { callback(); },
    });
    const setTimeout = vi.fn(function (this: Writable) { return this; });
    Object.assign(req, { setTimeout });
    let responseCallback: ((response: IncomingMessage) => void) | undefined;
    vi.mocked(https.request).mockImplementation(((_url: URL, _options: unknown, callback: (response: IncomingMessage) => void) => {
      responseCallback = callback;
      return req;
    }) as never);

    vi.useFakeTimers();
    const pending = new ObjectStorageClient().putFile(
      'oss',
      { region: 'oss-cn-hangzhou', accessKeyId: 'ak', accessKeySecret: 'sk', bucket: 'bucket' },
      'browser-replays/7/99/L1/f0.jpg',
      filePath,
      'image/jpeg',
      3,
    );
    const rejection = expect(pending).rejects.toThrow('对象存储写入超过总时限');
    req.emit('socket', Object.assign(new EventEmitter(), { connecting: false }));
    expect(responseCallback).toBeTypeOf('function');
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    await rejection;
  });
});
