import { describe, expect, it } from 'vitest';
import { isMissingToolResultContent } from './message-history-normalizer.js';

describe('isMissingToolResultContent 占位识别', () => {
  it('识别带工具名的 DRAIN/中断占位', () => {
    expect(isMissingToolResultContent('[系统] 工具 shell 的调用没有对应输出（执行被中断或结果未保存）。')).toBe(true);
  });

  it('识别 normalizer null 名回落（该工具调用）与 agent-loop null 名回落（裸 工具调用）', () => {
    expect(isMissingToolResultContent('[系统] 该工具调用没有对应输出（执行被服务重启中断或结果未保存）。')).toBe(true);
    // 评审 P2-2：cancelPlaceholderText(null, DRAIN) 产出裸「工具调用没有对应输出」，旧正则漏判。
    expect(isMissingToolResultContent('[系统] 工具调用没有对应输出（执行被中断或结果未保存）。')).toBe(true);
  });

  it('识别 USER 停止档新旧两版措辞（含 null 工具名）', () => {
    // 旧版措辞（历史行 / V243 前）
    expect(isMissingToolResultContent('[系统] 工具 shell 的调用已被用户主动停止，未产生结果。请勿假定已成功。')).toBe(true);
    // 新版软化措辞（评审 P1-1：取消竞态窄窗口下工具可能已完成，不绝对断言未产生结果）
    expect(isMissingToolResultContent('[系统] 工具 shell 的调用已被用户主动停止（执行中止，结果可能未及保存或状态未知）。请勿假定已成功。')).toBe(true);
    // null 工具名
    expect(isMissingToolResultContent('[系统] 工具调用已被用户主动停止（执行中止，结果可能未及保存或状态未知）。')).toBe(true);
  });

  it('真实工具输出正文提及但非行首占位句式不误判（9c04770b 行首锚定）', () => {
    expect(isMissingToolResultContent('read_file 日志：[系统] 工具 shell 的调用没有对应输出 是旧记录')).toBe(false);
    expect(isMissingToolResultContent('构建成功，无异常')).toBe(false);
    expect(isMissingToolResultContent('')).toBe(false);
    expect(isMissingToolResultContent(null)).toBe(false);
    expect(isMissingToolResultContent(undefined)).toBe(false);
  });
});
