import { siteBaseUrl } from './api-base'

/**
 * Web 端「下载客户端」入口：从站点 `/uploads/releases/` 读取 electron-builder 的
 * 更新清单（latest.yml / latest-mac.yml / latest-linux.yml），把安装包直链给到浏览器用户。
 *
 * 约定：清单读不到（404 / 超时 / 解析失败）一律视为「没有可下载的客户端」，入口整体不渲染，
 * 不做任何兜底猜测——宁可没有按钮，也不给用户一个下不了的链接。
 */

export type ClientPlatform = 'mac' | 'win' | 'linux'
export type MacArch = 'arm64' | 'x64'
export type DownloadOptionKey = 'mac-arm64' | 'mac-x64' | 'win' | 'linux'

export interface ReleaseFile {
  url: string
  arch?: string
}

export interface ReleaseManifest {
  version: string
  files: ReleaseFile[]
}

export interface ClientDownloadOption {
  key: DownloadOptionKey
  label: string
  url: string
}

export interface ClientDownloadInfo {
  version: string
  platform: ClientPlatform
  /** 按用户平台给出；mac 恒为两条（架构识别失败时让用户二选一）。 */
  options: ClientDownloadOption[]
  /** 识别到具体架构时该选项置顶；识别不到为 null。 */
  preferred: DownloadOptionKey | null
}

const MANIFEST_BY_PLATFORM: Record<ClientPlatform, string> = {
  mac: 'latest-mac.yml',
  win: 'latest.yml',
  linux: 'latest-linux.yml',
}

const LABELS: Record<DownloadOptionKey, string> = {
  'mac-arm64': 'macOS（Apple 芯片）',
  'mac-x64': 'macOS（Intel）',
  win: 'Windows',
  linux: 'Linux',
}

/** 清单请求超时：按钮只是锦上添花，不能让首屏等它。 */
const FETCH_TIMEOUT_MS = 5000

function unquote(value: string): string {
  const text = value.trim()
  const quoted =
    (text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))
  return quoted ? text.slice(1, -1) : text
}

function assignField(file: ReleaseFile, key: string, rawValue: string): void {
  const value = unquote(rawValue)
  if (!value) return
  if (key === 'url') file.url = value
  else if (key === 'arch') file.arch = value
}

/**
 * 只解析 electron-builder 清单里我们真正要用的部分：顶层 `version` 与 `files` 列表。
 * 清单结构由 electron-builder 固定生成（扁平的 key: value + `- ` 列表项），
 * 为一个按钮引入完整 YAML 解析器不划算，故做定向解析。
 */
export function parseReleaseManifest(text: string): ReleaseManifest | null {
  const lines = text.split(/\r?\n/)
  let version = ''
  let inFiles = false
  let current: ReleaseFile | null = null
  const files: ReleaseFile[] = []

  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const indent = raw.length - raw.trimStart().length

    if (indent === 0) {
      // 顶层键：files 块到此为止（后面还有 path / sha512 / releaseDate 等）
      inFiles = false
      current = null
      const versionMatch = /^version\s*:\s*(.+)$/.exec(line)
      if (versionMatch) {
        version = unquote(versionMatch[1])
        continue
      }
      if (/^files\s*:/.test(line)) inFiles = true
      continue
    }

    if (!inFiles) continue

    const itemMatch = /^-\s*(.*)$/.exec(line)
    if (itemMatch) {
      current = { url: '' }
      files.push(current)
      const keyValue = /^([\w-]+)\s*:\s*(.*)$/.exec(itemMatch[1])
      if (keyValue) assignField(current, keyValue[1], keyValue[2])
      continue
    }

    if (!current) continue
    const keyValue = /^([\w-]+)\s*:\s*(.*)$/.exec(line)
    if (keyValue) assignField(current, keyValue[1], keyValue[2])
  }

  const usable = files.filter((file) => !!file.url)
  if (!usable.length) return null
  return { version, files: usable }
}

/**
 * 当前访问环境对应的桌面平台；移动端与无法识别的平台返回 null（不展示下载入口）。
 *
 * iPadOS Safari 的 UA 与 macOS 完全一致（Macintosh + MacIntel），只能靠触点数量区分，
 * 漏掉这一步会让 iPad 用户看到「下载 macOS 客户端」。
 */
export function detectClientPlatform(): ClientPlatform | null {
  if (typeof navigator === 'undefined') return null
  const ua = navigator.userAgent || ''
  const platform = navigator.platform || ''
  const touchPoints = typeof navigator.maxTouchPoints === 'number' ? navigator.maxTouchPoints : 0

  if (/Macintosh/i.test(ua) && touchPoints > 1) return null
  if (/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(ua)) return null

  if (/Windows/i.test(ua) || /^Win/i.test(platform)) return 'win'
  if (/Mac OS X|Macintosh/i.test(ua) || /^Mac/i.test(platform)) return 'mac'
  if (/Linux|X11/i.test(ua) || /Linux/i.test(platform)) return 'linux'
  return null
}

interface UserAgentDataLike {
  getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>
}

/**
 * macOS 的 CPU 架构只能靠 Client Hints 拿到（UA 与 navigator.platform 在 Apple 芯片上
 * 也报 Intel）。Safari / Firefox 没有这个 API，返回 null 由调用方降级成让用户二选一。
 */
export async function detectMacArch(): Promise<MacArch | null> {
  if (typeof navigator === 'undefined') return null
  const uaData = (navigator as Navigator & { userAgentData?: UserAgentDataLike }).userAgentData
  if (!uaData?.getHighEntropyValues) return null
  try {
    const hints = await uaData.getHighEntropyValues(['architecture'])
    const arch = String(hints?.architecture || '').toLowerCase()
    if (arch === 'arm') return 'arm64'
    if (arch === 'x86' || arch === 'x86_64' || arch === 'amd64') return 'x64'
  } catch {
    // Client Hints 被策略拒绝时按未知处理
  }
  return null
}

function normalizeArch(arch: string | undefined): string {
  const value = (arch || '').toLowerCase()
  if (value === 'x64' || value === 'x86' || value === 'x86_64' || value === 'amd64') return 'x64'
  if (value === 'arm64' || value === 'aarch64' || value === 'arm') return 'arm64'
  return value
}

function toAbsoluteUrl(base: string, url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  return `${base.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`
}

/**
 * 只认 .dmg：同架构优先，无架构标注的条目作为兜底。
 *
 * 不做 zip 降级 —— 清单里的 `-mac.zip` 是 autoUpdater 的增量包，用户拿到手要自己解压
 * 再拖进「应用程序」，没有安装引导；宁可这个架构不出现，也不给一个体验残缺的入口。
 */
function pickMacFile(files: ReleaseFile[], arch: MacArch): ReleaseFile | undefined {
  const pools = [files.filter((file) => normalizeArch(file.arch) === arch), files.filter((file) => !file.arch)]
  for (const pool of pools) {
    const hit = pool.find((file) => /\.dmg$/i.test(file.url))
    if (hit) return hit
  }
  return undefined
}

function pickByExtension(files: ReleaseFile[], extensions: RegExp[]): ReleaseFile | undefined {
  for (const pattern of extensions) {
    const hit = files.find((file) => pattern.test(file.url))
    if (hit) return hit
  }
  return undefined
}

export function buildClientDownloadInfo(
  platform: ClientPlatform,
  manifest: ReleaseManifest,
  macArch: MacArch | null,
): ClientDownloadInfo | null {
  const base = `${siteBaseUrl()}/uploads/releases`
  const toUrl = (file: ReleaseFile) => toAbsoluteUrl(base, file.url)

  if (platform === 'mac') {
    const arm64 = pickMacFile(manifest.files, 'arm64')
    const x64 = pickMacFile(manifest.files, 'x64')
    if (!arm64 && !x64) return null
    // 只打了一种架构时只给一条，别给用户一个空选项
    const keys: DownloadOptionKey[] =
      arm64 && x64 ? ['mac-arm64', 'mac-x64'] : arm64 ? ['mac-arm64'] : ['mac-x64']
    const fileOf = (key: DownloadOptionKey) => (key === 'mac-arm64' ? arm64 : x64)
    const preferred = macArch ? (`mac-${macArch}` as DownloadOptionKey) : null
    const ordered = preferred && keys.includes(preferred)
      ? [preferred, ...keys.filter((key) => key !== preferred)]
      : keys
    return {
      version: manifest.version,
      platform,
      preferred: preferred && keys.includes(preferred) ? preferred : null,
      options: ordered
        .map((key) => {
          const file = fileOf(key)
          return file ? { key, label: LABELS[key], url: toUrl(file) } : null
        })
        .filter((option): option is ClientDownloadOption => !!option),
    }
  }

  const file =
    platform === 'win'
      ? pickByExtension(manifest.files, [/\.exe$/i])
      : pickByExtension(manifest.files, [/\.AppImage$/i, /\.deb$/i])
  if (!file) return null
  const key: DownloadOptionKey = platform === 'win' ? 'win' : 'linux'
  return {
    version: manifest.version,
    platform,
    preferred: key,
    options: [{ key, label: LABELS[key], url: toUrl(file) }],
  }
}

export function clientManifestUrl(platform: ClientPlatform): string {
  return `${siteBaseUrl()}/uploads/releases/${MANIFEST_BY_PLATFORM[platform]}`
}

function responseIsHtml(response: Response): boolean {
  try {
    return /text\/html/i.test(response.headers?.get?.('content-type') ?? '')
  } catch {
    return false
  }
}

/**
 * 探活安装包本身：清单能读到不代表文件真的在（清单一到、包还没传完，或只传了小文件）。
 * 只校验清单会让按钮指向一个 404 链接，所以渲染前对每条候选链接做一次 HEAD。
 *
 * 顺带排除 SPA fallback：静态目录没配对时，缺失路径会被 `try_files ... /index.html`
 * 回成 200 + HTML，靠 content-type 把这种"假 200"挡掉。
 */
export async function probeDownloadUrl(url: string): Promise<boolean> {
  if (typeof fetch !== 'function') return false
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null
  try {
    const response = await fetch(url, {
      method: 'HEAD',
      cache: 'no-cache',
      signal: controller?.signal,
    })
    if (!response.ok) return false
    if (responseIsHtml(response)) return false
    // content-length 缺失时按存在处理（部分静态服务对 HEAD 不回该头）
    const lengthHeader = response.headers?.get?.('content-length')
    if (lengthHeader != null && lengthHeader !== '') {
      const length = Number(lengthHeader)
      if (Number.isFinite(length) && length <= 0) return false
    }
    return true
  } catch {
    return false
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function fetchReleaseManifest(platform: ClientPlatform): Promise<ReleaseManifest | null> {
  if (typeof fetch !== 'function') return null
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null
  try {
    const response = await fetch(clientManifestUrl(platform), {
      cache: 'no-cache',
      signal: controller?.signal,
    })
    if (!response.ok) return null
    return parseReleaseManifest(await response.text())
  } catch {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

let cachedResult: Promise<ClientDownloadInfo | null> | null = null

/**
 * 顶栏挂载时调用一次即可；结果（含「没有可下载的客户端」）在页面生命周期内缓存。
 *
 * 两层校验：清单可读 + 安装包真实存在。任一层不通过就不渲染入口——用户看到的按钮
 * 一定点得下去，不会跳 404。
 */
export function loadClientDownload(): Promise<ClientDownloadInfo | null> {
  if (!cachedResult) {
    cachedResult = (async () => {
      const platform = detectClientPlatform()
      if (!platform) return null
      const manifest = await fetchReleaseManifest(platform)
      if (!manifest) return null
      const macArch = platform === 'mac' ? await detectMacArch() : null
      const info = buildClientDownloadInfo(platform, manifest, macArch)
      if (!info) return null

      // 逐个探活；只保留确实能下的条目。全挂则整个入口不显示。
      const alive = await Promise.all(info.options.map((option) => probeDownloadUrl(option.url)))
      const options = info.options.filter((_, index) => alive[index])
      if (!options.length) return null
      const preferred = info.preferred && options.some((option) => option.key === info.preferred)
        ? info.preferred
        : null
      return { ...info, options, preferred }
    })()
  }
  return cachedResult
}

/** 单测用：清掉模块级缓存。 */
export function resetClientDownloadCache(): void {
  cachedResult = null
}
