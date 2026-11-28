import type { ReplayFrameMeta } from '@mao/contracts'

/**
 * 回放播放器纯函数（V202，技术方案 §5.2）：时间轴密度带几何、点击/拖拽定位、
 * 播放头推进。抽离出组件便于单测（tick 推进 / seek 钳制 / bars 几何）。
 */

const TIMELINE_VIEW_WIDTH = 996

/** 时间轴密度带：每帧一根竖条，活跃段浓（间隔短 → 不透明度高）、静止段稀（对数映射）。 */
export function replayBars(frames: ReplayFrameMeta[]): Array<{ seq: number; x: number; h: number; opacity: number }> {
  if (frames.length === 0) return []
  const t0 = frames[0].ts
  const span = Math.max(1, frames[frames.length - 1].ts - t0)
  // 像素桶聚合（审计 2026-11-28 问题 22）：bar 宽 3px，逐帧 1:1 映射在小时长场次
  // （30min@10fps ≈ 1.8 万帧）产生上万个 DOM 节点。按 4px 桶合并同桶帧（不透明度取
  // 块内最大，稀疏缝隙的视觉信号不丢失），初始渲染 O(桶数) 而非 O(帧数)，视觉无损
  const BUCKET_PX = 4
  const buckets = new Map<number, { seq: number; x: number; h: number; opacity: number }>()
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i]
    const gap = i + 1 < frames.length ? frames[i + 1].ts - frame.ts : span / Math.max(1, frames.length)
    const opacity = gap <= 1000 ? 1 : Math.max(0.15, 1 - Math.log10(gap / 1000) / 2)
    const x = Math.min(TIMELINE_VIEW_WIDTH - 4, ((frame.ts - t0) / span) * (TIMELINE_VIEW_WIDTH - 4))
    const bucket = Math.floor(x / BUCKET_PX)
    const existing = buckets.get(bucket)
    if (existing) {
      if (opacity > existing.opacity) existing.opacity = Number(opacity.toFixed(2))
    } else {
      buckets.set(bucket, { seq: frame.seq, x, h: 26, opacity: Number(opacity.toFixed(2)) })
    }
  }
  return [...buckets.values()].sort((a, b) => a.x - b.x)
}

/** 时间轴点击 / 拖拽（0..1 比例）→ 命中 ts <= 目标时间的最后一帧索引。 */
export function replayIndexForRatio(frames: ReplayFrameMeta[], ratio: number): number {
  if (frames.length === 0) return -1
  const clamped = Math.max(0, Math.min(1, ratio))
  const t0 = frames[0].ts
  const span = Math.max(1, frames[frames.length - 1].ts - t0)
  const targetTs = t0 + clamped * span
  let idx = 0
  while (idx + 1 < frames.length && frames[idx + 1].ts <= targetTs) idx += 1
  return idx
}

/** 播放头推进：从 fromIdx 起，返回 ts <= playheadTs 的最后一帧索引（不回退，单调前进）。 */
export function replayAdvanceIndex(frames: ReplayFrameMeta[], fromIdx: number, playheadTs: number): number {
  if (frames.length === 0) return -1
  let idx = Math.max(0, Math.min(fromIdx, frames.length - 1))
  while (idx + 1 < frames.length && frames[idx + 1].ts <= playheadTs) idx += 1
  return idx
}

/** 播放头秒表（mm:ss），基于首帧相对时间。 */
export function replayClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const mm = String(Math.floor(total / 60)).padStart(2, '0')
  const ss = String(total % 60).padStart(2, '0')
  return `${mm}:${ss}`
}
