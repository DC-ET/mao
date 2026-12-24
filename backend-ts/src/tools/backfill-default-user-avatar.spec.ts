import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/db.js';
import { useTmpDir } from '../testing/tmp-dir.js';
import { defaultUserAvatarUrl } from '../user/default-avatar.js';
import { parseCliOptions, runBackfill } from './backfill-default-user-avatar.js';

const candidates = [
  { id: 1, username: 'alice', displayName: '爱丽丝' },
  { id: 2, username: 'bob', displayName: null },
];

describe('历史用户默认头像回填脚本', () => {
  it('dry-run 只读库打印计划，不写文件也不写库', async () => {
    const query = vi.fn(async () => candidates);
    const execute = vi.fn();
    const db = { query, execute } as unknown as Pick<Db, 'query' | 'execute'>;
    const uploadDir = useTmpDir('mao-avatar-backfill-dry-');
    const lines: string[] = [];

    const result = await runBackfill({ db, uploadDir, dryRun: true, log: (line) => lines.push(line) });

    expect(result).toEqual({ total: 2, updated: 0, skipped: 0, failed: 0, dryRun: true });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("TRIM(avatar_url) = ''"));
    expect(execute).not.toHaveBeenCalled();
    expect(existsSync(join(uploadDir, 'avatars'))).toBe(false);
    const output = lines.join('\n');
    expect(output).toContain('待补默认头像 2 个用户');
    expect(output).toContain(defaultUserAvatarUrl('alice', '爱丽丝'));
    expect(output).toContain('--dry-run');
  });

  it('实际回填生成文件并按条件更新，期间已有头像的账号跳过', async () => {
    const execute = vi.fn()
      .mockResolvedValueOnce({ affectedRows: 1 })
      .mockResolvedValueOnce({ affectedRows: 0 });
    const db = { query: vi.fn(async () => candidates), execute } as unknown as Pick<Db, 'query' | 'execute'>;
    const uploadDir = useTmpDir('mao-avatar-backfill-run-');
    const lines: string[] = [];

    const result = await runBackfill({ db, uploadDir, dryRun: false, log: (line) => lines.push(line) });

    expect(result).toEqual({ total: 2, updated: 1, skipped: 1, failed: 0, dryRun: false });
    expect(execute).toHaveBeenCalledTimes(2);
    const aliceUrl = defaultUserAvatarUrl('alice', '爱丽丝');
    expect(execute).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('AND deleted = 0 AND (avatar_url IS NULL OR TRIM(avatar_url) = \'\')'),
      [aliceUrl, 1],
    );
    expect(execute).toHaveBeenNthCalledWith(2, expect.any(String), [defaultUserAvatarUrl('bob', null), 2]);
    expect(existsSync(join(uploadDir, 'avatars', aliceUrl.split('/').pop()!))).toBe(true);
    expect(lines.join('\n')).toContain('完成：更新 1，跳过 1');
  });

  it('单个用户生成失败计入 failed 且不写库', async () => {
    const execute = vi.fn();
    const db = { query: vi.fn(async () => [candidates[0]]), execute } as unknown as Pick<Db, 'query' | 'execute'>;
    const uploadDir = useTmpDir('mao-avatar-backfill-fail-');
    const lines: string[] = [];

    const result = await runBackfill({
      db,
      uploadDir,
      dryRun: false,
      log: (line) => lines.push(line),
      createAvatar: () => undefined,
    });

    expect(result).toEqual({ total: 1, updated: 0, skipped: 0, failed: 1, dryRun: false });
    expect(execute).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('生成默认头像失败');
  });

  it('参数解析：支持 --dry-run / --help，拒绝未知参数与带值开关', () => {
    expect(parseCliOptions([])).toEqual({ dryRun: false, help: false });
    expect(parseCliOptions(['--dry-run'])).toEqual({ dryRun: true, help: false });
    expect(parseCliOptions(['-h'])).toEqual({ dryRun: false, help: true });
    expect(() => parseCliOptions(['--dry-run=1'])).toThrow('不接受取值');
    expect(() => parseCliOptions(['--unknown'])).toThrow('未知参数');
  });
});
