import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RuntimeCleanupScheduler } from './runtime-cleanup-scheduler.js';
import { useTmpDir } from '../../testing/tmp-dir.js';

describe('runtime cleanup scheduler（技能视图 .tmp 残留清理）', () => {
  it('清理 skillViews .tmp 中超过 1 小时的残留，保留新条目', async () => {
    // 技术方案 2026-11-03 §4.7：物化崩溃 / 蓝绿并发留下的 stage 与 .old 目录，
    // 由每轮 runtime 清理顺带兜底；只删超龄条目，不动新条目
    const root = useTmpDir('mao-rtcleanup-');
    const runtimeRoot = join(root, 'runtime');
    const skillViewsDir = join(root, 'skill-views');
    mkdirSync(join(runtimeRoot, '7', '11'), { recursive: true });
    const userTmp = join(skillViewsDir, '.tmp', '7');
    mkdirSync(join(userTmp, 'java-123-abcd'), { recursive: true });
    mkdirSync(join(userTmp, 'java.old-456-efgh'), { recursive: true });
    mkdirSync(join(userTmp, 'java-789-ijkl'), { recursive: true });
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(join(userTmp, 'java-123-abcd'), old, old);
    utimesSync(join(userTmp, 'java.old-456-efgh'), old, old);

    const scheduler = new RuntimeCleanupScheduler(runtimeRoot, {
      intervalMs: 60_000, shellOutputMaxAgeDays: 7, cleanupSkills: false,
    }, undefined, skillViewsDir);
    await scheduler.runCleanup();

    expect(existsSync(join(userTmp, 'java-123-abcd'))).toBe(false);
    expect(existsSync(join(userTmp, 'java.old-456-efgh'))).toBe(false);
    expect(existsSync(join(userTmp, 'java-789-ijkl'))).toBe(true);
  });

  it('不清理活跃视图目录（只处理 .tmp 暂存区）', async () => {
    // 评审修订 §7.1：视图是用户级持久资产（CLI 链接依赖它），即使 mtime 很旧也不能被清理；
    // 清理范围只有 {views}/.tmp 下的崩溃残留
    const root = useTmpDir('mao-rtcleanup-views-');
    const runtimeRoot = join(root, 'runtime');
    const skillViewsDir = join(root, 'skill-views');
    mkdirSync(join(runtimeRoot, '7', '11'), { recursive: true });
    const viewDir = join(skillViewsDir, '7', 'java');
    mkdirSync(viewDir, { recursive: true });
    writeFileSync(join(viewDir, 'SKILL.md'), '---\nname: java\n---\nbody');
    const old = new Date(Date.now() - 48 * 3600_000);
    utimesSync(viewDir, old, old);
    utimesSync(join(viewDir, 'SKILL.md'), old, old);

    const scheduler = new RuntimeCleanupScheduler(runtimeRoot, {
      intervalMs: 60_000, shellOutputMaxAgeDays: 7, cleanupSkills: false,
    }, undefined, skillViewsDir);
    await scheduler.runCleanup();
    expect(existsSync(join(viewDir, 'SKILL.md'))).toBe(true);
  });

  it('未配置 skillViewsDir 时行为不变', async () => {
    const root = useTmpDir('mao-rtcleanup-none-');
    mkdirSync(join(root, 'runtime'), { recursive: true });
    const scheduler = new RuntimeCleanupScheduler(join(root, 'runtime'), {
      intervalMs: 60_000, shellOutputMaxAgeDays: 7, cleanupSkills: false,
    });
    const result = await scheduler.runCleanup();
    expect(result).toEqual({ shellOutputRemoved: 0, skillsRemoved: 0, webPageRemoved: 0, replayRemoved: 0 });
  });

  it('回放目录完全交给 lifecycle，通用清理不再删除任何场次', async () => {
    const root = useTmpDir('mao-rtcleanup-replay-');
    const replayRoot = join(root, 'runtime', '7', '11', '.mao-browser', 'replay');
    mkdirSync(join(replayRoot, 'L1000'), { recursive: true });
    const old = new Date(Date.now() - 30 * 24 * 3600_000);
    utimesSync(join(replayRoot, 'L1000'), old, old);
    const scheduler = new RuntimeCleanupScheduler(join(root, 'runtime'), {
      intervalMs: 60_000, shellOutputMaxAgeDays: 7, cleanupSkills: false,
    });
    const result = await scheduler.runCleanup();
    expect(result.replayRemoved).toBe(0);
    expect(existsSync(join(replayRoot, 'L1000'))).toBe(true);
  });

  it('TTL resolver 驱动 shellOutput 清理：后台改值下一轮生效', async () => {
    const root = useTmpDir('mao-rtcleanup-ttl-');
    const runtimeRoot = join(root, 'runtime');
    const shellDir = join(runtimeRoot, '7', '11', 'shellOutput');
    mkdirSync(shellDir, { recursive: true });
    const out = join(shellDir, 'sh-1.out');
    writeFileSync(out, 'x');
    // 构造 properties 说 7 天、resolver 说 0 天（后台关闭）→ 不清理
    utimesSync(out, new Date(Date.now() - 30 * 24 * 3600_000), new Date(Date.now() - 30 * 24 * 3600_000));
    const scheduler = new RuntimeCleanupScheduler(runtimeRoot, {
      intervalMs: 60_000, shellOutputMaxAgeDays: 7, cleanupSkills: false,
    }, undefined, undefined, async () => ({ shellOutputMaxAgeDays: 0 }));
    const result = await scheduler.runCleanup();
    expect(result.shellOutputRemoved).toBe(0);
    expect(existsSync(out)).toBe(true);
  });

  it('TTL resolver 抛错（DB 抖动）回退启动 properties，不扩大为整轮清理停摆', async () => {
    const root = useTmpDir('mao-rtcleanup-ttl-fail-');
    const runtimeRoot = join(root, 'runtime');
    const shellDir = join(runtimeRoot, '7', '11', 'shellOutput');
    mkdirSync(shellDir, { recursive: true });
    const out = join(shellDir, 'sh-1.out');
    writeFileSync(out, 'x');
    utimesSync(out, new Date(Date.now() - 30 * 24 * 3600_000), new Date(Date.now() - 30 * 24 * 3600_000));
    const scheduler = new RuntimeCleanupScheduler(runtimeRoot, {
      intervalMs: 60_000, shellOutputMaxAgeDays: 7, cleanupSkills: false,
    }, undefined, undefined, async () => { throw new Error('db down'); });
    // 回退启动 properties（7 天）→ shell 清理照常执行；回放清理视为关闭
    const result = await scheduler.runCleanup();
    expect(result.shellOutputRemoved).toBe(1);
    expect(existsSync(out)).toBe(false);
    expect(result.replayRemoved).toBe(0);
  });
});

// ===== 合并自 runtime-cleanup-scheduler.bugcheck.spec.ts =====
import { symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

describe('回归（runtime-cleanup-scheduler）', () => {
  describe('BUGCHECK runtime cleanup scheduler must survive entries that vanish mid-scan', () => {
    it('does not reject when a scanned session entry cannot be stat-ed (ENOENT)', async () => {
      const root = join(tmpdir(), `mao-runtime-cleanup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      mkdirSync(join(root, '7'), { recursive: true });
      // 悬空软链：statSync 跟随软链 → 目标不存在 → 抛 ENOENT
      symlinkSync(join(root, 'does-not-exist'), join(root, '7', '5'));

      const scheduler = new RuntimeCleanupScheduler(root, {
        intervalMs: 60_000,
        shellOutputMaxAgeDays: 7,
        cleanupSkills: true,
      });

      let error: unknown = null;
      try {
        await scheduler.runCleanup();
      } catch (e) {
        error = e;
      } finally {
        rmSync(root, { recursive: true, force: true });
      }

      expect(error).toBeNull();
    });
  });
});
