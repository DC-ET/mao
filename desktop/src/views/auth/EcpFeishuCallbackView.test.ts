// EcpFeishuCallbackView 回收路径回归：
// - 缺 state/code → 回登录页并提示；
// - 安卓系统浏览器：成功后关不掉自己（window.closed 恒 false），停在「返回 App」卡片
//   （deep link 锚点 + 兜底「在浏览器中继续」），不自动 router.replace；
// - 桌面：成功后 400ms 关窗失败则本页跳转目标路由；
// - 业务失败 → 回登录页。
// Node 环境无 DOM：同 ChannelBindConfirmView.test.ts 套路（compileScript + function 模板 + 无 DOM 渲染器），
// 另需自建 window/document 桩（页面用到 document.title / window.close / window.setTimeout / window.closed）。
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import * as Vue from 'vue'
import { nextTick, createRenderer } from 'vue'
import { parse, compileScript } from '@vue/compiler-sfc'
import { compile } from '@vue/compiler-dom'

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useSSRContext: () => ({ modules: new Set(), scopeId: null, styles: null }),
  }
})

const captured = vi.hoisted(() => ({
  route: { query: {} as Record<string, string> },
  replace: vi.fn(async () => undefined),
  post: vi.fn(),
  applyLogin: vi.fn(async () => undefined),
  /** utils/app-return 的安卓判定开关（真实逻辑由 app-return.test.ts 覆盖） */
  isAndroid: false,
  redirect: null as string | null,
  toasts: [] as string[],
}))

vi.mock('vue-router', () => ({
  useRoute: () => captured.route,
  useRouter: () => ({ replace: captured.replace }),
}))

vi.mock('element-plus', () => ({
  ElMessage: { error: (m: string) => captured.toasts.push(m) },
}))

vi.mock('../../api', () => ({ api: { post: captured.post } }))

vi.mock('../../stores/auth', () => ({
  useAuthStore: () => ({ applyLogin: captured.applyLogin }),
}))

vi.mock('../../utils/login-redirect', () => ({
  readRedirectQuery: () => captured.redirect,
  safeRedirect: (target: string | null) => target ?? '/',
}))

vi.mock('../../utils/app-return', async (importOriginal) => {
  const actual = await importOriginal<{ APP_RETURN_DEEP_LINK: string }>()
  return { ...actual, isAndroidBrowser: () => captured.isAndroid }
})

import EcpFeishuCallbackView from './EcpFeishuCallbackView.vue'

const descriptor = parse(readFileSync(new URL('./EcpFeishuCallbackView.vue', import.meta.url), 'utf8')).descriptor
const script = compileScript(descriptor, { id: 'ecp-feishu-callback' })
const compiled = compile(descriptor.template!.content, {
  mode: 'function',
  prefixIdentifiers: true,
  bindingMetadata: script.bindings,
})
const clientRender = new Function('Vue', compiled.code)(Vue) as (ctx: unknown, cache: unknown) => unknown

const CallbackPanel = {
  ...(EcpFeishuCallbackView as object),
  render: clientRender,
}

interface StubEl { tag: string; children: StubNode[]; parent: StubEl | null; props: Record<string, unknown> }
type StubNode = StubEl | { text: string; parent: StubEl | null }

function nodeOps() {
  const handlers = new Map<StubEl, Record<string, Array<(e?: unknown) => unknown>>>()
  const createElement = (tag: string): StubEl => ({ tag, children: [], parent: null, props: {} })
  const createText = (text: string): StubNode => ({ text, parent: null })
  return {
    handlers,
    ops: {
      createElement,
      createText,
      createComment: (t: string) => createText(t),
      setText: (n: StubNode, t: string) => { if ('text' in n) n.text = String(t) },
      setElementText: (el: StubEl, t: string) => { el.children = [{ text: String(t), parent: el }] },
      insert: (child: StubNode, parent: StubEl) => { child.parent = parent; parent.children.push(child) },
      remove: (child: StubNode) => {
        const p = child.parent
        if (p && !('text' in p)) {
          const i = p.children.indexOf(child)
          if (i >= 0) p.children.splice(i, 1)
        }
        child.parent = null
      },
      parentNode: (n: StubNode) => n.parent ?? null,
      nextSibling: (n: StubNode) => {
        const p = n.parent
        if (!p) return null
        return p.children[p.children.indexOf(n) + 1] ?? null
      },
      querySelector: () => null,
      setScopeId: () => {},
      cloneNode: (el: StubEl) => el,
      insertStaticContent: () => [createElement('static-start'), createElement('static-end')] as [StubEl, StubEl],
      patchProp: (el: StubEl, key: string, _prev: unknown, next: unknown) => {
        el.props[key] = next
        if (!/^on[A-Z]/.test(key)) return
        const name = key.slice(2).toLowerCase()
        const fns = Array.isArray(next) ? next : [next]
        for (const fn of fns) {
          if (typeof fn !== 'function') continue
          const rec = handlers.get(el) ?? {}
          const arr = rec[name] ?? []
          arr.push(fn as (e?: unknown) => unknown)
          rec[name] = arr
          handlers.set(el, rec)
        }
      },
    },
  }
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) { await Promise.resolve(); await nextTick() }
}

function mount() {
  const { ops, handlers } = nodeOps()
  const { createApp } = createRenderer(ops as never)
  const root = ops.createElement('root')
  const app = createApp(CallbackPanel as never)
  const errors: unknown[] = []
  app.config.warnHandler = () => {}
  app.config.errorHandler = (err) => { errors.push(err) }
  app.mount(root as never)
  if (errors.length) throw errors[0]

  const findAll = (pred: (el: StubEl) => boolean): StubEl[] => {
    const out: StubEl[] = []
    const walk = (el: StubEl) => {
      if (pred(el)) out.push(el)
      for (const c of el.children) if (!('text' in c)) walk(c)
    }
    for (const c of root.children) if (!('text' in c)) walk(c)
    return out
  }
  const textAll = (): string => {
    const parts: string[] = []
    const walk = (el: StubEl) => {
      for (const c of el.children) {
        if ('text' in c) parts.push(c.text)
        else walk(c)
      }
    }
    for (const c of root.children) if (!('text' in c)) walk(c)
    return parts.join('|')
  }
  const clickAnchor = (label: string): void => {
    const anchor = findAll((el) => {
      if (el.tag !== 'a') return false
      const parts: string[] = []
      const walk = (n: StubNode) => {
        if ('text' in n) parts.push(n.text)
        else for (const c of n.children) walk(c)
      }
      walk(el)
      return parts.join('').includes(label)
    })[0]
    if (!anchor) throw new Error(`anchor not found: ${label}`)
    const fn = handlers.get(anchor)?.click?.slice(-1)[0]
    if (!fn) throw new Error(`no click handler: ${label}`)
    // @click.prevent 的修饰符包装会取 event.preventDefault/stopPropagation
    fn({ preventDefault: () => {}, stopPropagation: () => {} })
  }
  return { findAll, textAll, clickAnchor }
}

// window/document 桩：closed 恒 false 模拟「系统浏览器/被拦弹窗关不掉自己」
const originalWindow = globalThis.window
const originalDocument = (globalThis as { document?: unknown }).document
const windowStub = {
  closed: false,
  close: vi.fn(),
  setTimeout: (fn: TimerHandler, ms?: number) => setTimeout(fn, ms),
}

function installGlobals() {
  Object.defineProperty(globalThis, 'window', { value: windowStub, writable: true, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: { title: '' }, writable: true, configurable: true })
}

function restoreGlobals() {
  if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
  else globalThis.window = originalWindow
  if (originalDocument === undefined) delete (globalThis as { document?: unknown }).document
  else (globalThis as { document?: unknown }).document = originalDocument
}

describe('EcpFeishuCallbackView', () => {
  beforeEach(() => {
    captured.route = { query: { state: 'st-1', code: 'code-1' } }
    captured.redirect = null
    captured.isAndroid = false
    captured.toasts.length = 0
    captured.post.mockReset()
    captured.replace.mockClear()
    captured.applyLogin.mockClear()
    windowStub.close.mockReset()
    windowStub.closed = false
    installGlobals()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    restoreGlobals()
  })

  it('缺少授权参数：回登录页并提示', async () => {
    captured.route = { query: {} }
    const m = mount()
    await flush()
    expect(captured.post).not.toHaveBeenCalled()
    expect(captured.replace).toHaveBeenCalledWith('/login')
    expect(captured.toasts).toContain('飞书回调参数不完整')
    expect(m.textAll()).toContain('缺少授权参数')
  })

  it('安卓系统浏览器：登录成功停在「返回 App」卡片，不自动跳转；兜底链接可本页继续', async () => {
    captured.isAndroid = true
    captured.post.mockResolvedValue({ data: { accessToken: 'tk', refreshToken: 'rf', user: { id: 1 } } })
    const m = mount()
    await flush()
    expect(captured.post).toHaveBeenCalledWith('/auth/ecp/feishu/callback', { state: 'st-1', code: 'code-1' })
    expect(captured.applyLogin).toHaveBeenCalledTimes(1)
    expect(windowStub.close).toHaveBeenCalled()

    vi.advanceTimersByTime(400)
    await flush()
    // 关不掉自己（closed=false）：停在卡片，不 router.replace
    expect(captured.replace).not.toHaveBeenCalled()
    expect(m.textAll()).toContain('登录成功')
    expect(m.textAll()).toContain('请返回 Mao App')
    const deepLink = m.findAll((el) => el.tag === 'a' && el.props['href'] === 'mao://return')
    expect(deepLink).toHaveLength(1)

    // 兜底：在浏览器中继续 → 跳目标路由
    m.clickAnchor('在浏览器中继续')
    await flush()
    expect(captured.replace).toHaveBeenCalledWith('/')
  })

  it('桌面浏览器：关窗失败后 400ms 本页跳转目标路由，无返回卡片', async () => {
    captured.redirect = '/chat'
    captured.post.mockResolvedValue({ data: { accessToken: 'tk', refreshToken: 'rf', user: { id: 1 } } })
    const m = mount()
    await flush()
    expect(captured.replace).not.toHaveBeenCalled()

    vi.advanceTimersByTime(400)
    await flush()
    expect(captured.replace).toHaveBeenCalledWith('/chat')
    expect(m.textAll()).not.toContain('请返回 Mao App')
    expect(m.findAll((el) => el.tag === 'a' && el.props['href'] === 'mao://return')).toHaveLength(0)
  })

  it('登录失败：回登录页并提示原因', async () => {
    captured.post.mockRejectedValue({ message: 'state 已使用' })
    const m = mount()
    await flush()
    expect(captured.replace).toHaveBeenCalledWith('/login')
    expect(captured.toasts).toContain('state 已使用')
    expect(m.textAll()).toContain('登录失败')
  })
})
