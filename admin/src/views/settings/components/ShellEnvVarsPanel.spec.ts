import { createApp, h, nextTick, ref, type App } from 'vue'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ShellEnvVarsPanel from './ShellEnvVarsPanel.vue'
import { api, apiGet } from '../../../api'

vi.mock('../../../api', () => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn(), delete: vi.fn() },
  apiGet: vi.fn(async () => []),
  apiPost: vi.fn(),
}))

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() },
  ElMessageBox: { confirm: vi.fn() },
}))

const mounted: Array<{ app: App; root: HTMLElement }> = []

function passthrough() {
  return {
    setup(_props: unknown, { slots }: { slots: { default?: () => unknown; header?: () => unknown } }) {
      return () => h('div', [slots.header?.(), slots.default?.()])
    },
  }
}

const ElSwitchStub = {
  props: ['modelValue', 'disabled', 'loading'],
  emits: ['change'],
  setup(props: { modelValue?: boolean }, { emit }: { emit: (event: 'change', value: boolean) => void }) {
    return () => h('button', {
      class: 'env-switch',
      'data-on': props.modelValue ? '1' : '0',
      onClick: () => emit('change', !props.modelValue),
    })
  },
}

async function mountPanel(value: string) {
  const enabledRow = ref({ value })
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({
    setup() {
      return () => h(ShellEnvVarsPanel, { canWrite: true, enabledRow: enabledRow.value })
    },
  })
  app.config.warnHandler = () => {}
  app.directive('loading', {})
  for (const name of ['el-card', 'el-button', 'el-alert', 'el-table', 'el-dialog', 'el-form', 'el-form-item', 'el-input', 'el-empty']) {
    app.component(name, passthrough())
  }
  app.component('el-table-column', { setup() { return () => null } })
  app.component('el-switch', ElSwitchStub)
  app.mount(root)
  mounted.push({ app, root })
  await nextTick()
  return { root, enabledRow }
}

afterEach(() => {
  for (const item of mounted.splice(0)) {
    item.app.unmount()
    item.root.remove()
  }
})

describe('Shell 环境变量卡片', () => {
  it('注入总开关和变量列表在同一张卡片里，拨动即保存', async () => {
    vi.mocked(api.put).mockResolvedValue({ data: {} })
    const { root } = await mountPanel('true')
    const card = root.querySelector('#setting-group-shell-env')
    expect(card?.textContent).toContain('Shell 环境变量')
    expect(card?.textContent).toContain('环境变量注入总开关')
    expect(card?.querySelectorAll('.env-switch')).toHaveLength(1)
    expect(root.querySelector('.env-switch')?.getAttribute('data-on')).toBe('1')

    const listedBeforeToggle = vi.mocked(apiGet).mock.calls.length
    expect(listedBeforeToggle).toBeGreaterThan(0)

    root.querySelector<HTMLButtonElement>('.env-switch')?.click()
    await vi.waitFor(() => {
      expect(api.put).toHaveBeenCalledWith('/system-settings/shell.envVars.enabled', { value: 'false' })
      expect(vi.mocked(apiGet).mock.calls.length).toBe(listedBeforeToggle + 1)
    })
    expect(vi.mocked(apiGet).mock.calls.at(-1)?.[0]).toBe('/admin/system-env-variables')
  })
})
