import { describe, expect, it } from 'vitest'
import { isSingleNamePrefixMatch } from './quick-command-match'

describe('isSingleNamePrefixMatch（输入框 Enter 回填判据）', () => {
  it('唯一且名称以前缀开头：回填', () => {
    expect(isSingleNamePrefixMatch([{ name: 'run_plan_goal' }], 'run')).toBe(true)
    expect(isSingleNamePrefixMatch([{ name: 'Run_Plan_Goal' }], 'RUN')).toBe(true)
    expect(isSingleNamePrefixMatch([{ name: 'run_plan_goal' }], '  run  ')).toBe(true)
  })

  it('多条命中不回填（用户仍需用方向键挑选）', () => {
    expect(isSingleNamePrefixMatch([{ name: 'run_plan_goal' }, { name: 'run_review' }], 'run')).toBe(false)
  })

  it('只有描述命中不算唯一指向：名称不是前缀就回填不了', () => {
    expect(isSingleNamePrefixMatch([{ name: 'deploy_check' }], 'run')).toBe(false)
  })

  it('过滤词为空 / 无条目不回填', () => {
    expect(isSingleNamePrefixMatch([{ name: 'run_plan_goal' }], '')).toBe(false)
    expect(isSingleNamePrefixMatch([{ name: 'run_plan_goal' }], '   ')).toBe(false)
    expect(isSingleNamePrefixMatch([], 'run')).toBe(false)
  })
})
