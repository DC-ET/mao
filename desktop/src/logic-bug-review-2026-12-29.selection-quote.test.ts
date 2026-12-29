import { describe, expect, it } from 'vitest';
import { REPLY_QUOTE_MAX_CHARS, capReplyQuote, summarizeQuote } from './utils/selection-quote';

/**
 * 2026-12-29 逻辑 BUG 评审复现锚点（desktop selection-quote）。
 * 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-7。
 *
 * capReplyQuote（2000 码元）与 summarizeQuote（默认 80 码元）直接 String.slice 硬切，
 * 切点落在 emoji 等代理对中间会留下孤立高代理；后续序列化进消息文本会变 U+FFFD 乱码。
 * 已修复：改用 clipByCodePoints 截断。
 */

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('2026-12-29 selection-quote 截断不得拆开代理对', () => {
  it('capReplyQuote 在 2000 码元边界切到 emoji 时不产生孤立代理', () => {
    const text = `${'a'.repeat(REPLY_QUOTE_MAX_CHARS - 1)}🎉${'b'.repeat(10)}`;
    const cut = capReplyQuote(text);
    expect(cut.truncated).toBe(true);
    expect(LONE_SURROGATE.test(cut.text)).toBe(false);
  });

  it('summarizeQuote 在 80 码元边界切到 emoji 时不产生孤立代理', () => {
    const summary = summarizeQuote(`${'a'.repeat(79)}🎉`, 80);
    expect(LONE_SURROGATE.test(summary)).toBe(false);
  });

  it('对照：纯 ASCII 截断仍按原上限工作', () => {
    expect(capReplyQuote('b'.repeat(REPLY_QUOTE_MAX_CHARS + 1))).toEqual({
      text: 'b'.repeat(REPLY_QUOTE_MAX_CHARS),
      truncated: true,
    });
    expect(summarizeQuote('x'.repeat(100), 80)).toBe(`${'x'.repeat(80)}…`);
  });
});
