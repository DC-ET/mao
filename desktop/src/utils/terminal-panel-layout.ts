/**
 * 触屏终端面板高度计算（纯函数，便于单测）。
 *
 * 关键约束：默认高度按「软键盘收起时的可用高度」换算，软键盘弹起只做运行时钳制。
 * 早期实现直接用 visualViewport.height 算默认高度：键盘弹起时打开面板（聊天输入框正
 * 聚焦时很常见）会把 0.5 × 键盘态可用高度写成默认值，键盘收起后还是那么小。
 */

export const TERMINAL_MIN_HEIGHT = 100
export const TERMINAL_DEFAULT_RATIO = 0.5
export const TERMINAL_MIN_RATIO = 0.1
export const TERMINAL_MAX_RATIO = 1

/** 可视高度扣掉顶栏 / 连接横幅和底部 8px 呼吸后的可用高度。 */
export function computeAvailableHeight(viewportHeight: number, navHeight: number, bannerHeight: number): number {
  return Math.max(TERMINAL_MIN_HEIGHT, Math.round(viewportHeight - navHeight - bannerHeight - 8))
}

/** 比例 → 面板高度：按当前最大高度钳制并保底最小高度。 */
export function panelHeightFromRatio(baseAvailable: number, ratio: number, maxHeight: number): number {
  const desired = Math.round(baseAvailable * ratio)
  return Math.max(TERMINAL_MIN_HEIGHT, Math.min(desired, maxHeight))
}

/** 面板高度 → 基准高度比例（拖动落盘用），限制在 [0.1, 1]。 */
export function ratioFromPanelHeight(height: number, baseAvailable: number): number {
  if (!(baseAvailable > 0)) return TERMINAL_DEFAULT_RATIO
  const ratio = height / baseAvailable
  if (!Number.isFinite(ratio)) return TERMINAL_DEFAULT_RATIO
  return Math.min(TERMINAL_MAX_RATIO, Math.max(TERMINAL_MIN_RATIO, ratio))
}

/** 读取存下来的高度比例；空值 / 非法值（含历史像素值）一律当作没存。 */
export function parseStoredRatio(raw: string | null): number | null {
  if (raw == null || raw === '') return null
  const value = Number(raw)
  if (!Number.isFinite(value) || value <= 0 || value > TERMINAL_MAX_RATIO) return null
  return Math.min(TERMINAL_MAX_RATIO, Math.max(TERMINAL_MIN_RATIO, value))
}
