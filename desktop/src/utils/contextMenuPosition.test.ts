import { describe, expect, it } from 'vitest'
import { computeContextMenuPosition } from './contextMenuPosition'

describe('computeContextMenuPosition', () => {
  it('空间充足时从锚点向右下展开', () => {
    expect(computeContextMenuPosition(120, 180, 170, 210, 1280, 800)).toEqual({
      x: 120,
      y: 180,
      originX: 'left',
      originY: 'top',
    })
  })

  it('底部空间不足时向上翻转并切换垂直动效原点', () => {
    expect(computeContextMenuPosition(120, 720, 170, 200, 1280, 800)).toEqual({
      x: 120,
      y: 520,
      originX: 'left',
      originY: 'bottom',
    })
  })

  it('右侧空间不足时向左翻转并切换水平动效原点', () => {
    expect(computeContextMenuPosition(1200, 180, 170, 160, 1280, 800)).toEqual({
      x: 1030,
      y: 180,
      originX: 'right',
      originY: 'top',
    })
  })

  it('翻转后仍超界时钳位至视口安全边距内', () => {
    expect(computeContextMenuPosition(100, 100, 170, 200, 220, 220, 8)).toEqual({
      x: 42,
      y: 12,
      originX: 'right',
      originY: 'bottom',
    })
  })

  it('菜单尺寸尚未测量（0×0）时仅做左上安全边距兜底', () => {
    expect(computeContextMenuPosition(2, 3, 0, 0, 1280, 800, 8)).toEqual({
      x: 8,
      y: 8,
      originX: 'left',
      originY: 'top',
    })
  })
})
