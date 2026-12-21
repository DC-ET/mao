import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useSessionStore } from './session'
import type { ChatMessage } from '../types/chat'

vi.mock('../api', () => ({
  api: {
    get: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    post: vi.fn(),
  },
}))

/**
 * 逻辑回归用例（round2 审查修复后转正）：
 * 1. 边路任务首发：占位 key → 真实 sid 迁移用 setMessages + clearMessages 整体搬运，
 *    两个 action 都会删掉 streamingAssistantMessageIds 注册，导致首个 content_delta
 *    重新建一个 assistant 气泡——同一轮流式回复被劈成「空白气泡 + 新气泡」。
 * 2. 文本流式中点「停止」：finishInterruptedStreamingMessage 删注册后，终态重拉
 *    （不传 preserveLiveStream）把未落库的部分回复气泡整体丢弃，内容永久丢失。
 */

describe('桌面消息 store 流式气泡生命周期', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('边路会话占位→转正迁移后，流式气泡必须被复用而不是新建', () => {
    const store = useSessionStore()
    // 首发：占位 key 下乐观用户消息 + 流式占位气泡（SideChatPanel.vue:964-971）
    store.addUserMessage('tab-7', {
      id: 'side_user_1', role: 'user', content: '帮我审查', createdAt: '2026-10-12 10:00:00',
    })
    const bubble = store.ensureStreamingAssistantMessage('tab-7')
    expect(store.getMessages('tab-7')).toHaveLength(2)

    // side_session_created → watcher 迁移（SideChatPanel.vue:529-533）
    const tempMsgs = store.getMessages('tab-7')
    store.setMessages('42', [...tempMsgs])
    store.clearMessages('tab-7')

    // user_message_saved 替换乐观 ID（useStreamWS.ts:877-878）
    store.updateLastMessageId('42', 'user', '501')

    // 首个 content_delta
    store.appendDelta('42', '第一段回复')

    const msgs = store.getMessages('42')
    // 期望：['user','assistant'] 且复用迁移来的气泡。当前实际：['user','assistant','assistant']
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(msgs[1].id).toBe(bubble.id)
    expect(msgs[1].content).toContain('第一段回复')
  })

  it('CANCELLED 终态重拉不丢弃已流式输出的部分回复（服务端不落库被中止轮次）', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '写个快排', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '好的，这是快速排序实现：')

    // 服务端确认 CANCELLED（useStreamWS.ts:705）
    store.finishInterruptedStreamingMessage('9', '执行已被中止')

    // 终态重拉（useChat.ts:833 未传 preserveLiveStream）；被中止轮次 REST 不返回 assistant
    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '写个快排', createdAt: '2026-10-12 10:00:00' },
    ])

    const msgs = store.getMessages('9')
    // 期望：['user','assistant'] 部分回复保留可见。当前实际：['user']
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(msgs[1].content).toContain('快速排序')
  })

  it('message_end 先到、CANCELLED 后到：仍能把流式气泡标为中断并终结在途工具', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '整理方案', createdAt: '2026-12-21 16:06:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendToolCallStart('9', { tool_call_id: 't1', tool_name: 'shell', arguments: '{}' })
    // AgentLoop 取消收尾先发 message_end（清掉流式注册），随后才发 session_status(CANCELLED)
    store.markMessageComplete('9', {})
    store.finishInterruptedStreamingMessage('9', '执行已被中止')

    const bubble = store.getMessages('9')[1]!
    expect(bubble.interrupted).toBe(true)
    expect(bubble.toolCalls?.[0]?.status).toBe('error')
    // 新执行接管（RUNNING 换 executionId）时补 superseded，REST 重拉后整条替换不重复
    store.discardStaleStreamingBubble('9')
    expect(bubble.superseded).toBe(true)
  })

  it('message_end 后 CANCELLED 的半段正文气泡保留 interrupted、不标 superseded', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '写个快排', createdAt: '2026-12-21 16:06:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '好的，这是快速排序实现：')
    store.markMessageComplete('9', {})
    store.finishInterruptedStreamingMessage('9', '执行已被中止')
    // 新执行接管也不能把带半段正文的唯一副本标成 superseded
    store.discardStaleStreamingBubble('9')

    const bubble = store.getMessages('9')[1]!
    expect(bubble.interrupted).toBe(true)
    expect(bubble.superseded).toBeUndefined()
    expect(bubble.content).toContain('快速排序')
  })

  it('正常 COMPLETED 清掉暂存登记后，下一次取消不会误伤上一轮已完成气泡', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '你好', createdAt: '2026-12-21 16:06:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '完整回复')
    store.markMessageComplete('9', {})
    store.clearFinishedStreamingMessage('9')
    store.finishInterruptedStreamingMessage('9', '执行已被中止')

    const bubble = store.getMessages('9')[1]!
    expect(bubble.interrupted).toBeUndefined()
    expect(bubble.superseded).toBeUndefined()
  })

  it('对照组：正常完成后终态重拉按 REST 覆盖（现有行为不回退）', () => {
    const store = useSessionStore()
    store.setMessages('8', [{
      id: '200', role: 'user', content: '你好', createdAt: '2026-10-12 10:00:00',
    }])
    const bubble = store.ensureStreamingAssistantMessage('8')
    store.appendDelta('8', '完整回复')
    // 正常完成：markMessageComplete 清注册，REST 已含该 assistant
    store.markMessageComplete('8', { total_tokens: 10 })
    store.applyFetchedMessages('8', [
      { id: '200', role: 'user', content: '你好', createdAt: '2026-10-12 10:00:00' },
      { id: '201', role: 'assistant', content: '完整回复', createdAt: '2026-10-12 10:00:01' },
    ])
    const msgs = store.getMessages('8')
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(msgs[1].id).toBe('201')
    expect(bubble.content).toContain('完整回复')
  })

  // round 1 BUG-1 修复的竞态面：停止点击与服务端落库/完成广播竞态时，这一轮其实
  // 已持久化（REST 该用户消息之后的第一条助手消息正是同一回复）。中断气泡若一并
  // 保留，对话区出现「部分回复 + 完整回复」两条相同内容的气泡。
  it('同轮已落库时中断气泡是本地回显，不重复保留', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '写个快排', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '好的，这是快速排序实现：')
    store.finishInterruptedStreamingMessage('9', '执行已被中止')

    // 停止竞态：REST 里这一轮已落库（id 201）
    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '写个快排', createdAt: '2026-10-12 10:00:00' },
      { id: '201', role: 'assistant', content: '好的，这是快速排序实现：', createdAt: '2026-10-12 10:00:05' },
    ])

    const msgs = store.getMessages('9')
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(msgs[1].id).toBe('201')
    expect(msgs.filter((m) => m.role === 'assistant')).toHaveLength(1)
  })

  // round2 遗留观察：工具轮的 REST 形状是同轮两条助手消息（先落空 content 的
  // 工具调用消息，再落最终文本消息）。停止竞态下中断气泡携带最终文本，只比
  // 第一条（空 content）比不中，最终回复会展示两份（气泡 + REST 版）。
  it('同轮已落库的工具轮竞态时，携带最终文本的中断气泡也是回显', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '看下 a.txt', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendToolCallStart('9', { tool_call_id: 't1', tool_name: 'read_file', arguments: '{"path":"a.txt"}' })
    store.updateToolCallResult('9', { tool_call_id: 't1', tool_name: 'read_file', result: 'hello', status: 'success' })
    store.appendDelta('9', 'a.txt 的内容是 hello')
    store.finishInterruptedStreamingMessage('9', '执行已被中止')

    // 停止竞态：这一轮已完整落库。TOOL 结果在映射阶段合并进工具调用消息，
    // 同轮剩两条助手消息：空 content 的工具调用消息 + 最终文本消息
    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '看下 a.txt', createdAt: '2026-10-12 10:00:00' },
      {
        id: '201', role: 'assistant', content: '', createdAt: '2026-10-12 10:00:03',
        toolCalls: [{ id: 't1', name: 'read_file', status: 'success', result: 'hello', isExpanded: false, argsStreaming: false }],
      },
      { id: '202', role: 'assistant', content: 'a.txt 的内容是 hello', createdAt: '2026-10-12 10:00:05' },
    ])

    const msgs = store.getMessages('9')
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(msgs[1]!.id).toBe('201')
    expect(msgs[2]!.id).toBe('202')
    // 中断气泡是最终文本的本地副本，不得与 REST 版重复展示
    expect(msgs.filter((m) => m.interrupted === true)).toHaveLength(0)
  })

  // 上条的负向看守（round3 复审建议转正）：停止竞态也可能只落库了工具调用消息、
  // 最终文本没落库。此时气泡是最终文本的唯一副本，同轮没有任何助手消息与它内容
  // 相等，必须保留——守住「比遍同轮」不会把比较放宽成前缀/包含后误删。
  it('工具轮只落库了工具消息（最终文本未落库）时，中断气泡是唯一副本必须保留', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '看下 a.txt', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendToolCallStart('9', { tool_call_id: 't1', tool_name: 'read_file', arguments: '{"path":"a.txt"}' })
    store.updateToolCallResult('9', { tool_call_id: 't1', tool_name: 'read_file', result: 'hello', status: 'success' })
    store.appendDelta('9', 'a.txt 的内容是 hello')
    store.finishInterruptedStreamingMessage('9', '执行已被中止')

    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '看下 a.txt', createdAt: '2026-10-12 10:00:00' },
      {
        id: '201', role: 'assistant', content: '', createdAt: '2026-10-12 10:00:03',
        toolCalls: [{ id: 't1', name: 'read_file', status: 'success', result: 'hello', isExpanded: false, argsStreaming: false }],
      },
    ])

    const msgs = store.getMessages('9')
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'assistant'])
    expect(msgs[2]!.interrupted).toBe(true)
    expect(msgs[2]!.content).toBe('a.txt 的内容是 hello')
  })

  it('下一轮完成后再重拉，中止轮次的气泡按原位置插回、不重复', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '写个快排', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '半段回复')
    store.finishInterruptedStreamingMessage('9', '执行已被中止')
    // 用户又发了一轮：乐观用户消息落库后 user_message_saved 换成本身 id
    store.addUserMessage('9', {
      id: 'msg_2_user', role: 'user', content: '再写个归并', createdAt: '2026-10-12 10:01:00',
    })
    store.updateLastMessageId('9', 'user', '101')
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '归并排序实现')
    store.markMessageComplete('9', { total_tokens: 10 })

    // REST：第一轮未落库（无 assistant），第二轮已落库
    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '写个快排', createdAt: '2026-10-12 10:00:00' },
      { id: '101', role: 'user', content: '再写个归并', createdAt: '2026-10-12 10:01:00' },
      { id: '202', role: 'assistant', content: '归并排序实现', createdAt: '2026-10-12 10:01:05' },
    ])

    const msgs = store.getMessages('9')
    // 半段回复插回第一轮之后、第二轮之前，位置与内容都不丢
    expect(msgs.map((m) => m.content)).toEqual([
      '写个快排', '半段回复', '再写个归并', '归并排序实现',
    ])
  })

  // round2 审查 BUG-A：回显去重只认同轮。旧实现从本轮 user 向后找第一条 assistant
  // 时不认轮边界，会拿「下一轮已落库的回复」与本轮中断气泡比内容，两者相同即误判
  // 回显——而中断气泡是服务端不落库轮次的唯一副本，删掉即永久丢失。
  it('下一轮已落库且文本内容相同时，中止轮次的中断气泡不得被当回显删除', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '1+1=?', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '1+1=2')
    store.finishInterruptedStreamingMessage('9', '执行已被中止')
    // 用户重发同一问题，第二轮完整落库、回复内容与第一轮半段恰好相同
    store.addUserMessage('9', {
      id: 'msg_2_user', role: 'user', content: '1+1=?', createdAt: '2026-10-12 10:01:00',
    })
    store.updateLastMessageId('9', 'user', '101')
    store.ensureStreamingAssistantMessage('9')
    store.appendDelta('9', '1+1=2')
    store.markMessageComplete('9', { total_tokens: 10 })

    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '1+1=?', createdAt: '2026-10-12 10:00:00' },
      { id: '101', role: 'user', content: '1+1=?', createdAt: '2026-10-12 10:01:00' },
      { id: '202', role: 'assistant', content: '1+1=2', createdAt: '2026-10-12 10:01:05' },
    ])

    const msgs = store.getMessages('9')
    // 第一轮的中断气泡是唯一副本，必须留在原位；第二轮用 REST 版本
    expect(msgs.map((m) => m.content)).toEqual(['1+1=?', '1+1=2', '1+1=?', '1+1=2'])
    expect(msgs[1]!.interrupted).toBe(true)
    expect(msgs[3]!.id).toBe('202')
  })

  it('下一轮是已落库工具轮（content 为空）时，中止的工具轮气泡不得被当回显删除', () => {
    const store = useSessionStore()
    store.setMessages('9', [{
      id: '100', role: 'user', content: '看下 a.txt', createdAt: '2026-10-12 10:00:00',
    }])
    store.ensureStreamingAssistantMessage('9')
    store.appendToolCallStart('9', { tool_call_id: 't1', tool_name: 'read_file', arguments: '{"path":"a.txt"}' })
    store.finishInterruptedStreamingMessage('9', '执行已被中止')
    store.addUserMessage('9', {
      id: 'msg_2_user', role: 'user', content: '再看下 b.txt', createdAt: '2026-10-12 10:01:00',
    })
    store.updateLastMessageId('9', 'user', '101')
    store.ensureStreamingAssistantMessage('9')
    store.appendToolCallStart('9', { tool_call_id: 't2', tool_name: 'read_file', arguments: '{"path":"b.txt"}' })
    store.updateToolCallResult('9', { tool_call_id: 't2', tool_name: 'read_file', result: 'file b', status: 'success' })
    store.markMessageComplete('9', { total_tokens: 10 })

    // 工具轮落库 content 为空（后端 persistAssistant 写 NULL，桌面映射为 ''）：
    // 空 content 互相相等，旧实现会把第一轮的气泡误判成第二轮的回显
    store.applyFetchedMessages('9', [
      { id: '100', role: 'user', content: '看下 a.txt', createdAt: '2026-10-12 10:00:00' },
      { id: '101', role: 'user', content: '再看下 b.txt', createdAt: '2026-10-12 10:01:00' },
      {
        id: '202', role: 'assistant', content: '', createdAt: '2026-10-12 10:01:05',
        toolCalls: [{ id: 't2', name: 'read_file', status: 'success', isExpanded: false, argsStreaming: false }],
      },
    ])

    const msgs = store.getMessages('9')
    expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(msgs[1]!.interrupted).toBe(true)
    expect(msgs[1]!.toolCalls?.map((c) => c.id)).toEqual(['t1'])
    expect(msgs[3]!.toolCalls?.map((c) => c.id)).toEqual(['t2'])
  })
})

/**
 * 后端重启 / 蓝绿部署续跑的前端回归（2026-11-09）。
 *
 * 时序：旧执行在途（tracked 气泡尾部挂着 running 工具）→ 后端重启 → 前端 WS 重连、
 * subscribe 收到 session_snapshot（phase=RUNNING，但 executionId 是恢复执行的新 id）。
 *
 * 旧实现只处理 CANCELLED / FAILED 终态，RESUMING→RUNNING 的换 executionId 不在其列：
 * 旧气泡连同其中永远等不到结果的 running 调用留在尾部，新执行的 tool_call_start 又
 * 另起一条气泡——同一次调用一式两份，旧那份转圈到任务结束或刷新页面才消失。
 */
describe('部署重启续跑：旧 tracked 气泡不得与恢复执行的工具调用并存', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('换 executionId 重绑时就地终结旧气泡，恢复执行另起新气泡且不再转圈', () => {
    vi.useFakeTimers()
    try {
    const store = useSessionStore()
    store.setMessages('42', [{
      id: '100', role: 'user', content: '重新部署前后端服务', createdAt: '2026-11-09 13:46:00',
    }])
    // 旧执行：尾部落了一条正在跑的工具
    store.ensureStreamingAssistantMessage('42')
    store.appendToolCallStart('42', {
      tool_call_id: 'old-1', tool_name: 'shell', arguments: '{"command":"curl -s -o /dev/null -w \\"%{http_code}\\" http://localhost/"}',
    })
    expect(store.getMessages('42')[1]!.toolCalls?.[0]!.status).toBe('running')

    // WS 重连后 subscribe 带回恢复执行的新 executionId（crash-recovery-runner.notifyClient）
    store.discardStaleStreamingBubble('42')

    // 恢复执行重新发起同一条命令：新 id，落到新气泡。
    // 时间必须前进，否则两条占位气泡落在同一毫秒、拿到同一个 id，断言失去意义。
    vi.advanceTimersByTime(5_000)
    store.ensureStreamingAssistantMessage('42')
    store.appendToolCallStart('42', {
      tool_call_id: 'new-1', tool_name: 'shell', arguments: '{"command":"curl -s -o /dev/null -w \\"%{http_code}\\" http://localhost/"}',
    })

    const msgs = store.getMessages('42')
    // 两条气泡：旧的（已终结、带中断标记）+ 恢复执行的新气泡
    expect(msgs).toHaveLength(3)
    expect(String(msgs[1]!.id)).not.toBe(String(msgs[2]!.id))
    const oldCall = msgs[1]!.toolCalls?.[0]!
    expect(oldCall.id).toBe('old-1')
    expect(oldCall.status).toBe('error')
    expect(oldCall.summary).toBeTruthy()
    expect(msgs[1]!.interrupted).toBe(true)
    expect(msgs[1]!.superseded).toBe(true)
    // 恢复执行的调用是唯一仍在 running 的一条，结果事件能落到它身上
    const newCall = msgs[2]!.toolCalls?.[0]!
    expect(newCall.id).toBe('new-1')
    expect(newCall.status).toBe('running')

    // 恢复执行完成：就地终结，界面上不再有残留转圈
    store.updateToolCallResult('42', { tool_call_id: 'new-1', result: '200', status: 'success' })
    const running = store.getMessages('42').flatMap((m) => m.toolCalls ?? []).filter((c) => c.status === 'running')
    expect(running).toHaveLength(0)
    } finally {
      vi.useRealTimers()
    }
  })

  // 线上回归（2026-11-11 会话 2326）：续跑完成后的终态重拉，旧执行气泡此前被当作
  // 「唯一副本」保留并排在 REST 历史之后，轮次渲染取最后一条 assistant 当 finalReply，
  // 界面于是停在部署前那半截内容，真正的最终回复被折叠进「已执行 N 个步骤」。
  it('续跑完成后的终态重拉丢弃被顶掉的旧气泡，最终回复保持在最后一条', () => {
    vi.useFakeTimers()
    try {
      const store = useSessionStore()
      const user: ChatMessage = {
        id: '100', role: 'user', content: '重新部署前后端服务', createdAt: '2026-11-11 11:09:50',
      }
      store.setMessages('42', [user])

      // 旧执行：文本与 running 工具都堆在同一条 tracked 气泡里
      store.ensureStreamingAssistantMessage('42')
      store.appendDelta('42', '生产目录已更新到 7d4b395e。现在按标准流程部署')
      store.appendToolCallStart('42', { tool_call_id: 'old-1', tool_name: 'shell', arguments: '{}' })
      expect(store.getMessages('42')[1]!.toolCalls?.[0]!.status).toBe('running')

      // 蓝绿切换：WS 重连带回恢复执行的新 executionId
      store.discardStaleStreamingBubble('42')

      // 恢复执行继续产出并完成（另起一条气泡）
      vi.advanceTimersByTime(5_000)
      store.ensureStreamingAssistantMessage('42')
      store.appendDelta('42', '后端与管理后台已部署；桌面端依赖补齐后重跑成功')
      store.markMessageComplete('42', {})

      // 终态 REST：00:09 的旧内容已被续跑重新产出，最终回复 11:16:22 落库
      const fetched: ChatMessage[] = [
        user,
        { id: '201', role: 'assistant', content: '', createdAt: '2026-11-11 11:10:09' },
        { id: '202', role: 'assistant', content: '后端与管理后台已部署', createdAt: '2026-11-11 11:14:48' },
        { id: '203', role: 'assistant', content: '已完成提交、推送和部署。', createdAt: '2026-11-11 11:16:22' },
      ]
      store.applyFetchedMessages('42', fetched)

      const msgs = store.getMessages('42')
      // 旧气泡（superseded）不得追加在 REST 之后，否则会被当成 finalReply
      expect(msgs.map((m) => String(m.id))).toEqual(['100', '201', '202', '203'])
      expect(msgs[msgs.length - 1]!.content).toBe('已完成提交、推送和部署。')
      expect(msgs.some((m) => m.superseded === true)).toBe(false)
      expect(msgs.flatMap((m) => m.toolCalls ?? []).some((c) => c.status === 'running')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('已终结的工具轮次与已流出文本在旧气泡中原样保留', () => {
    const store = useSessionStore()
    store.setMessages('42', [{
      id: '100', role: 'user', content: '部署', createdAt: '2026-11-09 13:46:00',
    }])
    store.ensureStreamingAssistantMessage('42')
    store.appendDelta('42', '三端部署完成，等待旧实例排水验证。')
    store.appendToolCallStart('42', { tool_call_id: 'ok-1', tool_name: 'shell', arguments: '{"command":"echo done"}' })
    store.updateToolCallResult('42', { tool_call_id: 'ok-1', result: 'done', status: 'success' })
    store.appendToolCallStart('42', { tool_call_id: 'run-1', tool_name: 'shell', arguments: '{"command":"sleep 65"}' })

    store.discardStaleStreamingBubble('42')

    const msg = store.getMessages('42')[1]!
    expect(msg.content).toContain('三端部署完成')
    expect(msg.toolCalls?.map((c) => [c.id, c.status])).toEqual([['ok-1', 'success'], ['run-1', 'error']])
    // 已终结的调用不被改写摘要——只有中断的那条才带中断原因
    expect(msg.toolCalls![0]!.summary).toBeUndefined()
    expect(msg.toolCalls![1]!.summary).toBeTruthy()
  })

  it('无 tracked 气泡时（如未打开过的会话）空转，不影响后续流式', () => {
    const store = useSessionStore()
    store.setMessages('42', [{
      id: '100', role: 'user', content: '部署', createdAt: '2026-11-09 13:46:00',
    }])
    store.discardStaleStreamingBubble('42')
    expect(store.getMessages('42')).toHaveLength(1)

    store.ensureStreamingAssistantMessage('42')
    store.appendToolCallStart('42', { tool_call_id: 'n-1', tool_name: 'shell', arguments: '{"command":"ls"}' })
    expect(store.getMessages('42')[1]!.toolCalls?.[0]!.status).toBe('running')
  })

  // 派发和等待堆在同一条未落库气泡里时，完成通知按 spawn 锚到该气泡之后。
  // 切回会话会再 ensure 一次并重放在途 tool_call_start；若因此新建气泡，同一次等待会画两份。
  it('完成通知插在流式气泡之后时，切回会话重放仍复用原气泡', () => {
    const store = useSessionStore()
    store.addUserMessage('42', { id: 'u1', role: 'user', content: '复核', createdAt: '2026-12-02 10:00:00' })
    const streaming = store.ensureStreamingAssistantMessage('42')
    store.appendToolCallStart('42', { tool_call_id: 'spawn-1', tool_name: 'spawn_subagent', arguments: '{}' })
    store.updateToolCallResult('42', {
      tool_call_id: 'spawn-1',
      tool_name: 'spawn_subagent',
      result: JSON.stringify({ success: true, child_session_id: 42, status: 'RUNNING' }),
      status: 'success',
    })
    store.appendToolCallStart('42', {
      tool_call_id: 'wait-1',
      tool_name: 'wait_subagents',
      arguments: '{"timeout_seconds":1500}',
    })

    store.insertPersistedAssistantMessage('42', {
      id: '901',
      role: 'assistant',
      content: '后台子代理（worker）已完成 · 点击查看详情',
      createdAt: '2026-12-02 10:12:00',
      metadata: { backgroundSubagentCompletion: { childSessionId: 42, executionId: 7, status: 'COMPLETED' } },
    })

    store.ensureStreamingAssistantMessage('42')
    store.appendToolCallStart('42', {
      tool_call_id: 'wait-1',
      tool_name: 'wait_subagents',
      arguments: '{"timeout_seconds":1500}',
      elapsed_ms: 727_000,
    })
    store.appendDelta('42', '继续')

    const msgs = store.getMessages('42')
    expect(msgs.map(m => m.id)).toEqual(['u1', streaming.id, '901'])
    const waits = msgs.flatMap(m => m.toolCalls ?? []).filter(c => c.id === 'wait-1')
    expect(waits).toHaveLength(1)
    expect(waits[0]!.status).toBe('running')
    expect(streaming.content).toBe('继续')
  })

  // 实时内联（2026-12-07）：spawn 在气泡内的完成通知独立行贴底，登记条目后由气泡
  // 按 anchorRound 在轮次边界内联渲染卡片，位置与刷新后 REST 历史的落库顺序一致。
  it('spawn 在气泡内时完成通知登记内联条目：宿主为本气泡、anchor 冻结于最后已完成轮', () => {
    const store = useSessionStore()
    store.addUserMessage('42', { id: 'u1', role: 'user', content: '复核', createdAt: '2026-12-02 10:00:00' })
    const streaming = store.ensureStreamingAssistantMessage('42')
    store.appendToolCallStart('42', { tool_call_id: 'spawn-1', tool_name: 'spawn_subagent', arguments: '{}' })
    store.updateToolCallResult('42', {
      tool_call_id: 'spawn-1',
      tool_name: 'spawn_subagent',
      result: JSON.stringify({ success: true, child_session_id: 42, status: 'RUNNING' }),
      status: 'success',
    })
    // reviewer 完成前，主线第 1 轮（git diff 等）已落库（round_end 先于落库完成才发出）
    store.markRoundCompleted('42', 1)

    store.insertPersistedAssistantMessage('42', {
      id: '901',
      role: 'assistant',
      content: '后台子代理（worker）已完成 · 点击查看详情',
      createdAt: '2026-12-02 10:12:00',
      metadata: { backgroundSubagentCompletion: { childSessionId: 42, executionId: 7, status: 'COMPLETED' } },
    })

    // 独立行按既有规则插在气泡之后（贴底），由内联条目接管渲染
    expect(store.getMessages('42').map(m => m.id)).toEqual(['u1', streaming.id, '901'])
    const entries = store.getLiveBackgroundNotices('42', streaming.id)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      messageId: '901',
      hostBubbleId: streaming.id,
      anchorRound: 1,
      meta: { childSessionId: 42, status: 'COMPLETED' },
    })
    expect(store.getLiveNoticeClaimedMessageIds('42')).toContain('901')
  })

  it('流式气泡之后出现新的用户消息时仍另起一条气泡', () => {
    const store = useSessionStore()
    store.addUserMessage('42', { id: 'u1', role: 'user', content: '第一轮', createdAt: '2026-12-02 10:00:00' })
    const first = store.ensureStreamingAssistantMessage('42')
    store.appendDelta('42', '回复')
    store.addUserMessage('42', { id: 'u2', role: 'user', content: '第二轮', createdAt: '2026-12-02 10:05:00' })
    const second = store.ensureStreamingAssistantMessage('42')
    expect(first.content).toBe('回复')

    const msgs = store.getMessages('42')
    expect(msgs).toHaveLength(4)
    expect(msgs.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(msgs[1]!.content).toBe('回复')
    expect(msgs[3]!.content).toBe('')
    expect(second.content).toBe('')
  })

  // 设置页会卸掉会话页。回来时执行中的历史重拉把已落库的工具轮接在流式气泡前面，
  // 气泡里已经有同一段正文和同一批工具，于是各画两遍。
  const PLAN = '我会以这份 Word 样例为底稿，把当前在榜的 7 份交底书分别做成独立的 docx。'

  function settledTool(id: string, name: string) {
    return { id, name, status: 'success' as const, isExpanded: false, argsStreaming: false }
  }

  it('续跑原文引用前次答复，重拉历史和复用流式气泡都保留旧答复', () => {
    const store = useSessionStore()
    const history = [
      { id: '100', role: 'user' as const, content: '核实结果', createdAt: '2026-12-02 14:31:00' },
      { id: '101', role: 'assistant' as const, content: '检查通过', createdAt: '2026-12-02 14:32:00' },
    ]
    store.setMessages('3511', history)
    store.appendDelta('3511', '上次的结论是「检查通过」。')
    const live = store.ensureStreamingAssistantMessage('3511')
    expect(store.getMessages('3511').map(m => m.id)).toEqual(['100', '101', live.id])
    store.applyFetchedMessages('3511', history, { preserveStreamingAssistant: true })
    expect(store.getMessages('3511').map(m => m.id)).toEqual(['100', '101', live.id])
  })

  it('执行中重拉历史时，去掉已被流式气泡包含的工具轮快照', () => {
    const store = useSessionStore()
    store.addUserMessage('3511', { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' })
    const live = store.ensureStreamingAssistantMessage('3511')
    store.appendDelta('3511', PLAN)
    store.appendToolCallStart('3511', { tool_call_id: 'search-1', tool_name: 'search', arguments: '{}' })
    store.updateToolCallResult('3511', { tool_call_id: 'search-1', result: 'ok', status: 'success' })
    store.appendToolCallStart('3511', { tool_call_id: 'shell-1', tool_name: 'shell', arguments: '{}' })
    store.updateToolCallResult('3511', { tool_call_id: 'shell-1', result: 'ok', status: 'success' })
    store.appendToolCallStart('3511', { tool_call_id: 'edit-1', tool_name: 'edit_file', arguments: '{}' })

    store.applyFetchedMessages('3511', [
      { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' },
      {
        id: '900', role: 'assistant', content: PLAN, createdAt: '2026-12-02 14:32:00',
        toolCalls: [settledTool('search-1', 'search'), settledTool('shell-1', 'shell')],
      },
      {
        id: '901', role: 'assistant', content: '', createdAt: '2026-12-02 14:33:00',
        toolCalls: [settledTool('shell-2', 'shell')],
      },
    ], { preserveStreamingAssistant: true })

    const msgs = store.getMessages('3511')
    // shell-2 气泡里还没有，这份快照留着；900 的正文和工具都已在气泡里，拿掉
    expect(msgs.map(m => m.id)).toEqual(['u1', '901', live.id])
    expect(msgs.filter(m => (m.content ?? '').includes('Word 样例'))).toHaveLength(1)
    const search = msgs.flatMap(m => m.toolCalls ?? []).filter(c => c.id === 'search-1')
    expect(search).toHaveLength(1)
    expect(live.toolCalls?.some(c => c.id === 'edit-1' && c.status === 'running')).toBe(true)
  })

  it('快照已经接在气泡前面时，回到会话复用气泡会把它拿掉', () => {
    const store = useSessionStore()
    store.addUserMessage('3511', { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' })
    const live = store.ensureStreamingAssistantMessage('3511')
    store.appendDelta('3511', PLAN)
    store.appendToolCallStart('3511', { tool_call_id: 'search-1', tool_name: 'search', arguments: '{}' })
    store.updateToolCallResult('3511', { tool_call_id: 'search-1', result: 'ok', status: 'success' })
    store.appendToolCallStart('3511', { tool_call_id: 'edit-1', tool_name: 'edit_file', arguments: '{}' })
    const current = store.getMessages('3511')
    store.setMessages('3511', [
      current[0]!,
      {
        id: '900', role: 'assistant', content: PLAN, createdAt: '2026-12-02 14:32:00',
        toolCalls: [settledTool('search-1', 'search')],
      },
      current[1]!,
    ])

    store.ensureStreamingAssistantMessage('3511')

    const msgs = store.getMessages('3511')
    expect(msgs.map(m => m.id)).toEqual(['u1', live.id])
    expect(msgs.filter(m => (m.content ?? '').includes('Word 样例'))).toHaveLength(1)
    expect(msgs.flatMap(m => m.toolCalls ?? []).map(c => c.id)).toEqual(['search-1', 'edit-1'])
  })

  it('被删快照带有 REST 播报锚点时，播报转由当前流式气泡接管', () => {
    const store = useSessionStore()
    store.addUserMessage('3511', { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' })
    const live = store.ensureStreamingAssistantMessage('3511')
    store.appendDelta('3511', PLAN)
    store.appendToolCallStart('3511', { tool_call_id: 'search-1', tool_name: 'search', arguments: '{}' })
    store.updateToolCallResult('3511', { tool_call_id: 'search-1', result: 'ok', status: 'success' })
    // 首屏先拉到播报、消息锚点尚未加载；它此时不是 WS origin 的实时条目。
    store.setProgressNotes('3511', [{ id: '7', text: '已找到样例，接下来整理结构。', round: 1, anchorMsgId: '900' }])

    store.applyFetchedMessages('3511', [
      { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' },
      {
        id: '900', role: 'assistant', content: PLAN, createdAt: '2026-12-02 14:32:00',
        toolCalls: [settledTool('search-1', 'search')],
      },
    ], { preserveStreamingAssistant: true })

    expect(store.getMessages('3511').map(m => m.id)).toEqual(['u1', live.id])
    expect(store.getLiveProgressNote('3511', live.id)?.text).toBe('已找到样例，接下来整理结构。')
  })

  it('上一轮回复和后台完成通知不会被当成工具轮快照拿掉', () => {
    const store = useSessionStore()
    store.addUserMessage('3511', { id: 'u0', role: 'user', content: '上一问', createdAt: '2026-12-02 14:00:00' })
    store.addAssistantMessage('3511', {
      id: '800', role: 'assistant', content: PLAN, createdAt: '2026-12-02 14:01:00',
      toolCalls: [settledTool('old-1', 'search')],
    })
    store.addUserMessage('3511', { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' })
    const live = store.ensureStreamingAssistantMessage('3511')
    store.appendDelta('3511', PLAN)
    store.appendToolCallStart('3511', { tool_call_id: 'search-1', tool_name: 'search', arguments: '{}' })
    store.updateToolCallResult('3511', { tool_call_id: 'search-1', result: 'ok', status: 'success' })

    store.applyFetchedMessages('3511', [
      { id: 'u0', role: 'user', content: '上一问', createdAt: '2026-12-02 14:00:00' },
      {
        id: '800', role: 'assistant', content: PLAN, createdAt: '2026-12-02 14:01:00',
        toolCalls: [settledTool('old-1', 'search')],
      },
      { id: 'u1', role: 'user', content: '整理成交底书', createdAt: '2026-12-02 14:31:00' },
      {
        id: '901', role: 'assistant', content: '后台子代理（worker）已完成', createdAt: '2026-12-02 14:32:00',
        metadata: { backgroundSubagentCompletion: { childSessionId: 9, executionId: 1, status: 'COMPLETED' } },
      },
    ], { preserveStreamingAssistant: true })

    expect(store.getMessages('3511').map(m => m.id)).toEqual(['u0', '800', 'u1', '901', live.id])
  })
})
