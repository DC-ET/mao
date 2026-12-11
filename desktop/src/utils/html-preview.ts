/**
 * HTML 内联预览可行性判定（FileViewer → HtmlPreview.vue）。
 *
 * 预览走 `<iframe srcdoc>`：文档只有一段字符串，没有同目录的文件可解析，基址还是父页面。
 * 所以引用本地脚本 / 样式 / 图片时，那部分资源必然加载失败 —— 但失败不等于不能预览：
 * 页面自带内联内容和样式时，预览依然是有效的（比如一个内联了样式的 demo，只外链一个
 * 交互脚本）。真正该降级的是「预览出来等于白屏」的那两类：
 *
 * 1. 含未替换的 Vite 占位符（%BASE_URL%、%VITE_*%）：这是没构建的入口模板，
 *    渲染出来只有启动屏破图；
 * 2. 有本地资源引用，但页面自身没有任何可显示内容（body 只剩空壳 div 和外链脚本），
 *    典型是 Vite / 打包工具的 index.html。
 *
 * 其余有本地引用的页面保持预览，交给 FileViewer 给一条「部分资源未加载」的提示。
 * 判定只看原始文本，不建 DOM；宁可保守（多给预览），也不把能看的页面抢去源码。
 */

export type HtmlPreviewBlocker = 'placeholder' | 'local-asset' | null

export interface HtmlPreviewAnalysis {
  /** 必须降级源码的原因；null 表示可以预览。 */
  blocker: HtmlPreviewBlocker
  /** 可预览但有本地资源加载不到，需要提示「部分资源未加载」。 */
  degraded: boolean
}

/** Vite 的 HTML 占位符；只列真实存在的几个，避免把 %E4%B8%AD 这类百分号编码当成占位符。 */
const PLACEHOLDER_RE = /%(?:BASE_URL|MODE|DEV|PROD|SSR|VITE_[A-Z0-9_]+)%/

const CSS_URL_RE = /url\(\s*["']?([^"')]+)/gi

/** 粗糙的标签扫描：属性里的 `>` 不算结束（`<img alt="a>b">`）。 */
const TAG_RE = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g
const ATTR_RE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g

const BODY_RE = /<body[^>]*>([\s\S]*?)<\/body>/i

/** 带 src 的元素：都指向要加载的资源。 */
const SRC_TAGS = new Set(['img', 'script', 'iframe', 'frame', 'video', 'audio', 'source', 'track', 'embed', 'input'])
/** 只有这些元素的 href 是资源引用；<a href> 是普通跳转，不影响渲染。 */
const HREF_RESOURCE_TAGS = new Set(['link', 'use', 'image', 'script'])

type RefKind = 'local' | 'remote' | 'none'

function classifyRef(value: string): RefKind {
  const v = value.trim()
  if (!v || v.startsWith('#')) return 'none'
  // 协议相对（//cdn...）与任何带 scheme 的地址都能直接取；file: 指向本机文件，srcdoc 下取不到。
  if (v.startsWith('//')) return 'remote'
  if (/^file:/i.test(v)) return 'local'
  if (/^[a-z][a-z0-9+.-]*:/i.test(v)) return 'remote'
  return 'local'
}

/** 去掉脚本、样式、注释与标签后是否还剩可见文字。 */
function hasVisibleText(html: string): boolean {
  const body = html.match(BODY_RE)
  const scope = body ? body[1] : html.replace(/<head[^>]*>[\s\S]*?<\/head>/i, '')
  const text = scope
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // 与属性扫描同一口径：引号里的 `>` 不算标签结束（alt="a>b" 不能把后半截当文字）。
    .replace(TAG_RE, ' ')
    .replace(/<\/?[a-zA-Z][^>]*>/g, ' ')
    .replace(/\s+/g, '')
  return text.length > 0
}

export function analyzeHtmlPreview(html: string): HtmlPreviewAnalysis {
  const previewable: HtmlPreviewAnalysis = { blocker: null, degraded: false }
  if (!html) return previewable
  if (PLACEHOLDER_RE.test(html)) return { blocker: 'placeholder', degraded: false }

  let localAsset = false
  let remoteAsset = false
  const noteRef = (value: string) => {
    const kind = classifyRef(value)
    if (kind === 'local') localAsset = true
    else if (kind === 'remote') remoteAsset = true
  }

  for (const match of html.matchAll(CSS_URL_RE)) noteRef(match[1])

  for (const tag of html.matchAll(TAG_RE)) {
    const name = tag[1].toLowerCase()
    const attrs = tag[2]
    if (!attrs) continue
    for (const attr of attrs.matchAll(ATTR_RE)) {
      const key = attr[1].toLowerCase()
      const value = attr[2] ?? attr[3] ?? attr[4] ?? ''
      if (key === 'style') {
        for (const cssUrl of value.matchAll(CSS_URL_RE)) noteRef(cssUrl[1])
        continue
      }
      const isResource =
        (key === 'src' && SRC_TAGS.has(name)) ||
        (key === 'poster' && name === 'video') ||
        (key === 'data' && name === 'object') ||
        (key === 'href' && HREF_RESOURCE_TAGS.has(name))
      if (isResource) noteRef(value)
    }
  }

  if (!localAsset) return previewable
  // 有远程 / data URI 资源也算能显示内容（纯图片页）。
  if (hasVisibleText(html) || remoteAsset) return { blocker: null, degraded: true }
  return { blocker: 'local-asset', degraded: false }
}
