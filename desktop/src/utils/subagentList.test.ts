import { describe, expect, it } from 'vitest'
import type { SubagentItem } from '../stores/session/types'
import {
  DEFAULT_SUBAGENT_PREVIEW,
  formatSubagentTooltip,
  isDifferentSubagentDataset,
  sliceVisibleSubagents,
  sortSubagents,
} from './subagentList'

function makeItem(partial: Partial<SubagentItem> & { id: number }): SubagentItem {
  return {
    title: `子代理 ${partial.id}`,
    phase: 'COMPLETED',
    agentType: 'worker',
    ...partial,
  }
}

describe('subagentList utils', () => {
  it('按活跃 > 失败 > 其余排序，且同类保持原有顺序', () => {
    const items: SubagentItem[] = [
      makeItem({ id: 1, phase: 'COMPLETED' }),
      makeItem({ id: 2, phase: 'FAILED' }),
      makeItem({ id: 3, phase: 'RUNNING' }),
      makeItem({ id: 4, phase: 'CANCELLED' }),
      makeItem({ id: 5, phase: 'WAITING_APPROVAL' }),
      makeItem({ id: 6, phase: 'FAILED' }),
      makeItem({ id: 7, phase: 'COMPLETED' }),
    ]

    expect(sortSubagents(items).map(i => i.id)).toEqual([3, 5, 2, 6, 1, 4, 7])
  })

  it('默认折展保留前 5 条；运行中超过 5 条时全部露出不隐藏活跃项', () => {
    const eightDone = Array.from({ length: 8 }, (_, i) => makeItem({ id: i + 1 }))
    const collapsed = sliceVisibleSubagents(eightDone, false, DEFAULT_SUBAGENT_PREVIEW)
    expect(collapsed.visible.map(i => i.id)).toEqual([1, 2, 3, 4, 5])
    expect(collapsed.hiddenCount).toBe(3)
    expect(collapsed.canToggle).toBe(true)

    const expanded = sliceVisibleSubagents(eightDone, true, DEFAULT_SUBAGENT_PREVIEW)
    expect(expanded.visible.length).toBe(8)
    expect(expanded.hiddenCount).toBe(0)
    expect(expanded.canToggle).toBe(true)

    const sevenRunningPlusTwoDone = [
      ...Array.from({ length: 7 }, (_, i) => makeItem({ id: i + 1, phase: 'RUNNING' })),
      makeItem({ id: 8, phase: 'COMPLETED' }),
      makeItem({ id: 9, phase: 'COMPLETED' }),
    ]
    const slice = sliceVisibleSubagents(sevenRunningPlusTwoDone, false, DEFAULT_SUBAGENT_PREVIEW)
    expect(slice.visible.map(i => i.id)).toEqual([1, 2, 3, 4, 5, 6, 7])
    expect(slice.hiddenCount).toBe(2)
    expect(slice.canToggle).toBe(true)
  })

  it('tooltip 拼接标题、角色、状态与截断后的任务描述', () => {
    const shortTip = formatSubagentTooltip(
      makeItem({ id: 1, title: '调研权限隔离', agentType: 'explorer', phase: 'COMPLETED' }),
    )
    expect(shortTip).toBe('调研权限隔离 · explorer · 已完成')

    const longDesc = '甲'.repeat(180)
    const longTip = formatSubagentTooltip(
      makeItem({ id: 2, title: '整理交底书', agentType: 'worker', phase: 'RUNNING', taskDescription: `  ${longDesc}  ` }),
    )
    expect(longTip.startsWith('整理交底书 · worker · 运行中\n')).toBe(true)
    expect(longTip.endsWith('…')).toBe(true)
    expect(longTip.split('\n')[1].length).toBe(161)
  })

  it('通过 ID 交集判断是否为不同主会话的数据集', () => {
    expect(isDifferentSubagentDataset([], [1, 2])).toBe(false)
    expect(isDifferentSubagentDataset([1, 2], [3, 1, 2])).toBe(false)
    expect(isDifferentSubagentDataset([1, 2], [10, 11])).toBe(true)
    expect(isDifferentSubagentDataset([1, 2], [])).toBe(true)
  })
})

describe('第七轮审查：子代理 tooltip 任务描述摘录截断不断代理对', () => {
  const bugIt = it

  bugIt('160 码元切点落在 emoji 中间时不得留下孤立代理', () => {
    const desc = 'x'.repeat(159) + '🎉' + 'y'.repeat(20)
    const tip = formatSubagentTooltip(makeItem({ id: 99, taskDescription: desc }))
    const excerpt = tip.split('\n')[1] ?? ''
    const hasLone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(excerpt)
    expect(hasLone).toBe(false)
  })

  it('对照组：无 emoji 的超长描述仍截断并加省略号', () => {
    const desc = 'x'.repeat(200)
    const tip = formatSubagentTooltip(makeItem({ id: 100, taskDescription: desc }))
    const excerpt = tip.split('\n')[1] ?? ''
    expect(excerpt.endsWith('…')).toBe(true)
    expect(excerpt.length).toBeLessThanOrEqual(161)
  })
})
