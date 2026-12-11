import { describe, expect, it } from 'vitest';
import { TitleGenerator } from './title-generator.js';

describe('TitleGenerator.generate', () => {
  it('兜底标题压成一行并去掉句末标点', () => {
    expect(TitleGenerator.generate('  点击这个时，能打开文件管理的Tab页吗？ ')).toBe('点击这个时，能打开文件管理的…');
    expect(TitleGenerator.generate('多行\n消息')).toBe('多行 消息');
    expect(TitleGenerator.generate('提交推送。')).toBe('提交推送');
  });

  it('15 字以内原样保留，超长按码点截断且总长不超过 15', () => {
    expect(TitleGenerator.generate('修复登录超时')).toBe('修复登录超时');
    expect(TitleGenerator.generate('排查预览破图原因并补充回归用例')).toBe('排查预览破图原因并补充回归用例');
    const long = TitleGenerator.generate('打磨原生按键输入区并抽取公共组件');
    expect(long).toBe('打磨原生按键输入区并抽取公共…');
    expect(Array.from(long!)).toHaveLength(15);
  });

  it('空消息返回 null', () => {
    expect(TitleGenerator.generate('   ')).toBeNull();
    expect(TitleGenerator.generate('？')).toBeNull();
  });
});
