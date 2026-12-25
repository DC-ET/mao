/**
 * @vitest-environment jsdom
 */
// 共享工作区只支持云端执行（回归 2026-12-24）：草稿带 shared:{id} 时「本地」按钮隐藏，
// 与 docked 配置条 showLocalOption 同一口径，不再渲染点了没反应的死按钮。
import { createApp, h, nextTick } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
    groupAliases: { value: {} as Record<string, string> },
    groupAvatars: { value: {} as Record<string, string> },
    loadPrefs: () => Promise.resolve(),
  }),
}))

import WorkspaceChip from './WorkspaceChip.vue'

function mountChip(extra: Record<string, unknown>) {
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
  app.mount(el)
  return { app, el, onUpdate }
}

describe('WorkspaceChip 共享工作区隐藏本地切换', () => {
  afterEach(() => {
    document.body.innerHTML = ''
  })

  it('草稿选中共享工作区（shared:{id}）时不渲染「本地」按钮', () => {
    const { el } = mountChip({ cloudProjectKey: 'shared:12', workspaceMode: 'existing' })
    const labels = Array.from(el.querySelectorAll('.mode-btn')).map(b => b.textContent?.trim())
    expect(labels).toEqual(['云端'])
  })

  it('非共享工作区时「本地」可点并上抛 update:executionMode', async () => {
    const { el, onUpdate } = mountChip({ cloudProjectKey: '' })
    const localBtn = Array.from(el.querySelectorAll<HTMLButtonElement>('.mode-btn'))
      .find(b => b.textContent?.includes('本地'))
    expect(localBtn).toBeTruthy()
    localBtn!.click()
    await nextTick()
    expect(onUpdate).toHaveBeenCalledWith('LOCAL')
  })
})
