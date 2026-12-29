import { describe, expect, it } from 'vitest'
import {
  TERMINAL_DEFAULT_RATIO,
  TERMINAL_MIN_HEIGHT,
  computeAvailableHeight,
  panelHeightFromRatio,
  parseStoredRatio,
  ratioFromPanelHeight,
} from './terminal-panel-layout'

describe('computeAvailableHeight', () => {
  it('扣掉顶栏、连接横幅与 8px 呼吸', () => {
    expect(computeAvailableHeight(820, 56, 0)).toBe(756)
    expect(computeAvailableHeight(820, 56, 28)).toBe(728)
  })

  it('不低于最小高度（小屏 / 键盘态极端情况）', () => {
    expect(computeAvailableHeight(120, 56, 0)).toBe(TERMINAL_MIN_HEIGHT)
    expect(computeAvailableHeight(50, 56, 0)).toBe(TERMINAL_MIN_HEIGHT)
  })

  it('结果取整', () => {
    expect(computeAvailableHeight(800.4, 56.2, 0)).toBe(736)
  })
})

describe('panelHeightFromRatio', () => {
  it('默认 50% 基于键盘收起时的基准高度换算', () => {
    // 基准 756（键盘收起），键盘弹起后 max 只剩 450，仍按 378 而不是 225
    expect(panelHeightFromRatio(756, TERMINAL_DEFAULT_RATIO, 450)).toBe(378)
  })

  it('超过当前最大高度时钳制到 max', () => {
    expect(panelHeightFromRatio(756, 0.8, 450)).toBe(450)
  })

  it('不超过最小高度', () => {
    expect(panelHeightFromRatio(756, 0.01, 756)).toBe(TERMINAL_MIN_HEIGHT)
  })
})

describe('ratioFromPanelHeight', () => {
  it('按基准高度换算比例', () => {
    expect(ratioFromPanelHeight(378, 756)).toBe(0.5)
    expect(ratioFromPanelHeight(450, 756)).toBeCloseTo(0.595, 3)
  })

  it('比例限制在 [0.1, 1]', () => {
    expect(ratioFromPanelHeight(2000, 756)).toBe(1)
    expect(ratioFromPanelHeight(10, 756)).toBe(0.1)
  })

  it('基准高度非法时回落默认比例', () => {
    expect(ratioFromPanelHeight(300, 0)).toBe(TERMINAL_DEFAULT_RATIO)
    expect(ratioFromPanelHeight(300, -10)).toBe(TERMINAL_DEFAULT_RATIO)
    expect(ratioFromPanelHeight(Number.NaN, 756)).toBe(TERMINAL_DEFAULT_RATIO)
  })
})

describe('parseStoredRatio', () => {
  it('合法比例原样返回', () => {
    expect(parseStoredRatio('0.5')).toBe(0.5)
    expect(parseStoredRatio('1')).toBe(1)
  })

  it('空值 / 非法值 / 历史像素值当作没存', () => {
    expect(parseStoredRatio(null)).toBeNull()
    expect(parseStoredRatio('')).toBeNull()
    expect(parseStoredRatio('abc')).toBeNull()
    expect(parseStoredRatio('0')).toBeNull()
    expect(parseStoredRatio('-0.2')).toBeNull()
    expect(parseStoredRatio('1.2')).toBeNull()
    expect(parseStoredRatio('225')).toBeNull()
  })

  it('过小比例钳到下限', () => {
    expect(parseStoredRatio('0.02')).toBe(0.1)
  })
})
