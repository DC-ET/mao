import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTmpDir } from '../testing/tmp-dir.js';
import {
  createDefaultUserAvatarFactory,
  DEFAULT_USER_AVATAR_TONES,
  defaultUserAvatarMark,
  defaultUserAvatarTone,
  defaultUserAvatarUrl,
  renderDefaultUserAvatarSvg,
} from './default-avatar.js';

describe('默认用户头像', () => {
  it('姓名首字取中文首字、拉丁首字母大写，空名回退问号且不截断代理对', () => {
    expect(defaultUserAvatarMark('杨佳毅')).toBe('杨');
    expect(defaultUserAvatarMark('  alice ')).toBe('A');
    expect(defaultUserAvatarMark('')).toBe('?');
    expect(defaultUserAvatarMark('  ')).toBe('?');
    expect(defaultUserAvatarMark('🎉abc')).toBe('🎉');
  });

  it('底色按姓名哈希稳定分到与任务头像同一套 7 色', () => {
    for (let i = 0; i < 30; i++) {
      const seed = `user-${i}`;
      const tone = defaultUserAvatarTone(seed);
      expect(DEFAULT_USER_AVATAR_TONES).toContain(tone);
      expect(defaultUserAvatarTone(seed)).toBe(tone);
    }
    // hash 相同（与 desktop avatarTone 同算法）：同一名字恒定，不随调用变化
    expect(defaultUserAvatarTone('信号哨兵')).toBe(defaultUserAvatarTone('信号哨兵'));
    expect(defaultUserAvatarTone('')).toBe(defaultUserAvatarTone('?'));
  });

  it('SVG 包含姓名首字、渐变底色并转义特殊字符', () => {
    const svg = renderDefaultUserAvatarSvg('<img src=x onerror=1>', 'alice');
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('linearGradient id="bg"');
    expect(svg).toContain('&lt;');
    expect(svg).not.toContain('<img');
    expect(svg).toContain('</svg>');
  });

  it('生成器写入 uploads/avatars 并返回可访问的 /uploads 相对路径', () => {
    const uploadDir = useTmpDir('mao-default-avatar-');
    const factory = createDefaultUserAvatarFactory(uploadDir);

    const url = factory('alice', '爱丽丝');
    expect(url).toMatch(/^\/uploads\/avatars\/user-[0-9a-f]{24}\.svg$/);
    expect(url).toBe(defaultUserAvatarUrl('alice', '爱丽丝'));
    expect(url!.length).toBeLessThanOrEqual(512);
    const filename = url!.split('/').pop()!;
    const filePath = join(uploadDir, 'avatars', filename);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, 'utf8')).toContain('爱');

    // 同一用户重复调用幂等；不同姓名落到不同文件
    expect(factory('alice', '爱丽丝')).toBe(url);
    expect(factory('bob', 'Bob')).not.toBe(url);
  });
});
