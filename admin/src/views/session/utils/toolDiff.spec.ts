import { describe, expect, it } from 'vitest'
import { buildEditDiff, type DiffBlock } from './toolDiff'

function flatten(blocks: DiffBlock[]): Array<[string, string | number]> {
  return blocks.flatMap(block => block.kind === 'gap'
    ? [['gap', block.count] as [string, number]]
    : block.lines.map(line => [line.type, line.text] as [string, string]))
}

describe('buildEditDiff', () => {
  it('支持纯新增、纯删除和无变化', () => {
    expect(buildEditDiff('', 'a\nb')).toMatchObject({ added: 2, deleted: 0 })
    expect(flatten(buildEditDiff('', 'a\nb').blocks)).toEqual([['add', 'a'], ['add', 'b']])
    expect(flatten(buildEditDiff('a\nb', '').blocks)).toEqual([['del', 'a'], ['del', 'b']])
    expect(buildEditDiff('a\nb', 'a\nb').blocks).toEqual([])
  })

  it('变化行保留三行上下文，并可按 LCS 对齐重复行', () => {
    const diff = buildEditDiff('a\nb\nc\nd\ne\nf\ng', 'a\nb\nc\nD\ne\nf\ng')
    expect(flatten(diff.blocks)).toEqual([
      ['context', 'a'], ['context', 'b'], ['context', 'c'],
      ['del', 'd'], ['add', 'D'],
      ['context', 'e'], ['context', 'f'], ['context', 'g'],
    ])
    expect(diff).toMatchObject({ added: 1, deleted: 1 })
  })

  it('相距较远的变化拆为多个 hunk，中间折叠为 gap', () => {
    const oldLines = Array.from({ length: 20 }, (_, index) => `l${index}`)
    const newLines = [...oldLines]
    newLines[2] = 'X2'
    newLines[17] = 'X17'
    const flat = flatten(buildEditDiff(oldLines.join('\n'), newLines.join('\n')).blocks)
    expect(flat[7]).toEqual(['gap', 8])
    expect(flat.slice(8)).toEqual([
      ['context', 'l14'], ['context', 'l15'], ['context', 'l16'],
      ['del', 'l17'], ['add', 'X17'], ['context', 'l18'], ['context', 'l19'],
    ])
  })

  it('兼容 CRLF 和末尾换行，不产生幽灵空行', () => {
    expect(flatten(buildEditDiff('a\r\nb\r\nc', 'a\r\nB\r\nc').blocks)).toEqual([
      ['context', 'a'], ['del', 'b'], ['add', 'B'], ['context', 'c'],
    ])
    expect(flatten(buildEditDiff('a\n', 'a\nb\n').blocks)).toEqual([['context', 'a'], ['add', 'b']])
  })

  it('超过 LCS cell 上限时退化为整段替换', () => {
    const oldText = Array.from({ length: 1500 }, (_, index) => `o${index}`).join('\n')
    const newText = Array.from({ length: 1400 }, (_, index) => `n${index}`).join('\n')
    const diff = buildEditDiff(oldText, newText)
    expect(diff).toMatchObject({ added: 1400, deleted: 1500 })
    expect(diff.blocks).toHaveLength(1)
    expect(flatten(diff.blocks).some(([type]) => type === 'context')).toBe(false)
  })
})
