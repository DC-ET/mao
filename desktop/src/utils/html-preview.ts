/**
 * HTML 内联预览可行性判定（FileViewer → HtmlPreview.vue）。
 *
 * 预览走 `<iframe srcdoc>`：文档只有一段字符串，没有同目录的文件可解析，基址还是父页面。
 * 因此只要页面引用了本地资源（脚本 / 样式 / 图片 / iframe …），或者带着还没被构建替换的
 * Vite 占位符（%BASE_URL%、%VITE_*%），预览出来就是白屏、破图或半截样式 —— 用户看到的
 * 只是模板里的启动屏。这种情况不如直接给源码，判定命中即降级。
 *
 * 判定只看原始文本，不建 DOM：预览本身也不做资源解析，宁可宽松命中（多给源码）也不要
 * 硬渲染出误导性的破图。局限：只认标签属性与 CSS url()，JS 里拼出来的资源路径抓不到。
 */

export type HtmlPreviewBlocker = 'placeholder' | 'local-asset' | null

/** Vite 的 HTML 占位符；只列真实存在的几个，避免把 %E4%B8%AD 这类百分号编码当成占位符。 */
const PLACEHOLDER_RE = /%(?:BASE_URL|MODE|DEV|PROD|SSR|VITE_[A-Z0-9_]+)%/

const CSS_URL_RE = /url\(\s*["']?([^"')]+)/gi

/** 粗糙的标签扫描：属性里的 `>` 不算结束（`<img alt="a>b">`）。 */
const TAG_RE = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
const ATTR_RE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g

/** 带 src 的元素：都指向要加载的资源。 */
const SRC_TAGS = new Set(['img', 'script', 'iframe', 'frame', 'video', 'audio', 'source', 'track', 'embed', 'input'])
/** 只有这些元素的 href 是资源引用；<a href> 是普通跳转，不影响渲染。 */
const HREF_RESOURCE_TAGS = new Set(['link', 'use', 'image', 'script'])

function isLocalResource(value: string): boolean {
  const v = value.trim()
  if (!v || v.startsWith('#')) return false
  // 协议相对（//cdn...）与任何带 scheme 的地址都能直接取；file: 指向本机文件，srcdoc 下同样取不到。
  if (v.startsWith('//')) return false
  if (/^file:/i.test(v)) return true
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return false
  return true
}

export function htmlPreviewBlocker(html: string): HtmlPreviewBlocker {
  if (!html) return null
  if (PLACEHOLDER_RE.test(html)) return 'placeholder'

  for (const match of html.matchAll(CSS_URL_RE)) {
    if (isLocalResource(match[1])) return 'local-asset'
  }

  for (const tag of html.matchAll(TAG_RE)) {
    const name = tag[1].toLowerCase()
    const attrs = tag[2]
    if (!attrs) continue
    for (const attr of attrs.matchAll(ATTR_RE)) {
      const key = attr[1].toLowerCase()
      const value = attr[2] ?? attr[3] ?? attr[4] ?? ''
      if (key === 'style') {
        for (const cssUrl of value.matchAll(CSS_URL_RE)) {
          if (isLocalResource(cssUrl[1])) return 'local-asset'
        }
        continue
      }
      const isResource =
        (key === 'src' && SRC_TAGS.has(name)) ||
        (key === 'poster' && name === 'video') ||
        (key === 'data' && name === 'object') ||
        (key === 'href' && HREF_RESOURCE_TAGS.has(name))
      if (isResource && isLocalResource(value)) return 'local-asset'
    }
  }
  return null
}
