'use strict'

/**
 * 系统托盘（P2）：app ready 后创建。菜单：显示/隐藏主窗、新建任务、退出。
 * 图标资产：mac 用羽毛剪影 Template（纯黑 + 透明度，setTemplateImage，
 * 菜单栏深浅自动变色，不带彩色底）；win/linux 用 32px 彩色 logo。
 * 资产放 electron/assets/（package.json 的 files 只打包 electron/** 与 package.json，
 * public/ 不进包，不能放运行时资产）。
 */

const { Tray, Menu, nativeImage } = require('electron')
const path = require('path')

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
  const tray = new Tray(resolveTrayIcon(process.platform))
  tray.setToolTip('Mao')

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
  return { tray, refresh }
}

module.exports = { createTray }
