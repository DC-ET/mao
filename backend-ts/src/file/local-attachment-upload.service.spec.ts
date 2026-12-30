import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { SendDownloadTicketService } from './send-download-ticket.service.js';
import type { Session } from '../session/types.js';
import { useTmpDir } from '../testing/tmp-dir.js';
import {
  LOCAL_ATTACHMENT_DEFAULT_MAX_SIZE_MB,
  LOCAL_ATTACHMENT_MAX_INFLIGHT_PER_USER,
  LOCAL_ATTACHMENT_STALE_MS,
  LOCAL_ATTACHMENT_TICKET_TTL_MS,
  LocalAttachmentUploadService,
} from './local-attachment-upload.service.js';

function localSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 11,
    userId: 7,
    executionMode: 'LOCAL',
    workspace: '/Users/yang/proj',
    targetDeviceId: 'dev-mac-1',
    targetDeviceName: 'Yang 的 MacBook Pro',
    ...overrides,
  } as Session;
}

function setup(options: {
  execute?: ReturnType<typeof vi.fn>;
  now?: () => number;
  getMaxSizeMb?: () => Promise<number | undefined>;
} = {}) {
  const stagingRoot = useTmpDir('mao-local-attachment-');
  const execute = options.execute ?? vi.fn(async () => ({
    absolutePath: '/Users/yang/.mao/attachments/host/11/a.txt',
    fileName: 'a.txt',
  }));
  const tickets = new SendDownloadTicketService('test-secret:local-attachment-staged', LOCAL_ATTACHMENT_TICKET_TTL_MS);
  const service = new LocalAttachmentUploadService(
    { execute } as never,
    tickets,
    '/api',
    {
      stagingRoot,
      ...(options.now ? { now: options.now } : {}),
      ...(options.getMaxSizeMb ? { getMaxSizeMb: options.getMaxSizeMb } : {}),
    },
  );
  return { service, execute, stagingRoot, tickets };
}

function parseStagedUrl(url: string): { id: string; ticket: string } {
  const parsed = new URL(url, 'https://example.com');
  expect(parsed.pathname).toBe('/api/v1/files/local-attachment-staged');
  return {
    id: parsed.searchParams.get('id') ?? '',
    ticket: parsed.searchParams.get('ticket') ?? '',
  };
}

async function errorOf(promise: Promise<unknown>): Promise<BusinessException> {
  const error = await promise.then(
    () => { throw new Error('expected rejection'); },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BusinessException);
  return error as BusinessException;
}

describe('LocalAttachmentUploadService', () => {
  it('upload：暂存写盘、签票据 URL、调 attachment_upload、返回设备结果、finally 清理', async () => {
    const { service, execute, stagingRoot } = setup();
    let capturedId = '';
    let capturedTicket = '';
    let stagedBytes: Buffer | null = null;
    execute.mockImplementationOnce(async (_session, op, params: {
      sessionId: number; fileName: string; size: number; url: string; maxSizeMb: number;
    }) => {
      expect(op).toBe('attachment_upload');
      expect(params.sessionId).toBe(11);
      expect(params.fileName).toBe('a.txt');
      expect(params.size).toBe(2);
      expect(params.maxSizeMb).toBe(LOCAL_ATTACHMENT_DEFAULT_MAX_SIZE_MB);
      const parsed = parseStagedUrl(params.url);
      capturedId = parsed.id;
      capturedTicket = parsed.ticket;
      const handle = service.resolveStagedFile(parsed.id, parsed.ticket);
      expect(handle).not.toBeNull();
      stagedBytes = readFileSync(handle!.stagingPath);
      expect(existsSync(join(stagingRoot, parsed.id))).toBe(true);
      return { absolutePath: '/Users/yang/.mao/attachments/host/11/a.txt', fileName: 'a.txt' };
    });

    const result = await service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('hi') });
    expect(result).toEqual({
      absolutePath: '/Users/yang/.mao/attachments/host/11/a.txt',
      fileName: 'a.txt',
    });
    expect(stagedBytes).toEqual(Buffer.from('hi'));
    expect(capturedId).not.toBe('');
    expect(capturedTicket).not.toBe('');
    expect(existsSync(join(stagingRoot, capturedId))).toBe(false);
    expect(service.resolveStagedFile(capturedId, capturedTicket)).toBeNull();
  });

  it('maxSizeMb 来自注入配置并写入 params；缺省 / 抛错回落 100，两侧同口径', async () => {
    const { service, execute } = setup({ getMaxSizeMb: async () => 5 });
    await service.upload(localSession(), { filename: 'a.bin', bytes: Buffer.from('12345') });
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'attachment_upload', expect.objectContaining({ maxSizeMb: 5 }));
    const tooBig = await errorOf(service.upload(localSession(), {
      filename: 'big.bin',
      bytes: Buffer.alloc(5 * 1024 * 1024 + 1),
    }));
    expect(tooBig.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(tooBig.message).toBe('文件超过 5MB 限制');

    const fallback = setup({ getMaxSizeMb: async () => { throw new Error('settings down'); } });
    await fallback.service.upload(localSession(), { filename: 'a.bin', bytes: Buffer.from('x') });
    expect(fallback.execute).toHaveBeenCalledWith(
      expect.anything(),
      'attachment_upload',
      expect.objectContaining({ maxSizeMb: LOCAL_ATTACHMENT_DEFAULT_MAX_SIZE_MB }),
    );
  });

  it('校验：非 LOCAL / 会话无效 / 空文件；设备返回缺字段 → 2001 操作返回异常', async () => {
    const { service, execute } = setup();
    const nonLocal = await errorOf(service.upload(localSession({ executionMode: 'CLOUD' }), {
      filename: 'a.txt',
      bytes: Buffer.from('x'),
    }));
    expect(nonLocal.message).toBe('仅本地任务支持该上传入口');
    const badSession = await errorOf(service.upload(localSession({ id: undefined }), {
      filename: 'a.txt',
      bytes: Buffer.from('x'),
    }));
    expect(badSession.message).toBe('会话无效');
    const empty = await errorOf(service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.alloc(0) }));
    expect(empty.message).toBe('文件为空');
    expect(execute).not.toHaveBeenCalled();

    execute.mockResolvedValueOnce({ absolutePath: '/x/a.txt' });
    const noName = await errorOf(service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('x') }));
    expect(noName.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(noName.message).toBe('操作返回异常');
  });

  it('resolveStagedFile：票据错 / 过期 / 错 uploadId / 跨用户 / 空参数一律 null', async () => {
    let captured: Record<string, unknown> = {};
    let target: ReturnType<typeof setup> | null = null;
    const execute = vi.fn(async (_s: unknown, _op: unknown, params: { url: string }) => {
      const { id, ticket } = parseStagedUrl(params.url);
      const { service, tickets } = target!;
      captured = {
        ok: service.resolveStagedFile(id, ticket),
        badTicket: service.resolveStagedFile(id, 'bad.ticket'),
        wrongId: service.resolveStagedFile('other-id', ticket),
        emptyId: service.resolveStagedFile('', ticket),
        emptyTicket: service.resolveStagedFile(id, ''),
        crossUser: service.resolveStagedFile(id, tickets.issue(id, 99).ticket),
        expired: service.resolveStagedFile(
          id,
          new SendDownloadTicketService('test-secret:local-attachment-staged', -1000).issue(id, 7).ticket,
        ),
      };
      return { absolutePath: '/Users/yang/.mao/attachments/host/11/a.txt', fileName: 'a.txt' };
    });
    const ctx = setup({ execute });
    target = ctx;
    await ctx.service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('x') });
    expect(captured.ok).not.toBeNull();
    for (const key of ['badTicket', 'wrongId', 'emptyId', 'emptyTicket', 'crossUser', 'expired']) {
      expect(captured[key], key).toBeNull();
    }
    // 上传结束后条目已清理，原合法票据也失效
    expect(ctx.service.resolveStagedFile('whatever', 'whatever')).toBeNull();
  });

  it('proxy 失败：错误上抛、暂存目录清理', async () => {
    const execute = vi.fn(async () => { throw new BusinessException(ErrorCode.PARAM_INVALID, '执行端设备已离线'); });
    const { service, stagingRoot } = setup({ execute });
    const err = await errorOf(service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('x') }));
    expect(err.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(err.message).toBe('执行端设备已离线');
    expect(readdirSync(stagingRoot)).toEqual([]);
  });

  it(`per-user 在途上限 ${LOCAL_ATTACHMENT_MAX_INFLIGHT_PER_USER}：超出的请求直接拒绝`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const execute = vi.fn(async () => {
      await gate;
      return { absolutePath: '/x/a.txt', fileName: 'a.txt' };
    });
    const { service } = setup({ execute });
    const first = service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('1') });
    const second = service.upload(localSession(), { filename: 'b.txt', bytes: Buffer.from('2') });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    const third = await errorOf(service.upload(localSession(), { filename: 'c.txt', bytes: Buffer.from('3') }));
    expect(third.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(third.message).toBe('上传任务过多，请稍后重试');
    release();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    await expect(service.upload(localSession({ id: 12, userId: 8 }), { filename: 'd.txt', bytes: Buffer.from('4') }))
      .resolves.toMatchObject({ fileName: 'a.txt' });
  });

  it('sweepStale：超过 1 小时的残留条目与暂存目录被清理；孤儿目录按 mtime 清理', async () => {
    let nowMs = 1_000_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stagedId = '';
    const execute = vi.fn(async (_s: unknown, _op: unknown, params: { url: string }) => {
      stagedId = parseStagedUrl(params.url).id;
      await gate;
      return { absolutePath: '/x/a.txt', fileName: 'a.txt' };
    });
    const { service, stagingRoot } = setup({ execute, now: () => nowMs });
    const pending = service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('1') });
    await vi.waitFor(() => expect(stagedId).not.toBe(''));
    expect(existsSync(join(stagingRoot, stagedId))).toBe(true);
    nowMs += LOCAL_ATTACHMENT_STALE_MS + 1;
    await service.sweepStale();
    expect(existsSync(join(stagingRoot, stagedId))).toBe(false);
    release();
    await pending;

    const oldDir = join(stagingRoot, 'orphan-old');
    const freshDir = join(stagingRoot, 'orphan-fresh');
    mkdirSync(join(oldDir, 'sub'), { recursive: true });
    writeFileSync(join(oldDir, 'sub', 'x.bin'), 'x');
    mkdirSync(freshDir, { recursive: true });
    const oldTime = new Date(nowMs - LOCAL_ATTACHMENT_STALE_MS - 60_000);
    utimesSync(oldDir, oldTime, oldTime);
    await service.sweepStale();
    expect(existsSync(oldDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
  });

  it('暂存根目录是符号链接时拒绝上传', async () => {
    const { stagingRoot } = setup();
    const realTarget = useTmpDir('mao-local-attachment-target-');
    const link = join(stagingRoot, 'link-root');
    symlinkSync(realTarget, link);
    const execute = vi.fn(async () => ({ absolutePath: '/x/a.txt', fileName: 'a.txt' }));
    const service = new LocalAttachmentUploadService(
      { execute } as never,
      new SendDownloadTicketService('test-secret:local-attachment-staged', LOCAL_ATTACHMENT_TICKET_TTL_MS),
      '/api',
      { stagingRoot: link },
    );
    const err = await errorOf(service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('x') }));
    expect(err.message).toBe('上传暂存目录不可用');
    expect(execute).not.toHaveBeenCalled();
  });

  it('apiPrefix 末尾斜杠归一，URL 为根相对 + 正确查询参数', async () => {
    const stagingRoot = useTmpDir('mao-local-attachment-');
    const execute = vi.fn(async () => ({ absolutePath: '/x/a.txt', fileName: 'a.txt' }));
    const service = new LocalAttachmentUploadService(
      { execute } as never,
      new SendDownloadTicketService('test-secret:local-attachment-staged', LOCAL_ATTACHMENT_TICKET_TTL_MS),
      '/api/',
      { stagingRoot },
    );
    await service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('x') });
    const url = (execute.mock.calls[0]![2] as { url: string }).url;
    expect(url.startsWith('/api/v1/files/local-attachment-staged?')).toBe(true);
    expect(url).not.toContain('/api//v1');
  });
});

describe('LocalAttachmentUploadService download streams', () => {
  it('openStagedStream：票据无效返回 null；上传结束后主动 destroy 活动下载流并删除暂存', async () => {
    let captured: { stream: ReadStream; size: number } | null = null;
    let stagedId = '';
    let serviceRef!: LocalAttachmentUploadService;
    const execute = vi.fn(async (_s: unknown, _op: unknown, params: { url: string }) => {
      const { id, ticket } = parseStagedUrl(params.url);
      stagedId = id;
      expect(serviceRef.openStagedStream(id, 'bad-ticket')).toBeNull();
      captured = serviceRef.openStagedStream(id, ticket);
      expect(captured).not.toBeNull();
      return { absolutePath: '/x/a.txt', fileName: 'a.txt' };
    });
    const { service, stagingRoot } = setup({ execute });
    serviceRef = service;
    await service.upload(localSession(), { filename: 'a.txt', bytes: Buffer.from('hi') });
    expect(captured).not.toBeNull();
    expect(captured!.size).toBe(2);
    expect(captured!.stream.destroyed).toBe(true);
    expect(existsSync(join(stagingRoot, stagedId))).toBe(false);
  });
});
