import { createApp, h, nextTick, type App } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { createMemoryHistory, createRouter } from 'vue-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useAuthStore } from '../../stores/auth'
import RolePermissionView from './RolePermissionView.vue'
import { api } from '../../api'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), warning: vi.fn(), info: vi.fn(), error: vi.fn() },
  ElMessageBox: { confirm: vi.fn() },
}))

vi.mock('../../api', () => {
  const api = {
    get: vi.fn(),
    put: vi.fn(),
    post: vi.fn(),
    delete: vi.fn(),
  }
  // 真实 apiGet 是 api.get 的 Result 解包层；测试里 api.get 返回 Axios 形状 { data }，这里同样解包。
  const apiGet = vi.fn(async (url: string, config?: unknown) => {
    const response = await api.get(url, config) as { data?: unknown } | undefined
    return response?.data
  })
  return { api, apiGet }
})

const roles = [
  { id: 1, name: '大数据管理员', code: 'BIGDATA', permissionIds: [] as number[] },
  { id: 2, name: '普通用户', code: 'USER', permissionIds: [] as number[] },
]

function passthrough() {
  return {
    setup(_props: unknown, { slots }: { slots: { default?: () => unknown } }) {
      return () => h('div', slots.default?.())
    },
  }
}

const ElTableStub = {
  props: ['data'],
  emits: ['row-click', 'selection-change'],
  setup(props: { data?: Array<Record<string, unknown>> }, { emit, expose, slots }: {
    emit: (event: string, ...args: unknown[]) => void
    expose: (exposed: Record<string, unknown>) => void
    slots: { default?: () => unknown }
  }) {
    expose({ clearSelection() {} })
    return () => h('div', { class: 'el-table' }, [
      slots.default?.(),
      ...(props.data ?? []).map((row) => h('button', {
        type: 'button',
        class: 'role-row',
        onClick: () => emit('row-click', row),
      }, String(row.name ?? row.skillName ?? ''))),
    ])
  },
}

const ElSelectStub = {
  props: ['modelValue', 'placeholder'],
  emits: ['update:modelValue', 'visible-change'],
  setup(props: { modelValue?: unknown; placeholder?: string }, { emit }: {
    emit: (event: string, ...args: unknown[]) => void
  }) {
    return () => {
      const agent = String(props.placeholder ?? '').includes('Agent')
      const shown = Array.isArray(props.modelValue)
        ? props.modelValue.join(',')
        : String(props.modelValue ?? '')
      return h('div', { class: 'el-select', 'data-placeholder': props.placeholder, 'data-value': shown }, [
        h('button', {
          type: 'button',
          class: agent ? 'pick-agents' : 'pick-skill',
          onClick: () => emit('update:modelValue', agent ? [7, 8] : 'bigdata-admin-cli'),
        }, '选择'),
      ])
    }
  },
}

const mounted: Array<{ app: App; root: HTMLElement }> = []

function selectValue(root: HTMLElement, placeholder: string): string | null {
  const node = root.querySelector(`.el-select[data-placeholder="${placeholder}"]`)
  return node?.getAttribute('data-value') ?? null
}

async function flush() {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountView(): Promise<HTMLElement> {
  vi.mocked(api.get).mockImplementation(async (url: string) => {
    if (url === '/roles') return { data: roles }
    if (url === '/permissions') return { data: [] }
    if (url === '/skill-docs') return { data: [{ name: 'bigdata-admin-cli' }] }
    if (url === '/agents') {
      return {
        data: [
          { id: 7, name: '喋喋', enabled: true },
          { id: 8, name: '飞书Eter', enabled: true },
        ],
      }
    }
    if (url.startsWith('/roles/') && url.endsWith('/skills')) return { data: [] }
    return { data: [] }
  })

  const pinia = createPinia()
  setActivePinia(pinia)
  const auth = useAuthStore()
  auth.user = {
    id: 1,
    username: 'admin',
    displayName: '管理员',
    email: '',
    avatarUrl: '',
    authSource: 'LOCAL',
    permissions: ['role:write'],
    isAdmin: true,
  }

  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: RolePermissionView }],
  })
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({ template: '<router-view />' })
  app.use(pinia)
  app.use(router)
  app.config.warnHandler = () => {}
  app.directive('loading', {})
  for (const name of ['el-row', 'el-col', 'el-card', 'el-button', 'el-icon', 'el-empty', 'el-tabs', 'el-tab-pane', 'el-collapse', 'el-collapse-item', 'el-checkbox', 'el-checkbox-group', 'el-option', 'el-form', 'el-form-item', 'el-input', 'el-dialog']) {
    app.component(name, passthrough())
  }
  app.component('el-table', ElTableStub)
  // 列的默认插槽是作用域插槽，不带 row 渲染会在解构时抛错。行点击由表格桩自己画。
  app.component('el-table-column', { setup() { return () => null } })
  app.component('el-select', ElSelectStub)
  app.mount(root)
  mounted.push({ app, root })
  await router.isReady()
  await flush()
  return root
}

function clickRow(root: HTMLElement, name: string) {
  const button = Array.from(root.querySelectorAll('button.role-row')).find((item) => item.textContent === name)
  if (!button) throw new Error(`找不到角色行：${name}`)
  button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  for (const item of mounted.splice(0)) {
    item.app.unmount()
    item.root.remove()
  }
})

describe('角色技能添加草稿', () => {
  it('切换左侧角色时清空技能和 Agent 多选', async () => {
    const root = await mountView()
    expect(selectValue(root, '选择 Agent，可多选')).toBe('')

    root.querySelector<HTMLButtonElement>('.pick-skill')?.click()
    root.querySelector<HTMLButtonElement>('.pick-agents')?.click()
    await nextTick()
    expect(selectValue(root, '选择技能')).toBe('bigdata-admin-cli')
    expect(selectValue(root, '选择 Agent，可多选')).toBe('7,8')

    clickRow(root, '大数据管理员')
    await nextTick()
    expect(selectValue(root, '选择 Agent，可多选')).toBe('7,8')

    clickRow(root, '普通用户')
    await flush()
    expect(selectValue(root, '选择技能')).toBe('')
    expect(selectValue(root, '选择 Agent，可多选')).toBe('')
  })
})
