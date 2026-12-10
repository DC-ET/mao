/**
 * 「在浏览器中打开」出口（HTML 文件）。
 *
 * 只在 LOCAL 工作区 + Electron 壳可用：文件就在本机，把绝对路径交主进程
 * `shell.openPath`，由系统浏览器直接加载这份文件——同目录的样式 / 脚本 / 图片等
 * 相对资源全部有效，与双击打开的效果一致。
 *
 * CLOUD（含本机代理他端 LOCAL 会话）不提供：文件在服务端 / 另一台设备上，本机没有
 * 可交给系统浏览器的路径；服务端内联渲染 HTML 需要独立的沙箱端点，不在本次范围。
 * provider 的 `localFileSystem` 标记是唯一可靠判据——CLOUD provider 的
 * getAbsolutePath 返回的是服务端路径，不能拿来判定。
 */
import { computed } from 'vue'
import type { WorkspaceFileProvider } from './workspace-file-provider'

export interface OpenInBrowserResult {
  ok: boolean
  error?: string
}

/** HTML 文件判定（扩展名大小写不敏感，允许查询串之外的普通路径）。 */
export function isHtmlPath(filePath: string): boolean {
  const base = filePath.split(/[/\\]/).pop() ?? filePath
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return false
  const ext = base.slice(dot + 1).toLowerCase()
  return ext === 'html' || ext === 'htm'
}

export function useOpenInBrowser(
  getProvider: () => WorkspaceFileProvider | null,
  getFilePath: () => string,
) {
  const canOpenInBrowser = computed(() => {
    if (!isHtmlPath(getFilePath())) return false
    if (getProvider()?.localFileSystem !== true) return false
    return typeof window !== 'undefined' && typeof window.electronAPI?.openInBrowser === 'function'
  })

  async function openInBrowser(): Promise<OpenInBrowserResult> {
    if (!canOpenInBrowser.value) {
      return { ok: false, error: '当前环境不支持在浏览器中打开，请在桌面客户端打开本地工作区文件' }
    }
    const absPath = getProvider()?.getAbsolutePath?.(getFilePath())
    if (!absPath) return { ok: false, error: '无法解析文件路径' }
    const result = await window.electronAPI?.openInBrowser?.(absPath)
    if (!result) return { ok: false, error: '当前环境不支持在浏览器中打开' }
    return result
  }

  return { canOpenInBrowser, openInBrowser }
}
