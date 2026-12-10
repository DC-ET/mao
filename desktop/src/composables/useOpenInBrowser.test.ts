// useOpenInBrowser 判定回归：HTML + LOCAL 本机 provider + Electron 壳三个条件缺一不可，
// 点击走 open-in-browser IPC 且以 getAbsolutePath 的返回值为参数。
// CLOUD provider 的 getAbsolutePath 是服务端路径——绝不能交给系统 shell 去打开。
//
// 走 node 环境 + stubGlobal('window')：本模块只做能力判定与 IPC 调用，不需要 DOM；
// 也避开本机 Node 版本下 jsdom worker 起不来的环境问题（与用例本身无关）。
import { describe, expect, it, vi, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { isHtmlPath, useOpenInBrowser } from './useOpenInBrowser'
import type { WorkspaceFileProvider } from './workspace-file-provider'

type OpenInBrowserFn = (p: string) => Promise<{ ok: boolean; error?: string }>

function setElectronApi(api: { openInBrowser?: OpenInBrowserFn } | undefined): void {
  vi.stubGlobal('window', api ? { electronAPI: api } : {})
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const localProvider = {
  getAbsolutePath: (p: string) => `/Users/u/work/${p}`,
  localFileSystem: true,
} as unknown as WorkspaceFileProvider

const cloudProvider = {
  getAbsolutePath: (p: string) => `/opt/ws/${p}`,
} as unknown as WorkspaceFileProvider

describe('isHtmlPath', () => {
  it('识别 .html / .htm（大小写不敏感、允许目录）', () => {
    expect(isHtmlPath('gomoku.html')).toBe(true)
    expect(isHtmlPath('docs/a.HTM')).toBe(true)
    expect(isHtmlPath('/tmp/x.htm')).toBe(true)
    expect(isHtmlPath('C:\\work\\x.HTML')).toBe(true)
  })

  it('非 HTML 与点文件返回 false', () => {
    expect(isHtmlPath('a.html.bak')).toBe(false)
    expect(isHtmlPath('html')).toBe(false)
    expect(isHtmlPath('.html')).toBe(false)
    expect(isHtmlPath('a.md')).toBe(false)
  })
})

describe('useOpenInBrowser', () => {
  it('HTML + LOCAL provider + Electron：可用，点击带绝对路径调 IPC', async () => {
    const opened: string[] = []
    setElectronApi({
      openInBrowser: (p) => {
        opened.push(p)
        return Promise.resolve({ ok: true })
      },
    })

    const { canOpenInBrowser, openInBrowser } = useOpenInBrowser(() => localProvider, () => 'gomoku.html')
    await nextTick()
    expect(canOpenInBrowser.value).toBe(true)

    await expect(openInBrowser()).resolves.toEqual({ ok: true })
    expect(opened).toEqual(['/Users/u/work/gomoku.html'])
  })

  it('CLOUD provider（无 localFileSystem）：不可用且不调 IPC', async () => {
    const openInBrowserSpy = vi.fn()
    setElectronApi({ openInBrowser: openInBrowserSpy })

    const { canOpenInBrowser, openInBrowser } = useOpenInBrowser(() => cloudProvider, () => 'gomoku.html')
    await nextTick()
    expect(canOpenInBrowser.value).toBe(false)
    expect((await openInBrowser()).ok).toBe(false)
    expect(openInBrowserSpy).not.toHaveBeenCalled()
  })

  it('非 HTML 文件：即使 LOCAL + Electron 也不可用', async () => {
    setElectronApi({ openInBrowser: vi.fn() })
    const { canOpenInBrowser } = useOpenInBrowser(() => localProvider, () => 'README.md')
    await nextTick()
    expect(canOpenInBrowser.value).toBe(false)
  })

  it('非 Electron 壳（Web / 安卓）：不可用', async () => {
    setElectronApi(undefined)
    const { canOpenInBrowser } = useOpenInBrowser(() => localProvider, () => 'gomoku.html')
    await nextTick()
    expect(canOpenInBrowser.value).toBe(false)
  })

  it('系统打开失败时把错误透传出去', async () => {
    setElectronApi({ openInBrowser: () => Promise.resolve({ ok: false, error: 'Failed to open path' }) })
    const { openInBrowser } = useOpenInBrowser(() => localProvider, () => 'gomoku.html')
    await nextTick()
    await expect(openInBrowser()).resolves.toEqual({ ok: false, error: 'Failed to open path' })
  })
})
