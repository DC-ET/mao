import { describe, it, expect } from 'vitest'
import {
  ACCENT_PRESETS,
  FONT_SCALE_OPTIONS,
  normalizeAccent,
  normalizeFontScale
} from './appearance'

describe('外观 registry', () => {
  it('ACCENT_PRESETS 共 5 款，id 唯一且含默认 blue，每项有 label/swatch', () => {
    expect(ACCENT_PRESETS.length).toBe(5)
    const ids = ACCENT_PRESETS.map((p) => p.id)
    expect(new Set(ids).size).toBe(5)
    expect(ids).toContain('blue')
    for (const p of ACCENT_PRESETS) {
      expect(p.label.length).toBeGreaterThan(0)
      expect(p.swatch.startsWith('#')).toBe(true)
    }
  })

  it('FONT_SCALE_OPTIONS 共 3 档（小/标准/大），含默认 std', () => {
    expect(FONT_SCALE_OPTIONS.length).toBe(3)
    const ids = FONT_SCALE_OPTIONS.map((o) => o.id)
    expect(ids).toEqual(expect.arrayContaining(['small', 'std', 'large']))
    for (const o of FONT_SCALE_OPTIONS) {
      expect(o.label.length).toBeGreaterThan(0)
    }
  })
})

describe('normalize 归一化（默认档/非法值 → null）', () => {
  it('normalizeAccent：blue/null/undefined/非法值 → null，非默认合法 id 原样返回', () => {
    expect(normalizeAccent('blue')).toBeNull()
    expect(normalizeAccent(null)).toBeNull()
    expect(normalizeAccent(undefined)).toBeNull()
    expect(normalizeAccent('red')).toBeNull()
    expect(normalizeAccent('')).toBeNull()
    expect(normalizeAccent('Blue')).toBeNull()
    expect(normalizeAccent('violet')).toBe('violet')
    expect(normalizeAccent('green')).toBe('green')
    expect(normalizeAccent('orange')).toBe('orange')
    expect(normalizeAccent('graphite')).toBe('graphite')
  })

  it('normalizeFontScale：std/null/undefined/非法值 → null，非默认合法档原样返回', () => {
    expect(normalizeFontScale('std')).toBeNull()
    expect(normalizeFontScale(null)).toBeNull()
    expect(normalizeFontScale(undefined)).toBeNull()
    expect(normalizeFontScale('medium')).toBeNull()
    expect(normalizeFontScale('')).toBeNull()
    expect(normalizeFontScale('small')).toBe('small')
    expect(normalizeFontScale('large')).toBe('large')
  })
})
