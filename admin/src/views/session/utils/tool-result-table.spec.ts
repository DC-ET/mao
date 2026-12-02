import { describe, expect, it } from 'vitest'
import { toCsv, tryParseTable } from './tool-result-table'

describe('tryParseTable', () => {
  it('扁平标量列表按首次出现顺序合并键，缺失值填空串', () => {
    expect(tryParseTable(JSON.stringify([
      { name: 'a', count: 1 },
      { name: 'b', done: true, note: null },
    ]))).toEqual([
      ['name', 'count', 'done', 'note'],
      ['a', '1', '', ''],
      ['b', '', 'true', 'null'],
    ])
  })

  it('支持唯一数组字段的包裹对象，忽略标量兄弟字段', () => {
    expect(tryParseTable(JSON.stringify({ total: 1, records: [{ id: 7, label: 'x' }] })))
      .toEqual([['id', 'label'], ['7', 'x']])
  })

  it('仅放行已登记的 tasks + signal_watchers 并列数组', () => {
    expect(tryParseTable(JSON.stringify({
      tasks: [{ id: 1 }],
      signal_watchers: [{ id: 9 }],
      total: 1,
    }))).toEqual([['id'], ['1']])
    expect(tryParseTable(JSON.stringify({ items: [{ id: 1 }], results: [{ id: 2 }] }))).toBeNull()
  })

  it('拒绝嵌套值、标量元素、空列表和歧义形态', () => {
    expect(tryParseTable('[{"ok":1},{"nested":{"x":2}}]')).toBeNull()
    expect(tryParseTable('[{"ok":1},{"list":[2]}]')).toBeNull()
    expect(tryParseTable('[1,2]')).toBeNull()
    expect(tryParseTable('[]')).toBeNull()
    expect(tryParseTable('{"records":[],"total":0}')).toBeNull()
    expect(tryParseTable('{"records":[{"id":1}],"page":{"no":1}}')).toBeNull()
    expect(tryParseTable('[{}]')).toBeNull()
  })

  it('拒绝非法 JSON、纯文本和超规模结果', () => {
    expect(tryParseTable('[{broken]')).toBeNull()
    expect(tryParseTable('total 3\nok')).toBeNull()
    expect(tryParseTable(JSON.stringify(Array.from({ length: 201 }, () => ({ id: 1 }))))).toBeNull()
    expect(tryParseTable(JSON.stringify([{ a: 'x'.repeat(1_000_001) }]))).toBeNull()
  })

  it('恰好 200 数据行和 30 列时通过', () => {
    const rows = tryParseTable(JSON.stringify(Array.from({ length: 200 }, () => ({ id: 1 }))))
    expect(rows).toHaveLength(201)
    const keys = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`c${index}`, index]))
    expect(tryParseTable(JSON.stringify([keys]))?.[0]).toHaveLength(30)
  })
})

describe('toCsv', () => {
  it('按 RFC 4180 转义逗号、引号与换行', () => {
    expect(toCsv([['a,b', 'he said "hi"', 'line1\nline2']]))
      .toBe('"a,b","he said ""hi""","line1\nline2"')
    expect(toCsv([])).toBe('')
  })
})
