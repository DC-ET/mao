import { describe, expect, it } from 'vitest'
// vitest.config 未挂 @mao/contracts 别名（桌面单测只擦除 type import）；直接引源文件。
import { formatSignalChangeValue, formatSignalCheckDetail } from '../../../../shared/contracts/src/signal.ts'
import {
  collapseDiffLines,
  computeInlineDiffPair,
  computeSignalDiff,
  stripSignalTruncation,
  tryPrettySignalJson,
} from '../../../../shared/contracts/src/signal-diff.ts'

describe('formatSignalChangeValue', () => {
  it('JSON 字段模式带上 jsonPath', () => {
    expect(formatSignalChangeValue({
      compareMode: 'JSON_FIELD',
      oldText: '1',
      newText: '2',
      jsonPath: 'data.price',
    })).toBe('[字段 data.price] 旧值：1 → 新值：2')
  })

  it('状态码模式不套字段前缀', () => {
    expect(formatSignalChangeValue({
      compareMode: 'STATUS_CODE',
      oldText: '200',
      newText: '500',
    })).toBe('[HTTP 状态码] 200 → 500')
  })
})

describe('formatSignalCheckDetail', () => {
  it('触发失败在错误下换行附新旧值对', () => {
    expect(formatSignalCheckDetail({
      compareMode: 'JSON_FIELD',
      changed: 1,
      error: '预算不足',
      oldValueSnippet: '1',
      newValueSnippet: '2',
      jsonPath: 'data.price',
    })).toBe('预算不足\n[字段 data.price] 旧值：1 → 新值：2')
  })

  it('探针失败只展示错误', () => {
    expect(formatSignalCheckDetail({
      compareMode: 'HASH',
      changed: 0,
      error: '连接超时',
      oldValueSnippet: null,
      newValueSnippet: null,
    })).toBe('连接超时')
  })

  it('上线前历史行两列皆空时回落破折号', () => {
    expect(formatSignalCheckDetail({
      compareMode: 'HASH',
      changed: 1,
      error: null,
      oldValueSnippet: null,
      newValueSnippet: null,
    })).toBe('—')
  })

  it('未变行显示新值', () => {
    expect(formatSignalCheckDetail({
      compareMode: 'HASH',
      changed: 0,
      error: null,
      oldValueSnippet: 'same',
      newValueSnippet: 'same',
    })).toBe('same')
  })
})

describe('signal-diff', () => {
  it('剥离后端截断标记并保留 truncated 标识', () => {
    expect(stripSignalTruncation('abc…（已截断）')).toEqual({
      text: 'abc',
      truncated: true,
      isEmpty: false,
    })
    expect(stripSignalTruncation('plain\r\ntext')).toEqual({
      text: 'plain\ntext',
      truncated: false,
      isEmpty: false,
    })
    expect(stripSignalTruncation(null)).toEqual({
      text: '',
      truncated: false,
      isEmpty: true,
    })
  })

  it('仅当双端皆完整合法 JSON 时才双端美化，单侧截断不制造虚假 diff', () => {
    const prettyBoth = computeSignalDiff('{"a":1,"b":2}', '{"a":1,"b":3}')
    expect(prettyBoth.isPrettyJson).toBe(true)
    expect(prettyBoth.addedCount).toBe(1)
    expect(prettyBoth.removedCount).toBe(1)
    expect(prettyBoth.unchangedCount).toBeGreaterThanOrEqual(2)

    const halfTruncated = computeSignalDiff('{"a":1,"b":2}', '{"a":1,"b":3…（已截断）')
    expect(halfTruncated.isPrettyJson).toBe(false)
    expect(halfTruncated.newTruncated).toBe(true)
  })

  it('tryPrettySignalJson 遇到截断 JSON 原样返回', () => {
    expect(tryPrettySignalJson('{"a":1}', false)).toEqual({
      text: '{\n  "a": 1\n}',
      pretty: true,
    })
    expect(tryPrettySignalJson('{"a":1}', true)).toEqual({
      text: '{"a":1}',
      pretty: false,
    })
  })

  it('多行群消息追加场景精准标出新增行并生成简短摘要', () => {
    const oldVal = '2026-12-17 14:58|吴斌斌|jar\n2026-12-17 15:02|张峻峰|hdfs dfs -ls'
    const newVal = `${oldVal}\n2026-12-17 15:24|张峻峰|任务下线，不用迁移`
    const res = computeSignalDiff(oldVal, newVal)
    expect(res.unchangedCount).toBe(2)
    expect(res.addedCount).toBe(1)
    expect(res.removedCount).toBe(0)
    expect(res.summaryText).toBe('+ 2026-12-17 15:24|张峻峰|任务下线，不用迁移')
  })

  it('相邻删除/新增行生成精准的行内高亮分片', () => {
    const { oldSegments, newSegments } = computeInlineDiffPair(
      'price: 100 USD',
      'price: 125 USD',
    )
    expect(oldSegments).toEqual([
      { type: 'equal', text: 'price: 1' },
      { type: 'del', text: '00' },
      { type: 'equal', text: ' USD' },
    ])
    expect(newSegments).toEqual([
      { type: 'equal', text: 'price: 1' },
      { type: 'add', text: '25' },
      { type: 'equal', text: ' USD' },
    ])
  })

  it('短单行值识别为紧凑对比态', () => {
    const res = computeSignalDiff('200', '500')
    expect(res.isCompactValue).toBe(true)
    expect(res.summaryText).toBe('200 → 500')
  })

  it('连续未变行超过阈值时自动折叠并保留变更上下文', () => {
    const lines = [
      { type: 'equal' as const, oldLineNo: 1, newLineNo: 1, text: 'l1' },
      { type: 'equal' as const, oldLineNo: 2, newLineNo: 2, text: 'l2' },
      { type: 'equal' as const, oldLineNo: 3, newLineNo: 3, text: 'l3' },
      { type: 'equal' as const, oldLineNo: 4, newLineNo: 4, text: 'l4' },
      { type: 'equal' as const, oldLineNo: 5, newLineNo: 5, text: 'l5' },
      { type: 'add' as const, oldLineNo: null, newLineNo: 6, text: 'added' },
    ]
    const collapsed = collapseDiffLines(lines, 1)
    expect(collapsed.some((e) => e.kind === 'fold')).toBe(true)
    const fold = collapsed.find((e) => e.kind === 'fold')
    expect(fold && fold.kind === 'fold' ? fold.hiddenCount : 0).toBe(4)
  })
})
