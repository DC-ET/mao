// 回归：消息气泡时间戳改用精简格式（formatMessageTime）。
// 原先一律 yyyy-MM-dd HH:mm:ss（19 字符），今天的消息也带完整日期，与左侧任务栏的相对时间口径不一致；
// 完整时间仍由调用方放进 title，格式本身不变（formatDateTime 未改）。
import { describe, expect, it } from 'vitest'
import { formatDateTime, formatMessageTime } from './datetime'

function at(y: number, m: number, d: number, hh = 0, mm = 0): Date {
  return new Date(y, m - 1, d, hh, mm, 0)
}

describe('formatMessageTime', () => {
  const now = new Date()

  it('今天只显示 HH:mm', () => {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 5)
    expect(formatMessageTime(today)).toBe('09:05')
  })

  it('昨天显示「昨天 HH:mm」', () => {
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 7)
    expect(formatMessageTime(yesterday)).toBe('昨天 23:07')
  })

  it('本年更早的日期显示 MM-DD HH:mm', () => {
    // 取本年 1 月 1 日；若今天就是 1 月 1 日则改用去年，避免撞「今天 / 昨天」分支
    const sameYear = now.getMonth() === 0 && now.getDate() === 1
    const target = sameYear ? at(now.getFullYear() - 1, 12, 31, 8, 30) : at(now.getFullYear(), 1, 1, 8, 30)
    expect(formatMessageTime(target)).toBe(sameYear ? `${now.getFullYear() - 1}-12-31 08:30` : '01-01 08:30')
  })

  it('跨年显示完整日期', () => {
    const target = at(now.getFullYear() - 2, 6, 15, 12, 0)
    expect(formatMessageTime(target)).toBe(`${now.getFullYear() - 2}-06-15 12:00`)
  })

  it('空值与非法值行为与 formatDateTime 一致', () => {
    expect(formatMessageTime(null)).toBe('')
    expect(formatMessageTime('')).toBe('')
    expect(formatMessageTime('不是时间')).toBe('不是时间')
    expect(formatDateTime('不是时间')).toBe('不是时间')
  })

  it('接受与 formatDateTime 相同的字符串形态（空格分隔 / ISO）', () => {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 20)
    const spaced = formatDateTime(today) // yyyy-MM-dd HH:mm:ss
    expect(formatMessageTime(spaced)).toBe('10:20')
    expect(formatMessageTime(today.toISOString())).toBe('10:20')
  })
})
