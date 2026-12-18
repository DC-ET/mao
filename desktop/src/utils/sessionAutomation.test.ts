import { describe, expect, it } from 'vitest'
import {
  formatCompactDateTime,
  formatIntervalCompact,
  resolveWatcherSessionRelation,
  sortSessionScheduledTasks,
  sortSessionSignalWatchers,
  summarizeScheduledTasks,
  summarizeSignalWatchers,
} from './sessionAutomation'

describe('sessionAutomation 工具函数', () => {
  it('resolveWatcherSessionRelation 正确区分指定会话 / 复用会话 / 触发本会话', () => {
    expect(resolveWatcherSessionRelation({ triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 42, reuseSessionId: null }, 42)).toBe('specified')
    expect(resolveWatcherSessionRelation({ triggerMode: 'REUSE_SESSION', specifiedSessionId: null, reuseSessionId: 42 }, 42)).toBe('reuse')
    expect(resolveWatcherSessionRelation({ triggerMode: 'NEW_SESSION', specifiedSessionId: null, reuseSessionId: null }, 42)).toBe('triggered')
    expect(resolveWatcherSessionRelation({ triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 99, reuseSessionId: null }, 42)).toBe('triggered')
  })

  it('sortSessionScheduledTasks 按 启用中 > 已暂停 > 已完结 排序，同档按最近触发优先', () => {
    const sorted = sortSessionScheduledTasks([
      { id: 1, finished: 1, status: 'ACTIVE', nextFireTime: null },
      { id: 2, finished: 0, status: 'PAUSED', nextFireTime: '2026-12-20 09:00:00' },
      { id: 3, finished: 0, status: 'ACTIVE', nextFireTime: '2026-12-19 10:00:00' },
      { id: 4, finished: 0, status: 'ACTIVE', nextFireTime: '2026-12-19 08:00:00' },
    ])
    expect(sorted.map((t) => t.id)).toEqual([4, 3, 2, 1])
  })

  it('summarizeScheduledTasks 返回正确计数与徽标语义', () => {
    expect(summarizeScheduledTasks([])).toMatchObject({ total: 0, pillText: '', pillTone: 'muted' })
    expect(summarizeScheduledTasks([
      { finished: 0, status: 'ACTIVE' },
      { finished: 0, status: 'PAUSED' },
    ])).toMatchObject({ total: 2, active: 1, paused: 1, pillText: '1/2 启用', pillTone: 'green' })
    expect(summarizeScheduledTasks([{ finished: 0, status: 'PAUSED' }])).toMatchObject({ pillText: '1 暂停', pillTone: 'amber' })
    expect(summarizeScheduledTasks([{ finished: 1, status: 'ACTIVE' }])).toMatchObject({ pillText: '1 完结', pillTone: 'muted' })
  })

  it('sortSessionSignalWatchers 将异常停用置顶提醒，其次运行中、最后已暂停', () => {
    const sorted = sortSessionSignalWatchers([
      { id: 1, status: 'PAUSED' },
      { id: 2, status: 'ACTIVE' },
      { id: 3, status: 'DISABLED' },
    ])
    expect(sorted.map((w) => w.id)).toEqual([3, 2, 1])
  })

  it('summarizeSignalWatchers 准确聚合异常停用 / 监控中 / 暂停', () => {
    expect(summarizeSignalWatchers([])).toMatchObject({ total: 0, pillText: '', pillTone: 'muted' })
    expect(summarizeSignalWatchers([{ status: 'ACTIVE' }, { status: 'DISABLED' }])).toMatchObject({
      pillText: '1 监控 · 1 停用',
      pillTone: 'red',
    })
    expect(summarizeSignalWatchers([{ status: 'ACTIVE' }])).toMatchObject({ pillText: '1 监控', pillTone: 'green' })
    expect(summarizeSignalWatchers([{ status: 'PAUSED' }])).toMatchObject({ pillText: '1 暂停', pillTone: 'amber' })
  })

  it('formatCompactDateTime 与 formatIntervalCompact 输出紧凑易读文案', () => {
    expect(formatCompactDateTime('2026-12-19 09:05:00')).toBe('12/19 09:05')
    expect(formatCompactDateTime(null)).toBe('—')
    expect(formatIntervalCompact(15)).toBe('每 15 分钟')
    expect(formatIntervalCompact(60)).toBe('每 1 小时')
    expect(formatIntervalCompact(90)).toBe('每 1 时 30 分')
    expect(formatIntervalCompact(1440)).toBe('每 1 天')
  })
})
