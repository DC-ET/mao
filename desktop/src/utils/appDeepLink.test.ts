// @vitest-environment jsdom
/**
 * 会话深链契约的渲染层实现，与 Electron 主进程实现对拍（技术方案 2026-12-26 §4.1）。
 *
 * 两份实现无法共享代码（一端 CommonJS、一端 ESM），规则一旦单侧漂移，同一个链接会在
 * 桌面壳与网页上得到不同的解释。这里用 Electron 模块导出的对照样例把两份逐条对拍锁死，
 * 并断言两处正则字面一致。
 */
import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { DEEP_LINK_PATTERN, parseAppDeepLink } from './appDeepLink'

const requireCjs = createRequire(import.meta.url)
const electronDeepLink = requireCjs('../../electron/appDeepLink.cjs') as {
  DEEP_LINK_PATTERN: RegExp
  DEEP_LINK_SAMPLES: ReadonlyArray<{ raw: string; sessionId: string | null }>
  parseAppDeepLink: (raw: unknown) => number | null
}

describe('会话深链契约：渲染层与 Electron 主进程对拍', () => {
  it('两处正则字面一致', () => {
    expect(DEEP_LINK_PATTERN.source).toBe(electronDeepLink.DEEP_LINK_PATTERN.source)
    expect(DEEP_LINK_PATTERN.flags).toBe(electronDeepLink.DEEP_LINK_PATTERN.flags)
  })

  it('对照样例全表：两份实现结果一致，且与样例期望一致', () => {
    // 样例表本身要覆盖「命中 / 不命中」两类，防止样例被误改成只剩一种
    const hits = electronDeepLink.DEEP_LINK_SAMPLES.filter((s) => s.sessionId != null)
    const misses = electronDeepLink.DEEP_LINK_SAMPLES.filter((s) => s.sessionId == null)
    expect(hits.length).toBeGreaterThanOrEqual(4)
    expect(misses.length).toBeGreaterThanOrEqual(10)

    for (const { raw, sessionId } of electronDeepLink.DEEP_LINK_SAMPLES) {
      const renderer = parseAppDeepLink(raw)
      expect(renderer, `渲染层样例 ${JSON.stringify(raw)}`).toBe(sessionId)
      expect(
        electronDeepLink.parseAppDeepLink(raw),
        `Electron 样例 ${JSON.stringify(raw)}`,
      ).toBe(sessionId == null ? null : Number(sessionId))
    }
  })

  it('非字符串输入一律不命中', () => {
    for (const raw of [null, undefined, 0, 123, {}, ['mao://tasks/1'], true]) {
      expect(parseAppDeepLink(raw)).toBeNull()
      expect(electronDeepLink.parseAppDeepLink(raw)).toBeNull()
    }
  })
})
