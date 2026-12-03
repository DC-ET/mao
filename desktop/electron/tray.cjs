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
const RUN_FRAME_MS = 140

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

  function refresh() {
    const visible = handlers.isWindowVisible()
    const template = [
      {
        label: visible ? '隐藏主窗' : '显示主窗',
        click: handlers.onShowHide,
      },
      { type: 'separator' },
      { label: '新建任务', click: handlers.onNewTask },
      { type: 'separator' },
      { label: '退出', click: handlers.onQuit },
    ]
    tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  // 单击托盘图标：显示/隐藏切换（macOS 惯例是单击显示，这里与菜单项保持同一语义）
  tray.on('click', () => {
    handlers.onShowHide()
    refresh()
  })

  refresh()
  return { tray, refresh, setActive }
}

module.exports = { createTray }
