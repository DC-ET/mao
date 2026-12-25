// @vitest-environment jsdom
// 回归（2026-12-25）：显式预填工作区（分组新建 / 总览「新任务」）不再把列表换成只读卡片 +
// 「改选其他工作区」按钮，打开面板即可直接点选其他工作区。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import ElementPlus from 'element-plus'

const groupAliases = ref<Record<string, string>>({})

vi.mock('../../composables/useTaskPanelPrefs', () => ({
  useTaskPanelPrefs: () => ({
    groupAliases,
    groupAvatars: ref<Record<string, string>>({}),
    loadPrefs: () => Promise.resolve(),
  }),
}))
vi.mock('../../stores/session', () => ({
  useSessionStore: () => ({
    invalidateCloudProjectsCache: vi.fn(),
    fetchCloudProjects: vi.fn(async () => []),
    fetchSessions: vi.fn(async () => []),
  }),
}))
vi.mock('../../api', () => ({
  api: { get: vi.fn(), post: vi.fn() },
}))

import ProjectPicker from './ProjectPicker.vue'

const FEISHU_PATH = '/opt/mao-data/workspace/2/feishu-chat/3/oc_et'
const PROJECT_PATH = '/opt/mao-data/workspace/2/projects/mao'

const projects = [
  {
    name: 'feishu-chat-3-oc_et',
    path: FEISHU_PATH,
    isGit: false,
    kind: 'channel' as const,
    channel: 'feishu' as const,
    chatType: 'group' as const,
    accountId: '3',
  },
  {
    name: 'mao',
    path: PROJECT_PATH,
    isGit: false,
    kind: 'project' as const,
  },
]

const flush = async () => {
  for (let i = 0; i < 4; i++) await Promise.resolve()
  await nextTick()
}

describe('ProjectPicker 显式工作区直接展示可选列表', () => {
  let host: HTMLDivElement
  let app: App

  function mount(extra: Record<string, unknown>) {
    const emitted = { mode: [] as string[], key: [] as string[] }
    app = createApp({
      render: () => h(ProjectPicker as never, {
        cloudProjects: projects,
        workspaceMode: 'new',
        agentId: '7',
        'onUpdate:workspaceMode': (v: string) => emitted.mode.push(v),
        'onUpdate:cloudProjectKey': (v: string) => emitted.key.push(v),
        ...extra,
      } as never),
    })
    app.use(ElementPlus)
    app.config.warnHandler = () => {}
    app.mount(host)
    return emitted
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
    groupAliases.value = { [`FEISHU_GROUP:${FEISHU_PATH}`]: 'ET快跑' }
  })

  afterEach(() => {
    app?.unmount()
    host?.remove()
    document.body.innerHTML = ''
  })

  it('通道沿用预填时列表直接可选，当前工作区高亮，点其他条目即上抛改选', async () => {
    const emitted = mount({ workspace: FEISHU_PATH, cloudProjectKey: '' })
    await flush()

    expect(host.textContent).not.toContain('改选其他工作区')
    expect(host.textContent).not.toContain('已指定工作区')
    const rows = [...host.querySelectorAll<HTMLButtonElement>('.pp-item:not(.pp-item-temp)')]
    expect(rows.map(r => r.querySelector('.pp-item-name')?.textContent?.trim())).toContain('ET快跑')
    const current = rows.find(r => r.textContent?.includes('ET快跑'))!
    expect(current.classList.contains('on')).toBe(true)
    expect(current.getAttribute('aria-pressed')).toBe('true')

    const other = rows.find(r => r.textContent?.includes('mao'))!
    expect(other.classList.contains('on')).toBe(false)
    other.click()
    await nextTick()
    expect(emitted.mode).toEqual(['existing'])
    expect(emitted.key).toEqual(['project:mao'])
  })

  it('显式工作区不在云端列表时置顶显示为当前工作区，列表仍可直接改选', async () => {
    const emitted = mount({ workspace: '/opt/mao-data/workspace/2/legacy', cloudProjectKey: '' })
    await flush()

    const explicitRow = host.querySelector('.pp-item-explicit')
    expect(explicitRow).toBeTruthy()
    expect(explicitRow!.textContent).toContain('legacy')
    expect(explicitRow!.textContent).toContain('当前工作区')
    expect(host.querySelectorAll('.pp-item:not(.pp-item-temp):not(.pp-item-explicit)')).toHaveLength(2)

    const temp = host.querySelector<HTMLButtonElement>('.pp-item-temp')!
    temp.click()
    await nextTick()
    expect(emitted.mode.at(-1)).toBe('new')
    expect(emitted.key.at(-1)).toBe('')
  })
})
