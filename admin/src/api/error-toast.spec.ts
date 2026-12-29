import { beforeEach, describe, expect, it, vi } from 'vitest'

const { errorMock } = vi.hoisted(() => ({ errorMock: vi.fn() }))
vi.mock('element-plus', () => ({ ElMessage: { error: errorMock } }))

import { api } from './index'

/** 无响应错误（断网 / 超时）：skipErrorToast 必须同样抑制网络错误提示 */
function networkFailure(config: unknown) {
  return Object.assign(new Error('Network Error'), { config })
}

describe('admin api 拦截器 skipErrorToast', () => {
  beforeEach(() => {
    errorMock.mockClear()
  })

  it('断网错误 + skipErrorToast 不弹「网络错误」', async () => {
    await expect(api.get('/statistics/online-devices', {
      skipErrorToast: true,
      adapter: (config) => Promise.reject(networkFailure(config)),
    })).rejects.toBeTruthy()
    expect(errorMock).not.toHaveBeenCalled()
  })

  it('断网错误未设置 skipErrorToast 时仍提示「网络错误」', async () => {
    await expect(api.get('/statistics/online-devices', {
      adapter: (config) => Promise.reject(networkFailure(config)),
    })).rejects.toBeTruthy()
    expect(errorMock).toHaveBeenCalledWith('网络错误')
  })
})
