/**
 * TopNav 应用菜单数据（Windows/Linux 原生菜单移除后由渲染层接管）。
 *
 * 动作 id 与 desktop/electron/main.cjs 的 APP_MENU_ACTIONS 白名单一一对应；
 * 全局类型 AppMenuAction 声明在 src/types/electron.d.ts（两端共用一份，避免漂移）。
 * 菜单项文案/快捷键与 Electron role 原有的 Windows 口径保持一致。
 */
export interface AppMenuItem {
  id: AppMenuAction
  label: string
  shortcut?: string
  /** window 走既有 minimizeWindow()/closeWindow()；其余走 appMenuAction() */
  channel?: 'window'
}

export interface AppMenuGroup {
  label: string
  items: readonly AppMenuItem[]
}

export const APP_MENU_GROUPS: readonly AppMenuGroup[] = [
  {
    label: 'Mao',
    items: [
      { id: 'server-settings', label: '服务器设置…' },
      { id: 'check-update', label: '检查更新' },
      { id: 'quit', label: '退出 Mao' }
    ]
  },
  {
    label: '编辑',
    items: [
      { id: 'undo', label: '撤销', shortcut: 'Ctrl+Z' },
      { id: 'redo', label: '重做', shortcut: 'Ctrl+Shift+Z' },
      { id: 'cut', label: '剪切', shortcut: 'Ctrl+X' },
      { id: 'copy', label: '复制', shortcut: 'Ctrl+C' },
      { id: 'paste', label: '粘贴', shortcut: 'Ctrl+V' },
      { id: 'selectAll', label: '全选', shortcut: 'Ctrl+A' }
    ]
  },
  {
    label: '显示',
    items: [
      { id: 'reload', label: '重新加载', shortcut: 'Ctrl+R' },
      { id: 'force-reload', label: '强制重新加载', shortcut: 'Ctrl+Shift+R' },
      { id: 'toggle-devtools', label: '开发者工具', shortcut: 'F12' },
      { id: 'reset-zoom', label: '实际大小', shortcut: 'Ctrl+0' },
      { id: 'zoom-in', label: '放大', shortcut: 'Ctrl++' },
      { id: 'zoom-out', label: '缩小', shortcut: 'Ctrl+-' },
      { id: 'toggle-fullscreen', label: '切换全屏', shortcut: 'F11' }
    ]
  },
  {
    label: '窗口',
    items: [
      { id: 'minimize', label: '最小化', shortcut: 'Ctrl+M', channel: 'window' },
      { id: 'close', label: '关闭', shortcut: 'Ctrl+W', channel: 'window' }
    ]
  }
]

/** 全部动作 id（含窗口动作），供测试校验主进程白名单是否同步。 */
export const APP_MENU_ACTIONS: readonly AppMenuAction[] = APP_MENU_GROUPS.flatMap((group) =>
  group.items.map((item) => item.id)
)
