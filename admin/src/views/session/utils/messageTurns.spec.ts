import { describe, expect, it } from 'vitest'
import type { ChatMessage } from '../types/chat'
import { buildMessageTurns } from './messageTurns'

function message(id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, content: '', createdAt: '2026-12-21T16:49:00', ...extra }
}

function completion(id: string): ChatMessage {
  return message(id, 'assistant', {
    content: '后台子代理（worker）已完成：监控结束',
    metadata: { backgroundSubagentCompletion: { status: 'COMPLETED', childSessionId: 4499 } }
  })
}

function triggerReply(id: string, names: string[]): ChatMessage {
  return message(id, 'assistant', {
    content: '已检查后台监控结果',
    metadata: {
      triggerSource: {
        type: 'subagent_result_wakeup',
        runId: `run-${id}`,
        subagents: names.map((name) => ({ name, outcome: 'COMPLETED' }))
      }
    }
  })
}

describe('buildMessageTurns', () => {
  it('keeps normal user turns unchanged', () => {
    const turns = buildMessageTurns([
      message('u1', 'user', { content: '问题一' }),
      message('a1', 'assistant', { content: '回答一' }),
      message('u2', 'user', { content: '问题二' }),
      message('a2', 'assistant', { content: '回答二' })
    ])

    expect(turns.map((turn) => turn.user?.id)).toEqual(['u1', 'u2'])
    expect(turns.map((turn) => turn.assistants.map((item) => item.id))).toEqual([['a1'], ['a2']])
    expect(turns.every((turn) => turn.triggerLabel == null)).toBe(true)
  })

  it('splits each subagent-result wake after the last user turn instead of folding into one execution', () => {
    const turns = buildMessageTurns([
      message('u1', 'user', { content: '为什么删除这么慢' }),
      message('a1', 'assistant', { content: '目前删除任务正常' }),
      completion('c1'),
      message('t1', 'assistant', { content: '正在读取任务状态' }),
      triggerReply('r1', ['监控归档任务#560']),
      completion('c2'),
      message('t2', 'assistant', { content: '正在读取下一个任务状态' }),
      triggerReply('r2', ['监控归档任务#563'])
    ])

    expect(turns).toHaveLength(3)
    expect(turns[0].user?.id).toBe('u1')
    expect(turns[0].assistants.map((item) => item.id)).toEqual(['a1'])
    expect(turns[1].user).toBeNull()
    expect(turns[1].assistants.map((item) => item.id)).toEqual(['c1', 't1', 'r1'])
    expect(turns[1].triggerLabel).toBe('子代理「监控归档任务#560」结果回传触发')
    expect(turns[2].user).toBeNull()
    expect(turns[2].assistants.map((item) => item.id)).toEqual(['c2', 't2', 'r2'])
    expect(turns[2].triggerLabel).toBe('子代理「监控归档任务#563」结果回传触发')
  })

  it('keeps adjacent completion notices in one triggered turn before execution output', () => {
    const turns = buildMessageTurns([
      message('u1', 'user', { content: '继续' }),
      message('a1', 'assistant', { content: '已安排' }),
      completion('c1'),
      completion('c2'),
      triggerReply('r1', ['任务A', '任务B'])
    ])

    expect(turns).toHaveLength(2)
    expect(turns[1].assistants.map((item) => item.id)).toEqual(['c1', 'c2', 'r1'])
    expect(turns[1].triggerLabel).toBe('子代理「任务A」「任务B」结果回传触发')
  })
})
