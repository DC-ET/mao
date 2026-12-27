import { describe, expect, it } from 'vitest'
import { ref } from 'vue'
import type { SubagentResultWakeupTrigger } from '@mao/contracts'
import type { ChatMessage, ToolCall } from '../types/chat'
import { expandRoundContainingMessage, resolveForkCutPoint, useMessageRounds, type MessageRound } from './useMessageRounds'
import { mapMessagesWithFileChanges } from '../utils/chatMessage'

function message(id: string, role: ChatMessage['role'] = 'assistant'): ChatMessage {
  return { id, role, content: id, createdAt: '2026-09-29 10:00:00' }
}

function round(overrides: Partial<MessageRound> & Pick<MessageRound, 'userMessage'>): MessageRound {
  return {
    id: overrides.userMessage.id,
    showUser: true,
    trailingMessages: [],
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

describe('historyRounds', () => {
  it('执行中轮不算历史：historyRounds 排除最后一轮，空闲态含刚完成的最后一轮', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '第一轮', createdAt: '2026-09-29 10:00:00' },
      { id: 'a1', role: 'assistant', content: '第一轮回复', createdAt: '2026-09-29 10:01:00' },
      { id: 'u2', role: 'user', content: '第二轮', createdAt: '2026-09-29 10:02:00' },
      { id: 'a2', role: 'assistant', content: '第二轮回复', createdAt: '2026-09-29 10:03:00' },
    ])
    const sending = ref(false)
    const { historyRounds } = useMessageRounds(messages, sending)

    // 空闲态：两轮都算历史（含刚完成的最后一轮）
    expect(historyRounds.value.map(r => r.userMessage.id)).toEqual(['u1', 'u2'])

    // 执行中：最后一轮就是正在跑的那轮，不进历史
    sending.value = true
    expect(historyRounds.value.map(r => r.userMessage.id)).toEqual(['u1'])
  })
})

describe('同一提问的续跑分段', () => {
  const user = message('1', 'user')
  const reply = message('3')
  const history = mapMessagesWithFileChanges([
    { ...user },
    {
      id: 2, role: 'ASSISTANT', content: '我先查看',
      toolCalls: [{ id: 'c1', name: 'send_file' }],
      fileChanges: [{ path: 'old.ts', type: 'MODIFIED' }],
    },
    { role: 'TOOL', toolCallId: 'c1', content: JSON.stringify({ delivery: { kind: 'file', url: '/old.ts' } }) },
    { ...reply },
    {
      id: 4, role: 'ASSISTANT', content: '', createdAt: '2026-09-29 11:00:00',
      toolCalls: [{ id: 'c2', name: 'read_file' }],
      fileChanges: [{ path: 'new.ts', type: 'CREATED' }],
    },
    { id: 5, role: 'ASSISTANT', content: '新回复', createdAt: '2026-09-29 11:00:10' },
  ]).messages

  it('等待重试首帧不激活已落库答复；普通流式正文即使已有文本也要平铺', () => {
    const messages = ref<ChatMessage[]>(history.slice(0, 3))
    const sending = ref(true)
    const { activeRound, historyRounds, activeRoundMsgs } = useMessageRounds(messages, sending)
    expect(activeRound.value).toBeNull()
    expect(historyRounds.value[0].finalReply?.id).toBe('3')
    messages.value.push({ ...message('msg_123_assistant'), content: '正在回答' })
    expect(historyRounds.value).toHaveLength(1)
    expect(activeRoundMsgs.value.map(m => m.id)).toEqual(['msg_123_assistant'])
    messages.value = [user, history[1], message('msg_456_assistant')]
    expect(historyRounds.value).toHaveLength(0)
    expect(activeRoundMsgs.value.map(m => m.id)).toEqual(['2', 'msg_456_assistant'])
  })

  it('主代理回复已落库后，sending 仍为 true（子代理还在跑）也折叠；流式续写不折叠', () => {
    const tool = { id: 'c1', name: 'shell', status: 'success' as const, isExpanded: false, argsStreaming: false }
    const messages = ref<ChatMessage[]>([
      { id: '10', role: 'user', content: '口令', createdAt: '2026-12-18 16:57:00' },
      {
        id: '11', role: 'assistant', content: '', createdAt: '2026-12-18 16:57:01',
        toolCalls: [tool],
        segments: [{ type: 'tool', callId: 'c1' }],
      },
      {
        id: '12', role: 'assistant', content: '已记住口令', createdAt: '2026-12-18 16:57:10',
        toolCalls: [{ ...tool, id: 'c2' }],
        segments: [{ type: 'tool', callId: 'c2' }, { type: 'text', content: '已记住口令' }],
      },
    ])
    const sending = ref(true)
    const { activeRound, historyRounds } = useMessageRounds(messages, sending)
    expect(activeRound.value).toBeNull()
    expect(historyRounds.value).toHaveLength(1)
    expect(historyRounds.value[0].finalReply?.id).toBe('12')
    expect(historyRounds.value[0].collapsedSteps.map(step => step.id)).toEqual(['11'])

    messages.value = [
      ...messages.value,
      { id: 'msg_999_assistant', role: 'assistant', content: '', createdAt: '2026-12-18 16:58:00', toolCalls: [], segments: [] },
    ]
    expect(activeRound.value?.finalReply).toBeNull()
    expect(historyRounds.value.map(round => round.finalReply?.id)).toEqual(['12'])
  })

  it('占位、工具、REST 终态沿用同一续段，折叠、文件、投递、定位和分叉互相独立', () => {
    const messages = ref<ChatMessage[]>([
      ...history.slice(0, 3),
      { ...message('msg_123_assistant'), content: '', toolCalls: [], segments: [] },
    ])
    const sending = ref(true)
    const { activeRound, activeRoundMsgs, historyRounds } = useMessageRounds(messages, sending)
    expect(historyRounds.value.map(r => r.finalReply?.id)).toEqual(['3'])
    expect(historyRounds.value[0].collapsedSteps.map(m => m.id)).toEqual(['2'])
    expect(historyRounds.value[0].fileChanges.map(f => f.path)).toEqual(['old.ts'])
    expect(historyRounds.value[0].deliveries.map(d => d.url)).toEqual(['/old.ts'])
    expect(activeRound.value?.finalReply).toBeNull()
    expect(activeRoundMsgs.value.map(m => m.id)).toEqual(['msg_123_assistant'])
    const continuationId = activeRound.value!.id
    expect(continuationId).not.toBe(user.id)

    messages.value = history.slice(0, -1)
    expect(activeRound.value?.id).toBe(continuationId)
    expect(activeRound.value?.finalReply).toBeNull()
    expect(activeRoundMsgs.value.map(m => m.id)).toEqual(['4'])
    expect(activeRound.value?.deliveries).toEqual([])
    sending.value = false
    expect(historyRounds.value.map(r => r.finalReply?.id)).toEqual(['3', undefined])
    messages.value = history
    const rounds = historyRounds.value
    expect(rounds.map(r => r.finalReply?.id)).toEqual(['3', '5'])
    expect(rounds.map(r => r.showUser)).toEqual([true, false])
    expect(rounds[1].fileChanges.map(f => f.path)).toEqual(['new.ts'])
    expect(rounds[1].durationText).toBe('10秒')
    expect(resolveForkCutPoint(rounds, '2')).toBe('3')
    expect(resolveForkCutPoint(rounds, '4')).toBe('5')
    const expanded = {}
    expect(expandRoundContainingMessage(rounds, expanded, '4')).toBe(true)
    expect(expanded).toEqual({ [continuationId]: true })
  })

  it('实时气泡在工具后有最终正文才封段，连续续答不重复用户，下一提问重新起段', () => {
    const messages = ref<ChatMessage[]>([
      user,
      { ...history[1], content: '已发送', segments: [{ type: 'tool', callId: 'c1' }, { type: 'text', content: '已发送' }] },
      reply, message('4'), message('5', 'user'), message('6'),
    ])
    const { messageRounds } = useMessageRounds(messages, ref(false))
    expect(messageRounds.value.map(r => r.finalReply?.id)).toEqual(['2', '3', '4', '6'])
    expect(messageRounds.value.map(r => r.showUser)).toEqual([true, false, false, true])
    expect(new Set(messageRounds.value.map(r => r.id)).size).toBe(4)
  })

  it('中断、被替换、思考、系统和失败通知不封段，末尾通知不取代答复', () => {
    const notice = { ...message('n'), metadata: { backgroundSubagentCompletion: { status: 'FAILED' } } }
    const messages = ref<ChatMessage[]>([
      user, { ...message('a'), interrupted: true }, { ...message('b'), superseded: true },
      { ...message('c'), content: '', thinkingContent: '思考' }, message('s', 'system'),
      notice, history[1], reply, { ...notice, id: 'n2' },
    ])
    const { historyRounds } = useMessageRounds(messages, ref(false))
    expect(historyRounds.value).toHaveLength(1)
    expect(historyRounds.value[0].finalReply?.id).toBe('3')
    expect(historyRounds.value[0].collapsedSteps.map(m => m.id)).toEqual(['a', 'b', 'c', 's', 'n', '2'])
    expect(historyRounds.value[0].trailingMessages.map(m => m.id)).toEqual(['n2'])
  })
})

describe('实时流式气泡的步骤计数与中断归类', () => {
  function liveBubble(rounds: number[], overrides: Partial<ChatMessage> = {}): ChatMessage {
    return {
      id: 'msg_123_assistant',
      role: 'assistant',
      content: '',
      createdAt: '2026-12-21 16:06:00',
      toolCalls: rounds.map((round) => ({
        id: `c${round}`,
        name: 'shell',
        status: 'success' as const,
        isExpanded: false,
        argsStreaming: false,
      })),
      segments: rounds.map((round) => ({ type: 'tool' as const, callId: `c${round}`, round })),
      ...overrides,
    }
  }

  it('整次执行合并成一条流式气泡时按 segments 轮次去重计步骤，不再按消息条数算 1', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '做方案', createdAt: '2026-12-21 16:06:00' },
      liveBubble([1, 2, 3], { interrupted: true, superseded: true }),
      { id: 'u2', role: 'user', content: '你在干嘛？', createdAt: '2026-12-21 16:43:00' },
      { id: 'msg_456_assistant', role: 'assistant', content: '', createdAt: '2026-12-21 16:43:10', toolCalls: [], segments: [] },
    ])
    const { historyRounds } = useMessageRounds(messages, ref(true))

    expect(historyRounds.value).toHaveLength(1)
    expect(historyRounds.value[0].collapsedSteps.map(m => m.id)).toEqual(['msg_123_assistant'])
    expect(historyRounds.value[0].stepCount).toBe(3)
    // 展示层仍是一条气泡（展开后里面是 3 轮工具），折叠标题按轮次数展示
    expect(historyRounds.value[0].displaySteps).toHaveLength(1)
  })

  it('被中止且末尾是工具段的聚合气泡归入步骤；末尾是半段正文时保留为 trailing', () => {
    const toolTail = liveBubble([1, 2], { interrupted: true })
    const textTail = liveBubble([1, 2], {
      id: 'msg_789_assistant',
      interrupted: true,
      content: '半段回复',
      segments: [
        { type: 'tool', callId: 'c1', round: 1 },
        { type: 'text', content: '半段回复', round: 2 },
      ],
    })
    const toolMessages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '查一下', createdAt: '2026-12-21 16:06:00' },
      toolTail,
      { id: 'u2', role: 'user', content: '继续', createdAt: '2026-12-21 16:10:00' },
    ])
    const toolRounds = useMessageRounds(toolMessages, ref(false))
    expect(toolRounds.historyRounds.value[0].collapsedSteps.map(m => m.id)).toEqual(['msg_123_assistant'])
    expect(toolRounds.historyRounds.value[0].stepCount).toBe(2)

    const textMessages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '写个快排', createdAt: '2026-12-21 16:06:00' },
      textTail,
      { id: 'u2', role: 'user', content: '你在干嘛？', createdAt: '2026-12-21 16:10:00' },
    ])
    const textRounds = useMessageRounds(textMessages, ref(false))
    expect(textRounds.historyRounds.value[0].collapsedSteps).toHaveLength(0)
    expect(textRounds.historyRounds.value[0].trailingMessages.map(m => m.id)).toEqual(['msg_789_assistant'])
  })

  it('REST 逐轮消息没有 round 时仍每条计 1 步', () => {
    const step = (id: string, callId: string): ChatMessage => ({
      id, role: 'assistant', content: '', createdAt: '2026-12-21 16:06:00',
      toolCalls: [{ id: callId, name: 'read_file', status: 'success', isExpanded: false, argsStreaming: false }],
      segments: [{ type: 'tool', callId }],
    })
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '查一下', createdAt: '2026-12-21 16:06:00' },
      step('a1', 'c1'),
      step('a2', 'c2'),
      { id: 'a3', role: 'assistant', content: '查完了', createdAt: '2026-12-21 16:06:10' },
    ])
    const { historyRounds } = useMessageRounds(messages, ref(false))
    expect(historyRounds.value[0].stepCount).toBe(2)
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

  it('折叠时把被吸收的工具结果消息 id 上卷到存活消息', () => {
    const a1 = toolRound('a1', 'c1')
    a1.absorbedToolMsgIds = ['t1']
    const a2 = toolRound('a2', 'c2')
    a2.absorbedToolMsgIds = ['t2', 't3']
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '查一下', createdAt: '2026-09-29 10:00:00' } as ChatMessage,
      a1,
      a2,
      { id: 'a4', role: 'assistant', content: '查完了', createdAt: '2026-09-29 10:05:00' } as ChatMessage,
    ])
    const { activeRoundMsgs } = useMessageRounds(messages, ref(true))

    expect(activeRoundMsgs.value.map(m => m.id)).toEqual(['a1', 'a4'])
    expect(activeRoundMsgs.value[0].mergedSourceIds).toEqual(['a2'])
    expect(activeRoundMsgs.value[0].absorbedToolMsgIds).toEqual(['t1', 't2', 't3'])
    // 上卷写在折叠副本上，不改原始消息
    expect(a1.absorbedToolMsgIds).toEqual(['t1'])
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

describe('刷新后运行中工具状态（REST 预落库快照 + 实时气泡同 id 合并）', () => {
  function shellMessage(id: string, call: Partial<ToolCall> & { id: string }): ChatMessage {
    const toolCall: ToolCall = {
      name: 'shell', input: { command: 'sleep 100' }, status: 'success', isExpanded: false, argsStreaming: false,
      ...call,
    }
    return {
      id, role: 'assistant', content: '', createdAt: '2026-12-25 10:00:00',
      toolCalls: [toolCall],
      segments: [{ type: 'tool', callId: call.id }],
    }
  }
  const user: ChatMessage = { id: 'u1', role: 'user', content: '跑一下', createdAt: '2026-12-25 10:00:00' }

  it('REST 快照无结果默认 success 的同 id 调用，被实时气泡的 running 覆盖', () => {
    const snapshot = shellMessage('101', { id: 'c1' })
    snapshot.thinkingContent = '想一下'
    snapshot.segments = [{ type: 'thinking', content: '想一下' }, { type: 'tool', callId: 'c1' }]
    const live = shellMessage('msg_1_assistant', { id: 'c1', status: 'running', argsStreaming: true, startedAtMs: 12345 })
    const { messageRounds } = useMessageRounds(ref<ChatMessage[]>([user, snapshot, live]), ref(true))

    const steps = messageRounds.value[0].displaySteps
    expect(steps).toHaveLength(1)
    expect(steps[0].toolCalls?.map(tc => tc.status)).toEqual(['running'])
    expect(steps[0].toolCalls?.[0].startedAtMs).toBe(12345)
  })

  it('实时气泡已拿到结果时，快照里无结果的同 id 调用取实时结果', () => {
    const snapshot = shellMessage('201', { id: 'c2' })
    const live = shellMessage('msg_2_assistant', { id: 'c2', status: 'success', result: '{"exit_code":0}' })
    const { messageRounds } = useMessageRounds(ref<ChatMessage[]>([user, snapshot, live]), ref(true))

    const steps = messageRounds.value[0].displaySteps
    expect(steps[0].toolCalls?.[0].result).toBe('{"exit_code":0}')
  })

  it('快照已有结果时不被滞后的实时 running 覆盖', () => {
    const snapshot = shellMessage('301', { id: 'c3', result: '{"exit_code":0}' })
    const live = shellMessage('msg_3_assistant', { id: 'c3', status: 'running' })
    const { messageRounds } = useMessageRounds(ref<ChatMessage[]>([user, snapshot, live]), ref(true))

    expect(messageRounds.value[0].displaySteps[0].toolCalls?.[0].status).toBe('success')
  })
})

describe('隐藏内部工具（task_*/report_issue）不误封段', () => {
  it('中途「正文 + 只有 task_update」不封段，与后续步骤合并为单块，最终答复在末尾', () => {
    // 还原线上会话 4442：17:44 那条「Flyway…开始动手」正文只带 task_update，
    // 过滤后只剩正文，曾被误判成最终答复，把一个连续任务劈成两块。
    const list = mapMessagesWithFileChanges([
      { id: 1, role: 'USER', content: '补索引并放开到90天，改完提交推送', createdAt: '2026-12-18 17:43:11' },
      { id: 2, role: 'ASSISTANT', content: '', createdAt: '2026-12-18 17:43:41', toolCalls: [{ id: 'c1', name: 'read_file' }] },
      { role: 'TOOL', toolCallId: 'c1', content: '{}' },
      { id: 3, role: 'ASSISTANT', content: 'Flyway 机制已确认……最大版本是 V240。开始动手。', createdAt: '2026-12-18 17:44:26', toolCalls: [{ id: 't1', name: 'task_update' }] },
      { role: 'TOOL', toolCallId: 't1', content: '{"ok":true}' },
      { id: 4, role: 'ASSISTANT', content: '', createdAt: '2026-12-18 17:44:42', toolCalls: [{ id: 'c2', name: 'edit_file' }] },
      { role: 'TOOL', toolCallId: 'c2', content: '{}' },
      { id: 5, role: 'ASSISTANT', content: '已完成，提交并推送。', createdAt: '2026-12-18 17:52:37' },
    ]).messages

    // 映射阶段就记住「原本带隐藏工具」，供分段判定
    expect(list.find(m => m.id === '3')?.hadHiddenToolCalls).toBe(true)

    const { messageRounds } = useMessageRounds(ref(list), ref(false))
    expect(messageRounds.value).toHaveLength(1)
    expect(messageRounds.value[0].finalReply?.id).toBe('5')
    expect(messageRounds.value[0].collapsedSteps.map(m => m.id)).toEqual(['2', '3', '4'])
  })

  it('末条本身带 task_update 仍作为最终答复，不被降级进折叠步骤', () => {
    const list = mapMessagesWithFileChanges([
      { id: 1, role: 'USER', content: '做一件事', createdAt: '2026-12-18 10:00:00' },
      { id: 2, role: 'ASSISTANT', content: '', createdAt: '2026-12-18 10:00:10', toolCalls: [{ id: 'c1', name: 'read_file' }] },
      { role: 'TOOL', toolCallId: 'c1', content: '{}' },
      { id: 3, role: 'ASSISTANT', content: '都做完了。', createdAt: '2026-12-18 10:00:20', toolCalls: [{ id: 't1', name: 'task_update' }] },
      { role: 'TOOL', toolCallId: 't1', content: '{"ok":true}' },
    ]).messages

    const { messageRounds } = useMessageRounds(ref(list), ref(false))
    expect(messageRounds.value).toHaveLength(1)
    expect(messageRounds.value[0].finalReply?.id).toBe('3')
  })
})

describe('useMessageRounds liveTriggerSource 兜底（执行期唤醒分隔条）', () => {
  const wakeupTrigger: SubagentResultWakeupTrigger = {
    type: 'subagent_result_wakeup',
    runId: 'run-live-1',
    subagents: [{ executionId: 7, childSessionId: 42, name: '验收风险检查', outcome: 'COMPLETED' }],
  }
  const persistedTrigger: SubagentResultWakeupTrigger = {
    type: 'subagent_result_wakeup',
    runId: 'run-persisted-1',
    subagents: [{ executionId: 8, childSessionId: 43, name: '资料整理' }],
  }

  function toolCall(id: string) {
    return { id, name: 'shell', status: 'success' as const, isExpanded: false, argsStreaming: false }
  }

  it('仅 live trigger（无 metadata、有流式气泡）时 activeRound.triggerSource 命中', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-27 10:00:00' },
      {
        id: 'msg_1_assistant', role: 'assistant', content: '', createdAt: '2026-12-27 10:00:05',
        toolCalls: [toolCall('c1')], segments: [{ type: 'tool' as const, callId: 'c1' }],
      },
    ])
    const live = ref<SubagentResultWakeupTrigger | null>(wakeupTrigger)
    const { activeRound } = useMessageRounds(messages, ref(true), undefined, live)
    expect(activeRound.value).not.toBeNull()
    expect(activeRound.value?.triggerSource).toEqual(wakeupTrigger)
  })

  it('round 已从 metadata 解析出持久 trigger 时，live trigger 不覆盖（持久优先）', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-27 10:00:00' },
      {
        id: '101', role: 'assistant', content: '', createdAt: '2026-12-27 10:00:05',
        toolCalls: [toolCall('c1')], segments: [{ type: 'tool' as const, callId: 'c1' }],
        metadata: { triggerSource: persistedTrigger },
      },
      {
        id: 'msg_2_assistant', role: 'assistant', content: '正在汇总', createdAt: '2026-12-27 10:00:10',
        segments: [{ type: 'text' as const, content: '正在汇总' }],
      },
    ])
    const live = ref<SubagentResultWakeupTrigger | null>(wakeupTrigger)
    const { activeRound } = useMessageRounds(messages, ref(true), undefined, live)
    expect(activeRound.value).not.toBeNull()
    // 持久 metadata（steps 里 101 的 triggerSource）优先，不被 live 兜底覆盖
    expect(activeRound.value?.triggerSource).toEqual(persistedTrigger)
  })

  it('普通执行（无 live trigger、无 metadata）activeRound 不显示 triggerSource；不传第4参也兼容', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '写个快排', createdAt: '2026-12-27 10:00:00' },
      {
        id: 'msg_3_assistant', role: 'assistant', content: '', createdAt: '2026-12-27 10:00:05',
        toolCalls: [toolCall('c9')], segments: [{ type: 'tool' as const, callId: 'c9' }],
      },
    ])
    const noLive = ref<SubagentResultWakeupTrigger | null>(null)
    const withNull = useMessageRounds(messages, ref(true), undefined, noLive)
    expect(withNull.activeRound.value).not.toBeNull()
    expect(withNull.activeRound.value?.triggerSource).toBeNull()

    const noFourth = useMessageRounds(messages, ref(true))
    expect(noFourth.activeRound.value?.triggerSource).toBeNull()
  })

  it('live trigger 是响应式兜底：终态清空（ref 置 null）后 activeRound.triggerSource 跟随消失', () => {
    const messages = ref<ChatMessage[]>([
      { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-27 10:00:00' },
      {
        id: 'msg_4_assistant', role: 'assistant', content: '', createdAt: '2026-12-27 10:00:05',
        toolCalls: [toolCall('c4')], segments: [{ type: 'tool' as const, callId: 'c4' }],
      },
    ])
    const live = ref<SubagentResultWakeupTrigger | null>(wakeupTrigger)
    const { activeRound } = useMessageRounds(messages, ref(true), undefined, live)
    expect(activeRound.value?.triggerSource).toEqual(wakeupTrigger)
    // 终态 session_status 清 live trigger（store.setWakeupTrigger(sid, null)）
    live.value = null
    expect(activeRound.value?.triggerSource).toBeNull()
  })
})
