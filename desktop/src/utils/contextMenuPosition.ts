export interface ContextMenuPosition {
  x: number
  y: number
  originX: 'left' | 'right'
  originY: 'top' | 'bottom'
}

/**
 * 计算右键菜单在视口内的安全展示坐标与入场动画原点。
 * 默认从光标点向右下展开；右侧或底部空间不足时优先向反方向翻转，
 * 若翻转后仍超出安全边距则钳位到视口边缘内。
 */
export function computeContextMenuPosition(
  anchorX: number,
  anchorY: number,
  menuWidth: number,
  menuHeight: number,
  viewportWidth: number,
  viewportHeight: number,
  margin = 8,
): ContextMenuPosition {
  let x = anchorX
  let y = anchorY
  let originX: 'left' | 'right' = 'left'
  let originY: 'top' | 'bottom' = 'top'

  if (menuWidth > 0 && x + menuWidth > viewportWidth - margin) {
    const flippedX = anchorX - menuWidth
    x = flippedX >= margin ? flippedX : Math.max(margin, viewportWidth - menuWidth - margin)
    originX = 'right'
  } else {
    x = Math.max(margin, x)
  }

  if (menuHeight > 0 && y + menuHeight > viewportHeight - margin) {
    const flippedY = anchorY - menuHeight
    y = flippedY >= margin ? flippedY : Math.max(margin, viewportHeight - menuHeight - margin)
    originY = 'bottom'
  } else {
    y = Math.max(margin, y)
  }

  return { x, y, originX, originY }
}
