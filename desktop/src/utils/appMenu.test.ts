import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { APP_MENU_ACTIONS, APP_MENU_GROUPS } from './appMenu'

describe('APP_MENU_GROUPS', () => {
  it('四组菜单顺序与原生菜单一致，动作 id 不重复', () => {
    expect(APP_MENU_GROUPS.map((group) => group.label)).toEqual(['Mao', '编辑', '显示', '窗口'])
    expect(new Set(APP_MENU_ACTIONS).size).toBe(APP_MENU_ACTIONS.length)
  })

  it('窗口动作走既有 window IPC，其余走 app-menu-action', () => {
    const windowActions = APP_MENU_GROUPS.find((group) => group.label === '窗口')?.items
    expect(windowActions?.map((item) => item.id)).toEqual(['minimize', 'close'])
    expect(windowActions?.every((item) => item.channel === 'window')).toBe(true)
    expect(
      APP_MENU_GROUPS.flatMap((group) => group.items)
        .filter((item) => item.channel !== 'window')
        .every((item) => item.id !== 'minimize' && item.id !== 'close')
    ).toBe(true)
  })

  it('显示组保留 Electron role 原有的 Windows 快捷键', () => {
    const view = APP_MENU_GROUPS.find((group) => group.label === '显示')
    expect(view?.items.map((item) => item.shortcut)).toEqual([
      'Ctrl+R', 'Ctrl+Shift+R', 'F12', 'Ctrl+0', 'Ctrl++', 'Ctrl+-', 'F11'
    ])
  })

  it('每个动作 id 都在主进程白名单里（防止两端漂移）', () => {
    const main = readFileSync(new URL('../../electron/main.cjs', import.meta.url), 'utf8')
    for (const id of APP_MENU_ACTIONS) {
      expect(main, `main.cjs 缺少动作 ${id}`).toContain(`'${id}'`)
    }
  })
})
