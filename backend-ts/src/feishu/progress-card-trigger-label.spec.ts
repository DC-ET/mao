import { describe, expect, it } from 'vitest';
import { buildFeishuProgressCard } from './progress-card.js';
import { progressCardParams } from '../dingtalk/card-body.js';

describe('飞书进度卡触发来源行', () => {
  it('triggerLabel 传入时在状态行后渲染来源行；undefined 不渲染（普通用户卡兼容）', () => {
    const withLabel = buildFeishuProgressCard('RUNNING', 0, '任务已接收，正在准备执行。', [], undefined, undefined, undefined, undefined, false, [], '定时任务「每日巡检」触发');
    const contents = (withLabel.body as { elements: Array<{ content?: string }> }).elements
      .map((el) => el.content ?? '').join('\n');
    expect(contents).toContain('状态：正在处理');
    expect(contents).toContain('ℹ️ 定时任务「每日巡检」触发');
    expect(contents).toContain('任务已接收，正在准备执行。');

    const withoutLabel = buildFeishuProgressCard('RUNNING', 0, '任务已接收，正在准备执行。', []);
    const plain = (withoutLabel.body as { elements: Array<{ content?: string }> }).elements
      .map((el) => el.content ?? '').join('\n');
    expect(plain).not.toContain('触发');
  });

  it('终态卡同样保留来源行；来源行文本做内联清洗', () => {
    const card = buildFeishuProgressCard('COMPLETED', 3, '结论', [], undefined, 65_000, undefined, undefined, false, [], '信号哨兵「登录监控」触发');
    const contents = (card.body as { elements: Array<{ content?: string }> }).elements
      .map((el) => el.content ?? '').join('\n');
    expect(contents).toContain('状态：处理完成');
    expect(contents).toContain('信号哨兵「登录监控」触发');
    // markdown 破坏字符清洗（*、` 等）
    const dirty = buildFeishuProgressCard('RUNNING', 0, '', [], undefined, undefined, undefined, undefined, false, [], '定时任务「*加粗*`注入`」触发');
    const dirtyText = (dirty.body as { elements: Array<{ content?: string }> }).elements
      .map((el) => el.content ?? '').join('\n');
    expect(dirtyText).not.toContain('*加粗*');
  });
});

describe('钉钉进度卡触发来源行', () => {
  it('triggerLabel 拼在状态行之后、正文之前；缺省不影响原结构', () => {
    const withLabel = progressCardParams({
      status: 'running', round: 0, detail: '任务已接收，正在准备执行。', sessionId: 1,
      senderUserid: 'u1', triggerLabel: '信号哨兵「探测哨兵」触发',
    });
    expect(withLabel.body).toContain('状态：正在处理');
    expect(withLabel.body).toContain('信号哨兵「探测哨兵」触发');
    // 来源行在状态行之后、正文之前
    const body = String(withLabel.body);
    expect(body.indexOf('状态：正在处理')).toBeLessThan(body.indexOf('信号哨兵'));
    expect(body.indexOf('信号哨兵')).toBeLessThan(body.indexOf('任务已接收'));

    const withoutLabel = progressCardParams({
      status: 'completed', round: 2, elapsedMs: 44_000, detail: '结论', sessionId: 1, senderUserid: 'u1',
    });
    expect(String(withoutLabel.body)).not.toContain('触发');
    expect(withoutLabel.canFeedback).toBe('true');
  });
});
