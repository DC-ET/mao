// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { createApp, defineComponent, h, type App } from 'vue'
import LocalWorkspaceList from './LocalWorkspaceList.vue'
import type { LocalWorkspaceSummary } from '../../stores/session'

/** 本地工作区列表回归（2026-12-06 列表化）：排序、选中态、选中上抛、空态 */

function lw(
  name: string,
  sessionCount: number,
  overrides: Partial<LocalWorkspaceSummary> = {},
): LocalWorkspaceSummary {
  return {
    workspace: `/local/${name}`,
    name,
    sessionCount,
    activeSessions: 0,
    archivedSessions: sessionCount,
    lastActiveAt: null,
    targetDeviceId: 'dev-1',
    targetDeviceName: '本机',
    targetDeviceOnline: true,
    executorClientType: 'electron',
    platform: null,
    shell: null,
    osVersion: null,
    isGit: null,
    ...overrides,
  }
}

describe('LocalWorkspaceList', () => {
  let host: HTMLDivElement
  let app: App

  /** 宿主组件捕获 update:modelValue 上抛（仓库无 @vue/test-utils，手写挂载） */
  function mount(props: Record<string, unknown> = {}): { picked: string[] } {
    const picked: string[] = []
    const Host = defineComponent({
      setup() {
        return () => h(LocalWorkspaceList as never, {
          localWorkspaces: [],
          ...props,
          'onUpdate:modelValue': (v: string) => picked.push(v),
        })
      },
    })
    app = createApp(Host)
    app.mount(host)
    return { picked }
  }

  beforeEach(() => {
    host = document.createElement('div')
    document.body.appendChild(host)
  })

  afterEach(() => {
    app.unmount()
    host.remove()
    document.body.innerHTML = ''
  })

  it('按会话数倒序排列（同数按名称），行内含会话数与设备副行', () => {
    mount({
      localWorkspaces: [
        lw('demo', 3),
        lw('mao', 8),
        lw('bookly', 8),
        lw('empty', 0),
      ],
    })
    const rows = [...host.querySelectorAll('.pp-item')].map(el => ({
      name: el.querySelector('.pp-item-name')?.textContent?.trim(),
      meta: el.querySelector('.pp-item-meta')?.textContent?.trim(),
      sub: el.querySelector('.pp-item-sub')?.textContent?.trim(),
    }))
    expect(rows.map(r => r.name)).toEqual(['bookly', 'mao', 'demo', 'empty'])
    expect(rows[0]!.meta).toBe('8 会话')
    expect(rows[0]!.sub).toContain('本机')
  })

  it('当前选中路径的行带 on 高亮与 aria-pressed', () => {
    mount({
      modelValue: '/local/mao',
      localWorkspaces: [lw('mao', 8), lw('bookly', 2)],
    })
    const rows = [...host.querySelectorAll('.pp-item')] as HTMLButtonElement[]
    const on = rows.filter(r => r.classList.contains('on'))
    expect(on).toHaveLength(1)
    expect(on[0]!.querySelector('.pp-item-name')?.textContent?.trim()).toBe('mao')
    expect(on[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(rows.find(r => !r.classList.contains('on'))!.getAttribute('aria-pressed')).toBe('false')
  })

  it('点击行上抛 update:modelValue（目标工作区路径）', () => {
    const { picked } = mount({
      modelValue: '/local/mao',
      localWorkspaces: [lw('mao', 8), lw('bookly', 2)],
    })
    const rows = [...host.querySelectorAll('.pp-item')] as HTMLButtonElement[]
    const target = rows.find(r => r.querySelector('.pp-item-name')?.textContent?.trim() === 'bookly')!
    target.click()
    expect(picked.at(-1)).toBe('/local/bookly')
  })

  it('能识别本地设备平台时用平台图标与平台色调，否则用文件夹图标', () => {
    mount({
      localWorkspaces: [
        lw('mac', 1, { platform: 'darwin' }),
        lw('legacy', 2, { platform: null }),
      ],
    })
    const rows = [...host.querySelectorAll('.pp-item')]
    const macRow = rows.find(r => r.querySelector('.pp-item-name')?.textContent?.trim() === 'mac')!
    expect(macRow.querySelector('.pp-avatar')?.classList.contains('tone-violet')).toBe(true)
    expect(macRow.querySelector('.pp-avatar svg')?.getAttribute('data-platform')).toBe('macos')
    const legacyRow = rows.find(r => r.querySelector('.pp-item-name')?.textContent?.trim() === 'legacy')!
    expect(legacyRow.querySelector('.pp-avatar svg.device-platform-icon')).toBeNull()
    expect(legacyRow.querySelector('.pp-avatar svg.pp-avatar-icon')).toBeTruthy()
  })

  it('空列表渲染占位文案（调用方按端给准话）', () => {
    mount({ localWorkspaces: [], emptyText: '还没有本地工作区' })
    expect(host.querySelectorAll('.pp-item')).toHaveLength(1)
    expect(host.querySelector('.pp-item-empty')?.textContent).toContain('还没有本地工作区')
  })

  // 2026-12-06：桌面端用原生对话框选的新目录不在聚合条目里，必须置顶显示，
  // 否则「选了目录但列表空着」，看着像没选中（线上反馈的误报来源）
  it('pinCurrent 且选中路径不在条目里时置顶补一行（含空列表场景）', () => {
    mount({ pinCurrent: true, modelValue: '/local/fresh', localWorkspaces: [] })
    expect(host.querySelector('.pp-item-empty')).toBeNull()
    const rows = [...host.querySelectorAll('.pp-item')]
    expect(rows).toHaveLength(1)
    expect(rows[0]!.classList.contains('on')).toBe(true)
    expect(rows[0]!.getAttribute('aria-pressed')).toBe('true')
    expect(rows[0]!.querySelector('.pp-item-name')?.textContent?.trim()).toBe('fresh')
    expect(rows[0]!.querySelector('.pp-item-sub')?.textContent).toContain('当前目录')
  })

  it('pinCurrent 且已命中条目时不重复插入置顶行', () => {
    mount({ pinCurrent: true, modelValue: '/local/mao', localWorkspaces: [lw('mao', 8), lw('bookly', 2)] })
    const rows = [...host.querySelectorAll('.pp-item')]
    expect(rows).toHaveLength(2)
    expect(rows.filter(r => r.classList.contains('pp-item-pinned'))).toHaveLength(0)
    expect(rows.find(r => r.classList.contains('on'))?.querySelector('.pp-item-name')?.textContent?.trim()).toBe('mao')
  })

  it('未开启 pinCurrent（浏览器端）时不补行，保持原有空态', () => {
    mount({ modelValue: '/local/fresh', localWorkspaces: [] })
    expect(host.querySelector('.pp-item-pinned')).toBeNull()
    expect(host.querySelector('.pp-item-empty')).not.toBeNull()
  })
})
