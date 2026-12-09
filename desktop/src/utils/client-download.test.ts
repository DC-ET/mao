import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildClientDownloadInfo,
  clientManifestUrl,
  detectClientPlatform,
  detectMacArch,
  fetchReleaseManifest,
  loadClientDownload,
  parseReleaseManifest,
  probeDownloadUrl,
  resetClientDownloadCache,
} from './client-download'

/** 与服务器上真实的 latest-mac.yml 结构一致（0.0.534 快照，截取关键字段）。 */
const MAC_MANIFEST = `version: 0.0.534
files:
  - url: Mao-0.0.534-intel-mac.zip
    sha512: G9I4QLr53B3PdghiUxsoxMQ44ncVV+27FrQKNIQVYh90+S0ufvXRBp4q6K8MbnI71mc0W+WP6pMhnlj/K1GLag==
    size: 166672666
    arch: x64
  - url: Mao-0.0.534-arm64-mac.zip
    sha512: HFs7uZ5vnxKnmH9V8h7NFXW+3P748WvZ9FAW0PB8XYhGikXZBuCcYPatBJawDkNSI0MbYdXA+TZUM2c0iM6iuw==
    size: 159099381
    arch: arm64
  - url: Mao-0.0.534-intel.dmg
    sha512: 5PnRaddiVLtkiac4ds/dCdAQgfZ+cf7nA+5JRHI7n4JreFjhtf0KDlnFVsiTLsKLCDCKp8D8UbYifPQRCEW+zQ==
    size: 173471582
    arch: x64
  - url: Mao-0.0.534-arm64.dmg
    sha512: Kx1LLm+WkCNGA0WVXskhond3Q4zw8klneHPpGaAFWbwivfTltZnEpuhBcOo1lPLC9DFwegHsjXNzQEdwmM0LOQ==
    size: 165966067
    arch: arm64
path: Mao-0.0.534-arm64-mac.zip
sha512: HFs7uZ5vnxKnmH9V8h7NFXW+3P748WvZ9FAW0PB8XYhGikXZBuCcYPatBJawDkNSI0MbYdXA+TZUM2c0iM6iuw==
releaseDate: '2026-11-27T08:25:26.492Z'
`

const WIN_MANIFEST = `version: 0.0.543
files:
  - url: Mao-Setup-0.0.543.exe
    sha512: abc==
    size: 120000000
path: Mao-Setup-0.0.543.exe
sha512: abc==
releaseDate: '2026-12-06T10:00:00.000Z'
`

function stubWindow(origin = 'https://mao.etarch.cn') {
  vi.stubGlobal('window', { location: { protocol: 'https:', origin, host: 'mao.etarch.cn' } })
}

function stubNavigator(partial: { userAgent?: string; platform?: string; maxTouchPoints?: number; userAgentData?: unknown }) {
  vi.stubGlobal('navigator', {
    userAgent: '',
    platform: '',
    maxTouchPoints: 0,
    ...partial,
  })
}

const MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'

beforeEach(() => {
  stubWindow()
  resetClientDownloadCache()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  resetClientDownloadCache()
})

describe('parseReleaseManifest', () => {
  it('解析 electron-builder mac 清单的 version 与 files', () => {
    const manifest = parseReleaseManifest(MAC_MANIFEST)
    expect(manifest!.version).toBe('0.0.534')
    expect(manifest!.files).toHaveLength(4)
    expect(manifest!.files[0]).toEqual({ url: 'Mao-0.0.534-intel-mac.zip', arch: 'x64' })
  })

  it('顶层 key 之后的 path/sha512 不会被误当成 files 条目', () => {
    const manifest = parseReleaseManifest(MAC_MANIFEST)
    expect(manifest!.files.some((file) => file.url === 'Mao-0.0.534-arm64-mac.zip')).toBe(true)
    expect(manifest!.files).toHaveLength(4)
  })

  it('没有 files 或文件项都没有 url 时返回 null', () => {
    expect(parseReleaseManifest('version: 1.0.0\n')).toBeNull()
    expect(parseReleaseManifest('')).toBeNull()
  })
})

describe('detectClientPlatform', () => {
  it('识别 Windows 与 macOS', () => {
    stubNavigator({ userAgent: WIN_UA, platform: 'Win32' })
    expect(detectClientPlatform()).toBe('win')
    stubNavigator({ userAgent: MAC_UA, platform: 'MacIntel' })
    expect(detectClientPlatform()).toBe('mac')
  })

  it('iPadOS 伪装成 Macintosh 时按移动端排除', () => {
    stubNavigator({ userAgent: MAC_UA, platform: 'MacIntel', maxTouchPoints: 5 })
    expect(detectClientPlatform()).toBeNull()
  })

  it('移动端与安卓壳不展示入口', () => {
    stubNavigator({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148', platform: 'iPhone' })
    expect(detectClientPlatform()).toBeNull()
    stubNavigator({ userAgent: 'Mozilla/5.0 (Linux; Android 14) Mobile Safari/537.36', platform: 'Linux armv8l' })
    expect(detectClientPlatform()).toBeNull()
  })
})

describe('detectMacArch', () => {
  it('Client Hints 报 arm 时为 arm64，报 x86 时为 x64', async () => {
    stubNavigator({ userAgent: MAC_UA, platform: 'MacIntel', userAgentData: { getHighEntropyValues: async () => ({ architecture: 'arm' }) } })
    expect(await detectMacArch()).toBe('arm64')
    stubNavigator({ userAgent: MAC_UA, platform: 'MacIntel', userAgentData: { getHighEntropyValues: async () => ({ architecture: 'x86' }) } })
    expect(await detectMacArch()).toBe('x64')
  })

  it('Safari / Firefox 无 userAgentData 时返回 null', async () => {
    stubNavigator({ userAgent: MAC_UA, platform: 'MacIntel' })
    expect(await detectMacArch()).toBeNull()
  })

  it('getHighEntropyValues 抛错时不冒泡', async () => {
    stubNavigator({
      userAgent: MAC_UA,
      platform: 'MacIntel',
      userAgentData: { getHighEntropyValues: async () => { throw new Error('denied') } },
    })
    expect(await detectMacArch()).toBeNull()
  })
})

describe('buildClientDownloadInfo', () => {
  it('mac 优先给 dmg 而不是 autoUpdater 用的 zip', () => {
    const info = buildClientDownloadInfo('mac', parseReleaseManifest(MAC_MANIFEST)!, 'arm64')!
    expect(info.version).toBe('0.0.534')
    expect(info.preferred).toBe('mac-arm64')
    expect(info.options.map((option) => option.url)).toEqual([
      'https://mao.etarch.cn/uploads/releases/Mao-0.0.534-arm64.dmg',
      'https://mao.etarch.cn/uploads/releases/Mao-0.0.534-intel.dmg',
    ])
  })

  it('架构未知时两条并列且无默认项', () => {
    const info = buildClientDownloadInfo('mac', parseReleaseManifest(MAC_MANIFEST)!, null)!
    expect(info.preferred).toBeNull()
    expect(info.options.map((option) => option.key)).toEqual(['mac-arm64', 'mac-x64'])
  })

  it('Intel 机器上把 Intel 包置顶', () => {
    const info = buildClientDownloadInfo('mac', parseReleaseManifest(MAC_MANIFEST)!, 'x64')!
    expect(info.preferred).toBe('mac-x64')
    expect(info.options[0].key).toBe('mac-x64')
  })

  it('Windows 清单直接给 exe', () => {
    const info = buildClientDownloadInfo('win', parseReleaseManifest(WIN_MANIFEST)!, null)!
    expect(info.options).toEqual([
      { key: 'win', label: 'Windows', url: 'https://mao.etarch.cn/uploads/releases/Mao-Setup-0.0.543.exe' },
    ])
  })

  it('清单里没有可用安装包时返回 null（按钮整体不显示）', () => {
    const zipOnly = parseReleaseManifest('version: 1.0.0\nfiles:\n  - url: a.bin\n')!
    expect(buildClientDownloadInfo('win', zipOnly, null)).toBeNull()
    expect(buildClientDownloadInfo('linux', zipOnly, null)).toBeNull()
  })

  it('mac 只有 zip 时不降级，返回 null（zip 是 autoUpdater 的包，不是给人装的）', () => {
    const zipOnly = parseReleaseManifest(
      'version: 1.0.0\nfiles:\n  - url: Mao-arm64-mac.zip\n    arch: arm64\n  - url: Mao-intel-mac.zip\n    arch: x64\n',
    )!
    expect(buildClientDownloadInfo('mac', zipOnly, 'arm64')).toBeNull()
    expect(buildClientDownloadInfo('mac', zipOnly, null)).toBeNull()
  })

  it('mac 的 zip 与 dmg 同时存在时选 dmg', () => {
    const mixed = parseReleaseManifest(
      'version: 1.0.0\nfiles:\n  - url: Mao-arm64-mac.zip\n    arch: arm64\n  - url: Mao-arm64.dmg\n    arch: arm64\n',
    )!
    const info = buildClientDownloadInfo('mac', mixed, 'arm64')!
    expect(info.options[0].url).toBe('https://mao.etarch.cn/uploads/releases/Mao-arm64.dmg')
  })
})

describe('probeDownloadUrl', () => {
  function headResponse(overrides: Record<string, unknown> = {}) {
    return {
      ok: true,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? '165966067' : null) },
      ...overrides,
    }
  }

  it('200 + 正常大小 → 存在', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => headResponse()))
    expect(await probeDownloadUrl('https://x/a.dmg')).toBe(true)
  })

  it('404 → 不存在', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => headResponse({ ok: false })))
    expect(await probeDownloadUrl('https://x/a.dmg')).toBe(false)
  })

  it('SPA fallback 的 200 + text/html 视为不存在', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => headResponse({
      headers: { get: (name: string) => (name.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : '162') },
    })))
    expect(await probeDownloadUrl('https://x/a.dmg')).toBe(false)
  })

  it('0 字节文件视为不存在', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => headResponse({
      headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? '0' : null) },
    })))
    expect(await probeDownloadUrl('https://x/a.dmg')).toBe(false)
  })

  it('缺 content-length 时按存在处理', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => headResponse({ headers: { get: () => null } })))
    expect(await probeDownloadUrl('https://x/a.dmg')).toBe(true)
  })

  it('探活用 HEAD 而不是 GET（不下载 160MB 的包）', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: { method?: string }) => headResponse(),
    )
    vi.stubGlobal('fetch', fetchMock)
    await probeDownloadUrl('https://x/a.dmg')
    expect(fetchMock.mock.calls[0]?.[1]?.method).toBe('HEAD')
  })

  it('网络异常 → 不存在，不冒泡', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await probeDownloadUrl('https://x/a.dmg')).toBe(false)
  })
})

describe('fetchReleaseManifest / loadClientDownload', () => {
  it('清单 404 时返回 null', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, text: async () => '' })))
    expect(await fetchReleaseManifest('win')).toBeNull()
  })

  it('网络异常时返回 null 而不是抛错', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    expect(await fetchReleaseManifest('mac')).toBeNull()
  })

  it('清单地址跟随当前站点', () => {
    expect(clientManifestUrl('win')).toBe('https://mao.etarch.cn/uploads/releases/latest.yml')
    expect(clientManifestUrl('mac')).toBe('https://mao.etarch.cn/uploads/releases/latest-mac.yml')
  })

  it('浏览器 + 可读清单 → 返回下载信息；结果只请求一次', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: { method?: string }) => ({
      ok: true,
      headers: { get: (name: string) => (name.toLowerCase() === 'content-length' ? '165966067' : null) },
      text: async () => (init?.method === 'HEAD' ? '' : MAC_MANIFEST),
    }))
    vi.stubGlobal('fetch', fetchMock)
    stubNavigator({
      userAgent: MAC_UA,
      platform: 'MacIntel',
      userAgentData: { getHighEntropyValues: async () => ({ architecture: 'arm' }) },
    })
    const info = await loadClientDownload()
    expect(info!.platform).toBe('mac')
    // 1 次清单 + 2 次探活（arm64 / intel 两个 dmg）
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(fetchMock.mock.calls.filter((call) => call[1]?.method === 'HEAD')).toHaveLength(2)
    await loadClientDownload()
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('清单能读到但 dmg 全 404 → 不显示入口（点下去就是 404 的那种）', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === 'HEAD') return { ok: false, headers: { get: () => null }, text: async () => '' }
      return { ok: true, headers: { get: () => null }, text: async () => MAC_MANIFEST }
    })
    vi.stubGlobal('fetch', fetchMock)
    stubNavigator({
      userAgent: MAC_UA,
      platform: 'MacIntel',
      userAgentData: { getHighEntropyValues: async () => ({ architecture: 'arm' }) },
    })
    expect(await loadClientDownload()).toBeNull()
  })

  it('只有一个架构的 dmg 存在 → 只留那一条，推荐项失效时置空', async () => {
    interface MockResponse { ok: boolean; headers: { get: () => string | null }; text: () => Promise<string> }
    const fetchMock = vi.fn(async (url: string, init?: { method?: string }): Promise<MockResponse> => {
      if (init?.method === 'HEAD') {
        const alive = url.includes('arm64')
        return { ok: alive, headers: { get: () => '165966067' }, text: async () => '' }
      }
      return { ok: true, headers: { get: () => null }, text: async () => MAC_MANIFEST }
    })
    vi.stubGlobal('fetch', fetchMock)
    // 识别到 Intel，但 intel dmg 没上传
    stubNavigator({
      userAgent: MAC_UA,
      platform: 'MacIntel',
      userAgentData: { getHighEntropyValues: async () => ({ architecture: 'x86' }) },
    })
    const info = await loadClientDownload()
    expect(info!.options.map((option) => option.key)).toEqual(['mac-arm64'])
    expect(info!.preferred).toBeNull()
  })

  it('Windows 清单存在但 exe 不在 → 不显示入口', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: { method?: string }) => {
      if (init?.method === 'HEAD') return { ok: false, headers: { get: () => null }, text: async () => '' }
      return { ok: true, headers: { get: () => null }, text: async () => WIN_MANIFEST }
    })
    vi.stubGlobal('fetch', fetchMock)
    stubNavigator({ userAgent: WIN_UA, platform: 'Win32' })
    expect(await loadClientDownload()).toBeNull()
  })

  it('移动端不发请求直接返回 null', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    stubNavigator({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', platform: 'iPhone' })
    expect(await loadClientDownload()).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
