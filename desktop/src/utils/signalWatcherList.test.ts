import { describe, expect, it } from 'vitest'
import { signalWatcherBucket, signalWatcherToggleFeedback } from './signalWatcherList'

describe('signalWatcherBucket', () => {
  it('ACTIVE 归运行中', () => {
    expect(signalWatcherBucket('ACTIVE')).toBe('active')
  })

  it('PAUSED 归已暂停', () => {
    expect(signalWatcherBucket('PAUSED')).toBe('paused')
  })

  it('DISABLED 归已停用，不进已暂停', () => {
    expect(signalWatcherBucket('DISABLED')).toBe('disabled')
  })

  it('意外状态归已暂停，避免混进运行中', () => {
    expect(signalWatcherBucket('UNKNOWN')).toBe('paused')
  })
})

describe('signalWatcherToggleFeedback', () => {
  it('从已暂停重新启用时切到运行中', () => {
    expect(signalWatcherToggleFeedback('paused', 'ACTIVE')).toEqual({
      tab: 'active',
      message: '哨兵已启用，已切换到运行中',
    })
  })

  it('从已停用重新启用时切到运行中', () => {
    expect(signalWatcherToggleFeedback('disabled', 'ACTIVE')).toEqual({
      tab: 'active',
      message: '哨兵已启用，已切换到运行中',
    })
  })

  it('已在运行中时再启用不切 Tab', () => {
    expect(signalWatcherToggleFeedback('active', 'ACTIVE')).toEqual({ tab: null, message: null })
  })

  it('在运行中暂停时留在当前列表，并说明去向', () => {
    expect(signalWatcherToggleFeedback('active', 'PAUSED')).toEqual({
      tab: null,
      message: '已暂停，可在「已暂停」查看',
    })
  })

  it('在已停用档暂停不提示', () => {
    expect(signalWatcherToggleFeedback('disabled', 'PAUSED')).toEqual({ tab: null, message: null })
  })
})
