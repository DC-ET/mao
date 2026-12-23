import type { LocalDeviceClientType, OnlineClientType } from '@mao/contracts'

export const LOCAL_DEVICE_CLIENT_LABELS: Record<LocalDeviceClientType, string> = {
  electron: '桌面客户端',
  cli: 'mao-agent',
}

export const ONLINE_CLIENT_LABELS: Record<OnlineClientType, string> = {
  browser: '浏览器',
  android: '安卓',
  embed: '页面嵌入',
}
