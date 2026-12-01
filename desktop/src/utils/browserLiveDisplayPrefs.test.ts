import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_DISPLAY_PREFS,
  FPS_OPTIONS,
  QUALITY_OPTIONS,
  effectiveQualityOf,
  loadDisplayPrefs,
  qualityControlOf,
  qualityLabel,
  saveDisplayPrefs,
} from './browserLiveDisplayPrefs'

/**
 * 直播画面显示偏好（常开协作方案 2026-11-28）：localStorage 读写、脏数据逐字段回退、
 * 双形态载荷构造（manualQuality 能力端 → {quality,fps}；旧 sidecar → legacy {level}）。
 * vitest 环境是 node——用可注入的 globalThis.localStorage 桩模拟。
 */

type Stored = { getItem: (k: string) => string | null; setItem: (k: string, v: string) => void }

function stubStorage(impl: Partial<Stored>): void {
  ;(globalThis as any).localStorage = impl
}
function clearStorage(): void {
  delete (globalThis as any).localStorage
}

afterEach(() => {
  clearStorage()
  vi.restoreAllMocks()
})

describe('browserLiveDisplayPrefs（常开协作方案 2026-11-28）', () => {
  it('无 storage / 禁用 storage：返回默认（标清 + 8fps），不抛错', () => {
    clearStorage()
    expect(loadDisplayPrefs()).toEqual(DEFAULT_DISPLAY_PREFS)

    stubStorage({ getItem: () => { throw new Error('disabled') }, setItem: () => { throw new Error('disabled') } })
    expect(loadDisplayPrefs()).toEqual(DEFAULT_DISPLAY_PREFS)
    expect(() => saveDisplayPrefs({ quality: 0, fps: 12 })).not.toThrow()
  })

  it('合法持久化值读回；脏 JSON / 越界字段逐字段回退默认', () => {
    stubStorage({ getItem: () => JSON.stringify({ quality: 3, fps: 12 }), setItem: () => {} })
    expect(loadDisplayPrefs()).toEqual({ quality: 3, fps: 12 })

    for (const bad of ['not-json', 'null', '42', '{"quality":4,"fps":8}', '{"quality":1,"fps":6}', '{"quality":"1","fps":8}', '{}']) {
      stubStorage({ getItem: () => bad, setItem: () => {} })
      const prefs = loadDisplayPrefs()
      expect(prefs.quality).toBeGreaterThanOrEqual(0)
      expect(prefs.quality).toBeLessThanOrEqual(3)
      expect([4, 8, 12]).toContain(prefs.fps)
    }
    // 部分合法：合法字段保留、非法字段回退
    stubStorage({ getItem: () => JSON.stringify({ quality: 2, fps: 99 }), setItem: () => {} })
    expect(loadDisplayPrefs()).toEqual({ quality: 2, fps: DEFAULT_DISPLAY_PREFS.fps })
  })

  it('saveDisplayPrefs 落盘后 load 读回一致', () => {
    const storeMap = new Map<string, string>()
    stubStorage({
      getItem: (k) => storeMap.get(k) ?? null,
      setItem: (k, v) => { storeMap.set(k, v) },
    })
    saveDisplayPrefs({ quality: 3, fps: 12 })
    expect(loadDisplayPrefs()).toEqual({ quality: 3, fps: 12 })
    expect(storeMap.get('mao.browserLive.display')).toBe(JSON.stringify({ quality: 3, fps: 12 }))
  })

  it('qualityControlOf：manualQuality 只决定载荷形态，legacy 通道保留超清档位', () => {
    expect(qualityControlOf({ quality: 1, fps: 8 }, true)).toEqual({ quality: 1, fps: 8 })
    expect(qualityControlOf({ quality: 2, fps: 4 }, false)).toEqual({ level: 2 })
    expect(qualityControlOf(DEFAULT_DISPLAY_PREFS, false)).toEqual({ level: 1 })
    expect(qualityControlOf({ quality: 3, fps: 12 }, true)).toEqual({ quality: 3, fps: 12 })
    expect(qualityControlOf({ quality: 3, fps: 12 }, false)).toEqual({ level: 3 })
  })

  it('旧采集端将超清偏好显示为高清，新采集端保留超清', () => {
    expect(effectiveQualityOf({ quality: 3, fps: 8 }, true)).toBe(3)
    expect(effectiveQualityOf({ quality: 3, fps: 8 }, false)).toBe(0)
    expect(effectiveQualityOf({ quality: 1, fps: 8 }, false)).toBe(1)
  })

  it('档位选项与标签：低→高排序、与 contracts 词表一致', () => {
    expect(QUALITY_OPTIONS.map((o) => o.value)).toEqual([2, 1, 0, 3])
    expect(FPS_OPTIONS.map((o) => o.value)).toEqual([4, 8, 12])
    expect(qualityLabel(0)).toBe('高清')
    expect(qualityLabel(1)).toBe('标清')
    expect(qualityLabel(2)).toBe('流畅')
    expect(qualityLabel(3)).toBe('超清')
  })
})
