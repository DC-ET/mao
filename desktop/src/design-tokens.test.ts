// 设计令牌守卫：组件里引用的每个 --aw-* / --panel-* 必须真的在 style.css 定义过。
//
// 背景（0.0.515 修复的用户可见 bug）：`设置 → 服务器` 的状态卡写成
// `background: var(--aw-bg, #fbfbfc)`，而 `--aw-bg` 从未定义——回退值恒生效，
// 暗色主题下这张卡渲染成近纯白，配暗色文字既刺眼又读不清。亮色主题下回退值
// 恰好接近羊皮纸底，所以只在暗色档暴露。
//
// 这类 bug 静态可判、挂载组件测不出来（jsdom 的 getComputedStyle 不解析 var()），
// 因此这里用全仓扫描：任何 .vue / .css 引用了未定义令牌就失败——带回退值的写法
// 同样算失败，回退值正是掩盖问题的元凶。
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SRC = fileURLToPath(new URL('.', import.meta.url))

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue
      walk(full, out)
    } else if (/\.(vue|css)$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

const files = walk(SRC)

/** 全仓定义的 --aw-* / --panel-* 令牌（style.css 的 :root + [data-theme="dark"] 都算）。 */
const DEFINED = new Set<string>()
for (const file of files) {
  for (const m of readFileSync(file, 'utf8').matchAll(/(--(?:aw|panel)-[A-Za-z0-9-]+)\s*:/g)) {
    DEFINED.add(m[1])
  }
}

/** 引用但未定义的令牌：文件 → 令牌名集合。 */
const UNDEFINED = new Map<string, Set<string>>()
for (const file of files) {
  const refs = [...readFileSync(file, 'utf8').matchAll(/var\(\s*(--(?:aw|panel)-[A-Za-z0-9-]+)/g)]
  const missing = new Set(refs.map((m) => m[1]).filter((name) => !DEFINED.has(name)))
  if (missing.size > 0) UNDEFINED.set(file.slice(SRC.length), missing)
}

/** 左栏曾自持的 --sb-* 令牌层（亮/暗各一份拷贝）：收口后不应再有定义或引用。 */
const SB_LEFTOVERS: string[] = []
for (const file of files) {
  const text = readFileSync(file, 'utf8')
  if (/--sb-[A-Za-z0-9-]+\s*:/.test(text) || /var\(\s*--sb-/.test(text)) {
    SB_LEFTOVERS.push(file.slice(SRC.length))
  }
}

describe('--aw-* 设计令牌', () => {
  it('style.css 定义了令牌（扫描本身没走空）', () => {
    expect(DEFINED.size).toBeGreaterThan(50)
    expect(files.length).toBeGreaterThan(50)
  })

  it('没有组件引用未定义的令牌（含带回退值的写法）', () => {
    const report = [...UNDEFINED].map(([file, tokens]) => `${file}: ${[...tokens].join(', ')}`)
    expect(report).toEqual([])
  })

  it('面板语义层是三栏唯一来源：不再有平行的 --sb-* 令牌', () => {
    expect(SB_LEFTOVERS).toEqual([])
  })

  it('设置 → 服务器状态卡底色用随主题切换的 --aw-canvas-parchment', () => {
    const view = readFileSync(join(SRC, 'views/settings/ServerSettingsView.vue'), 'utf8')
    const rule = view.slice(view.indexOf('.server-status {'))
    const body = rule.slice(0, rule.indexOf('}'))
    expect(body).toContain('background: var(--aw-canvas-parchment)')
    // 亮色回退值会盖掉暗色主题
    expect(body).not.toMatch(/var\(\s*--aw-(bg|canvas)\b[^)]*,\s*#/)
  })
})
