import { describe, expect, it } from 'vitest';
import { CARD_BODY_MAX, CARD_TRUNCATE_NOTICE, clipCardText } from './card-text.js';

describe('clipCardText', () => {
  it('未超长时原样返回，不加提示', () => {
    const text = 'abc\ndef';
    expect(clipCardText(text, 100)).toBe(text);
  });

  it('超长时回退到段落边界并追加提示，总长不超过上限', () => {
    const first = '第一段内容'.repeat(36);
    const text = `${first}\n\n${'第二段内容'.repeat(200)}`;

    const out = clipCardText(text, 300);

    expect(out.length).toBeLessThanOrEqual(300);
    expect(out.endsWith(CARD_TRUNCATE_NOTICE)).toBe(true);
    expect(out.startsWith(first)).toBe(true);
    expect(out).not.toContain('第二段内容');
  });

  it('段落边界太靠前时回退到行边界，不切断半行', () => {
    const lines = Array.from({ length: 50 }, (_, i) => `| 应用${i} | 85,286 | 0.013% |`);
    const text = `短段落\n\n${lines.join('\n')}`;

    const out = clipCardText(text, 300);
    const body = out.slice(0, out.length - CARD_TRUNCATE_NOTICE.length);

    expect(out.length).toBeLessThanOrEqual(300);
    expect(body.endsWith('\n')).toBe(false);
    // 最后一行必须是完整的表格行，而不是被劈开的前半截。
    expect(lastLineOf(body)).toMatch(/^\| 应用\d+ \| 85,286 \| 0\.013% \|$/);
  });

  it('无段落 / 行边界时按码点硬切，不产出孤立代理', () => {
    const out = clipCardText('😀'.repeat(2000), 100);
    const body = out.slice(0, out.length - CARD_TRUNCATE_NOTICE.length);
    const lastUnit = body.charCodeAt(body.length - 1);

    expect(out.length).toBeLessThanOrEqual(100);
    expect(lastUnit >= 0xd800 && lastUnit <= 0xdbff).toBe(false);
  });

  it('已是截断结果时再次裁剪不会叠加提示', () => {
    const once = clipCardText('x'.repeat(1000), 200);
    const twice = clipCardText(once, 200);

    expect(once.length).toBeLessThanOrEqual(200);
    expect(twice.length).toBeLessThanOrEqual(200);
    expect(occurrencesOf(twice, '正文过长')).toBe(1);
  });

  it('默认上限与通道卡片口径一致', () => {
    expect(CARD_BODY_MAX).toBe(6000);
    expect(clipCardText('x'.repeat(8000)).length).toBeLessThanOrEqual(CARD_BODY_MAX);
  });
});

function lastLineOf(value: string): string {
  return value.split('\n').pop() ?? '';
}

function occurrencesOf(value: string, needle: string): number {
  return value.split(needle).length - 1;
}