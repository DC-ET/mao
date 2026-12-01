import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import type { ChatMessage } from '../types/chat'
import { resolveForkCutPoint, toRoundDirectoryRows, useMessageRounds, type MessageRound } from './useMessageRounds'

function message(id: string, role: ChatMessage['role'] = 'assistant'): ChatMessage {
  return { id, role, content: id, createdAt: '2026-09-29 10:00:00' }
}

function round(overrides: Partial<MessageRound> & Pick<MessageRound, 'userMessage'>): MessageRound {
  return {
    collapsedSteps: [],
    displaySteps: [],
    finalReply: null,
    stepCount: 0,
    durationText: '',
    fileChanges: [],
    deliveries: [],
    ...overrides,
  }
}

describe('resolveForkCutPoint', () => {
  const step = message('step-1')
  const reply = message('reply-1')
  const rounds = [
    round({
      userMessage: message('user-1', 'user'),
      collapsedSteps: [step],
      displaySteps: [step],
      finalReply: reply,
    }),
  ]

  it('切点是该轮助手最终回复', () => {
    expect(resolveForkCutPoint(rounds, 'reply-1')).toBe('reply-1')
  })

  it('点到中间步骤时改回该轮最终回复，不用步骤自己的 id', () => {
    expect(resolveForkCutPoint(rounds, 'step-1')).toBe('reply-1')
  })

  it('用户消息和没有最终回复的轮次不能分叉', () => {
    expect(resolveForkCutPoint(rounds, 'user-1')).toBeNull()
    expect(resolveForkCutPoint([
      round({ userMessage: message('user-2', 'user'), collapsedSteps: [message('step-2')] }),
    ], 'step-2')).toBeNull()
    expect(resolveForkCutPoint(rounds, 'missing')).toBeNull()
  })
})

describe('toRoundDirectoryRows', () => {
  it('目录行取自轮次：序号、摘要（剥离内部标记）、步骤与耗时', () => {
    const rows = toRoundDirectoryRows([
      round({
        userMessage: message('user-1', 'user'),
        stepCount: 12,
        durationText: '3分20秒',
      }),
      round({ userMessage: message('user-2', 'user') }),
    ])
    expect(rows.map(r => r.id)).toEqual(['user-1', 'user-2'])
    expect(rows.map(r => r.index)).toEqual([1, 2])
    expect(rows[0].steps).toBe('12 步 · 3分20秒')
    expect(rows[1].steps).toBe('')
    expect(rows[0].summary).toBe('user-1')
  })

  it('摘要剥掉内部标记（${skill}$ → skill，不把标记语法原文露出）', () => {
    const rows = toRoundDirectoryRows([
      round({
        userMessage: {
          id: 'u', role: 'user', createdAt: '2026-09-29 10:00:00',
          content: '${skill}$帮我把这个项目重构一下',
        } as ChatMessage,
      }),
    ])
    expect(rows[0].summary).toBe('skill帮我把这个项目重构一下')
  })

  it('执行中轮不进目录：historyRounds 排除最后一轮，空闲态含刚完成的最后一轮', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '第一轮', createdAt: '2026-09-29 10:00:00' },
      { id: 'a1', role: 'assistant', content: '第一轮回复', createdAt: '2026-09-29 10:01:00' },
      { id: 'u2', role: 'user', content: '第二轮', createdAt: '2026-09-29 10:02:00' },
      { id: 'a2', role: 'assistant', content: '第二轮回复', createdAt: '2026-09-29 10:03:00' },
    ])
    const sending = ref(false)
    const { historyRounds } = useMessageRounds(messages, sending)

    // 空闲态：两轮全在目录里（含刚完成的最后一轮）
    expect(toRoundDirectoryRows(historyRounds.value).map(r => r.id)).toEqual(['u1', 'u2'])

    // 执行中：最后一轮（当前轮就在屏幕底部）不进目录
    sending.value = true
    expect(toRoundDirectoryRows(historyRounds.value).map(r => r.id)).toEqual(['u1'])
  })
})

describe('mergeAdjacentToolMessages 的播报锚点吸收（2026-11-30 §3.5.2）', () => {
  /** 纯工具助手消息：无正文、无思考、带工具调用——正是播报触发的轮次形态 */
  function toolRound(id: string, callId: string): ChatMessage {
    return {
      id, role: 'assistant', content: '', createdAt: '2026-09-29 10:00:00',
      toolCalls: [{ id: callId, name: 'read_file', input: {}, status: 'success', isExpanded: false }],
      segments: [{ type: 'tool', callId }],
    } as ChatMessage
  }

  it('折叠纯工具轮时把被吸收消息的 id 记在存活消息上，播报锚点不会漏渲染', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '查一下', createdAt: '2026-09-29 10:00:00' } as ChatMessage,
      toolRound('a1', 'c1'),
      toolRound('a2', 'c2'),
      toolRound('a3', 'c3'),
      { id: 'a4', role: 'assistant', content: '查完了', createdAt: '2026-09-29 10:05:00' } as ChatMessage,
    ])
    const sending = ref(true)
    const { activeRoundMsgs } = useMessageRounds(messages, sending)

    // a2/a3 被折叠进 a1：列表里只剩 a1 与最终回复
    expect(activeRoundMsgs.value.map(m => m.id)).toEqual(['a1', 'a4'])
    // 被折叠的 id 全部记在存活消息上——锚点是其中任何一条都能挂到这条消息之后
    expect(activeRoundMsgs.value[0].mergedSourceIds).toEqual(['a2', 'a3'])
  })

  it('末尾纯工具消息归入执行步骤，刷新后播报不会落到最终回复区外', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '查一下', createdAt: '2026-09-29 10:00:00' } as ChatMessage,
      toolRound('a1', 'c1'),
      toolRound('a2', 'c2'),
    ])
    const sending = ref(false)
    const { historyRounds } = useMessageRounds(messages, sending)

    expect(historyRounds.value[0].finalReply).toBeNull()
    expect(historyRounds.value[0].collapsedSteps.map(m => m.id)).toEqual(['a1', 'a2'])
  })

  it('播报锚点阻止相邻工具消息跨边界合并，播报留在对应工具调用中间', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '查一下', createdAt: '2026-09-29 10:00:00' } as ChatMessage,
      toolRound('a1', 'c1'),
      toolRound('a2', 'c2'),
      toolRound('a3', 'c3'),
      { id: 'a4', role: 'assistant', content: '查完了', createdAt: '2026-09-29 10:05:00' } as ChatMessage,
    ])
    const sending = ref(false)
    const preserveMessageIds = ref(new Set(['a2']))
    const { historyRounds } = useMessageRounds(messages, sending, preserveMessageIds)

    // a2 是播报锚点：既不与 a1 合并，也不吸收 a3，播报才能显示在 c2 之后、c3 之前。
    expect(historyRounds.value[0].displaySteps.map(m => m.id)).toEqual(['a1', 'a2', 'a3'])
    expect(historyRounds.value[0].displaySteps[1].mergedSourceIds ?? []).toEqual([])
  })
})
