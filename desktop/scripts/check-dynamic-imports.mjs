// 构建后校验：禁止跨 chunk 动态 import 指向 entry chunk。
//
// 背景（2026-12-23 线上 BUG）：Vite 8 / Rolldown 会把「既被静态导入、又被动态 import()」
// 的模块并进 entry chunk，并把动态 import 改写为 import('./index-<hash>.js')。但 entry
// chunk 的导出名是混淆后的（如 `vse as yr`），动态 import 的调用方仍按原导出名取属性
// （如 .getLocalDeviceId / .ElMessage），运行时得到 undefined → TypeError。
// 这类问题开发模式与单测都发现不了（ESM 直接提供原导出名），只会炸在生产构建。
// 真需要按需加载的模块应独立成 chunk；被 entry 吞掉的模块请改静态 import。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 与 vite.config.ts 同源：部署脚本用 MAO_BUILD_OUT_DIR 把产物写进暂存目录（dist.build）
const outDir = process.env.MAO_BUILD_OUT_DIR || 'dist'
const distDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', outDir)
const assetsDir = join(distDir, 'assets')

let html
try {
  html = readFileSync(join(distDir, 'index.html'), 'utf8')
} catch {
  console.error(`[check-dynamic-imports] 未找到 ${outDir}/index.html，请先执行 vite build`)
  process.exit(1)
}

const entryMatch = html.match(/<script[^>]+type="module"[^>]+src="\/assets\/([^"]+\.js)"/)
if (!entryMatch) {
  console.error('[check-dynamic-imports] 无法从 index.html 解析 entry chunk')
  process.exit(1)
}
const entryFile = entryMatch[1]

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const entryRe = new RegExp(`import\\(\\s*[\`'"]\\./${escapeRegExp(entryFile)}[\`'"]\\s*\\)`)

let files
try {
  files = readdirSync(assetsDir).filter((f) => f.endsWith('.js'))
} catch {
  console.error(`[check-dynamic-imports] 未找到 ${outDir}/assets，请先执行 vite build`)
  process.exit(1)
}

const offenders = []
for (const file of files) {
  if (file === entryFile) continue
  const content = readFileSync(join(assetsDir, file), 'utf8')
  if (entryRe.test(content)) offenders.push(file)
}

if (offenders.length > 0) {
  console.error('[check-dynamic-imports] 以下 chunk 动态 import 了 entry chunk（' + entryFile + '）：')
  for (const file of offenders) console.error('  - ' + file)
  console.error('Vite 8/Rolldown 不会为这类模块保留原导出名，运行时按原导出名取值为 undefined（TypeError）。请改为静态 import。')
  process.exit(1)
}
console.log('[check-dynamic-imports] 无跨 chunk 动态 import 指向 entry chunk ✓')
