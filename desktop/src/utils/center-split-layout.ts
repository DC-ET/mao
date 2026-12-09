/**
 * 分屏布局偏好的持久化（分屏方案 §9.1 / D14）：仅保存方向与比例，
 * 不保存 Tab 成员、顺序、activePaneId、会话内容——刷新后回到单 Pane 恢复逻辑。
 */
import type { CenterSplitOrientation } from '../types/file-browser'
import { CENTER_SPLIT_MAX_RATIO, CENTER_SPLIT_MIN_RATIO } from '../types/file-browser'
import { safeSetItem } from './safe-storage'

const STORAGE_KEY = 'mao:center-split-layout:v1'

export interface PersistedCenterSplitLayout {
  v: 1
  orientation: CenterSplitOrientation
  ratio: number
}

/** 比例钳制到 0.25–0.75；非法（非有限数 / 越界）回退 0.5（§9.1）。 */
function clampRatio(ratio: unknown): number {
  const n = typeof ratio === 'number' ? ratio : Number(ratio)
  if (!Number.isFinite(n)) return 0.5
  if (n < CENTER_SPLIT_MIN_RATIO) return CENTER_SPLIT_MIN_RATIO
  if (n > CENTER_SPLIT_MAX_RATIO) return CENTER_SPLIT_MAX_RATIO
  return n
}

export function persistCenterSplitLayout(layout: { orientation: CenterSplitOrientation; ratio: number }): void {
  const payload: PersistedCenterSplitLayout = {
    v: 1,
    orientation: layout.orientation === 'vertical' ? 'vertical' : 'horizontal',
    ratio: clampRatio(layout.ratio),
  }
  safeSetItem(STORAGE_KEY, JSON.stringify(payload))
}

/** 读取布局偏好：坏 JSON / 形状不符 / 非法值一律回退缺省（horizontal + 0.5）。 */
export function readCenterSplitLayout(): PersistedCenterSplitLayout {
  const fallback: PersistedCenterSplitLayout = { v: 1, orientation: 'horizontal', ratio: 0.5 }
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as Partial<PersistedCenterSplitLayout> | null
    if (!parsed || typeof parsed !== 'object') return fallback
    if (parsed.orientation !== 'horizontal' && parsed.orientation !== 'vertical') return fallback
    return {
      v: 1,
      orientation: parsed.orientation,
      ratio: clampRatio(parsed.ratio),
    }
  } catch {
    return fallback
  }
}
