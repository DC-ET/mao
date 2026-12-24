import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const el = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  confirm: vi.fn(),
}))

const ws = vi.hoisted(() => {
  // 与 useStreamWS 的 MessageSavedCallback 同签名：(sessionId, messageId, saved)
  const callbacks = new Map<string, (sessionId: string, messageId: string | null, saved: boolean) => void>()
  let seq = 0
  return {
    callbacks,
    reset() {
      callbacks.clear()
      seq = 0
    },
    onMessageSaved: vi.fn((callback: (sessionId: string, messageId: string | null, saved: boolean) => void) => {
      const id = `cb-${++seq}`
      callbacks.set(id, callback)
      return id
    }),
    offMessageSaved: vi.fn((id: string) => {
      callbacks.delete(id)
    }),
    pendingCallbacks: new Map<string, unknown>(),
    clearActiveExecution: vi.fn(),
    insertMessage: vi.fn(async () => true),
    deleteQueueMessage: vi.fn(async () => true),
    reorderQueueMessage: vi.fn(async () => true),
    connect: vi.fn(async () => {}),
    subscribe: vi.fn(async () => true),
    sendEditMessage: vi.fn(async () => true),
  }
})

vi.mock('element-plus', () => ({
  ElMessage: { error: el.error, warning: el.warning },
  ElMessageBox: { confirm: el.confirm },
}))
vi.mock('./useStreamWS', () => ({ useStreamWS: () => ws }))
vi.mock('../api', () => ({ api: { get: vi.fn(async () => ({ data: [] })) } }))

import { createPinia, setActivePinia } from 'pinia'
import { useSessionStore } from '../stores/session'
import {
  awaitExecutionSettled,
  SupersededWaitError,
  finalizeCancelledSession,
  guardUploadsBeforeSend,
  waitForMessageSaved,
  canEditUserMessage,
  editAndResendMessage,
  type EditAndResendParams,
} from './chatSessionActions'
import type { ChatMessage } from '../types/chat'
import { useChatQueue } from './useChatQueue'

/** 取出当前注册的 user_message_saved 回调（每次只发一条） */
function savedCallback(): (sessionId: string, messageId: string | null, saved: boolean) => void {
  const cb = [...ws.callbacks.values()][0]
  expect(cb, '未注册 user_message_saved 监听').toBeTypeOf('function')
  return cb!
}

describe('guardUploadsBeforeSend（主会话 / 边路共用的上传防线）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    el.confirm.mockResolvedValue('confirm')
  })

  it('附件全部失败：阻断并提示', async () => {
    const ok = await guardUploadsBeforeSend({
      imageCount: 1, imageUrls: [], fileCount: 1, uploadedFileCount: 0, resolvedText: '你好',
    })
    expect(ok).toBe(false)
    expect(el.error).toHaveBeenCalledWith('附件全部上传失败，已取消发送')
  })

  it('部分失败且用户取消：阻断，不再提示错误', async () => {
    el.confirm.mockRejectedValueOnce(new Error('cancel'))
    const ok = await guardUploadsBeforeSend({
      imageCount: 2, imageUrls: ['a.png'], fileCount: 0, uploadedFileCount: 0, resolvedText: '你好',
    })
    expect(ok).toBe(false)
    expect(el.confirm).toHaveBeenCalledTimes(1)
    expect(el.error).not.toHaveBeenCalled()
  })

  it('部分失败但用户确认：继续发送', async () => {
    const ok = await guardUploadsBeforeSend({
      imageCount: 2, imageUrls: ['a.png'], fileCount: 0, uploadedFileCount: 0, resolvedText: '你好',
    })
    expect(ok).toBe(true)
  })

  it('内容为空且没有图片：阻断并提示', async () => {
    const ok = await guardUploadsBeforeSend({
      imageCount: 0, imageUrls: [], fileCount: 0, uploadedFileCount: 0, resolvedText: '   ',
    })
    expect(ok).toBe(false)
    expect(el.warning).toHaveBeenCalledWith('消息内容为空，已取消发送')
  })

  it('全部成功：放行', async () => {
    const ok = await guardUploadsBeforeSend({
      imageCount: 1, imageUrls: ['a.png'], fileCount: 1, uploadedFileCount: 1, resolvedText: '',
    })
    expect(ok).toBe(true)
    expect(el.confirm).not.toHaveBeenCalled()
  })

  it('failureLabel=拷贝（LOCAL 附件）：文案随动作切换', async () => {
    const ok = await guardUploadsBeforeSend({
      imageCount: 0, imageUrls: [], fileCount: 1, uploadedFileCount: 0, resolvedText: '你好',
      failureLabel: '拷贝',
    })
    expect(ok).toBe(false)
    expect(el.error).toHaveBeenCalledWith('附件全部拷贝失败，已取消发送')
  })

  it('failureLabel=拷贝（LOCAL 附件）：部分失败二次确认文案同步切换', async () => {
    const ok = await guardUploadsBeforeSend({
      imageCount: 1, imageUrls: ['a.png'], fileCount: 2, uploadedFileCount: 1, resolvedText: '你好',
      failureLabel: '拷贝',
    })
    expect(ok).toBe(true)
    expect(el.confirm).toHaveBeenCalledWith(
      '1 个附件拷贝失败，仍要发送其余内容吗？',
      '部分附件处理失败',
      expect.objectContaining({ confirmButtonText: '仍然发送' })
    )
  })
})

describe('waitForMessageSaved（发送后等待落库确认）', () => {
  beforeEach(() => {
    ws.reset()
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('收到本会话确认后返回 true，并解绑监听', async () => {
    const pending = waitForMessageSaved('12')
    savedCallback()('12', '55', true)
    await expect(pending).resolves.toBe(true)
    expect(ws.offMessageSaved).toHaveBeenCalledWith('cb-1')
    expect(ws.callbacks.size).toBe(0)
  })

  it('服务端落库前拒绝（saved=false）立即返回 false，不等超时', async () => {
    const pending = waitForMessageSaved('12', { timeoutMs: 60_000 })
    // 本地执行端未连接等拒绝只回 error 帧：useStreamWS.failMessageSaved 以 saved=false 结算
    savedCallback()('12', null, false)
    await expect(pending).resolves.toBe(false)
    expect(ws.callbacks.size).toBe(0)
  })

  it('别的会话的拒绝不算数：不提前结算，仍走超时', async () => {
    vi.useFakeTimers()
    const pending = waitForMessageSaved('12', { timeoutMs: 100 })
    // failMessageSaved 会调用全部回调，匹配判定在回调内：别的会话不得提前失败
    savedCallback()('99', null, false)
    let settled = false
    void pending.then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(50)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(50)
    await expect(pending).resolves.toBe(false)
  })

  it('别的会话的确认不算数', async () => {
    vi.useFakeTimers()
    const pending = waitForMessageSaved('12', { timeoutMs: 100 })
    savedCallback()('99', '77', true)
    await vi.advanceTimersByTimeAsync(100)
    await expect(pending).resolves.toBe(false)
  })

  it('支持 getter：边路首发在等待期间回填会话 id 仍能匹配', async () => {
    let expected: string | null = null
    const pending = waitForMessageSaved(() => expected)
    expected = '31'
    savedCallback()('31', '88', true)
    await expect(pending).resolves.toBe(true)
  })

  it('注册前就已 abort：立即返回 false，不注册监听', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(waitForMessageSaved('12', { signal: controller.signal })).resolves.toBe(false)
    expect(ws.callbacks.size).toBe(0)
  })

  it('abort 后立即返回 false 并解绑（面板卸载 / 创建被拒）', async () => {
    const controller = new AbortController()
    const pending = waitForMessageSaved('12', { signal: controller.signal })
    const cb = savedCallback()
    controller.abort()
    await expect(pending).resolves.toBe(false)
    expect(ws.callbacks.size).toBe(0)
    // 解绑后再收到确认不应重复 resolve
    cb('12', '55', true)
    expect(ws.callbacks.size).toBe(0)
  })
})

describe('finalizeCancelledSession / awaitExecutionSettled', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    ws.reset()
    vi.clearAllMocks()
  })

  it('先标记中断再置终态，并唤醒等待收敛的调用方', async () => {
    const store = useSessionStore()
    const order: string[] = []
    vi.spyOn(store, 'finishInterruptedStreamingMessage').mockImplementation(() => { order.push('interrupted') })
    vi.spyOn(store, 'updateSessionPhase').mockImplementation(() => { order.push('phase') })

    const waiting = awaitExecutionSettled('30')
    finalizeCancelledSession('30')

    await expect(waiting).resolves.toBeUndefined()
    // 顺序敏感：REST 覆盖前必须先给流式气泡打上中断标记，否则唯一副本会被删掉
    expect(order).toEqual(['interrupted', 'phase'])
    expect(ws.pendingCallbacks.has('30')).toBe(false)
  })

  it('同一会话只保留最后一个等待者，旧等待者显式失败', async () => {
    const first = awaitExecutionSettled('30')
    const second = awaitExecutionSettled('30')
    await expect(first).rejects.toBeInstanceOf(SupersededWaitError)

    finalizeCancelledSession('30')
    await expect(second).resolves.toBeUndefined()
  })
})

describe('useChatQueue', () => {
  const input = {
    hasDraft: vi.fn(() => false),
    restoreContent: vi.fn(),
    focusInput: vi.fn(),
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('没有会话时全部短路：不请求、不报错', async () => {
    const { api } = await import('../api')
    const queue = useChatQueue(() => null)
    await queue.fetchQueue()
    await expect(queue.insertQueueMessage('q1')).resolves.toBeUndefined()
    await expect(queue.reorderQueueMessage('q1', 0)).resolves.toBeUndefined()
    await expect(queue.deleteQueueMessage('q1')).resolves.toBe(false)
    expect(vi.mocked(api.get)).not.toHaveBeenCalled()
  })

  it('撤回编辑：删除成功才回填输入框', async () => {
    const queue = useChatQueue(() => '30', () => input)
    await queue.handleQueueEdit({ id: 'q1', content: '原文', images: [] } as never)
    // 第三个参数是回复引用：队列撤回传空数组，避免和正文里的引用块叠两份（0.0.363 起）
    expect(input.restoreContent).toHaveBeenCalledWith('原文', [], [])
    expect(input.focusInput).toHaveBeenCalled()
  })

  it('没有输入框时不删队列项（避免内容静默丢失）', async () => {
    const queue = useChatQueue(() => '30', () => null)
    await queue.handleQueueEdit({ id: 'q1', content: '原文', images: [] } as never)
    expect(ws.deleteQueueMessage).not.toHaveBeenCalled()
  })

  it('删除队列项失败时不回填输入框', async () => {
    vi.mocked(ws.deleteQueueMessage).mockResolvedValueOnce(false)
    const queue = useChatQueue(() => '30', () => input)
    await queue.handleQueueEdit({ id: 'q1', content: '原文', images: [] } as never)
    expect(input.restoreContent).not.toHaveBeenCalled()
  })
})

describe('canEditUserMessage（主会话 / 边路共用的编辑判据）', () => {
  const user = (id: string): ChatMessage => ({ id, role: 'user', content: id, createdAt: '2026-12-18 10:00:00' })
  const assistant = (id: string): ChatMessage => ({ id, role: 'assistant', content: id, createdAt: '2026-12-18 10:00:01' })

  it('最后一条用户消息可编辑（即使它后面已有助手回复）', () => {
    const msgs = [user('u1'), assistant('a1'), user('u2'), assistant('a2')]
    expect(canEditUserMessage(msgs, msgs[2], false)).toBe(true)
  })

  it('非最后一条用户消息不可编辑', () => {
    const msgs = [user('u1'), assistant('a1'), user('u2')]
    expect(canEditUserMessage(msgs, msgs[0], false)).toBe(false)
  })

  it('助手消息不可编辑', () => {
    const msgs = [user('u1'), assistant('a1')]
    expect(canEditUserMessage(msgs, msgs[1], false)).toBe(false)
  })

  it('会话执行中一律不可编辑', () => {
    const msgs = [user('u1'), assistant('a1')]
    expect(canEditUserMessage(msgs, msgs[0], true)).toBe(false)
  })

  it('共享会话只能编辑自己发出的最后一条用户消息', () => {
    const mine: ChatMessage = { id: 'u2', role: 'user', content: 'mine', createdAt: '2026-12-18 10:00:02', sender: { id: 7, displayName: '我', avatarUrl: null } }
    const theirs: ChatMessage = { id: 'u3', role: 'user', content: 'theirs', createdAt: '2026-12-18 10:00:03', sender: { id: 8, displayName: '他', avatarUrl: null } }
    expect(canEditUserMessage([mine], mine, false, { currentUserId: 7, isShared: true, sessionCreatorId: 1 })).toBe(true)
    expect(canEditUserMessage([theirs], theirs, false, { currentUserId: 7, isShared: true, sessionCreatorId: 1 })).toBe(false)
  })
})

describe('editAndResendMessage（主会话 / 边路共用的编辑重发动作）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    ws.pendingCallbacks.clear()
    ws.connect.mockResolvedValue(undefined)
    ws.subscribe.mockResolvedValue(true)
    ws.sendEditMessage.mockResolvedValue(true)
  })

  function seedEditable(): ReturnType<typeof useSessionStore> {
    const store = useSessionStore()
    store.setMessages('11', [
      { id: '100', role: 'user', content: '旧问题', createdAt: '2026-12-18 10:00:00' },
      { id: '201', role: 'assistant', content: '旧回复', createdAt: '2026-12-18 10:00:05' },
    ])
    return store
  }

  function baseParams(overrides: Partial<EditAndResendParams> = {}) {
    const setRunning = vi.fn()
    const onSettled = vi.fn(async () => {})
    const onRollback = vi.fn()
    const params: EditAndResendParams = {
      sessionId: '11',
      messageId: '100',
      newContent: '新问题',
      executionMode: 'CLOUD',
      workspace: '',
      isElectron: false,
      subscribeOwner: 'side:11',
      isRunning: () => false,
      setRunning,
      isStillCurrent: () => true,
      onSettled,
      onRollback,
      ...overrides,
    }
    return { params, setRunning, onSettled, onRollback }
  }

  it('乐观截断改写并注册流式占位，终态到达后复位忙碌态并收尾', async () => {
    const store = seedEditable()
    const { params, setRunning, onSettled } = baseParams()
    const pending = editAndResendMessage(params)
    await vi.waitFor(() => expect(ws.sendEditMessage).toHaveBeenCalled())

    // 乐观更新：旧回复被截断、问题内容已改写、尾部追加流式占位气泡
    const during = store.getMessages('11')
    expect(during.map(m => m.role)).toEqual(['user', 'assistant'])
    expect(during[0].content).toBe('新问题')
    expect(during[1].content).toBe('')
    expect(ws.subscribe).toHaveBeenCalledWith('11', 'side:11')
    expect(ws.sendEditMessage).toHaveBeenCalledWith('11', '新问题', '100', [], undefined, undefined)
    expect(setRunning).toHaveBeenCalledWith(true)

    // 服务端进入终态：唤醒等待者
    await vi.waitFor(() => expect(ws.pendingCallbacks.has('11')).toBe(true))
    ;(ws.pendingCallbacks.get('11') as { resolve?: () => void }).resolve?.()
    await pending
    expect(setRunning).toHaveBeenLastCalledWith(false)
    expect(onSettled).toHaveBeenCalledWith('11')
  })

  it('发送失败：回滚编辑前快照、提示错误并走失败收尾', async () => {
    const store = seedEditable()
    ws.sendEditMessage.mockResolvedValueOnce(false)
    const { params, setRunning, onSettled, onRollback } = baseParams()
    await editAndResendMessage(params)

    expect(store.getMessages('11').map(m => m.content)).toEqual(['旧问题', '旧回复'])
    expect(setRunning).toHaveBeenLastCalledWith(false)
    expect(el.error).toHaveBeenCalledWith('消息发送失败，网络连接不可用，请重试')
    expect(onRollback).toHaveBeenCalledWith('11')
    expect(onSettled).not.toHaveBeenCalled()
  })

  it('非最后一条用户消息：提示并短路，不动消息、不置忙碌', async () => {
    const store = seedEditable()
    const { params, setRunning } = baseParams({ messageId: '201' })
    await editAndResendMessage(params)

    expect(el.warning).toHaveBeenCalledWith('只能编辑最后一条用户消息')
    expect(setRunning).not.toHaveBeenCalled()
    expect(ws.sendEditMessage).not.toHaveBeenCalled()
    expect(store.getMessages('11')).toHaveLength(2)
  })

  it('会话执行中不可编辑', async () => {
    const { params, setRunning } = baseParams({ isRunning: () => true })
    await editAndResendMessage(params)

    expect(el.warning).toHaveBeenCalledWith('会话正在执行中，无法编辑')
    expect(setRunning).not.toHaveBeenCalled()
    expect(ws.sendEditMessage).not.toHaveBeenCalled()
  })

  it('连接后会话被切走：复位忙碌态并退出，不做乐观改写', async () => {
    const store = seedEditable()
    const onAborted = vi.fn()
    const { params, setRunning } = baseParams({ isStillCurrent: () => false, onAborted })
    await editAndResendMessage(params)

    expect(setRunning).toHaveBeenLastCalledWith(false)
    expect(onAborted).toHaveBeenCalled()
    expect(ws.sendEditMessage).not.toHaveBeenCalled()
    expect(store.getMessages('11').map(m => m.content)).toEqual(['旧问题', '旧回复'])
  })
})
