import { describe, expect, it } from 'vitest';
import { assertSafeFileName } from './release/release.service.js';

/**
 * 2026-12-28 逻辑评审回归用例（release 发布包白名单）：
 * ALLOWED_EXTENSIONS 明列 `.tar.gz`，但 assertSafeFileName 原先用 extname() 只取最后一个后缀（`.gz`），
 * 导致 Linux tar.gz 发布包永远被拒绝；修复后按复合后缀识别，普通 .gz 仍拒绝。
 */
describe('release assertSafeFileName：.tar.gz 复合扩展名', () => {
  it('应接受 Linux tar.gz 发布包', () => {
    expect(assertSafeFileName('Mao-0.0.546-linux-x64.tar.gz')).toBe('Mao-0.0.546-linux-x64.tar.gz');
  });

  it('仍拒绝普通 .gz（不能简单放开 .gz）', () => {
    expect(() => assertSafeFileName('Mao-0.0.546-linux-x64.gz')).toThrow();
  });
});
