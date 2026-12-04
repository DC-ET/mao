import { apiBaseUrl } from './api-base'

/** 与后端 isStoredAvatarUrl 同一口径：站内 /uploads/ 或 http(s)，拒绝脚本地址和路径穿越。 */
const AVATAR_URL_MAX_LENGTH = 2048

export function isStoredAvatarUrl(url?: string | null): boolean {
  const value = url?.trim() ?? ''
  if (!value || value.length > AVATAR_URL_MAX_LENGTH || /\s/.test(value)) return false
  if (value.startsWith('/uploads/')) {
    return !value.includes('..') && !value.includes('\\')
  }
  try {
    const parsed = new URL(value)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** 本地上传路径以 API 服务为基准；OSS 等绝对 URL 原样使用。 */
export function resolveAvatarUrl(url?: string | null): string | undefined {
  if (!url || !isStoredAvatarUrl(url)) return undefined
  if (!url.startsWith('/uploads/')) return url
  const apiBase = apiBaseUrl()
  return new URL(url, new URL(apiBase, window.location.href)).href
}
