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
const compaction = (boundaryMsgId: string): CompactionEvent =>
  ({
    id: `cp-${boundaryMsgId}`,
    triggerMode: 'request_start',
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
