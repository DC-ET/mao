import { defineConfig, type Plugin } from 'vite'
import vue from '@vitejs/plugin-vue'
import legacy from '@vitejs/plugin-legacy'
import { createRequire } from 'node:module'
import fs from 'fs'
import path from 'path'

const rewritePattern = createRequire(import.meta.url)('regexpu-core') as (
  pattern: string,
  flags: string,
  options: { unicodePropertyEscapes: 'transform'; unicodeFlag?: 'transform' },
) => string

// 桌面 Web 兼容 Chromium 61–63：marked、Element Plus 按钮与云项目 slug 校验中的
// Unicode 属性转义（\p{...}，Chrome 64+）不会被 target 降级重写，这里在打包前改写。
const LEGACY_REGEX_MODULES = /(?:node_modules[\\/](?:marked[\\/]lib[\\/]marked\.esm\.js|highlight\.js[\\/](?:lib|es)[\\/]languages[\\/](?:xml|python|haskell)\.js|element-plus[\\/](?:es|lib)[\\/]components[\\/]button[\\/]src[\\/]use-button\.(?:mjs|js))|src[\\/]utils[\\/]cloud-project\.ts)(?:$|\?)/

// Monaco 自带一份 marked（editor.api2 chunk），其中 _punctuation 是运行时拼进 RegExp 的字符串
// （\p{P}\p{S} + u 标志），Babel 无法改写成旧内核可解析的形态；这里替换成保留 u 标志、
// 使用 \u{...} 码点范围的等价字符类（ES6 的 u 标志与码点转义 Chromium 61 已支持）。
const MONACO_MARKED_MODULE = /node_modules[\\/]monaco-editor[\\/]esm[\\/]vs[\\/]base[\\/]common[\\/]marked[\\/]marked\.js(?:$|\?)/
const MONACO_PUNCTUATION_SOURCE = String.raw`const _punctuation = '\\p{P}\\p{S}';`
const MONACO_PUNCTUATION_REPLACEMENT = (() => {
  const expanded = rewritePattern('[\\p{P}\\p{S}]', 'u', { unicodePropertyEscapes: 'transform' })
  if (!expanded.startsWith('[') || !expanded.endsWith(']')) {
    throw new Error('[mao-legacy-unicode-regex] 无法生成 Monaco marked 标点字符类')
  }
  return `const _punctuation = ${JSON.stringify(expanded.slice(1, -1))};`
})()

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
    if (match.index < cursor || isEscaped(source, match.index)) continue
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

function legacyUnicodeRegexPlugin(): Plugin {
  return {
    name: 'mao-legacy-unicode-regex',
    enforce: 'pre',
    transform(code, id) {
      if (MONACO_MARKED_MODULE.test(id)) {
        if (!code.includes(MONACO_PUNCTUATION_SOURCE)) {
          throw new Error('[mao-legacy-unicode-regex] Monaco marked 的 _punctuation 定义发生变化，无法转换')
        }
        return { code: code.replace(MONACO_PUNCTUATION_SOURCE, MONACO_PUNCTUATION_REPLACEMENT), map: null }
      }
      if (!LEGACY_REGEX_MODULES.test(id) || !/\\[pP]\{/.test(code)) return null
      return { code: transformLegacyUnicodeRegex(code), map: null }
    },
  }
}

// https://vite.dev/config/
// 部署脚本用 MAO_BUILD_OUT_DIR 把产物写进暂存目录（dist.build），校验通过后原子化发布；
// 不设置时为默认 dist（本地构建 / electron 打包行为不变）。
const outDir = process.env.MAO_BUILD_OUT_DIR || 'dist'

export default defineConfig({
  build: {
    outDir,
  },
  plugins: [
    legacyUnicodeRegexPlugin(),
    vue(),
    // 旧内网电脑的 Chromium 61–63 支持 ES module 但缺动态 import / import.meta.resolve，
    // 由插件注入的运行时检测回落到 SystemJS legacy chunk；现代浏览器（含 Electron）走现代 chunk。
    legacy({ targets: ['chrome >= 61'] }),
    {
      name: 'generate-version',
      closeBundle() {
        const pkgPath = path.resolve(__dirname, 'package.json')
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'))
        const version = {
          version: pkg.version,
          buildTime: new Date().toISOString()
        }
        const distDir = path.resolve(__dirname, outDir)
        if (!fs.existsSync(distDir)) {
          fs.mkdirSync(distDir, { recursive: true })
        }
        fs.writeFileSync(
          path.resolve(distDir, 'version.json'),
          JSON.stringify(version)
        )
      }
    }
  ],
  // 绝对路径，供 Nginx 部署；/tasks/:id 刷新时避免资源 404
  base: '/',
  resolve: {
    alias: {
      '@mao/contracts': path.resolve(__dirname, '../shared/contracts/src'),
    },
  },
  server: {
    port: 5201
  }
})
