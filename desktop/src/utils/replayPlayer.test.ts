import { describe, expect, it } from 'vitest'
import { replayAdvanceIndex, replayBars, replayClock, replayIndexForRatio, replayPlayheadPct, replaySeekForRatio, replayTimeLabel } from './replayPlayer'

function framesOf(...ts: number[]) {
  return ts.map((ts, i) => ({ seq: i + 1, ts, pageUrl: 'https://e.com/a', width: 640, height: 480, bytes: 1, file: `f${i + 1}.jpg` }))
}

describe('replayBars（时间轴密度带几何）', () => {
  it('均匀间隔 → x 线性分布、不透明度恒 1', () => {
    const bars = replayBars(framesOf(0, 1000, 2000, 3000))
    expect(bars).toHaveLength(4)
    expect(bars[0].x).toBe(0)
    expect(bars[3].opacity).toBe(1)
    expect(bars.every((b) => b.h === 26)).toBe(true)
  })

  it('静止长间隔 → 对数映射稀疏（不透明度低但不为 0）；密集段浓', () => {
    const bars = replayBars(framesOf(0, 1000, 60_000, 61_000))
    expect(bars[1].opacity).toBeLessThan(1) // 1s → 59s 静止
    expect(bars[2].opacity).toBe(1) // 密集
    expect(bars[1].opacity).toBeGreaterThanOrEqual(0.15)
    expect(bars[1].x).toBeGreaterThan(bars[0].x)
  })

  it('空帧 / 单帧安全', () => {
    expect(replayBars([])).toEqual([])
    expect(replayBars(framesOf(0))).toHaveLength(1)
  })

  it('像素桶聚合（审计问题 22）：同 4px 桶合并、不透明度取块内最大、桶数有上限', () => {
    // 18000 帧（30min@10fps）均匀铺满 996px：每桶 ~72 帧 → 桶数 ≤ 250 而非 18000
    const many = framesOf(...Array.from({ length: 1800 }, (_, i) => i * 1000))
    const bars = replayBars(many)
    expect(bars.length).toBeLessThanOrEqual(250)
    expect(bars.length).toBeGreaterThan(100)
    // x 递增（按桶起始帧位置）
    for (let i = 1; i < bars.length; i++) expect(bars[i].x).toBeGreaterThan(bars[i - 1].x)
    // 同桶合并取最大不透明度：密集段（gap=1000 → opacity 1）不会被子帧稀释
    expect(bars.every((b) => b.opacity === 1)).toBe(true)
  })

  it('桶聚合保留稀疏缝隙信号：缝隙起点帧所在桶明显更透明', () => {
    // 0/1s 两帧 + 60/61s 两帧：缝隙（1s→60s）的信号挂在 ts=1000 帧所在桶——
    // 该桶只有它自己（x≈16px），不与密集帧同桶，低不透明度得以保留
    const frames = framesOf(0, 1000, 60_000, 61_000)
    const bars = replayBars(frames)
    expect(bars.length).toBe(4) // 4 帧各落一个 4px 桶（时间跨度大）
    expect(bars[0].opacity).toBe(1) // 0→1s 密集
    expect(bars[1].opacity).toBeLessThan(0.6) // 1s→60s 长静止
    expect(bars[1].opacity).toBeGreaterThanOrEqual(0.15)
    expect(bars[2].opacity).toBe(1) // 60→61s 密集
  })
})

describe('replayIndexForRatio（点击/拖拽定位）', () => {
  const frames = framesOf(0, 10_000, 20_000)
  it('比例 0 / 1 钳制到两端帧', () => {
    expect(replayIndexForRatio(frames, 0)).toBe(0)
    expect(replayIndexForRatio(frames, 1)).toBe(2)
    expect(replayIndexForRatio(frames, -5)).toBe(0)
  })
  it('命中 ts <= 目标时间的最后一帧', () => {
    expect(replayIndexForRatio(frames, 0.6)).toBe(1) // 12000ms → 帧 2 (ts 10000)
    expect(replayIndexForRatio(frames, 0.45)).toBe(0) // 9000ms → 帧 1（帧 2 ts 10000 > 9000）
    expect(replayIndexForRatio(frames, 0.4)).toBe(0)
  })
  it('空帧返回 -1', () => {
    expect(replayIndexForRatio([], 0.5)).toBe(-1)
  })
})

describe('replaySeekForRatio（时间轴点击落点：帧索引 + 点击点时间）', () => {
  // 静止段场景：0s / 10s / 70s 三帧，10s→70s 之间无帧
  const frames = framesOf(0, 10_000, 70_000)
  it('画面命中 ts <= 目标时间的最后一帧，播放头停在点击时间', () => {
    // 点击 40s 处（40/70 ≈ 0.571）：画面是 10s 帧，播放头在 40s（不被回吸到 10s）
    const target = replaySeekForRatio(frames, 40_000 / 70_000)
    expect(target.idx).toBe(1)
    expect(Math.round(target.playheadTs)).toBe(40_000)
  })
  it('点击恰在帧时间上时两者一致', () => {
    const target = replaySeekForRatio(frames, 10_000 / 70_000)
    expect(target.idx).toBe(1)
    expect(target.playheadTs).toBe(10_000)
  })
  it('两端钳制：0 对齐首帧、1 对齐末帧时间', () => {
    expect(replaySeekForRatio(frames, 0)).toEqual({ idx: 0, playheadTs: 0 })
    expect(replaySeekForRatio(frames, 1)).toEqual({ idx: 2, playheadTs: 70_000 })
    expect(replaySeekForRatio(frames, -5).idx).toBe(0)
  })
  it('空帧返回 -1', () => {
    expect(replaySeekForRatio([], 0.5).idx).toBe(-1)
  })
})

describe('replayAdvanceIndex（播放头单调推进）', () => {
  const frames = framesOf(0, 1000, 2000, 3000)
  it('推进到 ts <= playhead 的最后一帧', () => {
    expect(replayAdvanceIndex(frames, 0, 1500)).toBe(1)
    expect(replayAdvanceIndex(frames, 1, 2500)).toBe(2)
    expect(replayAdvanceIndex(frames, 0, 999)).toBe(0)
  })
  it('fromIdx 越界钳制；不回退', () => {
    expect(replayAdvanceIndex(frames, 99, 0)).toBe(3)
    expect(replayAdvanceIndex(frames, 2, 500)).toBe(2)
  })
  it('空帧返回 -1', () => {
    expect(replayAdvanceIndex([], 0, 1000)).toBe(-1)
  })
})

describe('replayClock', () => {
  it('mm:ss 格式，负值钳 0', () => {
    expect(replayClock(0)).toBe('00:00')
    expect(replayClock(65_000)).toBe('01:05')
    expect(replayClock(-5)).toBe('00:00')
  })
})

describe('replayPlayheadPct / replayTimeLabel（静止段按播放头时间连续前进）', () => {
  const frames = framesOf(1_000, 11_000, 71_000)
  it('落在帧上时与该帧时间对齐', () => {
    expect(replayPlayheadPct(frames, 11_000)).toBeCloseTo(99.6 * (10_000 / 70_000))
    expect(replayTimeLabel(frames, 11_000)).toBe('00:10 / 01:10')
  })
  it('落在两帧之间时按时间插值，不钉在上一帧', () => {
    expect(replayPlayheadPct(frames, 41_000)).toBeCloseTo(99.6 * (40_000 / 70_000))
    expect(replayTimeLabel(frames, 41_000)).toBe('00:40 / 01:10')
    expect(replayTimeLabel(frames, 11_000)).not.toBe(replayTimeLabel(frames, 41_000))
  })
  it('越界钳到首尾；空帧无可显示位置', () => {
    expect(replayPlayheadPct(frames, 0)).toBe(0)
    expect(replayTimeLabel(frames, 0)).toBe('00:00 / 01:10')
    expect(replayPlayheadPct(frames, 999_000)).toBe(99.6)
    expect(replayTimeLabel(frames, 999_000)).toBe('01:10 / 01:10')
    expect(replayPlayheadPct([], 0)).toBe(-1)
    expect(replayTimeLabel([], 0)).toBe('00:00 / 00:00')
  })
})
