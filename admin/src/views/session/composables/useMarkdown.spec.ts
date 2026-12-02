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
