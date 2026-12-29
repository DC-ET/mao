// 中文加粗定界兼容回归：CommonMark 的右定界规则要求闭合 `**` 前非空白，且「前面非标点或后面是
// 空白/标点」。中文里 `**保伦股份（沪市主板） **申购`（闭合符前多一个空格）与
// `**保伦股份（沪市主板）**申购`（闭合符前是全角 `）`、后面紧跟汉字）默认都不渲染，
// 兼容层只在标准规则失败时按 strong 收口，并且不改变标准写法与代码/转义内容。
import { describe, expect, it, vi } from 'vitest'

vi.mock('../utils/monaco-colorize', () => ({
  colorizeCode: async (text: string) => `<code>${text}</code>`,
}))

const { createMarked } = await import('./useMarkdown')

async function parse(text: string): Promise<string> {
  return String(await createMarked(false).parse(text)).trim()
}

describe('useMarkdown CJK bold delimiter compatibility (marked layer)', () => {
  it('截图原文两处加粗都能渲染（闭合符前有空格 + 全角括号收尾）', async () => {
    const html = await parse(
      '本周预告：明天 12月30日（周三） **保伦股份（沪市主板） **申购，12月31日（周四） **朗高科技（创业板） **申购，都跨元旦缴款，到时我会提醒你～',
    )
    expect(html).toContain('<strong>保伦股份（沪市主板） </strong>申购')
    expect(html).toContain('<strong>朗高科技（创业板） </strong>申购')
    expect(html).not.toContain('**')
  })

  it('闭合符前无空格、后面紧跟汉字也能渲染', async () => {
    const html = await parse('**保伦股份（沪市主板）**申购')
    expect(html).toContain('<strong>保伦股份（沪市主板）</strong>')
    expect(html).not.toContain('**')
  })

  it('闭合符前的空白不丢失', async () => {
    const html = await parse('**保伦股份（沪市主板） **申购')
    expect(html).toContain('<strong>保伦股份（沪市主板） </strong>申购')
  })

  it('下划线加粗 `__` 同样兼容', async () => {
    const html = await parse('__重点（必看）__次日')
    expect(html).toContain('<strong>重点（必看）</strong>次日')
    expect(html).not.toContain('__')
  })

  it('标准加粗写法保持原样', async () => {
    expect(await parse('**bold** text')).toContain('<strong>bold</strong> text')
    expect(await parse('明天**abc**申购')).toContain('明天<strong>abc</strong>申购')
    expect(await parse('**abc）**，申购')).toContain('<strong>abc）</strong>，申购')
  })

  it('代码与转义里的 `**` 不受影响', async () => {
    const inline = await parse('`**abc）**申`')
    expect(inline).toContain('<code>**abc）**申</code>')
    expect(inline).not.toContain('<strong')
    const fenced = await parse('```\n**abc）**申\n```')
    expect(fenced).toContain('**abc）**申')
    expect(fenced).not.toContain('<strong')
    const escaped = await parse('\\*\\*abc）\\*\\*申')
    expect(escaped).not.toContain('<strong')
  })

  it('不成对或开符后是空白时不误判加粗', async () => {
    const html = await parse('a ** b）**c')
    expect(html).not.toContain('<strong')
    const spacedOpen = await parse('** abc）**申')
    expect(spacedOpen).not.toContain('<strong')
    const unmatched = await parse('2**3')
    expect(unmatched).not.toContain('<strong')
    expect(unmatched).toContain('2**3')
  })

  it('表格与列表里的中文加粗同样生效', async () => {
    const table = await parse('| 项 | 说明 |\n| --- | --- |\n| 新股 | **保伦股份（沪市主板）**申购 |')
    expect(table).toContain('<strong>保伦股份（沪市主板）</strong>')
    const list = await parse('- **重点（必看）**次日缴款')
    expect(list).toContain('<strong>重点（必看）</strong>')
  })
})
