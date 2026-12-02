import { readFileSync } from 'node:fs'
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

describe('边路任务重进会话保留智能体', () => {
  const taskView = readFileSync(new URL('../views/task/TaskView.vue', import.meta.url), 'utf8')
  const loadSession = taskView.slice(
    taskView.indexOf('async function loadSession'),
    taskView.indexOf('async function navigateToLatestSession'),
  )

  it('loadSession 用 refreshSideTasks 写回列表，不再整表替换丢掉 agentId', () => {
    expect(loadSession).toContain('sessionStore.refreshSideTasks(sid)')
    expect(loadSession).not.toContain('sessionStore.setSideTasks')
    expect(loadSession).not.toContain('/side-tasks')
  })
})
