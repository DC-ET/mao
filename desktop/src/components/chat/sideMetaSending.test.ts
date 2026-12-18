import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { shouldSyncSendingFromSideMeta } from './sideMetaSending'

describe('shouldSyncSendingFromSideMeta', () => {
  it('请求期间没有新的本地发送时，按有效相位回写', () => {
    expect(shouldSyncSendingFromSideMeta(1, 1, false, false)).toBe(true)
    expect(shouldSyncSendingFromSideMeta(1, 1, true, true)).toBe(true)
  })

  it('请求期间又开始了发送，快照仍是终态时不把忙碌态清掉', () => {
    expect(shouldSyncSendingFromSideMeta(1, 2, true, false)).toBe(false)
  })

  it('请求期间又开始了发送，但实时相位已是执行中时仍回写', () => {
    expect(shouldSyncSendingFromSideMeta(1, 2, true, true)).toBe(true)
  })

  it('新发送已自行结束，快照仍是执行中时仍回写，把忙碌态补上', () => {
    expect(shouldSyncSendingFromSideMeta(1, 2, false, true)).toBe(true)
  })
})

describe('边路详情补拉与本地发送的接线', () => {
  const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')

  it('补拉回写 sending 走守卫，发送 / 重试 / 编辑重发都会推进代数', () => {
    expect(sidePanel).toContain('shouldSyncSendingFromSideMeta(')
    const metaStart = sidePanel.indexOf('async function loadSideSessionMeta(')
    const metaEnd = sidePanel.indexOf('\n}', metaStart)
    expect(metaStart).toBeGreaterThanOrEqual(0)
    expect(sidePanel.slice(metaStart, metaEnd)).toContain('shouldSyncSendingFromSideMeta(')

    expect(sidePanel).toContain('function claimLocalSideSend()')
    for (const marker of ['async function handleChatSend(', 'async function handleRetryExecution(', 'setRunning: (running) => {']) {
      const start = sidePanel.indexOf(marker)
      expect(start, marker).toBeGreaterThanOrEqual(0)
      const end = sidePanel.indexOf('\n}', start)
      expect(sidePanel.slice(start, end), marker).toContain('claimLocalSideSend()')
    }
  })
})
