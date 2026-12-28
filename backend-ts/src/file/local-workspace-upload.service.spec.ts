import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { SendDownloadTicketService } from './send-download-ticket.service.js';
import type { Session } from '../session/types.js';
import { useTmpDir } from '../testing/tmp-dir.js';
import {
  LOCAL_UPLOAD_MAX_INFLIGHT_PER_USER,
  LOCAL_UPLOAD_STALE_MS,
  LOCAL_UPLOAD_TICKET_TTL_MS,
  LocalWorkspaceUploadService,
} from './local-workspace-upload.service.js';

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

function setup(options: { execute?: ReturnType<typeof vi.fn>; now?: () => number } = {}) {
  const stagingRoot = useTmpDir('mao-local-upload-');
  const execute = options.execute ?? vi.fn(async () => ({ path: '.' }));
  const record = vi.fn(async () => ({}));
  const tickets = new SendDownloadTicketService('test-secret:local-upload-staged', LOCAL_UPLOAD_TICKET_TTL_MS);
  const service = new LocalWorkspaceUploadService(
    { execute } as never,
    { record } as never,
    tickets,
    '/api',
    { stagingRoot, ...(options.now ? { now: options.now } : {}) },
  );
  return { service, execute, record, stagingRoot, tickets };
}

function parseStagedUrl(url: string): { id: string; index: number; ticket: string } {
  const parsed = new URL(url, 'https://example.com');
  expect(parsed.pathname).toBe('/api/v1/files/local-upload-staged');
  return {
    id: parsed.searchParams.get('id') ?? '',
    index: Number(parsed.searchParams.get('index')),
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

describe('LocalWorkspaceUploadService', () => {
  it('upload：暂存写盘、签发票据 URL（apiPrefix + uploadId:index）、调 proxy、记活动、finally 清理', async () => {
    const { service, execute, record, stagingRoot } = setup();
    let capturedId = '';
    let capturedTicket = '';
    let stagedBytes: Buffer | null = null;
    execute.mockImplementationOnce(async (_session, _op, params: { dir: string; overwrite: boolean; files: Array<{ relativePath: string; size: number; url: string }> }) => {
      expect(params.dir).toBe('docs');
      expect(params.overwrite).toBe(true);
      expect(params.files).toHaveLength(2);
      expect(params.files[0]).toMatchObject({ relativePath: 'a.txt', size: 2 });
      expect(params.files[1]).toMatchObject({ relativePath: 'sub/b.txt', size: 3 });
      const first = parseStagedUrl(params.files[0]!.url);
      capturedId = first.id;
      capturedTicket = first.ticket;
      const handle = service.resolveStagedFile(first.id, first.index, first.ticket);
      expect(handle).not.toBeNull();
      stagedBytes = readFileSync(handle!.stagingPath);
      expect(existsSync(join(stagingRoot, first.id))).toBe(true);
      return { path: 'docs' };
    });

    const result = await service.upload(
      localSession(),
      'docs',
      [
        { relativePath: 'a.txt', bytes: Buffer.from('hi') },
        { relativePath: 'sub/b.txt', bytes: Buffer.from('abc') },
      ],
      { overwrite: true, force: true },
    );
    expect(result).toEqual({ path: 'docs' });
    expect(stagedBytes).toEqual(Buffer.from('hi'));
    expect(capturedId).not.toBe('');
    expect(capturedTicket).not.toBe('');
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ id: 11 }), 'upload', expect.objectContaining({
      dir: 'docs',
      overwrite: true,
      files: expect.any(Array),
    }));
    expect(record).toHaveBeenCalledWith(
      11,
      'file_user_write',
      'docs',
      '用户上传',
      JSON.stringify({ actor: 'user', op: 'upload', force: true }),
      'SUCCESS',
      null,
    );
    expect(existsSync(join(stagingRoot, capturedId))).toBe(false);
    expect(service.resolveStagedFile(capturedId, 0, capturedTicket)).toBeNull();
  });

  it('dir 缺省 / 空串归一为根 .，返回 path 透传', async () => {
    const { service, execute } = setup();
    execute.mockResolvedValue({ path: '.' });
    await service.upload(localSession(), '', [{ relativePath: 'a.txt', bytes: Buffer.from('x') }]);
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'upload', expect.objectContaining({ dir: '.', overwrite: false }));
  });

  it('校验：空 files 2002；非法路径 2001；同批重复目标 3045（overwrite 时跳过）；父子冲突始终 2001', async () => {
    const { service, execute } = setup();
    const empty = await errorOf(service.upload(localSession(), '.', []));
    expect(empty.code).toBe(ErrorCode.PARAM_MISSING.code);
    const badDir = await errorOf(service.upload(localSession(), '../x', [{ relativePath: 'a', bytes: Buffer.from('x') }]));
    expect(badDir.message).toBe('文件路径不合法');
    const badFile = await errorOf(service.upload(localSession(), '.', [{ relativePath: '../a', bytes: Buffer.from('x') }]));
    expect(badFile.message).toBe('文件路径不合法');

    const dup = await errorOf(service.upload(localSession(), 'dir', [
      { relativePath: 'a.txt', bytes: Buffer.from('1') },
      { relativePath: 'a.txt', bytes: Buffer.from('2') },
    ]));
    expect(dup.code).toBe(ErrorCode.WORKSPACE_TARGET_EXISTS.code);
    expect(dup.message).toBe('目标已存在');

    const conflict = await errorOf(service.upload(localSession(), '.', [
      { relativePath: 'a', bytes: Buffer.from('1') },
      { relativePath: 'a/b.txt', bytes: Buffer.from('2') },
    ]));
    expect(conflict.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(conflict.message).toBe('上传路径互相冲突');

    // overwrite=true 时同批重复跳过重复检查（交设备端语义），但父子冲突仍拒绝
    execute.mockResolvedValue({ path: '.' });
    await service.upload(localSession(), '.', [
      { relativePath: 'a.txt', bytes: Buffer.from('1') },
      { relativePath: 'a.txt', bytes: Buffer.from('2') },
    ], { overwrite: true });
    expect(execute).toHaveBeenCalledTimes(1);
    const conflictOverwrite = await errorOf(service.upload(localSession(), '.', [
      { relativePath: 'a', bytes: Buffer.from('1') },
      { relativePath: 'a/b.txt', bytes: Buffer.from('2') },
    ], { overwrite: true }));
    expect(conflictOverwrite.message).toBe('上传路径互相冲突');
  });

  it('resolveStagedFile：票据错 / 过期 / 错 index / 错 uploadId / 跨用户 / 越界 index 一律 null', async () => {
    let results: Record<string, unknown> = {};
    let executeImpl: ((params: { files: Array<{ url: string }> }) => void) | null = null;
    const execute = vi.fn(async (_s: unknown, _op: unknown, params: { files: Array<{ url: string }> }) => {
      executeImpl?.(params);
      return { path: '.' };
    });
    const { service, tickets } = setup({ execute });
    executeImpl = (params) => {
      const { id, index, ticket } = parseStagedUrl(params.files[0]!.url);
      results = {
        ok: service.resolveStagedFile(id, index, ticket),
        badTicket: service.resolveStagedFile(id, index, 'bad.ticket'),
        wrongIndex: service.resolveStagedFile(id, 1, ticket),
        wrongId: service.resolveStagedFile('other-id', index, ticket),
        negativeIndex: service.resolveStagedFile(id, -1, ticket),
        emptyTicket: service.resolveStagedFile(id, index, ''),
        // 跨用户：同 fileId 但 userId 不同的合法票据
        crossUser: service.resolveStagedFile(id, index, tickets.issue(`${id}:${index}`, 99).ticket),
        // 过期票据（TTL 负值即过期）
        expired: service.resolveStagedFile(
          id,
          index,
          new SendDownloadTicketService('test-secret:local-upload-staged', -1000).issue(`${id}:${index}`, 7).ticket,
        ),
      };
    };
    await service.upload(localSession(), '.', [{ relativePath: 'a.txt', bytes: Buffer.from('x') }]);
    expect(results.ok).not.toBeNull();
    for (const key of ['badTicket', 'wrongIndex', 'wrongId', 'negativeIndex', 'emptyTicket', 'crossUser', 'expired']) {
      expect(results[key], key).toBeNull();
    }
    // 上传结束后条目已清理，原合法票据也失效
    const parsed = parseStagedUrl((execute.mock.calls[0]![2] as { files: Array<{ url: string }> }).files[0]!.url);
    expect(service.resolveStagedFile(parsed.id, parsed.index, parsed.ticket)).toBeNull();
  });

  it('proxy 失败：错误上抛、不记活动、暂存目录清理', async () => {
    const execute = vi.fn(async () => { throw new BusinessException(ErrorCode.WORKSPACE_TARGET_EXISTS, '目标已存在'); });
    const { service, record, stagingRoot } = setup({ execute });
    const err = await errorOf(service.upload(localSession(), '.', [{ relativePath: 'a.txt', bytes: Buffer.from('x') }]));
    expect(err.code).toBe(3045);
    expect(record).not.toHaveBeenCalled();
    expect(existsSync(stagingRoot)).toBe(true);
    // uploadId 子目录已删（stagingRoot 本身可保留）
    const { readdirSync } = await import('node:fs');
    expect(readdirSync(stagingRoot)).toEqual([]);
  });

  it('返回数据形状异常 → 2001 操作返回异常', async () => {
    const execute = vi.fn(async () => ({}));
    const { service, record } = setup({ execute });
    const err = await errorOf(service.upload(localSession(), '.', [{ relativePath: 'a.txt', bytes: Buffer.from('x') }]));
    expect(err.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(err.message).toBe('操作返回异常');
    expect(record).not.toHaveBeenCalled();
  });

  it(`per-user 在途上限 ${LOCAL_UPLOAD_MAX_INFLIGHT_PER_USER}：超出的请求直接拒绝`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const execute = vi.fn(async () => { await gate; return { path: '.' }; });
    const { service } = setup({ execute });
    const first = service.upload(localSession(), '.', [{ relativePath: 'a.txt', bytes: Buffer.from('1') }]);
    const second = service.upload(localSession(), '.', [{ relativePath: 'b.txt', bytes: Buffer.from('2') }]);
    const third = await errorOf(service.upload(localSession(), '.', [{ relativePath: 'c.txt', bytes: Buffer.from('3') }]));
    expect(third.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(third.message).toBe('上传任务过多，请稍后重试');
    release();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    // 另一个用户不被前一个用户的在途计数影响（相同 session 归属除外）
    execute.mockResolvedValue({ path: '.' });
    await expect(service.upload(localSession({ id: 12, userId: 8 }), '.', [{ relativePath: 'd.txt', bytes: Buffer.from('4') }])).resolves.toEqual({ path: '.' });
  });

  it('sweepStale：超过 1 小时的残留条目与暂存目录被清理', async () => {
    let nowMs = 1_000_000;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let stagedId = '';
    const execute = vi.fn(async (_s: unknown, _op: unknown, params: { files: Array<{ url: string }> }) => {
      stagedId = parseStagedUrl(params.files[0]!.url).id;
      await gate;
      return { path: '.' };
    });
    const { service, stagingRoot } = setup({ execute, now: () => nowMs });
    const pending = service.upload(localSession(), '.', [{ relativePath: 'a.txt', bytes: Buffer.from('1') }]);
    await vi.waitFor(() => expect(stagedId).not.toBe(''));
    expect(existsSync(join(stagingRoot, stagedId))).toBe(true);
    nowMs += LOCAL_UPLOAD_STALE_MS + 1;
    await service.sweepStale();
    expect(existsSync(join(stagingRoot, stagedId))).toBe(false);
    release();
    await pending;
  });

  it('sweepStale：重启后索引丢失的孤儿目录按 mtime 清理，新鲜目录保留', async () => {
    const { utimesSync, mkdirSync, writeFileSync, existsSync: exists } = await import('node:fs');
    const { service, stagingRoot } = setup();
    const oldDir = join(stagingRoot, 'orphan-old');
    const freshDir = join(stagingRoot, 'orphan-fresh');
    mkdirSync(join(oldDir, 'sub'), { recursive: true });
    writeFileSync(join(oldDir, 'sub', 'x.bin'), 'x');
    mkdirSync(freshDir, { recursive: true });
    const oldTime = new Date(Date.now() - LOCAL_UPLOAD_STALE_MS - 60_000);
    utimesSync(oldDir, oldTime, oldTime);
    await service.sweepStale();
    expect(exists(oldDir)).toBe(false);
    expect(exists(freshDir)).toBe(true);
  });

  it('暂存根目录是符号链接时拒绝上传（防共享 /tmp 固定名被劫持）', async () => {
    const { mkdtempSync, symlinkSync } = await import('node:fs');
    const { stagingRoot } = setup();
    const realTarget = mkdtempSync(join(useTmpDir('mao-local-upload-target-'), 'real'));
    // 用 setup() 生成的 stagingRoot 已被 useTmpDir 建为真实目录，这里另起服务指向软链路径
    const link = join(stagingRoot, 'link-root');
    symlinkSync(realTarget, link);
    const execute = vi.fn(async () => ({ path: '.' }));
    const service = new LocalWorkspaceUploadService(
      { execute } as never,
      { record: vi.fn(async () => ({})) } as never,
      new SendDownloadTicketService('test-secret:local-upload-staged', LOCAL_UPLOAD_TICKET_TTL_MS),
      '/api',
      { stagingRoot: link },
    );
    const err = await errorOf(service.upload(localSession(), '.', [{ relativePath: 'a.txt', bytes: Buffer.from('x') }]));
    expect(err.message).toBe('上传暂存目录不可用');
    expect(execute).not.toHaveBeenCalled();
  });
});
