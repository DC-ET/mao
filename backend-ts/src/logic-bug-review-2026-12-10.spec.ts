import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { assertSafeFileName, commitOrder, ReleaseService } from './release/release.service.js';
import { summarize } from './session/util/tool-result-summarizer.js';

function hasLoneSurrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);
}

describe('2026-12-10 全仓逻辑 BUG 审查锚点（后端）', () => {
  it('BUG-1 latest-linux.yml 也是更新清单，必须 manifest-last 排序', () => {
    const ordered = commitOrder([
      'latest-linux.yml',
      'mao_0.0.543_amd64.deb',
      'latest-mac.yml',
      'Mao-0.0.543.dmg',
    ]);

    expect(ordered.indexOf('mao_0.0.543_amd64.deb')).toBeGreaterThanOrEqual(0);
    expect(ordered.indexOf('latest-linux.yml')).toBeGreaterThan(
      ordered.indexOf('mao_0.0.543_amd64.deb'),
    );
    expect(ordered.indexOf('latest-mac.yml')).toBeGreaterThan(
      ordered.indexOf('Mao-0.0.543.dmg'),
    );
  });

  it('BUG-2 Linux 安装包扩展名与 latest-linux.yml 删除保护应纳入发布工作台', () => {
    expect(() => assertSafeFileName('mao_0.0.543_amd64.deb')).not.toThrow();
    expect(() => assertSafeFileName('Mao-0.0.543.AppImage')).not.toThrow();

    const root = mkdtempSync(join(tmpdir(), 'mao-release-linux-manifest-'));
    try {
      const releasesDir = join(root, 'uploads', 'releases');
      const stagingDir = join(root, 'releases-staging');
      const service = new ReleaseService(releasesDir, stagingDir);
      const linuxPackage = 'Mao-0.0.543.AppImage';

      writeFileSync(
        join(releasesDir, 'latest-linux.yml'),
        `version: 0.0.543\nfiles:\n  - url: ${linuxPackage}\n    sha512: abc\n    size: 10\n`,
        'utf8',
      );
      writeFileSync(join(releasesDir, linuxPackage), 'appimage-bytes', 'utf8');

      expect(() => service.remove(linuxPackage)).toThrow(/仍被/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('BUG-2b latest-linux.yml 引用的包 sha512 不一致时 commit 应拒绝', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mao-release-linux-commit-'));
    try {
      const releasesDir = join(root, 'uploads', 'releases');
      const stagingDir = join(root, 'releases-staging');
      const service = new ReleaseService(releasesDir, stagingDir);
      const token = service.createStage();
      await service.stageFile(
        token,
        'latest-linux.yml',
        // 引用 size=999，但 staged 包实际 size=13，必须被 commit 校验拦下
        Readable.from([Buffer.from('version: 0.0.543\nfiles:\n  - url: mao_0.0.543_amd64.deb\n    size: 999\n', 'utf8')]),
      );
      await service.stageFile(token, 'mao_0.0.543_amd64.deb', Readable.from([Buffer.from('deb-bytes', 'utf8')]));

      await expect(service.commit(token)).rejects.toThrow(/大小不一致/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('BUG-3 工具摘要截断不得在 emoji 代理对中间 slice 出孤代理', () => {
    const command = `${'x'.repeat(49)}🎉`;
    const summary = summarize('shell', JSON.stringify({ command }), null);

    expect(summary).not.toBeNull();
    expect(hasLoneSurrogate(summary ?? '')).toBe(false);
  });

  it('对照组：已知 mac 清单仍排在安装包之后', () => {
    expect(commitOrder(['latest-mac.yml', 'Mao-0.0.543-arm64.dmg'])).toEqual([
      'Mao-0.0.543-arm64.dmg',
      'latest-mac.yml',
    ]);
  });

  it('对照组：ASCII 长命令截断正常且不产生代理字符', () => {
    const summary = summarize(
      'shell',
      JSON.stringify({ command: 'x'.repeat(80) }),
      null,
    );

    expect(summary).toContain('...');
    expect(hasLoneSurrogate(summary ?? '')).toBe(false);
  });
});
