import { describe, expect, it } from 'vitest';
import { stripPromptSectionsForDisplay } from './prompt-sections.js';

describe('stripPromptSectionsForDisplay', () => {
  it('群聊：剥掉【用户消息】段标记与发送者前缀', () => {
    expect(stripPromptSectionsForDisplay('【用户消息】\n杨佳毅：再重新部署下 desktop'))
      .toBe('再重新部署下 desktop');
  });

  it('群聊：连同背景段一起丢掉，只留本轮问题', () => {
    expect(stripPromptSectionsForDisplay([
      '【群内最近消息】',
      '[11:19:59] 杨佳毅：开始开发表单技术方案',
      '',
      '【引用的消息】',
      '某条旧消息的正文',
      '',
      '【用户消息】',
      '杨佳毅：把单元测试也补上',
    ].join('\n'))).toBe('把单元测试也补上');
  });

  it('用户正文里的多段落整体保留（不按空行切）', () => {
    expect(stripPromptSectionsForDisplay('【用户消息】\n杨佳毅：第一段\n\n第二段'))
      .toBe('第一段\n\n第二段');
  });

  it('私聊带引用：只丢段标记行，引用正文与用户正文都保留', () => {
    expect(stripPromptSectionsForDisplay('【引用的消息】\n告警内容\n\n看下这个'))
      .toBe('告警内容\n\n看下这个');
  });

  it('发送者前缀只剥第一处', () => {
    expect(stripPromptSectionsForDisplay('【用户消息】\n杨佳毅：a：b')).toBe('a：b');
  });

  it('没有包装段时保持恒等', () => {
    expect(stripPromptSectionsForDisplay('plain text')).toBe('plain text');
    expect(stripPromptSectionsForDisplay('')).toBe('');
    expect(stripPromptSectionsForDisplay('第一行\n\n第二行')).toBe('第一行\n\n第二行');
  });

  it('【用户消息】是用户正文里的字面量时不截断', () => {
    const text = '帮我看看这段日志\n【用户消息】\n杨佳毅：这行是日志内容';
    expect(stripPromptSectionsForDisplay(text)).toBe(text);
  });

  it('群聊包装 + 正文里再出现【用户消息】字面量：从首个标记取，前半句不丢', () => {
    const text = [
      '【群内最近消息】',
      '[10:00] 张三：讨论1',
      '',
      '【用户消息】',
      '杨佳毅：看下这段日志',
      '【用户消息】',
      '杨佳毅：这行是日志内容',
    ].join('\n');
    expect(stripPromptSectionsForDisplay(text))
      .toBe('看下这段日志\n【用户消息】\n杨佳毅：这行是日志内容');
  });
});
