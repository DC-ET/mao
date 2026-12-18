import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../types/chat'
import { formatSubagentWakeupText, getSubagentWakeupTrigger } from './messageTriggerSource'

function assistantMsg(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: '10',
    role: 'assistant',
    content: '主代理已检查：无需处理，当前无遗留工作。',
    createdAt: '2026-12-18 14:42:00',
    ...overrides,
  }
}

describe('getSubagentWakeupTrigger', () => {
  it('从服务端 metadata.triggerSource 解析单子代理与多子代理合并来源', () => {
    const single = getSubagentWakeupTrigger(assistantMsg({
      metadata: {
        backgroundReviewRunId: 'run-1',
        triggerSource: {
          type: 'subagent_result_wakeup',
          runId: 'run-1',
          subagents: [
            { eventId: 1, executionId: 7, childSessionId: 42, name: '验收风险检查', outcome: 'COMPLETED' },
          ],
        },
      },
    }))
    expect(single).toEqual({
      type: 'subagent_result_wakeup',
      runId: 'run-1',
      subagents: [
        { eventId: 1, executionId: 7, childSessionId: 42, name: '验收风险检查', outcome: 'COMPLETED' },
      ],
    })
    expect(formatSubagentWakeupText(single!)).toBe('子代理「验收风险检查」已回传结果 · 自动唤醒主代理')

    const merged = getSubagentWakeupTrigger(assistantMsg({
      metadata: {
        backgroundReviewRunId: 'run-2',
        triggerSource: {
          type: 'subagent_result_wakeup',
          runId: 'run-2',
          subagents: [
            { eventId: 2, executionId: 8, childSessionId: 43, name: '风险检查', outcome: 'COMPLETED' },
            { eventId: 3, executionId: 9, childSessionId: 44, name: '资料整理', outcome: 'FAILED' },
          ],
        },
      },
    }))
    expect(formatSubagentWakeupText(merged!)).toBe('子代理「风险检查」「资料整理」已回传结果 · 自动唤醒主代理')
  })

  it('旧消息无 triggerSource 或仅有旧 backgroundReviewRunId 时返回 null，不做正文猜测', () => {
    expect(getSubagentWakeupTrigger(assistantMsg({
      content: '子代理「验收风险检查」已回传结果，发现一个风险。',
      metadata: undefined,
    }))).toBeNull()

    expect(getSubagentWakeupTrigger(assistantMsg({
      content: '子代理已返回结果，已处理。',
      metadata: { backgroundReviewRunId: 'legacy-run' },
    }))).toBeNull()
  })

  it('忽略非 assistant 消息、非法 type 或损坏结构', () => {
    const validMeta = {
      triggerSource: {
        type: 'subagent_result_wakeup',
        runId: 'run-1',
        subagents: [{ executionId: 1, childSessionId: 2, name: '检查' }],
      },
    }
    expect(getSubagentWakeupTrigger({
      id: '1', role: 'user', content: 'hi', createdAt: '2026-12-18 14:40:00', metadata: validMeta,
    })).toBeNull()

    expect(getSubagentWakeupTrigger(assistantMsg({
      metadata: { triggerSource: { type: 'scheduled_task', runId: 'r', subagents: [] } },
    }))).toBeNull()

    expect(getSubagentWakeupTrigger(assistantMsg({
      metadata: { triggerSource: 'invalid' },
    }))).toBeNull()
  })

  it('subagents 为空数组时兜底展示通用系统唤醒文案', () => {
    const trigger = getSubagentWakeupTrigger(assistantMsg({
      metadata: { triggerSource: { type: 'subagent_result_wakeup', runId: 'run-3', subagents: [] } },
    }))
    expect(trigger).not.toBeNull()
    expect(formatSubagentWakeupText(trigger!)).toBe('子代理已回传结果 · 自动唤醒主代理')
  })
})
