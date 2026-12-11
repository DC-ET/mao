import { describe, expect, it } from 'vitest'
import { htmlPreviewBlocker } from './html-preview'

describe('htmlPreviewBlocker', () => {
  it('自包含页面（内联样式与脚本）可内联预览', () => {
    const html = [
      '<!doctype html><html><head><style>body{color:red}.x{background:url(#grad)}</style></head>',
      '<body><h1>hi</h1><script>console.log(1)<\/script></body></html>',
    ].join('')
    expect(htmlPreviewBlocker(html)).toBeNull()
  })

  it('远程 / data / 协议相对资源不阻塞预览', () => {
    const html = [
      '<img src="data:image/png;base64,AAA">',
      '<img src="https://example.com/a.png">',
      '<img srcset="//cdn.example.com/a.png 2x">',
      '<link rel="icon" href="https://example.com/favicon.ico">',
      '<a href="https://example.com">链接</a>',
      '<a href="#top">锚点</a>',
    ].join('')
    expect(htmlPreviewBlocker(html)).toBeNull()
  })

  it('未替换的 Vite 占位符 → placeholder', () => {
    const html = '<link rel="icon" href="%BASE_URL%app-icon-small.png" /><p>x</p>'
    expect(htmlPreviewBlocker(html)).toBe('placeholder')
  })

  it('百分号编码的 URL 不当成占位符', () => {
    expect(htmlPreviewBlocker('<img src="https://example.com/%E4%B8%AD.png">')).toBeNull()
  })

  it('本地脚本、样式、图片、iframe 引用 → local-asset', () => {
    expect(htmlPreviewBlocker('<script type="module" src="/src/main.ts"></script>')).toBe('local-asset')
    expect(htmlPreviewBlocker('<script src="./bundle.js"></script>')).toBe('local-asset')
    expect(htmlPreviewBlocker('<link rel="stylesheet" href="./app.css">')).toBe('local-asset')
    expect(htmlPreviewBlocker('<img src="images/a.png">')).toBe('local-asset')
    expect(htmlPreviewBlocker('<iframe src="inner.html"></iframe>')).toBe('local-asset')
    expect(htmlPreviewBlocker('<video poster="cover.jpg"></video>')).toBe('local-asset')
    expect(htmlPreviewBlocker('<object data="a.pdf"></object>')).toBe('local-asset')
    expect(htmlPreviewBlocker('<img src="file:///tmp/a.png">')).toBe('local-asset')
  })

  it('普通链接 <a href> 与样式里的片段 url 不阻塞', () => {
    expect(htmlPreviewBlocker('<a href="other.html">下一页</a>')).toBeNull()
    expect(htmlPreviewBlocker('<div style="background:url(#grad)">x</div>')).toBeNull()
  })

  it('CSS url() 指向本地文件 → local-asset（<style> 与 style 属性都算）', () => {
    expect(htmlPreviewBlocker('<style>.a{background:url(./bg.png)}</style>')).toBe('local-asset')
    expect(htmlPreviewBlocker('<div style="background:url(\'bg.png\')">x</div>')).toBe('local-asset')
  })

  it('属性值里带 > 的标签仍能正确切分', () => {
    expect(htmlPreviewBlocker('<img alt="a>b" src="data:image/png;base64,AAA">')).toBeNull()
    expect(htmlPreviewBlocker('<img alt="a>b" src="local.png">')).toBe('local-asset')
  })

  it('大小写与空格不敏感', () => {
    expect(htmlPreviewBlocker('<SCRIPT SRC = "app.js"></SCRIPT>')).toBe('local-asset')
  })

  it('空内容不阻塞', () => {
    expect(htmlPreviewBlocker('')).toBeNull()
  })
})
