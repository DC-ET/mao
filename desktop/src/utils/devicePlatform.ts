/** 设备平台归一化（设备设置页 / 新建任务设备列表共用图标与文案口径）。 */

export type DevicePlatformKind = 'macos' | 'windows' | 'linux' | 'other'

export function devicePlatformKind(platform: string | null | undefined): DevicePlatformKind {
  if (!platform) return 'other'
  const p = platform.toLowerCase()
  if (p.includes('darwin') || p.includes('mac')) return 'macos'
  if (p.includes('win')) return 'windows'
  if (p.includes('linux')) return 'linux'
  return 'other'
}

export function devicePlatformLabel(platform: string | null | undefined): string {
  if (!platform) return '—'
  const kind = devicePlatformKind(platform)
  if (kind === 'macos') return 'macOS'
  if (kind === 'windows') return 'Windows'
  if (kind === 'linux') return 'Linux'
  return platform
}
