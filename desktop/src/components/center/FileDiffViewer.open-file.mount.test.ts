// @vitest-environment jsdom
// Diff 预览右上角「打开该文件」：点击后按当前路径打开文件预览页签。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus from 'element-plus'
import type { FileChange } from '../../types/chat'

const openFileTab = vi.fn()
vi.mock('../../composables/useCenterTabs', () => ({
  useCenterTabs: () => ({ openFileTab }),
}))
vi.mock('../../utils/theme', () => ({ useTheme: () => ({ isDark: ref(false) }) }))
vi.mock('../../utils/monaco-loader', () => ({
  loadMonaco: async () => ({
    editor: {
      createDiffEditor: () => ({
        updateOptions: vi.fn(),
        getLineChanges: () => [],
        getModifiedEditor: () => ({ revealLineInCenter: vi.fn() }),
        getOriginalEditor: () => ({ revealLineInCenter: vi.fn() }),
        setModel: vi.fn(),
        onDidUpdateDiff: () => ({ dispose: vi.fn() }),
        dispose: vi.fn(),
      }),
      createModel: () => ({ dispose: vi.fn() }),
    },
  }),
  applyMonacoTheme: async () => {},
  themeName: () => 'aw-light',
}))
vi.mock('../common/MarkdownContent.vue', () => ({
  default: { name: 'MarkdownContent', props: ['content', 'bodyClass'], render: () => null },
}))

import { useSessionStore } from '../../stores/session'
import FileDiffViewer from './FileDiffViewer.vue'

async function flush(times = 6): Promise<void> {
  for (let i = 0; i < times; i++) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function mountViewer(change: FileChange): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(FileDiffViewer as never, { change } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await flush()
  return { host, unmount: () => app.unmount() }
}

function snapshotChange(overrides: Partial<FileChange> = {}): FileChange {
  return {
    path: 'docs/desktop.md',
    type: 'MODIFIED',
    linesAdded: 2,
    linesDeleted: 1,
    diffMode: 'SNAPSHOT',
    beforeContent: 'old',
    afterContent: 'new',
    ...overrides,
  }
}

describe('FileDiffViewer 打开该文件', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    setActivePinia(createPinia())
    const store = useSessionStore()
    store.updateSession('1', { executionMode: 'CLOUD', workspace: '/workspace', status: 'ACTIVE' } as never)
    store.setActiveSession('1')
  })

  it('SNAPSHOT Diff 胶囊展示打开该文件按钮，点击后打开当前文件预览', async () => {
    const { host, unmount } = await mountViewer(snapshotChange())
    const btn = host.querySelector('button[aria-label="打开该文件"]') as HTMLButtonElement | null
    expect(btn).toBeTruthy()
    expect(btn?.getAttribute('title')).toBe('打开该文件')
    btn!.click()
    expect(openFileTab).toHaveBeenCalledTimes(1)
    expect(openFileTab).toHaveBeenCalledWith('docs/desktop.md', 'desktop.md')
    unmount()
  })

  it('Markdown 预览态同样提供打开该文件入口', async () => {
    const { host, unmount } = await mountViewer(snapshotChange({
      path: 'notes/readme.md',
      type: 'CREATED',
      beforeContent: '',
      afterContent: '# hi',
    }))
    expect(host.textContent).toContain('预览')
    const btn = host.querySelector('button[aria-label="打开该文件"]') as HTMLButtonElement | null
    expect(btn).toBeTruthy()
    btn!.click()
    expect(openFileTab).toHaveBeenCalledWith('notes/readme.md', 'readme.md')
    unmount()
  })

  it('无法展示 diff 时胶囊仍可打开该文件', async () => {
    const { host, unmount } = await mountViewer(snapshotChange({
      path: 'bin/data.bin',
      diffMode: 'UNSUPPORTED',
      diffUnavailableReason: '二进制文件无法展示 diff',
    }))
    const btn = host.querySelector('button[aria-label="打开该文件"]') as HTMLButtonElement | null
    expect(btn).toBeTruthy()
    btn!.click()
    expect(openFileTab).toHaveBeenCalledWith('bin/data.bin', 'data.bin')
    unmount()
  })
})
