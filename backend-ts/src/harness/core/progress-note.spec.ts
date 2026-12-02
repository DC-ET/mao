import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '../llm/chat-request.js';
import {
  PROGRESS_NOTE_MAX_CHARS,
  PROGRESS_NOTE_PROMPT,
  PROGRESS_NOTE_TIMEOUT_MS,
  ProgressNoteTrigger,
  buildProgressNotePrompt,
  buildProgressNoteRequest,
  cleanProgressNote,
} from './progress-note.js';

const CONFIG = { silentRounds: 15, cooldownRounds: 5, maxPerExecution: 20 };

/** 连续 count 个静默轮（hadNarration=false）。 */
function silentRounds(trigger: ProgressNoteTrigger, count: number): void {
  for (let i = 0; i < count; i += 1) trigger.observeRound(false);
}

function baseRequest(): ChatRequest {
  return {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '帮我查一下' },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'c1', content: 'ok' },
    ],
    stream: true,
    temperature: 0.7,
  } as ChatRequest;
}

describe('progress-note', () => {
  describe('ProgressNoteTrigger', () => {
    it('静默轮累计到阈值才触发，未到阈值不触发', () => {
      const trigger = new ProgressNoteTrigger();
      silentRounds(trigger, CONFIG.silentRounds - 1);
      expect(trigger.streak).toBe(CONFIG.silentRounds - 1);
      expect(trigger.takeAction(CONFIG)).toBe(false);
      silentRounds(trigger, 1);
      expect(trigger.takeAction(CONFIG)).toBe(true);
      expect(trigger.emittedCount).toBe(1);
    });

    it('冷却期内不重复触发，冷却期满后恢复', () => {
      const trigger = new ProgressNoteTrigger();
      silentRounds(trigger, CONFIG.silentRounds);
      expect(trigger.takeAction(CONFIG)).toBe(true);
      // 冷却 5 轮：再观察 4 轮静默仍不应触发
      silentRounds(trigger, CONFIG.cooldownRounds - 1);
      expect(trigger.takeAction(CONFIG)).toBe(false);
      silentRounds(trigger, 1);
      expect(trigger.takeAction(CONFIG)).toBe(true);
      expect(trigger.emittedCount).toBe(2);
    });

    it('出现正文轮归零静默计数，并把冷却基点推到本轮', () => {
      const trigger = new ProgressNoteTrigger();
      silentRounds(trigger, CONFIG.silentRounds);
      expect(trigger.takeAction(CONFIG)).toBe(true);
      trigger.observeRound(true);
      expect(trigger.streak).toBe(0);
      // 正文轮后重新累计到阈值：冷却基点已被推到正文轮（observed=16），
      // 再累计 15 轮后 31-16=15 ≥ 冷却 5，冷却早已走过，允许再次触发。
      silentRounds(trigger, CONFIG.silentRounds);
      expect(trigger.takeAction(CONFIG)).toBe(true);
      expect(trigger.emittedCount).toBe(2);
    });

    it('触发后的冷却按已观察轮数计量（含静默轮），未满不触发', () => {
      const trigger = new ProgressNoteTrigger();
      const config = { silentRounds: 3, cooldownRounds: 4, maxPerExecution: 5 };
      silentRounds(trigger, 3);
      expect(trigger.takeAction(config)).toBe(true);
      // 距触发点还差 1 轮才满冷却：即便静默轮已重新累计到阈值也不放行
      silentRounds(trigger, config.cooldownRounds - 1);
      expect(trigger.takeAction(config)).toBe(false);
      silentRounds(trigger, 1);
      expect(trigger.takeAction(config)).toBe(true);
      expect(trigger.emittedCount).toBe(2);
    });

    it('每执行条数硬顶：达到上限后即使阈值与冷却都满足也不再触发', () => {
      const trigger = new ProgressNoteTrigger();
      const config = { silentRounds: 3, cooldownRounds: 1, maxPerExecution: 2 };
      silentRounds(trigger, 3);
      expect(trigger.takeAction(config)).toBe(true);
      silentRounds(trigger, 1);
      expect(trigger.takeAction(config)).toBe(true);
      silentRounds(trigger, 1);
      expect(trigger.takeAction(config)).toBe(false);
      expect(trigger.emittedCount).toBe(2);
    });

    it('正文轮不重置每执行计数（间歇性正文不能绕过硬顶）', () => {
      const trigger = new ProgressNoteTrigger();
      const config = { silentRounds: 2, cooldownRounds: 1, maxPerExecution: 1 };
      silentRounds(trigger, 2);
      expect(trigger.takeAction(config)).toBe(true);
      trigger.observeRound(true);
      silentRounds(trigger, 2);
      expect(trigger.takeAction(config)).toBe(false);
      expect(trigger.emittedCount).toBe(1);
    });

    it('触发即记账：连续命中阈值时每轮只放行一次', () => {
      const trigger = new ProgressNoteTrigger();
      const config = { silentRounds: 2, cooldownRounds: 2, maxPerExecution: 3 };
      silentRounds(trigger, 2);
      expect(trigger.takeAction(config)).toBe(true);
      // 同一轮重复调用（agent-loop 每轮只调一次，这里防御性验证记账幂等）
      expect(trigger.takeAction(config)).toBe(false);
      silentRounds(trigger, 2);
      expect(trigger.takeAction(config)).toBe(true);
    });
  });

  describe('buildProgressNoteRequest', () => {
    it('保留前缀与 promptCacheKey，仅尾部追加一条 synthetic user', () => {
      const request = { ...baseRequest(), promptCacheKey: 'cache-key-1' };
      const side = buildProgressNoteRequest(request);
      expect(side.promptCacheKey).toBe('cache-key-1');
      expect(side.messages).toHaveLength(request.messages!.length + 1);
      // 原请求的 messages 不被 mutate
      expect(request.messages).toHaveLength(4);
      const last = side.messages![side.messages!.length - 1];
      expect(last.role).toBe('user');
      expect(String(last.content)).toContain('当前进展');
      expect(String(last.content)).toContain('不要用「正在……」');
      // 前缀逐字节一致（缓存命中的前提）
      expect(side.messages!.slice(0, 4)).toEqual(request.messages);
    });

    it('旁路请求只关流式，生成参数与主请求完全一致（缓存同桶）', () => {
      const request = {
        ...baseRequest(),
        reasoning: { effort: 'max' as const },
        thinking: { type: 'enabled' },
        enableThinking: true,
      };
      const side = buildProgressNoteRequest(request);
      expect(side.stream).toBe(false);
      // 参数是网关缓存分桶的一部分：任何另设都会掉出主请求已养热的桶
      expect(side.temperature).toBe(request.temperature);
      expect(side.reasoning).toEqual({ effort: 'max' });
      expect(side.thinking).toEqual({ type: 'enabled' });
      expect(side.enableThinking).toBe(true);
    });

    it('可传入自定义尾部 prompt（增量播报）', () => {
      const side = buildProgressNoteRequest(baseRequest(), '只说明第 3-5 轮的新进展');
      const last = side.messages![side.messages!.length - 1];
      expect(String(last.content)).toContain('只说明第 3-5 轮的新进展');
      expect(String(last.content)).toContain('<system-notice>');
    });

    it('超时与长度上限是代码级常量', () => {
      expect(PROGRESS_NOTE_TIMEOUT_MS).toBe(45_000);
      expect(PROGRESS_NOTE_MAX_CHARS).toBe(500);
      expect(PROGRESS_NOTE_PROMPT).toContain('不超过 80 字');
      expect(PROGRESS_NOTE_PROMPT).toContain('第一人称（我）');
      expect(PROGRESS_NOTE_PROMPT).toContain('用一句话');
      expect(PROGRESS_NOTE_PROMPT).not.toContain('正在做什么');
    });
  });

  describe('buildProgressNotePrompt', () => {
    it('首条播报（无上次文本）返回整体概述 prompt', () => {
      expect(buildProgressNotePrompt()).toBe(PROGRESS_NOTE_PROMPT);
      expect(buildProgressNotePrompt({ previousNote: '   ' })).toBe(PROGRESS_NOTE_PROMPT);
    });

    it('后续播报只要求增量，并带上上次播报文本与覆盖轮次', () => {
      const prompt = buildProgressNotePrompt({
        previousNote: '已把 RM 路由切到 active，正在验证作业列表',
        previousRound: 15,
        roundFrom: 16,
        roundTo: 30,
      });
      expect(prompt).toContain('上一次播报之后');
      expect(prompt).toContain('不要重复已经播报过的内容');
      expect(prompt).toContain('第 16–30 轮');
      expect(prompt).toContain('上次播报在第 15 轮');
      expect(prompt).toContain('已把 RM 路由切到 active，正在验证作业列表');
      expect(prompt).toContain('不超过 80 字');
      expect(prompt).toContain('第一人称（我）');
      expect(prompt).toContain('用一句话');
      expect(prompt).toContain('不要用「正在……」');
      expect(prompt).not.toContain('正在做什么');
    });

    it('缺轮次区间时仍只要求增量（不编造区间）', () => {
      const prompt = buildProgressNotePrompt({ previousNote: '正在跑测试' });
      expect(prompt).toContain('不要重复已经播报过的内容');
      expect(prompt).not.toContain('覆盖范围');
    });
  });

  describe('cleanProgressNote', () => {
    it('剥掉行首标签与 Markdown 结构标记', () => {
      expect(cleanProgressNote('# **当前进展说明**：- 正在查日志')).toBe('正在查日志');
      expect(cleanProgressNote('进展：已经拿到 3 条匹配')).toBe('已经拿到 3 条匹配');
      expect(cleanProgressNote('> 正在重试打包')).toBe('正在重试打包');
      expect(cleanProgressNote('1. 正在安装依赖')).toBe('正在安装依赖');
    });

    it('标签不带终止符时不误剥（「状态正常」不被吃成「正常」）', () => {
      expect(cleanProgressNote('状态正常')).toBe('状态正常');
      expect(cleanProgressNote('进度符合预期')).toBe('进度符合预期');
    });

    it('剥成对包裹引号', () => {
      expect(cleanProgressNote('"正在编译"')).toBe('正在编译');
      expect(cleanProgressNote('「正在编译」')).toBe('正在编译');
    });

    it('折叠连续空白', () => {
      expect(cleanProgressNote('正在编译\n\n  桌面端')).toBe('正在编译 桌面端');
    });

    it('超过旧 200 字上限但未超过 500 字时完整保留', () => {
      const text = '测'.repeat(300);
      expect(cleanProgressNote(text)).toBe(text);
    });

    it('超长按码点截断并加省略号', () => {
      const long = '测'.repeat(PROGRESS_NOTE_MAX_CHARS + 10);
      const cleaned = cleanProgressNote(long);
      expect(cleaned).not.toBeNull();
      expect([...cleaned!]).toHaveLength(PROGRESS_NOTE_MAX_CHARS + 1);
      expect(cleaned!.endsWith('…')).toBe(true);
    });

    it('空与纯噪声返回 null（调用方丢弃，不落库不通知）', () => {
      expect(cleanProgressNote(null)).toBeNull();
      expect(cleanProgressNote(undefined)).toBeNull();
      expect(cleanProgressNote('   ')).toBeNull();
      expect(cleanProgressNote('#')).toBeNull();
      expect(cleanProgressNote('**')).toBeNull();
    });

    it('同输入逐字节确定', () => {
      const raw = '# 进展：**正在查日志**';
      expect(cleanProgressNote(raw)).toBe(cleanProgressNote(raw));
    });
  });
});
