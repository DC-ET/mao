import { describe, expect, it } from 'vitest'
import {
  fileReferenceDisplay,
  fileReferenceLabel,
  truncateFileNameMiddle,
} from './file-range-label'

describe('truncateFileNameMiddle', () => {
  it('不超过上限的原样返回', () => {
    expect(truncateFileNameMiddle('a.md', 32)).toBe('a.md')
    expect(truncateFileNameMiddle('2026-12-29-release-tech-spec.md', 36)).toBe('2026-12-29-release-tech-spec.md')
  })

  it('超长文件名中间省略并保留扩展名', () => {
    const name = '2026-12-29-recovery-dispatch-release-tech-spec.md'
    const out = truncateFileNameMiddle(name, 28)
    expect(out).toContain('…')
    expect(out.startsWith('2026-12-2')).toBe(true)
    expect(out.endsWith('.md')).toBe(true)
    expect(Array.from(out).length).toBeLessThanOrEqual(28)
    // 头尾都保留：扩展名前的尾部字符来自原文件名
    expect(name.startsWith(out.split('…')[0])).toBe(true)
    expect(name.slice(0, -3).endsWith(out.split('…')[1].slice(0, -3))).toBe(true)
  })

  it('没有扩展名或隐藏文件整体中间省略', () => {
    const noExt = truncateFileNameMiddle('a'.repeat(20) + 'b'.repeat(20), 12)
    expect(noExt).toBe('aaaaaa…bbbbb')
    const hidden = truncateFileNameMiddle('.' + 'x'.repeat(40), 12)
    expect(hidden).toContain('…')
    expect(hidden.startsWith('.')).toBe(true)
    expect(hidden.endsWith('x')).toBe(true)
    expect(Array.from(hidden).length).toBeLessThanOrEqual(12)
  })

  it('扩展名过长时放弃保留扩展名，不撑破上限', () => {
    const out = truncateFileNameMiddle('short-name.verylongextension', 12)
    expect(out).toContain('…')
    expect(Array.from(out).length).toBe(12)
  })

  it('按码点计数，不把 emoji 截成半个代理对', () => {
    const name = '😀'.repeat(20) + '.md'
    const out = truncateFileNameMiddle(name, 12)
    expect(out).not.toContain('\uFFFD')
    expect(out.endsWith('.md')).toBe(true)
    expect(Array.from(out).every((ch) => ch === '😀' || ch === '…' || ch === '.' || ch === 'm' || ch === 'd')).toBe(true)
  })
})

describe('fileReferenceDisplay', () => {
  it('行号与过期提示放进后缀，文件名单独省略', () => {
    const display = fileReferenceDisplay({
      filePath: 'dir/2026-12-29-recovery-dispatch-release-tech-spec.md',
      lineStart: 3,
      lineEnd: 4,
      stale: '1',
    }, 20)
    expect(display.meta).toBe(':3-4 · 内容可能已变化')
    expect(display.name).toContain('…')
    expect(display.name.endsWith('.md')).toBe(true)
  })

  it('没有行号时后缀为空串（与 fileReferenceLabel 口径一致）', () => {
    expect(fileReferenceDisplay({ filePath: 'dir/a.md', stale: '1' })).toEqual({ name: 'a.md', meta: '' })
  })

  it('单行区间不重复行号', () => {
    expect(fileReferenceDisplay({ filePath: 'a.py', lineStart: 8, lineEnd: 8 }).meta).toBe(':8')
  })

  it('fileReferenceLabel 保持原口径不省略', () => {
    const name = '2026-12-29-recovery-dispatch-release-tech-spec.md'
    expect(fileReferenceLabel({ filePath: `dir/${name}`, lineStart: 1, lineEnd: 2 })).toBe(`${name}:1-2`)
  })
})
