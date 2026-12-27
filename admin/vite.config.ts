import { defineConfig, loadEnv, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import legacy from '@vitejs/plugin-legacy'
import { createRequire } from 'node:module'
import path from 'path'

const rewritePattern = createRequire(import.meta.url)('regexpu-core') as (
  pattern: string,
  flags: string,
  options: { unicodePropertyEscapes: 'transform'; unicodeFlag: 'transform' },
) => string

// 管理后台兼容 Chromium 61–63：marked、highlight.js（xml/python/haskell）与
// Element Plus 按钮里用了 Unicode 属性转义（\p{...}，Chrome 64+）。
// Oxc/esbuild 的 target 降级不会重写正则字面量或运行时拼出来的 RegExp 字符串，
// 这里在打包前把相关字面量改写成等价的 ES5 字符范围。
const LEGACY_REGEX_MODULES = /node_modules[\\/](?:marked[\\/]lib[\\/]marked\.esm\.js|highlight\.js[\\/](?:lib|es)[\\/]languages[\\/](?:xml|python|haskell)\.js|element-plus[\\/](?:es|lib)[\\/]components[\\/]button[\\/]src[\\/]use-button\.(?:mjs|js))(?:$|\?)/

function isEscaped(source: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i--) slashes += 1
  return slashes % 2 === 1
}

function transformLegacyUnicodeRegex(source: string): string {
  const propertyEscape = /\\[pP]\{[A-Za-z0-9_]+\}/g
  let output = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = propertyEscape.exec(source))) {
    if (match.index < cursor) continue
    // 字符串字面量里的双反斜杠（如 highlight.js haskell 的 '(\\p{S}|\\p{P})'）单独处理
    if (isEscaped(source, match.index)) continue
    const lineStart = source.lastIndexOf('\n', match.index) + 1
    let start = -1
    for (let i = match.index - 1; i >= lineStart; i--) {
      if (source[i] === '/' && !isEscaped(source, i)) {
        start = i
        break
      }
    }
    let end = -1
    if (start >= 0) {
      for (let i = start + 1; i < source.length && source[i] !== '\n'; i++) {
        if (source[i] === '/' && !isEscaped(source, i)) {
          end = i
          break
        }
      }
    }
    if (start < 0 || end < 0 || end < match.index) {
      throw new Error(`[mao-legacy-unicode-regex] 无法定位含 Unicode 属性转义的正则字面量（offset ${match.index}）`)
    }
    let flagsEnd = end + 1
    while (flagsEnd < source.length && /[a-z]/.test(source[flagsEnd])) flagsEnd += 1
    const flags = source.slice(end + 1, flagsEnd)
    const pattern = source.slice(start + 1, end)
    if (!flags.includes('u') || !/\\[pP]\{/.test(pattern)) {
      throw new Error(`[mao-legacy-unicode-regex] 正则字面量格式不符合预期（offset ${match.index}）`)
    }
    const rewritten = rewritePattern(pattern, flags, {
      unicodePropertyEscapes: 'transform',
      unicodeFlag: 'transform',
    })
    output += `${source.slice(cursor, start)}/${rewritten}/${flags.replace(/u/g, '')}`
    cursor = flagsEnd
    propertyEscape.lastIndex = flagsEnd
  }
  return output + source.slice(cursor)
}

function transformHaskellSymbolString(source: string): string {
  const haskellPattern = '(\\p{S}|\\p{P})'
  const rewritten = rewritePattern(haskellPattern, 'u', {
    unicodePropertyEscapes: 'transform',
    unicodeFlag: 'transform',
  })
  return source.replace("'(\\\\p{S}|\\\\p{P})'", JSON.stringify(rewritten))
}

function legacyUnicodeRegexPlugin(): Plugin {
  return {
    name: 'mao-legacy-unicode-regex',
    enforce: 'pre',
    transform(code, id) {
      if (!LEGACY_REGEX_MODULES.test(id) || !/\\[pP]\{/.test(code)) return null
      const next = id.includes('highlight.js') && id.includes('haskell.js')
        ? transformHaskellSymbolString(code)
        : code
      return { code: transformLegacyUnicodeRegex(next), map: null }
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  return {
    base: '/admin/',
    // 部署脚本用 MAO_BUILD_OUT_DIR 把产物写进暂存目录（dist.build），校验通过后原子化发布；
    // 不设置时为默认 dist（本地构建行为不变）。
    build: {
      outDir: process.env.MAO_BUILD_OUT_DIR || 'dist',
    },
    plugins: [
      legacyUnicodeRegexPlugin(),
      vue(),
      // 旧内网电脑的 Chromium 61–63 支持 ES module 但缺动态 import / import.meta.resolve，
      // 由插件注入的运行时检测回落到 SystemJS legacy chunk；现代浏览器仍走现代 chunk。
      legacy({ targets: ['chrome >= 61'] }),
    ],
    resolve: {
      alias: {
        '@mao/contracts': path.resolve(__dirname, '../shared/contracts/src'),
      },
    },
    server: {
      port: 5200,
      proxy: {
        '/api': {
          target: env.MAO_API_PROXY || 'http://localhost:9080',
          changeOrigin: true,
          // 浮窗助手 SDK 的 /api/ws/stream WebSocket 走同源代理，必须开升级
          ws: true,
        },
        // 浮窗助手 SDK 产物：desktop dev server（:5201）由 public/ 提供；生产由 Nginx location / 直出
        '/embed': {
          target: 'http://localhost:5201',
          changeOrigin: true,
        },
      },
    },
  }
})
