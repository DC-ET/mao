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
const { contentBoundsX, cropColumns } = require('./trayCountImage.cjs')

const RUN_FRAME_COUNT = 16
// 一整圈 1.28 秒：10 帧走笔留墨 + 6 帧抬笔回位，80ms 一帧（约 12.5fps）。
const RUN_FRAME_MS = 80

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
 *   onOpenSession: (session: { id: string, title: string, parentSessionId: string }) => void,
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
  /** @type {{ id: string, title: string, unread: boolean, running: boolean, parentSessionId: string }[]} */
  let recentSessions = []
  let unreadCount = 0
  /** 未读数显示时，空闲图标裁到羽毛边缘，数字交给菜单栏文字。 */
  let showingTight = false
  /** @type {Electron.NativeImage | null | undefined} */
  let tightIdle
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
      showingTight = false
      applyUnreadPresentation()
      return
    }
    if (!animating) return
    animating = false
    clearInterval(timer)
    timer = null
    tray.setImage(idle)
    showingTight = false
    applyUnreadPresentation()
  }

  function tightIcon() {
    if (tightIdle !== undefined) return tightIdle
    tightIdle = null
    if (typeof idle.toBitmap !== 'function' || typeof idle.getSize !== 'function') return null
    if (typeof nativeImage.createFromBitmap !== 'function') return null
    const factors = typeof idle.getScaleFactors === 'function' ? idle.getScaleFactors() : [1]
    const scales = factors.length > 0 ? factors : [1]
    const bitmaps = []
    let dipLeft = Infinity
    let dipRight = -Infinity
    for (const scale of scales) {
      const size = idle.getSize(scale)
      const pixelW = Math.round(size.width * scale)
      const pixelH = Math.round(size.height * scale)
      const src = idle.toBitmap({ scaleFactor: scale })
      if (!src || src.length < pixelW * pixelH * 4) return null
      const bounds = contentBoundsX(src, pixelW, pixelH)
      if (!bounds) return null
      dipLeft = Math.min(dipLeft, bounds.left / scale)
      dipRight = Math.max(dipRight, (bounds.right + 1) / scale)
      bitmaps.push({ scale, pixelW, pixelH, src })
    }
    const origin = Math.floor(dipLeft)
    const dipWidth = Math.ceil(dipRight) - origin
    if (origin <= 0 && dipWidth >= bitmaps[0].pixelW / bitmaps[0].scale) return null
    let result = null
    for (const { scale, pixelW, pixelH, src } of bitmaps) {
      const x0 = Math.round(origin * scale)
      const newW = Math.round(dipWidth * scale)
      const cropped = cropColumns(src, pixelW, pixelH, x0, newW)
      if (!cropped) return null
      if (!result) {
        result = nativeImage.createFromBitmap(cropped, { width: newW, height: pixelH, scaleFactor: scale })
      } else if (typeof result.addRepresentation === 'function') {
        result.addRepresentation({ scaleFactor: scale, width: newW, height: pixelH, buffer: cropped })
      }
    }
    if (result && typeof idle.isTemplateImage === 'function' && idle.isTemplateImage()) {
      result.setTemplateImage(true)
    }
    tightIdle = result
    return result
  }

  /**
   * 未读数用菜单栏自己的文字，和系统状态栏图标的标题同一套字号、基线、间距。
   * 空闲图标裁到羽毛左右边缘，画布上的透明边不再占菜单栏宽度。
   */
  function applyUnreadPresentation() {
    if (process.platform !== 'darwin' || typeof tray.setTitle !== 'function') return
    tray.setTitle(unreadCount > 0 ? String(unreadCount) : '')
    if (animating) return
    if (unreadCount > 0) {
      const image = tightIcon()
      if (image && !showingTight) {
        tray.setImage(image)
        showingTight = true
      }
      return
    }
    if (showingTight) {
      tray.setImage(idle)
      showingTight = false
    }
  }

  function setMenuState(state) {
    const sessions = Array.isArray(state?.sessions) ? state.sessions : []
    recentSessions = sessions
      .map((item) => ({
        id: item && item.id != null ? String(item.id) : '',
        title: String(item?.title || '未命名会话').replace(/\s+/g, ' ').trim() || '未命名会话',
        unread: item?.unread === true,
        running: item?.running === true,
        parentSessionId: item?.parentSessionId != null ? String(item.parentSessionId) : '',
      }))
      .filter((item) => item.id)
      .slice(0, 30)
    const count = Math.floor(Number(state?.unreadCount) || 0)
    unreadCount = count > 0 ? count : 0
    applyUnreadPresentation()
    refresh()
  }

  function sessionLabel(session) {
    return session.title.length > 48 ? `${session.title.slice(0, 47)}…` : session.title
  }

  function refresh() {
    const visible = handlers.isWindowVisible()
    // 运行中优先：与菜单栏书写动画同口径，单独成段排在未读/最近之前
    const runningItems = recentSessions.filter((session) => session.running).map((session) => ({
      label: sessionLabel(session),
      click: () => handlers.onOpenSession(session),
    }))
    const unreadItems = recentSessions
      .filter((session) => session.unread && !session.running)
      .map((session) => ({
        label: sessionLabel(session),
        click: () => handlers.onOpenSession(session),
      }))
    const recentItems = recentSessions
      .filter((session) => !session.unread && !session.running)
      .map((session) => ({
        label: sessionLabel(session),
        click: () => handlers.onOpenSession(session),
      }))
    const sessionItems = [
      ...(runningItems.length > 0 ? [{ label: '运行中', enabled: false }, ...runningItems] : []),
      ...(runningItems.length > 0 && (unreadItems.length > 0 || recentItems.length > 0) ? [{ type: 'separator' }] : []),
      ...(unreadItems.length > 0 ? [{ label: '未读', enabled: false }, ...unreadItems] : []),
      ...(unreadItems.length > 0 && recentItems.length > 0 ? [{ type: 'separator' }] : []),
      ...recentItems,
    ]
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
  applyUnreadPresentation()
  return { tray, refresh, setActive, setMenuState }
}

module.exports = { createTray }
