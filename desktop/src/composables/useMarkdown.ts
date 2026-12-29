import { Marked, Tokenizer, type Tokens } from 'marked'
import DOMPurify from 'dompurify'
import { colorizeCode } from '../utils/monaco-colorize'
import { monacoLangFromFence } from '../utils/monaco-lang'
import { isExternalMarkdownLink } from '../utils/markdown-link'
import { ensureCodeCopyDelegation } from '../utils/codeCopy'
import { ensureExternalLinkDelegation } from '../utils/externalLink'
import { renderCitationMarkers, stripCitationDefinitions } from '../utils/citationMarkers'
import { encodeBase64Utf8 } from '../utils/base64'
import { buildMermaidPlaceholder, isMermaidFence, MERMAID_SOURCE_CAP } from '../utils/mermaid-renderer'
import { mathExtension } from '../utils/math-extension'
import { ensureKatex } from '../utils/katex-loader'
import { renderMarkdownTable } from '../utils/markdown-table'
import { ensureTableCopyDelegation } from '../utils/tableCopy'

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** YAML front matter 的一行。只承载 `key: value`（续行折叠进上一项），够文件预览用。 */
export interface FrontmatterEntry {
  key: string
  value: string
}

/**
 * 文件开头 `---` … `---` / `...` 形式的 YAML front matter（Jekyll/Hugo/Obsidian 那套约定，
 * 不属于 CommonMark/GFM）。匹配后用 [1] 取内容、用整段长度切正文。
 * 首行允许 BOM；结尾必须有换行或到文件尾，避免把正文里成对的 `---` 误配成 front matter。
 */
const FRONTMATTER_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/

function unquoteFrontmatterValue(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2) {
    const head = trimmed[0]
    const tail = trimmed[trimmed.length - 1]
    if ((head === '"' && tail === '"') || (head === "'" && tail === "'")) {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

/**
 * 从文件开头剥离 front matter 并解析成 key/value 列表（文件预览专用）。
 *
 * 不是 front matter 时返回 null，原文交给 marked 照常渲染。判据是「首个非空行必须含 key:
 * value」：以 `---` 分隔线开头的普通文稿（首行以后是正文段落、后续再出现成对 `---`）
 * 同样能被上面的正则圈中，但正文段落没有冒号，走到这里就被否掉。
 *
 * YAML 边界：只认一层的 `key: value`。缩进/嵌套/`|` 多行块都不解析——这类行按续行
 * 折叠进上一项（多行 plain scalar 的常见效果），不会吞掉正文。
 */
export function splitFrontmatter(source: string): { entries: FrontmatterEntry[]; body: string } | null {
  const match = FRONTMATTER_RE.exec(source)
  if (!match) return null
  const entries: FrontmatterEntry[] = []
  let firstLineSeen = false
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const colon = trimmed.indexOf(':')
    const isEntry = colon > 0
    if (!firstLineSeen) {
      firstLineSeen = true
      if (!isEntry) return null
    }
    if (isEntry) {
      entries.push({ key: trimmed.slice(0, colon).trim(), value: unquoteFrontmatterValue(trimmed.slice(colon + 1)) })
      continue
    }
    // 续行：折叠到上一项，不丢弃
    if (entries.length > 0) entries[entries.length - 1].value += ` ${trimmed}`
  }
  if (entries.length === 0) return null
  return { entries, body: source.slice(match[0].length) }
}

/**
 * front matter → 元信息属性区。key/value 全部经 escapeHtml，只产出固定标签结构
 * （dl/div/dt/dd），后续还要过 DOMPurify 统一消毒。
 */
function renderFrontmatterCard(entries: FrontmatterEntry[]): string {
  const rows = entries.map(({ key, value }) =>
    `<div class="md-fm-row"><dt class="md-fm-key">${escapeHtml(key)}</dt><dd class="md-fm-val">${escapeHtml(value)}</dd></div>`)
  return `<div class="md-frontmatter" role="group" aria-label="文件元信息"><dl class="md-fm-list">${rows.join('')}</dl></div>`
}

/**
 * marked 默认 text renderer 的实体感知转义：`&` 仅在不是实体一部分时转义。
 * 文本 renderer 必须用它而不是 escapeHtml——全量转义会把消息里已有的
 * `&amp;` / `&copy;` 二次转义成 `&amp;amp;` / `&amp;copy;`，用户看到字面量。
 */
const ESCAPE_MAP: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
function escapeText(text: string): string {
  return text.replace(/[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, (ch) => ESCAPE_MAP[ch])
}

function encodeCodeForCopy(text: string): string {
  return encodeBase64Utf8(text)
}

/** 放行 http(s)/mailto 与无协议的相对路径、锚点；只拦截 javascript:/data: 等显式危险协议。 */
function isSafeHref(href: string): boolean {
  const trimmed = href.trim()
  if (!trimmed) return false
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) return true
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return false
  // 协议相对 URL（//host）会跳出站点，走外链委托而不是站内相对路径。
  return !trimmed.startsWith('//')
}

/**
 * 删除线只认双波浪线 `~~…~~`：marked 的 GFM 默认规则允许成对的单个 `~` 也作删除线，
 * 数值区间（`1~100000 与 1.5~2`）里的两个 `~` 会被配对，把中间整段划掉。
 * 单 `~` 不产出 del token（交回 inlineText 按普通文本输出）；`~~` 仍走 marked 默认实现。
 */
/**
 * 中文加粗定界符兜底。CommonMark 要求闭合定界符「前面不是空白，且前面非标点或后面是空白/标点」：
 * - `**保伦股份（沪市主板） **申购`：闭合 `**` 前有空格 → 不满足；
 * - `**保伦股份（沪市主板）**申购`：闭合 `**` 前是全角 `）`、后面紧跟汉字 `申` → 也不满足。
 * 中文里「括号收尾 + 紧跟汉字」和「闭合符前多写一个空格」都很常见，标准规则会把 `**` 原样输出。
 * 这里只在 marked 原实现返回 undefined 时兜底：开符后非空白、闭合符前是空白/标点、闭合符后紧跟
 * 非空白字符（汉字/字母/数字）时按 strong 收口。闭合符前的空白原样留在 strong 内，不改写原文。
 * 仅限成对两个字符的 `**` / `__`；`*` / `_` 单字符强调、三连符和代码/转义内容不碰。
 */
const CJK_STRONG_PREV_RE = /[\s\p{P}\p{S}]/u

function matchCjkStrong(
  tokenizer: Tokenizer,
  src: string,
  maskedSrc: string,
  prevChar: string,
): Tokens.Strong | undefined {
  const mark = src[0]
  if ((mark !== '*' && mark !== '_') || src[1] !== mark || src[2] === mark) return undefined
  if (prevChar === mark) return undefined
  const first = src[2]
  if (!first || /\s/.test(first)) return undefined
  // `_` 不能夹在两个字母/数字之间（CommonMark 词内下划线规则）
  if (mark === '_' && prevChar && /[\p{L}\p{N}]/u.test(prevChar) && /[\p{L}\p{N}]/u.test(first)) return undefined
  // maskedSrc 与 src 等长（转义/代码等区域被替换成同长度占位字符），按尾部对齐取同一段
  const offset = maskedSrc.length - src.length
  if (offset < 0) return undefined
  const masked = maskedSrc.slice(offset)
  for (let i = 2; i < src.length - 1; i++) {
    if (masked[i] !== mark || masked[i + 1] !== mark) continue
    if (src[i - 1] === mark || src[i + 2] === mark) continue
    const prev = src[i - 1] ?? ''
    const next = src[i + 2]
    if (!CJK_STRONG_PREV_RE.test(prev)) continue
    if (!next || /\s/.test(next)) continue
    const content = src.slice(2, i)
    if (!content.trim()) continue
    return {
      type: 'strong',
      raw: `${mark}${mark}${content}${mark}${mark}`,
      text: content,
      tokens: tokenizer.lexer.inlineTokens(content),
    }
  }
  return undefined
}

function useCjkStrongDelim(marked: Marked): void {
  marked.use({
    tokenizer: {
      emStrong(src: string, maskedSrc: string, prevChar = '') {
        const standard = Tokenizer.prototype.emStrong.call(this, src, maskedSrc, prevChar)
        if (standard) return standard
        return matchCjkStrong(this as unknown as Tokenizer, src, maskedSrc, prevChar)
      },
    },
  })
}

function useDoubleTildeDel(marked: Marked): void {
  marked.use({
    tokenizer: {
      del(src: string, maskedSrc: string, prevChar?: string) {
        if (!src.startsWith('~~')) return undefined
        return Tokenizer.prototype.del.call(this, src, maskedSrc, prevChar)
      },
    },
  })
}

/**
 * 新建带全部自定义 renderer 的 Marked 实例。导出供测试直接用 marked 层断言
 * （桌面 vitest 为 node 环境，跑不了依赖 DOMPurify/window 的 renderMarkdown 全链路）。
 */
export function createMarked(isDark: boolean, citeMap?: Record<number, number>): Marked {
  const marked = new Marked({ breaks: false })
  useDoubleTildeDel(marked)
  useCjkStrongDelim(marked)
  // 数学公式扩展（katex 懒加载，未加载时 renderer 回落原文；见 math-extension.ts）
  marked.use(mathExtension())
  // renderer 方法在 marked 内部以 Renderer 实例为 this 调用，parse 前 marked 会把
  // parser 挂到该实例上——默认 text / link renderer 就是这样调 this.parser.parseInline
  // 的（Marked 实例自身没有 parser.parseInline，调它会 TypeError）。
  function parseInline(this: unknown, tokens: unknown[]): string {
    const self = this as { parser?: { parseInline(t: unknown[]): string } }
    return self.parser!.parseInline(tokens)
  }
  marked.use({
    async: true,
    // parse 前剥掉模型混用脚注语法写的定义行（`[^n^]: 链接`）：不剥时标记会转成
    // 上标、后面跟着 `: 链接` 残句；与正文同段（无空行分隔）时 marked 不会把它当
    // 引用定义消费，只能在这里按行删。挂在 marked 管道里而不是 renderMarkdown 入口，
    // 是为了让 node 环境的 createMarked().parse() 测试能直接覆盖这条路径。
    // 已知取舍：代码围栏内讲解本标记语法的示例行同样会被删（标准脚注 `[^1]:` 不匹配，
    // 双重条件下误伤面仅剩「在代码块里演示 [^n^]: 链接」这一种，可接受）。
    hooks: {
      preprocess(source: string) {
        return stripCitationDefinitions(source)
      },
    },
    async walkTokens(token) {
      if (token.type !== 'code') return
      const rawCode = token.text
      const language = monacoLangFromFence(token.lang)
      // Mermaid 围栏：产占位（初始内容即原代码块，可复制），SVG 渲染由 MarkdownContent
      // 的 DOM 后处理完成（mermaid-renderer.ts）——超长源码保留普通代码块形态不渲染。
      if (isMermaidFence(token.lang) && rawCode.length <= MERMAID_SOURCE_CAP) {
        token.escaped = true
        token.text = buildMermaidPlaceholder(rawCode, isDark)
        return
      }
      let highlighted: string
      try {
        highlighted = await colorizeCode(rawCode, language, isDark)
      } catch {
        // 旧内核加载不了 Monaco（或高亮初始化失败）时退化为纯文本代码块，不能拖垮整条消息的 Markdown 渲染。
        highlighted = `<code>${escapeHtml(rawCode)}</code>`
      }
      token.escaped = true
      token.text = `<pre class="code-block" data-code="${encodeCodeForCopy(rawCode)}"><div class="code-block-header"><span class="code-lang">${escapeHtml(language)}</span><button class="code-copy-btn" type="button">复制</button></div>${highlighted}</pre>`
    },
    renderer: {
      // 原始 HTML 一律转义为纯文本展示，禁止注入标签
      html({ text }: { text: string }) {
        return escapeHtml(text)
      },
      code({ text }) {
        return text
      },
      // 表格包裹层 + 复制工具条（交互走 tableCopy 的 document 级委托）
      table(token: Tokens.Table) {
        return renderMarkdownTable(token, (cells) => parseInline.call(this, cells))
      },
      // 引用标记（回复引用溯源）：[^n^] → 可点击上标。带子 token 的 text（紧凑
      // 列表项等）走默认 parseInline 保住嵌套加粗/链接；叶子 text 先按 marked
      // 默认语义转义再替换标记，插入的只有固定结构的 sup（display 序号为数字），
      // 无注入面。code / codespan 不经 text renderer，代码块内的标记不受影响。
      // 参数用结构类型而非 Tokens.Text：marked 该方法的入参联合是 Escape | Text，
      // 标注 Tokens.Text 过不了 this/入参的兼容检查（Escape 没有 tokens / escaped）。
      text(token: { text?: string; tokens?: unknown[]; escaped?: boolean }) {
        if (token.tokens && token.tokens.length > 0) {
          return parseInline.call(this, token.tokens)
        }
        const raw = token.escaped ? (token.text ?? '') : escapeText(token.text ?? '')
        return renderCitationMarkers(raw, citeMap)
      },
      // 链接文本也走 parseInline：否则链接里的嵌套内容（含 [^n^] 标记）到不了
      // text renderer，标记会以原样泄漏在 <a> 里
      link(token: Tokens.Link) {
        const href = token.href ?? ''
        const inner = token.tokens && token.tokens.length > 0
          ? parseInline.call(this, token.tokens)
          : escapeHtml(token.text ?? '')
        if (!isSafeHref(href)) {
          return inner
        }
        if (isExternalMarkdownLink(href)) {
          return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
        }
        return `<a href="${escapeHtml(href)}">${inner}</a>`
      },
    },
  })
  return marked
}

// 复制按钮走事件委托（utils/codeCopy），sanitize 保持默认严格白名单，不放行事件属性
const SANITIZE_OPTIONS = { ADD_ATTR: ['target'] }

// 公式懒加载的廉价预检（配 math-extension 的定界形态；含 $$ 跨行块与 $...$ 行内）
const MATH_HINT_RE = /\$\$[\s\S]+?\$\$|\$[^\n$]+?\$/

// Marked 实例按「主题 + citeMap」复用：实例只持有配置（renderer/walkTokens），parse 状态是
// 每次调用独立的；流式期间每个气泡每次内容变化都渲染一次，新建实例是纯浪费。
// citeMap 进缓存键：同一条消息流式刷新期间映射不变，实例可命中。
const markedCache = new Map<string, Marked>()
let inlineMarked: Marked | null = null

function citeMapCacheKey(citeMap?: Record<number, number>): string {
  if (!citeMap) return ''
  return Object.keys(citeMap).sort((a, b) => Number(a) - Number(b)).map((n) => `${n}>${citeMap[Number(n)]}`).join(',')
}

/** citeMap 进缓存键后条目数随不同引用集增长，设上限防长会话无界膨胀（超限整体清空， miss 只是重建实例）。 */
const MARKED_CACHE_MAX = 32

function getMarked(isDark: boolean, citeMap?: Record<number, number>): Marked {
  const cacheKey = `${isDark ? 'dark' : 'light'}|${citeMapCacheKey(citeMap)}`
  let instance = markedCache.get(cacheKey)
  if (!instance) {
    if (markedCache.size >= MARKED_CACHE_MAX) markedCache.clear()
    instance = createMarked(isDark, citeMap)
    markedCache.set(cacheKey, instance)
  }
  return instance
}

export interface RenderMarkdownOptions {
  /** 文件预览专用：剥离开头的 YAML front matter 并渲染为元信息属性区。
   *  对话正文不能开——正文里的 `---` 可能只是分隔线（缺省 false） */
  frontmatterCard?: boolean
}

export async function renderMarkdown(
  text: string,
  isDark = document.documentElement.getAttribute('data-theme') === 'dark',
  citeMap?: Record<number, number>,
  options?: RenderMarkdownOptions,
): Promise<string> {
  if (!text) return ''
  ensureCodeCopyDelegation()
  ensureExternalLinkDelegation()
  ensureTableCopyDelegation()
  // YAML front matter 先剥（不剥会被 marked 解读成 hr + setext h2 的一坨标题），
  // 卡片 HTML 与正文产物一起过统一的 DOMPurify。
  let source = text
  let frontmatterCardHtml = ''
  if (options?.frontmatterCard) {
    const frontmatter = splitFrontmatter(text)
    if (frontmatter) {
      source = frontmatter.body
      frontmatterCardHtml = renderFrontmatterCard(frontmatter.entries)
    }
  }
  // 疑似含公式才加载 KaTeX（库 + CSS/字体独立 chunk，无公式消息零加载，G1）；
  // hint 正则是 math-extension 全部匹配形态的超集（只会多载、不会漏载），
  // 加载失败静默回落原文。注意：不能用 text.includes('$')——财务消息会整包加载 katex。
  if (MATH_HINT_RE.test(source)) {
    await ensureKatex().catch(() => {})
  }
  const result = source.trim() ? await getMarked(isDark, citeMap).parse(source) : ''
  if (typeof result !== 'string') return escapeHtml(text)
  // 统一消毒：防御各 renderer 之外的残留注入面
  return DOMPurify.sanitize(frontmatterCardHtml + result, SANITIZE_OPTIONS)
}

export function renderInlineMarkdown(text: string): string {
  if (!text) return ''
  ensureCodeCopyDelegation()
  ensureExternalLinkDelegation()
  if (!inlineMarked) {
    inlineMarked = new Marked({ breaks: false })
    useDoubleTildeDel(inlineMarked)
    useCjkStrongDelim(inlineMarked)
  }
  const result = inlineMarked.parseInline(text)
  if (typeof result !== 'string') return escapeHtml(text)
  return DOMPurify.sanitize(result, SANITIZE_OPTIONS)
}
