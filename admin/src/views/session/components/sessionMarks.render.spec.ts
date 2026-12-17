import { createApp, h, nextTick, type App } from 'vue'
import { afterEach, describe, expect, it } from 'vitest'
import ElementPlus from 'element-plus'
import SessionTypeMark from './SessionTypeMark.vue'
import ExecutionModeIcon from './ExecutionModeIcon.vue'

const mounted: Array<{ app: App; root: HTMLElement }> = []

function mount(component: object, props: Record<string, unknown>) {
  const root = document.createElement('div')
  document.body.appendChild(root)
  const app = createApp({ render: () => h(component, props) })
  app.use(ElementPlus)
  app.mount(root)
  mounted.push({ app, root })
  return root
}

afterEach(() => {
  for (const item of mounted) {
    item.app.unmount()
    item.root.remove()
  }
  mounted.length = 0
})

describe('会话列表图标', () => {
  it('主会话用 Agent 头像，边路和子代理用专用图标', async () => {
    const main = mount(SessionTypeMark, { sessionType: 'NORMAL', agentName: '梁子', agentAvatarUrl: '/uploads/a.png' })
    const side = mount(SessionTypeMark, { sessionType: 'SIDE_TASK', parentSessionId: 12 })
    const sub = mount(SessionTypeMark, { sessionType: 'SUBAGENT' })
    await nextTick()

    expect(main.querySelector('.el-avatar')).not.toBeNull()
    expect(main.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('主会话 · 梁子')
    expect(side.querySelector('.side-task-icon')).not.toBeNull()
    expect(side.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('边路任务 · 父会话 #12')
    expect(sub.querySelector('.subagent-icon')).not.toBeNull()
    expect(sub.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('由主会话委派的子代理')
  })

  it('执行模式用云朵和显示器', async () => {
    const cloud = mount(ExecutionModeIcon, { mode: 'CLOUD' })
    const local = mount(ExecutionModeIcon, { mode: 'LOCAL' })
    await nextTick()

    expect(cloud.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('云端')
    expect(cloud.querySelector('.mode-cloud')).not.toBeNull()
    expect(local.querySelector('.mode-local')).not.toBeNull()
    expect(local.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe('本地')
  })
})