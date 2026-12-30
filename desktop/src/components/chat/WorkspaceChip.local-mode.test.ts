/**
 * @vitest-environment jsdom
 */
// 共享工作区只支持云端执行（回归 2026-12-24）：草稿带 shared:{id} 时「本地」按钮隐藏，
// 与 docked 配置条 showLocalOption 同一口径，不再渲染点了没反应的死按钮。
// 另：LOCAL 工作区 chip 展示名与工作区选择器同口径，任务面板分组别名优先（回归 2026-12-30）。
import { createApp, h, nextTick } from 'vue'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const prefsState = vi.hoisted(() => ({
  groupAliases: { value: {} as Record<string, string> },
}))

vi.mock('./WorkspacePanel.vue', () => ({
  default: {
    name: 'WorkspacePanel',
    render(this: any) { return this.$slots.default?.() },
  },
}))
vi.mock('./WorkspaceConfigFields.vue', () => ({
  default: { name: 'WorkspaceConfigFields', render: () => null },
}))
vi.mock('../../composables/useTaskPanelPrefs', () => ({
  useTaskPanelPrefs: () => ({
    groupAliases: prefsState.groupAliases,
    groupAvatars: { value: {} as Record<string, string> },
    loadPrefs: () => Promise.resolve(),
  }),
}))

import WorkspaceChip from './WorkspaceChip.vue'
import { useSessionStore } from '../../stores/session'

function mountChip(extra: Record<string, unknown>, pinia: Pinia) {
  const onUpdate = vi.fn()
  const el = document.createElement('div')
  document.body.appendChild(el)
  const app = createApp({
    render: () => h(WorkspaceChip, {
      executionMode: 'CLOUD',
      isNewTask: true,
      'onUpdate:executionMode': onUpdate,
      ...extra,
    } as any),
  })
  app.component('ElPopover', { render(this: any) { return [this.$slots.reference?.(), this.$slots.default?.()] } })
  app.component('ElDrawer', { render(this: any) { return this.$slots.default?.() } })
  app.component('ElIcon', { render(this: any) { return this.$slots.default?.() } })
  app.config.warnHandler = () => {}
  app.use(pinia)
  app.mount(el)
  return { app, el, onUpdate }
}

describe('WorkspaceChip 共享工作区隐藏本地切换', () => {
  let pinia: Pinia

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    prefsState.groupAliases.value = {}
  })

  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('草稿选中共享工作区（shared:{id}）时不渲染「本地」按钮', () => {
    const { el } = mountChip({ cloudProjectKey: 'shared:12', workspaceMode: 'existing' }, pinia)
    const labels = Array.from(el.querySelectorAll('.mode-btn')).map(b => b.textContent?.trim())
    expect(labels).toEqual(['云端'])
  })

  it('非共享工作区时「本地」可点并上抛 update:executionMode', async () => {
    const { el, onUpdate } = mountChip({ cloudProjectKey: '' }, pinia)
    const localBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.mode-btn'))
      .find(b => b.textContent?.includes('本地'))
    expect(localBtn).toBeTruthy()
    localBtn!.click()
    await nextTick()
    expect(onUpdate).toHaveBeenCalledWith('LOCAL')
  })

  it('LOCAL 工作区 chip 优先展示任务面板分组别名', () => {
    const ws = 'D:\\Projects\\workspace'
    const store = useSessionStore()
    store.selectedLocalDeviceId = 'dev-win'
    prefsState.groupAliases.value = { [`LOCAL_DEV:dev-win:${ws}`]: 'Mao' }
    const { el } = mountChip({ executionMode: 'LOCAL', workspace: ws }, pinia)
    expect(el.querySelector('.chip-label')?.textContent?.trim()).toBe('Mao')
  })
})
