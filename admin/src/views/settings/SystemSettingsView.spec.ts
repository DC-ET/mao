import { createApp, nextTick, type App } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../../api'
import SystemSettingsView from './SystemSettingsView.vue'

vi.mock('../../api', () => {
  const api = {
    get: vi.fn(async () => ({ data: [] })),
    put: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  }
  return {
    api,
    apiGet: vi.fn(async () => []),
    apiPost: vi.fn(async () => ({})),
  }
})

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() },
  ElMessageBox: { confirm: vi.fn() },
}))

function stub(name: string) {
  return { name, template: '<section />' }
}

vi.mock('./components/IntegrationConfigPanel.vue', () => ({ default: stub('IntegrationConfigPanel') }))
vi.mock('./components/SettingsSearchBox.vue', () => ({ default: stub('SettingsSearchBox') }))
vi.mock('./components/CompanySsoConfigPanel.vue', () => ({ default: stub('CompanySsoConfigPanel') }))
vi.mock('./components/CloudApprovalConfigPanel.vue', () => ({ default: stub('CloudApprovalConfigPanel') }))
vi.mock('./components/EcpConfigPanel.vue', () => ({ default: stub('EcpConfigPanel') }))
vi.mock('./components/MenuVisibilityPanel.vue', () => ({ default: stub('MenuVisibilityPanel') }))
vi.mock('./components/ShellEnvVarsPanel.vue', () => ({ default: stub('ShellEnvVarsPanel') }))
vi.mock('./components/ContainerHostsPanel.vue', () => ({ default: stub('ContainerHostsPanel') }))
vi.mock('./components/ContainerRebuildPanel.vue', () => ({ default: stub('ContainerRebuildPanel') }))
vi.mock('./components/GitDefaultCredentialsPanel.vue', () => ({ default: stub('GitDefaultCredentialsPanel') }))

const mounted: Array<{ app: App; root: HTMLElement }> = []

function passthrough() {
  return {
    setup(_props: unknown, { slots }: { slots: { default?: () => unknown } }) {
      return () => slots.default?.()
    },
  }
}

function groupItems(root: HTMLElement, label: string): Element | null {
  const header = [...root.querySelectorAll('.toc-group-header')].find((el) => el.textContent?.includes(label))
  return header?.parentElement?.querySelector('.toc-group-items') ?? null
}

function clickGroup(root: HTMLElement, label: string) {
  const header = [...root.querySelectorAll('.toc-group-header')].find((el) => el.textContent?.includes(label))
  if (!header) throw new Error(`找不到目录分组：${label}`)
  header.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

async function mountView(): Promise<HTMLElement> {
  const pinia = createPinia()
  setActivePinia(pinia)
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp(SystemSettingsView)
  app.use(pinia)
  app.config.warnHandler = () => {}
  app.directive('loading', {})
  for (const name of ['el-card', 'el-button', 'el-icon', 'el-form', 'el-form-item', 'el-input']) {
    app.component(name, passthrough())
  }
  app.mount(root)
  mounted.push({ app, root })
  await nextTick()
  await nextTick()
  return root
}

afterEach(() => {
  for (const item of mounted.splice(0)) {
    item.app.unmount()
    item.root.remove()
  }
})

describe('系统设置目录', () => {
  it('展开另一组时保留已经展开的分组，再次点击只收起被点的那一组', async () => {
    const root = await mountView()

    expect(groupItems(root, '登录认证')).not.toBeNull()
    expect(groupItems(root, '模型任务')).toBeNull()

    clickGroup(root, '模型任务')
    await nextTick()
    expect(groupItems(root, '登录认证')).not.toBeNull()
    expect(groupItems(root, '模型任务')).not.toBeNull()

    clickGroup(root, '平台与运维')
    await nextTick()
    expect(groupItems(root, '登录认证')).not.toBeNull()
    expect(groupItems(root, '模型任务')).not.toBeNull()
    expect(groupItems(root, '平台与运维')).not.toBeNull()

    clickGroup(root, '登录认证')
    await nextTick()
    expect(groupItems(root, '登录认证')).toBeNull()
    expect(groupItems(root, '模型任务')).not.toBeNull()
    expect(groupItems(root, '平台与运维')).not.toBeNull()
  })

  it('注入总开关不单独占目录，云端审批目录使用中文名', async () => {
    vi.mocked(api.get).mockImplementation(async (url: string) => {
      if (url === '/system-settings') {
        return {
          data: [{
            settingKey: 'shell.envVars.enabled',
            category: 'Shell 环境',
            description: '环境变量注入总开关',
            value: 'true',
            editable: 1,
          }],
        }
      }
      return { data: [] }
    })
    const root = await mountView()
    for (let i = 0; i < 8; i++) {
      await Promise.resolve()
      await nextTick()
    }
    clickGroup(root, '工具与终端')
    await nextTick()
    const items = [...root.querySelectorAll('.toc-item')].map((el) => el.textContent?.trim())
    expect(items).toContain('Shell 环境变量')
    expect(items).not.toContain('Shell 环境')
    expect(items).toContain('云端智能审批')
    expect(items).not.toContain('cloud-approval')
    expect([...root.querySelectorAll('.toc-group-header')].some((el) => el.textContent?.includes('其他'))).toBe(false)
  })
})
