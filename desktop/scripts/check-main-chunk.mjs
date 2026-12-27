// 构建后校验（技术方案 G1）：mermaid / katex / jszip / exceljs / mammoth / turndown 必须在
// 按需 chunk，不得进首屏主 chunk。
// 注意不能用「chunk 文件名」判断——主 chunk 里会出现动态 import 的 chunk 文件名字符串，
// 这里检查的是库内部独有的字面量（本仓源码不含这些串）。
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 与 vite.config.ts 同源：部署脚本用 MAO_BUILD_OUT_DIR 把产物写进暂存目录（dist.build）
const outDir = process.env.MAO_BUILD_OUT_DIR || 'dist'
const distAssets = resolve(dirname(fileURLToPath(import.meta.url)), '..', outDir, 'assets')

let files
try {
  files = readdirSync(distAssets).filter((f) => /^index-.*\.js$/.test(f))
} catch {
  console.error(`[check-main-chunk] 未找到 ${outDir}/assets，请先执行 vite build`)
  process.exit(1)
}
if (files.length === 0) {
  console.error('[check-main-chunk] 未找到主 chunk（index-*.js）')
  process.exit(1)
}

const FORBIDDEN = [
  'sequenceDiagram',
  // katex 字体名（katex.min.css @font-face 独有）。不能用 'katex-mathml'：selection-quote
  // 的选区跳过选择器（.katex-mathml）也是本仓源码字面量，源码自身就会命中该串，
  // 主 chunk 无论是否真打进 katex 都恒报——守卫只能用库内部独有字面量。
  'KaTeX_Math-Italic',
  // jszip 中央目录错误消息（ArchiveBrowser 动态 import）。冒号前那个空格是 jszip
  // 原文（dist/jszip.min.js），写成无空格版恒不命中——字面量必须与库产物逐字符对齐
  "Can't find end of central directory",
  'Corrupted zip : CRC32 mismatch',
  // exceljs 浏览器包内置同一份 jszip，上面这条同时覆盖它；mammoth 的浏览器版独有串
  'cannot open linked files from a web browser',
  // turndown 构造器参数校验的内部异常文案（html-to-markdown 动态 import，富文本粘贴）。
  // 反引号是 turndown 原文（lib/turndown.es.js），字面量与库产物逐字符对齐
  '`filter` needs to be a string, array, or function',
]

for (const file of files) {
  const content = readFileSync(join(distAssets, file), 'utf8')
  for (const token of FORBIDDEN) {
    if (content.includes(token)) {
      console.error(`[check-main-chunk] 主 chunk ${file} 含 "${token}"：mermaid/katex/jszip/exceljs/mammoth/turndown 进了首屏包`)
      process.exit(1)
    }
  }
}
console.log('[check-main-chunk] 主 chunk 未包含 mermaid/katex/jszip/exceljs/mammoth/turndown 内部字面量 ✓')
