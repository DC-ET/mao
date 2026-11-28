'use strict'

/**
 * 画中画窗口管理（方案 2026-11-20 v2 D4）：frameless + alwaysOnTop 小窗，渲染 /#/pip。
 * 关闭一律 hide（内容与帧流保留）；位置/尺寸记忆进 desktopPrefs（按屏幕工作区校验，
 * 超界回默认位）。窗口只在首次 show 时创建，hide 不销毁——避免频繁重建丢帧。
 */

const DEFAULT_BOUNDS = { width: 384, height: 252 }
const MIN_BOUNDS = { width: 280, height: 180 }
const BOUNDS_SAVE_DEBOUNCE_MS = 600

function createPipWindowManager({
  BrowserWindow,
  screen,
  pipUrl,
  preloadPath,
  readBounds,
  writeBounds,
  shouldHideOnClose,
  onVisibilityChange,
}) {
  /** @type {Electron.BrowserWindow | null} */
  let pipWindow = null
  let saveTimer = null

  /** 显隐边沿回调（按需推流方案 §6.3.1）：PiP 显示中的会话视为观看，hub 据此聚合观看槽。
   *  close→hide 与显式 hide 共用 hideWindow()，两条路径都必须触发边沿（§12.8 R8）。 */
  function notifyVisibility(visible) {
    if (typeof onVisibilityChange !== 'function') return
    try { onVisibilityChange(visible) } catch { /* 观看聚合尽力而为 */ }
  }

  function resolveBounds() {
    const saved = typeof readBounds === 'function' ? readBounds() : null
    if (saved && screen) {
      // 位置记忆按屏幕工作区校验：显示器变更/坐标超界时回默认位（v1 决策记录 4）
      const onAnyDisplay = screen.getAllDisplays().some((display) => {
        const area = display.workArea
        return saved.x >= area.x - 20 && saved.y >= area.y - 20
          && saved.x + saved.width <= area.x + area.width + 20
          && saved.y + saved.height <= area.y + area.height + 20
      })
      if (onAnyDisplay) return { ...saved }
    }
    return null
  }

  function scheduleBoundsSave() {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (!pipWindow || pipWindow.isDestroyed()) return
      const bounds = pipWindow.getBounds()
      if (typeof writeBounds === 'function') writeBounds(bounds)
    }, BOUNDS_SAVE_DEBOUNCE_MS)
    saveTimer.unref?.()
  }

  function ensureWindow() {
    if (pipWindow && !pipWindow.isDestroyed()) return pipWindow
    const bounds = resolveBounds()
    pipWindow = new BrowserWindow({
      width: bounds?.width ?? DEFAULT_BOUNDS.width,
      height: bounds?.height ?? DEFAULT_BOUNDS.height,
      ...(bounds ? { x: bounds.x, y: bounds.y } : {}),
      minWidth: MIN_BOUNDS.width,
      minHeight: MIN_BOUNDS.height,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      title: 'Mao · 浏览器直播',
      backgroundColor: '#101014',
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // auth（electronAPI.getAuthTokens）与直播控制 IPC（双击放大/停止）都走 preload
        ...(preloadPath ? { preload: preloadPath } : {}),
      },
    })
    // Windows：'floating'（含缺省 level）不映射为 HWND_TOPMOST——真机实测 topmost=False，
    // 小窗被主窗口整体遮住；须用 'screen-saver' 级别才会置顶。macOS 'floating' 语义保持
    // 不变（2026-11-21 Windows 真机 smoke）
    if (process.platform === 'win32') {
      pipWindow.setAlwaysOnTop(true, 'screen-saver')
    } else {
      pipWindow.setAlwaysOnTop(true, 'floating')
    }
    pipWindow.loadURL(pipUrl())
    // 头部拖动（-webkit-app-region: drag）不产生 moved 事件的地方由这里兜底
    pipWindow.on('moved', scheduleBoundsSave)
    pipWindow.on('resized', scheduleBoundsSave)
    pipWindow.on('close', (e) => {
      // 画中画关闭 = 仅停止观看：hide 而非销毁；退出流程放行真正关闭
      if (typeof shouldHideOnClose === 'function' && shouldHideOnClose()) {
        e.preventDefault()
        hideWindow()
      }
    })
    pipWindow.on('closed', () => {
      pipWindow = null
    })
    return pipWindow
  }

  function show() {
    const win = ensureWindow()
    const wasVisible = !!(pipWindow && !pipWindow.isDestroyed() && pipWindow.isVisible())
    if (!win.isVisible()) {
      win.showInactive()
      if (!wasVisible) notifyVisibility(true)
    } else if (win.isMinimized()) {
      win.restore()
    }
  }

  function hideWindow() {
    if (pipWindow && !pipWindow.isDestroyed() && pipWindow.isVisible()) {
      pipWindow.hide()
      notifyVisibility(false)
    }
  }

  function hide() {
    hideWindow()
  }

  function isShowing() {
    return !!(pipWindow && !pipWindow.isDestroyed() && pipWindow.isVisible())
  }

  function send(channel, data) {
    if (pipWindow && !pipWindow.isDestroyed()) {
      pipWindow.webContents.send(channel, data)
    }
  }

  function shutdown() {
    if (saveTimer) clearTimeout(saveTimer)
    if (pipWindow && !pipWindow.isDestroyed()) {
      pipWindow.destroy()
    }
    pipWindow = null
  }

  return { show, hide, isShowing, send, shutdown }
}

module.exports = { createPipWindowManager, DEFAULT_PIP_BOUNDS: DEFAULT_BOUNDS }
