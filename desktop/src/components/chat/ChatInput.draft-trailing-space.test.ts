/**
 * @vitest-environment jsdom
 */
// 回归 2026-12-26：消息发出去了，输入框没有清空（边路任务首发）。
// 根因：文件/指令 chip 插入后自动补一个空格，chip 在段落末尾时该空格处于段尾。侧边栏新建边路任务
// （占位 key）首次发送时，side_session_created 把 tab.sideSessionId 从占位变成真实 id，draftKey 随之
// 由占位键切到 side:<id>；ChatInput watch(draftKey) 走 restoreDraft 用 setContent(html) 解析草稿 HTML，
// HTML 解析默认吞掉段尾空格 → 编辑器文本比发送时原文少一个空格 → 发送收尾 clearInputIfUnedited 的
// 「逐字相等」判定为已编辑而拒绝清空输入框。
// 修复：restoreDraft 的 setContent 传 parseOptions.preserveWhitespace: 'full'，草稿 HTML 原样还原。
import { createApp, h, nextTick, ref, type Ref } from 'vue'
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
  clearInput: () => void
  insertFileReference: (filePath: string) => void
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

function mountInput(pinia: Pinia, draftKey: Ref<string | null>) {
  installDomShims()
  const el = document.createElement('div')
  document.body.appendChild(el)
  const exposed: { api: ChatInputApi | null } = { api: null }
  const app = createApp({
    setup() {
      return () => h(ChatInput, {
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

const CHIP_HTML =
  '<p><span data-file-reference="" data-file-path="docs/plan/a.md" class="editor-tag editor-tag-file">a.md</span> </p>'
  + '<p></p>'
  + '<p><span data-quick-command="" data-command-type="command" data-command-name="plan_review" class="editor-tag editor-tag-command">plan_review</span></p>'
// 真实发送文本（fileReference 节点 renderText 为 @{path}@，后面隔着段落换行仍保留 chip 后的空格）
const SENT_TEXT = '@{docs/plan/a.md}@ \n\n#{plan_review}#'

describe('ChatInput 草稿还原保留 chip 后的段尾空格，发送收尾才能判定未编辑并清空', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('从草稿 HTML 恢复后文本与发送原文逐字相等（含 chip 后的段尾空格）', async () => {
    const store = useDraftStore()
    store.setDraft('side:9', { html: CHIP_HTML, text: SENT_TEXT, files: [] })

    const input = mountInput(pinia, ref<string | null>('side:9'))
    await nextTick()
    await nextTick()

    expect(input.api()?.getPlainText()).toBe(SENT_TEXT)
    // clearInputIfUnedited 同口径：相等才清空（不等时输入框会保留已发内容）
    if (input.api()?.getPlainText() === SENT_TEXT) input.api()?.clearInput()
    expect(input.api()?.getPlainText()).toBe('')
    input.destroy()
  })

  it('边路首发切键（占位 key → side:真实id）经 rekey + restoreDraft 后文本不被改写', async () => {
    const store = useDraftStore()
    const draftKey = ref<string | null>('side_tab_tmp')
    const input = mountInput(pinia, draftKey)
    await nextTick()
    await nextTick()

    // 模拟用户插入文件引用 chip：insertFileReference 会在 chip 后补一个空格
    input.api()?.insertFileReference('docs/plan/a.md')
    await nextTick()
    // 再补一个空段落 + 指令 chip 文本，形成「chip 后空格在段尾」的草稿（插入空格那次 onUpdate 已把 HTML 落进草稿）
    store.setDraft('side_tab_tmp', { html: CHIP_HTML, text: SENT_TEXT, files: [] })

    // side_session_created：SideChatPanel rekey 占位键 → side:9，draftKey 随之切换
    store.rekey('side_tab_tmp', 'side:9')
    draftKey.value = 'side:9'
    await nextTick()
    await nextTick()

    expect(input.api()?.getPlainText()).toBe(SENT_TEXT)
    if (input.api()?.getPlainText() === SENT_TEXT) input.api()?.clearInput()
    expect(input.api()?.getPlainText()).toBe('')
    input.destroy()
  })
})
