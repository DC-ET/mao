import { describe, expect, it } from 'vitest'
import type { ChatMessage, LiveBackgroundNotice, ProgressNote, ToolCall } from '../types/chat'
import { appendTextDelta, appendThinkingDelta, appendToolCallStart, discardAbortedStreamTail, insertProgressNoteAtRound, insertBackgroundNoticeAtRound, insertBackgroundNoticeAtCall, relocateNoticesAfterCollectors, visibleTimelineMessages, mapApiMessagesToChat, extractCitationsFromMetadata, extractResultTruncatedFromMetadata, extractApprovalMarkFromMetadata, shouldFlushToolBufferAtRound, mapFileChange, mapMessagesWithFileChanges, normalizeApiToolCall, extractPendingQuestionsFromApiMessages } from './chatMessage'

function tool(id: string, status: ToolCall['status']): ToolCall {
  return { id, name: 'shell', status, isExpanded: false, argsStreaming: false }
}

function msg(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'a1',
    role: 'assistant',
    content: '',
    createdAt: '2026-09-08 12:00:00',
    toolCalls: [],
    segments: [],
    ...overrides,
  }
}

describe('流式 segment 轮次标记', () => {
  it('正文同轮合并、跨轮新建，并保留 round 供播报定位', () => {
    const m = msg({})
    appendTextDelta(m, '第一轮', 15)
    appendTextDelta(m, '继续', 15)
    appendTextDelta(m, '第二轮', 16)

    expect(m.content).toBe('第一轮继续第二轮')
    expect(m.segments).toEqual([
      { type: 'text', content: '第一轮继续', round: 15 },
      { type: 'text', content: '第二轮', round: 16 },
    ])
  })

  it('思考同轮合并、跨轮新建，并保留 round', () => {
    const m = msg({})
    appendThinkingDelta(m, '先想', 15)
    appendThinkingDelta(m, '一会', 15)
    appendThinkingDelta(m, '再想', 16)

    expect(m.thinkingContent).toBe('先想一会再想')
    expect(m.segments).toEqual([
      { type: 'thinking', content: '先想一会', round: 15 },
      { type: 'thinking', content: '再想', round: 16 },
    ])
  })

  it('工具开始事件把当前轮次写到 tool segment', () => {
    const m = msg({})
    appendToolCallStart(m, tool('t1', 'running'), 15)
    expect(m.segments).toEqual([{ type: 'tool', callId: 't1', round: 15 }])
  })
})

describe('shouldFlushToolBufferAtRound（工具组跨轮合并 / 播报落点拆分）', () => {
  const noteRounds = new Set([6, 9])

  it('无播报无通知：跨轮不断开，默认合并折叠', () => {
    expect(shouldFlushToolBufferAtRound(6, new Set(), false)).toBe(false)
    expect(shouldFlushToolBufferAtRound(undefined, noteRounds, false)).toBe(false)
  })

  it('边界轮正好是播报触发轮：断开，让播报插在该轮工具之后', () => {
    expect(shouldFlushToolBufferAtRound(6, noteRounds, false)).toBe(true)
    expect(shouldFlushToolBufferAtRound(9, noteRounds, false)).toBe(true)
  })

  it('边界轮不是落点轮（即使气泡上有播报）：不断开，相邻轮仍合并', () => {
    expect(shouldFlushToolBufferAtRound(7, noteRounds, false)).toBe(false)
    expect(shouldFlushToolBufferAtRound(15, noteRounds, false)).toBe(false)
  })

  it('有后台完成通知：保守逐轮拆（通知按 callId 锚定，组越细落点越准）', () => {
    expect(shouldFlushToolBufferAtRound(7, noteRounds, true)).toBe(true)
    expect(shouldFlushToolBufferAtRound(undefined, new Set(), true)).toBe(true)
  })

  it('边界轮未知（无 round 元数据）：不播报不拆，通知场景照拆', () => {
    expect(shouldFlushToolBufferAtRound(undefined, noteRounds, false)).toBe(false)
    expect(shouldFlushToolBufferAtRound(undefined, new Set(), true)).toBe(true)
  })
})

describe('insertProgressNoteAtRound', () => {
  const note: ProgressNote = { id: '9', text: '正在打包', round: 15, anchorMsgId: '800' }

  it('插在触发轮全部 segment 之后、下一轮第一个 segment 之前', () => {
    const segments = [
      { type: 'thinking' as const, content: '14 轮思考', round: 14 },
      { type: 'tool' as const, callId: 't15', round: 15 },
      { type: 'thinking' as const, content: '16 轮思考', round: 16 },
      { type: 'tool' as const, callId: 't17', round: 17 },
    ]
    const rendered = insertProgressNoteAtRound(segments, note)

    expect(rendered.map(seg => seg.type)).toEqual(['thinking', 'tool', 'progress-note', 'thinking', 'tool'])
    expect(rendered[2]).toEqual({ type: 'progress-note', note })
    // 合成段只进入渲染数组，不污染真实 message.segments
    expect(segments).toHaveLength(4)
  })

  it('没有更晚轮次时留在末尾，供随后到达的下一轮 segment 重新定位', () => {
    const segments = [{ type: 'tool' as const, callId: 't15', round: 15 }]
    expect(insertProgressNoteAtRound(segments, note).map(seg => seg.type)).toEqual(['tool', 'progress-note'])
  })

  it('触发轮随后到达正文时仍保留播报，并排在同轮正文之后', () => {
    const segments = [
      { type: 'tool' as const, callId: 't15', round: 15 },
      { type: 'text' as const, content: '第十五轮正文', round: 15 },
    ]
    expect(insertProgressNoteAtRound(segments, note).map(seg => seg.type))
      .toEqual(['tool', 'text', 'progress-note'])
  })

  it('缺少 round 元数据时维持末尾兜底；空时间线也能单独渲染播报', () => {
    expect(insertProgressNoteAtRound([{ type: 'text' as const, content: '旧气泡' }], note).map(seg => seg.type))
      .toEqual(['text', 'progress-note'])
    expect(insertProgressNoteAtRound([], note)).toEqual([{ type: 'progress-note', note }])
  })
})

describe('insertBackgroundNoticeAtRound', () => {
  const notice = (anchorRound: number): LiveBackgroundNotice => ({
    messageId: '901',
    content: '后台子代理（reviewer）已完成',
    meta: { childSessionId: 42, executionId: 7, status: 'COMPLETED' },
    hostBubbleId: 'live-1',
    anchorRound,
  })

  it('插在 anchorRound 轮次边界：anchor 2 → 第 2 轮内容之后、第 3 轮之前（与刷新后落库顺序一致）', () => {
    const segments = [
      { type: 'thinking' as const, content: '第 1 轮思考', round: 1 },
      { type: 'tool' as const, callId: 't2', round: 2 },
      { type: 'thinking' as const, content: '第 3 轮思考', round: 3 },
    ]
    const rendered = insertBackgroundNoticeAtRound(segments, notice(2))

    expect(rendered.map(seg => seg.type)).toEqual(['thinking', 'tool', 'background-notice', 'thinking'])
    expect(rendered[2]).toMatchObject({ type: 'background-notice', notice: { messageId: '901' } })
    // 合成段只进入渲染数组，不污染真实 message.segments
    expect(segments).toHaveLength(3)
  })

  it('anchorRound 0（首轮落库前完成）插在气泡最前，后续轮次内容排在其下', () => {
    const segments = [{ type: 'text' as const, content: '第 1 轮正文', round: 1 }]
    expect(insertBackgroundNoticeAtRound(segments, notice(0)).map(seg => seg.type))
      .toEqual(['background-notice', 'text'])
  })

  it('没有更晚轮次时挂在末尾（通知晚于全部已流出内容）', () => {
    const segments = [{ type: 'tool' as const, callId: 't2', round: 2 }]
    expect(insertBackgroundNoticeAtRound(segments, notice(2)).map(seg => seg.type))
      .toEqual(['tool', 'background-notice'])
  })

  it('无 round 元数据（历史/重放兜底）与空时间线都落末尾', () => {
    expect(insertBackgroundNoticeAtRound([{ type: 'text' as const, content: '旧气泡' }], notice(2)).map(seg => seg.type))
      .toEqual(['text', 'background-notice'])
    expect(insertBackgroundNoticeAtRound([], notice(0))).toEqual([
      { type: 'background-notice', notice: notice(0) },
    ])
  })
})

describe('insertBackgroundNoticeAtCall', () => {
  const notice = (id: string): LiveBackgroundNotice => ({
    messageId: id,
    content: '后台子代理（explorer）已完成',
    meta: { childSessionId: 42, executionId: 7, status: 'COMPLETED' },
    hostBubbleId: 'live-1',
    anchorRound: 2,
  })
  const waitGroup = { type: 'tool-group' as const, toolCalls: [{ id: 'wait-1', name: 'wait_subagents', status: 'success' as const }] }

  it('插在包含收集调用（wait 行）的 tool-group 之后', () => {
    const segments = [
      { type: 'text' as const, content: '等子代理给出完整证据链：', round: 3 },
      waitGroup,
      { type: 'thinking' as const, content: '下一轮思考', round: 4 },
    ]
    const rendered = insertBackgroundNoticeAtCall(segments, notice('901'), 'wait-1')
    expect(rendered.map(seg => seg.type)).toEqual(['text', 'tool-group', 'background-notice', 'thinking'])
    expect(rendered[2]).toMatchObject({ type: 'background-notice', notice: { messageId: '901' } })
    expect(segments).toHaveLength(3)
  })

  it('同组后已有多条通知时按顺序追加，不互相反超', () => {
    const segments = [waitGroup, { type: 'text' as const, content: '后续', round: 4 }]
    let rendered = insertBackgroundNoticeAtCall(segments, notice('901'), 'wait-1')
    rendered = insertBackgroundNoticeAtCall(rendered, notice('902'), 'wait-1')
    expect(rendered.map(seg => (seg as { type?: string }).type))
      .toEqual(['tool-group', 'background-notice', 'background-notice', 'text'])
    expect(rendered[1]).toMatchObject({ notice: { messageId: '901' } })
    expect(rendered[2]).toMatchObject({ notice: { messageId: '902' } })
  })

  it('callId 找不到时回退 anchorRound 轮次边界', () => {
    const segments = [
      { type: 'tool-group' as const, toolCalls: [{ id: 't2', name: 'shell', status: 'success' as const }], round: 2 },
      { type: 'thinking' as const, content: '第 3 轮思考', round: 3 },
    ]
    const rendered = insertBackgroundNoticeAtCall(segments, notice('901'), 'wait-x')
    expect(rendered.map(seg => seg.type)).toEqual(['tool-group', 'background-notice', 'thinking'])
  })

  it('callId 为空且无轮次元数据时挂末尾', () => {
    const rendered = insertBackgroundNoticeAtCall([{ type: 'text' as const, content: '正文' }], notice('901'), null)
    expect(rendered.map(seg => seg.type)).toEqual(['text', 'background-notice'])
  })
})

describe('relocateNoticesAfterCollectors', () => {
  const META = { childSessionId: 42, executionId: 7, status: 'COMPLETED' }
  const noticeMsg = (id: string): ChatMessage => ({
    id,
    role: 'assistant',
    content: '后台子代理（explorer）已完成',
    createdAt: '2026-12-07 10:00:00',
    metadata: { backgroundSubagentCompletion: { ...META } },
  })
  const waitMsg = (id: string, childSessionId = 42): ChatMessage => ({
    id,
    role: 'assistant',
    content: '',
    createdAt: '2026-12-07 10:01:00',
    toolCalls: [{
      id: `wait-${id}`, name: 'wait_subagents', status: 'success', isExpanded: false, argsStreaming: false,
      result: JSON.stringify({ completed: 1, results: [{ task_id: 7, child_session_id: childSessionId }], timed_out: false }),
    }],
  })
  const textMsg = (id: string): ChatMessage => ({ id, role: 'assistant', content: '主线正文', createdAt: '2026-12-07 10:02:00' })

  it('阻塞等待场景：落库在 wait 轮之前的通知重定位到 wait 消息之后', () => {
    const messages = [
      { id: 'u1', role: 'user', content: '验证', createdAt: '2026-12-07 09:59:00' } as ChatMessage,
      textMsg('grep'),
      noticeMsg('901'),
      textMsg('wait-text'),
      waitMsg('wait-round'),
      textMsg('final'),
    ]
    const relocated = relocateNoticesAfterCollectors(messages)
    expect(relocated.map(m => m.id)).toEqual(['u1', 'grep', 'wait-text', 'wait-round', '901', 'final'])
    // 原数组不被修改
    expect(messages.map(m => m.id)).toContain('901')
  })

  it('没有收集点（从未 wait/check）时保持库内原位', () => {
    const messages = [
      { id: 'u1', role: 'user', content: '验证', createdAt: '2026-12-07 09:59:00' } as ChatMessage,
      noticeMsg('901'),
      textMsg('tail'),
    ]
    expect(relocateNoticesAfterCollectors(messages)).toBe(messages)
  })

  it('收集消息不在已加载窗口（分页）时保持原位，不丢卡片', () => {
    const messages = [{ id: 'u1', role: 'user', content: '验证', createdAt: '2026-12-07 09:59:00' } as ChatMessage, noticeMsg('901')]
    expect(relocateNoticesAfterCollectors(messages)).toBe(messages)
  })

  it('同一 wait 行收集多条通知时按原相对顺序排在它后面', () => {
    const messages = [
      { id: 'u1', role: 'user', content: '验证', createdAt: '2026-12-07 09:59:00' } as ChatMessage,
      noticeMsg('901'),
      noticeMsg('902'),
      waitMsg('wait-round'),
    ]
    expect(relocateNoticesAfterCollectors(messages).map(m => m.id))
      .toEqual(['u1', 'wait-round', '901', '902'])
  })

  it('别的子代理结果不误配：wait 收集的是 99 号子会话/9 号任务时 42 号通知不挪动', () => {
    const otherChild = waitMsg('wait-round', 99)
    // 夹具 task_id 也改成别的执行 id，避免恰好命中 executionId 造成误配
    otherChild.toolCalls![0].result = JSON.stringify({ completed: 1, results: [{ task_id: 9, child_session_id: 99 }], timed_out: false })
    const messages = [
      { id: 'u1', role: 'user', content: '验证', createdAt: '2026-12-07 09:59:00' } as ChatMessage,
      noticeMsg('901'),
      otherChild,
    ]
    expect(relocateNoticesAfterCollectors(messages)).toBe(messages)
  })
})

describe('visibleTimelineMessages', () => {
  const noticeMsg = (id: string, status = 'COMPLETED'): ChatMessage => ({
    id,
    role: 'assistant',
    content: '后台子代理（explorer）已完成',
    createdAt: '2026-12-09 10:00:00',
    metadata: { backgroundSubagentCompletion: { childSessionId: 42, executionId: 7, status } },
  })
  const userMsg = (id: string): ChatMessage => ({ id, role: 'user', content: '验证', createdAt: '2026-12-09 09:59:00' })
  const textMsg = (id: string): ChatMessage => ({ id, role: 'assistant', content: '主线正文', createdAt: '2026-12-09 10:01:00' })

  it('完成态通知整条丢掉，不留空气泡（2026-12-09 用户反馈）', () => {
    const messages = [userMsg('u1'), noticeMsg('901'), textMsg('a1')]
    expect(visibleTimelineMessages(messages).map(m => m.id)).toEqual(['u1', 'a1'])
  })

  it('失败/取消通知照常展示，并重定位到收集点之后', () => {
    const wait: ChatMessage = {
      id: 'wait-round',
      role: 'assistant',
      content: '',
      createdAt: '2026-12-09 10:02:00',
      toolCalls: [{
        id: 'wait-1', name: 'wait_subagents', status: 'success', isExpanded: false, argsStreaming: false,
        result: JSON.stringify({ completed: 1, results: [{ task_id: 7, child_session_id: 42 }], timed_out: false }),
      }],
    }
    const messages = [userMsg('u1'), noticeMsg('901', 'FAILED'), wait]
    expect(visibleTimelineMessages(messages).map(m => m.id)).toEqual(['u1', 'wait-round', '901'])
  })

  it('实时内联已代表的通知消息被抑制，完成态本就不会出现', () => {
    const messages = [userMsg('u1'), noticeMsg('901', 'FAILED'), noticeMsg('902'), textMsg('a1')]
    expect(visibleTimelineMessages(messages, new Set(['901'])).map(m => m.id)).toEqual(['u1', 'a1'])
  })
})

describe('discardAbortedStreamTail', () => {
  it('没有已完成工具时清空整条气泡', () => {
    const m = msg({
      content: '部分输出',
      thinkingContent: '思考中',
      toolCalls: [tool('t1', 'running')],
      segments: [
        { type: 'thinking', content: '思考中' },
        { type: 'text', content: '部分输出' },
        { type: 'tool', callId: 't1' },
      ],
    })
    discardAbortedStreamTail(m)
    expect(m.content).toBe('')
    expect(m.thinkingContent).toBeUndefined()
    expect(m.toolCalls).toEqual([])
    expect(m.segments).toEqual([])
  })

  it('保留已完成工具及其之前的正文/思考，丢掉未完成尾巴', () => {
    const t1 = tool('t1', 'success')
    t1.summary = '执行 ls'
    const m = msg({
      content: '先检查接着安装部分输出',
      thinkingContent: '上一轮思考中途思考',
      toolCalls: [t1, tool('t2', 'running')],
      segments: [
        { type: 'thinking', content: '上一轮思考' },
        { type: 'text', content: '先检查' },
        { type: 'tool', callId: 't1' },
        { type: 'text', content: '接着安装' },
        { type: 'thinking', content: '中途思考' },
        { type: 'text', content: '部分输出' },
        { type: 'tool', callId: 't2' },
      ],
    })
    discardAbortedStreamTail(m)
    expect(m.toolCalls).toEqual([t1])
    expect(m.segments).toEqual([
      { type: 'thinking', content: '上一轮思考' },
      { type: 'text', content: '先检查' },
      { type: 'tool', callId: 't1' },
    ])
    expect(m.content).toBe('先检查')
    expect(m.thinkingContent).toBe('上一轮思考')
  })

  it('同一轮并行工具只留下已结束的，并从该组截断后续正文', () => {
    const t1 = tool('t1', 'success')
    const t2 = tool('t2', 'error')
    const m = msg({
      content: '查一下然后继续',
      toolCalls: [t1, t2, tool('t3', 'pending')],
      segments: [
        { type: 'text', content: '查一下' },
        { type: 'tool', callId: 't1' },
        { type: 'tool', callId: 't2' },
        { type: 'tool', callId: 't3' },
        { type: 'text', content: '然后继续' },
      ],
    })
    discardAbortedStreamTail(m)
    expect(m.toolCalls?.map(tc => tc.id)).toEqual(['t1', 't2'])
    expect(m.segments).toEqual([
      { type: 'text', content: '查一下' },
      { type: 'tool', callId: 't1' },
      { type: 'tool', callId: 't2' },
    ])
    expect(m.content).toBe('查一下')
  })
})

describe('backend truncation in history', () => {
  it('extractResultTruncatedFromMetadata reads top-level flag from string/object metadata', () => {
    expect(extractResultTruncatedFromMetadata('{"resultTruncated":true}')).toBe(true)
    expect(extractResultTruncatedFromMetadata({ resultTruncated: true })).toBe(true)
    expect(extractResultTruncatedFromMetadata('{"resultTruncated":false}')).toBe(false)
    expect(extractResultTruncatedFromMetadata('{"approvalMark":{"mode":"llm"}}')).toBe(false)
    expect(extractResultTruncatedFromMetadata('not json')).toBe(false)
    expect(extractResultTruncatedFromMetadata(null)).toBe(false)
  })

  it('mapApiMessagesToChat marks the matching tool call as truncated', () => {
    const chat = mapApiMessagesToChat([
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'tc1', content: 'big output…', metadata: '{"resultTruncated":true}' },
    ])
    const call = chat.find(c => c.role === 'assistant')?.toolCalls?.find(t => t.id === 'tc1')
    expect(call?.resultTruncated).toBe(true)
  })

  it('等待未结束的 shell（exit_code -1 且 completed=false）记为成功', () => {
    const chat = mapApiMessagesToChat([
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc-yield', function: { name: 'shell', arguments: '{"command":"git pull"}' } }] },
      { role: 'tool', toolCallId: 'tc-yield', content: JSON.stringify({ exit_code: -1, completed: false, output: '' }) },
    ])
    const call = chat.find(c => c.role === 'assistant')?.toolCalls?.find(t => t.id === 'tc-yield')
    expect(call?.status).toBe('success')
  })

  it('命令已结束的非零退出码仍记为失败', () => {
    const chat = mapApiMessagesToChat([
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc-fail', function: { name: 'shell', arguments: '{"command":"false"}' } }] },
      { role: 'tool', toolCallId: 'tc-fail', content: JSON.stringify({ exit_code: 1, completed: true, output: '' }) },
    ])
    const call = chat.find(c => c.role === 'assistant')?.toolCalls?.find(t => t.id === 'tc-fail')
    expect(call?.status).toBe('error')
  })

  it('mapApiMessagesToChat 把工具结果消息 id 记在所属助手上', () => {
    const chat = mapApiMessagesToChat([
      { id: 2, role: 'assistant', content: '', toolCalls: [
        { id: 'c1', function: { name: 'read_file', arguments: '{}' } },
        { id: 'c2', function: { name: 'read_file', arguments: '{}' } },
      ] },
      { id: 3, role: 'tool', toolCallId: 'c1', content: 'a' },
      { id: 4, role: 'tool', toolCallId: 'c2', content: 'b' },
    ])
    expect(chat).toHaveLength(1)
    expect(chat[0].absorbedToolMsgIds).toEqual(['3', '4'])
  })

  it('工具结果排在助手前面时，补挂后仍记下消息 id', () => {
    const chat = mapApiMessagesToChat([
      { id: 9, role: 'tool', toolCallId: 'tc1', content: 'ok' },
      { id: 8, role: 'assistant', content: '', toolCalls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{}' } }] },
    ])
    expect(chat[0].id).toBe('8')
    expect(chat[0].absorbedToolMsgIds).toEqual(['9'])
  })

  it('没有消息 id 的工具结果不写入 absorbedToolMsgIds', () => {
    const chat = mapApiMessagesToChat([
      { id: 2, role: 'assistant', content: '', toolCalls: [{ id: 'tc1', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'tc1', content: 'ok' },
    ])
    expect(chat[0].absorbedToolMsgIds).toBeUndefined()
  })

  it('mapApiMessagesToChat leaves non-truncated tool calls unset', () => {
    const chat = mapApiMessagesToChat([
      { role: 'assistant', content: '', toolCalls: [{ id: 'tc2', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', toolCallId: 'tc2', content: 'ok', metadata: '{"approvalMark":{"mode":"llm","approved":true,"reason":"x"}}' },
    ])
    const call = chat.find(c => c.role === 'assistant')?.toolCalls?.find(t => t.id === 'tc2')
    expect(call?.resultTruncated).toBeUndefined()
    expect(call?.approvalMark).toEqual({ mode: 'llm', approved: true, reason: 'x' })
  })
})

describe('extractCitationsFromMetadata', () => {
  const meta = (citations: unknown) => JSON.stringify({ citations })

  it('解析 citations 数组并按 n 升序', () => {
    const out = extractCitationsFromMetadata(meta([
      { n: 3, url: 'https://c.example.com', title: 'C' },
      { n: 1, url: 'https://a.example.com', title: 'A' },
    ]))
    expect(out).toEqual([
      { n: 1, url: 'https://a.example.com', title: 'A' },
      { n: 3, url: 'https://c.example.com', title: 'C' },
    ])
  })

  it('去重（同 n 只留首条）', () => {
    const out = extractCitationsFromMetadata(meta([
      { n: 1, url: 'https://a.example.com', title: 'A' },
      { n: 1, url: 'https://dup.example.com', title: 'D' },
    ]))
    expect(out).toHaveLength(1)
    expect(out[0].url).toBe('https://a.example.com')
  })

  it('非法条目跳过：n 非正整数 / url 非 http(s) / 非对象', () => {
    const out = extractCitationsFromMetadata(meta([
      { n: 0, url: 'https://a.example.com' },
      { n: 1.5, url: 'https://a.example.com' },
      { n: 2, url: 'javascript:alert(1)' },
      { n: 3, url: 'https://ok.example.com', title: 42 },
      'not-an-object',
      null,
    ]))
    expect(out).toEqual([{ n: 3, url: 'https://ok.example.com', title: '' }])
  })

  it('metadata 为 null / 空串 / 非法 JSON / 无 citations 键时返回空数组', () => {
    expect(extractCitationsFromMetadata(null)).toEqual([])
    expect(extractCitationsFromMetadata('')).toEqual([])
    expect(extractCitationsFromMetadata('{bad')).toEqual([])
    expect(extractCitationsFromMetadata(JSON.stringify({ resultTruncated: true }))).toEqual([])
  })

  it('metadata 已是对象（非 string）时同样解析', () => {
    const out = extractCitationsFromMetadata({ citations: [{ n: 1, url: 'https://a.example.com', title: 'A' }] })
    expect(out).toEqual([{ n: 1, url: 'https://a.example.com', title: 'A' }])
  })
})

describe('appendToolCallStart 起表时刻', () => {
  it('缺 startedAtMs 的既有调用（如 REST 先建的在途调用）被重放事件补上', () => {
    const m = msg({ toolCalls: [tool('t1', 'running')], segments: [{ type: 'tool', callId: 't1' }] })
    appendToolCallStart(m, { ...tool('t1', 'running'), startedAtMs: 9_000 })
    expect(m.toolCalls?.[0].startedAtMs).toBe(9_000)
  })

  it('已有起表时刻的调用不被后来事件重置', () => {
    const existing = { ...tool('t1', 'running'), startedAtMs: 9_000 }
    const m = msg({ toolCalls: [existing], segments: [{ type: 'tool', callId: 't1' }] })
    appendToolCallStart(m, { ...tool('t1', 'running'), startedAtMs: 12_000 })
    expect(m.toolCalls?.[0].startedAtMs).toBe(9_000)
  })
})

describe('mapFileChange（历史摘要懒加载）', () => {
  it('保留变更 id 与 contentOmitted，内容字段缺失时保持 undefined', () => {
    const change = mapFileChange({
      id: 88, path: 'src/a.ts', type: 'MODIFIED', linesAdded: 2, linesDeleted: 1,
      diffMode: 'PATCH', patchTruncated: 1, contentOmitted: true,
    })
    expect(change.id).toBe(88)
    expect(change.contentOmitted).toBe(true)
    expect(change.beforeContent).toBeUndefined()
    expect(change.afterContent).toBeUndefined()
    expect(change.patchContent).toBeUndefined()
    expect(change.patchTruncated).toBe(true)
  })

  it('空字符串内容保留为空串，不当作缺失', () => {
    const change = mapFileChange({
      id: 9, path: 'empty.ts', type: 'CREATED', diffMode: 'SNAPSHOT', beforeContent: '', afterContent: '',
    })
    expect(change.beforeContent).toBe('')
    expect(change.afterContent).toBe('')
    expect(change.contentOmitted).toBeUndefined()
  })

  it('历史消息整体映射时把 id 透传给消息上的 fileChanges', () => {
    const { messages } = mapMessagesWithFileChanges([{
      id: 5, sessionId: 1, role: 'ASSISTANT', content: 'ok',
      fileChanges: [{ id: 12, path: 'b.ts', type: 'CREATED', diffMode: 'SNAPSHOT', contentOmitted: true }],
    }])
    expect(messages[0].fileChanges?.[0]).toMatchObject({ id: 12, contentOmitted: true })
  })
})

describe('待答问题（pendingQuestions）消费', () => {
  it('function 形态工具调用读取条目自身 status: running', () => {
    const call = normalizeApiToolCall({
      id: 'call_1',
      status: 'running',
      summary: '向用户提问（等待回复，1 个问题）',
      function: {
        name: 'ask_user_questions',
        arguments: '{"questions":[{"id":"q1"}],"metadata":{"source":"test"}}',
      },
    })
    expect(call.status).toBe('running')
    expect(call.summary).toContain('向用户提问')
    expect(call.input).toEqual({ questions: [{ id: 'q1' }], metadata: { source: 'test' } })
  })

  it('extractPendingQuestionsFromApiMessages 兼容库中标注行与合成行，并按 requestId 去重', () => {
    const stored = {
      id: 10,
      role: 'ASSISTANT',
      content: null,
      toolCalls: JSON.stringify([{
        id: 'call:1',
        status: 'running',
        function: { name: 'ask_user_questions', arguments: '{"questions":[{"id":"q1"}],"metadata":{"source":"test"}}' },
      }]),
    }
    const synthetic = {
      id: 'pending-ask-call:1',
      role: 'ASSISTANT',
      content: null,
      toolCalls: JSON.stringify([{
        id: 'call:1',
        name: 'ask_user_questions',
        input: { questions: [{ id: 'q1' }] },
        status: 'running',
      }]),
    }
    const done = {
      id: 11,
      role: 'ASSISTANT',
      content: null,
      toolCalls: JSON.stringify([{ id: 'call:done', name: 'ask_user_questions', input: { questions: [] }, status: 'success' }]),
    }
    const pending = extractPendingQuestionsFromApiMessages([stored, synthetic, done] as Array<Record<string, unknown>>)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      requestId: 'call:1',
      questions: [{ id: 'q1' }],
      metadata: { source: 'test' },
    })
  })

  it('mapApiMessagesToChat 跳过 pending-ask-* 伪消息并隐藏等待态 ask 工具卡', () => {
    const chat = mapApiMessagesToChat([
      {
        id: 'pending-ask-q1',
        role: 'ASSISTANT',
        content: null,
        toolCalls: JSON.stringify([{ id: 'q1', name: 'ask_user_questions', input: { questions: [] }, status: 'running' }]),
      },
      {
        id: 12,
        role: 'ASSISTANT',
        content: '',
        toolCalls: JSON.stringify([
          { id: 'ask-1', name: 'ask_user_questions', input: { questions: [{ id: 'q1' }] }, status: 'running' },
          { id: 'sh-1', name: 'shell', input: { command: 'ls' }, status: 'running' },
        ]),
      },
    ])
    expect(chat).toHaveLength(1)
    expect(chat[0].id).not.toBe('pending-ask-q1')
    expect(chat[0].toolCalls?.map((c) => c.id)).toEqual(['sh-1'])
    expect(extractPendingQuestionsFromApiMessages([{
      id: 12,
      role: 'ASSISTANT',
      toolCalls: serializeToolCalls([{ id: 'ask-1', name: 'ask_user_questions', input: { questions: [{ id: 'q1' }] }, status: 'running' }]),
    }])).toHaveLength(1)
  })
})

describe('extractApprovalMarkFromMetadata', () => {
  it('accepts yolo and existing modes, rejects unknown modes', () => {
    expect(extractApprovalMarkFromMetadata(JSON.stringify({
      approvalMark: { mode: 'yolo', approved: true, reason: '执行端自动放行（--yolo）' },
    }))).toEqual({ mode: 'yolo', approved: true, reason: '执行端自动放行（--yolo）' })
    expect(extractApprovalMarkFromMetadata(JSON.stringify({
      approvalMark: { mode: 'rule', approved: true, reason: 'r', ruleId: 5 },
    }))).toEqual({ mode: 'rule', approved: true, reason: 'r', ruleId: 5 })
    expect(extractApprovalMarkFromMetadata(JSON.stringify({
      approvalMark: { mode: 'bogus', approved: true, reason: 'x' },
    }))).toBeUndefined()
    expect(extractApprovalMarkFromMetadata(JSON.stringify({
      approvalMark: { mode: 'yolo', approved: 'yes', reason: 'x' },
    }))).toBeUndefined()
  })
})

function serializeToolCalls(list: unknown[]): string {
  return JSON.stringify(list)
}
