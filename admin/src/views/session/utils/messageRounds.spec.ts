import { describe, expect, it } from 'vitest'
import type { ChatMessage, FileChange, ToolCall } from '../types/chat'
import { buildMessageRounds, collectRoundDeliveries, mergeAdjacentToolMessages } from './messageRounds'

function message(id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, content: '', createdAt: '2026-10-23T10:00:00', ...extra }
}

function tool(id: string, extra: Partial<ToolCall> = {}): ToolCall {
  return { id, name: 'read_file', input: {}, status: 'success', isExpanded: false, ...extra }
}

function toolMessage(id: string, calls: ToolCall[], extra: Partial<ChatMessage> = {}): ChatMessage {
  return message(id, 'assistant', {
    toolCalls: calls,
    segments: calls.map(call => ({ type: 'tool', callId: call.id })),
    ...extra
  })
}

function user(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return message(id, 'user', { content: id, ...extra })
}

describe('buildMessageRounds', () => {
  it('groups by user and ignores assistant messages before the first user', () => {
    const rounds = buildMessageRounds([
      message('orphan', 'assistant', { content: 'orphan' }),
      user('u1'),
      message('a1', 'assistant', { content: 'first reply' }),
      user('u2'),
      message('a2', 'assistant', { content: 'second reply' })
    ], false).messageRounds
    expect(rounds.map(round => round.userMessage.id)).toEqual(['u1', 'u2'])
    expect(rounds.map(round => round.finalReply?.id)).toEqual(['a1', 'a2'])
  })

  it('never treats trailing tool-only messages as final reply', () => {
    const messages = [user('u1'), toolMessage('a1', [tool('c1')]), toolMessage('a2', [tool('c2')])]
    const { messageRounds, activeRoundMsgs } = buildMessageRounds(messages, false)
    expect(messageRounds[0].finalReply).toBeNull()
    expect(messageRounds[0].collapsedSteps.map(step => step.id)).toEqual(['a1', 'a2'])
    expect(messageRounds[0].stepCount).toBe(2)
    expect(messageRounds[0].displaySteps.map(step => step.id)).toEqual(['a1'])
    expect(messageRounds[0].displaySteps[0].mergedSourceIds).toEqual(['a2'])
    expect(activeRoundMsgs).toEqual([])
  })

  it('keeps thinking/text/tool messages as final replies and counts only intermediate steps', () => {
    const [round] = buildMessageRounds([
      user('u1'),
      message('thinking', 'assistant', { thinkingContent: 'reasoning' }),
      message('text', 'assistant', { content: 'working' }),
      toolMessage('tools', [tool('c1')]),
      message('reply', 'assistant', { content: 'done' })
    ], false).messageRounds
    expect(round.finalReply?.id).toBe('reply')
    expect(round.stepCount).toBe(3)
  })

  it('merges adjacent tool-only messages and records all absorbed source ids without mutating input', () => {
    const messages = [
      user('u1'),
      toolMessage('a1', [tool('c1')]),
      toolMessage('a2', [tool('c2'), tool('c1')]),
      toolMessage('a3', [tool('c3')]),
      message('reply', 'assistant', { content: 'done' })
    ]
    const [round] = buildMessageRounds(messages, false).messageRounds
    expect(round.displaySteps).toHaveLength(1)
    expect(round.displaySteps[0].toolCalls?.map(call => call.id)).toEqual(['c1', 'c2', 'c3'])
    expect(round.displaySteps[0].mergedSourceIds).toEqual(['a2', 'a3'])
    expect(messages[1].toolCalls).toHaveLength(1)
    expect(messages[1].mergedSourceIds).toBeUndefined()
  })

  it('does not merge across text, thinking, or non-tool-ending segments', () => {
    const messages = [
      toolMessage('a1', [tool('c1')]),
      message('text', 'assistant', { content: 'progress' }),
      toolMessage('a2', [tool('c2')]),
      toolMessage('a3', [tool('c3')], {
        segments: [{ type: 'tool', callId: 'c3' }, { type: 'text', content: 'partial' }],
        content: 'partial'
      }),
      toolMessage('a4', [tool('c4')])
    ]
    expect(mergeAdjacentToolMessages(messages).map(msg => msg.id)).toEqual(['a1', 'text', 'a2', 'a3', 'a4'])
    expect(mergeAdjacentToolMessages([
      toolMessage('a1', [tool('c1')]),
      message('a2', 'assistant', { thinkingContent: 'hmm', toolCalls: [tool('c2')] })
    ]).map(msg => msg.id)).toEqual(['a1', 'a2'])
  })

  it('preserves progress-note anchors as merge boundaries', () => {
    const messages = [
      toolMessage('a1', [tool('c1')]),
      toolMessage('a2', [tool('c2')]),
      toolMessage('a3', [tool('c3')])
    ]
    const merged = mergeAdjacentToolMessages(messages, new Set(['a2']))
    expect(merged.map(msg => msg.id)).toEqual(['a1', 'a2', 'a3'])
    expect(merged.every(msg => !msg.mergedSourceIds?.length)).toBe(true)
  })

  it('splits history and active rounds while executing', () => {
    const messages = [
      user('u1'), message('a1', 'assistant', { content: 'one' }),
      user('u2'), toolMessage('a2', [tool('c2')])
    ]
    const idle = buildMessageRounds(messages, false)
    expect(idle.historyRounds).toHaveLength(2)
    expect(idle.activeRound).toBeNull()
    const active = buildMessageRounds(messages, true)
    expect(active.historyRounds.map(round => round.userMessage.id)).toEqual(['u1'])
    expect(active.activeRound?.userMessage.id).toBe('u2')
    expect(active.activeRoundMsgs.map(msg => msg.id)).toEqual(['a2'])
  })

  it('computes step count and duration from user start to final reply updatedAt', () => {
    const change: FileChange = { path: 'a.ts', type: 'MODIFIED', linesAdded: 2, linesDeleted: 1 }
    const [round] = buildMessageRounds([
      user('u1', { createdAt: '2026-10-23 10:00:00' }),
      toolMessage('a1', [tool('c1')], {
        createdAt: '2026-10-23 10:00:10',
        updatedAt: '2026-10-23 10:01:10',
        fileChanges: [change]
      }),
      message('reply', 'assistant', {
        content: 'done',
        createdAt: '2026-10-23 10:01:20',
        updatedAt: '2026-10-23T10:02:00+08:00'
      })
    ], false).messageRounds
    expect(round.stepCount).toBe(1)
    expect(round.durationText).toBe('2分0秒')
    expect(round.fileChanges).toEqual([change])
  })

  it('returns empty duration for invalid or reversed timestamps and empty rounds', () => {
    expect(buildMessageRounds([], false)).toEqual({
      messageRounds: [], historyRounds: [], activeRound: null, activeRoundMsgs: []
    })
    const [round] = buildMessageRounds([
      user('u1', { createdAt: 'bad' }),
      toolMessage('a1', [tool('c1')], { updatedAt: '2026-10-23T10:00:00Z' })
    ], false).messageRounds
    expect(round.durationText).toBe('')
  })
})

describe('collectRoundDeliveries', () => {
  it('collects url and ref deliveries in call order with fallback filenames', () => {
    const messages = [toolMessage('a1', [
      tool('c1', {
        name: 'send_image',
        result: JSON.stringify({ filename: 'a.png', delivery: { kind: 'image', url: 'https://h/a.png', mime: 'image/png', bytes: 12 } })
      }),
      tool('c2', {
        name: 'send_file',
        result: JSON.stringify({ delivery: { kind: 'file', ref: { type: 'send-file', id: 'snapshot-1' } } })
      }),
      tool('c3', {
        name: 'send_image',
        result: JSON.stringify({ delivery: { kind: 'image', ref: { type: 'workspace', sessionId: 42, path: 'reports/b.png' } } })
      })
    ])]
    expect(collectRoundDeliveries(messages)).toEqual([
      { kind: 'image', url: 'https://h/a.png', mime: 'image/png', bytes: 12, filename: 'a.png' },
      { kind: 'file', ref: { type: 'send-file', id: 'snapshot-1' }, filename: 'attachment' },
      { kind: 'image', ref: { type: 'workspace', sessionId: 42, path: 'reports/b.png' }, filename: 'b.png' }
    ])
  })

  it('skips non-send tools, invalid JSON and incomplete deliveries', () => {
    expect(collectRoundDeliveries([toolMessage('a1', [
      tool('c1', { result: JSON.stringify({ delivery: { url: 'https://h/a' } }) }),
      tool('c2', { name: 'send_image', result: 'not-json' }),
      tool('c3', { name: 'send_file', result: '{}' }),
      tool('c4', { name: 'send_image', result: JSON.stringify({ delivery: { url: 'https://h/a', ref: { type: 'workspace' } } }) }),
      tool('c5', { name: 'send_file', result: JSON.stringify({ delivery: { ref: { type: 'send-file', id: '' } } }) })
    ])])).toEqual([
      { kind: 'image', url: 'https://h/a', filename: 'a' }
    ])
  })
})
