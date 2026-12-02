import { describe, expect, it } from 'vitest'
import { shouldShowRunIndicator } from './runIndicator'
import type { ChatMessage } from '../../types/chat'

function msg(id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, content: '', createdAt: '2026-12-02T10:00:00', ...extra }
}

const assistant = msg('a', 'assistant')
const user = msg('u', 'user', { content: '继续' })
const runningTool = msg('a', 'assistant', {
  toolCalls: [{ id: 't', name: 'shell', input: {}, status: 'running', isExpanded: false, argsStreaming: false }],
})

describe('shouldShowRunIndicator', () => {
  it('未在执行时不画', () => {
    expect(shouldShowRunIndicator({
      running: false,
      streaming: true,
      messages: [assistant],
    })).toBe(false)
  })

  it('流式输出且最后一条是助手消息时画在底部（不再另画气泡内的点）', () => {
    expect(shouldShowRunIndicator({
      running: true,
      streaming: true,
      messages: [user, assistant],
    })).toBe(true)
    expect(shouldShowRunIndicator({
      running: true,
      streaming: true,
      messages: [user, runningTool],
      blockIdleIndicator: true,
    })).toBe(true)
  })

  it('流式输出但最后一条不是助手消息时不画', () => {
    expect(shouldShowRunIndicator({ running: true, streaming: true, messages: [] })).toBe(false)
    expect(shouldShowRunIndicator({ running: true, streaming: true, messages: [user] })).toBe(false)
  })

  it('工具间隙：没有正在跑的工具时画，工具自己有状态时不画', () => {
    expect(shouldShowRunIndicator({
      running: true,
      streaming: false,
      messages: [user, assistant],
    })).toBe(true)
    expect(shouldShowRunIndicator({
      running: true,
      streaming: false,
      messages: [user, runningTool],
    })).toBe(false)
    expect(shouldShowRunIndicator({ running: true, streaming: false, messages: [] })).toBe(true)
    expect(shouldShowRunIndicator({ running: true, streaming: false, messages: [user] })).toBe(true)
  })

  it('拉历史或初始化工作区时只挡住间隙三点，不挡住流式三点', () => {
    expect(shouldShowRunIndicator({
      running: true,
      streaming: false,
      messages: [assistant],
      blockIdleIndicator: true,
    })).toBe(false)
    expect(shouldShowRunIndicator({
      running: true,
      streaming: true,
      messages: [assistant],
      blockIdleIndicator: true,
    })).toBe(true)
  })
})
