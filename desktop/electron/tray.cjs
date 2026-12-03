'use strict'

/**
 * 系统托盘（P2）：app ready 后创建。菜单：显示/隐藏主窗、新建任务、退出。
 * 图标资产：空闲时 mac 用羽毛剪影 Template（纯黑 + 透明度，setTemplateImage，
 * 菜单栏深浅自动变色）；win/linux 用 32px 彩色 logo。
 * macOS 有任务在跑时换金色羽毛书写帧（logo 原色，不走 Template），任务停了换回空闲图；
 * win/linux 没有对应书写帧，保持彩色 logo 不动画。
 * 资产放 electron/assets/（package.json 的 files 只打包 electron/** 与 package.json，
 * public/ 不进包，不能放运行时资产）。
 */

const { Tray, Menu, nativeImage } = require('electron')
const path = require('path')

const RUN_FRAME_COUNT = 8
// 一整圈约 1.4 秒，是最初 140ms 帧间隔的 0.8 倍速。
const RUN_FRAME_MS = 175

function loadRunFrames(platform) {
  // 书写帧是 22pt 的 mac 菜单栏资产；其他平台没有对应帧，强行切换会变小、模糊。
  if (platform !== 'darwin') return []
  const frames = []
  for (let i = 0; i < RUN_FRAME_COUNT; i++) {
    const frame = nativeImage.createFromPath(path.join(__dirname, 'assets', `tray-icon-mac-run-${i}.png`))
    if (frame.isEmpty()) return []
    frames.push(frame)
  }
  return frames
}

function resolveTrayIcon(platform) {
  if (platform === 'darwin') {
    // createFromPath 会一并装入同名 @2x，菜单栏按 22pt 显示。
    const icon = nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray-icon-mac.png'))
    if (!icon.isEmpty()) {
      icon.setTemplateImage(true)
      return icon
    }
  }
  return nativeImage.createFromPath(path.join(__dirname, 'assets', 'tray-icon.png'))
}

/**
 * @param {{
 *   isWindowVisible: () => boolean,
 *   onShowHide: () => void,
 *   onNewTask: () => void,
 *   onOpenSession: (sessionId: string) => void,
 *   onQuit: () => void,
 * }} handlers
 */
function createTray(handlers) {
  const idle = resolveTrayIcon(process.platform)
  const tray = new Tray(idle)
  const frames = loadRunFrames(process.platform)
  let timer = null
  let frameIndex = 0
  let animating = false
  /** @type {{ id: string, title: string }[]} */
  let recentSessions = []
  let unreadCount = 0
  tray.setToolTip('Mao')

  function setActive(active) {
    const on = !!active && frames.length > 0
    if (on) {
      if (animating) return
      animating = true
      frameIndex = 0
      tray.setImage(frames[0])
      timer = setInterval(() => {
        frameIndex = (frameIndex + 1) % frames.length
        tray.setImage(frames[frameIndex])
      }, RUN_FRAME_MS)
      if (typeof timer.unref === 'function') timer.unref()
      return
    }
    if (!animating) return
    animating = false
    clearInterval(timer)
    timer = null
    tray.setImage(idle)
  }

  function applyUnreadTitle() {
    if (process.platform !== 'darwin' || typeof tray.setTitle !== 'function') return
    tray.setTitle(unreadCount > 0 ? ` ${unreadCount}` : '')
  }

  function setMenuState(state) {
    const sessions = Array.isArray(state?.sessions) ? state.sessions : []
    recentSessions = sessions
      .map((item) => ({
        id: item && item.id != null ? String(item.id) : '',
        title: String(item?.title || '未命名会话').replace(/\s+/g, ' ').trim() || '未命名会话',
      }))
      .filter((item) => item.id)
      .slice(0, 10)
    const count = Math.floor(Number(state?.unreadCount) || 0)
    unreadCount = count > 0 ? count : 0
    applyUnreadTitle()
    refresh()
  }

  function refresh() {
    const visible = handlers.isWindowVisible()
    const sessionItems = recentSessions.map((session) => ({
      label: session.title.length > 48 ? `${session.title.slice(0, 47)}…` : session.title,
      click: () => handlers.onOpenSession(session.id),
    }))
    const template = [
      ...sessionItems,
      ...(sessionItems.length > 0 ? [{ type: 'separator' }] : []),
      {
        label: visible ? '隐藏主窗' : '显示主窗',
        click: handlers.onShowHide,
      },
      { label: '新建任务', click: handlers.onNewTask },
      { type: 'separator' },
      { label: '退出', click: handlers.onQuit },
    ]
    tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  // 单击弹出菜单（最近会话在最上面）。右键同样是这份菜单。
  tray.on('click', () => {
    refresh()
    tray.popUpContextMenu()
  })

  refresh()
  applyUnreadTitle()
  return { tray, refresh, setActive, setMenuState }
}

module.exports = { createTray }
