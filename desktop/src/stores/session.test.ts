import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSessionStore } from './session'
import { api } from '../api'
import { hasOwnPendingQuestion } from '../utils/sessionPendingSignals'

vi.mock('../api', () => ({
  api: {
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    post: vi.fn(),
  },
}))

const mockGet = vi.mocked(api.get)
const mockPut = vi.mocked(api.put)
const mockPost = vi.mocked(api.post)
const mockDelete = vi.mocked(api.delete)

function makeSession(id: string, overrides: Record<string, any> = {}): any {
  return {
    id,
    agentId: '1',
    agentName: 'a',
    title: `t${id}`,
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase: 'IDLE',
    createdAt: '2026-08-01T00:00:00',
    updatedAt: '2026-08-01T00:00:00',
    messageCount: 0,
    elapsedMs: 0,
    running: false,
    ...overrides,
  }
}

/** 聚焦接口响应：非已完成区全量 + 已完成区分页（测试默认一页装完）。 */
function focusPayload(active: any[], done: any[] = [], total = done.length): any {
  return { active, done: { items: done, total, offset: 0, limit: 20, hasMore: false } }
}

describe('session store 实体/投影模型', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 重置 mock（含 mockResolvedValueOnce 队列，避免跨测试串扰）
    mockGet.mockReset()
    mockPut.mockReset()
    mockPost.mockReset()
  })

  it('流重置只清空当前临时 assistant，不影响已完成回复', () => {
    const store = useSessionStore()
    store.setMessages('1', [{
      id: 'persisted-1', role: 'assistant', content: '已完成回复', createdAt: '2026-08-01T00:00:00'
    }])

    store.resetStreamingAssistantMessage('1')
    expect(store.getMessages('1')[0].content).toBe('已完成回复')

    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '部分输出')
    store.resetStreamingAssistantMessage('1')
    expect(store.getMessages('1')[0].content).toBe('已完成回复')
    expect(store.getMessages('1').at(-1)?.id).toBe(streaming.id)
    expect(store.getMessages('1').at(-1)?.content).toBe('')
  })

  it('流重置保留已完成工具轮次，只丢掉未完成尾巴', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '安装 nvm', createdAt: '2026-09-08 12:00:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '先检查环境')
    store.appendToolCallStart('1', { tool_call_id: 't1', tool_name: 'shell', arguments: '{"command":"ls"}' })
    store.updateToolCallResult('1', { tool_call_id: 't1', result: '{}', status: 'success', summary: '执行 ls' })
    store.appendDelta('1', '接着安装')
    store.appendThinkingDelta('1', '考虑用 nvm')
    store.appendToolCallStart('1', { tool_call_id: 't2', tool_name: 'shell', arguments: '{"command":"find"}' })

    store.resetStreamingAssistantMessage('1')

    const live = store.getMessages('1').find(m => m.id === streaming.id)
    expect(live?.content).toBe('先检查环境')
    expect(live?.thinkingContent).toBeUndefined()
    expect(live?.toolCalls?.map(tc => tc.id)).toEqual(['t1'])
    expect(live?.toolCalls?.[0].status).toBe('success')
    expect(live?.segments?.map(s => s.type)).toEqual(['text', 'tool'])
  })

  it('addUserMessage 对同一 ID 幂等，远端回显（微信/飞书/其他端）不会重复追加', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: '77', role: 'user', content: '微信消息', createdAt: '2026-09-18 10:00:00' })
    // 飞书路径 messageId 为 null 时前端以临时 ID 兜底，不应与真实 ID 冲突
    store.addUserMessage('1', { id: 'msg_1_user', role: 'user', content: '飞书消息', createdAt: '2026-09-18 10:01:00' })
    store.addUserMessage('1', { id: 'msg_1_user', role: 'user', content: '飞书消息', createdAt: '2026-09-18 10:01:00' })
    const list = store.getMessages('1')
    expect(list).toHaveLength(2)
    expect(list[0].id).toBe('77')
    expect(list[1].id).toBe('msg_1_user')
  })

  it('工具结果缺少对应开始事件时仍使用结果携带的工具名', () => {    const store = useSessionStore()

    store.updateToolCallResult('1', {
      tool_call_id: 'call-read',
      tool_name: 'read_file',
      result: '{"content":"ok"}',
      status: 'success',
    })

    expect(store.getMessages('1').at(-1)?.toolCalls).toEqual([
      expect.objectContaining({ id: 'call-read', name: 'read_file', status: 'success' }),
    ])
  })

  it('迟到的工具开始事件会纠正旧版结果事件创建的通用占位名', () => {
    const store = useSessionStore()

    store.updateToolCallResult('1', {
      tool_call_id: 'call-read',
      result: '{"content":"ok"}',
      status: 'success',
    })
    store.appendToolCallStart('1', {
      tool_call_id: 'call-read',
      tool_name: 'read_file',
      arguments: '{"path":"README.md"}',
    })

    expect(store.getMessages('1').at(-1)?.toolCalls).toEqual([
      expect.objectContaining({ id: 'call-read', name: 'read_file', input: { path: 'README.md' } }),
    ])
  })

  it('工具调用开始事件打上起表时刻，供执行中耗时走表', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '跑构建', createdAt: '2026-11-06 10:00:00' })

    const before = Date.now()
    store.appendToolCallStart('1', { tool_call_id: 't1', tool_name: 'shell', arguments: '{"command":"ls"}' })
    const after = Date.now()

    const call = store.getMessages('1').at(-1)?.toolCalls?.[0]
    expect(call?.startedAtMs).toBeGreaterThanOrEqual(before)
    expect(call?.startedAtMs).toBeLessThanOrEqual(after)
  })

  it('订阅重放的在途调用按服务端已耗时起表，刷新/重连后不从 0 计', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(1_000_000)
      const store = useSessionStore()
      store.addUserMessage('1', { id: 'u1', role: 'user', content: '跑构建', createdAt: '2026-11-06 10:00:00' })
      // 后端重放在途调用时带 elapsed_ms（服务端已耗时 90s）：基座应回退到 910s 处
      store.appendToolCallStart('1', {
        tool_call_id: 't1', tool_name: 'shell', arguments: '{"command":"ls"}', elapsed_ms: 90_000,
      })

      expect(store.getMessages('1').at(-1)?.toolCalls?.[0].startedAtMs).toBe(910_000)

      // 轨迹 tab 同源：live 工具起表基座一样按服务端已耗时换算
      store.applyLiveToolStart('1', 'exec-1', 't1', 'shell', 90_000)
      expect(store.getLiveTools('1', 'exec-1')[0].startedAt).toBe(910_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('fetchSessions 填充实体与标准投影；unread 以服务端为准（不保留旧本地 false）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1', { unread: true })] }] },
    })

    await store.fetchSessions()

    expect(store.sessions).toHaveLength(1)
    expect(store.getSessionEntity('1')?.unread).toBe(true)
  })

  it('聚焦全量拉取不污染标准投影（分页隔离）', async () => {
    const store = useSessionStore()
    // 标准模式：每组预览 1 条
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 5, hasMore: true, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()
    expect(store.sessions.map(s => s.id)).toEqual(['1'])

    // 聚焦模式：非已完成区 5 条（本项目里全部为活跃/空闲）
    mockGet.mockResolvedValueOnce({
      data: focusPayload([makeSession('1'), makeSession('2'), makeSession('3'), makeSession('4'), makeSession('5')]),
    })
    await store.fetchFocusSessions()

    // 聚焦投影包含全部 5 条（顺序为动态排序结果）
    expect(new Set(store.focusedSessions.map(s => s.id))).toEqual(new Set(['1', '2', '3', '4', '5']))
    // 标准投影保持 1 条（不被聚焦全量污染）
    expect(store.sessions.map(s => s.id)).toEqual(['1'])
  })

  it('聚焦已完成列表按页追加，不整包拉取历史任务', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: {
        active: [makeSession('1', { phase: 'RUNNING', running: true })],
        done: {
          items: [makeSession('2', { phase: 'COMPLETED' }), makeSession('3', { phase: 'COMPLETED' })],
          total: 4, offset: 0, limit: 2, hasMore: true,
        },
      },
    })
    await store.fetchFocusSessions()

    expect(mockGet.mock.calls[0][0]).toBe('/sessions/focus')
    expect(mockGet.mock.calls[0][1]?.params).toEqual({ doneOffset: 0, doneLimit: 20 })
    // 投影 = 非已完成区 + 已完成第一页
    expect(store.focusSessionIds).toEqual(['1', '2', '3'])
    expect(store.focusDoneIds).toEqual(['2', '3'])
    expect(store.focusDoneTotal).toBe(4)
    expect(store.focusDoneHasMore).toBe(true)

    mockGet.mockResolvedValueOnce({
      data: {
        active: [],
        done: {
          items: [makeSession('4', { phase: 'COMPLETED' }), makeSession('5', { phase: 'COMPLETED' })],
          total: 4, offset: 2, limit: 2, hasMore: false,
        },
      },
    })
    const appended = await store.loadMoreFocusDone()

    expect(appended).toBe(true)
    expect(mockGet.mock.calls[1][1]?.params).toEqual({ doneOffset: 2, doneLimit: 20 })
    expect(store.focusDoneIds).toEqual(['2', '3', '4', '5'])
    expect(store.focusSessionIds).toEqual(['1', '2', '3', '4', '5'])
    expect(store.focusDoneHasMore).toBe(false)
  })

  it('列表首屏带回的 dispatch 快照写入调度读源，刷新后后台子代理状态可恢复', async () => {
    const store = useSessionStore()
    const snapshot = {
      sessionId: 2, revision: 7, mainState: 'IDLE' as const, activeChildren: 2, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE' as const, queuedCount: 0, canSendNow: true, canStopTask: true,
    }
    mockGet.mockResolvedValueOnce({
      data: focusPayload(
        [makeSession('1', { phase: 'RUNNING', running: true })],
        [makeSession('2', { phase: 'COMPLETED', dispatch: snapshot })],
      ),
    })
    await store.fetchFocusSessions()

    expect(store.getSessionDispatch('2')).toEqual(snapshot)
    expect((store.getSessionEntity('2') as any)?.dispatch).toBeUndefined()
  })

  it('旧 revision 的列表快照不覆盖已到达的新 WS 调度快照', async () => {
    const store = useSessionStore()
    store.applySessionDispatch('2', {
      sessionId: 2, revision: 8, mainState: 'IDLE', activeChildren: 1, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 0, canSendNow: true, canStopTask: true,
    })
    mockGet.mockResolvedValueOnce({
      data: focusPayload([], [makeSession('2', {
        phase: 'COMPLETED',
        dispatch: {
          sessionId: 2, revision: 7, mainState: 'IDLE', activeChildren: 0, unhandledResults: 0,
          queuePausedReason: null, queuedCount: 0, canSendNow: true, canStopTask: false,
        },
      })]),
    })
    await store.fetchFocusSessions()

    expect(store.getSessionDispatch('2')?.revision).toBe(8)
    expect(store.getSessionDispatch('2')?.activeChildren).toBe(1)
  })

  it('归档已完成任务后分页游标与总数同步（滚到底不漏条）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: {
        active: [],
        done: {
          items: [makeSession('2', { phase: 'COMPLETED' }), makeSession('3', { phase: 'COMPLETED' })],
          total: 3, offset: 0, limit: 2, hasMore: true,
        },
      },
    })
    await store.fetchFocusSessions()
    mockPut.mockResolvedValue({ data: undefined })

    await store.archiveSession('2')

    expect(store.focusDoneIds).toEqual(['3'])
    expect(store.focusDoneTotal).toBe(2)
    expect(store.focusSessionIds).toEqual(['3'])
  })

  it('归档当前打开的会话：实体保留、activeSession 仍存在、标准投影移除', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()
    store.setActiveSession('1')
    mockPut.mockResolvedValueOnce({ data: undefined })

    await store.archiveSession('1')

    expect(store.getSessionEntity('1')?.status).toBe('ARCHIVED')
    expect(store.activeSession?.id).toBe('1') // 实体保留 → activeSession 仍有效
    expect(store.sessions.map(s => s.id)).not.toContain('1')
    expect(store.archivedSessionIds).toContain('1')
  })

  it('归档 API 失败：本地投影不动（不预移除）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()
    store.setActiveSession('1')
    mockPut.mockRejectedValueOnce(new Error('network'))

    await store.archiveSession('1')

    expect(store.getSessionEntity('1')?.status).toBe('ACTIVE')
    expect(store.sessions.map(s => s.id)).toContain('1')
    expect(store.archivedSessionIds).not.toContain('1')
  })

  it('恢复归档：从已归档投影移除并静默刷新标准分组', async () => {
    const store = useSessionStore()
    mockGet
      .mockResolvedValueOnce({ data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 0, hasMore: false, sessions: [] }] } })
      .mockResolvedValueOnce({ data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('9')] }] } })
    await store.fetchSessions()
    // 先归档再恢复
    mockPut.mockResolvedValueOnce({ data: undefined }) // archive
    await store.archiveSession('9')
    expect(store.archivedSessionIds).toContain('9')

    mockPut.mockResolvedValueOnce({ data: undefined }) // unarchive
    mockGet.mockResolvedValueOnce({ data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('9', { status: 'ACTIVE' })] }] } })
    await store.unarchiveSession('9')

    expect(store.archivedSessionIds).not.toContain('9')
    expect(store.getSessionEntity('9')?.status).toBe('ACTIVE')
    // 恢复后静默刷新了标准分组接口（初始 1 次 + 恢复后 1 次）
    expect(mockGet.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('updateSession 只更新实体，不把 ARCHIVED 插回标准投影，深链接才进投影', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()

    // 字段更新（含 status）只写实体，不改变标准投影成员
    store.updateSession('1', { status: 'ARCHIVED' })
    store.updateSession('1', { phase: 'COMPLETED' })
    expect(store.sessions.map(s => s.id)).toEqual(['1'])
    expect(store.getSessionEntity('1')?.phase).toBe('COMPLETED')

    // 不在列表的会话，无 executionMode 时只进实体缓存，不进投影
    store.updateSession('99', { phase: 'RUNNING' })
    expect(store.sessions.map(s => s.id)).not.toContain('99')
    expect(store.getSessionEntity('99')?.phase).toBe('RUNNING')

    // 深链接（带 executionMode）：进入标准投影头部（原有行为）
    store.updateSession('100', { executionMode: 'CLOUD', phase: 'IDLE' })
    expect(store.sessions.map(s => s.id)).toContain('100')
  })

  it('迟到的 REST 快照不覆盖请求期间 WebSocket 更新的 phase', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    const phaseAtRequest = store.getSessionEntity('1')?.phase

    store.updateSessionPhase('1', 'RUNNING')
    store.updateSessionFromSnapshot('1', makeSession('1', { title: '详情已加载', phase: 'IDLE', running: false }), phaseAtRequest)

    expect(store.getSessionEntity('1')?.title).toBe('详情已加载')
    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.running).toBe(true)
  })

  it('REST 请求期间 phase 未变化时正常采用快照状态', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    const phaseAtRequest = store.getSessionEntity('1')?.phase

    store.updateSessionFromSnapshot('1', makeSession('1', { phase: 'RUNNING', running: true }), phaseAtRequest)

    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.running).toBe(true)
  })

  it('点开已在列表中的会话时，详情快照不改写排序时间', () => {
    const store = useSessionStore()
    store.updateSession('2', makeSession('2', {
      updatedAt: '2026-12-07T13:11:00',
      treeLastActivityAt: '2026-12-07T13:11:00',
      phase: 'RUNNING',
      running: true,
    }))
    const phaseAtRequest = store.getSessionEntity('2')?.phase

    store.updateSessionFromSnapshot('2', makeSession('2', {
      title: '详情标题',
      workspace: '/tmp/web',
      updatedAt: '2026-12-07T13:46:00',
      treeLastActivityAt: '2026-12-07T13:46:00',
      createdAt: '2026-12-01T00:00:00',
      phase: 'RUNNING',
      running: true,
    }), phaseAtRequest)

    const entity = store.getSessionEntity('2')
    expect(entity?.treeLastActivityAt).toBe('2026-12-07T13:11:00')
    expect(entity?.updatedAt).toBe('2026-12-07T13:11:00')
    expect(entity?.createdAt).toBe('2026-08-01T00:00:00')
    expect(entity?.title).toBe('详情标题')
    expect(entity?.workspace).toBe('/tmp/web')
    expect(entity?.phase).toBe('RUNNING')
  })

  it('列表行还没有树活跃时间时，点开也不补上，避免按新时间插队', () => {
    const store = useSessionStore()
    store.updateSession('2', makeSession('2', { updatedAt: '2026-12-07T13:11:00' }))

    store.updateSessionFromSnapshot('2', makeSession('2', {
      updatedAt: '2026-12-07T13:46:00',
      treeLastActivityAt: '2026-12-07T13:46:00',
    }), 'IDLE')

    expect(store.getSessionEntity('2')?.treeLastActivityAt).toBeUndefined()
    expect(store.getSessionEntity('2')?.updatedAt).toBe('2026-12-07T13:11:00')
  })

  it('列表里还没有的会话仍采用详情里的排序时间', () => {
    const store = useSessionStore()
    store.updateSessionFromSnapshot('8', makeSession('8', {
      updatedAt: '2026-12-07T13:46:00',
      treeLastActivityAt: '2026-12-07T13:46:00',
    }))
    expect(store.getSessionEntity('8')?.treeLastActivityAt).toBe('2026-12-07T13:46:00')
    expect(store.getSessionEntity('8')?.updatedAt).toBe('2026-12-07T13:46:00')
  })

  it('详情快照会记下上下文水位，预览外会话刷新列表后仍能插回投影', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()

    store.updateSessionFromSnapshot('2696', makeSession('2696', {
      executionMode: 'CLOUD',
      contextTokens: 185052,
    }))
    expect(store.getContextWindow('2696')?.estimated).toBe(185052)
    expect(store.sessions.map(s => s.id)).toContain('2696')

    store.setActiveSession('2696')
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()
    expect(store.sessions.map(s => s.id)).toContain('2696')

    store.setActiveSession(null)
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()
    expect(store.sessions.map(s => s.id)).not.toContain('2696')

    store.ensureSessionInStandardProjection('2696')
    expect(store.sessions.map(s => s.id)).toContain('2696')
  })

  it('fetchSession 重拉已在列表中的会话时不改写排序时间', async () => {
    const store = useSessionStore()
    store.updateSession('2', makeSession('2', {
      updatedAt: '2026-12-07T13:11:00',
      treeLastActivityAt: '2026-12-07T13:11:00',
    }))
    mockGet.mockResolvedValueOnce({
      data: makeSession('2', {
        title: '刷新后的标题',
        updatedAt: '2026-12-07T13:46:00',
        treeLastActivityAt: '2026-12-07T13:46:00',
      }),
    })

    await store.fetchSession('2')

    expect(store.getSessionEntity('2')?.title).toBe('刷新后的标题')
    expect(store.getSessionEntity('2')?.treeLastActivityAt).toBe('2026-12-07T13:11:00')
    expect(store.getSessionEntity('2')?.updatedAt).toBe('2026-12-07T13:11:00')
  })

  // 新建会话首条消息：执行态（session_status RUNNING）常在 loadSession 的 GET 在途时落地，
  // 而快照读于执行启动前（IDLE）。TaskView.currentPhase（右侧「执行中」徽标）曾直接采用
  // data.phase，徽标被打回空态；现改用 updateSessionFromSnapshot 的返回值与实体同源。
  it('新建会话执行中迟到详情快照：返回的最终 phase 供 currentPhase 镜像保持 RUNNING', () => {
    const store = useSessionStore()
    // createSession 的 POST 响应先落地（IDLE），并成为活跃会话
    store.updateSession('7', makeSession('7'))
    store.setActiveSession('7')
    const phaseAtRequest = store.getSessionEntity('7')?.phase

    // WS session_status RUNNING 先于 GET 响应落地
    store.updateSessionPhase('7', 'RUNNING')

    // GET /sessions/7 响应迟到：读于 updatePhase 提交前（IDLE）
    const effectivePhase = store.updateSessionFromSnapshot(
      '7',
      makeSession('7', { phase: 'IDLE', running: false }),
      phaseAtRequest,
    )

    expect(effectivePhase).toBe('RUNNING')
    expect(store.getSessionEntity('7')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('7')?.running).toBe(true)
  })

  it('迟到的列表快照不把实时 RUNNING 打回 IDLE（刷新竞态，侧栏圆点/转圈）', async () => {
    const store = useSessionStore()
    const staleGroups = {
      data: {
        groups: [{
          key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false,
          sessions: [makeSession('1', { phase: 'IDLE', running: false })],
        }],
      },
    }
    // 列表请求在执行启动前发出，响应在 WS RUNNING 之后才落地
    mockGet.mockResolvedValueOnce(staleGroups)
    await store.fetchSessions()
    store.updateSessionPhase('1', 'RUNNING')

    mockGet.mockResolvedValueOnce(staleGroups)
    await store.fetchSessions()

    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.running).toBe(true)
    expect(store.sessions.map(s => s.id)).toEqual(['1'])
  })

  it('聚焦静默重拉的迟到快照同样不打回实时 phase', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: focusPayload([makeSession('1', { phase: 'IDLE', running: false })]) })
    await store.fetchFocusSessions()
    store.updateSessionPhase('1', 'RUNNING')

    mockGet.mockResolvedValueOnce({ data: focusPayload([makeSession('1', { phase: 'IDLE', running: false })]) })
    await store.fetchFocusSessions(true)

    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
  })

  it('无实时 phase 时快照正常落地（守卫不误伤普通刷新）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: {
        groups: [{
          key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false,
          sessions: [makeSession('1', { phase: 'RUNNING', running: true })],
        }],
      },
    })
    await store.fetchSessions()

    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.running).toBe(true)
  })

  it('实时终态优先于读到旧 RUNNING 的快照', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: {
        groups: [{
          key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false,
          sessions: [makeSession('1', { phase: 'RUNNING', running: true })],
        }],
      },
    })
    await store.fetchSessions()
    store.updateSessionPhase('1', 'COMPLETED')

    mockGet.mockResolvedValueOnce({
      data: {
        groups: [{
          key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false,
          sessions: [makeSession('1', { phase: 'RUNNING', running: true })],
        }],
      },
    })
    await store.fetchSessions()

    expect(store.getSessionEntity('1')?.phase).toBe('COMPLETED')
    expect(store.getSessionEntity('1')?.running).toBe(false)
  })

  it('applySnapshotPhase：无实时 phase 时采用快照值', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))

    const effective = store.applySnapshotPhase('1', 'RUNNING')

    expect(effective).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.running).toBe(true)
  })

  it('applySnapshotPhase：WS 已登记实时 phase 时补拉旧值不得回退', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    // 执行启动的 WS 事件先落地（详情补拉请求在途）
    store.updateSessionPhase('1', 'RUNNING')

    // 补拉响应读于 updatePhase 提交前（IDLE）
    const effective = store.applySnapshotPhase('1', 'IDLE')

    expect(effective).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
    expect(store.getSessionEntity('1')?.running).toBe(true)
  })

  it('markTreesRead：成功后清主会话和边路任务未读；失败保持原样', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1', { unread: true, treeUnread: true })] }] },
    })
    await store.fetchSessions()
    store.setSideTasks('1', [{ id: 9, title: '边路', phase: 'COMPLETED', unread: true } as any])

    mockPut.mockRejectedValueOnce(new Error('network'))
    await expect(store.markTreesRead(['1'])).resolves.toBe(false)
    expect(store.getSessionEntity('1')?.unread).toBe(true)
    expect(store.getSideTasks('1')[0]?.unread).toBe(true)

    mockPut.mockResolvedValueOnce({ data: { ids: [1] } })
    await expect(store.markTreesRead(['1'])).resolves.toBe(true)
    expect(mockPut).toHaveBeenLastCalledWith('/sessions/read', { ids: [1] })
    expect(store.getSessionEntity('1')?.unread).toBe(false)
    expect(store.getSessionEntity('1')?.treeUnread).toBe(false)
    expect(store.getSideTasks('1')[0]?.unread).toBe(false)
  })

  it('markAsRead：API 成功后才清本地；失败保留本地未读', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1', { unread: true })] }] },
    })
    await store.fetchSessions()
    expect(store.getSessionEntity('1')?.unread).toBe(true)

    // 失败：本地未读保留
    mockPut.mockRejectedValueOnce(new Error('network'))
    await store.markAsRead('1')
    expect(store.getSessionEntity('1')?.unread).toBe(true)

    // 成功：本地清除
    mockPut.mockResolvedValueOnce({ data: undefined })
    await store.markAsRead('1')
    expect(store.getSessionEntity('1')?.unread).toBe(false)
  })

  it('session_tree_status 更新父任务实体 tree* 信号', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1')] }] },
    })
    await store.fetchSessions()

    store.updateSessionTreeSignals('1', { treePendingApprovalCount: 1, treeFailed: true, treeRunning: true })

    expect(store.getSessionEntity('1')?.treePendingApprovalCount).toBe(1)
    expect(store.getSessionEntity('1')?.treeFailed).toBe(true)
  })

  it('失败后重试进入 RUNNING：清掉上一轮遗留的 treeFailed', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1', { phase: 'FAILED', running: false, treeFailed: true }))

    store.updateSessionPhase('1', 'RUNNING')

    expect(store.getSessionEntity('1')?.treeFailed).toBe(false)
    expect(store.getSessionEntity('1')?.phase).toBe('RUNNING')
  })

  it('非失败态进入 RUNNING 不动 treeFailed（子树失败仍由 tree 信号表达）', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1', { phase: 'RUNNING', running: true, treeFailed: true }))

    store.updateSessionPhase('1', 'RUNNING')

    expect(store.getSessionEntity('1')?.treeFailed).toBe(true)
  })

  it('tree 聚合归零信号清掉主会话实体自身残留的 pendingQuestionCount / pendingApprovalCount', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1', { pendingQuestionCount: 1, pendingApprovalCount: 1 }))

    store.updateSessionTreeSignals('1', { treePendingQuestionCount: 0 })
    expect(store.getSessionEntity('1')?.pendingQuestionCount).toBe(0)
    expect(store.getSessionEntity('1')?.pendingApprovalCount).toBe(1)

    store.updateSessionTreeSignals('1', { treePendingApprovalCount: 0 })
    expect(store.getSessionEntity('1')?.pendingApprovalCount).toBe(0)
  })

  it('tree* 信号更新后 focusedSessions 自动重排（无需手动维护 ID 顺序）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: focusPayload([makeSession('1'), makeSession('2')]) })
    await store.fetchFocusSessions()
    // 两个 IDLE 同时间：id DESC → 2 在前
    expect(store.focusedSessions.map(s => s.id)).toEqual(['2', '1'])

    // 任务 1 的边路失败 → treeFailed=true → 应排到最前
    store.updateSessionTreeSignals('1', { treeFailed: true, treeRunning: false })
    expect(store.focusedSessions.map(s => s.id)).toEqual(['1', '2'])
  })

  it('主会话自身待审批降档：服务端 tree* 快照被实时刷新为 0 后聚焦排序降档', async () => {
    const store = useSessionStore()
    // 快照：任务 1 自身待审批（treePendingApprovalCount=1），任务 2 空闲
    mockGet.mockResolvedValueOnce({ data: focusPayload([makeSession('1', { treePendingApprovalCount: 1 }), makeSession('2')]) })
    await store.fetchFocusSessions()
    expect(store.focusedSessions.map(s => s.id)).toEqual(['1', '2']) // 1 在最高优先级

    // 审批结束：后端 publishForSession 推送 tree* 归零 → 实时刷新快照
    store.updateSessionTreeSignals('1', { treePendingApprovalCount: 0, treeFailed: false, treeRunning: false })
    expect(store.getSessionEntity('1')?.treePendingApprovalCount).toBe(0)
    // 归零后按 id DESC：2 在前（两者同为空闲）
    expect(store.focusedSessions.map(s => s.id)).toEqual(['2', '1'])
  })

  it('updateSession 深链接加载已归档会话不进标准投影（归档回归）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 0, hasMore: false, sessions: [] }] },
    })
    await store.fetchSessions()

    store.updateSession('88', { executionMode: 'CLOUD', status: 'ARCHIVED', phase: 'COMPLETED' })

    // 已归档会话只进实体，不进 ACTIVE 标准投影
    expect(store.sessions.map(s => s.id)).not.toContain('88')
  })

  it('applyFetchedMessages 不把窗口外的入站回显追加到末尾，上翻后首轮只出现一次', () => {
    const store = useSessionStore()
    const rounds = Array.from({ length: 6 }, (_, i) => {
      const createdAt = `2026-12-15 17:0${i}:00`
      return [
        { id: String(10 + 2 * i), role: 'user' as const, content: `问题${i + 1}`, createdAt },
        { id: String(11 + 2 * i), role: 'assistant' as const, content: `回复${i + 1}`, createdAt },
      ]
    })
    store.setMessages('1', rounds.flatMap((round, i) => round.map(m => ({ ...m, id: `msg_${i + 1}_${m.role}` }))))
    const latest = rounds.slice(1).flat()
    store.applyFetchedMessages('1', latest)
    expect(store.getMessages('1').map(m => m.id)).toEqual(latest.map(m => m.id))
    store.prependMessages('1', rounds[0])
    expect(store.getMessages('1').map(m => m.id)).toEqual(rounds.flat().map(m => m.id))
  })

  it('applyFetchedMessages 无交集时按落库 ID 区分旧轮次和新消费的队列消息，不依赖端上时间', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '9', role: 'user', content: '旧消息', createdAt: '2026-12-15 18:00:00' },
      { id: '10', role: 'assistant', content: '旧回复', createdAt: '' },
      { id: '14', role: 'user', content: '队列刚消费', createdAt: '2026-12-15 16:00:00' },
    ])
    store.applyFetchedMessages('1', [
      { id: '12', role: 'user', content: '最近一轮', createdAt: '2026-12-15 17:00:00' },
      { id: '13', role: 'assistant', content: '最近回复', createdAt: '' },
    ])
    expect(store.getMessages('1').map(m => m.id)).toEqual(['12', '13', '14'])
  })

  it('applyFetchedMessages 不按时间误删本端在途提问，也不丢新回显和流式回复', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: 'msg_1_user', role: 'user', content: '旧回显', createdAt: '2026-12-15 16:00:00' },
      { id: 'msg_2_user', role: 'user', content: '新回显', createdAt: '2026-12-15 17:01:00' },
      { id: 'msg_local_user', role: 'user', content: '本端发送', createdAt: '2026-12-15 16:01:00' },
    ])
    const live = store.ensureStreamingAssistantMessage('1')
    store.applyFetchedMessages('1', [
      { id: '12', role: 'user', content: '本页提问', createdAt: '2026-12-15 17:00:00' },
      { id: '13', role: 'assistant', content: '本页回复', createdAt: '2026-12-15 17:02:00' },
    ], { preserveStreamingAssistant: true })
    expect(store.getMessages('1').map(m => m.id)).toEqual(['12', '13', 'msg_2_user', 'msg_local_user', live.id])
  })

  it('applyFetchedMessages 窗口外的中断回复留在原提问下，不挂到最新回复之后', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '9', role: 'user', content: '旧提问', createdAt: '' },
      { id: 'msg_1_assistant', role: 'assistant', content: '半段', createdAt: '', interrupted: true },
    ])
    store.applyFetchedMessages('1', [
      { id: '12', role: 'user', content: '最新提问', createdAt: '' },
    ])
    expect(store.getMessages('1').map(m => m.id)).toEqual(['9', 'msg_1_assistant', '12'])
  })

  it('applyFetchedMessages 保留 REST 尚未返回的队列消费用户消息', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '先做这个', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '做好了', createdAt: '2026-08-13 16:01:00' },
    ])
    store.addUserMessage('1', {
      id: '12',
      role: 'user',
      content: '#{commit_and_push}#',
      createdAt: '2026-08-13 17:00:02',
    })
    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '先做这个', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '做好了', createdAt: '2026-08-13 16:01:00' },
    ])
    const msgs = store.getMessages('1')
    expect(msgs.map(m => m.id)).toEqual(['10', '11', '12'])
    expect(msgs[2].content).toBe('#{commit_and_push}#')
  })

  it('applyFetchedMessages 用落库用户消息替换尚未收到保存确认的乐观消息', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-13 16:01:00' },
    ])
    store.addUserMessage('1', {
      id: 'msg_1755075600000_user',
      role: 'user',
      content: 'deploy_desktop',
      createdAt: '2026-08-13 17:00:00',
    })
    store.ensureStreamingAssistantMessage('1').content = '部署完成'

    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-13 16:01:00' },
      { id: '12', role: 'user', content: 'deploy_desktop', createdAt: '2026-08-13 17:00:00' },
      { id: '13', role: 'assistant', content: '部署完成', createdAt: '2026-08-13 17:01:00' },
    ])

    expect(store.getMessages('1').map(m => m.id)).toEqual(['10', '11', '12', '13'])
    expect(store.getMessages('1').filter(m => m.content === 'deploy_desktop')).toHaveLength(1)
  })

  // user_message_saved 帧丢失/迟到（WS 重连期间只发给当前连接、被陈旧过滤器吞掉）时，
  // 乐观消息的 id 停在 msg_*，之后 fetchMessages 走 REST 兜底。落库文本 part 带图片 URL
  // 注入行而乐观消息是原始正文，不剥离就会判不出同一条 → 同一次发送重复上屏两条。
  it('applyFetchedMessages 在 user_message_saved 丢失后按剥离注入行的正文去重带图消息', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-13 16:01:00' },
    ])
    store.addUserMessage('1', {
      id: 'msg_1755075600000_user',
      role: 'user',
      content: '转成CAD',
      images: ['https://a/b.png'],
      createdAt: '2026-08-13 17:00:00',
    })

    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-13 16:01:00' },
      {
        id: '12', role: 'user',
        content: '转成CAD\n\n[图片 1] https://a/b.png',
        images: ['https://a/b.png'],
        createdAt: '2026-08-13 17:00:00',
      },
    ])

    expect(store.getMessages('1').map(m => m.id)).toEqual(['10', '11', '12'])
    expect(store.getMessages('1').filter(m => m.role === 'user')).toHaveLength(2)
  })

  it('applyFetchedMessages 不因剥离注入行误删不同的用户消息', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
    ])
    store.addUserMessage('1', {
      id: 'msg_1755075600000_user',
      role: 'user',
      content: '转成CAD',
      createdAt: '2026-08-13 17:00:00',
    })

    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '12', role: 'user', content: '转成CAD\n\n[图片 1] https://a/b.png', images: ['https://a/b.png'], createdAt: '2026-08-13 17:00:00' },
    ])

    // 图片不同 → 不是同一条：乐观消息按内容不匹配保留（尾部规则，与 REST 版本并列），
    // 但两者都保留说明没有误判为「同一条」
    expect(store.getMessages('1').map(m => m.id)).toEqual(['10', '12', 'msg_1755075600000_user'])
    expect(store.getMessages('1')).toHaveLength(3)
  })

  it('applyFetchedMessages 不会把其他成员的同文案落库消息当成自己的乐观回显', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-13 16:01:00' },
    ])
    store.addUserMessage('1', {
      id: 'msg_1755075600000_user',
      role: 'user',
      content: 'deploy_desktop',
      createdAt: '2026-08-13 17:00:00',
      senderUserId: 7,
    })

    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '上一轮', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-13 16:01:00' },
      { id: '12', role: 'user', content: 'deploy_desktop', createdAt: '2026-08-13 17:00:00', senderUserId: 8 },
    ])

    const ids = store.getMessages('1').map(m => m.id)
    expect(ids).toContain('msg_1755075600000_user')
    expect(ids).toContain('12')
  })

  it('applyFetchedMessages 用落库消息替换边路任务的乐观用户消息', () => {
    const store = useSessionStore()
    store.setMessages('side-1', [
      { id: '20', role: 'user', content: '上一轮', createdAt: '2026-08-16 10:00:00' },
      { id: '21', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-16 10:01:00' },
    ])
    store.addUserMessage('side-1', {
      id: 'side_user_1786850982000',
      role: 'user',
      content: 'code_review',
      createdAt: '2026-08-16 11:29:42',
    })
    store.ensureStreamingAssistantMessage('side-1').content = '审查完成'

    store.applyFetchedMessages('side-1', [
      { id: '20', role: 'user', content: '上一轮', createdAt: '2026-08-16 10:00:00' },
      { id: '21', role: 'assistant', content: '上一轮回复', createdAt: '2026-08-16 10:01:00' },
      { id: '22', role: 'user', content: 'code_review', createdAt: '2026-08-16 11:29:42' },
      { id: '23', role: 'assistant', content: '审查完成', createdAt: '2026-08-16 11:36:28' },
    ])

    expect(store.getMessages('side-1').map(m => m.id)).toEqual(['20', '21', '22', '23'])
    expect(store.getMessages('side-1').filter(m => m.content === 'code_review')).toHaveLength(1)
  })

  it('applyFetchedMessages 完成后用落库消息替换临时流式助手消息', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '处理任务', createdAt: '2026-08-13 16:00:00' },
    ])
    const streaming = store.ensureStreamingAssistantMessage('1')
    streaming.content = '过程中的文字和最终回复'
    streaming.toolCalls = [{ id: 'call-1', name: 'read_file', status: 'success', isExpanded: false, argsStreaming: false }]

    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '处理任务', createdAt: '2026-08-13 16:00:00' },
      { id: '11', role: 'assistant', content: '过程中的文字', createdAt: '2026-08-13 16:00:01', toolCalls: [{ id: 'call-1', name: 'read_file', status: 'success', isExpanded: false, argsStreaming: false }] },
      { id: '12', role: 'assistant', content: '最终回复', createdAt: '2026-08-13 16:00:02' },
    ])

    expect(store.getMessages('1').map(m => m.id)).toEqual(['10', '11', '12'])
    expect(store.getMessages('1').filter(m => m.content === '最终回复')).toHaveLength(1)
  })

  it('applyFetchedMessages 执行中可保留临时流式助手消息', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '10', role: 'user', content: '处理任务', createdAt: '2026-08-13 16:00:00' },
    ])
    const streaming = store.ensureStreamingAssistantMessage('1')
    streaming.content = '仍在执行'

    store.applyFetchedMessages('1', [
      { id: '10', role: 'user', content: '处理任务', createdAt: '2026-08-13 16:00:00' },
    ], { preserveStreamingAssistant: true })

    expect(store.getMessages('1').map(m => m.id)).toEqual(['10', streaming.id])
  })

  // roundLimit 只回最近 N 轮（hasMore=true 表示还有更早历史）；本地已通过分页
  // 加载过更多轮次时，整体替换会把已加载的更早轮次丢掉，消息区内容塌陷、
  // 滚动位置被浏览器钳制，表现为发送消息后对话区跳到顶部且不再自动跟随。
  it('applyFetchedMessages 保留本地已分页加载、REST 未返回的更早轮次', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '1', role: 'user', content: '第一轮', createdAt: '2026-08-13 10:00:00' },
      { id: '2', role: 'assistant', content: '第一轮回复', createdAt: '2026-08-13 10:01:00' },
      { id: '3', role: 'user', content: '第二轮', createdAt: '2026-08-13 11:00:00' },
      { id: '4', role: 'assistant', content: '第二轮回复', createdAt: '2026-08-13 11:01:00' },
      { id: '5', role: 'user', content: '第三轮', createdAt: '2026-08-13 12:00:00' },
      { id: '6', role: 'assistant', content: '第三轮回复', createdAt: '2026-08-13 12:01:00' },
    ])
    // roundLimit 只回最近两轮（3/4 与 5/6）
    store.applyFetchedMessages('1', [
      { id: '3', role: 'user', content: '第二轮', createdAt: '2026-08-13 11:00:00' },
      { id: '4', role: 'assistant', content: '第二轮回复', createdAt: '2026-08-13 11:01:00' },
      { id: '5', role: 'user', content: '第三轮', createdAt: '2026-08-13 12:00:00' },
      { id: '6', role: 'assistant', content: '第三轮回复', createdAt: '2026-08-13 12:01:00' },
    ])
    // 更早的 1/2 必须仍在缓存里，否则消息区高度塌陷导致滚动跳顶
    expect(store.getMessages('1').map(m => m.id)).toEqual(['1', '2', '3', '4', '5', '6'])
  })

  it('applyFetchedMessages 仅保留断点之前的更早轮次，尾部消息不重复', () => {
    const store = useSessionStore()
    store.setMessages('1', [
      { id: '1', role: 'user', content: '更早一轮', createdAt: '2026-08-13 10:00:00' },
      { id: '2', role: 'assistant', content: '更早一轮回复', createdAt: '2026-08-13 10:01:00' },
      { id: '3', role: 'user', content: '最近一轮', createdAt: '2026-08-13 11:00:00' },
    ])
    // 队列消费写入、REST 尚未返回的用户消息（不在 fetchedIds 中，但位于断点之后）
    store.addUserMessage('1', {
      id: '99',
      role: 'user',
      content: '排队中的消息',
      createdAt: '2026-08-13 12:00:00',
    })

    store.applyFetchedMessages('1', [
      { id: '3', role: 'user', content: '最近一轮', createdAt: '2026-08-13 11:00:00' },
    ])

    const msgs = store.getMessages('1')
    // 断点之前的更早轮次保留；断点之后的排队消息只出现一次
    expect(msgs.map(m => m.id)).toEqual(['1', '2', '3', '99'])
    expect(msgs.filter(m => m.content === '排队中的消息')).toHaveLength(1)
  })

  it('applyFetchedMessages 不按内容误删分页历史里的重复用户指令', () => {
    const store = useSessionStore()
    // 本地已分页加载：更早有一条真实落库的「继续」（id=1，非乐观 ID）
    store.setMessages('1', [
      { id: '1', role: 'user', content: '继续', createdAt: '2026-08-13 10:00:00' },
      { id: '2', role: 'assistant', content: '好的', createdAt: '2026-08-13 10:01:00' },
      { id: '3', role: 'user', content: '做任务', createdAt: '2026-08-13 11:00:00' },
      { id: '4', role: 'assistant', content: '完成', createdAt: '2026-08-13 11:01:00' },
    ])
    // 用户再次发送内容相同的「继续」，REST 回显为 id=5
    store.applyFetchedMessages('1', [
      { id: '3', role: 'user', content: '做任务', createdAt: '2026-08-13 11:00:00' },
      { id: '4', role: 'assistant', content: '完成', createdAt: '2026-08-13 11:01:00' },
      { id: '5', role: 'user', content: '继续', createdAt: '2026-08-13 12:00:00' },
    ])

    // 历史 id=1 必须保留；新回显 id=5 也要在，两条同内容都存在
    expect(store.getMessages('1').map(m => m.id)).toEqual(['1', '2', '3', '4', '5'])
    expect(store.getMessages('1').filter(m => m.content === '继续')).toHaveLength(2)
  })

  it('聚焦模式已加载时新建任务进入聚焦列表', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: focusPayload([makeSession('1')]) })
    await store.fetchFocusSessions()
    expect(store.focusSessionIds).toEqual(['1'])

    mockPost.mockResolvedValueOnce({ data: makeSession('2') })
    await store.createSession('1', 'CLOUD')

    expect(store.standardSessionIds).toContain('2')
    expect(store.focusSessionIds).toContain('2')
    expect(store.focusedSessions.map(s => String(s.id))).toContain('2')
  })

  it('聚焦列表未加载时新建任务不写入聚焦投影', async () => {
    const store = useSessionStore()
    mockPost.mockResolvedValueOnce({ data: makeSession('2') })
    await store.createSession('1', 'CLOUD')

    expect(store.standardSessionIds).toContain('2')
    expect(store.focusSessionIds).toEqual([])
  })

  it('reset 清除持久化的最后查看会话，避免换号冷启动恢复他人会话', () => {
    // vitest environment=node 无 localStorage，polyfill 供 persist/forget 路径使用
    const storage = new Map<string, string>()
    globalThis.localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v) },
      removeItem: (k: string) => { storage.delete(k) },
      clear: () => { storage.clear() },
      key: () => null,
      get length() { return storage.size },
    } as Storage

    const store = useSessionStore()
    store.setActiveSession('42')
    expect(store.getLastSessionId()).toBe('42')

    store.reset()
    expect(store.getLastSessionId()).toBeNull()
  })

  it('loadMoreInGroup 的 offset 不把深链注入的会话计入服务端已返回条数', async () => {
    const store = useSessionStore()
    const groupKey = 'CLOUD:临时工作区'
    mockGet.mockResolvedValueOnce({
      data: {
        groups: [{
          key: groupKey,
          label: '临时工作区',
          total: 5,
          hasMore: true,
          sessions: [makeSession('1'), makeSession('2')],
        }],
      },
    })
    await store.fetchSessions()
    expect(store.getGroupMeta(groupKey)?.loadedCount).toBe(2)

    // 深链注入预览外的同组会话（unshift 进投影），不得推高 offset
    store.updateSession('50', makeSession('50', { executionMode: 'CLOUD' }))
    expect(store.standardSessionIds).toContain('50')

    mockGet.mockResolvedValueOnce({
      data: {
        items: [makeSession('3'), makeSession('4')],
        total: 5,
        hasMore: true,
      },
    })
    await store.loadMoreInGroup(groupKey)
    // offset 必须是预览条数 2，而不是本地投影 3
    expect(mockGet).toHaveBeenLastCalledWith('/sessions', {
      params: { groupKey, offset: 2, limit: 20 },
    })
    expect(store.getGroupMeta(groupKey)?.loadedCount).toBe(4)
    // 注入的 50 与本页 3/4 都在列表里，但下一页 offset 仍按服务端返回条数推进
    expect(store.standardSessionIds).toEqual(expect.arrayContaining(['1', '2', '50', '3', '4']))
  })

  // 后台子代理在主会话执行中完成：通知由服务端直接落库并经 assistant_message_saved 实时下发。
  // 若 append 到流式气泡之后，下一个 content_delta 会让 ensureStreamingAssistantMessage
  // 认不出尾部气泡而新建空气泡，把同一轮回复劈成两段（用户刷新前只看到前一段）。
  it('insertPersistedAssistantMessage 把落库通知插在流式气泡之前，后续 delta 不新建空气泡', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '调研取消逻辑', createdAt: '2026-10-06 15:00:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '主线输出')

    store.insertPersistedAssistantMessage('1', {
      id: '901',
      role: 'assistant',
      content: '后台子代理（explorer）已完成 · 点击查看详情',
      createdAt: '2026-10-06 15:01:00',
    })

    store.appendDelta('1', '，后续')

    const msgs = store.getMessages('1')
    expect(msgs.map(m => m.id)).toEqual(['u1', '901', streaming.id])
    // 同一轮回复仍在同一条 tracked 气泡里追加，没有被拆成两段
    const liveBubbles = msgs.filter(m => m.id === streaming.id)
    expect(liveBubbles).toHaveLength(1)
    expect(liveBubbles[0].content).toBe('主线输出，后续')
  })

  it('insertPersistedAssistantMessage 无流式气泡时按普通追加', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: 'hi', createdAt: '2026-10-06 15:00:00' })
    store.insertPersistedAssistantMessage('1', {
      id: '902',
      role: 'assistant',
      content: '通知',
      createdAt: '2026-10-06 15:01:00',
    })
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', '902'])
  })

  // 回归（用户截图反馈）：后台子代理完成卡片整批出现在时间线最前面、提问被挤到回复下面。
  // 成因：后端把流式事件广播给该用户所有连接（不按 subscribe 过滤），一个「已经跑起来、
  // 但本端没打开过」的会话，本地列表在 REST 历史到达前只有流式占位气泡，还没有本轮提问。
  // 旧规则按 list.length - 1 插，此时就是 0，卡片全部落到提问之前。
  it('insertPersistedAssistantMessage 列表里还没有本轮提问时不插到最前面，先暂存', () => {
    const store = useSessionStore()
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '主线输出')

    for (const id of ['901', '902', '903', '904']) {
      store.insertPersistedAssistantMessage('1', {
        id,
        role: 'assistant',
        content: '后台子代理（reviewer）已完成 · 点击查看详情',
        createdAt: '2026-11-25 10:00:00',
      })
    }

    // 没有锚点：卡片暂存，列表仍然只有流式气泡，没有一条落到 index 0
    expect(store.getMessages('1').map(m => m.id)).toEqual([streaming.id])
  })

  // 锚点落地后补插：远端回显的提问插到本轮流式气泡之前，暂存的通知补到提问与回复之间。
  it('提问落地后暂存的通知补插到提问与流式回复之间，delta 仍在同一气泡追加', () => {
    const store = useSessionStore()
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '主线输出')

    store.insertPersistedAssistantMessage('1', {
      id: '901', role: 'assistant', content: '通知1', createdAt: '2026-11-25 10:00:00',
    })
    store.insertPersistedAssistantMessage('1', {
      id: '902', role: 'assistant', content: '通知2', createdAt: '2026-11-25 10:01:00',
    })

    // user_message_saved 的远端回显分支：提问必须先于本轮流式气泡落位
    store.addUserMessage('1', {
      id: 'u1', role: 'user', content: '审查一下当前 mao 项目未提交的代码。', createdAt: '2026-11-25 09:59:00',
    }, { beforeLiveStream: true })
    store.appendDelta('1', '，后续')

    const msgs = store.getMessages('1')
    expect(msgs.map(m => m.id)).toEqual(['u1', '901', '902', streaming.id])
    // 提问之后才是助手消息：useMessageRounds 的分组不会丢卡片
    expect(msgs[0].role).toBe('user')
    // 同一轮回复仍在同一条 tracked 气泡里追加，没有被拆成两段
    const liveBubbles = msgs.filter(m => m.id === streaming.id)
    expect(liveBubbles).toHaveLength(1)
    expect(liveBubbles[0].content).toBe('主线输出，后续')
  })

  it('本轮跑完都没等到提问落地时，暂存的通知兜底放出，不会一直藏着', () => {
    const store = useSessionStore()
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.insertPersistedAssistantMessage('1', {
      id: '901', role: 'assistant', content: '通知', createdAt: '2026-11-25 10:00:00',
    })
    // 进行中会话被打开、跑完都没等到用户消息：锚点永远不出现
    store.markMessageComplete('1', {})

    expect(store.getMessages('1').map(m => m.id)).toEqual([streaming.id, '901'])
  })

  it('addUserMessage 的 beforeLiveStream 只用于远端回显；没有流式气泡时照常追加', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '第一轮', createdAt: '2026-11-25 10:00:00' })
    store.addUserMessage('1', {
      id: 'u2', role: 'user', content: '第二轮', createdAt: '2026-11-25 10:01:00',
    }, { beforeLiveStream: true })
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', 'u2'])
  })

  // 回归（用户第二张截图反馈）：盯屏看 Agent 执行时，完成卡片漂到时间线顶部、第一轮思考之上；
  // 刷新后才回到派发它的那条工具调用后面。成因：只按「插在流式气泡之前」定位，而子代理在后台
  // 跑，主线早已推进到后面几条消息，气泡在尾部、卡片就跟着跑到末尾之前——视觉上就是顶部/错位。
  // 正确锚点是 spawn_subagent 消息：后端 persistCompletionNotice 就把通知落在那条消息之后，
  // 且该工具 result 带 child_session_id，与通知 metadata 的 childSessionId 对得上。
  it('完成通知插在派发它的 spawn_subagent 消息之后，不跟着流式气泡漂走', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-11-25 09:59:00' })
    // 主线已经推进过的几条消息（读取 / 思考 / 编辑）
    store.addAssistantMessage('1', { id: 'm1', role: 'assistant', content: '', createdAt: '2026-11-25 10:00:00' })
    store.addAssistantMessage('1', { id: 'm2', role: 'assistant', content: '', createdAt: '2026-11-25 10:01:00' })
    // 派发子代理的那条消息：工具结果带 child_session_id
    store.addAssistantMessage('1', {
      id: 'm3',
      role: 'assistant',
      content: '',
      createdAt: '2026-11-25 10:02:00',
      toolCalls: [{
        id: 'tc-1',
        name: 'spawn_subagent',
        status: 'success',
        isExpanded: false,
        argsStreaming: false,
        result: JSON.stringify({ success: true, task_id: 9, child_session_id: 42, status: 'RUNNING' }),
      }],
    })
    store.addAssistantMessage('1', { id: 'm4', role: 'assistant', content: '', createdAt: '2026-11-25 10:03:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '主线还在输出')

    store.insertPersistedAssistantMessage('1', {
      id: '901',
      role: 'assistant',
      content: '后台子代理（reviewer）已完成 · 点击查看详情',
      createdAt: '2026-11-25 10:04:00',
      metadata: { backgroundSubagentCompletion: { childSessionId: 42, executionId: 7, status: 'COMPLETED' } },
    })

    // 紧跟派发消息 m3 之后，而不是漂到流式气泡之前（那会跑到 m4 之后、视觉顶部）
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', 'm1', 'm2', 'm3', '901', 'm4', streaming.id])
    // 同一轮回复仍在同一条 tracked 气泡里追加，没有被拆成两段
    expect(streaming.content).toBe('主线还在输出')
  })

  // 追问复用同一 child_session_id：通知属于最近一次派发，取最后一条匹配。
  it('追问后完成通知锚到最近一次 subagent_followup 消息之后', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-11-25 09:59:00' })
    const spawnCall = (id: string) => ({
      id: `tc-${id}`,
      name: 'spawn_subagent',
      status: 'success' as const,
      isExpanded: false,
      argsStreaming: false,
      result: JSON.stringify({ success: true, child_session_id: 42, status: 'RUNNING' }),
    })
    store.addAssistantMessage('1', { id: 'm1', role: 'assistant', content: '', createdAt: '2026-11-25 10:00:00', toolCalls: [spawnCall('1')] })
    store.addAssistantMessage('1', {
      id: 'm2',
      role: 'assistant',
      content: '',
      createdAt: '2026-11-25 10:01:00',
      toolCalls: [{ ...spawnCall('2'), name: 'subagent_followup' }],
    })

    store.insertPersistedAssistantMessage('1', {
      id: '901',
      role: 'assistant',
      content: '后台子代理（reviewer）已完成 · 点击查看详情',
      createdAt: '2026-11-25 10:02:00',
      metadata: { backgroundSubagentCompletion: { childSessionId: 42, executionId: 8, status: 'COMPLETED' } },
    })

    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', 'm1', 'm2', '901'])
  })

  // 没有后台子代理标记的消息（以及认不出 child_session_id 的）保持原有定位规则，
  // 不影响其他「服务端直接落库的助手消息」。
  it('非后台子代理消息仍按流式气泡定位', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: 'hi', createdAt: '2026-11-25 10:00:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.insertPersistedAssistantMessage('1', {
      id: '902', role: 'assistant', content: '普通落库消息', createdAt: '2026-11-25 10:01:00',
    })
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', '902', streaming.id])
  })

  // 边路任务 Tab 打开进行中会话时 fetchMessages 迟到：通知先暂存，REST 历史（已含这些卡片）
  // 落地后必须按服务端顺序归位，且不能因为暂存的副本重复上屏。
  it('REST 历史带回通知后，暂存的副本不重复上屏', () => {
    const store = useSessionStore()
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.insertPersistedAssistantMessage('1', {
      id: '901', role: 'assistant', content: '通知', createdAt: '2026-11-25 10:00:00',
    })

    store.applyFetchedMessages('1', [
      { id: 'u1', role: 'user', content: '提问', createdAt: '2026-11-25 09:59:00' },
      { id: '901', role: 'assistant', content: '通知', createdAt: '2026-11-25 10:00:00' },
      { id: 'a1', role: 'assistant', content: '回复', createdAt: '2026-11-25 10:02:00' },
    ], { preserveStreamingAssistant: true })

    const msgs = store.getMessages('1')
    expect(msgs.map(m => m.id)).toEqual(['u1', '901', 'a1', streaming.id])
    expect(msgs.filter(m => m.id === '901')).toHaveLength(1)
  })
})

// 后台子代理完成通知的实时内联（2026-12-07）：执行期间整轮运行渲染成一条流式气泡，
// 独立通知消息只能贴在气泡之后（贴底），与刷新后按落库顺序看到的中间位置不一致。
// 通知实时插入时若独立行位置不对（spawn 在气泡内 / 找不到锚点 / 列表已被快照摘空），
// 登记内联条目由宿主气泡按 anchorRound 渲染，独立消息行由时间线抑制；
// 宿主气泡被 REST 逐轮消息接管后条目收回，通知行按库内原位渲染，视觉位置重合。
describe('session store 后台子代理完成通知的实时内联', () => {
  const noticeMeta = { childSessionId: 42, executionId: 7, status: 'COMPLETED' }

  function noticeMsg(id = '901') {
    return {
      id,
      role: 'assistant' as const,
      content: '后台子代理（reviewer）已完成 · 点击查看详情',
      createdAt: '2026-12-07 10:00:00',
      metadata: { backgroundSubagentCompletion: { ...noticeMeta } },
    }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('本轮 spawn（气泡内）完成的通知：独立行仍按既有规则插入，同时登记内联条目', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    // git diff 等前两轮已落库（round_end 先于落库完成才发出）
    store.markRoundCompleted('1', 1)
    store.markRoundCompleted('1', 2)

    store.insertPersistedAssistantMessage('1', noticeMsg())

    // 找不到气泡之外的 spawn 锚点：走兜底插在气泡之前，行由内联节点代表
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', '901', streaming.id])
    const entries = store.getLiveBackgroundNotices('1', streaming.id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      messageId: '901',
      hostBubbleId: streaming.id,
      anchorRound: 2,
    })
    expect(entries[0].meta).toMatchObject(noticeMeta)
    // 时间线抑制集合命中独立行，渲染层据此不再重复画卡片
    expect(store.getLiveNoticeClaimedMessageIds('1')).toContain('901')
  })

  it('spawn 锚点是气泡之外的独立消息时，行按库序插在派发消息之后，同时登记内联条目', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' })
    store.addAssistantMessage('1', {
      id: 'm3', role: 'assistant', content: '', createdAt: '2026-12-07 10:00:00',
      toolCalls: [{
        id: 'tc-1', name: 'spawn_subagent', status: 'success', isExpanded: false, argsStreaming: false,
        result: JSON.stringify({ success: true, child_session_id: 42, status: 'RUNNING' }),
      }],
    })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.appendDelta('1', '主线还在输出')
    store.markRoundCompleted('1', 3)

    store.insertPersistedAssistantMessage('1', noticeMsg())

    // 行插在派发消息之后（卡片最终位置由收集点规则决定，渲染层负责）
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', 'm3', '901', streaming.id])
    // 有宿主气泡即登记：锚点最终由渲染层按 wait/check 收集点解析，条目同时负责抑制独立行
    expect(store.getLiveBackgroundNotices('1', streaming.id)).toHaveLength(1)
    expect(store.getLiveNoticeClaimedMessageIds('1')).toContain('901')
  })

  it('气泡与提问之间还有已落库轮消息时，兜底行落在它们之后，条目照常登记', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' })
    store.addAssistantMessage('1', { id: 'm1', role: 'assistant', content: '上一轮回复', createdAt: '2026-12-07 10:00:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')

    store.insertPersistedAssistantMessage('1', noticeMsg())

    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', 'm1', '901', streaming.id])
    expect(store.getLiveNoticeClaimedMessageIds('1')).toContain('901')
  })

  it('markRoundCompleted 只前进不回退；round_start(1) 重置（崩溃恢复重计不吃旧高轮次）', () => {
    const store = useSessionStore()
    store.markRoundCompleted('1', 3)
    store.markRoundCompleted('1', 2)

    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.insertPersistedAssistantMessage('1', noticeMsg('901'))
    expect(store.getLiveBackgroundNotices('1', streaming.id)[0]!.anchorRound).toBe(3)

    // 新执行从 1 重计：重置后登记的通知 anchor 归 0
    store.setLiveRound('1', 1)
    store.insertPersistedAssistantMessage('1', noticeMsg('902'))
    const entries = store.getLiveBackgroundNotices('1', streaming.id)
    expect(entries.map(e => e.anchorRound)).toEqual([0, 3])
  })

  it('宿主气泡被 REST 逐轮消息接管（不带 preserve 重拉）后条目收回，通知行恢复渲染', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')
    store.markRoundCompleted('1', 2)
    store.insertPersistedAssistantMessage('1', noticeMsg())
    expect(store.getLiveNoticeClaimedMessageIds('1')).toContain('901')

    // 终态 phase watcher 不带 preserve 重拉：气泡被逐轮消息整体接管
    store.applyFetchedMessages('1', [
      { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' },
      { id: 'r1', role: 'assistant', content: '', createdAt: '2026-12-07 10:00:00' },
      { id: '901', role: 'assistant', content: '后台子代理（reviewer）已完成 · 点击查看详情', createdAt: '2026-12-07 10:01:00',
        metadata: { backgroundSubagentCompletion: { ...noticeMeta } } },
    ])

    expect(store.getLiveBackgroundNotices('1', streaming.id)).toHaveLength(0)
    expect(store.getLiveNoticeClaimedMessageIds('1').size).toBe(0)
    // 通知行仍在列表里（库内原位），解除抑制后原样渲染
    expect(store.getMessages('1').map(m => m.id)).toContain('901')
  })

  it('clearMessages 清空内联条目', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: '审查一下', createdAt: '2026-12-07 09:59:00' })
    store.ensureStreamingAssistantMessage('1')
    store.insertPersistedAssistantMessage('1', noticeMsg())
    expect(store.getLiveNoticeClaimedMessageIds('1').size).toBeGreaterThan(0)

    store.clearMessages('1')

    expect(store.getLiveNoticeClaimedMessageIds('1').size).toBe(0)
  })

  it('非后台子代理消息不登记内联条目（普通落库消息维持现状）', () => {
    const store = useSessionStore()
    store.addUserMessage('1', { id: 'u1', role: 'user', content: 'hi', createdAt: '2026-12-07 09:59:00' })
    const streaming = store.ensureStreamingAssistantMessage('1')

    store.insertPersistedAssistantMessage('1', {
      id: '902', role: 'assistant', content: '普通落库消息', createdAt: '2026-12-07 10:00:00',
    })

    expect(store.getLiveNoticeClaimedMessageIds('1').size).toBe(0)
    expect(store.getMessages('1').map(m => m.id)).toEqual(['u1', '902', streaming.id])
  })
})

describe('session store 边路任务待处理计数同步', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockPut.mockReset()
    mockPost.mockReset()
  })

  function makeSideTask(overrides: Record<string, any> = {}): any {
    return {
      id: 11,
      title: '边路',
      phase: 'RUNNING',
      createdAt: '2026-09-30T00:00:00',
      unread: false,
      pendingApprovalCount: 0,
      pendingQuestionCount: 0,
      ...overrides,
    }
  }

  it('边路任务收到提问/取消事件时，VO 计数与实时表同步', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask()] })
    await store.refreshSideTasks('1')

    store.appendAskQuestion('11', { requestId: 'r1', questions: [] })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)

    store.appendAskQuestion('11', { requestId: 'r2', questions: [] })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(2)

    store.removeAskQuestion('11', 'r1')
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)
  })

  it('提问在别处被回答（取消事件到达）时同步归零，橙点可熄灭', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    // 断线期间拉到的缓存：服务端注册表仍有 1 个待回答
    mockGet.mockResolvedValueOnce({ data: [makeSideTask({ pendingQuestionCount: 1 })] })
    await store.refreshSideTasks('1')

    // 客户端此前没收到提问事件：取消事件到达时列表不存在，不误清（可能还有其他未回答的问题）
    store.removeAskQuestion('11', 'unknown-request')
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)

    // 追踪到提问后再取消：归零
    store.appendAskQuestion('11', { requestId: 'r1', questions: [] })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)
    store.removeAskQuestion('11', 'r1')
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)
  })

  it('clearAskQuestions（执行终态/停止）归零边路 VO 计数', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask({ pendingQuestionCount: 1 })] })
    await store.refreshSideTasks('1')

    store.clearAskQuestions('11')
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)
  })

  it('已取消/已回答的 requestId 不会被迟到的历史回填再次追加（避免提问复活）', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask()] })
    await store.refreshSideTasks('1')

    store.appendAskQuestion('11', { requestId: 'r1', questions: [] })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)
    store.removeAskQuestion('11', 'r1')
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)

    // 历史页 REST 响应拍到取消前的 pending，响应晚到后再次回填不得复活
    store.appendAskQuestion('11', { requestId: 'r1', questions: [] })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)
  })

  it('树聚合归零信号清掉边路缓存的残留计数；聚合非零时不清', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask({ pendingApprovalCount: 1, pendingQuestionCount: 1 })] })
    await store.refreshSideTasks('1')

    // 聚合非零（问题在树内其他会话名下）：不动边路自身计数
    store.updateSessionTreeSignals('1', { treePendingQuestionCount: 1, treePendingApprovalCount: 1 })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(1)

    // 聚合归零 = 服务端注册表树内已无待处理：残留计数必须清掉，否则橙点无法熄灭
    store.updateSessionTreeSignals('1', { treePendingQuestionCount: 0, treePendingApprovalCount: 0 })
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(0)
  })

  it('fetchSessions 的列表快照聚合为 0 时同样对账清残留（手动刷新可恢复）', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask({ pendingQuestionCount: 1 })] })
    await store.refreshSideTasks('1')
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(1)

    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1', { treePendingQuestionCount: 0 })] }] },
    })
    await store.fetchSessions()
    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)
  })

  it('边路审批计数随实时增减同步', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask()] })
    await store.refreshSideTasks('1')

    store.incrementPendingApproval('11')
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(1)
    store.incrementPendingApproval('11')
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(2)
    store.decrementPendingApproval('11')
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(1)
    store.decrementPendingApproval('11')
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(0)
  })

  it('主会话的提问/审批事件不影响边路缓存', async () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1'))
    mockGet.mockResolvedValueOnce({ data: [makeSideTask()] })
    await store.refreshSideTasks('1')

    store.appendAskQuestion('1', { requestId: 'r-main', questions: [] })
    store.incrementPendingApproval('1')
    store.clearAskQuestions('1')
    store.decrementPendingApproval('1')

    expect(store.getSideTasks('1')[0].pendingQuestionCount).toBe(0)
    expect(store.getSideTasks('1')[0].pendingApprovalCount).toBe(0)
  })

  it('主会话回答提问后复位实体自身 pendingQuestionCount（Tab / 卡片角标随之熄灭）', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1', { pendingQuestionCount: 0 }))

    store.appendAskQuestion('1', { requestId: 'r-main', questions: [] })
    expect(store.getSessionEntity('1')?.pendingQuestionCount).toBe(1)

    store.removeAskQuestion('1', 'r-main')
    expect(store.getSessionEntity('1')?.pendingQuestionCount).toBe(0)
    expect(hasOwnPendingQuestion(store, '1')).toBe(false)
  })

  it('clearAskQuestions（终态/停止）清零主会话实体自身 pendingQuestionCount', () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1', { pendingQuestionCount: 1 }))

    store.clearAskQuestions('1')
    expect(store.getSessionEntity('1')?.pendingQuestionCount).toBe(0)
  })

  it('子会话的实时提问计数不会凭空写出主会话实体', () => {
    const store = useSessionStore()
    store.appendAskQuestion('77', { requestId: 'r-sub', questions: [] })
    expect(store.getSessionEntity('77')).toBeUndefined()
  })

  it('边路任务列表记下自己的 agentId，刷新时保留已有名称且不碰到其他条', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: [
        makeSideTask({ id: 11, agentId: 3 }),
        makeSideTask({ id: 12, agentId: 4, title: '另一条' }),
      ],
    })
    await store.refreshSideTasks('1')
    expect(store.getSideTasks('1').map(t => t.agentId)).toEqual(['3', '4'])

    store.updateSideTaskAgent(11, '3', '原名')
    store.updateSideTaskAgent(11, '8', '新人')
    expect(store.getSideTasks('1').find(t => t.id === 12)?.agentId).toBe('4')
    expect(store.getSideTasks('1').find(t => t.id === 11)).toMatchObject({ agentId: '8', agentName: '新人' })

    mockGet.mockResolvedValueOnce({
      data: [
        makeSideTask({ id: 11, agentId: 8 }),
        makeSideTask({ id: 12, agentId: 4, title: '另一条' }),
      ],
    })
    await store.refreshSideTasks('1')
    expect(store.getSideTasks('1').find(t => t.id === 11)?.agentName).toBe('新人')
    expect(store.getSideTasks('1').find(t => t.id === 12)?.agentId).toBe('4')

    store.addSideTask('1', makeSideTask({ id: 11, title: '改标题' }))
    expect(store.getSideTasks('1').find(t => t.id === 11)).toMatchObject({
      title: '改标题',
      agentId: '8',
      agentName: '新人',
    })
  })

  it('列表刷新在途时切了智能体，迟到的旧列表不盖回', async () => {
    const store = useSessionStore()
    store.setSideTasks('1', [makeSideTask({ id: 11, agentId: '3', agentName: '原名', title: '旧标题' })])
    let release: (value: { data: unknown }) => void = () => {}
    mockGet.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const pending = store.refreshSideTasks('1')
    store.updateSideTaskAgent(11, '8', '新人')
    release({ data: [makeSideTask({ id: 11, agentId: 3, title: '新标题' })] })
    await pending
    expect(store.getSideTasks('1')[0]).toMatchObject({
      title: '新标题',
      agentId: '8',
      agentName: '新人',
    })
  })

  it('REST 返回的数字队列 id 灌入后变成字符串', () => {
    const store = useSessionStore()
    store.setQueueMessages('11', [
      { id: 4, sessionId: 11, content: 'm4', sortOrder: 1 },
    ] as never)
    expect(store.getQueueMessages('11')).toEqual([
      { id: '4', sessionId: '11', content: 'm4', sortOrder: 1 },
    ])
  })
})

// 记录详情抽屉的正文缓存（工具参数 / 结果）是用户期望「删除会话即消失」的敏感数据：
// deleteSession 走的 purgeSessionRuntime 必须一并清掉 traceRecords，否则已删除会话的
// 正文会留在内存里直到登出或整页刷新。
describe('session store 删除会话时清理记录详情缓存', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockDelete.mockReset()
    mockDelete.mockResolvedValue({ data: {} })
  })

  it('deleteSession 成功后 traceRecords 随会话一起丢', async () => {
    const store = useSessionStore()
    store.updateSession('7', makeSession('7'))
    store.setTraceRecord('7', 'tool:tc1', {
      kind: 'tool',
      data: {
        toolCallId: 'tc1', toolName: 'read_file', argumentsJson: '{"path":"secret.txt"}',
        resultContent: '密钥内容', resultMetadata: null, call: null,
      },
    } as never)
    expect(store.getTraceRecord('7', 'tool:tc1')).not.toBeNull()

    expect(await store.deleteSession('7')).toBe(true)
    expect(store.getTraceRecord('7', 'tool:tc1')).toBeNull()
  })

  it('删除一个会话不影响其他会话的记录缓存（按 sessionId 分桶）', async () => {
    const store = useSessionStore()
    store.updateSession('7', makeSession('7'))
    store.updateSession('8', makeSession('8'))
    store.setTraceRecord('7', 'tool:tc1', { kind: 'tool', data: { toolCallId: 'tc1' } } as never)
    store.setTraceRecord('8', 'tool:tc2', { kind: 'tool', data: { toolCallId: 'tc2' } } as never)

    expect(await store.deleteSession('7')).toBe(true)
    expect(store.getTraceRecord('7', 'tool:tc1')).toBeNull()
    expect(store.getTraceRecord('8', 'tool:tc2')).not.toBeNull()
  })

  it('删除失败（API 抛错）不清缓存', async () => {
    const store = useSessionStore()
    store.updateSession('7', makeSession('7'))
    store.setTraceRecord('7', 'tool:tc1', { kind: 'tool', data: { toolCallId: 'tc1' } } as never)
    mockDelete.mockRejectedValueOnce(new Error('network'))

    expect(await store.deleteSession('7')).toBe(false)
    expect(store.getTraceRecord('7', 'tool:tc1')).not.toBeNull()
  })
})

describe('session store 列表重建与「展开更多」竞态护栏', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 重置 mock（含 mockResolvedValueOnce 队列，避免跨测试串扰）
    mockGet.mockReset()
    mockPut.mockReset()
  })

  const KEY = 'CLOUD:临时工作区'

  /** 分组预览响应：sessions 为该组预览条数，hasMore 决定能否「展开更多」 */
  function preview(ids: string[], total: number, hasMore: boolean) {
    return {
      data: { groups: [{ key: KEY, label: '临时工作区', total, hasMore, sessions: ids.map(id => makeSession(id)) }] },
    }
  }

  /** 分组分页响应：/sessions 的 items 页 */
  function page(ids: string[], total: number, hasMore: boolean) {
    return { data: { items: ids.map(id => makeSession(id)), total, hasMore } }
  }

  it('在飞的「展开更多」响应晚于一次列表重建到达时整条丢弃（重建竞态护栏）', async () => {
    const store = useSessionStore()

    // 1) 首屏预览 [1,2]，hasMore=true（可展开更多）
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 4, hasMore: true, sessions: [makeSession('1'), makeSession('2')] }] },
    })
    await store.fetchSessions()
    expect(store.standardSessionIds).toEqual(['1', '2'])

    // 2) 点「展开更多」：loadMoreInGroup 发出请求但先不返回（挂起）
    let releaseLoadMore: (value: any) => void = () => {}
    const loadMorePending = new Promise((resolve) => { releaseLoadMore = resolve })
    mockGet.mockImplementationOnce(() => loadMorePending as any)
    const loadMorePromise = store.loadMoreInGroup('CLOUD:临时工作区')

    // 3) 一次列表重建（如手动刷新）→ fetchSessions 先把分组预览换成新结果 [3]
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('3')] }] },
    })
    await store.fetchSessions()
    expect(store.standardSessionIds).toEqual(['3'])

    // 4) 重建前发出的展开更多响应此刻到达：不得并入、不得覆盖组元数据
    releaseLoadMore({ data: { items: [makeSession('5'), makeSession('6')], total: 4, hasMore: false } })
    await loadMorePromise

    // 重建后的列表仍只含新结果的会话
    expect(store.standardSessionIds).toEqual(['3'])
    // 组元数据保持重建后视图的口径：loadedCount/total 若被旧响应覆盖，
    // 后续「展开更多」的 offset 会以旧口径为基准，把新视图的会话整段跳过
    const meta = store.getGroupMeta('CLOUD:临时工作区')
    expect({ total: meta?.total, loadedCount: meta?.loadedCount }).toEqual({ total: 1, loadedCount: 1 })
  })

  it('静默重建在飞期间点「展开更多」：重建落地后旧 offset 的分页响应整条丢弃', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1))

    // 1) 首屏预览 20 条，hasMore=true
    mockGet.mockResolvedValueOnce(preview(all.slice(0, 20), 60, true))
    await store.fetchSessions()
    expect(store.standardSessionIds).toEqual(all.slice(0, 20))

    // 2) 先展开更多一次：已加载窗口 40 条
    mockGet.mockResolvedValueOnce(page(all.slice(20, 40), 60, true))
    await store.loadMoreInGroup(KEY)
    expect(store.standardSessionIds).toEqual(all.slice(0, 40))
    expect(store.getGroupMeta(KEY)?.loadedCount).toBe(40)

    // 3) 恢复归档：PUT 成功后触发 fetchSessions(true) 静默重建（silent 不遮罩，
    //    分组列表与「展开更多」在重建 RTT 窗口内仍可点）。重建请求在飞、先不返回
    mockPut.mockResolvedValueOnce({ data: {} })
    let releaseRebuild: (value: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((resolve) => { releaseRebuild = resolve }) as any)
    const unarchivePromise = store.unarchiveSession('99')
    await new Promise((r) => setTimeout(r, 0)) // 让协程走到 fetchSessions 的 api.get
    // 调用序：0=首屏预览，1=第一次展开更多，2=恢复归档触发的静默重建
    expect(mockGet).toHaveBeenCalledTimes(3)

    // 4) 重建在飞期间点「展开更多」：offset 取旧 meta（40），此刻代次尚未递增
    let releaseLoadMore: (value: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((resolve) => { releaseLoadMore = resolve }) as any)
    const loadMorePromise = store.loadMoreInGroup(KEY)
    expect(mockGet.mock.calls[3][1]?.params?.offset).toBe(40)

    // 5) 重建先落地：列表回到 20 条预览，代次随重建落地递增
    releaseRebuild(preview(all.slice(0, 20), 61, true))
    await unarchivePromise
    expect(store.standardSessionIds).toEqual(all.slice(0, 20))

    // 6) 分页响应后到：代次已不匹配 → 整条丢弃，第 21-40 条不被这页 41-60 顶替
    releaseLoadMore(page(all.slice(40, 60), 61, false))
    await loadMorePromise

    expect(store.standardSessionIds).toEqual(all.slice(0, 20))
    // 组元数据保持重建后口径：若被旧响应覆盖，loadedCount 抬到 60 且 hasMore 置 false，
    // 第 21-40 条从列表消失且不手动刷新就再也分页不回来
    const meta = store.getGroupMeta(KEY)
    expect({ total: meta?.total, loadedCount: meta?.loadedCount, hasMore: meta?.hasMore })
      .toEqual({ total: 61, loadedCount: 20, hasMore: true })
  })

  it('重建请求失败（列表未重建）时，在飞的合法「展开更多」不被误丢弃', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 40 }, (_, i) => String(i + 1))

    mockGet.mockResolvedValueOnce(preview(all.slice(0, 20), 40, true))
    await store.fetchSessions()

    // 展开更多在飞
    let releaseLoadMore: (value: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((resolve) => { releaseLoadMore = resolve }) as any)
    const loadMorePromise = store.loadMoreInGroup(KEY)

    // 手动刷新失败：列表与 groupMeta 原样未动，代次也不得递增
    mockGet.mockRejectedValueOnce(new Error('network'))
    await expect(store.fetchSessions()).rejects.toThrow('network')
    expect(store.standardSessionIds).toEqual(all.slice(0, 20))
    expect(store.getGroupMeta(KEY)?.loadedCount).toBe(20)

    // 在飞的分页响应此刻到达：offset 依然有效（列表没变），应正常追加
    releaseLoadMore(page(all.slice(20, 40), 40, false))
    await expect(loadMorePromise).resolves.toBe(true)

    expect(store.standardSessionIds).toEqual(all.slice(0, 40))
  })

  it('在飞分页期间归档已加载窗口内的一条：旧 offset 的页整条丢弃，不跳条', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1))

    // 1) 首屏预览 20 条，hasMore=true
    mockGet.mockResolvedValueOnce(preview(all.slice(0, 20), 60, true))
    await store.fetchSessions()
    expect(store.standardSessionIds).toEqual(all.slice(0, 20))
    expect(store.getGroupMeta(KEY)?.loadedCount).toBe(20)

    // 2) 点「展开更多」：offset=20，请求在飞
    let releaseLoadMore: (value: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((resolve) => { releaseLoadMore = resolve }) as any)
    const loadMorePromise = store.loadMoreInGroup(KEY)
    expect(mockGet.mock.calls[1][1]?.params?.offset).toBe(20)

    // 3) 在飞期间归档已加载窗口内的第 5 条（C5：loadedCount 20→19，投影移除该条）。
    //    归档走 bumpGroupMetaForSession 增量改元数据，不重建、不 bump 代次
    mockPut.mockResolvedValueOnce({ data: {} })
    await store.archiveSession('5')
    expect(store.getGroupMeta(KEY)?.loadedCount).toBe(19)
    expect(store.standardSessionIds.length).toBe(19)

    // 4) 分页响应到达：服务端该组此刻也少了一条，offset=20 落到第 22 条起——
    //    不拦截就会跳过第 21 条、把第 41 条提前并入，列表出现空洞
    const serverListAfterArchive = all.filter(id => id !== '5')
    releaseLoadMore(page(serverListAfterArchive.slice(20, 40), 59, false))
    await loadMorePromise

    // 整条丢弃：列表保持归档后的 19 条（不漏条不重条），hasMore 仍为 true，
    // 用户再点一次即按新 offset(19) 取到正确的第 20-39 条
    expect(store.standardSessionIds).toEqual(all.slice(0, 20).filter(id => id !== '5'))
    expect(store.getGroupMeta(KEY)?.loadedCount).toBe(19)
    expect(store.getGroupMeta(KEY)?.hasMore).toBe(true)
  })
})

describe('session store 批量归档（archiveSessions）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockPut.mockReset()
  })

  async function setupStandard(sessions: Array<Record<string, any>>) {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: sessions.length, hasMore: false, sessions }] },
    })
    await store.fetchSessions()
    return store
  }

  it('运行中四相位（RUNNING/WAITING_APPROVAL/CANCELLING/RESUMING）静默跳过并计数', async () => {
    const store = await setupStandard([
      makeSession('1', { phase: 'RUNNING' }),
      makeSession('2', { phase: 'WAITING_APPROVAL' }),
      makeSession('3', { phase: 'CANCELLING' }),
      makeSession('4', { phase: 'RESUMING' }),
      makeSession('5'),
    ])
    mockPut.mockResolvedValue({ data: undefined })

    const result = await store.archiveSessions(['1', '2', '3', '4', '5'])

    expect(result).toEqual({ archived: 1, skipped: 4 })
    expect(mockPut).toHaveBeenCalledTimes(1)
    expect(mockPut).toHaveBeenCalledWith('/sessions/5/archive')
    expect(store.getSessionEntity('5')?.status).toBe('ARCHIVED')
    expect(store.getSessionEntity('1')?.status).toBe('ACTIVE')
    expect(store.standardSessionIds).toEqual(['1', '2', '3', '4'])
    expect(store.archivedSessionIds).toEqual(['5'])
  })

  it('部分失败：成功者迁移、失败者保留原位（不预移除）', async () => {
    const store = await setupStandard([makeSession('1'), makeSession('2'), makeSession('3')])
    mockPut.mockImplementation(async (url: string) => {
      if (url === '/sessions/2/archive') throw new Error('network')
      return { data: undefined }
    })

    const result = await store.archiveSessions(['1', '2', '3'])

    expect(result).toEqual({ archived: 2, skipped: 0 })
    expect(store.getSessionEntity('2')?.status).toBe('ACTIVE')
    expect(store.standardSessionIds).toEqual(['2'])
    expect(store.archivedSessionIds).toEqual(['1', '3'])
  })

  it('组计数与 loadedCount 同步扣减（C5）；归档区只静默刷新一次（C3）', async () => {
    const store = await setupStandard([makeSession('1'), makeSession('2')])
    // 已归档区先加载一次：后续批量归档才触发静默刷新
    mockGet.mockResolvedValueOnce({ data: { groups: [] } })
    await store.fetchArchivedSessions()
    const getCallsBefore = mockGet.mock.calls.length
    mockPut.mockResolvedValue({ data: undefined })
    mockGet.mockResolvedValue({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: 'x', total: 0, hasMore: false, sessions: [] }] },
    })

    await store.archiveSessions(['1', '2'])

    expect(store.getGroupMeta('CLOUD:临时工作区')?.total).toBe(0)
    // loadedCount 同步 -1：归档后「展开更多」offset 不漂移漏条
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(0)
    // 归档区一次静默刷新，不是 N 次
    expect(mockGet.mock.calls.length).toBe(getCallsBefore + 1)
  })

  it('聚焦投影同步移除（跨模式投影一致）', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: { groups: [] } })
    await store.fetchSessions()
    mockGet.mockResolvedValueOnce({ data: focusPayload([makeSession('1'), makeSession('2')]) })
    await store.fetchFocusSessions()
    mockPut.mockResolvedValue({ data: undefined })

    await store.archiveSessions(['1'])

    expect(store.focusSessionIds).toEqual(['2'])
    expect(store.archivedSessionIds).toEqual(['1'])
  })

  it('并发锁跳过的 id 既不计 archived 也不计 skipped（C14 口径）', async () => {
    const store = await setupStandard([makeSession('1'), makeSession('2')])
    let release: (() => void) | undefined
    mockPut.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve({ data: undefined }) }))
    // 单条归档持有 '1' 的并发锁（api.put 悬停）
    const single = store.archiveSession('1')
    mockPut.mockResolvedValue({ data: undefined })

    const result = await store.archiveSessions(['1', '2'])

    expect(result).toEqual({ archived: 1, skipped: 0 })
    release?.()
    await single
    expect(store.getSessionEntity('1')?.status).toBe('ARCHIVED')
    expect(store.getSessionEntity('2')?.status).toBe('ARCHIVED')
  })

  it('归档区静默刷新失败不冒到调用方（与单条 archiveSession 同口径吞掉）', async () => {
    const store = await setupStandard([makeSession('1')])
    // 已归档区先加载一次：后续批量归档才触发静默刷新
    mockGet.mockResolvedValueOnce({ data: { groups: [] } })
    await store.fetchArchivedSessions()
    mockPut.mockResolvedValue({ data: undefined })
    // 归档区静默刷新失败（网络错误）：归档本身已成功，不得让调用方抛异常
    // （否则 toast 与退出选择态全部落空，用户重复点击）
    mockGet.mockRejectedValueOnce(new Error('network down'))

    let caught: unknown = null
    try {
      const result = await store.archiveSessions(['1'])
      expect(result).toEqual({ archived: 1, skipped: 0 })
    } catch (e) {
      caught = e
    }

    expect(caught).toBeNull()
    expect(store.getSessionEntity('1')?.status).toBe('ARCHIVED')
    expect(store.archivedSessionIds).toEqual(['1'])
  })

  it('两个分组各归档一条：各组 total/loadedCount 分别扣减', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: {
        groups: [
          { key: 'CLOUD:临时工作区', label: 'g1', total: 2, hasMore: false, sessions: [makeSession('1'), makeSession('2')] },
          { key: 'LOCAL:/tmp/p', label: 'g2', total: 2, hasMore: false, sessions: [makeSession('3', { executionMode: 'LOCAL', workspace: '/tmp/p' }), makeSession('4', { executionMode: 'LOCAL', workspace: '/tmp/p' })] },
        ],
      },
    })
    await store.fetchSessions()
    mockPut.mockResolvedValue({ data: undefined })
    mockGet.mockResolvedValue({ data: { groups: [] } })

    const result = await store.archiveSessions(['1', '3'])

    expect(result).toEqual({ archived: 2, skipped: 0 })
    expect(store.getGroupMeta('CLOUD:临时工作区')?.total).toBe(1)
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(1)
    expect(store.getGroupMeta('LOCAL:/tmp/p')?.total).toBe(1)
    expect(store.getGroupMeta('LOCAL:/tmp/p')?.loadedCount).toBe(1)
    expect(store.standardSessionIds).toEqual(['2', '4'])
  })

  it('归档已加载窗口内的会话后「展开更多」offset 不漏条不重条（C5 端到端）', async () => {
    const store = useSessionStore()
    // 服务端组内 5 条，预览给前 2 条
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: 'x', total: 5, hasMore: true, sessions: [makeSession('1'), makeSession('2')] }] },
    })
    await store.fetchSessions()
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(2)

    mockPut.mockResolvedValue({ data: undefined })
    mockGet.mockResolvedValue({ data: { groups: [] } })
    // 批量归档已加载的 1、2（服务端随之移除）
    await store.archiveSessions(['1', '2'])
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(0)

    // 展开更多：服务端该组只剩 [3,4,5]，offset 应为 0
    mockGet.mockResolvedValueOnce({ data: { items: [makeSession('3'), makeSession('4'), makeSession('5')], total: 3, hasMore: false } })
    await store.loadMoreInGroup('CLOUD:临时工作区')
    const params = mockGet.mock.calls.at(-1)?.[1]?.params
    expect(params).toEqual({ groupKey: 'CLOUD:临时工作区', offset: 0, limit: 20 })
    expect(store.standardSessionIds).toEqual(['3', '4', '5'])
  })
})

describe('session store「展开更多」loadedCount 复核护栏的精确性', () => {
  const KEY2 = 'LOCAL:/tmp/p'

  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockPut.mockReset()
    mockDelete.mockReset()
    mockPost.mockReset()
  })

  /** 多分组预览响应；LOCAL 组会话须带 workspace，否则 cloudGroupKey 推导不出该组键 */
  function previewGroups(groups: Array<{ key: string; ids: string[]; total: number; hasMore: boolean; local?: boolean }>) {
    return {
      data: {
        groups: groups.map(g => ({
          key: g.key,
          label: g.key,
          total: g.total,
          hasMore: g.hasMore,
          sessions: g.ids.map(id => makeSession(id, g.local ? { executionMode: 'LOCAL', workspace: '/tmp/p' } : {})),
        })),
      },
    }
  }

  /** 发起一个在飞的「展开更多」并返回释放句柄 */
  function startLoadMore(groupKey: string) {
    let release: (value: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }) as any)
    const promise = useSessionStore().loadMoreInGroup(groupKey)
    return { release, promise }
  }

  it('在飞期间删除已加载窗口内的一条：loadedCount 变过 → 旧 offset 的页整条丢弃，不跳条', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1))

    mockGet.mockResolvedValueOnce(previewGroups([{ key: 'CLOUD:临时工作区', ids: all.slice(0, 20), total: 60, hasMore: true }]))
    await store.fetchSessions()
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(20)

    const { release, promise } = startLoadMore('CLOUD:临时工作区')
    expect((mockGet.mock.calls[1][1] as any)?.params?.offset).toBe(20)

    // 删除（非归档）同样走 bumpGroupMetaForSession 扣 loadedCount：20 → 19
    mockDelete.mockResolvedValueOnce({ data: {} })
    await store.deleteSession('5')
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(19)

    release({ data: { items: all.filter(id => id !== '5').slice(20, 40).map(id => makeSession(id)), total: 59, hasMore: false } })
    await expect(promise).resolves.toBe(false)

    expect(store.standardSessionIds).toEqual(all.slice(0, 20).filter(id => id !== '5'))
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(19)
    expect(store.getGroupMeta('CLOUD:临时工作区')?.hasMore).toBe(true)
  })

  it('在飞期间另一个分组的元数据变化：本组 loadedCount 未变 → 分页正常并入（不误丢弃）', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1))
    // 另一分组用 200+ 段，便于按 id 段过滤断言（标准投影是跨组扁平数组）
    const other = Array.from({ length: 30 }, (_, i) => String(200 + i))

    mockGet.mockResolvedValueOnce(previewGroups([
      { key: 'CLOUD:临时工作区', ids: all.slice(0, 20), total: 60, hasMore: true },
      { key: KEY2, ids: other.slice(0, 5), total: 30, hasMore: true, local: true },
    ]))
    await store.fetchSessions()
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(20)

    const { release, promise } = startLoadMore('CLOUD:临时工作区')

    // 归档另一分组的一条：只动 KEY2 的 total/loadedCount
    mockPut.mockResolvedValueOnce({ data: {} })
    await store.archiveSession('201')
    expect(store.getGroupMeta(KEY2)?.loadedCount).toBe(4)
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(20)

    release({ data: { items: all.slice(20, 40).map(id => makeSession(id)), total: 60, hasMore: true } })
    await expect(promise).resolves.toBe(true)

    // 本组 40 条全部在场（另一分组与会话不受影响）
    const inThisGroup = store.standardSessionIds.filter(id => Number(id) < 100)
    expect(inThisGroup).toEqual(all.slice(0, 40))
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(40)
  })

  it('在飞期间同组新建会话（loadedCount 不变）：分页正常并入且不漏条', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1))

    mockGet.mockResolvedValueOnce(previewGroups([{ key: 'CLOUD:临时工作区', ids: all.slice(0, 20), total: 60, hasMore: true }]))
    await store.fetchSessions()

    const { release, promise } = startLoadMore('CLOUD:临时工作区')

    // 新建会话插入组内头部：total +1，loadedCount 不变（新建不计入已加载窗口）
    mockPost.mockResolvedValueOnce({ data: makeSession('N') })
    await store.createSession('1', 'CLOUD')
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(20)
    expect(store.standardSessionIds[0]).toBe('N')

    // 服务端该组此刻为 [N,1..60]：offset=20 取到第 20..39 条（= 原 20..39）
    release({ data: { items: all.slice(19, 39).map(id => makeSession(id)), total: 61, hasMore: true } })
    await expect(promise).resolves.toBe(true)

    // 并入后投影 = 服务端前 40 条（N + 1..39），1..39 一条不少
    expect(store.standardSessionIds).toEqual(['N', ...all.slice(0, 39)])
    expect(store.getGroupMeta('CLOUD:临时工作区')?.loadedCount).toBe(40)
  })

  it('在飞期间 reset()（登出/换号）：该组元数据被清空 → 分页丢弃，不往空列表注入旧账号会话', async () => {
    const store = useSessionStore()
    const all = Array.from({ length: 60 }, (_, i) => String(i + 1))

    mockGet.mockResolvedValueOnce(previewGroups([{ key: 'CLOUD:临时工作区', ids: all.slice(0, 20), total: 60, hasMore: true }]))
    await store.fetchSessions()

    const { release, promise } = startLoadMore('CLOUD:临时工作区')

    store.reset()
    expect(store.getGroupMeta('CLOUD:临时工作区')).toBeUndefined()

    release({ data: { items: all.slice(20, 40).map(id => makeSession(id)), total: 60, hasMore: false } })
    await expect(promise).resolves.toBe(false)

    expect(store.standardSessionIds).toEqual([])
    expect(store.getGroupMeta('CLOUD:临时工作区')).toBeUndefined()
  })
})

// LOCAL 执行端上下线实时化（技术方案 2026-11-05 §4.1-7）：applyDeviceStatus 按
// deviceId 刷新绑定会话的 targetDeviceOnline 快照，替代「只有刷新才纠正」。
describe('session store applyDeviceStatus（执行端在线态实时同步）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
  })

  const seed = () => {
    const store = useSessionStore()
    store.updateSession('1', makeSession('1', {
      executionMode: 'LOCAL', targetDeviceId: 'dev-1', targetDeviceName: 'MyMac', targetDeviceOnline: true,
    }))
    store.updateSession('2', makeSession('2', {
      executionMode: 'LOCAL', targetDeviceId: 'dev-1', targetDeviceName: 'MyMac', targetDeviceOnline: true,
    }))
    store.updateSession('3', makeSession('3', {
      executionMode: 'LOCAL', targetDeviceId: 'dev-2', targetDeviceName: 'Other', targetDeviceOnline: true,
    }))
    // CLOUD 会话没有执行端概念，快照恒为空
    store.updateSession('4', makeSession('4'))
    return store
  }

  it('按 deviceId 翻动绑定会话的在线态，返回变化条数', () => {
    const store = seed()
    expect(store.applyDeviceStatus('dev-1', false)).toBe(2)
    expect(store.getSessionEntity('1')?.targetDeviceOnline).toBe(false)
    expect(store.getSessionEntity('2')?.targetDeviceOnline).toBe(false)
    // 别的设备与会话形态不受影响
    expect(store.getSessionEntity('3')?.targetDeviceOnline).toBe(true)
    expect(store.getSessionEntity('4')?.targetDeviceOnline).toBeUndefined()
  })

  it('重复应用同一状态是 no-op（变化条数 0），设备名缺省不覆盖已有值', () => {
    const store = seed()
    expect(store.applyDeviceStatus('dev-1', false)).toBe(2)
    expect(store.applyDeviceStatus('dev-1', false)).toBe(0)
    expect(store.applyDeviceStatus('dev-2', true)).toBe(0)
    expect(store.getSessionEntity('3')?.targetDeviceName).toBe('Other')
    // 上线带回设备名时补全快照
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac.local')).toBe(2)
    expect(store.getSessionEntity('1')?.targetDeviceName).toBe('MyMac.local')
  })

  it('device_status 带新设备名时同步刷新设备清单与本地工作区条目', () => {
    const store = seed()
    store.myDevices = {
      localDevices: [{
        deviceId: 'dev-1', deviceName: 'MyMac', platform: 'darwin', online: true,
        lastClientType: 'electron', clientVersion: null, defaultWorkspace: null,
        lastSeenAt: '2026-12-27 10:00:00', current: true, removable: false,
        canCreateLocal: true, executorClientType: 'electron',
      }],
      onlineClients: [],
    }
    store.localWorkspaces = [{
      workspace: '/Users/ada/proj', name: 'proj', sessionCount: 1,
      activeSessions: 1, archivedSessions: 0, lastActiveAt: '2026-12-27 10:00:00',
      targetDeviceId: 'dev-1', targetDeviceName: 'MyMac', targetDeviceOnline: true,
      executorClientType: 'electron', platform: 'darwin', shell: null, osVersion: null, isGit: null,
    }]

    expect(store.applyDeviceStatus('dev-1', true, '书房 Mac')).toBe(2)

    expect(store.myDevices.localDevices[0].deviceName).toBe('书房 Mac')
    expect(store.localWorkspaces[0].targetDeviceName).toBe('书房 Mac')
    // 名字缺省不覆盖已有值
    expect(store.applyDeviceStatus('dev-1', true)).toBe(0)
    expect(store.myDevices.localDevices[0].deviceName).toBe('书房 Mac')
  })

  it('autoApprove 快照：在线帧写入 / 缺省保持原值 / 离线清回 null', () => {
    const store = seed()
    // 帧带 true → 写入
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'cli', undefined, true)).toBe(2)
    expect(store.getSessionEntity('1')?.executorAutoApprove).toBe(true)
    // 同值 no-op
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'cli', undefined, true)).toBe(0)
    // 帧缺省（旧帧 / 终端主机帧）→ 保留原值
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'cli')).toBe(0)
    expect(store.getSessionEntity('1')?.executorAutoApprove).toBe(true)
    // 显式 false → 撤徽标
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'electron', undefined, false)).toBe(2)
    expect(store.getSessionEntity('1')?.executorAutoApprove).toBe(false)
    // 离线 → 清回 null
    expect(store.applyDeviceStatus('dev-1', false)).toBe(2)
    expect(store.getSessionEntity('1')?.executorAutoApprove).toBeNull()
  })

  it('在线态没变、只有 clientType 变了时仍然写入', () => {
    const store = seed()
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'cli')).toBe(2)
    expect(store.getSessionEntity('1')?.executorClientType).toBe('cli')
    expect(store.getSessionEntity('2')?.executorClientType).toBe('cli')
    expect(store.getSessionEntity('3')?.executorClientType).toBeUndefined()
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'cli')).toBe(0)
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', 'electron')).toBe(2)
    expect(store.getSessionEntity('1')?.executorClientType).toBe('electron')
    expect(store.getSessionEntity('1')?.targetDeviceOnline).toBe(true)
  })

  it('未绑定设备 / 空 deviceId 不动任何会话', () => {
    const store = seed()
    expect(store.applyDeviceStatus('', false)).toBe(0)
    expect(store.applyDeviceStatus('dev-unknown', false)).toBe(0)
    expect(store.getSessionEntity('1')?.targetDeviceOnline).toBe(true)
  })

  it('terminalHost 快照：在线帧写入，离线帧清回 null，帧里没带时保持原值', () => {
    // 技术方案 2026-11-18 §4.8：与 targetDeviceOnline 同帧实时同步
    const store = seed()
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', undefined, 'enabled')).toBe(2)
    expect(store.getSessionEntity('1')?.terminalHost).toBe('enabled')
    expect(store.getSessionEntity('3')?.terminalHost).toBeUndefined()
    // 同值 no-op
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', undefined, 'enabled')).toBe(0)
    // 脏值（不在契约词表内）：保持原值
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', undefined, 'dirty')).toBe(0)
    expect(store.getSessionEntity('1')?.terminalHost).toBe('enabled')
    // 在线但帧里没带（旧后端 / 降级帧）：保持原值
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac')).toBe(0)
    expect(store.getSessionEntity('1')?.terminalHost).toBe('enabled')
    // 离线帧：清回 null
    expect(store.applyDeviceStatus('dev-1', false)).toBe(2)
    expect(store.getSessionEntity('1')?.terminalHost).toBeNull()
    // 重新上线带回新值
    expect(store.applyDeviceStatus('dev-1', true, 'MyMac', undefined, 'unsupported')).toBe(2)
    expect(store.getSessionEntity('1')?.terminalHost).toBe('unsupported')
  })
})

// ===== 合并自 delete-archived.bugcheck.test.ts =====
// 删除归档会话时不能扣减活跃分组 total，且必须扣减归档分组 total（归档徽标数据源）。
function makeArchivedGroupSession(id: string, overrides: Record<string, any> = {}): any {
  return {
    id,
    agentId: '1',
    agentName: 'a',
    title: `t${id}`,
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase: 'IDLE',
    createdAt: '2026-08-01T00:00:00',
    updatedAt: '2026-08-01T00:00:00',
    messageCount: 0,
    elapsedMs: 0,
    running: false,
    ...overrides,
  }
}

/** 活跃区同分组 1 条 + 已归档区同分组 2 条。 */
async function setupArchivedDelete() {
  const store = useSessionStore()
  mockGet.mockResolvedValueOnce({
    data: {
      groups: [{
        key: 'CLOUD:临时工作区',
        label: '临时工作区',
        total: 1,
        hasMore: false,
        sessions: [makeArchivedGroupSession('1')],
      }],
    },
  })
  await store.fetchSessions()
  mockGet.mockResolvedValueOnce({
    data: {
      groups: [{
        key: 'CLOUD:临时工作区',
        label: '临时工作区',
        total: 2,
        hasMore: false,
        sessions: [makeArchivedGroupSession('9', { status: 'ARCHIVED' }), makeArchivedGroupSession('8', { status: 'ARCHIVED' })],
      }],
    },
  })
  await store.fetchArchivedSessions()
  return store
}

describe('回归（删除已归档会话的分组计数）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockDelete.mockReset()
  })

  it('对照组：删除前活跃 1、归档 2', async () => {
    const store = await setupArchivedDelete()
    expect(store.getGroupMeta('CLOUD:临时工作区')!.total).toBe(1)
    expect(store.archivedGroupMeta.get('CLOUD:临时工作区')!.total).toBe(2)
  })

  it('回归：删除归档会话不应扣减活跃分组 total', async () => {
    const store = await setupArchivedDelete()
    mockDelete.mockResolvedValueOnce({ data: undefined })
    expect(await store.deleteSession('9')).toBe(true)
    // 当前实现走 bumpGroupMetaForSession(existing, -1) → 活跃分组变成 0
    expect(store.getGroupMeta('CLOUD:临时工作区')!.total).toBe(1)
  })

  it('回归：删除归档会话应扣减归档分组 total（归档徽标数据源）', async () => {
    const store = await setupArchivedDelete()
    mockDelete.mockResolvedValueOnce({ data: undefined })
    expect(await store.deleteSession('9')).toBe(true)
    // 当前实现从不写 archivedGroupMeta → 保持 2
    expect(store.archivedGroupMeta.get('CLOUD:临时工作区')!.total).toBe(1)
  })
})


describe('会话收藏（技术方案 2026-12-23）', () => {
  const mockPatch = vi.mocked(api.patch)
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockPatch.mockReset()
  })

  it('fetchFavoriteSessions 拉取收藏列表并写入投影', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { items: [makeSession('1', { isFavorite: true }), makeSession('2', { isFavorite: true })] },
    })
    await store.fetchFavoriteSessions()
    expect(mockGet.mock.calls[0][0]).toBe('/sessions/favorites')
    expect(store.favoriteSessionIds).toEqual(['1', '2'])
    expect(store.favoriteSessions.map(s => s.id)).toEqual(['1', '2'])
    expect(store.favoritesLoaded).toBe(true)
    expect(store.getSessionEntity('1')?.isFavorite).toBe(true)
  })

  it('setSessionFavorite 收藏/取消收藏同步实体与收藏投影', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: { items: [makeSession('1', { isFavorite: true })] } })
    await store.fetchFavoriteSessions()

    mockPatch.mockResolvedValueOnce({ data: { isFavorite: true } })
    expect(await store.setSessionFavorite('2', true)).toBe(true)
    expect(mockPatch).toHaveBeenCalledWith('/sessions/2', { favorite: true })
    expect(store.getSessionEntity('2')?.isFavorite).toBe(true)
    expect(store.favoriteSessionIds).toContain('2')

    mockPatch.mockResolvedValueOnce({ data: { isFavorite: false } })
    expect(await store.setSessionFavorite('1', false)).toBe(true)
    expect(store.getSessionEntity('1')?.isFavorite).toBe(false)
    expect(store.favoriteSessionIds).toEqual(['2'])
  })

  it('收藏过滤旁路表里的会话保留完整实体，不补残缺主表实体', async () => {
    const store = useSessionStore()
    store.ensureFilterEntities([makeSession('88', { title: '搜索命中的会话', isFavorite: true })])
    expect(store.getSessionEntity('88')).toBeUndefined()
    expect(store.findFilterEntity('88')?.title).toBe('搜索命中的会话')

    mockPatch.mockResolvedValueOnce({ data: { isFavorite: true } })
    expect(await store.setSessionFavorite('88', true)).toBe(true)
    expect(store.getSessionEntity('88')?.title).toBe('搜索命中的会话')
    expect(store.getSessionEntity('88')?.isFavorite).toBe(true)
    expect(store.findFilterEntity('88')).toBeUndefined()
  })

  it('收藏按 updatedAt 倒序插入本地投影', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: {
        items: [
          makeSession('1', { isFavorite: true, updatedAt: '2026-12-03 10:00:00' }),
          makeSession('2', { isFavorite: true, updatedAt: '2026-12-01 10:00:00' }),
        ],
      },
    })
    await store.fetchFavoriteSessions()
    mockPatch.mockResolvedValueOnce({ data: { isFavorite: true } })
    await store.setSessionFavorite('3', true)
    // 新会话实体 updatedAt 为默认的 2026-08-01（早于已收藏的 '1'/'2'）-> 排在末尾
    expect(store.favoriteSessionIds).toEqual(['1', '2', '3'])
  })

  it('归档从收藏投影移除；恢复归档后重拉收藏', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { items: [makeSession('1', { isFavorite: true })] },
    })
    await store.fetchFavoriteSessions()
    mockPut.mockResolvedValueOnce({ data: {} })
    await store.archiveSession('1')
    expect(store.favoriteSessionIds).toEqual([])

    // 恢复归档：先静默重拉收藏（出现），再拉标准分组
    mockPut.mockResolvedValueOnce({ data: {} })
    mockGet.mockResolvedValueOnce({
      data: { items: [makeSession('1', { isFavorite: true })] },
    })
    mockGet.mockResolvedValueOnce({ data: { groups: [] } })
    await store.unarchiveSession('1')
    await Promise.resolve()
    expect(store.favoriteSessionIds).toEqual(['1'])
  })

  it('收藏列表在途响应不覆盖已成功的取消收藏', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: { items: [makeSession('1', { isFavorite: true })] } })
    await store.fetchFavoriteSessions()

    let resolveList: (v: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((r) => { resolveList = r }))
    const inflight = store.fetchFavoriteSessions(true)
    mockPatch.mockResolvedValueOnce({ data: { isFavorite: false } })
    expect(await store.setSessionFavorite('1', false)).toBe(true)

    resolveList({ data: { items: [makeSession('1', { isFavorite: true })] } })
    await inflight
    expect(store.favoriteSessionIds).toEqual([])
    expect(store.getSessionEntity('1')?.isFavorite).toBe(false)
  })

  it('setSessionFavorite 失败返回 false 且不改本地状态', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({ data: { items: [makeSession('1', { isFavorite: true })] } })
    await store.fetchFavoriteSessions()
    mockPatch.mockRejectedValueOnce(new Error('network'))
    expect(await store.setSessionFavorite('2', true)).toBe(false)
    expect(store.favoriteSessionIds).toEqual(['1'])
  })
})

describe('本地设备列表（会话 store）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
  })

  it('fetchMyDevices 请求失败保留上一次成功结果', async () => {
    const store = useSessionStore()
    mockGet.mockResolvedValueOnce({
      data: { localDevices: [{ deviceId: 'dev-a', deviceName: 'A', canCreateLocal: true, online: true, current: true }], onlineClients: [] },
    })
    await store.fetchMyDevices()
    expect(store.canCreateLocalDevices()).toHaveLength(1)

    mockGet.mockRejectedValueOnce(new Error('network'))
    await store.fetchMyDevices()
    expect(store.canCreateLocalDevices()).toHaveLength(1)
    expect(store.myDevices.localDevices[0].deviceId).toBe('dev-a')
  })

  it('fetchDeviceLocalWorkspaces 过期响应不覆盖当前设备列表', async () => {
    const store = useSessionStore()
    let resolveA: (v: any) => void = () => {}
    let resolveB: (v: any) => void = () => {}
    mockGet.mockImplementationOnce(() => new Promise((r) => { resolveA = r }))
    mockGet.mockImplementationOnce(() => new Promise((r) => { resolveB = r }))

    const first = store.fetchDeviceLocalWorkspaces('dev-a')
    const second = store.fetchDeviceLocalWorkspaces('dev-b')
    resolveB({ data: [{ workspace: '/remote/b', name: 'b', isDefault: true, sessionCount: 0 }] })
    await second
    resolveA({ data: [{ workspace: '/remote/a', name: 'a', isDefault: true, sessionCount: 0 }] })
    await first
    expect(store.deviceLocalWorkspaces.map((item: any) => item.workspace)).toEqual(['/remote/b'])
  })
})

// 技术方案 2026-12-29：切会话请求去重（fetchSessionDetail / refreshSideTasks / markAsRead）
describe('会话切换请求去重', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    mockGet.mockReset()
    mockPut.mockReset()
    mockPost.mockReset()
  })

  it('fetchSessionDetail 与 fetchSession 并发只发 1 次 GET，settle 后可再发', async () => {
    let resolveGet!: (v: unknown) => void
    mockGet.mockImplementationOnce(() => new Promise(r => { resolveGet = r }) as never)
    const store = useSessionStore()
    const p1 = store.fetchSessionDetail('9')
    const p2 = store.fetchSession('9')
    expect(mockGet).toHaveBeenCalledTimes(1)
    resolveGet({ data: makeSession('9') })
    const [d1, d2] = await Promise.all([p1, p2])
    expect(d1?.id).toBe('9')
    expect(d2?.id).toBe('9')

    mockGet.mockResolvedValueOnce({ data: makeSession('9') } as never)
    await store.fetchSessionDetail('9')
    expect(mockGet).toHaveBeenCalledTimes(2)
  })

  it('fetchSessionDetail reject 后清空 in-flight，下一次重新请求', async () => {
    mockGet.mockRejectedValueOnce(new Error('network'))
    const store = useSessionStore()
    await expect(store.fetchSessionDetail('9')).rejects.toThrow('network')
    mockGet.mockResolvedValueOnce({ data: makeSession('9') } as never)
    await expect(store.fetchSessionDetail('9')).resolves.toMatchObject({ id: '9' })
    expect(mockGet).toHaveBeenCalledTimes(2)
  })

  it('refreshSideTasks 在途时再调复用同一 promise；结束后 dirty 补取一次', async () => {
    let resolveFirst!: (v: unknown) => void
    mockGet.mockImplementationOnce(() => new Promise(r => { resolveFirst = r }) as never)
    mockGet.mockResolvedValueOnce({
      data: [{ id: 11, title: 's', phase: 'RUNNING', parentSessionId: 9 }],
    } as never)
    const store = useSessionStore()
    const p1 = store.refreshSideTasks('9')
    const p2 = store.refreshSideTasks('9')
    expect(mockGet).toHaveBeenCalledTimes(1)
    resolveFirst({ data: [{ id: 11, title: 's', phase: 'IDLE', parentSessionId: 9 }] })
    await Promise.all([p1, p2])
    expect(mockGet).toHaveBeenCalledTimes(2)
    await vi.waitFor(() => expect(store.getSideTasks('9')[0]?.phase).toBe('RUNNING'))
  })

  it('markAsRead fresh 调用不复用旧在途 PUT，旧 promise 收尾不误删新条目', async () => {
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1', { unread: true })] }] },
    } as never)
    const store = useSessionStore()
    await store.fetchSessions()

    let resolveA!: (v: unknown) => void
    let resolveB!: (v: unknown) => void
    mockPut.mockImplementationOnce(() => new Promise(r => { resolveA = r }) as never)
    mockPut.mockImplementationOnce(() => new Promise(r => { resolveB = r }) as never)
    const p1 = store.markAsRead('1')
    const p2 = store.markAsRead('1', { fresh: true })
    expect(mockPut).toHaveBeenCalledTimes(2)
    resolveA({ data: undefined })
    await p1
    // 旧 promise 收尾不应删掉新条目：普通调用仍复用 p2，不再发第三条 PUT
    const p3 = store.markAsRead('1')
    expect(mockPut).toHaveBeenCalledTimes(2)
    resolveB({ data: undefined })
    await Promise.all([p2, p3])
    expect(store.getSessionEntity('1')?.unread).toBe(false)
  })

  it('markAsRead 同 sid 并发只发 1 条 PUT，失败后释放可重试', async () => {
    mockGet.mockResolvedValueOnce({
      data: { groups: [{ key: 'CLOUD:临时工作区', label: '临时工作区', total: 1, hasMore: false, sessions: [makeSession('1', { unread: true })] }] },
    } as never)
    const store = useSessionStore()
    await store.fetchSessions()

    let resolvePut!: (v: unknown) => void
    mockPut.mockImplementationOnce(() => new Promise(r => { resolvePut = r }) as never)
    const p1 = store.markAsRead('1')
    const p2 = store.markAsRead('1')
    expect(mockPut).toHaveBeenCalledTimes(1)
    expect(mockPut).toHaveBeenCalledWith('/sessions/1/read')
    resolvePut({ data: undefined })
    await Promise.all([p1, p2])
    expect(store.getSessionEntity('1')?.unread).toBe(false)

    store.updateSession('1', { unread: true })
    mockPut.mockRejectedValueOnce(new Error('network'))
    await store.markAsRead('1')
    expect(store.getSessionEntity('1')?.unread).toBe(true)
    mockPut.mockResolvedValueOnce({ data: undefined })
    await store.markAsRead('1')
    expect(store.getSessionEntity('1')?.unread).toBe(false)
    expect(mockPut).toHaveBeenCalledTimes(3)
  })
})
