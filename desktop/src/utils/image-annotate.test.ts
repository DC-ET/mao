import { describe, expect, it, vi } from 'vitest'
import {
  ANNOTATE_COLOR,
  ANNOTATE_LINE_WIDTH,
  applyMosaic,
  drawOp,
  annotateBrushRadius,
  annotateLineWidth,
  annotateTextFontSize,
  adjustCropDraft,
  canvasPointFromClient,
  clampCropRect,
  cropRectFromOps,
  fitDisplaySize,
  fitImageSize,
  redrawOps,
  type AnnotateOp,
} from './image-annotate'

/** 记录调用的 2D context stub：仓库无 canvas 测试先例（jsdom getContext 返回 null），
 *  drawOp/applyMosaic 的断言全部走方法序列与参数（方案 §7 测试策略）。 */
function makeCtx(options: { imageData?: (x: number, y: number, w: number, h: number) => number[] } = {}) {
  return {
    canvas: { width: 100, height: 80 },
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 0,
    lineJoin: '',
    lineCap: '',
    font: '',
    textBaseline: '',
    beginPath: vi.fn(),
    closePath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    strokeRect: vi.fn(),
    fillRect: vi.fn(),
    fillText: vi.fn(),
    fill: vi.fn(),
    clearRect: vi.fn(),
    getImageData: vi.fn((x: number, y: number, w: number, h: number) => {
      if (options.imageData) return { data: options.imageData(x, y, w, h) }
      return { data: new Uint8ClampedArray(w * h * 4) }
    }),
  } as unknown as CanvasRenderingContext2D & Record<string, ReturnType<typeof vi.fn> & { canvas: { width: number; height: number } }>
}

const penOp: AnnotateOp = {
  tool: 'pen', color: ANNOTATE_COLOR, width: ANNOTATE_LINE_WIDTH,
  points: [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }],
}

describe('drawOp', () => {
  it('pen：moveTo 首点 + 逐点 lineTo + stroke 一次，颜色线宽生效', () => {
    const ctx = makeCtx()
    drawOp(ctx, penOp)
    expect(ctx.strokeStyle).toBe(ANNOTATE_COLOR)
    expect(ctx.lineWidth).toBe(ANNOTATE_LINE_WIDTH)
    expect(ctx.beginPath).toHaveBeenCalledTimes(1)
    expect(ctx.moveTo).toHaveBeenCalledWith(1, 2)
    expect(ctx.lineTo).toHaveBeenCalledWith(3, 4)
    expect(ctx.lineTo).toHaveBeenCalledWith(5, 6)
    expect(ctx.stroke).toHaveBeenCalledTimes(1)
  })

  it('pen 单点不成线（<2 点直接返回，无 stroke）', () => {
    const ctx = makeCtx()
    drawOp(ctx, { ...penOp, points: [{ x: 1, y: 1 }] })
    expect(ctx.stroke).not.toHaveBeenCalled()
  })

  it('rect：坐标归一化（min/宽高取绝对差）', () => {
    const ctx = makeCtx()
    drawOp(ctx, { tool: 'rect', color: ANNOTATE_COLOR, width: 3, x0: 10, y0: 20, x1: 4, y1: 8 })
    expect(ctx.strokeRect).toHaveBeenCalledWith(4, 8, 6, 12)
  })

  it('arrow：线体 + 实心三角头（fillStyle = 标注色）', () => {
    const ctx = makeCtx()
    drawOp(ctx, { tool: 'arrow', color: ANNOTATE_COLOR, width: 3, x0: 0, y0: 0, x1: 30, y1: 0 })
    expect(ctx.stroke).toHaveBeenCalledTimes(1)
    expect(ctx.fill).toHaveBeenCalledTimes(1)
    expect(ctx.fillStyle).toBe(ANNOTATE_COLOR)
    // 三角尖落在线终点
    expect(ctx.moveTo).toHaveBeenCalledWith(30, 0)
  })

  it('text：16px sans-serif、baseline=top、fillText 于落笔点', () => {
    const ctx = makeCtx()
    drawOp(ctx, { tool: 'text', color: ANNOTATE_COLOR, width: 3, x: 12, y: 34, text: '重点', fontSize: 16 })
    expect(ctx.font).toContain('16px')
    expect(ctx.textBaseline).toBe('top')
    expect(ctx.fillText).toHaveBeenCalledWith('重点', 12, 34)
  })

  it('空 text 不落笔', () => {
    const ctx = makeCtx()
    drawOp(ctx, { tool: 'text', color: ANNOTATE_COLOR, width: 3, x: 1, y: 1, text: '' })
    expect(ctx.fillText).not.toHaveBeenCalled()
  })

  it('crop 不是绘制操作：不产生任何绘制调用', () => {
    const ctx = makeCtx()
    drawOp(ctx, { tool: 'crop', color: ANNOTATE_COLOR, width: 3, crop: { x: 1, y: 2, width: 30, height: 20 } })
    expect(ctx.stroke).not.toHaveBeenCalled()
    expect(ctx.strokeRect).not.toHaveBeenCalled()
    expect(ctx.fillRect).not.toHaveBeenCalled()
    expect(ctx.fillText).not.toHaveBeenCalled()
  })
})

describe('applyMosaic', () => {
  it('块均值填充：alpha>10 像素参与、透明像素忽略，fillRect 覆盖方块区域', () => {
    // 2×2 采样块：3 个红像素 + 1 个全透明 → 均值 (255,0,0)
    const ctx = makeCtx({
      imageData: () => [255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0],
    })
    const baseCtx = makeCtx({ imageData: () => [255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 0, 0, 0, 0] })
    applyMosaic(baseCtx, ctx, { tool: 'mosaic', color: ANNOTATE_COLOR, width: 3, points: [{ x: 15, y: 15 }], radius: 10 })
    expect(baseCtx.getImageData).toHaveBeenCalledWith(5, 5, 20, 20)
    expect(ctx.fillStyle).toBe('rgb(255,0,0)')
    expect(ctx.fillRect).toHaveBeenCalledWith(5, 5, 20, 20)
  })

  it('getImageData 抛 SecurityError → 降级灰色方块（防御性，taint 理论上不发生）', () => {
    const ctx = makeCtx()
    const baseCtx = makeCtx({
      imageData: () => { throw new Error('SecurityError') },
    })
    applyMosaic(baseCtx, ctx, { tool: 'mosaic', color: ANNOTATE_COLOR, width: 3, points: [{ x: 15, y: 15 }], radius: 10 })
    expect(ctx.fillStyle).toBe('rgba(127,127,127,0.85)')
    expect(ctx.fillRect).toHaveBeenCalled()
  })

  it('多点笔迹逐点取块', () => {
    const ctx = makeCtx()
    const baseCtx = makeCtx({ imageData: () => [10, 20, 30, 255] })
    applyMosaic(baseCtx, ctx, { tool: 'mosaic', color: ANNOTATE_COLOR, width: 3, points: [{ x: 5, y: 5 }, { x: 25, y: 5 }], radius: 10 })
    expect(baseCtx.getImageData).toHaveBeenCalledTimes(2)
    expect(ctx.fillRect).toHaveBeenCalledTimes(2)
  })
})

describe('redrawOps（撤销的重放原语）', () => {
  it('clearRect 后按序重放；mosaic 走 applyMosaic、其余走 drawOp', () => {
    const ctx = makeCtx()
    const baseCtx = makeCtx({ imageData: () => [10, 20, 30, 255] })
    const ops: AnnotateOp[] = [
      { tool: 'pen', color: ANNOTATE_COLOR, width: 3, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
      { tool: 'mosaic', color: ANNOTATE_COLOR, width: 3, points: [{ x: 5, y: 5 }], radius: 10 },
      { tool: 'rect', color: ANNOTATE_COLOR, width: 3, x0: 1, y0: 1, x1: 9, y1: 9 },
    ]
    redrawOps(baseCtx, ctx, ops)
    expect(ctx.clearRect).toHaveBeenCalledWith(0, 0, 100, 80)
    expect(ctx.stroke).toHaveBeenCalledTimes(1)
    expect(baseCtx.getImageData).toHaveBeenCalledTimes(1)
    expect(ctx.strokeRect).toHaveBeenCalledTimes(1)
  })

  it('undo 等价性：同 ctx 清层重放与全新重放的绘制序列逐条一致（不依赖前缀状态）', () => {
    const opsAll: AnnotateOp[] = [
      { tool: 'pen', color: ANNOTATE_COLOR, width: 3, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
      { tool: 'mosaic', color: ANNOTATE_COLOR, width: 3, points: [{ x: 5, y: 5 }], radius: 10 },
      { tool: 'rect', color: ANNOTATE_COLOR, width: 3, x0: 1, y0: 1, x1: 9, y1: 9 },
    ]
    const a = makeCtx()
    const aBase = makeCtx({ imageData: () => [10, 20, 30, 255] })
    redrawOps(aBase, a, opsAll)
    const popped = opsAll.slice(0, -1)
    // 模拟撤销：同一 ctx 上清层重放前 N-1 条（mock 先清历史，只比较本次重放的调用）
    for (const c of [a, aBase]) {
      for (const value of Object.values(c)) {
        if (typeof value === 'function' && 'mockClear' in value) (value as ReturnType<typeof vi.fn>).mockClear()
      }
    }
    redrawOps(aBase, a, popped)
    const b = makeCtx()
    const bBase = makeCtx({ imageData: () => [10, 20, 30, 255] })
    redrawOps(bBase, b, popped)
    const keys = ['beginPath', 'moveTo', 'lineTo', 'stroke', 'strokeRect', 'fillRect', 'fillText']
    for (const key of keys) {
      expect((a[key] as ReturnType<typeof vi.fn>).mock.calls).toEqual((b[key] as ReturnType<typeof vi.fn>).mock.calls)
    }
  })

  it('裁剪操作不绘制，标注照常重放', () => {
    const ctx = makeCtx()
    const baseCtx = makeCtx({ imageData: () => [10, 20, 30, 255] })
    redrawOps(baseCtx, ctx, [
      { tool: 'pen', color: ANNOTATE_COLOR, width: 3, points: [{ x: 1, y: 1 }, { x: 2, y: 2 }] },
      { tool: 'crop', color: ANNOTATE_COLOR, width: 3, crop: { x: 0, y: 0, width: 50, height: 40 } },
      { tool: 'rect', color: ANNOTATE_COLOR, width: 3, x0: 1, y0: 1, x1: 9, y1: 9 },
    ])
    expect(ctx.stroke).toHaveBeenCalledTimes(1)
    expect(ctx.strokeRect).toHaveBeenCalledTimes(1)
    expect(ctx.fillRect).not.toHaveBeenCalled()
  })
})

describe('fitImageSize', () => {
  it('小图原样保留', () => {
    expect(fitImageSize(100, 50)).toEqual({ width: 100, height: 50 })
  })

  it('超过 4096 等比缩放（取长边）', () => {
    expect(fitImageSize(8192, 4096)).toEqual({ width: 4096, height: 2048 })
    expect(fitImageSize(5000, 1000)).toEqual({ width: 4096, height: 819 })
  })

  it('零尺寸兜底为 1px', () => {
    expect(fitImageSize(0, 0)).toEqual({ width: 1, height: 1 })
  })
})

describe('fitDisplaySize', () => {
  it('小图不放大', () => {
    expect(fitDisplaySize(100, 50, 800, 600)).toEqual({ width: 100, height: 50 })
  })

  it('手机竖图收进窄视口，整图可见且比例不变', () => {
    const fitted = fitDisplaySize(1170, 2532, 360, 520)
    expect(fitted.height).toBeLessThanOrEqual(520)
    expect(fitted.width).toBeLessThanOrEqual(360)
    expect(fitted.width / fitted.height).toBeCloseTo(1170 / 2532, 2)
  })

  it('宽图按宽度收缩', () => {
    expect(fitDisplaySize(2000, 500, 400, 800)).toEqual({ width: 400, height: 100 })
  })
})

describe('annotateTextFontSize', () => {
  it('1:1 显示保持基准字号', () => {
    expect(annotateTextFontSize(800, 800)).toBe(16)
  })

  it('缩小显示时放大位图字号，缩回屏幕仍约 16px', () => {
    const bitmap = annotateTextFontSize(1170, 307)
    expect(bitmap).toBeGreaterThan(16)
    expect(bitmap * (307 / 1170)).toBeCloseTo(16, 0)
  })

  it('边长无效时回落到基准字号', () => {
    expect(annotateTextFontSize(0, 100)).toBe(16)
  })
})

describe('canvasPointFromClient', () => {
  it('1:1 显示时坐标原样', () => {
    expect(canvasPointFromClient(30, 40, { left: 10, top: 10, width: 200, height: 100 }, { width: 200, height: 100 }))
      .toEqual({ x: 20, y: 30 })
  })

  it('显示缩小一半时，屏幕位移映射回位图像素', () => {
    expect(canvasPointFromClient(25, 40, { left: 5, top: 0, width: 100, height: 80 }, { width: 200, height: 160 }))
      .toEqual({ x: 40, y: 80 })
  })

  it('越出画布的点夹在位图边缘', () => {
    expect(canvasPointFromClient(0, 500, { left: 10, top: 10, width: 100, height: 50 }, { width: 100, height: 50 }))
      .toEqual({ x: 0, y: 49 })
  })
})

describe('clampCropRect', () => {
  const bounds = { x: 0, y: 0, width: 100, height: 80 }

  it('完全在范围内时原样保留', () => {
    expect(clampCropRect({ x: 10, y: 10, width: 20, height: 30 }, bounds))
      .toEqual({ x: 10, y: 10, width: 20, height: 30 })
  })

  it('越出左上边界时夹回 0，尺寸随之收缩', () => {
    expect(clampCropRect({ x: -10, y: -5, width: 50, height: 40 }, bounds))
      .toEqual({ x: 0, y: 0, width: 40, height: 35 })
  })

  it('越出右下边界时裁到边界', () => {
    expect(clampCropRect({ x: 80, y: 70, width: 50, height: 50 }, bounds))
      .toEqual({ x: 80, y: 70, width: 20, height: 10 })
  })

  it('完全在范围外时兜底为边界上的 1px', () => {
    expect(clampCropRect({ x: 200, y: 200, width: 20, height: 20 }, bounds))
      .toEqual({ x: 99, y: 79, width: 1, height: 1 })
  })

  it('支持带偏移的 bounds（已有裁剪再裁）', () => {
    expect(clampCropRect({ x: 250, y: 120, width: 100, height: 100 }, { x: 100, y: 50, width: 200, height: 100 }))
      .toEqual({ x: 250, y: 120, width: 50, height: 30 })
  })

  it('小数取整', () => {
    expect(clampCropRect({ x: 10.4, y: 10.6, width: 20.4, height: 30.6 }, bounds))
      .toEqual({ x: 10, y: 11, width: 21, height: 30 })
  })
})

describe('cropRectFromOps', () => {
  const full = { x: 0, y: 0, width: 200, height: 100 }

  it('没有裁剪操作时返回完整图', () => {
    expect(cropRectFromOps([penOp], full)).toEqual(full)
  })

  it('多次裁剪取最后一次，标注操作不影响结果', () => {
    const ops: AnnotateOp[] = [
      { tool: 'crop', color: ANNOTATE_COLOR, width: 3, crop: { x: 10, y: 10, width: 100, height: 60 } },
      penOp,
      { tool: 'crop', color: ANNOTATE_COLOR, width: 3, crop: { x: 20, y: 5, width: 50, height: 40 } },
      { tool: 'rect', color: ANNOTATE_COLOR, width: 3, x0: 0, y0: 0, x1: 5, y1: 5 },
    ]
    expect(cropRectFromOps(ops, full)).toEqual({ x: 20, y: 5, width: 50, height: 40 })
  })

  it('撤销掉最后的裁剪后回到上一次裁剪区域', () => {
    const first = { x: 10, y: 10, width: 100, height: 60 }
    const ops: AnnotateOp[] = [
      { tool: 'crop', color: ANNOTATE_COLOR, width: 3, crop: first },
      { tool: 'crop', color: ANNOTATE_COLOR, width: 3, crop: { x: 20, y: 5, width: 50, height: 40 } },
    ]
    expect(cropRectFromOps(ops.slice(0, -1), full)).toEqual(first)
    expect(cropRectFromOps([], full)).toEqual(full)
  })
})

describe('annotateLineWidth / annotateBrushRadius', () => {
  it('1:1 显示时保持基准线宽，不放大', () => {
    expect(annotateLineWidth(400, 400)).toBe(ANNOTATE_LINE_WIDTH)
    expect(annotateLineWidth(400, 600)).toBe(ANNOTATE_LINE_WIDTH)
  })

  it('长图被缩小显示时按比例放大位图线宽（手机长截图 3 倍缩放）', () => {
    // 1080 宽的截图在手机上按 360 CSS px 显示：屏幕视觉线宽仍为 4px
    expect(annotateLineWidth(1080, 360)).toBe(ANNOTATE_LINE_WIDTH * 3)
  })

  it('马赛克半径同样随显示缩放放大', () => {
    expect(annotateBrushRadius(1080, 360)).toBe(30)
    expect(annotateBrushRadius(1080, 1080)).toBe(10)
  })

  it('尺寸无效时退回基准值', () => {
    expect(annotateLineWidth(0, 360)).toBe(ANNOTATE_LINE_WIDTH)
    expect(annotateLineWidth(1080, 0)).toBe(ANNOTATE_LINE_WIDTH)
    expect(annotateBrushRadius(0, 0)).toBe(10)
  })
})

describe('adjustCropDraft', () => {
  const bounds = { width: 100, height: 80 }
  const start = { x: 10, y: 10, width: 40, height: 30 }

  it('move 平移并夹在画布内', () => {
    expect(adjustCropDraft(start, 'move', 20, 10, bounds)).toEqual({ x: 30, y: 20, width: 40, height: 30 })
    expect(adjustCropDraft(start, 'move', 1000, -1000, bounds)).toEqual({ x: 60, y: 0, width: 40, height: 30 })
    expect(adjustCropDraft(start, 'move', -1000, 1000, bounds)).toEqual({ x: 0, y: 50, width: 40, height: 30 })
  })

  it('角手柄同时调整两条边', () => {
    expect(adjustCropDraft(start, 'se', 20, 10, bounds)).toEqual({ x: 10, y: 10, width: 60, height: 40 })
    expect(adjustCropDraft(start, 'nw', 5, 5, bounds)).toEqual({ x: 15, y: 15, width: 35, height: 25 })
    expect(adjustCropDraft(start, 'ne', 5, 5, bounds)).toEqual({ x: 10, y: 15, width: 45, height: 25 })
    expect(adjustCropDraft(start, 'sw', 5, 5, bounds)).toEqual({ x: 15, y: 10, width: 35, height: 35 })
  })

  it('边手柄只调整对应方向', () => {
    expect(adjustCropDraft(start, 'e', 20, 999, bounds)).toEqual({ x: 10, y: 10, width: 60, height: 30 })
    expect(adjustCropDraft(start, 's', 999, 20, bounds)).toEqual({ x: 10, y: 10, width: 40, height: 50 })
    expect(adjustCropDraft(start, 'w', 5, 999, bounds)).toEqual({ x: 15, y: 10, width: 35, height: 30 })
    expect(adjustCropDraft(start, 'n', 999, 5, bounds)).toEqual({ x: 10, y: 15, width: 40, height: 25 })
  })

  it('缩到最小时停住，不越过对边（不翻转）', () => {
    expect(adjustCropDraft(start, 'e', -1000, 0, bounds)).toEqual({ x: 10, y: 10, width: 8, height: 30 })
    expect(adjustCropDraft(start, 'w', 1000, 0, bounds)).toEqual({ x: 42, y: 10, width: 8, height: 30 })
    expect(adjustCropDraft(start, 's', 0, -1000, bounds)).toEqual({ x: 10, y: 10, width: 40, height: 8 })
    expect(adjustCropDraft(start, 'n', 0, 1000, bounds)).toEqual({ x: 10, y: 32, width: 40, height: 8 })
    expect(adjustCropDraft(start, 'nw', 1000, 1000, bounds)).toEqual({ x: 42, y: 32, width: 8, height: 8 })
  })

  it('放大不超过画布边界', () => {
    expect(adjustCropDraft(start, 'se', 1000, 1000, bounds)).toEqual({ x: 10, y: 10, width: 90, height: 70 })
    expect(adjustCropDraft(start, 'nw', -1000, -1000, bounds)).toEqual({ x: 0, y: 0, width: 50, height: 40 })
  })

  it('小图 bounds 小于默认最小尺寸时以画布为下限', () => {
    expect(adjustCropDraft({ x: 0, y: 0, width: 5, height: 4 }, 'e', -100, 0, { width: 5, height: 4 }))
      .toEqual({ x: 0, y: 0, width: 5, height: 4 })
  })
})
