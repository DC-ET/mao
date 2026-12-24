import { describe, expect, it } from 'vitest'
import { isMainBusy, isPersistedMessageId, isReplyLive } from './sessionRunState'

const running = { mainState: 'RUNNING' as const }
const idle = { mainState: 'IDLE' as const }

describe('isMainBusy', () => {
  it('有快照时只看执行权，终态相位不能提前解锁', () => {
    expect(isMainBusy({ dispatch: running, phase: 'COMPLETED', sending: false })).toBe(true)
    expect(isMainBusy({ dispatch: idle, phase: 'RUNNING', sending: true })).toBe(false)
  })

  it('没有快照时用 sending 或活动相位兜底', () => {
    expect(isMainBusy({ sending: true, phase: 'COMPLETED' })).toBe(true)
    expect(isMainBusy({ phase: 'WAITING_APPROVAL' })).toBe(true)
    expect(isMainBusy({ phase: 'CANCELLING' })).toBe(true)
    expect(isMainBusy({ phase: 'COMPLETED' })).toBe(false)
    expect(isMainBusy({})).toBe(false)
  })
})

describe('isReplyLive', () => {
  it('历史助手回复与用户消息都已落定', () => {
    expect(isReplyLive({ role: 'user', isLast: true, streaming: true })).toBe(false)
    expect(isReplyLive({ role: 'assistant', isLast: false, streaming: true, messageId: 'msg_1_assistant' })).toBe(false)
  })

  it('最后一条还在流、在思考、工具未结束或仍是临时气泡时算生成中', () => {
    expect(isReplyLive({ role: 'assistant', isLast: true, streaming: true, messageId: '12' })).toBe(true)
    expect(isReplyLive({ role: 'assistant', isLast: true, thinking: true, messageId: '12' })).toBe(true)
    expect(isReplyLive({ role: 'assistant', isLast: true, hasRunningTool: true, messageId: '12' })).toBe(true)
    expect(isReplyLive({ role: 'assistant', isLast: true, messageId: 'msg_9_assistant' })).toBe(true)
  })

  it('最后一条已落库且没有生成信号时，即使主执行还在收尾也算落定', () => {
    expect(isReplyLive({ role: 'assistant', isLast: true, messageId: '12' })).toBe(false)
    expect(isPersistedMessageId('12')).toBe(true)
    expect(isPersistedMessageId('msg_12_assistant')).toBe(false)
  })
})
