/**
 * @vitest-environment jsdom
 */
// 文件预览的 YAML front matter 处理：front matter 不属于 CommonMark/GFM，
// 不剥时 marked 会把开头的 `---` 解成 hr、把 `---` + 紧贴其上的元信息段落解成
// setext h2——整段元信息变成一坨连续大标题（团队经验文档实际踩到）。
// 这里锁定三件事：只剥真 front matter、剥完渲染成属性卡片、值必须转义。
import { describe, expect, it, vi } from 'vitest'

vi.mock('../utils/monaco-colorize', () => ({
  colorizeCode: async (text: string) => `<code>${text}</code>`,
}))

const { renderMarkdown, splitFrontmatter } = await import('./useMarkdown')

const SAMPLE = [
  '---',
  'title: 脚本探针哨兵监控本机磁盘水位的要点',
  'keywords: 信号哨兵, signal-watcher',
  'summary: 用哨兵定时探测「本机剩余空间 < 5G 就告警并给清理方案」的可用姿势',
  'last_verified: 2026-11-10',
  '---',
  '',
  '# 正文标题',
  '',
  '正文段落。',
].join('\n')

describe('splitFrontmatter', () => {
  it('剥离开头 front matter 并解析成 key/value，正文原样保留', () => {
    const parsed = splitFrontmatter(SAMPLE)
    expect(parsed).toBeTruthy()
    expect(parsed!.entries).toEqual([
      { key: 'title', value: '脚本探针哨兵监控本机磁盘水位的要点' },
      { key: 'keywords', value: '信号哨兵, signal-watcher' },
      { key: 'summary', value: '用哨兵定时探测「本机剩余空间 < 5G 就告警并给清理方案」的可用姿势' },
      { key: 'last_verified', value: '2026-11-10' },
    ])
    expect(parsed!.body).toBe('\n# 正文标题\n\n正文段落。')
  })

  it('以 --- 分隔线开头的普通文稿不误判（首行内容没有 key: value）', () => {
    expect(splitFrontmatter('---\n\n这是正文段落。\n\n---\n\n后面还有段落')).toBeNull()
  })

  it('没有 front matter 的文档原样返回 null', () => {
    expect(splitFrontmatter('# 标题\n\n正文')).toBeNull()
  })

  it('引号去壳，缩进续行折叠进上一项', () => {
    const parsed = splitFrontmatter('---\ntitle: "带引号的标题"\nnote: 第一行\n  续行片段\n---\n\n正文')
    expect(parsed!.entries).toEqual([
      { key: 'title', value: '带引号的标题' },
      { key: 'note', value: '第一行 续行片段' },
    ])
  })

  it('只认文首：正文中间的 --- 块不处理', () => {
    expect(splitFrontmatter('前言\n\n---\ntitle: x\n---\n')).toBeNull()
  })
})

describe('renderMarkdown frontmatterCard', () => {
  it('开启后渲染属性卡片，正文不再出现 hr / setext h2', async () => {
    const html = await renderMarkdown(SAMPLE, false, undefined, { frontmatterCard: true })
    expect(html).toContain('class="md-frontmatter"')
    expect(html).toContain('<dt class="md-fm-key">title</dt>')
    expect(html).toContain('<dd class="md-fm-val">脚本探针哨兵监控本机磁盘水位的要点</dd>')
    expect(html).toContain('<h1>正文标题</h1>')
    expect(html).toContain('<p>正文段落。</p>')
    expect(html).not.toContain('<h2>')
    expect(html).not.toContain('<hr>')
  })

  it('缺省不剥离：对话正文里的 --- 仍按规范渲染（防全局误伤）', async () => {
    const html = await renderMarkdown(SAMPLE, false, undefined)
    expect(html).not.toContain('md-frontmatter')
    expect(html).toContain('<h2>')
  })

  it('只有 front matter 没有正文时只出卡片', async () => {
    const html = await renderMarkdown('---\ntitle: 空文档\n---\n', false, undefined, { frontmatterCard: true })
    expect(html).toContain('md-frontmatter')
    expect(html).toContain('空文档')
    expect(html).not.toContain('<h2>')
  })

  it('元信息值里的 HTML 被转义，不能变成可执行标签', async () => {
    const html = await renderMarkdown('---\nsummary: <img src=x onerror=alert(1)>\n---\n\n正文', false, undefined, {
      frontmatterCard: true,
    })
    expect(html).not.toContain('<img')
    expect(html).toContain('&lt;img')
  })
})