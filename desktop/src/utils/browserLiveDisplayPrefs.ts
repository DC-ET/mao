import type { BrowserFpsLevel, BrowserQualityControl, BrowserQualityLevel } from '@mao/contracts'

/**
 * 直播画面显示偏好（常开协作方案 2026-11-28）：画质 / 帧率两旋钮的用户手动档。
 * 设备级持久化（localStorage）——网络条件是设备属性，跨会话沿用；直播 Tab 打开/
 * 新一场开播/用户改档时作为 browser_live_quality 控制帧上报。
 */

export interface BrowserLiveDisplayPrefs {
  /** 画质档：0 = 高清（1280×720 q60），1 = 标清（960×540 q45），2 = 流畅（640×360 q30），3 = 超清（1920×1080 q75） */
  quality: BrowserQualityLevel
  /** 帧率档（fps）：严格锁定，无输入提帧 */
  fps: BrowserFpsLevel
}

export const DEFAULT_DISPLAY_PREFS: BrowserLiveDisplayPrefs = { quality: 1, fps: 8 }

const STORAGE_KEY = 'mao.browserLive.display'

const QUALITY_LEVELS: readonly BrowserQualityLevel[] = [0, 1, 2, 3]
const FPS_LEVELS: readonly BrowserFpsLevel[] = [4, 8, 12]

export function qualityLabel(level: BrowserQualityLevel): string {
  return level === 0 ? '高清' : level === 1 ? '标清' : level === 2 ? '流畅' : '超清'
}

/** 显示设置 UI 的档位选项（el-segmented）：画质档低→高排序，帧率升序。 */
export const QUALITY_OPTIONS = [
  { label: '流畅', value: 2 },
  { label: '标清', value: 1 },
  { label: '高清', value: 0 },
  { label: '超清', value: 3 },
] as const

export const FPS_OPTIONS = [
  { label: '4 fps', value: 4 },
  { label: '8 fps', value: 8 },
  { label: '12 fps', value: 12 },
] as const

/** 读取持久化偏好：损坏/越界字段逐项回退默认（不抛——localStorage 可能被禁用或脏写）。 */
export function loadDisplayPrefs(): BrowserLiveDisplayPrefs {
  let raw: unknown = null
  try {
    raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null
  } catch { /* 禁用 storage 等环境：按默认 */ }
  if (typeof raw !== 'string' || raw.length === 0) return { ...DEFAULT_DISPLAY_PREFS }
  let parsed: unknown = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...DEFAULT_DISPLAY_PREFS }
  }
  if (parsed == null || typeof parsed !== 'object') return { ...DEFAULT_DISPLAY_PREFS }
  const obj = parsed as Record<string, unknown>
  return {
    quality: QUALITY_LEVELS.includes(obj.quality as BrowserQualityLevel) ? obj.quality as BrowserQualityLevel : DEFAULT_DISPLAY_PREFS.quality,
    fps: FPS_LEVELS.includes(obj.fps as BrowserFpsLevel) ? obj.fps as BrowserFpsLevel : DEFAULT_DISPLAY_PREFS.fps,
  }
}

export function saveDisplayPrefs(prefs: BrowserLiveDisplayPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs))
  } catch { /* 禁用 storage：本次会话内仍生效（内存态） */ }
}

/**
 * 按控制通道能力构造上报载荷（双形态）：manualQuality=true → `{quality, fps}` 双旋钮；
 * 否则 legacy `{level}`。manualQuality 只决定载荷形态，不限制画质档位——支持超清的
 * sidecar 即使走 legacy 通道，也必须收到原始档位 3，不能静默降级为高清。
 */
export function qualityControlOf(prefs: BrowserLiveDisplayPrefs, manualQuality: boolean): BrowserQualityControl {
  return manualQuality ? { quality: prefs.quality, fps: prefs.fps } : { level: prefs.quality }
}

/** 当前采集端实际可展示的画质档：旧端将超清偏好显示为高清。 */
export function effectiveQualityOf(prefs: BrowserLiveDisplayPrefs, manualQuality: boolean): BrowserQualityLevel {
  return !manualQuality && prefs.quality === 3 ? 0 : prefs.quality
}
