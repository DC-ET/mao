// @vitest-environment jsdom
// 【2026-12-26 逻辑 BUG 评审回归用例】见 docs/code-review/2026-12-26-verified-logic-bugs.md
// 缺陷已修复，原 it.fails / todo 锚点已转正为普通回归用例。
/**
 * 审计复现（2026-12-26）：「我的设备」页「复制设备 ID」与信号哨兵「轮询记录」抽屉的复制按钮
 * 直接调 navigator.clipboard.writeText，没走 utils/clipboard.copyText 的 execCommand 回退。
 *
 * 预期依据：desktop/src/utils/clipboard.ts 注释——
 *   「navigator.clipboard 仅在安全上下文（HTTPS / localhost / file）可用，
 *    通过 http://IP:端口 访问时不可用，这里回退到 document.execCommand('copy')」。
 * 非安全上下文里 navigator.clipboard 为 undefined，这两个入口会抛 TypeError 落进 catch，
 * 一律提示「复制失败」，而全站其它复制按钮（走 copyText）照常可复制。
 */
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import ElementPlus, { ElMessage } from 'element-plus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('vue-router', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ query: {}, path: '/' }),
}))

import DevicesView from './views/settings/DevicesView.vue'
import SignalCheckDrawer from './views/settings/SignalCheckDrawer.vue'
import { api } from './api'

const getSpy = vi.spyOn(api, 'get')

const DEVICE = {
  deviceId: 'dev-7f3a9c', deviceName: 'MacBook Pro', platform: 'macos', online: true, current: false,
  canCreateLocal: true, removable: false, defaultWorkspace: '/Users/me/proj',
  lastClientType: 'desktop', clientVersion: '0.0.600',
}

async function mountDevices() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(DevicesView as never) })
  app.use(pinia)
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await new Promise(r => setTimeout(r, 10))
  return { host, app }
}

async function mountCheckDrawer() {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(SignalCheckDrawer as never, {
      modelValue: true,
      watcher: { id: 7, name: '汇率哨兵', compareMode: 'HASH', probeType: 'HTTP' },
      checks: {
        rows: [{ id: 1, checkedAt: '2026-12-26T10:00:00', changed: 0, error: null, httpStatus: 200, newValueSnippet: '{"price":7.31}' }],
        total: 1,
      },
      loading: false,
      page: 1,
    } as never),
  })
  app.use(createPinia())
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await nextTick()
  await new Promise(r => setTimeout(r, 10))
  return { app }
}

/** http://IP 访问（非安全上下文）：Clipboard API 不存在；execCommand 回退可用 */
function emulateInsecureContext() {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => undefined })
  document.execCommand = vi.fn(() => true) as any
}

/** HTTPS / 桌面端（安全上下文）：Clipboard API 可用 */
function emulateSecureContext() {
  const writeText = vi.fn(async (_text: string) => undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => ({ writeText }) })
  return writeText
}

beforeEach(() => {
  document.body.innerHTML = ''
  getSpy.mockReset()
  getSpy.mockResolvedValue({ data: { localDevices: [DEVICE], onlineClients: [] } } as any)
})
afterEach(() => {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => undefined })
  delete (document as any).execCommand
})

describe('DevicesView「复制设备 ID」', () => {
  it('对照：安全上下文走 navigator.clipboard，复制成功不报错', async () => {
    const writeText = emulateSecureContext()
    const errorSpy = vi.spyOn(ElMessage, 'error').mockImplementation(() => ({}) as any)
    const { host, app } = await mountDevices()
    try {
      const btn = host.querySelector('.copy-btn') as HTMLButtonElement
      expect(btn).toBeTruthy()
      btn.click()
      await new Promise(r => setTimeout(r, 10))
      expect(writeText).toHaveBeenCalledWith('dev-7f3a9c')
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
      app.unmount()
    }
  })

  it('http://IP 访问（无 navigator.clipboard）时复制必失败，不走 execCommand 回退', async () => {
    emulateInsecureContext()
    const errorSpy = vi.spyOn(ElMessage, 'error').mockImplementation(() => ({}) as any)
    const { host, app } = await mountDevices()
    try {
      const btn = host.querySelector('.copy-btn') as HTMLButtonElement
      expect(btn).toBeTruthy()
      btn.click()
      await new Promise(r => setTimeout(r, 10))

      // 与全站其它复制入口同口径：应回退 execCommand 完成复制
      expect(document.execCommand).toHaveBeenCalledWith('copy')
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
      app.unmount()
    }
  })
})

describe('SignalCheckDrawer 轮询记录复制', () => {
  it('对照：安全上下文走 navigator.clipboard，复制成功不提示失败', async () => {
    const writeText = emulateSecureContext()
    const warnSpy = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({}) as any)
    const { app } = await mountCheckDrawer()
    try {
      ;(document.querySelector('.check-card-head') as HTMLElement).click()
      await nextTick()
      const btn = document.querySelector('.sample-box .copy-btn') as HTMLButtonElement
      expect(btn).toBeTruthy()
      btn.click()
      await new Promise(r => setTimeout(r, 10))
      // 采样值经 JSON 美化后复制：只断言确实把这段采样写进了剪贴板
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(String(writeText.mock.calls[0][0])).toContain('7.31')
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      app.unmount()
    }
  })

  it('http://IP 访问（无 navigator.clipboard）时复制提示「复制失败」，不走 execCommand 回退', async () => {
    emulateInsecureContext()
    const warnSpy = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({}) as any)
    const { app } = await mountCheckDrawer()
    try {
      ;(document.querySelector('.check-card-head') as HTMLElement).click()
      await nextTick()
      const btn = document.querySelector('.sample-box .copy-btn') as HTMLButtonElement
      expect(btn).toBeTruthy()
      btn.click()
      await new Promise(r => setTimeout(r, 10))

      expect(document.execCommand).toHaveBeenCalledWith('copy')
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      app.unmount()
    }
  })
})
