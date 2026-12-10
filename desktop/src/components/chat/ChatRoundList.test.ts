// @vitest-environment jsdom
// 压缩分隔线（CompactionMarker）必须排在该轮最终回复 + 它的文件变更面板之后。
// 背景：分隔线原本直接插在 finalReply 与 FileChangePanel 之间，视觉上把「一条回复」
// 和「这条回复产生的文件变更」切成两半，读起来像分隔线归属下面那块面板。
//
// 原先断言模板 AST 子节点顺序，改成真挂载断言 DOM 顺序：重构模板（换分支、加包装层）
// 只要顺序对就不会误报。
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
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
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(ChatRoundList as never, { messages, sending: false, sessionId: '1', ...extra } as never),
  })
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
