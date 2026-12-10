import { expect } from 'vitest';

/**
 * 「用户原样发送的纯文本 JSON 数组」在多模态解析入口必须原样保留。
 *
 * 同一类 BUG 曾在 4 个入口各写一遍（toMessageVO / userMessagePreviewOf /
 * extractStoredText / RunTraceService 预览）：只要 content 以 `[` 开头就按
 * ContentPart[] 解析，解析不出 type=text 分片时静默变空串。这里集中维护输入口径，
 * 各入口只声明自己的提取函数。
 */
export const PLAIN_TEXT_JSON_ARRAYS = [
  '["怎么配置","端口"]',
  '[1,2,3]',
  '[]',
  '[{"foo":1},{"bar":2}]',
] as const;

/** 真正的多模态 ContentPart JSON（对照组）。 */
export const MULTIMODAL_CONTENT_JSON = JSON.stringify([
  { type: 'text', text: '看这张图' },
  { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
]);

/** 断言每个纯文本 JSON 数组都被原样保留（失败信息带上原始输入）。 */
export function expectPlainTextJsonArraysPreserved(extract: (raw: string) => string): void {
  for (const raw of PLAIN_TEXT_JSON_ARRAYS) {
    expect(extract(raw), raw).toBe(raw);
  }
}

/** 对照组：多模态 JSON 仍抽取文本分片（图片占位由各入口自行断言）。 */
export function expectMultimodalTextExtracted(extract: (raw: string) => string, expected: string): void {
  expect(extract(MULTIMODAL_CONTENT_JSON)).toBe(expected);
}
