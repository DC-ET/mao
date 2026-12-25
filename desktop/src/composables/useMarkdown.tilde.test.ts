// 删除线定界回归：marked 的 GFM 默认规则允许成对的单个 `~` 也作删除线，
// 数值区间（`1~100000 与 1.5~2`）的两个 `~` 会被配对，把中间整段划掉。
// 覆写 del tokenizer 后只认双波浪线 `~~…~~`，单 `~` 按普通文本输出。
import { describe, expect, it, vi } from 'vitest'

vi.mock('../utils/monaco-colorize', () => ({
  colorizeCode: async (text: string) => `<code>${text}</code>`,
}))

const { createMarked } = await import('./useMarkdown')

async function parse(text: string): Promise<string> {
  return String(await createMarked(false).parse(text)).trim()
}

describe('useMarkdown single-tilde strikethrough (marked layer)', () => {
  it('成对的单个 ~ 不再触发删除线（数值区间保持原文）', async () => {
    const html = await parse('默认值仍走 1~100000 与串行下游≤上游校验，约 1.5~2 人日')
    expect(html).not.toContain('<del')
    expect(html).toContain('1~100000')
    expect(html).toContain('1.5~2')
  })

  it('双波浪线 `~~` 删除线仍正常渲染', async () => {
    expect(await parse('~~已废弃~~ 保留')).toContain('<del>已废弃</del>')
  })

  it('同一段里 `~~` 删除线与单 `~` 区间互不干扰', async () => {
    const html = await parse('~~旧口径~~ 不适用于 1~100000 与 1.5~2')
    expect(html).toContain('<del>旧口径</del>')
    expect((html.match(/<del>/g) ?? []).length).toBe(1)
    expect(html).toContain('1~100000')
    expect(html).toContain('1.5~2')
  })

  it('代码里的 `~` / `~~` 不受影响', async () => {
    expect(await parse('`1~100000`')).toContain('<code>1~100000</code>')
    const fenced = await parse('```\n~~x~~ 1~2\n```')
    expect(fenced).toContain('~~x~~ 1~2')
    expect(fenced).not.toContain('<del')
  })

  it('表格 / 列表里的单 ~ 区间不被划掉', async () => {
    const table = await parse('| 项 | 范围 |\n| --- | --- |\n| rps | 1~100000 |')
    expect(table).toContain('1~100000')
    expect(table).not.toContain('<del')
    const list = await parse('- 范围 1~100000 与 1.5~2 人日')
    expect(list).toContain('1~100000 与 1.5~2')
    expect(list).not.toContain('<del')
  })
})
