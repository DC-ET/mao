/**
 * @vitest-environment jsdom
 */
// 进设置页会卸载输入框。useEditor 的卸载钩子先 destroy()，之后再 saveDraft 时
// getHTML 已经拿不到，草稿 html 退回纯文本。返回时 setContent 按 HTML 解析，换行折成空格。
// 刷新往往来不及跑卸载钩子，读的是输入时写下的 HTML，所以换行还在。
import { createApp, h, nextTick, reactive } from 'vue'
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
  restoreContent: (text: string, files: File[]) => void
  getPlainText: () => string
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

function mountInput(pinia: Pinia, draftKey: string, props: Partial<InstanceType<typeof ChatInput>['$props']> = {}) {
  installDomShims()
  const el = document.createElement('div')
  document.body.appendChild(el)
  const exposed: { api: ChatInputApi | null } = { api: null }
  const app = createApp({
    setup() {
      return () => h(ChatInput, {
        ...props,
        draftKey,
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

describe('ChatInput 草稿换行在卸载后保留', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('后台期间输入可用，独立按钮发出整任务停止', async () => {
    const onStopTask = vi.fn()
    const input = mountInput(pinia, 's:9', {
      onStopTask,
      dispatch: {
        sessionId: 9, revision: 1, mainState: 'IDLE', activeChildren: 2, unhandledResults: 0,
        queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 1, canSendNow: true, canStopTask: true,
      },
    })
    await nextTick()
    expect(document.body.textContent).toContain('2 个子代理正在后台执行')
    const button = document.querySelector<HTMLButtonElement>('.dispatch-hint button')!
    expect(button.textContent).toBe('停止')
    button.click()
    expect(onStopTask).toHaveBeenCalledTimes(1)
    input.api()?.restoreContent('不要发布生产', [])
    expect(input.api()?.getPlainText()).toBe('不要发布生产')
    input.destroy()
  })

  it('后台任务中断时同时给出「继续任务」与「忽略」两个出口', async () => {
    const onResumeTask = vi.fn()
    const onStopTask = vi.fn()
    const input = mountInput(pinia, 's:9', {
      onResumeTask,
      onStopTask,
      dispatch: {
        sessionId: 9, revision: 1, mainState: 'IDLE', activeChildren: 0, unhandledResults: 1,
        queuePausedReason: 'RECOVERY_REQUIRED', queuedCount: 1, canSendNow: true, canStopTask: true,
      },
    })
    await nextTick()
    expect(document.body.textContent).toContain('核实已有结果后选择继续或忽略')
    const buttons = [...document.querySelectorAll<HTMLButtonElement>('.dispatch-hint button')]
    expect(buttons.map(button => button.textContent)).toEqual(['继续任务', '忽略'])
    // 「继续」不能被渲染成危险操作，且是正向出口
    expect(buttons[0].classList.contains('resume')).toBe(true)
    buttons[0].click()
    expect(onResumeTask).toHaveBeenCalledTimes(1)
    expect(onStopTask).not.toHaveBeenCalled()
    // 连点和交叉点击都只发起一次，旧操作区立即消失。
    buttons[0].click()
    buttons[1].click()
    expect(onResumeTask).toHaveBeenCalledTimes(1)
    expect(onStopTask).not.toHaveBeenCalled()
    await nextTick()
    expect(document.querySelector('.dispatch-hint button')).toBeNull()
    expect(document.body.textContent).toContain('正在恢复任务')
    expect(document.body.textContent).not.toContain('后台任务中断')
    onResumeTask.mock.calls[0][0]()
    await nextTick()
    expect(document.querySelectorAll('.dispatch-hint button')).toHaveLength(2)
    input.destroy()
  })

  it('忽略成功后整条消失，即使旧队列仍暂停，重新打开也不再提示', async () => {
    const onStopTask = vi.fn()
    const onResumeTask = vi.fn()
    const props = reactive({ onStopTask, onResumeTask, dispatch: {
      sessionId: 9, revision: 1, mainState: 'IDLE' as const, activeChildren: 0, unhandledResults: 1,
      queuePausedReason: 'RECOVERY_REQUIRED' as 'RECOVERY_REQUIRED' | 'QUEUE_PAUSED', queuedCount: 1, canSendNow: true, canStopTask: true,
    } })
    const input = mountInput(pinia, 's:9', props)
    await nextTick()
    const ignore = document.querySelector<HTMLButtonElement>('.dispatch-hint button.stop')!
    ignore.click()
    ignore.click()
    await nextTick()
    expect(onStopTask).toHaveBeenCalledTimes(1)
    expect(onResumeTask).not.toHaveBeenCalled()
    expect(document.querySelector('.dispatch-hint button')).toBeNull()
    expect(document.body.textContent).toContain('正在忽略后台结果')
    Object.assign(props.dispatch, { revision: 2, queuePausedReason: 'QUEUE_PAUSED', unhandledResults: 0, canStopTask: false })
    await nextTick()
    expect(document.querySelector('.dispatch-hint')).toBeNull()
    input.destroy()
    const reopened = mountInput(pinia, 's:9', props)
    await nextTick()
    expect(document.querySelector('.dispatch-hint')).toBeNull()
    reopened.destroy()
  })

  it('离开再挂上后多行正文仍是多行', async () => {
    const first = mountInput(pinia, 's:1')
    await nextTick()
    await nextTick()
    first.api()?.restoreContent('1\n2\n3', [])
    await nextTick()

    const store = useDraftStore()
    const before = store.getDraft('s:1')
    expect(before?.text).toBe('1\n2\n3')
    expect(before?.html ?? '').toMatch(/<br|<\/p>\s*<p>/)

    first.destroy()

    const after = store.getDraft('s:1')
    expect(after?.html ?? '').toMatch(/<br|<\/p>\s*<p>/)
    expect(after?.text).toBe('1\n2\n3')

    const second = mountInput(pinia, 's:1')
    await nextTick()
    await nextTick()
    expect(second.api()?.getPlainText()).toBe('1\n2\n3')
    second.destroy()
  })

  it('已经存成纯文本的草稿，再挂上时换行恢复', async () => {
    const store = useDraftStore()
    store.setDraft('s:1', { html: '1\n2\n3', text: '1\n2\n3', files: [] })
    const view = mountInput(pinia, 's:1')
    await nextTick()
    await nextTick()
    expect(view.api()?.getPlainText()).toBe('1\n2\n3')
    view.destroy()
    expect(store.getDraft('s:1')?.html ?? '').toMatch(/<br|<\/p>\s*<p>/)
  })
})
