import { describe, expect, it } from 'vitest'
import { shouldApplyFetchedSideTaskAgent } from './side-task-agent'

describe('shouldApplyFetchedSideTaskAgent', () => {
  it('列表还没有绑定时，用详情写回', () => {
    expect(shouldApplyFetchedSideTaskAgent(undefined, '5')).toBe(true)
    expect(shouldApplyFetchedSideTaskAgent('', '5')).toBe(true)
  })

  it('列表上的 id 与详情一致时补名称', () => {
    expect(shouldApplyFetchedSideTaskAgent('5', '5')).toBe(true)
  })

  it('请求在途时用户已换成另一个智能体，迟到的详情不盖回', () => {
    expect(shouldApplyFetchedSideTaskAgent('8', '5')).toBe(false)
  })
})
