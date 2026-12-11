import { describe, expect, it } from 'vitest'
import { analyzeHtmlPreview } from './html-preview'

describe('analyzeHtmlPreview', () => {
  it('自包含页面（内联样式与脚本）正常预览，无提示', () => {
    const html = [
      '<!doctype html><html><head><style>body{color:red}.x{background:url(#grad)}</style></head>',
      '<body><h1>hi</h1><script>console.log(1)<\/script></body></html>',
    ].join('')
    expect(analyzeHtmlPreview(html)).toEqual({ blocker: null, degraded: false })
  })

  it('远程 / data / 协议相对资源不阻塞也不提示', () => {
    const html = [
      '<img src="data:image/png;base64,AAA">',
      '<img src="https://example.com/a.png">',
      '<img srcset="//cdn.example.com/a.png 2x">',
      '<link rel="icon" href="https://example.com/favicon.ico">',
      '<a href="https://example.com">链接</a>',
      '<a href="#top">锚点</a>',
    ].join('')
    expect(analyzeHtmlPreview(html)).toEqual({ blocker: null, degraded: false })
  })

  it('未替换的 Vite 占位符 → 降级源码', () => {
    const html = '<link rel="icon" href="%BASE_URL%app-icon-small.png" /><p>x</p>'
    expect(analyzeHtmlPreview(html).blocker).toBe('placeholder')
  })

  it('百分号编码的 URL 不当成占位符', () => {
    expect(analyzeHtmlPreview('<img src="https://example.com/%E4%B8%AD.png">').degraded).toBe(false)
  })

  it('空壳入口页（只有挂载点 + 本地脚本）→ 降级源码', () => {
    const html = [
      '<!doctype html><html><head><link rel="stylesheet" href="./app.css"></head>',
      '<body><div id="app"></div><script type="module" src="/src/main.ts"></script></body></html>',
    ].join('')
    expect(analyzeHtmlPreview(html)).toEqual({ blocker: 'local-asset', degraded: false })
  })

  it('有内联内容的页面照旧预览，只提示本地资源缺失（demo 外链交互脚本）', () => {
    const html = [
      '<!doctype html><html><head><style>h1{color:red}</style></head>',
      '<body><h1>演示</h1><p>纯前端 mock，直接驱动 store</p>',
      '<script type="module" src="./mock-main.ts"></script></body></html>',
    ].join('')
    expect(analyzeHtmlPreview(html)).toEqual({ blocker: null, degraded: true })
  })

  it('只有远程图片页：能出图，按可预览处理', () => {
    const html = '<body><img src="https://example.com/a.png"><script src="./a.js"></script></body>'
    expect(analyzeHtmlPreview(html)).toEqual({ blocker: null, degraded: true })
  })

  it('本地图片但无任何文字 → 降级源码（预览只剩破图）', () => {
    expect(analyzeHtmlPreview('<body><img src="images/a.png"></body>').blocker).toBe('local-asset')
    expect(analyzeHtmlPreview('<body><video poster="cover.jpg"></video></body>').blocker).toBe('local-asset')
    expect(analyzeHtmlPreview('<body><object data="a.pdf"></object></body>').blocker).toBe('local-asset')
    expect(analyzeHtmlPreview('<body><iframe src="inner.html"></iframe></body>').blocker).toBe('local-asset')
    expect(analyzeHtmlPreview('<body><img src="file:///tmp/a.png"></body>').blocker).toBe('local-asset')
  })

  it('普通链接 <a href> 与样式里的片段 url 不算资源引用', () => {
    expect(analyzeHtmlPreview('<body><a href="other.html">下一页</a></body>')).toEqual({ blocker: null, degraded: false })
    expect(analyzeHtmlPreview('<body><div style="background:url(#grad)">x</div></body>')).toEqual({
      blocker: null,
      degraded: false,
    })
  })

  it('CSS url() 指向本地文件：有内容则提示，无内容则降级', () => {
    expect(analyzeHtmlPreview('<style>.a{background:url(./bg.png)}</style><body>内容</body>')).toEqual({
      blocker: null,
      degraded: true,
    })
    expect(analyzeHtmlPreview('<style>.a{background:url(./bg.png)}</style><body></body>').blocker).toBe('local-asset')
    expect(analyzeHtmlPreview('<body><div style="background:url(\'bg.png\')"></div></body>').blocker).toBe(
      'local-asset',
    )
  })

  it('属性值里带 > 的标签仍能正确切分', () => {
    expect(analyzeHtmlPreview('<body><img alt="a>b" src="data:image/png;base64,AAA"></body>')).toEqual({
      blocker: null,
      degraded: false,
    })
    expect(analyzeHtmlPreview('<body><img alt="a>b" src="local.png"></body>').blocker).toBe('local-asset')
  })

  it('注释与脚本里的文本不算可见内容', () => {
    const html = '<body><!-- 只有注释 --><script>var a = "文字"<\/script><link href="a.css" rel="stylesheet"></body>'
    expect(analyzeHtmlPreview(html).blocker).toBe('local-asset')
  })

  it('大小写与空格不敏感', () => {
    expect(analyzeHtmlPreview('<BODY><SCRIPT SRC = "app.js"></SCRIPT></BODY>').blocker).toBe('local-asset')
  })

  it('空内容不阻塞', () => {
    expect(analyzeHtmlPreview('')).toEqual({ blocker: null, degraded: false })
  })
})
