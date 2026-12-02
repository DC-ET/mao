import { describe, expect, it } from 'vitest'
import type { SideTaskItem } from '../stores/session/types'
import {
  DEFAULT_SIDE_TASK_PREVIEW,
  isDifferentSideTaskDataset,
  sliceVisibleSideTasks,
} from './sideTaskList'

function makeTask(id: number, phase: SideTaskItem['phase'] = 'COMPLETED'): SideTaskItem {
  return { id, title: `边路 ${id}`, phase }
}

describe('sideTaskList utils', () => {
  it('不超过 5 条时全部直出，不显示折展开关', () => {
    const list = [makeTask(1), makeTask(2), makeTask(3), makeTask(4), makeTask(5)]
    const res = sliceVisibleSideTasks(list, false, DEFAULT_SIDE_TASK_PREVIEW)
    expect(res.visible.map(t => t.id)).toEqual([1, 2, 3, 4, 5])
    expect(res.hiddenCount).toBe(0)
    expect(res.canToggle).toBe(false)
  })

  it('超过 5 条时默认收起历史项，但保留后排运行中的边路任务并维持原相对顺序', () => {
    const list = [
      makeTask(1, 'COMPLETED'),
      makeTask(2, 'COMPLETED'),
      makeTask(3, 'COMPLETED'),
      makeTask(4, 'COMPLETED'),
      makeTask(5, 'COMPLETED'),
      makeTask(6, 'COMPLETED'),
      makeTask(7, 'RUNNING'),
      makeTask(8, 'WAITING_APPROVAL'),
    ]
    const collapsed = sliceVisibleSideTasks(list, false, DEFAULT_SIDE_TASK_PREVIEW)
    expect(collapsed.visible.map(t => t.id)).toEqual([1, 2, 3, 7, 8])
    expect(collapsed.hiddenCount).toBe(3)
    expect(collapsed.canToggle).toBe(true)

    const expanded = sliceVisibleSideTasks(list, true, DEFAULT_SIDE_TASK_PREVIEW)
    expect(expanded.visible.map(t => t.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(expanded.hiddenCount).toBe(0)
    expect(expanded.canToggle).toBe(true)
  })

  it('活跃边路任务超过 5 条时全部露出不隐藏', () => {
    const list = [
      ...Array.from({ length: 6 }, (_, i) => makeTask(i + 1, 'RUNNING')),
      makeTask(7, 'COMPLETED'),
      makeTask(8, 'COMPLETED'),
    ]
    const collapsed = sliceVisibleSideTasks(list, false, DEFAULT_SIDE_TASK_PREVIEW)
    expect(collapsed.visible.map(t => t.id)).toEqual([1, 2, 3, 4, 5, 6])
    expect(collapsed.hiddenCount).toBe(2)
    expect(collapsed.canToggle).toBe(true)
  })

  it('通过 ID 交集判断是否为不同主会话的数据集', () => {
    expect(isDifferentSideTaskDataset([], [1, 2])).toBe(false)
    expect(isDifferentSideTaskDataset([1, 2], [3, 1])).toBe(false)
    expect(isDifferentSideTaskDataset([1, 2], [9, 10])).toBe(true)
    expect(isDifferentSideTaskDataset([1, 2], [])).toBe(true)
  })
})
