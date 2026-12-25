import { describe, expect, it } from 'vitest'
import { renderMarkdown } from './useMarkdown'

describe('admin markdown math rendering', () => {
  it('renders real inline formulas with KaTeX', () => {
    const html = renderMarkdown('公式 $x^2 + y^2 = z^2$')
    expect(html).toContain('katex')
    expect(html).toContain('annotation')
  })

  it('does not treat a pure price as a formula', () => {
    const html = renderMarkdown('价格 $2$')
    expect(html).not.toContain('katex')
    expect(html).toContain('$2$')
  })
})

describe('admin markdown strikethrough (single tilde)', () => {
  it('成对的单个 ~ 不再触发删除线（数值区间保持原文）', () => {
    const html = renderMarkdown('默认值仍走 1~100000 与串行下游≤上游校验，约 1.5~2 人日')
    expect(html).not.toContain('<del')
    expect(html).toContain('1~100000')
    expect(html).toContain('1.5~2')
  })

  it('双波浪线 ~~ 删除线仍正常渲染', () => {
    expect(renderMarkdown('~~已废弃~~ 保留')).toContain('<del>已废弃</del>')
  })
})
