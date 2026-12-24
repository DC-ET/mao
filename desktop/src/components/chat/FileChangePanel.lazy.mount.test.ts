// @vitest-environment jsdom
// 历史消息摘要的文件变更面板：点击时才按 id 拉完整 diff（2026-12-23 message_file_change 慢查询优化）。
// 覆盖：同路径多变更按原始顺序合并、分批请求、缓存命中、UNSUPPORTED 免请求、使用变更所属会话 id、竞态保护。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus, { ElMessage } from 'element-plus'

const openDiffTab = vi.fn()
vi.mock('../../composables/useCenterTabs', () => ({
  useCenterTabs: () => ({ openDiffTab, setActivePane: vi.fn() }),
}))
vi.mock('../../api', () => ({ api: { get: vi.fn() } }))
vi.mock('../task/GitContextMenu.vue', () => ({ default: { render: () => null } }))
vi.mock('../common/DownloadLinkDialog.vue', () => ({ default: { render: () => null } }))

import { api } from '../../api'
import { useSessionStore } from '../../stores/session'
import FileChangePanel from './FileChangePanel.vue'
import type { FileChange } from '../../types/chat'

function summaryChange(overrides: Partial<FileChange> & { path: string; id: number }): FileChange {
  return {
    type: 'MODIFIED',
    linesAdded: 1,
    linesDeleted: 0,
    diffMode: 'SNAPSHOT',
    contentOmitted: true,
    ...overrides,
  }
}

async function flush(times = 5): Promise<void> {
  for (let i = 0; i < times; i++) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function mountPanel(
  changes: FileChange[],
  sessionId?: string,
): Promise<{ host: HTMLElement; unmount: () => void }> {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(FileChangePanel as never, { changes, sessionId } as never),
  })
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await flush()
  return { host, unmount: () => app.unmount() }
}

async function clickItem(host: HTMLElement, index = 0): Promise<void> {
  const items = host.querySelectorAll('.file-change-item')
  ;(items[index] as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }))
  await flush()
}

describe('FileChangePanel 摘要懒加载', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    document.body.innerHTML = ''
    setActivePinia(createPinia())
    const store = useSessionStore()
    store.updateSession('1', { executionMode: 'CLOUD', workspace: '/workspace', status: 'ACTIVE' } as never)
    store.setActiveSession('1')
  })

  it('同路径多变更按原始 id 顺序请求并按 mergeDiff 合并后打开', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      data: [
        { id: 11, path: 'src/a.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', beforeContent: 'a', afterContent: 'b', patchTruncated: false },
        { id: 12, path: 'src/a.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'PATCH', patchContent: 'p', patchTruncated: false },
      ],
    } as never)
    const { host, unmount } = await mountPanel([
      summaryChange({ id: 11, path: 'src/a.ts' }),
      summaryChange({ id: 12, path: 'src/a.ts' }),
    ], '1')
    await clickItem(host)

    expect(api.get).toHaveBeenCalledWith('/sessions/1/file-changes', { params: { ids: '11,12' }, skipErrorToast: true })
    expect(openDiffTab).toHaveBeenCalledTimes(1)
    const opened = openDiffTab.mock.calls[0][0] as FileChange
    expect(opened.diffMode).toBe('PATCH')
    expect(opened.patchContent).toBe('p')
    expect(opened.beforeContent).toBeUndefined()
    expect(opened.afterContent).toBeUndefined()
    expect(opened.linesAdded).toBe(2)
    unmount()
  })

  it('二次点击命中组件内缓存，不重复请求', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [
      { id: 11, path: 'src/a.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', beforeContent: 'a', afterContent: 'b' },
    ] } as never)
    const { host, unmount } = await mountPanel([summaryChange({ id: 11, path: 'src/a.ts' })], '1')

    await clickItem(host)
    await clickItem(host)
    expect(api.get).toHaveBeenCalledTimes(1)
    expect(openDiffTab).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('超过 20 个 id 时按 20 个一批分批请求', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [] } as never)
    const changes = Array.from({ length: 21 }, (_, i) => summaryChange({ id: i + 1, path: 'src/a.ts' }))
    const { host, unmount } = await mountPanel(changes, '1')

    await clickItem(host)
    expect(api.get).toHaveBeenCalledTimes(2)
    const calls = vi.mocked(api.get).mock.calls as unknown as Array<[string, { params: { ids: string } }]>
    const first = calls[0]
    const second = calls[1]
    expect(first[1].params.ids.split(',').length).toBe(20)
    expect(second[1].params.ids).toBe('21')
    unmount()
  })

  it('整组 UNSUPPORTED 不发详情请求，直接打开', async () => {
    const { host, unmount } = await mountPanel([
      summaryChange({ id: 11, path: 'src/bin.dat', diffMode: 'UNSUPPORTED', diffUnavailableReason: '二进制文件无法生成文本 diff' }),
    ])
    await clickItem(host)

    expect(api.get).not.toHaveBeenCalled()
    expect(openDiffTab).toHaveBeenCalledTimes(1)
    expect((openDiffTab.mock.calls[0][0] as FileChange).diffMode).toBe('UNSUPPORTED')
    unmount()
  })

  it('使用传入的变更所属会话（Fork 预览不能用 activeSessionId）', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ data: [
      { id: 11, path: 'src/a.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', beforeContent: 'a', afterContent: 'b' },
    ] } as never)
    const { host, unmount } = await mountPanel([summaryChange({ id: 11, path: 'src/a.ts' })], '77')

    await clickItem(host)
    expect(api.get).toHaveBeenCalledWith('/sessions/77/file-changes', { params: { ids: '11' }, skipErrorToast: true })
    unmount()
  })

  it('后一次点击的响应先到：先到的慢响应不得再打开旧 tab', async () => {
    let resolveFirst!: (value: unknown) => void
    const first = new Promise((resolve) => { resolveFirst = resolve })
    vi.mocked(api.get)
      .mockImplementationOnce(() => first as never)
      .mockResolvedValueOnce({ data: [
        { id: 21, path: 'src/b.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', beforeContent: 'a', afterContent: 'b' },
      ] } as never)
    const { host, unmount } = await mountPanel([
      summaryChange({ id: 11, path: 'src/a.ts' }),
      summaryChange({ id: 21, path: 'src/b.ts' }),
    ], '1')

    await clickItem(host, 0)
    await clickItem(host, 1)
    expect(openDiffTab).toHaveBeenCalledTimes(1)
    expect(openDiffTab.mock.calls[0][0].path).toBe('src/b.ts')

    resolveFirst({ data: [
      { id: 11, path: 'src/a.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', beforeContent: 'a', afterContent: 'b' },
    ] })
    await flush()
    expect(openDiffTab).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('没有变更所属会话时不发详情请求，降级直接打开', async () => {
    const { host, unmount } = await mountPanel([summaryChange({ id: 11, path: 'src/a.ts' })])
    await clickItem(host)

    expect(api.get).not.toHaveBeenCalled()
    expect(openDiffTab).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('没有变更 id 时不发详情请求', async () => {
    const noId: FileChange = { path: 'src/a.ts', type: 'MODIFIED', linesAdded: 1, linesDeleted: 0, diffMode: 'SNAPSHOT', contentOmitted: true }
    const { host, unmount } = await mountPanel([noId], '1')
    await clickItem(host)

    expect(api.get).not.toHaveBeenCalled()
    expect(openDiffTab).toHaveBeenCalledTimes(1)
    unmount()
  })

  it('详情请求失败时提示重试且不打开空 diff', async () => {
    const errorSpy = vi.spyOn(ElMessage, 'error')
    vi.mocked(api.get).mockRejectedValueOnce(new Error('network') as never)
    const { host, unmount } = await mountPanel([summaryChange({ id: 11, path: 'src/a.ts' })], '1')

    await clickItem(host)
    expect(errorSpy).toHaveBeenCalledWith('文件变更加载失败，请重试')
    expect(openDiffTab).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    unmount()
  })

  it('详情返回空集合时提示已失效，不打开空 diff', async () => {
    const errorSpy = vi.spyOn(ElMessage, 'error')
    vi.mocked(api.get).mockResolvedValueOnce({ data: [] } as never)
    const { host, unmount } = await mountPanel([summaryChange({ id: 11, path: 'src/a.ts' })], '1')

    await clickItem(host)
    expect(errorSpy).toHaveBeenCalledWith('文件变更详情已失效，请刷新会话后重试')
    expect(openDiffTab).not.toHaveBeenCalled()
    errorSpy.mockRestore()
    unmount()
  })
})
