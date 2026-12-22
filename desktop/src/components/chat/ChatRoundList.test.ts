// @vitest-environment jsdom
// 压缩分隔线（CompactionMarker）必须排在该轮最终回复 + 它的文件变更面板之后。
// 背景：分隔线原本直接插在 finalReply 与 FileChangePanel 之间，视觉上把「一条回复」
// 和「这条回复产生的文件变更」切成两半，读起来像分隔线归属下面那块面板。
//
// 原先断言模板 AST 子节点顺序，改成真挂载断言 DOM 顺序：重构模板（换分支、加包装层）
// 只要顺序对就不会误报。
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, reactive, ref } from 'vue'
import { LOCATE_FLASH_KEY } from '../../composables/useMessageLocate'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'

vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-colorize', () => ({ colorizeCode: vi.fn(async (t: string) => t) }))

import ChatRoundList from './ChatRoundList.vue'
import type { ChatMessage, CompactionEvent, ProgressNote } from '../../types/chat'
import { mapMessagesWithFileChanges } from '../../utils/chatMessage'

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeAll(() => {
  ;(globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver ??= ResizeObserverStub
  ;(globalThis as unknown as { requestAnimationFrame?: unknown }).requestAnimationFrame ??=
    ((cb: FrameRequestCallback) => setTimeout(() => cb(performance.now()), 16) as unknown as number)
  ;(globalThis as unknown as { cancelAnimationFrame?: unknown }).cancelAnimationFrame ??=
    ((id: number) => clearTimeout(id))
})

beforeEach(() => {
  document.body.innerHTML = ''
  setActivePinia(createPinia())
})

const FILE_CHANGES = [{ path: 'a.ts', kind: 'modify', additions: 1, deletions: 0 }]

function roundMessages(withTools: boolean): ChatMessage[] {
  return [
    { id: '1', role: 'user', content: '你好', createdAt: '2026-12-10 10:00:00' },
    {
      id: '2',
      role: 'assistant',
      content: '回复一',
      createdAt: '2026-12-10 10:00:01',
      fileChanges: FILE_CHANGES,
      ...(withTools
        ? {
            toolCalls: [
              { id: 'c1', name: 'read_file', input: { path: 'a.ts' }, status: 'OK', result: 'ok' },
            ],
          }
        : {}),
    },
  ] as ChatMessage[]
}

/** 分隔线锚在该轮最终回复上：boundaryMsgId = 回复 id */
const compaction = (boundaryMsgId: string, triggerMode = 'request_start'): CompactionEvent =>
  ({
    id: `cp-${boundaryMsgId}`,
    triggerMode,
    prevBoundaryMsgId: '',
    boundaryMsgId,
    compactedMessageCount: 3,
    summaryTokens: 100,
    savedTokens: 200,
    durationMs: 10,
  }) as CompactionEvent

async function mount(
  messages: ChatMessage[],
  extra: Record<string, unknown> = {},
  locateId = ref<string | null>(null),
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(ChatRoundList as never, { messages, sending: false, sessionId: '1', ...extra } as never),
  })
  app.provide(LOCATE_FLASH_KEY, locateId)
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  for (let i = 0; i < 6; i++) {
    await nextTick()
    await new Promise((r) => setTimeout(r, 0))
  }
  return { host, unmount: () => app.unmount() }
}

/** DOM 序：a 是否早于 b */
function before(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
}

describe('压缩分隔线在文件变更之后', () => {
  for (const withTools of [false, true]) {
    it(`${withTools ? '有折叠步骤' : '无折叠步骤'}分支：分隔线排在文件变更面板之后`, async () => {
      const { host, unmount } = await mount(roundMessages(withTools), {
        compactionEvents: [compaction('2')],
      })
      const panel = host.querySelector('.file-change-panel') as HTMLElement
      const marker = host.querySelector('.compaction-marker') as HTMLElement
      expect(panel).not.toBeNull()
      expect(marker).not.toBeNull()
      expect(before(panel, marker)).toBe(true)
      unmount()
    })
  }

  it('分隔线仍只绑定该轮最终回复，不在消息之间重复出现', async () => {
    const { host, unmount } = await mount(roundMessages(false), {
      compactionEvents: [compaction('2')],
    })
    expect(host.querySelectorAll('.compaction-marker')).toHaveLength(1)
    unmount()
  })
})

describe('同一问题的执行段', () => {
  function step(id: string): ChatMessage {
    return {
      id, role: 'assistant', createdAt: '2026-12-10 10:00:01', content: '',
      toolCalls: [{ id: `c${id}`, name: 'read_file', status: 'success', isExpanded: false, argsStreaming: false }],
      segments: [{ type: 'tool', callId: `c${id}` }],
      fileChanges: [{ path: `${id}.ts`, type: 'MODIFIED', linesAdded: 1, linesDeleted: 0 }],
    }
  }

  it('空闲 → 重试等待首帧 → 占位 → 工具 → 历史接管：原答复和面板常驻，不重复提问', async () => {
    const [user, answer] = roundMessages(false)
    const props = reactive({
      sending: false,
      messages: [user, step('10'), answer],
      compactionEvents: [compaction('1'), compaction('2')],
      progressNotes: [{ id: 'n', anchorMsgId: '11', round: 1, text: '读取中' }],
    })
    const locateId = ref<string | null>(null)
    const { host, unmount } = await mount([], props, locateId)
    try {
      const oldReply = host.querySelector('#msg-2')!
      const oldPanel = host.querySelector('.file-change-panel')!
      expect(oldReply.textContent).toContain('回复一')
      expect(before(oldReply, oldPanel)).toBe(true)
      const oldSummary = host.querySelector('.steps-summary')!
      expect(oldSummary.getAttribute('aria-expanded')).toBe('false')

      props.sending = true
      await nextTick()
      expect(host.querySelector('#msg-2')).toBe(oldReply)
      expect(host.querySelector('.file-change-panel')).toBe(oldPanel)
      expect(host.querySelector('.steps-summary')).toBe(oldSummary)
      expect(host.querySelector('#msg-10')).toBeNull()
      expect(host.querySelectorAll('.message-bubble')).toHaveLength(2)

      props.messages.push({ ...answer, id: 'msg_123_assistant', content: '', fileChanges: [], toolCalls: [], segments: [] })
      await nextTick()
      expect(host.querySelector('#msg-2')).toBe(oldReply)
      expect(before(oldPanel, host.querySelector('#msg-msg_123_assistant')!)).toBe(true)
      expect(host.querySelectorAll('.steps-summary')).toHaveLength(1)
      expect(host.querySelectorAll('#msg-1')).toHaveLength(1)
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(2)

      props.messages.splice(3, 1, step('11'), step('12'), step('14'))
      await nextTick()
      expect(host.querySelector('#msg-2')).toBe(oldReply)
      expect(host.querySelectorAll('.file-change-panel')).toHaveLength(1)
      expect(before(oldPanel, host.querySelector('#msg-11')!)).toBe(true)
      expect(before(host.querySelector('.progress-note-line')!, host.querySelector('#msg-12')!)).toBe(true)

      props.messages.push({ ...answer, id: '13', content: '续答', fileChanges: [] })
      props.sending = false
      await nextTick()
      expect(host.querySelectorAll('.message-bubble.user')).toHaveLength(1)
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(2)
      expect(host.querySelectorAll('.file-change-panel')).toHaveLength(2)
      expect(host.querySelector('#msg-2')).toBe(oldReply)
      expect(host.querySelector('#msg-13')).not.toBeNull()
      expect(host.querySelector('.progress-note-line')).toBeNull()
      const summaries = host.querySelectorAll<HTMLButtonElement>('.steps-summary')
      expect(summaries).toHaveLength(2)
      expect(host.querySelector('#msg-14')).toBeNull() // 与 12 合并
      locateId.value = '14'
      await nextTick()
      expect(summaries[0].getAttribute('aria-expanded')).toBe('false')
      expect(summaries[1].getAttribute('aria-expanded')).toBe('true')
      expect(host.querySelector('#msg-10')).toBeNull()
      expect(host.querySelector('#msg-12')).not.toBeNull()
      expect(host.querySelector('#msg-14.message-locate-flash')).not.toBeNull()
      expect(host.querySelectorAll('.progress-note-line')).toHaveLength(1)
      summaries[0].click()
      await nextTick()
      expect(host.querySelectorAll('.steps-detail')).toHaveLength(2)
    } finally {
      unmount()
    }
  })

  it('答复后通知不挤掉正文、不触发续段，只有失败卡片保留（完成/取消都隐藏）', async () => {
    const messages = roundMessages(false)
    for (const status of ['COMPLETED', 'FAILED', 'CANCELLED']) {
      messages.push({
        ...messages[1], id: status,
        content: status === 'CANCELLED' ? '后台子代理（worker）已取消：后台子代理已取消' : '子任务通知',
        fileChanges: [],
        metadata: { backgroundSubagentCompletion: { status, agentType: 'worker' } },
      })
    }
    const { host, unmount } = await mount(messages)
    expect(host.querySelector('.steps-summary')).toBeNull()
    expect(host.querySelectorAll('.bg-subagent-card')).toHaveLength(1)
    expect(host.querySelector('.bg-CANCELLED')).toBeNull()
    expect(host.textContent).not.toContain('已取消')
    expect(before(host.querySelector('#msg-2')!, host.querySelector('.bg-FAILED')!)).toBe(true)
    unmount()
  })
})

describe('压缩分隔线认可见消息，而不是原始 TOOL 行', () => {
  function history(raw: Array<Record<string, unknown>>): ChatMessage[] {
    return mapMessagesWithFileChanges(raw).messages
  }

  it('边界是工具结果时，分隔线出现在所属助手步骤上', async () => {
    const messages = history([
      { id: 1, role: 'user', content: '查一下', createdAt: '2026-12-18 10:00:00' },
      { id: 2, role: 'assistant', content: '', createdAt: '2026-12-18 10:00:01', toolCalls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 3, role: 'tool', toolCallId: 'c1', content: 'file body' },
      { id: 4, role: 'assistant', content: '查完了', createdAt: '2026-12-18 10:00:02' },
    ])
    expect(messages.find(m => m.id === '2')?.absorbedToolMsgIds).toEqual(['3'])
    const { host, unmount } = await mount(messages, {
      compactionEvents: [compaction('3', 'mid_loop')],
    })
    try {
      const marker = host.querySelector('.compaction-marker')
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(1)
      expect(marker?.textContent).toContain('执行中整理上下文')
      expect(before(marker!, host.querySelector('#msg-4')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('连续工具轮里，分隔线留在吸收了该工具结果的那一步之后', async () => {
    const messages = history([
      { id: 1, role: 'user', content: '查一下', createdAt: '2026-12-18 10:00:00' },
      { id: 2, role: 'assistant', content: '', createdAt: '2026-12-18 10:00:01', toolCalls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 3, role: 'tool', toolCallId: 'c1', content: 'a' },
      { id: 4, role: 'assistant', content: '', createdAt: '2026-12-18 10:00:02', toolCalls: [{ id: 'c2', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 5, role: 'tool', toolCallId: 'c2', content: 'b' },
      { id: 6, role: 'assistant', content: '查完了', createdAt: '2026-12-18 10:00:03' },
    ])
    const { host, unmount } = await mount(messages, {
      compactionEvents: [compaction('5', 'mid_loop')],
    })
    try {
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(1)
      const summary = host.querySelector('.steps-summary') as HTMLButtonElement
      summary.click()
      await nextTick()
      expect(host.querySelector('#msg-2')).not.toBeNull()
      expect(host.querySelector('#msg-4')).not.toBeNull()
      const marker = host.querySelector('.compaction-marker')!
      expect(before(host.querySelector('#msg-2')!, host.querySelector('#msg-4')!)).toBe(true)
      expect(before(host.querySelector('#msg-4')!, marker)).toBe(true)
      expect(before(marker, host.querySelector('#msg-6')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('边界助手消息已被折叠时，仍挂在存活气泡上', async () => {
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', content: '查一下', createdAt: '2026-12-18 10:00:00' },
      {
        id: '10',
        role: 'assistant',
        content: '',
        createdAt: '2026-12-18 10:00:01',
        toolCalls: [{ id: 'c10', name: 'read_file', input: {}, status: 'success', isExpanded: false, argsStreaming: false }],
        segments: [{ type: 'tool', callId: 'c10' }],
        mergedSourceIds: ['11'],
      },
      { id: '12', role: 'assistant', content: '查完了', createdAt: '2026-12-18 10:00:02' },
    ]
    const { host, unmount } = await mount(messages, {
      compactionEvents: [compaction('11', 'mid_loop')],
    })
    try {
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(1)
      expect(host.querySelector('.compaction-marker')?.textContent).toContain('执行中整理上下文')
      expect(before(host.querySelector('.compaction-marker')!, host.querySelector('#msg-12')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('边界是用户消息时，分隔线仍在该用户气泡之后', async () => {
    const messages = history([
      { id: 1, role: 'user', content: '你好', createdAt: '2026-12-18 10:00:00' },
      { id: 2, role: 'assistant', content: '你好', createdAt: '2026-12-18 10:00:01' },
    ])
    const { host, unmount } = await mount(messages, {
      compactionEvents: [compaction('1', 'request_start')],
    })
    try {
      const marker = host.querySelector('.compaction-marker')!
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(1)
      expect(marker.textContent).toContain('回复前整理上下文')
      expect(before(host.querySelector('#msg-1')!, marker)).toBe(true)
      expect(before(marker, host.querySelector('#msg-2')!)).toBe(true)
    } finally {
      unmount()
    }
  })
})

describe('折叠段按压缩边界切分', () => {
  /** 三步工具轮 + 最终回复；压缩边界可挂在任一工具结果上 */
  function threeStepRaw(): Array<Record<string, unknown>> {
    return [
      { id: 1, role: 'user', content: '查一下', createdAt: '2026-12-18 10:00:00' },
      { id: 2, role: 'assistant', content: '', createdAt: '2026-12-18 10:01:00', toolCalls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 3, role: 'tool', toolCallId: 'c1', content: 'a' },
      { id: 4, role: 'assistant', content: '', createdAt: '2026-12-18 10:02:00', toolCalls: [{ id: 'c2', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 5, role: 'tool', toolCallId: 'c2', content: 'b' },
      { id: 6, role: 'assistant', content: '', createdAt: '2026-12-18 10:03:00', toolCalls: [{ id: 'c3', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 7, role: 'tool', toolCallId: 'c3', content: 'c' },
      { id: 8, role: 'assistant', content: '查完了', createdAt: '2026-12-18 10:04:00' },
    ]
  }

  it('边界在中间步骤：折叠条一分为二，分隔线夹在两段之间', async () => {
    const { host, unmount } = await mount(mapMessagesWithFileChanges(threeStepRaw()).messages, {
      compactionEvents: [compaction('5', 'mid_loop')],
    })
    try {
      const summaries = host.querySelectorAll('.steps-summary')
      expect(summaries).toHaveLength(2)
      expect(summaries[0].textContent).toContain('已执行 2 个步骤')
      expect(summaries[1].textContent).toContain('已执行 1 个步骤')
      const markers = host.querySelectorAll('.compaction-marker')
      expect(markers).toHaveLength(1)
      expect(before(summaries[0], markers[0])).toBe(true)
      expect(before(markers[0], summaries[1])).toBe(true)
      expect(before(summaries[1], host.querySelector('#msg-8')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('展开态共用开关：两段步骤同时展开，分隔线仍夹在段间且不重复', async () => {
    const { host, unmount } = await mount(mapMessagesWithFileChanges(threeStepRaw()).messages, {
      compactionEvents: [compaction('5', 'mid_loop')],
    })
    try {
      const summaries = host.querySelectorAll<HTMLButtonElement>('.steps-summary')
      summaries[1].click()
      await nextTick()
      expect(host.querySelector('#msg-2')).not.toBeNull()
      expect(host.querySelector('#msg-6')).not.toBeNull()
      const markers = host.querySelectorAll('.compaction-marker')
      expect(markers).toHaveLength(1)
      expect(before(host.querySelector('#msg-2')!, host.querySelector('#msg-6')!)).toBe(true)
      expect(before(host.querySelector('#msg-4')!, markers[0])).toBe(true)
      expect(before(markers[0], host.querySelector('#msg-6')!)).toBe(true)
      expect(before(markers[0], host.querySelector('#msg-8')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('分段耗时：首段从提问起算，末段含回复 updatedAt，与原整轮口径一致', async () => {
    const raw = threeStepRaw()
    ;(raw[7] as Record<string, unknown>).updatedAt = '2026-12-18 10:07:00'
    const { host, unmount } = await mount(mapMessagesWithFileChanges(raw).messages, {
      compactionEvents: [compaction('5', 'mid_loop')],
    })
    try {
      const summaries = host.querySelectorAll('.steps-summary')
      expect(summaries[0].textContent).toContain('已执行 2 个步骤，任务耗时 2分0秒')
      expect(summaries[1].textContent).toContain('已执行 1 个步骤，任务耗时 4分0秒')
    } finally {
      unmount()
    }
  })

  it('边界是最后一步：不产生空尾段，分隔线紧跟折叠条（与旧提升位等价）', async () => {
    const raw = threeStepRaw().slice(0, 4).concat([
      { id: 5, role: 'tool', toolCallId: 'c2', content: 'b' },
      { id: 8, role: 'assistant', content: '查完了', createdAt: '2026-12-18 10:03:00' },
    ])
    const { host, unmount } = await mount(mapMessagesWithFileChanges(raw).messages, {
      compactionEvents: [compaction('5', 'mid_loop')],
    })
    try {
      expect(host.querySelectorAll('.steps-summary')).toHaveLength(1)
      const markers = host.querySelectorAll('.compaction-marker')
      expect(markers).toHaveLength(1)
      expect(before(host.querySelector('.steps-summary')!, markers[0])).toBe(true)
      expect(before(markers[0], host.querySelector('#msg-8')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('边界消息不在已加载步骤里：不切段也不渲染，不错插到别的位置', async () => {
    const { host, unmount } = await mount(mapMessagesWithFileChanges(threeStepRaw()).messages, {
      compactionEvents: [compaction('999', 'mid_loop')],
    })
    try {
      expect(host.querySelectorAll('.steps-summary')).toHaveLength(1)
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(0)
    } finally {
      unmount()
    }
  })

  it('边界是提问或最终回复等非步骤消息：不切段，走原有挂点', async () => {
    const { host, unmount } = await mount(mapMessagesWithFileChanges(threeStepRaw()).messages, {
      compactionEvents: [compaction('1', 'request_start')],
    })
    try {
      expect(host.querySelectorAll('.steps-summary')).toHaveLength(1)
      const markers = host.querySelectorAll('.compaction-marker')
      expect(markers).toHaveLength(1)
      const marker = markers[0]
      expect(marker.textContent).toContain('回复前整理上下文')
      expect(before(host.querySelector('#msg-1')!, marker)).toBe(true)
      expect(before(marker, host.querySelector('.steps-summary')!)).toBe(true)
    } finally {
      unmount()
    }
  })
})

describe('执行进展播报随步骤折叠', () => {
  const note: ProgressNote = {
    id: 'n1',
    anchorMsgId: '2',
    round: 1,
    text: '正在读取文件',
    createdAt: '2026-12-10 10:00:01',
  } as ProgressNote

  it('折叠态播报只出现一次，且落在本轮最终回复之后（不跑到步骤区外）', async () => {
    const { host, unmount } = await mount(roundMessages(false), { progressNotes: [note] })
    const lines = host.querySelectorAll('.progress-note-line')
    expect(lines).toHaveLength(1)
    // 折叠态不应把播报重复渲染到展开后的步骤区（steps-detail 未展开）
    expect(host.querySelector('.steps-detail')).toBeNull()
    const finalReply = host.querySelector('#msg-2') as HTMLElement
    expect(finalReply).not.toBeNull()
    expect(before(finalReply, lines[0]!)).toBe(true)
    unmount()
  })
})

describe('子代理结果回传自动唤醒分隔提示', () => {
  it('单子代理回传唤醒：在上一轮回复后、唤醒回复前展示系统分隔条并支持点击跳转', async () => {
    const openSubagent = vi.fn()
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', content: '请不要发布生产', createdAt: '2026-12-18 14:39:00' },
      { id: '2', role: 'assistant', content: '收到，已记录纠偏要求。', createdAt: '2026-12-18 14:39:05' },
      {
        id: '3',
        role: 'assistant',
        content: '发现一个需要确认的风险：是否允许进入下一阶段？',
        createdAt: '2026-12-18 14:42:00',
        metadata: {
          backgroundReviewRunId: 'run-a',
          triggerSource: {
            type: 'subagent_result_wakeup',
            runId: 'run-a',
            subagents: [
              { eventId: 1, executionId: 11, childSessionId: 501, name: '验收风险检查', outcome: 'COMPLETED' },
            ],
          },
        },
      },
    ]
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(ChatRoundList as never, { messages, sending: false, sessionId: '1' } as never),
    })
    app.provide(LOCATE_FLASH_KEY, ref<string | null>(null))
    app.provide('openSubagent', openSubagent)
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    for (let i = 0; i < 6; i++) {
      await nextTick()
      await new Promise((r) => setTimeout(r, 0))
    }
    try {
      const dividers = host.querySelectorAll('.subagent-wakeup-divider')
      expect(dividers).toHaveLength(1)
      expect(dividers[0]!.textContent).toContain('子代理「验收风险检查」已回传结果')
      expect(dividers[0]!.textContent).toContain('自动唤醒主代理')
      expect(before(host.querySelector('#msg-2')!, dividers[0]!)).toBe(true)
      expect(before(dividers[0]!, host.querySelector('#msg-3')!)).toBe(true)

      const link = dividers[0]!.querySelector<HTMLButtonElement>('.subagent-wakeup-link')
      expect(link).not.toBeNull()
      link!.click()
      expect(openSubagent).toHaveBeenCalledWith({ childSessionId: 501, title: '验收风险检查' })
    } finally {
      app.unmount()
    }
  })

  it('同轮多子代理合并为一条分隔条；不同轮次分别展示各自触发分隔条', async () => {
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', content: '开始任务', createdAt: '2026-12-18 14:30:00' },
      { id: '2', role: 'assistant', content: '已派发子代理。', createdAt: '2026-12-18 14:30:05' },
      {
        id: '3',
        role: 'assistant',
        content: '两项结果已汇总完成。',
        createdAt: '2026-12-18 14:35:00',
        metadata: {
          backgroundReviewRunId: 'run-1',
          triggerSource: {
            type: 'subagent_result_wakeup',
            runId: 'run-1',
            subagents: [
              { eventId: 1, executionId: 1, childSessionId: 601, name: '风险检查', outcome: 'COMPLETED' },
              { eventId: 2, executionId: 2, childSessionId: 602, name: '资料整理', outcome: 'COMPLETED' },
            ],
          },
        },
      },
      {
        id: '4',
        role: 'assistant',
        content: '主代理已检查：无需处理，当前无遗留工作。',
        createdAt: '2026-12-18 14:40:00',
        metadata: {
          backgroundReviewRunId: 'run-2',
          triggerSource: {
            type: 'subagent_result_wakeup',
            runId: 'run-2',
            subagents: [
              { eventId: 3, executionId: 3, childSessionId: 603, name: '回归核对', outcome: 'COMPLETED' },
            ],
          },
        },
      },
    ]
    const { host, unmount } = await mount(messages, { hideSubagentProcess: true })
    try {
      const dividers = host.querySelectorAll('.subagent-wakeup-divider')
      expect(dividers).toHaveLength(2)
      expect(dividers[0]!.textContent).toContain('子代理「风险检查」「资料整理」已回传结果')
      expect(dividers[1]!.textContent).toContain('子代理「回归核对」已回传结果')
      // 只读分享页隐藏子代理过程入口，名称渲染为纯文本而非按钮
      expect(host.querySelector('.subagent-wakeup-link')).toBeNull()
      expect(before(dividers[0]!, host.querySelector('#msg-3')!)).toBe(true)
      expect(before(host.querySelector('#msg-3')!, dividers[1]!)).toBe(true)
      expect(before(dividers[1]!, host.querySelector('#msg-4')!)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('带折叠工具步骤的唤醒回复：分隔条位于折叠步骤与最终回复之前', async () => {
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', content: '纠偏', createdAt: '2026-12-18 14:39:00' },
      { id: '2', role: 'assistant', content: '已收到。', createdAt: '2026-12-18 14:39:05' },
      {
        id: '3',
        role: 'assistant',
        content: '',
        createdAt: '2026-12-18 14:42:00',
        toolCalls: [{ id: 'tc1', name: 'read_file', input: { path: 'a.ts' }, status: 'success', result: 'ok', isExpanded: false, argsStreaming: false }],
      },
      {
        id: '4',
        role: 'assistant',
        content: '核查完毕，无需额外动作。',
        createdAt: '2026-12-18 14:42:05',
        metadata: {
          backgroundReviewRunId: 'run-3',
          triggerSource: {
            type: 'subagent_result_wakeup',
            runId: 'run-3',
            subagents: [{ eventId: 9, executionId: 9, childSessionId: 701, name: '验收资料整理', outcome: 'COMPLETED' }],
          },
        },
      },
    ]
    const { host, unmount } = await mount(messages)
    try {
      const divider = host.querySelector('.subagent-wakeup-divider') as HTMLElement
      const steps = host.querySelector('.execution-steps-collapse') as HTMLElement
      const reply = host.querySelector('#msg-4') as HTMLElement
      expect(divider).not.toBeNull()
      expect(steps).not.toBeNull()
      expect(before(divider, steps)).toBe(true)
      expect(before(steps, reply)).toBe(true)
    } finally {
      unmount()
    }
  })

  it('普通用户消息、定时任务、信号哨兵及旧消息无元数据时不展示子代理唤醒分隔条', async () => {
    const messages: ChatMessage[] = [
      { id: '1', role: 'user', content: '【定时任务】每日检查', createdAt: '2026-12-18 10:00:00' },
      { id: '2', role: 'assistant', content: '子代理已返回结果，检查正常。', createdAt: '2026-12-18 10:00:05' },
      { id: '3', role: 'user', content: '【信号哨兵】价格变化', createdAt: '2026-12-18 11:00:00' },
      {
        id: '4',
        role: 'assistant',
        content: '已处理旧历史消息。',
        createdAt: '2026-12-18 11:00:05',
        metadata: { backgroundReviewRunId: 'legacy-without-trigger-source' },
      },
    ]
    const { host, unmount } = await mount(messages)
    try {
      expect(host.querySelectorAll('.subagent-wakeup-divider')).toHaveLength(0)
    } finally {
      unmount()
    }
  })
})

describe('实时压缩分隔线（toolCallId 锚定）', () => {
  /** 执行中真实形态：整次执行长在同一条占位气泡里，工具段与思考段交替 */
  function liveRunMessages(): ChatMessage[] {
    return [
      { id: '1', role: 'user', content: '查一下', createdAt: '2026-12-18 10:00:00' },
      {
        id: 'msg_1_assistant',
        role: 'assistant',
        content: '',
        createdAt: '2026-12-18 10:01:00',
        toolCalls: [
          { id: 'c1', name: 'read_file', input: {}, status: 'success', isExpanded: false, argsStreaming: false },
          { id: 'c2', name: 'shell', input: {}, status: 'success', isExpanded: false, argsStreaming: false },
        ],
        segments: [
          { type: 'tool', callId: 'c1' },
          { type: 'thinking', content: '继续' },
          { type: 'tool', callId: 'c2' },
        ],
      },
    ]
  }

  const liveEvent = (toolCallId: string): CompactionEvent =>
    ({ ...compaction('999', 'mid_loop'), toolCallId }) as CompactionEvent

  it('执行中占位气泡：分隔线画在拥有边界调用的工具组之后，而不是整条气泡后', async () => {
    const { host, unmount } = await mount(liveRunMessages(), {
      sending: true,
      compactionEvents: [liveEvent('c2')],
    })
    try {
      const groups = host.querySelectorAll('.tool-call-group')
      expect(groups).toHaveLength(2)
      const markers = host.querySelectorAll('.compaction-marker')
      expect(markers).toHaveLength(1)
      // 落在第二个工具组（含 c2）之后：若挂在气泡级会随内容增长漂到最新内容之后
      expect(before(groups[1], markers[0])).toBe(true)
      // 在气泡内部而非气泡之后
      expect(markers[0].closest('.message-bubble')).not.toBeNull()
    } finally {
      unmount()
    }
  })

  it('双通道互斥：事件同时带 boundaryMsgId 与 toolCallId 时只按气泡级渲染一次', async () => {
    const raw = [
      { id: 1, role: 'user', content: '查一下', createdAt: '2026-12-18 10:00:00' },
      { id: 2, role: 'assistant', content: '', createdAt: '2026-12-18 10:00:01', toolCalls: [{ id: 'c1', function: { name: 'read_file', arguments: '{}' } }] },
      { id: 3, role: 'tool', toolCallId: 'c1', content: 'a' },
      { id: 4, role: 'assistant', content: '查完了', createdAt: '2026-12-18 10:00:02' },
    ]
    const event = { ...compaction('3', 'mid_loop'), toolCallId: 'c1' } as CompactionEvent
    const { host, unmount } = await mount(mapMessagesWithFileChanges(raw).messages, {
      compactionEvents: [event],
    })
    try {
      expect(host.querySelectorAll('.compaction-marker')).toHaveLength(1)
      // 气泡级挂点：边界工具结果被吸收进助手步骤，切在折叠段间
      const marker = host.querySelector('.compaction-marker')!
      expect(before(host.querySelector('.steps-summary')!, marker)).toBe(true)
      expect(before(marker, host.querySelector('#msg-4')!)).toBe(true)
    } finally {
      unmount()
    }
  })
})
