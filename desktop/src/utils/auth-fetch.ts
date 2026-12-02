import { getToken } from './auth-storage'
import { refreshAccessToken } from './token-refresh'

/**
 * 带鉴权的 `fetch`：自动附加 Bearer，401 时刷新 access token 后重试一次。
 *
 * 为什么需要它：axios 响应拦截器会在 401 时静默续期，裸 `fetch` 不会。下载 / 预览 / 导出
 * 这类为了 Blob、流式或原生下载而走 fetch 的请求，用的都是内存里的 access token——
 * 页面挂着超过 24 小时（token 有效期）后点下载会直接 401「未登录或登录已过期」，
 * 而刷新页面时任意 axios 请求（如 /users/me）触发了续期，于是「刷新后再点就成功」。
 * 2026-12-02 线上日志即为此形态：`POST /files/send-download-ticket` 连续 401，
 * 随后 `/users/me` 401 → `POST /auth/refresh` 200 → 重新点下载 200。
 *
 * 重试时同时替换 URL query 里渲染期拼入的 `token=`：deliveryUrl 在渲染时把 token 拼进
 * 下载链接，只换请求头的话旧 token 仍在 URL 里，后端 query 通道会再次判定过期。
 */
export async function authFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const first = await sendWithToken(input, init, getToken())
  if (first.status !== 401) return first

  let refreshed: string
  try {
    refreshed = await refreshAccessToken()
  } catch {
    // 无 refresh token / refresh 失败：保持原 401 响应，由调用方展示错误并由 axios
    // 拦截器负责强制下线，这里不重复跳登录页。
    return first
  }
  // 原响应 body 不再读取；不取消会让连接一直挂着
  void first.body?.cancel().catch(() => {})
  return sendWithToken(input, init, refreshed)
}

function sendWithToken(input: string | URL, init: RequestInit, token: string | null): Promise<Response> {
  const href = typeof input === 'string' ? input : input.toString()
  return fetch(replaceTokenQuery(href, token), withAuthHeader(init, token))
}

/** 只替换已有 `token=` 参数，不重建整条 query（避免 URLSearchParams 把 `%20` 改成 `+`）。 */
function replaceTokenQuery(href: string, token: string | null): string {
  if (!token || !/[?&]token=/.test(href)) return href
  return href.replace(/([?&])token=[^&]*/g, `$1token=${encodeURIComponent(token)}`)
}

function withAuthHeader(init: RequestInit, token: string | null): RequestInit {
  if (!token) return init
  const raw = init.headers
  if (raw instanceof Headers || Array.isArray(raw)) {
    const headers = new Headers(raw)
    headers.set('Authorization', `Bearer ${token}`)
    return { ...init, headers }
  }
  return {
    ...init,
    headers: { ...(raw ?? {}), Authorization: `Bearer ${token}` },
  }
}
