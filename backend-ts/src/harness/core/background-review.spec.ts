import { describe, expect, it, vi } from 'vitest';
import {
  BACKGROUND_REVIEW_NOTICE,
  buildSubagentWakeupMetadata,
  loadSeenSubagentTriggers,
  resolveSubagentDisplayName,
} from './background-review.js';

describe('background-review 元数据与子代理展示名解析', () => {
  it('提示词要求自然语言直接输出结论、禁止空回复，且不引入静默或专用终止动作', () => {
    expect(BACKGROUND_REVIEW_NOTICE).toContain('自然语言');
    expect(BACKGROUND_REVIEW_NOTICE).toContain('不要输出空回复');
    expect(BACKGROUND_REVIEW_NOTICE).not.toContain('finish_background_review');
    expect(BACKGROUND_REVIEW_NOTICE).not.toContain('silent');
  });

  it('按优先级解析子代理名称：去前缀子标题 > taskDescription > payload.task > 兜底 ID', () => {
    expect(resolveSubagentDisplayName({
      executionId: 1, childSessionId: 101,
      childTitle: '验收风险检查', taskDescription: '其他描述', payload: null,
    })).toBe('验收风险检查');

    expect(resolveSubagentDisplayName({
      executionId: 2, childSessionId: 102,
      childTitle: '后台子代理(reviewer): 验收资料整理', taskDescription: '任务', payload: null,
    })).toBe('验收资料整理');

    expect(resolveSubagentDisplayName({
      executionId: 3, childSessionId: 103,
      childTitle: '   ', taskDescription: '核对\n发布\t清单', payload: null,
    })).toBe('核对 发布 清单');

    expect(resolveSubagentDisplayName({
      executionId: 4, childSessionId: 104,
      childTitle: null, taskDescription: '', payload: JSON.stringify({ task: '快照里的任务名' }),
    })).toBe('快照里的任务名');

    expect(resolveSubagentDisplayName({
      executionId: 5, childSessionId: 105,
      childTitle: null, taskDescription: null, payload: 'not-json',
    })).toBe('子代理 #105');

    expect(resolveSubagentDisplayName({
      executionId: 6, childSessionId: null,
      childTitle: null, taskDescription: null, payload: null,
    })).toBe('子代理 #6');

    expect(resolveSubagentDisplayName({
      executionId: 7, childSessionId: 107,
      childTitle: 'a'.repeat(50), taskDescription: null, payload: null,
    })).toBe(`${'a'.repeat(40)}...`);
  });

  it('loadSeenSubagentTriggers 按事件 ID 升序合并本轮多个子代理来源', async () => {
    const query = vi.fn(async () => [
      {
        eventId: 11, executionId: 7, childSessionId: 41, outcome: 'COMPLETED',
        childTitle: '后台子代理(reviewer): 风险检查', taskDescription: '检查风险', payload: null,
      },
      {
        eventId: 12, executionId: 8, childSessionId: 42, outcome: 'FAILED',
        childTitle: '资料整理', taskDescription: '整理资料', payload: null,
      },
    ]);
    const subagents = await loadSeenSubagentTriggers({ query }, {
      parentSessionId: 9, parentEpoch: 2, runtimeUserId: 3, runId: 'run-1',
    });
    expect(query).toHaveBeenCalledOnce();
    expect(subagents).toEqual([
      { eventId: 11, executionId: 7, childSessionId: 41, name: '风险检查', outcome: 'COMPLETED' },
      { eventId: 12, executionId: 8, childSessionId: 42, name: '资料整理', outcome: 'FAILED' },
    ]);
    expect(buildSubagentWakeupMetadata('run-1', subagents)).toEqual({
      backgroundReviewRunId: 'run-1',
      triggerSource: {
        type: 'subagent_result_wakeup',
        runId: 'run-1',
        subagents,
      },
    });
  });
});
