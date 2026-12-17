/**
 * @vitest-environment jsdom
 */
// 回归 2026-12-17-sent-message-still-shows-draft-tag：
// 分屏 / 跨 Pane 移动后 KeepAlive 缓存出第二个 ChatInput，两个实例共用同一草稿键 s:<sessionId>。
// 新实例发送后 clearDraft 只清发送实例，旧实例的「切键保存 / 卸载兜底保存」把早已发送的文本
// 写回草稿槽位，左侧会话列表副标题重新挂上「草稿」标记。
// 修复：兜底保存双重设防——dirty（本实例真实编辑过）+ observedGenerations（键未被别人动过）；
// KeepAlive 重激活时按库内最新状态重新恢复草稿。
import { createApp, h, KeepAlive, nextTick, ref, type Ref } from 'vue'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useDraftStore } from '../../stores/draft'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

vi.mock('./QuickCommandPanel.vue', () => ({ default: { name: 'QuickCommandPanel', render: () => null } }))
vi.mock('./FileReferencePanel.vue', () => ({ default: { name: 'FileReferencePanel', render: () => null } }))
vi.mock('./ChatNewTaskConfigBar.vue', () => ({ default: { name: 'ChatNewTaskConfigBar', render: () => null } }))
vi.mock('./ChatPendingFileList.vue', () => ({ default: { name: 'ChatPendingFileList', render: () => null } }))
vi.mock('./ChatInputToolbar.vue', () => ({ default: { name: 'ChatInputToolbar', render: () => null } }))
vi.mock('./ChatMobileConfigRow.vue', () => ({ default: { name: 'ChatMobileConfigRow', render: () => null } }))
vi.mock('./ImageAnnotatorDialog.vue', () => ({ default: { name: 'ImageAnnotatorDialog', render: () => null } }))

import ChatInput from './ChatInput.vue'

interface ChatInputApi {
  getPlainText: () => string
  insertText: (text: string) => void
  restoreContent: (text: string, files: File[]) => void
}

function installDomShims() {
  if (typeof window.matchMedia !== 'function') {
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as typeof window.matchMedia
  }
  if (typeof document.elementFromPoint !== 'function') {
    document.elementFromPoint = () => null
  }
}

const SENT_TEXT = '发布测试/预发/生产'

/** 挂一个共享 pinia 的 ChatInput，返回句柄；draftKey 用 ref 支持切键模拟会话切换 */
function mountInput(pinia: Pinia, draftKey: Ref<string | null>, props: Record<string, unknown> = {}) {
  installDomShims()
  const el = document.createElement('div')
  document.body.appendChild(el)
  const exposed: { api: ChatInputApi | null } = { api: null }
  const app = createApp({
    setup() {
      return () => h(ChatInput, {
        ...props,
        draftKey: draftKey.value,
        ref: (value: unknown) => {
          exposed.api = value as ChatInputApi | null
        },
      })
    },
  })
  app.use(pinia)
  app.config.warnHandler = () => {}
  app.mount(el)
  return {
    api: () => exposed.api,
    destroy() {
      app.unmount()
      el.remove()
    },
  }
}

/** 模拟用户在编辑器里打字：走真实 TipTap 事务，触发 onUpdate（restore 的 setContent 不算） */
function typeText(input: { api: () => ChatInputApi | null }, text: string) {
  input.api()?.insertText(text)
}

describe('分屏双实例：已发送消息不再被旧实例写回草稿', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('主缺陷链路：A 输入 → B 恢复同一草稿并发送清空 → A 切键，不写回旧文本', async () => {
    const store = useDraftStore()
    const keyA = ref<string | null>('s:1')
    const keyB = ref<string | null>('s:1')

    // A：分屏前的旧实例，输入已发送的这句话
    const a = mountInput(pinia, keyA)
    await nextTick()
    typeText(a, SENT_TEXT)
    await nextTick()
    expect(store.getDraft('s:1')?.text).toBe(SENT_TEXT)

    // B：splitPane 后的新实例，挂载时 restoreDraft 读到同一份草稿
    const b = mountInput(pinia, keyB)
    await nextTick()
    await nextTick()
    expect(b.api()?.getPlainText()).toBe(SENT_TEXT)

    // 从 B 发送：清草稿 + 清编辑器（发送实例只清自己）
    store.clearDraft('s:1')
    b.api()!.restoreContent('', [])
    await nextTick()
    expect(store.getDraft('s:1')).toBeUndefined()

    // A 切走会话（watch draftKey → saveDraft(oldKey)）：修复前这里把已发送文本写回
    keyA.value = 's:2'
    await nextTick()
    await nextTick()
    expect(store.getDraft('s:1')).toBeUndefined()
    expect(a.api()?.getPlainText()).toBe('') // A 已按 s:2（无草稿）恢复，编辑器清空

    a.destroy()
    b.destroy()
  })

  it('卸载路径：A 输入 → B 发送清空 → A 卸载（KeepAlive 淘汰 / Pane 关闭），不写回', async () => {
    const store = useDraftStore()
    const keyA = ref<string | null>('s:1')
    const keyB = ref<string | null>('s:1')

    const a = mountInput(pinia, keyA)
    await nextTick()
    typeText(a, SENT_TEXT)
    await nextTick()

    const b = mountInput(pinia, keyB)
    await nextTick()
    await nextTick()

    store.clearDraft('s:1')
    b.api()!.restoreContent('', [])
    await nextTick()
    expect(store.getDraft('s:1')).toBeUndefined()

    // A 卸载（onBeforeUnmount → saveFallback）：修复前旧文本复活
    a.destroy()
    expect(store.getDraft('s:1')).toBeUndefined()
    b.destroy()
  })

  it('发送后同会话新输入不被旧实例覆盖：A 编辑过但 B 已推进版本号，A 卸载放弃保存', async () => {
    const store = useDraftStore()
    const keyA = ref<string | null>('s:1')
    const keyB = ref<string | null>('s:1')

    const a = mountInput(pinia, keyA)
    await nextTick()
    typeText(a, SENT_TEXT)
    await nextTick()

    const b = mountInput(pinia, keyB)
    await nextTick()
    await nextTick()
    store.clearDraft('s:1')
    b.api()!.restoreContent('', [])
    await nextTick()

    // 发送后用户在 B 里新打的草稿（同键）
    typeText(b, '新草稿')
    await nextTick()
    expect(store.getDraft('s:1')?.text).toBe('新草稿')

    // A 卸载：dirty=true 但 s:1 的版本号已被 B 推进 → 放弃，不覆盖新草稿
    a.destroy()
    expect(store.getDraft('s:1')?.text).toBe('新草稿')
    b.destroy()
  })

  it('正常流不受影响：无并发实例时输入 → 切键保存 → 卸载保存都照常', async () => {
    const store = useDraftStore()
    const key = ref<string | null>('s:1')

    const view = mountInput(pinia, key)
    await nextTick()
    typeText(view, '正常草稿')
    await nextTick()
    expect(store.getDraft('s:1')?.text).toBe('正常草稿')

    key.value = 's:2'
    await nextTick()
    await nextTick()
    expect(store.getDraft('s:1')?.text).toBe('正常草稿') // 切键兜底保存生效
    expect(store.getDraft('s:2')).toBeUndefined() // s:2 无草稿：不写空壳条目，编辑器清空

    typeText(view, '第二个会话的草稿')
    await nextTick()
    view.destroy()
    expect(store.getDraft('s:2')?.text).toBe('第二个会话的草稿') // 卸载兜底保存生效
  })

  it('KeepAlive 重激活：停用期间库内草稿被清（已发送），重激活后编辑器不再露出旧文本', async () => {
    const store = useDraftStore()
    installDomShims()
    const el = document.createElement('div')
    document.body.appendChild(el)
    const show = ref(true)
    const exposed: { api: ChatInputApi | null } = { api: null }
    const app = createApp({
      setup() {
        return () => h(KeepAlive, null, {
          default: () => (show.value
            ? h(ChatInput, {
              draftKey: 's:1',
              ref: (value: unknown) => {
                exposed.api = value as ChatInputApi | null
              },
            })
            : null),
        })
      },
    })
    app.use(pinia)
    app.config.warnHandler = () => {}
    app.mount(el)

    await nextTick()
    typeText({ api: () => exposed.api }, SENT_TEXT)
    await nextTick()

    // 发送清空（模拟 B 实例发送语义后停用）
    store.clearDraft('s:1')
    exposed.api!.restoreContent('', [])
    await nextTick()

    // 停用（切走页签）→ 库内无草稿 → 重激活
    show.value = false
    await nextTick()
    show.value = true
    await nextTick()
    await nextTick()

    expect(exposed.api?.getPlainText()).toBe('') // 修复前：旧文本重新露出

    app.unmount()
    el.remove()
  })
})
