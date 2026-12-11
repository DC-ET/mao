import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useFileThumbnails } from './useFileThumbnails'
import type { WorkspaceFileProvider } from './workspace-file-provider'
import type { FileNode } from '../types/file-browser'

/**
 * 图标视图缩略图的取数与生命周期：懒加载入口（bindThumb）、缓存键（path+mtime+size）、
 * 失败不重试、目录切换回收 object URL。Node 环境没有 IntersectionObserver，
 * bindThumb 会走「直接加载」分支，正好覆盖取数逻辑本身。
 */
function entry(over: Partial<FileNode> = {}): FileNode {
  return { name: 'a.png', path: 'parts/a.png', isDirectory: false, size: 12, mtime: 1000, ...over }
}

function providerWith(readThumbnail: (path: string) => Promise<{ blob?: Blob; error?: string }>): WorkspaceFileProvider {
  return { readThumbnail } as unknown as WorkspaceFileProvider
}

describe('useFileThumbnails', () => {
  let created: string[] = []
  let revoked: string[] = []

  beforeEach(() => {
    created = []
    revoked = []
    let seq = 0
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:mock-${++seq}`
      created.push(url)
      return url
    })
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => {
      revoked.push(url)
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('图片条目取到 blob 后给出 object URL，并按 path+mtime+size 命中缓存', async () => {
    const readThumbnail = vi.fn(async () => ({ blob: new Blob(['thumb']) }))
    const thumbs = useFileThumbnails(() => providerWith(readThumbnail))
    const file = entry()

    expect(thumbs.thumbUrl(file)).toBeUndefined()
    thumbs.bindThumb({} as Element, file)
    await vi.waitFor(() => expect(thumbs.thumbUrl(file)).toBe('blob:mock-1'))

    // 同一文件再次绑定（重渲染 / 切排序）不重复取
    thumbs.bindThumb({} as Element, file)
    expect(readThumbnail).toHaveBeenCalledTimes(1)
    expect(readThumbnail).toHaveBeenCalledWith('parts/a.png')
  })

  it('目录 / 符号链接 / 非图片扩展名都不取缩略图', () => {
    const readThumbnail = vi.fn()
    const thumbs = useFileThumbnails(() => providerWith(readThumbnail))
    thumbs.bindThumb({} as Element, entry({ name: 'parts', path: 'parts', isDirectory: true }))
    thumbs.bindThumb({} as Element, entry({ name: 'link.png', path: 'link.png', isSymlink: true }))
    thumbs.bindThumb({} as Element, entry({ name: 'notes.md', path: 'notes.md' }))
    expect(readThumbnail).not.toHaveBeenCalled()
  })

  it('provider 未实现 readThumbnail 时保持类型图标，不抛错', async () => {
    const thumbs = useFileThumbnails(() => ({} as WorkspaceFileProvider))
    const file = entry()
    thumbs.bindThumb({} as Element, file)
    await Promise.resolve()
    expect(thumbs.thumbUrl(file)).toBeUndefined()
  })

  it('取缩略图失败只记一次，不反复重试', async () => {
    const readThumbnail = vi.fn(async () => ({ error: '不支持' }))
    const thumbs = useFileThumbnails(() => providerWith(readThumbnail))
    const file = entry()

    thumbs.bindThumb({} as Element, file)
    await vi.waitFor(() => expect(readThumbnail).toHaveBeenCalledTimes(1))
    thumbs.bindThumb({} as Element, file)
    await Promise.resolve()
    expect(readThumbnail).toHaveBeenCalledTimes(1)
    expect(thumbs.thumbUrl(file)).toBeUndefined()
  })

  it('retain 与 reset 都会释放不再需要的 object URL', async () => {
    const readThumbnail = vi.fn(async () => ({ blob: new Blob(['thumb']) }))
    const thumbs = useFileThumbnails(() => providerWith(readThumbnail))
    const keep = entry({ path: 'a.png' })
    const drop = entry({ path: 'b.png' })

    thumbs.bindThumb({} as Element, keep)
    thumbs.bindThumb({} as Element, drop)
    await vi.waitFor(() => expect(thumbs.thumbUrl(drop)).toBeTruthy())

    thumbs.retain([keep])
    expect(thumbs.thumbUrl(drop)).toBeUndefined()
    expect(revoked).toContain('blob:mock-2')

    thumbs.reset()
    expect(thumbs.thumbUrl(keep)).toBeUndefined()
    expect(revoked).toContain('blob:mock-1')
  })

  it('文件大小 / mtime 变化后重新取（缓存键含文件签名）', async () => {
    const readThumbnail = vi.fn(async () => ({ blob: new Blob(['thumb']) }))
    const thumbs = useFileThumbnails(() => providerWith(readThumbnail))
    const file = entry({ mtime: 1000, size: 12 })

    thumbs.bindThumb({} as Element, file)
    await vi.waitFor(() => expect(thumbs.thumbUrl(file)).toBeTruthy())

    const changed = entry({ mtime: 2000, size: 24 })
    thumbs.bindThumb({} as Element, changed)
    await vi.waitFor(() => expect(readThumbnail).toHaveBeenCalledTimes(2))
    expect(thumbs.thumbUrl(changed)).toBeTruthy()
  })
})
