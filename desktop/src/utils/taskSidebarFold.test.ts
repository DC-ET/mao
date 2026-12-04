import { describe, expect, it } from 'vitest'
import { composeStandardGroups } from './taskSidebarFold'

type Group = { key: string; sessions: { id: string }[] }

function group(key: string, pending = 0): Group {
  return { key, sessions: Array.from({ length: pending }, (_, i) => ({ id: `${key}-${i}` })) }
}

describe('composeStandardGroups', () => {
  it('可见组 ≥10 时折叠入口行插在第 10 行（0-based 9），过滤不改输入顺序', () => {
    const groups = Array.from({ length: 12 }, (_, i) => group(`g${i}`))
    const folded = new Set(['g0', 'g1'])
    const { visible, foldEntry } = composeStandardGroups(groups, folded)
    expect(visible.map((g) => g.key)).toEqual(['g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9', 'g10', 'g11'])
    expect(foldEntry).toEqual({ index: 9, count: 2, pendingCount: 0 })
    // 输入数组不被改写
    expect(groups.map((g) => g.key)).toEqual(Array.from({ length: 12 }, (_, i) => `g${i}`))
  })

  it('可见组不足 10 个时入口行放末尾', () => {
    const groups = [group('a'), group('b'), group('c')]
    const folded = new Set(['a'])
    const { visible, foldEntry } = composeStandardGroups(groups, folded)
    expect(visible.map((g) => g.key)).toEqual(['b', 'c'])
    expect(foldEntry).toEqual({ index: 2, count: 1, pendingCount: 0 })
  })

  it('无折叠组（n=0）时无入口行', () => {
    const { foldEntry } = composeStandardGroups([group('a')], new Set())
    expect(foldEntry).toBeNull()
  })

  it('死 key 不计入 n：折叠集合含已消失的分组时只统计现存组', () => {
    const groups = [group('a'), group('b')]
    const folded = new Set(['b', 'gone-1', 'gone-2'])
    const { visible, foldEntry } = composeStandardGroups(groups, folded)
    expect(visible.map((g) => g.key)).toEqual(['a'])
    expect(foldEntry).toEqual({ index: 1, count: 1, pendingCount: 0 })
  })

  it('pendingCount 由注入口径聚合：只统计折叠组内的待处理会话', () => {
    const groups = [group('a', 2), group('b', 3), group('c', 1)]
    const folded = new Set(['a', 'c'])
    const pendingOf = (g: Group) => g.sessions.length
    const { foldEntry } = composeStandardGroups(groups, folded, pendingOf)
    expect(foldEntry).toEqual({ index: 1, count: 2, pendingCount: 3 })
  })

  it('恰好 10 个可见组时仍在第 10 行（边界）', () => {
    // 11 组折叠 1 个 → 10 个可见：index 仍取 9（1-based 第 10 行）
    const groups = Array.from({ length: 11 }, (_, i) => group(`g${i}`))
    const folded = new Set(['g0'])
    const { visible, foldEntry } = composeStandardGroups(groups, folded)
    expect(visible.length).toBe(10)
    expect(foldEntry).toEqual({ index: 9, count: 1, pendingCount: 0 })
  })
})
