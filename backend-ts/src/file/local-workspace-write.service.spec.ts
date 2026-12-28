import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import {
  assertLocalBaseName,
  LocalWorkspaceWriteService,
  normalizeLocalRelativePath,
  normalizeUploadRelativePath,
} from './local-workspace-write.service.js';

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

function setup() {
  const execute = vi.fn(async () => ({ path: 'new-path' }));
  const record = vi.fn(async () => ({}));
  const service = new LocalWorkspaceWriteService({ execute } as never, { record } as never);
  return { service, execute, record };
}

async function errorOf(promise: Promise<unknown>): Promise<BusinessException> {
  const error = await promise.then(
    () => { throw new Error('expected rejection'); },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BusinessException);
  return error as BusinessException;
}

describe('normalizeLocalRelativePath（服务端路径校验）', () => {
  it('接受普通相对路径、反斜杠归一与根 .', () => {
    expect(normalizeLocalRelativePath('a.txt')).toBe('a.txt');
    expect(normalizeLocalRelativePath('docs/a.txt')).toBe('docs/a.txt');
    expect(normalizeLocalRelativePath('docs\\a.txt')).toBe('docs/a.txt');
    expect(normalizeLocalRelativePath('.')).toBe('.');
    expect(normalizeLocalRelativePath('中文 文件.md')).toBe('中文 文件.md');
  });

  it('拒绝空 / 非字符串 / 绝对 / 盘符 / .. / 空段 / 段内冒号 / NUL / 超长', () => {
    const invalid = [
      '', null, undefined, 123,
      '/etc/passwd', '\\abs', 'C:\\Windows', 'c:foo',
      '..', '../a', 'a/../b', 'a/./b', 'a//b', 'a/', 'a:b/c',
      'a\0b', 'x'.repeat(513),
    ];
    for (const input of invalid) {
      expect(() => normalizeLocalRelativePath(input)).toThrowError(/文件路径不合法/);
    }
  });

  it('normalizeUploadRelativePath 不接受根 .', () => {
    expect(normalizeUploadRelativePath('a/b.txt')).toBe('a/b.txt');
    expect(() => normalizeUploadRelativePath('.')).toThrowError(/文件路径不合法/);
  });
});

describe('assertLocalBaseName', () => {
  it('接受正常单段名称，拒绝分隔符 / 冒号 / 空 / 空白 / 点', () => {
    expect(() => assertLocalBaseName('b.md')).not.toThrow();
    expect(() => assertLocalBaseName('中文.md')).not.toThrow();
    for (const name of ['', ' ', ' a', 'a ', '.', '..', 'a/b', 'a\\b', 'a:b', 'a\0b', null]) {
      expect(() => assertLocalBaseName(name)).toThrowError(/名称不合法/);
    }
  });

  it('拒绝超过 255 字节的名称（UTF-8 字节口径）', () => {
    expect(() => assertLocalBaseName('a'.repeat(255))).not.toThrow();
    expect(() => assertLocalBaseName('a'.repeat(256))).toThrowError(/名称过长/);
    expect(() => assertLocalBaseName('中'.repeat(86))).toThrowError(/名称过长/);
  });
});

describe('LocalWorkspaceWriteService', () => {
  it('mkdir：路径归一后下发，成功后写 file_user_write 活动记录', async () => {
    const { service, execute, record } = setup();
    execute.mockResolvedValue({ path: 'docs/new' });
    const result = await service.mkdir(localSession(), 'docs\\new', { force: true });
    expect(result).toEqual({ path: 'docs/new' });
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ id: 11 }), 'mkdir', { path: 'docs/new' });
    expect(record).toHaveBeenCalledWith(
      11,
      'file_user_write',
      'docs/new',
      '用户新建目录',
      JSON.stringify({ actor: 'user', op: 'mkdir', force: true }),
      'SUCCESS',
      null,
    );
  });

  it('write：content null 归一为空串，overwrite 透传；非字符串 / NUL / 超 10MB 拒绝', async () => {
    const { service, execute, record } = setup();
    execute.mockResolvedValue({ path: 'a.md' });
    await service.write(localSession(), 'a.md', undefined, { overwrite: true });
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'write', { path: 'a.md', content: '', overwrite: true });
    expect(record).toHaveBeenCalledWith(11, 'file_user_write', 'a.md', '用户新建文件', JSON.stringify({ actor: 'user', op: 'write' }), 'SUCCESS', null);

    const notString = await errorOf(service.write(localSession(), 'a.md', { x: 1 } as never));
    expect(notString.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(notString.message).toBe('文件内容不合法');
    const nul = await errorOf(service.write(localSession(), 'a.md', 'a\0b'));
    expect(nul.message).toBe('文件内容不能包含空字节');
    const tooBig = await errorOf(service.write(localSession(), 'a.md', 'x'.repeat(10 * 1024 * 1024 + 1)));
    expect(tooBig.message).toBe('文件内容超过 10MB');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('write：10MB 边界允许（UTF-8 字节口径）', async () => {
    const { service, execute } = setup();
    execute.mockResolvedValue({ path: 'big.txt' });
    const content = 'x'.repeat(10 * 1024 * 1024);
    await expect(service.write(localSession(), 'big.txt', content)).resolves.toEqual({ path: 'big.txt' });
    expect(vi.mocked(execute).mock.calls[0]?.[2]).toMatchObject({ content });
  });

  it('rename：newName 校验、根保护、活动 target 用 from → 返回 path', async () => {
    const { service, execute, record } = setup();
    execute.mockResolvedValue({ path: 'docs/b.md' });
    await service.rename(localSession(), 'docs/a.md', 'b.md');
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'rename', { path: 'docs/a.md', newName: 'b.md' });
    expect(record).toHaveBeenCalledWith(11, 'file_user_write', 'docs/a.md → docs/b.md', '用户重命名', JSON.stringify({ actor: 'user', op: 'rename' }), 'SUCCESS', null);

    const badName = await errorOf(service.rename(localSession(), 'docs/a.md', '..\\x'));
    expect(badName.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(badName.message).toBe('名称不合法');
    const root = await errorOf(service.rename(localSession(), '.', 'x'));
    expect(root.message).toBe('不能操作工作区根目录');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('move / copy：根保护与返回路径活动 target', async () => {
    const { service, execute, record } = setup();
    execute.mockResolvedValue({ path: 'dest/a.md' });
    await service.move(localSession(), 'a.md', 'dest');
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), 'move', { from: 'a.md', to: 'dest' });
    await service.copy(localSession(), 'a.md', 'dest', { overwrite: true });
    expect(execute).toHaveBeenLastCalledWith(expect.anything(), 'copy', { from: 'a.md', to: 'dest', overwrite: true });
    expect(record).toHaveBeenNthCalledWith(1, 11, 'file_user_write', 'a.md → dest/a.md', '用户移动', JSON.stringify({ actor: 'user', op: 'move' }), 'SUCCESS', null);
    expect(record).toHaveBeenNthCalledWith(2, 11, 'file_user_write', 'a.md → dest/a.md', '用户复制', JSON.stringify({ actor: 'user', op: 'copy' }), 'SUCCESS', null);
    expect((await errorOf(service.move(localSession(), '.', 'x'))).message).toBe('不能操作工作区根目录');
    expect((await errorOf(service.copy(localSession(), '.', 'x'))).message).toBe('不能操作工作区根目录');
  });

  it('delete：根保护；成功活动记录 target 为返回路径', async () => {
    const { service, execute, record } = setup();
    execute.mockResolvedValue({ path: 'a.md' });
    await service.delete(localSession(), 'a.md');
    expect(execute).toHaveBeenCalledWith(expect.anything(), 'delete', { path: 'a.md' });
    expect(record).toHaveBeenCalledWith(11, 'file_user_write', 'a.md', '用户删除', JSON.stringify({ actor: 'user', op: 'delete' }), 'SUCCESS', null);
    expect((await errorOf(service.delete(localSession(), '.', { force: true }))).message).toBe('不能操作工作区根目录');
  });

  it('设备失败：错误原样上抛且不记活动；返回数据形状异常兜底 2001', async () => {
    const { service, execute, record } = setup();
    execute.mockRejectedValueOnce(new BusinessException(ErrorCode.WORKSPACE_TARGET_EXISTS, '目标已存在'));
    const conflict = await errorOf(service.mkdir(localSession(), 'a'));
    expect(conflict.code).toBe(ErrorCode.WORKSPACE_TARGET_EXISTS.code);
    expect(conflict.message).toBe('目标已存在');
    expect(record).not.toHaveBeenCalled();

    execute.mockResolvedValueOnce(null);
    const malformed = await errorOf(service.mkdir(localSession(), 'a'));
    expect(malformed.code).toBe(ErrorCode.PARAM_INVALID.code);
    expect(malformed.message).toBe('操作返回异常');
    expect(record).not.toHaveBeenCalled();
  });

  it('session.id 非正数时不写活动记录（工作区总览无会话场景防御）', async () => {
    const { service, execute, record } = setup();
    execute.mockResolvedValue({ path: 'x' });
    await service.mkdir(localSession({ id: 0 }), 'x');
    expect(record).not.toHaveBeenCalled();
  });
});
