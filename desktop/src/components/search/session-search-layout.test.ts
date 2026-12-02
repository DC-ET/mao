import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const src = readFileSync(new URL('./SessionSearchPopover.vue', import.meta.url), 'utf8')
const openApiSrc = readFileSync(new URL('../../views/settings/OpenApiView.vue', import.meta.url), 'utf8')
const signalWatchersSrc = readFileSync(new URL('../../views/settings/SignalWatchersView.vue', import.meta.url), 'utf8')

describe('会话搜索日期与移动端滚动回归', () => {
  it('默认最近 7 天，清空或超过 7 天不发请求', () => {
    expect(src).toContain('v-model="dateRange"')
    expect(src).toContain('type="daterange"')
    expect(src).toContain('默认最近 7 天，可改选任意历史区间')
    expect(src).toContain('dateRange.value = defaultSessionSearchRange()')
    expect(src).toContain('isValidSessionSearchRange(dateRange.value)')
    expect(src).toContain('请选择时间范围（最多 7 个自然日）')
    expect(src).toContain('class="search-submit"')
    expect(src).toContain('function submitSearch()')
    expect(src).toContain('搜索繁忙，请点「搜索」重试')
    expect(src).toContain('dateFrom: range[0]')
    expect(src).toContain('dateTo: range[1]')
  })

  it('移动端弹窗是唯一滚动容器，使用动态视口高度', () => {
    const mediaAt = src.indexOf('@media (max-width: 768px), (pointer: coarse)')
    expect(mediaAt).toBeGreaterThan(-1)
    const media = src.slice(mediaAt)
    expect(media).toContain('max-height: calc(100dvh - 24px)')
    expect(media).toContain('overflow-y: auto')
    expect(media).toContain('-webkit-overflow-scrolling: touch')
    expect(media).toContain('overscroll-behavior: contain')
    expect(media).toContain('.session-search-dialog .search-body')
    expect(media).toContain('max-height: none')
    expect(media).toContain('overflow: visible')
  })

  it('设置页指定会话搜索默认最近 7 天，并限定当前 Agent 的主会话', () => {
    for (const view of [openApiSrc, signalWatchersSrc]) {
      expect(view).toContain('v-model="sessionSearchDateRange"')
      expect(view).toContain('sessionSearchDateRange.value = defaultSessionSearchRange()')
      expect(view).toContain('isValidSessionSearchRange(range)')
      expect(view).toContain('dateFrom: range[0]')
      expect(view).toContain('dateTo: range[1]')
      expect(view).toContain("sessionType: 'NORMAL'")
      expect(view).toContain('range == null')
    }
    expect(openApiSrc).toContain('agentId: triggerForm.value.agentId')
    expect(openApiSrc).toContain('function onTriggerAgentChange(): void')
    expect(signalWatchersSrc).toContain('agentId: form.agentId')
  })
})
