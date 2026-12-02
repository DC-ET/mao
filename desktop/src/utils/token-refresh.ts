import axios from 'axios'
import type { Result } from '@mao/contracts'
import { getRefreshToken, setTokens } from './auth-storage'
import { apiBaseUrl } from './api-base'

/**
 * 用 refresh token 换新 access token，并写入 auth-storage。
 *
 * 单飞：并发调用共享同一个在途请求。刷新接口签发的 refresh token 不轮换作废，
 * 但重复刷新没有意义，且会让 axios 拦截器与裸 fetch 两条链路互相打乱「谁拿到了最新 token」。
 */
let inFlight: Promise<string> | null = null

export function refreshAccessToken(): Promise<string> {
  if (inFlight == null) {
    inFlight = doRefresh().finally(() => {
      inFlight = null
    })
  }
  return inFlight
}

async function doRefresh(): Promise<string> {
  const refreshToken = getRefreshToken()
  if (!refreshToken) throw new Error('No refresh token')

  const baseURL = apiBaseUrl()
  const resp = await axios.post<Result<{ accessToken: string; refreshToken: string }>>(
    `${baseURL}/auth/refresh`,
    { refreshToken }
  )
  const { data } = resp.data
  if (!data) throw new Error('Refresh failed: empty data')

  await setTokens(data.accessToken, data.refreshToken)
  return data.accessToken
}
