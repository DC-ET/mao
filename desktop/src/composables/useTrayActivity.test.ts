import { describe, expect, it } from 'vitest'
import { anySessionRunning } from './useTrayActivity'

describe('anySessionRunning', () => {
  const empty = {
    sessionEntities: [] as Array<[string, { phase?: 'IDLE' | 'RUNNING' | 'WAITING_APPROVAL' }]>,
    sideTaskCache: [] as Array<[string, Array<{ phase?: 'IDLE' | 'RUNNING' }>]>,
    subagentCache: [] as Array<[string, Array<{ phase?: 'COMPLETED' | 'RUNNING' }>]>,
  }

  it('没有任何会话时不动画', () => {
    expect(anySessionRunning(empty)).toBe(false)
  })

  it('主会话执行中、等审批、收尾中都算在跑', () => {
    expect(anySessionRunning({
      ...empty,
      sessionEntities: [['1', { phase: 'RUNNING' }]],
    })).toBe(true)
    expect(anySessionRunning({
      ...empty,
      sessionEntities: [['1', { phase: 'WAITING_APPROVAL' }]],
    })).toBe(true)
  })

  it('主会话已结束、边路任务还在跑时保持动画', () => {
    expect(anySessionRunning({
      ...empty,
      sessionEntities: [['1', { phase: 'IDLE' }]],
      sideTaskCache: [['1', [{ phase: 'RUNNING' }]]],
    })).toBe(true)
  })

  it('只剩已完成的子代理时停下来', () => {
    expect(anySessionRunning({
      ...empty,
      sessionEntities: [['1', { phase: 'IDLE' }]],
      subagentCache: [['1', [{ phase: 'COMPLETED' }]]],
    })).toBe(false)
  })
})
