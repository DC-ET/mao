import { describe, expect, it } from 'vitest'
import type { SessionDispatchSnapshot } from '@mao/contracts'
import { shouldRefetchMessagesAfterTurn } from './sessionDispatch'

function snapshot(patch: Partial<SessionDispatchSnapshot>): SessionDispatchSnapshot {
  return {
    sessionId: 1,
    revision: 1,
    mainState: 'IDLE',
    activeChildren: 0,
    unhandledResults: 0,
    queuePausedReason: null,
    queuedCount: 0,
    canSendNow: true,
    canStopTask: false,
    ...patch,
  }
}

describe('shouldRefetchMessagesAfterTurn', () => {
  it('队列为空时重拉，把流式单气泡换成可折叠历史', () => {
    expect(shouldRefetchMessagesAfterTurn(0, null)).toBe(true)
    expect(shouldRefetchMessagesAfterTurn(0, snapshot({ mainState: 'RUNNING' }))).toBe(true)
  })

  it('子代理还在跑、队列被暂停时也重拉，不等子代理结束才折叠', () => {
    expect(shouldRefetchMessagesAfterTurn(1, snapshot({
      activeChildren: 2,
      queuePausedReason: 'CHILDREN_ACTIVE',
      canSendNow: true,
      canStopTask: true,
    }))).toBe(true)
    expect(shouldRefetchMessagesAfterTurn(1, snapshot({
      unhandledResults: 1,
      queuePausedReason: 'RESULTS_PENDING',
    }))).toBe(true)
  })

  it('队列即将自动消费时不重拉，避免和刚写入的用户消息竞态', () => {
    expect(shouldRefetchMessagesAfterTurn(1, snapshot({ queuePausedReason: null }))).toBe(false)
    expect(shouldRefetchMessagesAfterTurn(1, snapshot({ mainState: 'RUNNING', queuePausedReason: 'CHILDREN_ACTIVE' }))).toBe(false)
    expect(shouldRefetchMessagesAfterTurn(1, null)).toBe(false)
  })
})
