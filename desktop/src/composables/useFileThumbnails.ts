import { reactive } from 'vue'
import type { FileNode } from '../types/file-browser'
import { iconKindOf } from '../utils/file-manager'
import type { WorkspaceFileProvider } from './workspace-file-provider'

/**
 * 文件管理图标视图的图片缩略图。
 *
 * 一个目录最多 500 条，原图动辄几 MB：只在格子进入视口（含 200px 预取）时才取一张，
 * 同一 path + mtime + size 命中缓存直接复用，切排序 / 改选中都不会重复请求。
 * 失败（非图片、超大、解码失败）记入 failed 保持类型图标，不再重试。
 * 目录切换或组件卸载统一 revoke object URL，避免 blob 泄漏。
 */
export function useFileThumbnails(getProvider: () => WorkspaceFileProvider | null | undefined) {
  const urls = reactive(new Map<string, string>())
  const loading = new Set<string>()
  const failed = new Set<string>()
  const pending = new WeakMap<Element, FileNode>()
  let observer: IntersectionObserver | null = null

  /** 缓存键带上 mtime/size：文件被覆盖后自动失效，不用等刷新目录 */
  function keyOf(entry: FileNode): string {
    return `${entry.path}|${entry.mtime ?? 0}|${entry.size ?? 0}`
  }

  /** 与图标分类同源（utils/file-manager），避免两处各写一份图片扩展名清单 */
  function isCandidate(entry: FileNode): boolean {
    return iconKindOf(entry.name, entry.isDirectory, entry.isSymlink) === 'image'
  }

  function thumbUrl(entry: FileNode): string | undefined {
    if (!isCandidate(entry)) return undefined
    return urls.get(keyOf(entry))
  }

  function ensureObserver(): IntersectionObserver | null {
    if (observer != null) return observer
    if (typeof IntersectionObserver === 'undefined') return null
    observer = new IntersectionObserver((records) => {
      for (const record of records) {
        if (!record.isIntersecting) continue
        const entry = pending.get(record.target)
        pending.delete(record.target)
        observer?.unobserve(record.target)
        if (entry != null) void load(entry)
      }
    }, { rootMargin: '200px' })
    return observer
  }

  async function load(entry: FileNode): Promise<void> {
    const key = keyOf(entry)
    if (urls.has(key) || loading.has(key) || failed.has(key)) return
    const provider = getProvider()
    if (provider?.readThumbnail == null) {
      failed.add(key)
      return
    }
    loading.add(key)
    try {
      const result = await provider.readThumbnail(entry.path)
      if (result.blob == null || result.blob.size === 0) {
        failed.add(key)
        return
      }
      urls.set(key, URL.createObjectURL(result.blob))
    } catch {
      failed.add(key)
    } finally {
      loading.delete(key)
    }
  }

  /** 格子 ref 回调：只登记图片条目；老内核没有 IntersectionObserver 时直接加载 */
  function bindThumb(el: Element | null | undefined, entry: FileNode): void {
    if (el == null || !isCandidate(entry)) return
    const key = keyOf(entry)
    if (urls.has(key) || loading.has(key) || failed.has(key)) return
    const io = ensureObserver()
    if (io == null) {
      void load(entry)
      return
    }
    pending.set(el, entry)
    io.observe(el)
  }

  /** 目录切换后回收已不在列表里的 URL（按 path/mtime/size 判断） */
  function retain(entries: FileNode[]): void {
    const keep = new Set(entries.map(keyOf))
    for (const [key, url] of urls) {
      if (keep.has(key)) continue
      URL.revokeObjectURL(url)
      urls.delete(key)
    }
    for (const key of failed) {
      if (!keep.has(key)) failed.delete(key)
    }
  }

  /** provider 变化（切换会话 / 本地-云端切换）时整体失效 */
  function reset(): void {
    for (const url of urls.values()) URL.revokeObjectURL(url)
    urls.clear()
    loading.clear()
    failed.clear()
    observer?.disconnect()
    observer = null
  }

  return { thumbUrl, bindThumb, retain, reset }
}
