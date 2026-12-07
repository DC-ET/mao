import { describe, expect, it } from 'vitest';
import { FEISHU_DEFAULT_SESSION_TITLE } from './app-feishu-messaging.js';

describe('FEISHU_DEFAULT_SESSION_TITLE', () => {
  it('is the placeholder title that gates first-message naming', () => {
    // 建会话一律用该默认标题 + awaiting 标志；首条用户消息命名门禁依赖标题仍等于它。
    expect(FEISHU_DEFAULT_SESSION_TITLE).toBe('飞书Bot会话');
  });
});
