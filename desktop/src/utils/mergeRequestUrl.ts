/**
 * Git 面板「新建合并请求」的链接构造纯函数（技术方案 2026-12-26）：
 * 远端地址解析（归一为 scheme + host + path）、四类托管平台的创建页模板、
 * 分支名的 URL 安全校验、按主机的平台 / 模板覆盖存取与模板校验。
 *
 * 只拼地址、不发起任何请求；远端地址已在服务端 / Electron 侧脱敏（user:token@ → ***@），
 * 解析时再丢弃一次 userinfo 仅作防御，凭证不进入链接、文案与日志。
 * 旧内核约束（Chromium 61–63）：只用原生 URL / URLSearchParams / encodeURIComponent，
 * 正则不用 \p{…} 与后行断言。
 */

/** 远端地址解析结果：网页协议（http / https）、主机（可带端口）、去 `.git` 的仓库路径。 */
export interface ParsedGitRemote {
  scheme: 'http' | 'https'
  host: string
  path: string
}

/** 平台模板类型。 */
export type MergeRequestHostKind = 'github' | 'gitlab' | 'gitea' | 'bitbucket'

/** 按主机的覆盖：指定平台类型，或整条自定义模板。 */
export type MergeRequestHostOverride = { kind: MergeRequestHostKind } | { template: string }

/** 自定义模板允许的占位符。 */
const TEMPLATE_PLACEHOLDERS = ['{host}', '{path}', '{source}', '{target}'] as const

/** 覆盖表的 localStorage 键（沿用 aw- 前缀惯例）。 */
const OVERRIDE_KEY = 'aw-git-mr-host-overrides'

/** 内置公网域名 → 平台类型（精确匹配，不做后缀匹配，防 `github.com.evil.example` 误判）。 */
const BUILTIN_HOSTS: Record<string, MergeRequestHostKind> = {
  'github.com': 'github',
  'gitlab.com': 'gitlab',
  'bitbucket.org': 'bitbucket',
}

/**
 * 各平台的创建页模板。路径段用模板串，查询串单独列出（值里的 `{source}` / `{target}`
 * 先替换为原始分支名，再交给 URLSearchParams 序列化——由它统一编码，避免手拼转义错）。
 */
const KIND_TEMPLATES: Record<MergeRequestHostKind, { path: string; query?: Record<string, string> }> = {
  github: { path: '{path}/compare/{target}...{source}', query: { expand: '1' } },
  gitea: { path: '{path}/compare/{target}...{source}' },
  gitlab: {
    path: '{path}/-/merge_requests/new',
    query: { 'merge_request[source_branch]': '{source}', 'merge_request[target_branch]': '{target}' },
  },
  bitbucket: { path: '{path}/pull-requests/new', query: { source: '{source}', dest: '{target}' } },
}

/** 全局替换占位符；用函数替换防 `$&` 等替换模式被当作特殊字符。 */
function fillTemplate(template: string, values: Record<string, string>): string {
  return template.replace(/\{[a-z]+\}/g, (ph) => {
    const value = values[ph]
    return value === undefined ? ph : String(value)
  })
}

/**
 * 远端地址 → { scheme, host, path }；不是可识别的网络远端时返回 null。
 *
 * 规则（技术方案 §4.1.1）：
 * - http(s) 沿用协议与端口（内网自建常走 HTTP）；ssh / git / scp 形态记为 https，丢弃 SSH 端口；
 * - 丢弃用户信息（兼容已脱敏的 ***@ 与漏网的 user:token@）；
 * - 路径去掉首尾斜杠与 .git，按 / 切段，至少两段且每段只允许 [A-Za-z0-9._-]、不能是 . / ..；
 * - 主机转小写，只允许 [a-z0-9.-]（可带 :端口），单字母主机视为盘符。
 */
export function parseGitRemoteUrl(url: string | null | undefined): ParsedGitRemote | null {
  const raw = String(url ?? '').trim()
  if (!raw) return null

  // 带已知 scheme：URL 解析。其它 scheme（含 file:）不认。
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase()
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'ssh' && scheme !== 'git') return null
    let parsed: URL
    try {
      parsed = new URL(raw)
    } catch {
      return null
    }
    const webScheme = scheme === 'http' ? 'http' : 'https'
    // 丢弃用户信息（防御：正常输入应已被脱敏）；非特殊 scheme 的 URL.port 新旧内核返回不一致，
    // 这里按 scheme 决定是否取端口，不读 URL.port。
    let hostname = parsed.hostname.toLowerCase()
    let path = parsed.pathname
    // URL 解析失败回退（畸形 host 等）：按脱敏输入的形态手工拆 userinfo@host/path
    if (!hostname) return null
    if (scheme === 'http' || scheme === 'https') {
      const port = parsed.port
      if (port) hostname = `${hostname}:${port}`
    }
    // 兼容未脱敏输入：手工去掉 `user[:pass]@`（URL 解析在特殊 scheme 下已剥离 userinfo，
    // 这里只对 ssh / git 形态补一层防御）
    if (scheme === 'ssh' || scheme === 'git') {
      const hostRest = /^(?:[^@/]+@)?(.*)$/.exec(hostname)
      hostname = (hostRest?.[1] ?? hostname).toLowerCase()
    }
    return normalizeHostPath(webScheme, hostname, path)
  }

  // 不带 scheme：scp 形态 git@host:owner/repo.git
  const scp = /^(?:[^@/:]+@)?([^:/@]+):(.+)$/.exec(raw)
  if (!scp) return null
  const host = scp[1].toLowerCase()
  // Windows 盘符 C:/ 或 C:\：单字母主机视为盘符，不认
  if (/^[a-z]$/.test(host)) return null
  const winPath = /^([a-z]):[\\/]/i.exec(raw)
  if (winPath) return null
  return normalizeHostPath('https', host, scp[2].replace(/\\/g, '/'))
}

/** 主机与路径白名单校验 + 去 .git；任一步不满足返回 null。 */
function normalizeHostPath(scheme: 'http' | 'https', host: string, path: string): ParsedGitRemote | null {
  if (!host || !/^[a-z0-9.-]+(?::\d+)?$/.test(host)) return null
  // 单字母主机（盘符）不认
  if (/^[a-z]$/.test(host)) return null
  const segments = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
  if (segments.length < 2) return null
  if (segments.some((s) => !s || !/^[A-Za-z0-9._-]+$/.test(s) || s === '.' || s === '..')) return null
  return { scheme, host, path: segments.join('/') }
}

/** 仅这几个公网域名内置；自建实例一律走覆盖表。 */
export function detectMergeRequestKind(host: string): MergeRequestHostKind | null {
  return BUILTIN_HOSTS[String(host ?? '').toLowerCase()] ?? null
}

/**
 * 分支名的 URL 安全口径：非空、长度 ≤ 200、不含空白与控制字符、无 `..` / `//` / 首尾 `/`、
 * 没有 `.` 段。有意比 isValidBranchName 宽——分支名只进地址不进命令行，
 * 中文、`#` 等合法分支名交给 encodeURIComponent 兜住（技术方案 §4.1.2）。
 */
export function isUrlSafeRefName(name: string): boolean {
  const value = String(name ?? '')
  if (!value || value.length > 200) return false
  if (/[\s\u0000-\u001f\u007f]/.test(value)) return false
  if (value.startsWith('/') || value.endsWith('/') || value.includes('//')) return false
  if (value.includes('..')) return false
  return value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..')
}

/**
 * 返回 http / https 地址；远端不可识别、分支非法或主机既不内置也无覆盖时返回 null。
 *
 * 网页协议沿用远端（http(s) 原样保留协议与端口，SSH 形态用 https）；查询串用
 * URL.searchParams 生成、不手拼；结果再过一遍 new URL 校验协议。
 */
export function buildMergeRequestUrl(input: {
  remoteUrl: string
  source: string
  target: string
  override?: MergeRequestHostOverride | null
}): string | null {
  const remote = parseGitRemoteUrl(input.remoteUrl)
  if (!remote) return null
  const source = String(input.source ?? '')
  const target = String(input.target ?? '')
  if (!isUrlSafeRefName(source) || !isUrlSafeRefName(target)) return null
  if (source === target) return null

  const override = input.override ?? null
  const kind = override && 'kind' in override ? override.kind : detectMergeRequestKind(remote.host)

  let sourceEncoded: string
  let targetEncoded: string
  try {
    // encodeURIComponent 对孤立代理项会抛 URIError，按非法处理
    sourceEncoded = encodeURIComponent(source)
    targetEncoded = encodeURIComponent(target)
  } catch {
    return null
  }

  if (override && 'template' in override) {
    // 自定义模板：协议由用户写全（校验时已限制 http/https），占位符统一 encode；
    // 同名占位符可多次出现，必须全局替换，否则第二个 {source} 会原样留在地址里
    const url = override.template
      .replace(/\{host\}/g, remote.host)
      .replace(/\{path\}/g, remote.path)
      .replace(/\{source\}/g, sourceEncoded)
      .replace(/\{target\}/g, targetEncoded)
    if (!/^https?:\/\//i.test(url)) return null
    try {
      const parsed = new URL(url)
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
      return parsed.toString()
    } catch {
      return null
    }
  }
  if (!kind) return null
  const tpl = KIND_TEMPLATES[kind]
  if (!tpl) return null

  const values: Record<string, string> = { '{source}': source, '{target}': target }
  let url = `${remote.scheme}://${remote.host}/` + fillTemplate(tpl.path, {
    '{path}': remote.path,
    '{source}': sourceEncoded,
    '{target}': targetEncoded,
  })
  if (tpl.query) {
    try {
      const params = new URLSearchParams()
      for (const [key, raw] of Object.entries(tpl.query)) {
        params.set(key, fillTemplate(raw, values))
      }
      const query = params.toString()
      if (query) url += `?${query}`
    } catch {
      return null
    }
  }

  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString()
  } catch {
    return null
  }
}

/** StorageLike：localStorage 兜底注入（测试与被禁用存储场景）。 */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

function defaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
  } catch {
    /* 存储不可用（隐私模式等） */
  }
  return null
}

/**
 * 读取按主机的覆盖表；存储不可用或 JSON 损坏一律按空表处理并清掉坏值。
 * 只保留形态合法的条目（kind 或 template 二选一，kind 在枚举内）。
 */
export function loadMergeRequestOverrides(storage?: StorageLike): Record<string, MergeRequestHostOverride> {
  const store = storage ?? defaultStorage()
  if (!store) return {}
  let raw: string | null
  try {
    raw = store.getItem(OVERRIDE_KEY)
  } catch {
    return {}
  }
  if (!raw) return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad shape')
    const result: Record<string, MergeRequestHostOverride> = {}
    for (const [host, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!host) continue
      if (value && typeof value === 'object') {
        const v = value as Record<string, unknown>
        if (typeof v.kind === 'string' && v.kind in KIND_TEMPLATES) {
          result[host] = { kind: v.kind as MergeRequestHostKind }
        } else if (typeof v.template === 'string') {
          result[host] = { template: v.template }
        }
      }
    }
    return result
  } catch {
    // JSON 损坏：清掉坏值（走注入的 storage，测试可观测），按空表处理
    try {
      store.removeItem(OVERRIDE_KEY)
    } catch {
      /* 静默 */
    }
    return {}
  }}

/** 写入某主机的覆盖；存储不可用时静默降级（不持久化）。 */
export function saveMergeRequestOverride(host: string, override: MergeRequestHostOverride, storage?: StorageLike): void {
  const key = String(host ?? '').trim().toLowerCase()
  if (!key) return
  const store = storage ?? defaultStorage()
  if (!store) return
  const table = loadMergeRequestOverrides(storage)
  table[key] = override
  try {
    store.setItem(OVERRIDE_KEY, JSON.stringify(table))
  } catch {
    /* 配额满等：静默降级 */
  }
}

/** 清除某主机的覆盖；存储不可用时静默降级。 */
export function clearMergeRequestOverride(host: string, storage?: StorageLike): void {
  const key = String(host ?? '').trim().toLowerCase()
  if (!key) return
  const store = storage ?? defaultStorage()
  if (!store) return
  const table = loadMergeRequestOverrides(storage)
  delete table[key]
  // 表清空时整个键移除，避免留下 "{}"
  if (Object.keys(table).length === 0) {
    try {
      store.removeItem(OVERRIDE_KEY)
    } catch {
      /* 静默降级 */
    }
    return
  }
  try {
    store.setItem(OVERRIDE_KEY, JSON.stringify(table))
  } catch {
    /* 静默降级 */
  }
}

/**
 * 模板校验：返回空串表示合法，否则为原因。
 * 必须 http(s):// 开头、无空白、至少含 {source} 与 {target}、只允许四个白名单占位符。
 */
export function validateMergeRequestTemplate(template: string): string {
  const value = String(template ?? '')
  if (!value) return '模板不能为空'
  if (!/^https?:\/\//.test(value)) return '模板必须以 http:// 或 https:// 开头'
  if (/\s/.test(value)) return '模板不能包含空白'
  const placeholders = value.match(/\{[^}]*\}/g) ?? []
  const known = new Set<string>(TEMPLATE_PLACEHOLDERS)
  const found = new Set(placeholders)
  for (const ph of placeholders) {
    if (!known.has(ph)) return `不支持的占位符 ${ph}`
  }
  if (!found.has('{source}')) return '模板必须包含 {source}'
  if (!found.has('{target}')) return '模板必须包含 {target}'
  return ''
}
