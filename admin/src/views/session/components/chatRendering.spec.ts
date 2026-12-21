import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import MessageGroup from './MessageGroup.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import ToolCallGroup from './ToolCallGroup.vue'
import CompactionMarker from './CompactionMarker.vue'
import ProgressNoteLine from './ProgressNoteLine.vue'
import type { ChatMessage, CompactionEvent, ProgressNote, ToolCall } from '../types/chat'

vi.mock('./ToolCallCard.vue', async () => {
  const { h } = await import('vue')
  return {
    default: {
      name: 'ToolCallCard',
      props: { toolCall: { type: Object, required: true }, standalone: { type: Boolean, default: false } },
      emits: ['open-subagent', 'open-file'],
      setup(props: { toolCall: ToolCall; standalone: boolean }, { emit }: { emit: (event: string, value: unknown) => void }) {
        return () => h('div', {
          class: 'tool-card-stub',
          'data-standalone': String(props.standalone),
          'data-call-id': props.toolCall.id
        }, [
          h('button', { class: 'open-subagent-stub', onClick: () => emit('open-subagent', { childSessionId: 42, title: '子任务' }) }, 'subagent'),
          h('button', { class: 'open-file-stub', onClick: () => emit('open-file', 'src/a.ts') }, 'file')
        ])
      }
    }
  }
})

const mounted: App[] = []

function mount(component: unknown, props: Record<string, unknown>): HTMLElement {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const app = createApp(component as never, props)
  app.component('el-icon', { template: '<span><slot /></span>' })
  app.component('el-image', { template: '<span><slot /></span>' })
  app.mount(container)
  mounted.push(app)
  return container
}

afterEach(() => {
  for (const app of mounted.splice(0)) app.unmount()
  document.body.innerHTML = ''
})

function assistant(id: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role: 'assistant', content: '', createdAt: '2026-10-23T10:00:00', ...extra }
}

function toolMessage(id: string, callId: string, status: ToolCall['status'] = 'success'): ChatMessage {
  return assistant(id, {
    toolCalls: [{ id: callId, name: 'read_file', status, isExpanded: false }],
    segments: [{ type: 'tool', callId }]
  })
}

const user: ChatMessage = { id: 'u1', role: 'user', content: 'run', createdAt: '2026-10-23T10:00:00' }

describe('progress note and compaction marker components', () => {
  it('renders note markdown with stable selector', async () => {
    const note: ProgressNote = { id: 'n1', text: '**正在检查**', round: 1, anchorMsgId: 'a1' }
    const container = mount(ProgressNoteLine, { note })
    await nextTick()
    expect(container.querySelector('.progress-note-line strong')?.textContent).toBe('正在检查')
  })

  it('renders compaction mode and saved tokens', async () => {
    const event: CompactionEvent = {
      id: 'c1', triggerMode: 'mid_loop', prevBoundaryMsgId: 'a0', boundaryMsgId: 'a1',
      compactedMessageCount: 4, summaryTokens: 100, savedTokens: 1500, durationMs: 10
    }
    const container = mount(CompactionMarker, { event })
    await nextTick()
    expect(container.querySelector('.compaction-marker')?.textContent).toContain('执行中整理上下文')
    expect(container.textContent).toContain('约节省 1.50k tokens')
    expect(container.querySelector('[role="status"]')).not.toBeNull()
  })
})

describe('ThinkingBlock', () => {
  it('shows streaming label and latest preview, then expands full text', async () => {
    const container = mount(ThinkingBlock, { thinking: `${'a'.repeat(2100)}TAIL`, streaming: true })
    await nextTick()
    expect(container.querySelector('.thinking-label')?.textContent).toBe('思考中...')
    expect(container.querySelector('.thinking-preview')?.textContent).toContain('TAIL')
    expect(container.querySelector('.thinking-preview')?.textContent?.length).toBe(2000)
    ;(container.querySelector('.thinking-header') as HTMLElement).click()
    await nextTick()
    expect(container.querySelector('.thinking-content')?.textContent).toContain('TAIL')
    expect(container.querySelector('.thinking-header')?.getAttribute('aria-expanded')).toBe('true')
  })
})

describe('ToolCallGroup', () => {
  const call: ToolCall = { id: 'c1', name: 'read_file', status: 'success', isExpanded: false }

  it('renders one standalone card without duplicate group header', async () => {
    const container = mount(ToolCallGroup, { toolCalls: [call] })
    await nextTick()
    expect(container.querySelector('.tool-card-stub')?.getAttribute('data-standalone')).toBe('true')
    expect(container.querySelector('.group-header')).toBeNull()
  })

  it('shows multi-call status, elapsed timer and forwards events', async () => {
    const onOpenFile = vi.fn()
    const onOpenSubagent = vi.fn()
    const container = mount(ToolCallGroup, {
      toolCalls: [
        { ...call, id: 'c1', status: 'running', startedAtMs: Date.now() - 5000 },
        { ...call, id: 'c2', name: 'read_file' }
      ],
      onOpenFile,
      onOpenSubagent
    })
    await nextTick()
    expect(container.querySelector('.group-status-label')?.textContent).toBe('执行中')
    expect(container.querySelector('.group-elapsed')?.textContent).toBe('00:05')
    ;(container.querySelector('.group-header') as HTMLElement).click()
    await nextTick()
    expect(container.querySelectorAll('.tool-card-stub')).toHaveLength(2)
    ;(container.querySelector('.open-file-stub') as HTMLElement).click()
    ;(container.querySelector('.open-subagent-stub') as HTMLElement).click()
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts')
    expect(onOpenSubagent).toHaveBeenCalledWith(42)
  })
})

describe('MessageGroup round rendering', () => {
  it('collapses history with step/duration and renders merged anchors once when expanded', async () => {
    const notes: ProgressNote[] = [
      { id: 'n-merged', text: 'merged anchor', round: 1, anchorMsgId: 'a2' },
      { id: 'n-final', text: 'final anchor', round: 1, anchorMsgId: 'reply' }
    ]
    const events: CompactionEvent[] = [{
      id: 'c-merged', triggerMode: 'mid_loop', prevBoundaryMsgId: 'a1', boundaryMsgId: 'a2',
      compactedMessageCount: 2, summaryTokens: 10, savedTokens: 20, durationMs: 1
    }]
    const container = mount(MessageGroup, {
      userMessage: user,
      assistantMessages: [toolMessage('a1', 'c1'), toolMessage('a2', 'c2'), assistant('reply', { content: 'done' })],
      progressNotes: notes,
      compactionEvents: events,
      stepCount: 2,
      durationText: '5秒'
    })
    await nextTick()
    expect(container.querySelector('.process-block')).not.toBeNull()
    expect(container.querySelector('.steps-summary')?.textContent).toContain('已执行 2 个步骤，任务耗时 5秒')
    expect(container.querySelectorAll('.progress-note-line')).toHaveLength(1)
    ;(container.querySelector('.steps-summary') as HTMLElement).click()
    await nextTick()
    expect(container.querySelectorAll('.progress-note-line')).toHaveLength(2)
    expect(container.querySelectorAll('.compaction-marker')).toHaveLength(1)
    expect(container.querySelector('.process-body')?.textContent).toContain('merged anchor')
    expect(container.querySelector('.process-body')?.textContent).not.toContain('final anchor')
  })

  it('flattens active rounds, preserves active tools and emits normalized preview/subagent events', async () => {
    const onPreview = vi.fn()
    const onOpenSubagent = vi.fn()
    const container = mount(MessageGroup, {
      userMessage: user,
      assistantMessages: [toolMessage('a1', 'c1'), toolMessage('a2', 'c2', 'running'), assistant('reply', { content: 'partial' })],
      isLastTurn: true,
      phase: 'RUNNING',
      phaseReady: true,
      progressNotes: [{ id: 'n1', text: 'active anchor', round: 1, anchorMsgId: 'reply' }],
      onPreview,
      onOpenSubagent
    })
    await nextTick()
    expect(container.querySelector('.process-block')).toBeNull()
    expect(container.querySelector('.active-round')?.textContent).toContain('partial')
    expect(container.querySelectorAll('.progress-note-line')).toHaveLength(1)
    ;(container.querySelector('.group-header') as HTMLElement).click()
    await nextTick()
    ;(container.querySelector('.open-file-stub') as HTMLElement).click()
    ;(container.querySelector('.open-subagent-stub') as HTMLElement).click()
    expect(onPreview).toHaveBeenCalledWith('src/a.ts')
    expect(onOpenSubagent).toHaveBeenCalledWith(42)
  })

  it('keeps the active tool block visible with its trailing anchor', async () => {
    const container = mount(MessageGroup, {
      userMessage: user,
      assistantMessages: [toolMessage('a1', 'c1'), toolMessage('a2', 'c2', 'running')],
      isLastTurn: true,
      phase: 'RUNNING',
      progressNotes: [{ id: 'n1', text: 'after active tool', round: 1, anchorMsgId: 'a2' }]
    })
    await nextTick()
    const activeTools = container.querySelector('.active-tools')
    const note = container.querySelector('.progress-note-line')
    expect(activeTools?.querySelector('.tool-card-stub')).not.toBeNull()
    expect(note?.textContent).toContain('after active tool')
    expect(activeTools?.compareDocumentPosition(note!)! & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders the trigger source instead of an orphan hint for subagent wakeup turns', async () => {
    const container = mount(MessageGroup, {
      userMessage: null,
      triggerLabel: '子代理「监控归档任务#560」结果回传触发',
      assistantMessages: [assistant('reply', { content: '已检查后台监控结果' })]
    })
    await nextTick()
    expect(container.querySelector('.trigger-hint')?.textContent).toContain('子代理「监控归档任务#560」结果回传触发')
    expect(container.querySelector('.orphan-hint')).toBeNull()
  })

  it('renders citations, deliveries and assistant images below the reply', async () => {    const container = mount(MessageGroup, {
      userMessage: user,
      assistantMessages: [
        toolMessage('a1', 'send'),
        assistant('reply', {
          content: 'answer',
          images: ['data:image/png;base64,AAA'],
          metadata: { citations: [
            { n: 2, url: 'https://example.com/b' },
            { n: 1, url: 'https://example.com/a', title: 'A' },
            { n: 1, url: 'https://example.com/duplicate' },
            { n: 3, url: 'javascript:alert(1)' }
          ] }
        })
      ],
      deliveries: [{ kind: 'file', filename: 'report.pdf', url: 'https://example.com/report.pdf' }]
    })
    await nextTick()
    expect(container.querySelector('.assistant-image')).not.toBeNull()
    expect(container.querySelector('.delivery-bar a')?.getAttribute('href')).toBe('https://example.com/report.pdf')
    const toggle = container.querySelector('.cite-toggle') as HTMLElement
    expect(toggle.textContent).toContain('引用来源 2')
    toggle.click()
    await nextTick()
    expect(container.querySelectorAll('.cite-item')).toHaveLength(2)
    expect(container.querySelector('.cite-item a')?.textContent).toBe('A')
  })
})
