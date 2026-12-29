import axios, { type AxiosRequestConfig } from 'axios'
import { ElMessage } from 'element-plus'
import type { Result } from '@mao/contracts'

declare module 'axios' {
  /** 页面自行处理错误提示时置 true，拦截器不再自动弹 toast（避免双重提示） */
  interface AxiosRequestConfig {
    skipErrorToast?: boolean
    /** 内部使用：apiGetWithHeaders 专用，拦截器改返回 { result, headers } */
    returnHeaders?: boolean
  }
}

export const api = axios.create({
  baseURL: import.meta.env.VITE_API_BASE_URL || '/api/v1',
  timeout: 30000,
  headers: {
    'Content-Type': 'application/json'
  }
})

// Request interceptor - add token
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token')
    if (token) {
      config.headers.Authorization = `Bearer ${token}`
    }
    // 无 body 请求移除默认 application/json：Fastify 对空 JSON body 直接 500
    // （FST_ERR_CTP_EMPTY_JSON_BODY，曾导致所有无 body 的 DELETE 静默 500）
    if (config.data === undefined || config.data === null) {
      config.headers.setContentType?.(false)
    }
    return config
  },
  (error) => {
    return Promise.reject(error)
  }
)

let refreshing: Promise<string | null> | null = null

// 用 refreshToken 换新 token；并发 401 共享同一次刷新。
async function refreshAccessToken(): Promise<string | null> {
  const refreshToken = localStorage.getItem('refreshToken')
  if (!refreshToken) return null
  try {
    const { data } = await axios.post(
      `${api.defaults.baseURL}/auth/refresh`,
      { refreshToken },
      { timeout: 10000 }
    ) as { data: Result<{ accessToken: string; refreshToken: string }> }
    const payload = data.data
    if (data.code !== 0 || !payload) return null
    localStorage.setItem('token', payload.accessToken)
    localStorage.setItem('refreshToken', payload.refreshToken)
    return payload.accessToken
  } catch {
    return null
  }
}

// Response interceptor - handle errors
api.interceptors.response.use(
  (response) => {
    // 文件下载：body 是原始文件而非 Result 信封，
    // 原样透传 response，由调用方检查 Content-Disposition / 解析错误 JSON。
    if (response.config.responseType === 'blob') {
      return response
    }
    // 后端统一响应 Result<T>（契约来自 @mao/contracts）
    const data = response.data as Result<unknown>
    if (data.code !== 0) {
      if (!response.config.skipErrorToast) {
        ElMessage.error(data.message || '请求失败')
      }
      return Promise.reject(new Error(data.message))
    }
    // apiGetWithHeaders 专用通道：返回 { result, headers }，不把 axios 细节塞进 Result 信封
    if (response.config.returnHeaders) {
      return { result: response.data, headers: response.headers }
    }
    // 成功分支仍返回 Result 信封（调用方继续解构 data）。
    return response.data
  },
  async (error) => {
    if (error.response) {
      const { status, config, data } = error.response
      if (status === 401) {
        // 静默刷新 token 后重试原请求；刷新失败才登出。
        const original = config as AxiosRequestConfig
        const url = original.url || ''
        if (url.includes('/auth/refresh') || url.includes('/auth/login') || url.includes('/auth/admin/login')) {
          forceLogout()
          return Promise.reject(error)
        }
        refreshing = refreshing ?? refreshAccessToken()
        const newToken = await refreshing.finally(() => {
          refreshing = null
        })
        if (newToken && !(original as { _retried?: boolean })._retried) {
          ;(original as { _retried?: boolean })._retried = true
          original.headers = { ...original.headers, Authorization: `Bearer ${newToken}` }
          return api.request(original)
        }
        forceLogout()
      } else if (!(config as AxiosRequestConfig | undefined)?.skipErrorToast) {
        ElMessage.error(data?.message || '请求失败')
      }
    } else if (!(error.config as AxiosRequestConfig | undefined)?.skipErrorToast) {
      ElMessage.error('网络错误')
    }
    return Promise.reject(error)
  }
)

function forceLogout() {
  localStorage.removeItem('token')
  localStorage.removeItem('refreshToken')
  // BASE_URL 随部署环境变化（生产 /admin/，dev /），硬编码 /admin/login 在 dev 下 404
  window.location.href = `${import.meta.env.BASE_URL}login`
}

/**
 * 需要响应头的 GET 请求（如 x-total-count 分页总数）：
 * 返回 { result, headers }，避免把 axios headers 塞进 Result 信封造成契约污染。
 */
/**
 * Result 信封解包系列（OD-23 收口）：拦截器成功分支返回信封本体而非 AxiosResponse，
 * 此前调用方靠 `const data = await apiGet(...)` 的类型谎言解出 payload。
 * apiGet 系列显式声明该语义：返回信封的 data 字段。泛型缺省 any 与旧行为一致，
 * 后续按端点逐个补类型。注意：responseType: 'blob' 与 returnHeaders 的请求
 * 不走这组包装（拦截器对两者返回非信封结构，仍直接用 api）。
 */
interface ApiEnvelope<T> { code: number; message: string; data: T }

export async function apiGet<T = any>(url: string, config?: AxiosRequestConfig): Promise<T> {
  const envelope = (await api.get(url, config)) as unknown as ApiEnvelope<T>
  return envelope.data
}

export async function apiPost<T = any>(url: string, body?: unknown, config?: AxiosRequestConfig): Promise<T> {
  const envelope = (await api.post(url, body, config)) as unknown as ApiEnvelope<T>
  return envelope.data
}

export async function apiPut<T = any>(url: string, body?: unknown, config?: AxiosRequestConfig): Promise<T> {
  const envelope = (await api.put(url, body, config)) as unknown as ApiEnvelope<T>
  return envelope.data
}

export async function apiPatch<T = any>(url: string, body?: unknown, config?: AxiosRequestConfig): Promise<T> {
  const envelope = (await api.patch(url, body, config)) as unknown as ApiEnvelope<T>
  return envelope.data
}

export async function apiDelete<T = any>(url: string, config?: AxiosRequestConfig): Promise<T> {
  const envelope = (await api.delete(url, config)) as unknown as ApiEnvelope<T>
  return envelope.data
}

export async function apiGetWithHeaders<T = unknown>(
  url: string,
  config?: AxiosRequestConfig
): Promise<{ result: Result<T>; headers: Record<string, unknown> }> {
  return api.get(url, { ...config, returnHeaders: true }) as unknown as Promise<{
    result: Result<T>
    headers: Record<string, unknown>
  }>
}
