import { beforeEach, describe, expect, it, vi } from 'vitest'
import { watchEffect } from 'vue'
import axios from 'axios'
import { apiGet } from '../../../api'

/**
 * 会话工作区文件端点的 URL 拼接回归。
 *
 * 历史故障（2026-10-16 线上）：请求实际打到 `/api/v1/api/v1/admin/...` → 404，
 * 404 被 loadDirectory 归一成「目录加载失败」，用户在会话详情点「查看文件」
 * 只看到「工作区目录不存在或已被清理」，而后端接口与工作区目录均正常。
 *
 * 根因是 base 的归属搞反了。admin 有两条请求路径，口径不同：
 * - JSON 端点走全局 `api` 实例，它自带 `baseURL = VITE_API_BASE_URL || '/api/v1'`，
 *   所以调用方必须传**不含 base 的相对路径**；
 * - 字节流端点走裸 fetch，没有 baseURL，必须**自带完整 base**。
 * 关键陷阱：axios 的 baseURL 只豁免 `http(s)://` 这类绝对 URL，以 `/` 开头的
 * 路径一样会被拼上 base——「URL 以 / 开头所以 axios 会忽略 baseURL」是错的。
 */

const apiGetMock = vi.hoisted(() =>
  vi.fn(async () => ({ entries: [], truncated: false })),
)

vi.mock('../../../api', () => ({
  api: { get: (...args: unknown[]) => apiGetMock(...args) },
  apiGet: apiGetMock,
}))

/** 记录裸 fetch 的 URL（字节流端点：download / download-zip / preview）。 */
const fetchCalls: string[] = []

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    fetchCalls.push(String(url))
    return {
      ok: true,
      headers: { get: (name: string) => (name === 'content-disposition' ? 'attachment; filename="x.bin"' : 'application/octet-stream') },
      blob: async () => new Blob(['bytes']),
    } as unknown as Response
  }))
}

/** 每次用例前按给定 base 重新加载模块，确保 API_BASE 常量取到桩值。 */
async function loadComposable(apiBase: string | undefined) {
  vi.resetModules()
  if (apiBase == null) {
    vi.stubEnv('VITE_API_BASE_URL', undefined as unknown as string)
  } else {
    vi.stubEnv('VITE_API_BASE_URL', apiBase)
  }
  return (await import('./useWorkspaceFiles')).useWorkspaceFiles()
}

/**
 * 复刻 axios v1 的 buildFullPath 口径，用于断言「api 实例最终请求的地址」。
 * 只有协议相对/绝对 URL（http://、//host）才豁免 baseURL；`/x` 会被拼接。
 */
function combineWithBaseURL(baseURL: string, url: string): string {
  const isAbsoluteURL = /^([a-z][a-z\d+\-.]*:)?\/\//i.test(url)
  return isAbsoluteURL
    ? url
    : `${baseURL.replace(/\/?\/$/, '')}/${url.replace(/^\/+/, '')}`
}

const BASE = '/api/v1'

describe('useWorkspaceFiles URL 拼接', () => {
  beforeEach(() => {
    apiGet.mockClear()
    fetchCalls.length = 0
    localStorage.clear()
    stubFetch()
  })

  it('api 实例拿到的路径不含 base，经 baseURL 拼接后落在唯一前缀上', async () => {
    const files = await loadComposable(undefined)
    await files.open(2163)
    const passed = apiGet.mock.calls[0]?.[0] as string
    expect(passed).toBe('/admin/sessions/2163/files/directory')
    // 关键断言：真正发出去的地址里 /api/v1 只出现一次
    const finalUrl = combineWithBaseURL(BASE, passed)
    expect(finalUrl).toBe('/api/v1/admin/sessions/2163/files/directory')
    expect(finalUrl.split('/api/v1').length - 1).toBe(1)
  })

  it('裸 fetch 的字节流端点自带完整 base', async () => {
    const files = await loadComposable(undefined)
    await files.open(9)
    await files.downloadFile('a/b.txt')
    await files.downloadZip()
    expect(fetchCalls).toEqual([
      '/api/v1/admin/sessions/9/files/download?path=a%2Fb.txt',
      '/api/v1/admin/sessions/9/files/download-zip',
    ])
    for (const url of fetchCalls) {
      expect(url.split('/api/v1').length - 1).toBe(1)
    }
  })

  it('两类请求最终落在同一个地址上（JSON 与字节流同基）', async () => {
    const files = await loadComposable(undefined)
    await files.open(5)
    await files.search('report')
    await files.previewFile('notes/a.pdf')
    // open() 先发 directory，故 search 是第二条 api 调用
    const searchPassed = apiGet.mock.calls[1]?.[0] as string
    expect(combineWithBaseURL(BASE, searchPassed))
      .toBe('/api/v1/admin/sessions/5/files/search?pattern=report')
    expect(fetchCalls[0]).toBe('/api/v1/admin/sessions/5/files/preview?path=notes%2Fa.pdf')
  })

  it('自定义 API_BASE 时两条路都只拼一次', async () => {
    const custom = 'https://mao.example.com/api/v1'
    const files = await loadComposable(custom)
    await files.open(42)
    await files.downloadZip()
    expect(combineWithBaseURL(custom, apiGet.mock.calls[0]?.[0] as string))
      .toBe('https://mao.example.com/api/v1/admin/sessions/42/files/directory')
    expect(fetchCalls[0]).toBe('https://mao.example.com/api/v1/admin/sessions/42/files/download-zip')
  })

  it('子目录导航带上 dir 参数，且不含 base', async () => {
    const files = await loadComposable(undefined)
    await files.open(7)
    apiGet.mockClear()
    files.navigateTo('docs/plan')
    await vi.waitFor(() => expect(apiGet).toHaveBeenCalled())
    const passed = apiGet.mock.calls[0]?.[0] as string
    expect(passed).toBe('/admin/sessions/7/files/directory?dir=docs%2Fplan')
    expect(combineWithBaseURL(BASE, passed)).toBe('/api/v1/admin/sessions/7/files/directory?dir=docs%2Fplan')
  })

  it('read 端点同口径', async () => {
    const files = await loadComposable(undefined)
    await files.open(11)
    await files.previewFile('README.md')
    expect(apiGet.mock.calls.at(-1)?.[0]).toBe('/admin/sessions/11/files/read?path=README.md')
  })

  it('切换会话后路径跟随新会话 id，不残留上一个会话', async () => {
    const files = await loadComposable(undefined)
    await files.open(1)
    await files.open(2)
    expect(apiGet.mock.calls.map((c) => c[0])).toEqual([
      '/admin/sessions/1/files/directory',
      '/admin/sessions/2/files/directory',
    ])
  })

  it('以 / 开头不等于 axios 豁免 baseURL（陷阱本身有测试锁定）', () => {
    // 若有人据此把 base 拼进 api 路径，这里会直接暴露
    expect(combineWithBaseURL('/api/v1', '/admin/sessions/1/files/directory'))
      .toBe('/api/v1/admin/sessions/1/files/directory')
    expect(combineWithBaseURL('/api/v1', '/api/v1/admin/sessions/1/files/directory'))
      .toBe('/api/v1/api/v1/admin/sessions/1/files/directory')
    // 对照：真绝对 URL 才会被豁免
    expect(axios.isCancel).toBeTypeOf('function')
    expect(combineWithBaseURL('/api/v1', 'https://x.test/api/v1/admin/sessions/1/files/directory'))
      .toBe('https://x.test/api/v1/admin/sessions/1/files/directory')
  })
})

describe('useWorkspaceFiles 缩略图', () => {
  beforeEach(() => {
    apiGet.mockClear()
    fetchCalls.length = 0
    localStorage.clear()
    stubFetch()
  })

  it('缩略图走字节流端点，同一文件只请求一次', async () => {
    const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:mock')
    const files = await loadComposable(undefined)
    await files.open(8)
    const pic = { name: 'a.png', path: 'parts/a.png', isDirectory: false, isSymlink: false, size: 12, mtimeMs: 1 }

    await files.ensureThumbnail(pic)
    expect(fetchCalls).toEqual(['/api/v1/admin/sessions/8/files/thumbnail?path=parts%2Fa.png&size=160'])
    expect(files.thumbUrlOf(pic)).toBe('blob:mock')

    await files.ensureThumbnail(pic)
    expect(fetchCalls).toHaveLength(1)
    // 目录条目永远走图标，不参与缩略图
    expect(files.thumbUrlOf({ ...pic, isDirectory: true })).toBeUndefined()
    create.mockRestore()
  })

  it('缩略图失败后保持类型图标且不再重试', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetchCalls.push(String(url))
      return {
        ok: true,
        headers: { get: (name: string) => (name === 'content-disposition' ? null : 'application/json') },
        json: async () => ({ code: 4001, message: '无法生成缩略图' }),
        blob: async () => new Blob([]),
      } as unknown as Response
    }))
    const files = await loadComposable(undefined)
    await files.open(8)
    const pic = { name: 'bad.png', path: 'bad.png', isDirectory: false, isSymlink: false, size: 1, mtimeMs: 1 }

    await files.ensureThumbnail(pic)
    await files.ensureThumbnail(pic)
    expect(fetchCalls).toHaveLength(1)
    expect(files.thumbUrlOf(pic)).toBeUndefined()
  })

  it('切目录后回收不再出现的缩略图 URL', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:mock')
    const files = await loadComposable(undefined)
    const pic = { name: 'a.png', path: 'parts/a.png', isDirectory: false, isSymlink: false, size: 12, mtimeMs: 1 }
    apiGetMock.mockResolvedValueOnce({ entries: [pic], truncated: false })
    await files.open(8)
    await files.ensureThumbnail(pic)
    expect(files.thumbUrlOf(pic)).toBe('blob:mock')

    apiGetMock.mockResolvedValueOnce({ entries: [], truncated: false })
    files.navigateTo('')
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledWith('blob:mock'))
    expect(files.thumbUrlOf(pic)).toBeUndefined()
    vi.restoreAllMocks()
  })
})

describe('useWorkspaceFiles 预览状态机', () => {  beforeEach(() => {
    apiGet.mockClear()
    fetchCalls.length = 0
    localStorage.clear()
    stubFetch()
  })

  it('文本预览：请求成功后 loading 置 false 并回填内容', async () => {
    const files = await loadComposable(undefined)
    await files.open(3)
    apiGet.mockResolvedValueOnce({ content: 'hello\nworld', total_lines: 2 })

    expect(files.state.preview).toBeNull()
    await files.previewFile('README.md')

    expect(files.state.preview?.loading).toBe(false)
    expect(files.state.preview?.data).toEqual({ content: 'hello\nworld', total_lines: 2 })
    expect(files.state.preview?.error).toBeNull()
    expect(files.state.preview?.path).toBe('README.md')
  })

  it('文本预览失败：loading 置 false 并给出错误（不停在「加载中…」）', async () => {
    const files = await loadComposable(undefined)
    await files.open(3)
    apiGet.mockRejectedValueOnce(new Error('二进制文件，无法预览'))

    await files.previewFile('blob.bin')

    expect(files.state.preview?.loading).toBe(false)
    expect(files.state.preview?.error).toBe('二进制文件，无法预览')
    expect(files.state.preview?.data).toBeNull()
  })

  it('PDF 预览：拿到的 blob 转成 url，loading 置 false', async () => {
    const files = await loadComposable(undefined)
    await files.open(3)
    await files.previewFile('docs/a.pdf')

    expect(files.state.preview?.loading).toBe(false)
    expect(files.state.preview?.pdfUrl).toBeTruthy()
    expect(files.state.preview?.error).toBeNull()
    expect(fetchCalls).toEqual(['/api/v1/admin/sessions/3/files/preview?path=docs%2Fa.pdf'])
  })

  it('PDF 预览失败：展示错误而非空白 iframe', async () => {
    const files = await loadComposable(undefined)
    await files.open(3)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      // 按 name 取值：无 Content-Disposition、content-type 为 JSON —— 即后端 HTTP200 错误体形态
      headers: {
        get: (name: string) => (name === 'content-disposition' ? null : 'application/json'),
      },
      json: async () => ({ code: 2001, message: '不是有效的 PDF 文件或文件已损坏：a.pdf' }),
      blob: async () => new Blob(['nope']),
    } as unknown as Response)))

    await files.previewFile('docs/a.pdf')

    expect(files.state.preview?.loading).toBe(false)
    expect(files.state.preview?.error).toBe('不是有效的 PDF 文件或文件已损坏：a.pdf')
    expect(files.state.preview?.pdfUrl).toBeNull()
  })

  it('PDF 空 blob：不给 iframe/canvas 渲染空内容，直接报错', async () => {
    // 回归（2026-11-04 线上）：字节流返回 0 字节时旧实现仍 createObjectURL，
    // 渲染层拿到空文档后白屏且无任何提示。这里要求状态机就地把空响应判为失败。
    const files = await loadComposable(undefined)
    await files.open(3)
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'application/pdf' },
      blob: async () => new Blob([]),
    } as unknown as Response)))

    await files.previewFile('docs/empty.pdf')

    expect(files.state.preview?.loading).toBe(false)
    expect(files.state.preview?.error).toBe('PDF 内容为空')
    expect(files.state.preview?.pdfUrl).toBeNull()
  })

  it('切换 PDF 预览目标后，前一个 blob URL 被释放', async () => {
    // blob URL 不释放会一直占着 PDF 字节的内存直到页面卸载
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const files = await loadComposable(undefined)
    await files.open(3)
    await files.previewFile('docs/a.pdf')
    const firstUrl = files.state.preview?.pdfUrl
    expect(firstUrl).toBeTruthy()
    await files.previewFile('docs/b.pdf')

    expect(revoke).toHaveBeenCalledWith(firstUrl)
    expect(files.state.preview?.path).toBe('docs/b.pdf')
    expect(files.state.preview?.pdfUrl).not.toBe(firstUrl)
    revoke.mockRestore()
  })

  it('切换预览目标后，前一个请求的结果被丢弃', async () => {
    // 第一个请求慢、第二个快：慢的返回时当前目标已是第二个，不得覆盖
    let releaseFirst: (v: unknown) => void = () => {}
    const files = await loadComposable(undefined)
    await files.open(3)

    apiGet.mockImplementationOnce(() => new Promise((res) => { releaseFirst = res }))
    apiGet.mockResolvedValueOnce({ content: 'second', total_lines: 1 })

    const first = files.previewFile('first.md')
    const second = files.previewFile('second.md')
    await second
    releaseFirst({ content: 'FIRST', total_lines: 1 })
    await first

    expect(files.state.preview?.path).toBe('second.md')
    expect(files.state.preview?.data).toEqual({ content: 'second', total_lines: 1 })
    expect(files.state.preview?.loading).toBe(false)
  })

  it('closePreview 后状态清空', async () => {
    const files = await loadComposable(undefined)
    await files.open(3)
    apiGet.mockResolvedValueOnce({ content: 'x', total_lines: 1 })
    await files.previewFile('a.md')
    files.closePreview()
    expect(files.state.preview).toBeNull()
  })

  it('回填结果会触发响应式依赖（模板读 state.preview.loading 能收到更新）', async () => {
    // 回归：早期在原始对象上写 loading/data，reactive 代理收不到 trigger，
    // 模板永远显示「加载中…」。单测必须订阅 state.preview.loading 才能暴露。
    const files = await loadComposable(undefined)
    await files.open(3)
    apiGet.mockResolvedValueOnce({ content: 'hi', total_lines: 1 })

    const seen: Array<{ loading: boolean | undefined; hasData: boolean }> = []
    const stop = watchEffect(() => {
      const p = files.state.preview
      seen.push({ loading: p?.loading, hasData: Boolean(p?.data) })
    })

    await files.previewFile('a.md')
    // watchEffect 默认 flush:'pre'，等一个微任务让回调跑完
    await Promise.resolve()
    stop()

    // 至少观测到一次 loading=true，以及一次 loading=false 且已有 data
    expect(seen.some((s) => s.loading === true)).toBe(true)
    expect(seen.some((s) => s.loading === false && s.hasData)).toBe(true)
  })

  it('预览失败也会触发响应式依赖（error 可达，不停在加载中）', async () => {
    const files = await loadComposable(undefined)
    await files.open(3)
    apiGet.mockRejectedValueOnce(new Error('二进制文件，无法预览'))

    const seen: Array<{ loading: boolean | undefined; error: string | null | undefined }> = []
    const stop = watchEffect(() => {
      const p = files.state.preview
      seen.push({ loading: p?.loading, error: p?.error })
    })

    await files.previewFile('blob.bin')
    await Promise.resolve()
    stop()

    expect(seen.some((s) => s.loading === false && s.error === '二进制文件，无法预览')).toBe(true)
  })
})
