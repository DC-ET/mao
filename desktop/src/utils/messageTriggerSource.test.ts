import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../types/chat'
import { formatSubagentWakeupText, getSubagentWakeupTrigger, parseSubagentWakeupTrigger } from './messageTriggerSource'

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

describe('parseSubagentWakeupTrigger（metadata 与 WS 载荷共用严格校验）', () => {
  const validRaw = {
    type: 'subagent_result_wakeup',
    runId: 'run-ws-1',
    subagents: [
      { eventId: 12, executionId: 7, childSessionId: 42, name: '验收风险检查', outcome: 'COMPLETED' },
    ],
  }

  it('合法载荷解析为规范化 trigger（缺省可选字段不报错）', () => {
    expect(parseSubagentWakeupTrigger(validRaw)).toEqual({
      type: 'subagent_result_wakeup',
      runId: 'run-ws-1',
      subagents: [
        { eventId: 12, executionId: 7, childSessionId: 42, name: '验收风险检查', outcome: 'COMPLETED' },
      ],
    })

    // 仅必填 name 的最小 item：executionId/childSessionId 走缺省，eventId/outcome 缺省不带键
    const minimal = parseSubagentWakeupTrigger({
      type: 'subagent_result_wakeup',
      runId: 'r',
      subagents: [{ name: '资料整理' }],
    })
    expect(minimal).toEqual({
      type: 'subagent_result_wakeup',
      runId: 'r',
      subagents: [{ executionId: 0, childSessionId: null, name: '资料整理' }],
    })
  })

  it('与持久化 metadata.triggerSource 解析结果完全一致（WS 与 metadata 同构）', () => {
    const fromWs = parseSubagentWakeupTrigger(validRaw)
    const fromMessage = getSubagentWakeupTrigger(assistantMsg({
      metadata: { backgroundReviewRunId: 'run-ws-1', triggerSource: validRaw },
    }))
    expect(fromWs).not.toBeNull()
    expect(fromMessage).not.toBeNull()
    expect(fromWs).toEqual(fromMessage)
  })

  it('非法整体形状返回 null：null/非对象/数组/type 不符', () => {
    expect(parseSubagentWakeupTrigger(null)).toBeNull()
    expect(parseSubagentWakeupTrigger(undefined)).toBeNull()
    expect(parseSubagentWakeupTrigger('subagent_result_wakeup')).toBeNull()
    expect(parseSubagentWakeupTrigger([validRaw])).toBeNull()
    expect(parseSubagentWakeupTrigger({ ...validRaw, type: 'scheduled_task' })).toBeNull()
    expect(parseSubagentWakeupTrigger({ ...validRaw, type: undefined })).toBeNull()
  })

  it('subagents 中非法 item（缺 name/name 空白）被过滤，其余保留；runId 缺失退化为空串但不整体判 null', () => {
    const parsed = parseSubagentWakeupTrigger({
      type: 'subagent_result_wakeup',
      subagents: [
        { executionId: 1, childSessionId: 2, name: '有效子代理' },
        { executionId: 2, childSessionId: 3, name: '   ' },
        { executionId: 3, childSessionId: 4 },
        null,
        'not-an-object',
      ],
    })
    expect(parsed).not.toBeNull()
    expect(parsed?.runId).toBe('')
    expect(parsed?.subagents).toHaveLength(1)
    expect(parsed?.subagents[0]?.name).toBe('有效子代理')
  })

  it('subagents 非数组时按空列表处理（仍返回通用唤醒 trigger）', () => {
    const parsed = parseSubagentWakeupTrigger({
      type: 'subagent_result_wakeup',
      runId: 'r',
      subagents: 'not-a-list',
    })
    expect(parsed).toEqual({ type: 'subagent_result_wakeup', runId: 'r', subagents: [] })
  })
})
