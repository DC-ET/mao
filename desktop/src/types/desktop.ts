/**
 * 桌面壳（Electron）相关契约类型：preload 暴露的窗口 API 与主进程事件载荷。
 * 放独立模块（electron.d.ts 是环境声明文件，不能 import；这里用行内 import 类型引用）。
 */

/** LOCAL 附件拷贝入参（P1）：落点由主进程按 home + server host + sessionId 推导 */
export interface LocalCopyAttachmentParams {
  sourcePath: string
  sessionId: number
  maxSizeMb?: number
}

export interface LocalCopyAttachmentResult {
  ok: boolean
  /** 拷贝后的绝对路径（<home>/.mao/attachments/<host>/<sid>/<name>） */
  absolutePath?: string
  error?: string
}

/** LOCAL 附件中继落盘入参（2026-12-29）：服务端只下发暂存票据 URL 与声明大小 */
export interface LocalSaveAttachmentParams {
  url: string
  fileName: string
  size: number
  maxSizeMb?: number
  sessionId: number
}

export interface LocalSaveAttachmentResult {
  ok: boolean
  /** 落盘后的绝对路径（<home>/.mao/attachments/<host>/<sid>/<name>） */
  absolutePath?: string
  /** 设备 sanitize / 重名规避后的实际文件名 */
  fileName?: string
  error?: string
}

/** 桌面偏好（P2/P3，机器级：不随服务器切换、登出不清） */
export interface DesktopPrefs {
  closeToTray: 'quit' | 'tray'
  trayHintShown: boolean
  globalShortcut: string | null
  autoStart: boolean
  /** 稳定设备 ID（跨会话委托执行端，技术方案 2026-11-05）：本机生成、只读不可改 */
  deviceId?: string | null
}

/** 本机设备身份（WS auth 帧 / 建 LOCAL 会话携带，技术方案 2026-11-05 §4.2） */
export interface DesktopDeviceInfo {
  id: string
  /** 默认主机名，服务端仅用于展示 */
  name: string
  /** process.platform：darwin / win32 / linux */
  platform: string
  defaultWorkspace?: string
  shell?: string
  osVersion?: string
}

export interface DesktopPrefsGetResult {
  ok: boolean
  prefs: DesktopPrefs
  /** 是否打包后运行：dev 模式下自启开关禁用 */
  packaged: boolean
  platform: string
}

export interface DesktopPrefsSetResult {
  ok: boolean
  prefs?: DesktopPrefs
  /** 副作用（自启应用）失败时的提示；偏好本身已落盘 */
  error?: string
}

export interface DesktopShortcutFailedPayload {
  accel?: string | null
  error?: string
}
