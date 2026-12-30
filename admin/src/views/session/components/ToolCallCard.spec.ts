import { createApp, h, nextTick, type App } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ToolCall } from '../types/chat'
import ToolCallCard from './ToolCallCard.vue'
import { api } from '../../../api'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}))
vi.mock('../../../api', () => ({ api: { get: vi.fn() } }))

const IconStub = {
  setup(_props: unknown, { slots }: { slots: { default?: () => unknown } }) {
    return () => h('span', { class: 'el-icon' }, slots.default?.())
  },
}
const TooltipStub = {
  setup(_props: unknown, { slots }: { slots: { default?: () => unknown } }) {
    return () => h('span', { class: 'el-tooltip' }, slots.default?.())
  },
}
const ImageStub = {
  props: ['src'],
  setup(props: { src?: string }) {
    return () => h('div', { class: 'el-image' }, [h('img', { src: props.src })])
  },
}

interface CardEvents {
  subagent?: { childSessionId: number; title?: string }
  file?: string
}

const mounted: Array<{ app: App; root: HTMLElement }> = []

function mountCard(toolCall: ToolCall, options: { standalone?: boolean; hideProcess?: boolean } = {}) {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const events: CardEvents = {}
  const app = createApp({
    setup() {
      return () => h(ToolCallCard, {
        toolCall,
        standalone: options.standalone,
        hideProcess: options.hideProcess,
        'onOpen-subagent': (payload: { childSessionId: number; title?: string }) => { events.subagent = payload },
        'onOpen-file': (path: string) => { events.file = path },
      })
    },
  })
  app.config.warnHandler = () => {}
  app.component('el-icon', IconStub)
  app.component('el-tooltip', TooltipStub)
  app.component('el-image', ImageStub)
  app.mount(root)
  mounted.push({ app, root })
  return { root, events, app }
}

function makeCall(overrides: Partial<ToolCall> = {}): ToolCall {
  return {
    id: 'tc-1',
    name: 'custom_tool',
    input: { command: 'pwd' },
    result: 'ok',
    status: 'success',
    isExpanded: false,
    ...overrides,
  }
}

async function expand(root: HTMLElement) {
  ;(root.querySelector('.tool-header') as HTMLElement).click()
  await nextTick()
}

function button(root: HTMLElement, text: string): HTMLButtonElement | null {
  return Array.from(root.querySelectorAll('button')).find(item => item.textContent?.trim() === text) ?? null
}

beforeEach(() => {
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

afterEach(() => {
  for (const { app, root } of mounted.splice(0)) {
    app.unmount()
    root.remove()
  }
  vi.clearAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('ToolCallCard standalone header', () => {
  it('仅 standalone 显示工具图标，并显示审批、截断、状态和展开行为', async () => {
    const grouped = mountCard(makeCall())
    expect(grouped.root.querySelector('.tool-icon')).toBeNull()
    grouped.app.unmount()
    grouped.root.remove()
    mounted.splice(mounted.indexOf(grouped), 1)

    const standalone = mountCard(makeCall({
      status: 'pending',
      approvalMark: { mode: 'rule', approved: true, reason: '白名单', ruleId: 7 },
      resultTruncated: true,
    }), { standalone: true })
    expect(standalone.root.querySelector('.tool-icon')).not.toBeNull()
    expect(standalone.root.querySelector('.approval-badge.rule')?.getAttribute('aria-label')).toBe('规则放行')
    expect(standalone.root.querySelector('.truncated-badge')).not.toBeNull()
    expect(standalone.root.querySelector('.status-icon.pending')).not.toBeNull()
    expect(standalone.root.querySelector('.tool-body')).toBeNull()

    await expand(standalone.root)
    expect(standalone.root.querySelector('.tool-body')).not.toBeNull()
    expect(standalone.root.textContent).toContain('输入')
    expect(standalone.root.textContent).toContain('输出')
  })

  it('yolo 审批标记显示「自动放行」而非 AI 已批准', () => {
    const standalone = mountCard(makeCall({
      status: 'success',
      approvalMark: { mode: 'yolo', approved: true, reason: '执行端自动放行（--yolo）' },
    }), { standalone: true })
    expect(standalone.root.querySelector('.approval-badge.yolo')?.getAttribute('aria-label')).toBe('自动放行')
    expect(standalone.root.querySelector('.approval-badge.approved')).toBeNull()
  })

  it('running 显示从 startedAtMs 起算的实时耗时', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))
    const startedAtMs = Date.now() - 5000
    const { root } = mountCard(makeCall({ status: 'running', startedAtMs }))
    expect(root.querySelector('.tool-elapsed')?.textContent).toBe('5s')
    await vi.advanceTimersByTimeAsync(1000)
    await nextTick()
    expect(root.querySelector('.tool-elapsed')?.textContent).toBe('6s')
  })
})

describe('ToolCallCard rich views', () => {
  it('edit_file 默认显示 diff，原始 IO 由开关控制', async () => {
    const { root } = mountCard(makeCall({
      name: 'edit_file',
      input: { path: '/ws/a.ts', old_string: 'const a = 1\nconst b = 2', new_string: 'const a = 1\nconst b = 3' },
      result: JSON.stringify({ success: true, replacements: 1, file_change: { lines_added: 1, lines_deleted: 1 } }),
    }))
    await expand(root)
    expect(root.querySelector('.diff-line-del .diff-text')?.textContent).toBe('const b = 2')
    expect(root.querySelector('.diff-line-add .diff-text')?.textContent).toBe('const b = 3')
    expect(root.querySelector('.diff-footer-row')?.textContent).toContain('替换 1 处 · +1 -1')
    expect(root.querySelector('.result-label')).toBeNull()

    button(root, '查看原始输入输出')!.click()
    await nextTick()
    expect(Array.from(root.querySelectorAll('.result-label')).map(node => node.textContent?.trim())).toEqual(['输入', '输出'])
    expect(root.querySelector('pre.result-content')?.textContent).toContain('new_string')
  })

  it('shell、read_file 与 write_file 展示自然内容形态', async () => {
    const shell = mountCard(makeCall({
      name: 'shell',
      input: { action: 'exec', command: 'npm test' },
      result: JSON.stringify({ exit_code: 0, output: 'all passed' }),
    }))
    await expand(shell.root)
    expect(shell.root.querySelector('.cmd-prompt')?.textContent).toBe('$')
    expect(shell.root.querySelector('.cmd-text')?.textContent).toBe('npm test')
    expect(shell.root.querySelector('.cmd-output')?.textContent).toBe('all passed')
    expect(shell.root.querySelector('.exit-badge')?.textContent).toBe('exit 0')

    const read = mountCard(makeCall({
      name: 'read_file',
      input: { path: '/ws/a.ts', offset: 4 },
      result: JSON.stringify({ content: 'one\ntwo', total_lines: 10 }),
    }))
    await expand(read.root)
    expect(read.root.querySelector('.line-no')?.textContent).toBe('5')
    expect(read.root.querySelector('.file-code')?.textContent).toBe('one\ntwo')

    const write = mountCard(makeCall({
      name: 'write_file',
      input: { path: '/ws/a.ts', content: 'new content' },
      result: JSON.stringify({ file_change: { total_lines: 1, lines_added: 1, lines_deleted: 0 } }),
    }))
    await expand(write.root)
    expect(write.root.querySelector('.file-code')?.textContent).toBe('new content')
  })
})

describe('ToolCallCard generic IO', () => {
  it('严格标量列表可切换表格视图', async () => {
    const { root } = mountCard(makeCall({
      result: JSON.stringify([{ name: 'a', count: 1 }, { name: 'b', count: 2 }]),
    }))
    await expand(root)
    expect(button(root, '表格')).not.toBeNull()
    button(root, '表格')!.click()
    await nextTick()
    expect(root.querySelector('.tool-result-table th')?.textContent).toBe('name')
    expect(root.querySelector('.tool-result-table td')?.textContent).toBe('a')
    button(root, '原文')!.click()
    await nextTick()
    expect(root.querySelector('.tool-result-table')).toBeNull()
    expect(root.querySelector('pre.result-content')).not.toBeNull()
  })

  it('长输出视觉截断、可展开，复制始终使用完整文本', async () => {
    const full = 'x'.repeat(5000)
    const { root } = mountCard(makeCall({ result: full }))
    await expand(root)
    expect(root.querySelectorAll('pre.result-content')[1]?.textContent).toContain('输出已截断')
    expect(root.querySelectorAll('pre.result-content')[1]?.textContent).not.toContain(full)

    ;(root.querySelector('button[aria-label="复制完整输出"]') as HTMLButtonElement).click()
    await Promise.resolve()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(full)

    button(root, '展开完整输出')!.click()
    await nextTick()
    expect(root.querySelectorAll('pre.result-content')[1]?.textContent).toBe(full)
  })
})

describe('ToolCallCard images and navigation events', () => {
  it('compact 图片仅在展开后请求附件端点', async () => {
    class TestURL extends URL {
      static createObjectURL = vi.fn(() => 'blob:admin-tool-image')
      static revokeObjectURL = vi.fn()
    }
    vi.stubGlobal('URL', TestURL)
    vi.mocked(api.get).mockResolvedValue({ data: new Blob(['png'], { type: 'image/png' }) })

    const { root } = mountCard(makeCall({
      name: 'read_file',
      input: { path: '/ws/a.png' },
      result: undefined,
      preview: { sessionId: 's1', messageId: 'm1', attachmentIndex: 2 },
    }))
    expect(api.get).not.toHaveBeenCalled()
    await expand(root)
    await Promise.resolve()
    await Promise.resolve()
    await nextTick()
    expect(api.get).toHaveBeenCalledWith('/admin/sessions/s1/messages/m1/attachments/2', {
      responseType: 'blob', skipErrorToast: true,
    })
    expect(root.querySelector('.el-image img')?.getAttribute('src')).toBe('blob:admin-tool-image')
  })

  it('delegate 发送 open-subagent，glob 文件行发送 open-file', async () => {
    const delegate = mountCard(makeCall({
      name: 'delegate',
      input: { task: '检查代码' },
      result: JSON.stringify({ child_session_id: 42 }),
    }))
    button(delegate.root, '查看过程')!.click()
    expect(delegate.events.subagent).toEqual({ childSessionId: 42, title: '子代理: 检查代码' })
    expect(delegate.root.querySelector('.tool-body')).toBeNull()

    const glob = mountCard(makeCall({
      name: 'glob_search',
      input: { pattern: '*.ts' },
      result: JSON.stringify({ files: ['src/a.ts'], search_root: '/ws' }),
    }))
    await expand(glob.root)
    ;(glob.root.querySelector('.file-row') as HTMLButtonElement).click()
    expect(glob.events.file).toBe('src/a.ts')
  })
})
