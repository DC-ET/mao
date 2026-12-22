import { describe, expect, it } from 'vitest'
import { createMessageRuntimeModule } from './messages'
import { mapProgressNotes } from '../../utils/chatMessage'

/**
 * 执行进展播报的 store 侧口径（2026-11-30 §3.5.2）：
 * - 实时事件与 REST 首屏按 note id 天然去重（同一条播报不会同屏两份）；
 * - 实时节点只取 WS origin 集合中「id 最大且未被历史通道认领」的一条——锚点消息已随
 *   REST 历史加载时必须让位给 ChatRoundList 的历史节点，否则执行中刷新后同屏两份；
 * - REST 历史里锚点不在最近 5 轮窗口的旧播报仍是历史数据，不能被新执行气泡接管。
 */
function makeStore() {
  return createMessageRuntimeModule({
    getActiveSessionId: () => '11',
    syncSideTaskPendingCount: () => {},
    syncSessionPendingCount: () => {},
  })
}

const NOTE_A = { id: '1', text: '正在编译', round: 15, anchorMsgId: '800' }
const NOTE_B = { id: '2', text: '正在打包', round: 16, anchorMsgId: '810' }

describe('progress note store', () => {
  it('mapProgressNotes 收敛类型并丢弃空文本 / 空 id 条目', () => {
    expect(mapProgressNotes([
      { id: 7, text: '正在查日志', round: 16, anchorMsgId: 900 },
      { id: 8, text: '  ', round: 16, anchorMsgId: 900 },
      { text: '没有 id', round: 16 },
      { id: 9, text: '无锚点', round: 16, anchorMsgId: null, createdAt: '2026-11-30T10:01' },
    ])).toEqual([
      { id: '7', text: '正在查日志', round: 16, anchorMsgId: '900', createdAt: undefined },
      { id: '9', text: '无锚点', round: 16, anchorMsgId: null, createdAt: '2026-11-30T10:01' },
    ])
    expect(mapProgressNotes(null)).toEqual([])
  })

  it('实时通道（allowEmptyId）保留落库失败的空 id 播报，历史通道照旧丢弃', () => {
    // WS 侧落库失败 → 后端发 id=null；实时节点必须照样显示（仅实时可见，不进历史）
    expect(mapProgressNotes([{ id: null, text: '落库失败仍可见', round: 16, anchorMsgId: null }], true)).toEqual([
      { id: '', text: '落库失败仍可见', round: 16, anchorMsgId: null, createdAt: undefined },
    ])
    // REST 首屏不可能出现空 id 条目（落库失败就没有历史行），继续丢弃
    expect(mapProgressNotes([{ id: null, text: '落库失败仍可见', round: 16, anchorMsgId: null }])).toEqual([])
  })

  it('实时 upsert 与 REST 首屏按 id 去重，条数不翻倍', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.upsertProgressNote('11', NOTE_B)
    // REST 首屏带回同样两条（顺序任意）：合并后仍两条
    store.setProgressNotes('11', [NOTE_B, NOTE_A])
    expect(store.getProgressNotes('11').map(n => n.id)).toEqual(['1', '2'])
  })

  it('锚点消息未加载时实时节点显示最新一条', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.upsertProgressNote('11', NOTE_B)
    // 本地只有合成 id 的流式气泡，锚点消息（800/810）都不在已加载列表里
    expect(store.getLiveProgressNote('11')?.id).toBe('2')
  })

  it('实时气泡保留全部未认领播报，新播报不挤掉上一条', () => {
    const store = makeStore()
    const bubble = store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.upsertProgressNote('11', NOTE_B)
    expect(store.getLiveProgressNotes('11', bubble.id).map(n => n.id)).toEqual(['1', '2'])
  })

  it('锚点消息已加载（执行中刷新）时实时节点让位，返回更早的未认领条目', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.upsertProgressNote('11', NOTE_B)
    store.appendMessage('11', {
      id: '810', sessionId: '11', role: 'assistant', content: '', createdAt: '2026-11-30 10:02:00',
    } as never)
    // 810 已被 REST 历史认领 → 由 ChatRoundList 历史节点渲染；实时节点退回 800 那条
    expect(store.getLiveProgressNote('11')?.id).toBe('1')
    store.appendMessage('11', {
      id: '800', sessionId: '11', role: 'assistant', content: '', createdAt: '2026-11-30 10:01:00',
    } as never)
    expect(store.getLiveProgressNote('11')).toBeNull()
  })

  it('落库失败的空 id 播报合成键，不撞任何历史条目', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', { id: '', text: '仅实时可见', round: 16, anchorMsgId: null })
    store.upsertProgressNote('11', { id: '', text: '仅实时可见', round: 16, anchorMsgId: null })
    expect(store.getProgressNotes('11')).toHaveLength(1)
    // 空锚点永不被历史认领 → 实时节点可用
    expect(store.getLiveProgressNote('11')?.text).toBe('仅实时可见')
  })

  it('REST 历史播报不会因为锚点不在首屏而变成实时播报', () => {
    const store = makeStore()
    // 消息首屏只回最近 5 轮，但 progressNotes 会回最近 200 条：旧播报锚点不在当前窗口。
    store.setProgressNotes('11', [NOTE_A])
    expect(store.isProgressNoteLive('11')).toBe(false)
    expect(store.getLiveProgressNote('11')).toBeNull()

    // 新执行从 round=1 开始，不能接管旧执行 round=15 的历史播报。
    const bubble = store.ensureStreamingAssistantMessage('11')
    store.setLiveRound('11', 1)
    store.appendThinkingDelta('11', '新执行思考')
    store.appendToolCallStart('11', { tool_call_id: 't1', tool_name: 'shell', arguments: '{}' })
    expect(store.getLiveProgressNote('11', bubble.id)).toBeNull()
    // 历史数据仍保留，等用户加载更早消息、锚点进入窗口后由 ChatRoundList 内联。
    expect(store.getProgressNotes('11').map(n => n.id)).toEqual(['1'])
  })

  it('没有明确宿主的 WS 播报只保留为历史数据，不通配到当前气泡', () => {
    const store = makeStore()
    store.upsertProgressNote('11', NOTE_A)
    expect(store.isProgressNoteLive('11')).toBe(false)
    expect(store.getLiveProgressNote('11')).toBeNull()

    const bubble = store.ensureStreamingAssistantMessage('11')
    expect(store.getLiveProgressNote('11', bubble.id)).toBeNull()
    expect(store.getProgressNotes('11').map(n => n.id)).toEqual(['1'])
  })

  it('message_end 后到达的播报绑定已完成气泡，新执行气泡不继承', async () => {
    const store = makeStore()
    const first = store.ensureStreamingAssistantMessage('11')
    store.markMessageComplete('11', {})
    store.upsertProgressNote('11', NOTE_A)
    expect(store.getLiveProgressNote('11', first.id)?.id).toBe('1')

    await new Promise(resolve => setTimeout(resolve, 2))
    const second = store.ensureStreamingAssistantMessage('11')
    expect(second.id).not.toBe(first.id)
    expect(store.getLiveProgressNote('11', second.id)).toBeNull()
  })

  it('旧实时播报未认领时，新执行中的 REST 刷新不能把它改绑到新气泡', async () => {
    const store = makeStore()
    const first = store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.markMessageComplete('11', {})

    await new Promise(resolve => setTimeout(resolve, 2))
    const second = store.ensureStreamingAssistantMessage('11')
    store.setLiveRound('11', 1)
    store.setProgressNotes('11', [NOTE_A])
    expect(store.getLiveProgressNote('11', first.id)?.id).toBe('1')
    expect(store.getLiveProgressNote('11', second.id)).toBeNull()
  })

  it('REST 快照早于 WS 时保留未认领的实时播报，锚点落地后收回', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    // 模拟请求先发出、WS 播报后到：REST 快照还没带回这条，但不能把实时条目覆盖没了。
    store.setProgressNotes('11', [])
    expect(store.isProgressNoteLive('11')).toBe(true)
    expect(store.getLiveProgressNote('11')?.id).toBe('1')

    store.appendMessage('11', {
      id: '800', sessionId: '11', role: 'assistant', content: '', createdAt: '2026-11-30 10:01:00',
    } as never)
    expect(store.getLiveProgressNote('11')).toBeNull()
    expect(store.isProgressNoteLive('11')).toBe(false)
  })

  it('锚点先于 REST 播报快照落地时，WS 条目仍保留到历史节点接管', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.applyFetchedMessages('11', [{
      id: '800', sessionId: '11', role: 'assistant', content: '', createdAt: '2026-11-30 10:01:00',
    } as never])
    expect(store.isProgressNoteLive('11')).toBe(false)

    // 请求先发出、progressNotes 查询早于落库：messages 已带锚点，但快照还没带播报。
    store.setProgressNotes('11', [])
    expect(store.getProgressNotes('11').map(n => n.id)).toEqual(['1'])
    expect(store.getLiveProgressNote('11')).toBeNull()
  })

  it('实时播报驻留标记：message_end 不清（空窗由它兜），历史认领与清理路径收回', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    // 实时事件到达即置位：message_end 只把会话流式标清零，不会自动重拉消息
    store.upsertProgressNote('11', NOTE_A)
    expect(store.isProgressNoteLive('11')).toBe(true)

    // REST 首屏带回这条但锚点尚未加载：继续驻留，避免执行中刷新闪丢。
    store.setProgressNotes('11', [NOTE_A])
    expect(store.isProgressNoteLive('11')).toBe(true)
    store.appendMessage('11', {
      id: '800', sessionId: '11', role: 'assistant', content: '', createdAt: '2026-11-30 10:01:00',
    } as never)
    expect(store.getLiveProgressNote('11')).toBeNull()
    expect(store.isProgressNoteLive('11')).toBe(false)

    // 清理路径收回
    store.upsertProgressNote('11', NOTE_A)
    store.purgeSessionRuntime('11')
    expect(store.isProgressNoteLive('11')).toBe(false)
    store.upsertProgressNote('11', NOTE_A)
    store.reset()
    expect(store.isProgressNoteLive('11')).toBe(false)
  })

  it('全局重置清掉执行宿主，新气泡创建前到达的播报不能绑定旧生命周期', () => {
    const store = makeStore()
    store.ensureStreamingAssistantMessage('11')
    store.reset()
    store.upsertProgressNote('11', NOTE_A)
    expect(store.isProgressNoteLive('11')).toBe(false)

    const bubble = store.ensureStreamingAssistantMessage('11')
    expect(store.getLiveProgressNote('11', bubble.id)).toBeNull()
  })

  it('会话清理与全局重置都清掉播报缓存', () => {
    const store = makeStore()
    store.upsertProgressNote('11', NOTE_A)
    store.purgeSessionRuntime('11')
    expect(store.getProgressNotes('11')).toEqual([])

    store.upsertProgressNote('11', NOTE_A)
    store.reset()
    expect(store.getProgressNotes('11')).toEqual([])
  })

  it('round_start 写入的轮次给后续思考、正文和工具 segment 打标', () => {
    const store = makeStore()
    store.setLiveRound('11', 15)
    store.appendThinkingDelta('11', '十五轮思考')
    store.appendToolCallStart('11', { tool_call_id: 't15', tool_name: 'shell', arguments: '{}' })
    store.appendDelta('11', '十五轮正文')
    store.setLiveRound('11', 16)
    store.appendThinkingDelta('11', '十六轮思考')
    store.appendToolCallStart('11', { tool_call_id: 't16', tool_name: 'shell', arguments: '{}' })
    store.appendDelta('11', '十六轮正文')

    expect(store.getMessages('11').at(-1)?.segments).toEqual([
      { type: 'thinking', content: '十五轮思考', round: 15 },
      { type: 'tool', callId: 't15', round: 15 },
      { type: 'text', content: '十五轮正文', round: 15 },
      { type: 'thinking', content: '十六轮思考', round: 16 },
      { type: 'tool', callId: 't16', round: 16 },
      { type: 'text', content: '十六轮正文', round: 16 },
    ])
  })

  it('全局重置清掉轮次，下一执行首帧不会继承旧 round', () => {
    const store = makeStore()
    store.setLiveRound('11', 15)
    store.appendDelta('11', '旧执行')
    expect(store.getMessages('11').at(-1)?.segments).toEqual([{ type: 'text', content: '旧执行', round: 15 }])

    store.reset()
    store.appendDelta('11', '新执行')
    expect(store.getMessages('11').at(-1)?.segments).toEqual([{ type: 'text', content: '新执行' }])
  })

  it('工具结果兜底创建 segment 时也带上当前轮次', () => {
    const store = makeStore()
    store.setLiveRound('11', 16)
    store.updateToolCallResult('11', { tool_call_id: 't16', tool_name: 'shell', result: '{}', status: 'success' })
    expect(store.getMessages('11').at(-1)?.segments).toEqual([{ type: 'tool', callId: 't16', round: 16 }])
  })

  it('实时播报绑定触发气泡，message_end 后仍认原气泡，新执行气泡不继承', async () => {
    const store = makeStore()
    const first = store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    expect(store.getLiveProgressNoteHostId('11')).toBe(first.id)
    expect(store.getLiveProgressNote('11', first.id)?.id).toBe('1')
    expect(store.getLiveProgressNote('11', 'another-assistant')).toBeNull()

    store.markMessageComplete('11', {})
    expect(store.getLiveProgressNoteHostId('11')).toBe(first.id)
    expect(store.getLiveProgressNote('11', first.id)?.id).toBe('1')

    // 本地气泡 id 用毫秒时间戳，跨过同一毫秒后再建新执行气泡
    await new Promise(resolve => setTimeout(resolve, 2))
    const second = store.ensureStreamingAssistantMessage('11')
    expect(second.id).not.toBe(first.id)
    expect(store.getLiveProgressNote('11', second.id)).toBeNull()
  })

  it('REST 未认领时保留实时宿主，锚点落地与全局清理才解绑', () => {
    const store = makeStore()
    const host = store.ensureStreamingAssistantMessage('11')
    store.upsertProgressNote('11', NOTE_A)
    store.setProgressNotes('11', [NOTE_A])
    expect(store.getLiveProgressNoteHostId('11')).toBe(host.id)

    store.appendMessage('11', {
      id: '800', sessionId: '11', role: 'assistant', content: '', createdAt: '2026-11-30 10:01:00',
    } as never)
    expect(store.getLiveProgressNoteHostId('11')).toBeNull()

    // 锚点消息插在气泡后面并没有换一轮执行。同一轮继续复用原气泡，
    // 新播报仍挂在这条回复上；另起气泡要等本轮登记被 message_end 清掉。
    const second = store.ensureStreamingAssistantMessage('11')
    expect(second.id).toBe(host.id)
    store.upsertProgressNote('11', NOTE_B)
    expect(store.getLiveProgressNoteHostId('11')).toBe(host.id)
    store.reset()
    expect(store.getLiveProgressNoteHostId('11')).toBeNull()
  })
})
