import { describe, expect, it } from 'vitest';
import {
  compactUserMessageMetadata,
  compactUserMessagesForOwner,
} from './user-message-compact.js';
import type { Message } from './types.js';

const CTX = { sessionId: 1, messageId: 22 };

function messageWithMetadata(metadata: unknown, id = 22): Message {
  const text = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
  return { id, sessionId: 1, role: 'TOOL', metadata: text } as unknown as Message;
}

describe('compactUserMessageMetadata', () => {
  it('剥离附件 data_uri 并注入按附件下标的属主下载地址', () => {
    const meta = JSON.stringify({
      attachments: [{ mime: 'image/png', path: 'a.png', data_uri: 'data:image/png;base64,AAA' }],
    });
    const out = compactUserMessageMetadata(meta, CTX);
    expect(out).toBeTruthy();
    const att = JSON.parse(out!).attachments[0] as Record<string, unknown>;
    expect(att.data_uri).toBeUndefined();
    expect(att.mime).toBe('image/png');
    expect(att.path).toBe('a.png');
    expect(att.downloadUrl).toBe('/sessions/1/messages/22/attachments/0');
  });

  it('第 6+ 个附件（SQL 投影只 REMOVE 前 5）也在 JS 兜底中剥离并按下标注入', () => {
    const attachments = Array.from({ length: 7 }, (_, i) => ({
      mime: 'image/png',
      data_uri: `data:image/png;base64,${i}`,
    }));
    const out = compactUserMessageMetadata(JSON.stringify({ attachments }), {
      sessionId: 9,
      messageId: 100,
    });
    const list = JSON.parse(out!).attachments as Array<Record<string, unknown>>;
    expect(list).toHaveLength(7);
    list.forEach((att, i) => {
      expect(att.data_uri).toBeUndefined();
      expect(att.downloadUrl).toBe(`/sessions/9/messages/100/attachments/${i}`);
    });
  });

  it('SQL 已剥离 data_uri（只剩 mime/path）时仍补注入 downloadUrl', () => {
    const meta = JSON.stringify({ attachments: [{ mime: 'image/jpeg', path: 'shot.jpg' }] });
    const out = compactUserMessageMetadata(meta, CTX);
    const att = JSON.parse(out!).attachments[0] as Record<string, unknown>;
    expect(att.data_uri).toBeUndefined();
    expect(att.downloadUrl).toBe('/sessions/1/messages/22/attachments/0');
  });

  it('无附件 / 空值 / 损坏 JSON 原样返回，不抛错', () => {
    expect(compactUserMessageMetadata(null, CTX)).toBeNull();
    expect(compactUserMessageMetadata(undefined, CTX)).toBeUndefined();
    expect(compactUserMessageMetadata('', CTX)).toBe('');

    const noAttachments = JSON.stringify({ foo: 1 });
    expect(compactUserMessageMetadata(noAttachments, CTX)).toBe(noAttachments);

    const emptyAttachments = JSON.stringify({ attachments: [] });
    expect(compactUserMessageMetadata(emptyAttachments, CTX)).toBe(emptyAttachments);

    const broken = '{not-json';
    expect(compactUserMessageMetadata(broken, CTX)).toBe(broken);
  });

  it('幂等：已剥离且注入过 downloadUrl 的 metadata 再次处理保持不变', () => {
    const meta = JSON.stringify({ attachments: [{ mime: 'image/png', data_uri: 'data:,AAA' }] });
    const once = compactUserMessageMetadata(meta, CTX)!;
    const twice = compactUserMessageMetadata(once, CTX);
    expect(twice).toBe(once);
    const att = JSON.parse(twice!).attachments[0] as Record<string, unknown>;
    expect(att.downloadUrl).toBe('/sessions/1/messages/22/attachments/0');
    expect(att.data_uri).toBeUndefined();
  });
});

describe('compactUserMessagesForOwner', () => {
  it('批量处理：有附件的消息换新对象，无变化的消息保持原引用，且不改原消息', () => {
    const withAtt = messageWithMetadata({ attachments: [{ data_uri: 'data:,x' }] }, 22);
    const noAtt = messageWithMetadata({ foo: 1 }, 23);
    const originalMetadata = withAtt.metadata;

    const out = compactUserMessagesForOwner([withAtt, noAtt], 1);

    expect(out).toHaveLength(2);
    expect(out[0]).not.toBe(withAtt);
    expect(out[0].id).toBe(22);
    const att = JSON.parse(out[0].metadata!).attachments[0] as Record<string, unknown>;
    expect(att.downloadUrl).toBe('/sessions/1/messages/22/attachments/0');
    expect(out[1]).toBe(noAtt);
    // 原消息 metadata 不被就地修改（仍含 base64）
    expect(withAtt.metadata).toBe(originalMetadata);
    expect(withAtt.metadata).toContain('data_uri');
  });

  it('消息无 id 时原样返回', () => {
    const message = { sessionId: 1, metadata: JSON.stringify({ attachments: [] }) } as unknown as Message;
    expect(compactUserMessagesForOwner([message], 1)[0]).toBe(message);
  });
});
