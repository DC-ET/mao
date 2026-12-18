import type { Citation } from '../types/chat'

/** 常见无品牌区分度的前缀子域：提取站点徽标首字符时跳过 */
const GENERIC_SUBDOMAINS = new Set([
  'www',
  'm',
  'mobile',
  'wap',
  'news',
  'mp',
  'blog',
  'docs',
  'doc',
  'help',
  'support',
  'app',
  'web',
  'api',
  'cdn',
  'static',
  'zh',
  'en',
  'cn',
  'tw',
  'hk',
  'jp',
])

/** 站点徽标色调槽位数量（对应 CSS 中的 .cite-tone-0 .. .cite-tone-5） */
export const CITATION_TONE_COUNT = 6

export interface CitationSiteBadge {
  /** 清洗后的展示域名（已去 www.） */
  host: string
  /** 单字符徽标字形（大写字母或数字，缺失时回落地球/链符号占位） */
  glyph: string
  /** 确定性色相槽位 0..5 */
  tone: number
}

export interface CitationDomainPreview {
  /** 折叠态头部展示的前 N 个去重域名 */
  hosts: string[]
  /** 未展示的其余去重域名数量 */
  extraCount: number
}

/** 从 URL 提取展示用域名（小写、剥离 www. 前缀）；解析失败返回空串 */
export function citationHostname(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** 来源条目标题：规整空白；缺失时回落干净域名 + 路径 */
export function citationDisplayTitle(c: Pick<Citation, 'url' | 'title'>): string {
  const normalized = c.title.replace(/\s+/g, ' ').trim()
  if (normalized !== '') return normalized
  try {
    const u = new URL(c.url)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
    return `${host}${path}` || c.url
  } catch {
    return c.url
  }
}

/** 精简 URL 展示（悬浮预览卡底部用）：去协议与 www.，保留易读路径 */
export function citationCompactUrl(url: string): string {
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const path = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '')
    const combined = `${host}${path}`
    return combined.length > 68 ? `${combined.slice(0, 67)}…` : combined
  } catch {
    return url
  }
}

/** 卡片原生 tooltip：同时提供完整标题与完整链接地址 */
export function citationTooltip(c: Pick<Citation, 'url' | 'title'>): string {
  const title = citationDisplayTitle(c)
  return title === c.url ? c.url : `${title}\n${c.url}`
}

/** 抽取用于首字符与哈希的主品牌段（如 news.qq.com → qq，mp.weixin.qq.com → weixin，www.163.com → 163） */
function extractBrandSegment(host: string): string {
  if (!host) return ''
  const parts = host.split('.').filter(Boolean)
  if (parts.length === 0) return ''
  // 去掉末尾 TLD（含常见二级国家域如 .com.cn / .gov.cn / .edu.cn / .co.uk）
  let end = parts.length
  if (end >= 3 && /^(com|org|net|gov|edu|co|ac)$/.test(parts[end - 2]!) && parts[end - 1]!.length === 2) {
    end -= 2
  } else if (end >= 2) {
    end -= 1
  }
  const meaningful = parts.slice(0, Math.max(1, end))
  // 从左到右找第一个非通用前缀子域；全都是通用前缀则取最后一个（最靠近主域）
  for (const seg of meaningful) {
    if (!GENERIC_SUBDOMAINS.has(seg)) return seg
  }
  return meaningful[meaningful.length - 1] || parts[0]!
}

function hashToTone(seed: string): number {
  let h = 2166136261
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) % CITATION_TONE_COUNT
}

/** 为单条来源生成站点视觉徽标（零外网请求、确定性配色） */
export function citationSiteBadge(url: string): CitationSiteBadge {
  const host = citationHostname(url)
  const brand = extractBrandSegment(host)
  const ch = brand.replace(/[^a-z0-9\u4e00-\u9fa5]/gi, '').charAt(0)
  return {
    host,
    glyph: ch ? ch.toUpperCase() : '•',
    tone: hashToTone(brand || host || url),
  }
}

/** 折叠头叠加徽标栈：按域名去重，最多返回 max 个 */
export function citationUniqueBadges(citations: Citation[], max = 3): CitationSiteBadge[] {
  const out: CitationSiteBadge[] = []
  const seen = new Set<string>()
  for (const c of citations) {
    const badge = citationSiteBadge(c.url)
    const key = badge.host || c.url
    if (seen.has(key)) continue
    seen.add(key)
    out.push(badge)
    if (out.length >= max) break
  }
  return out
}

/** 折叠态域名摘要：按域名去重后取前 max 个 + 其余数量 */
export function citationDomainPreview(citations: Citation[], max = 2): CitationDomainPreview {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const c of citations) {
    const host = citationHostname(c.url)
    if (!host || seen.has(host)) continue
    seen.add(host)
    unique.push(host)
  }
  return {
    hosts: unique.slice(0, max),
    extraCount: Math.max(0, unique.length - max),
  }
}
