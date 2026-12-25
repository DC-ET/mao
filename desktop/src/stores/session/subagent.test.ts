import { describe, expect, it } from 'vitest'
import { createSubagentModule } from './subagent'

/**
 * findSubagentChildId 用于把 delegate / spawn_subagent 工具卡片绑定到对应的子代理会话
 * （desktop/src/components/chat/ToolCallCard.vue 的 childSessionId computed）。
 *
 * agentType 过滤在「没有匹配项」时必须把候选集清空，而不是保留全部候选：
 * 否则指定 agent_type='coder' 的工具卡片会绑到当前唯一在跑的另一个类型（如 reviewer）
 * 的子代理上，点击「查看子代理过程」打开的是错误的会话。
 */
describe('findSubagentChildId 按 agent_type 精确匹配', () => {
  it('指定 agent_type 但没有匹配子代理时返回 null（不得回退到其它类型）', () => {
    const store = createSubagentModule()
    store.setSubagents('12', [
      { id: 101, title: '审阅代码', phase: 'RUNNING', agentType: 'reviewer', taskDescription: '审阅代码' },
    ])

    const found = store.findSubagentChildId('12', {
      runningOnly: true,
      agentType: 'coder',
      task: '实现登录鉴权',
    })

    expect(found).toBeNull()
  })

  it('指定 agent_type 时只在该类型内匹配（存在匹配项则正常返回）', () => {
    const store = createSubagentModule()
    store.setSubagents('12', [
      { id: 101, title: '审阅代码', phase: 'RUNNING', agentType: 'reviewer', taskDescription: '审阅代码' },
      { id: 102, title: '实现登录', phase: 'RUNNING', agentType: 'coder', taskDescription: '实现登录鉴权' },
    ])

    const found = store.findSubagentChildId('12', {
      runningOnly: true,
      agentType: 'coder',
      task: '实现登录鉴权',
    })

    expect(found).toBe(102)
  })
})

/**
 * 同一子代理可能同时挂在主会话桶（REST 递归含边路下子代理）与边路任务桶（创建事件按
 * 直接父会话入桶）。终态/元数据更新必须覆盖全部副本，否则遗留的 RUNNING 副本会让菜单栏
 * 羽毛动画一直书写（托盘菜单不展示子代理，界面上也看不到这条任务）。
 */
describe('同一子代理在多个父缓存桶时的状态同步', () => {
  function duplicated() {
    const store = createSubagentModule()
    store.setSubagents('4717', [{ id: 4800, title: '评审方案', phase: 'RUNNING' }])
    store.addSubagent('4757', { id: 4800, title: '评审方案', phase: 'RUNNING' })
    return store
  }

  it('updateSubagentPhase 更新所有桶里的同一子代理', () => {
    const store = duplicated()
    store.updateSubagentPhase(4800, 'COMPLETED')
    expect(store.getSubagents('4717')[0]?.phase).toBe('COMPLETED')
    expect(store.getSubagents('4757')[0]?.phase).toBe('COMPLETED')
  })

  it('updateSubagentMeta 也更新所有桶', () => {
    const store = duplicated()
    store.updateSubagentMeta(4800, { title: '评审默认 RPS', phase: 'COMPLETED', modelId: 19 })
    for (const key of ['4717', '4757']) {
      const item = store.getSubagents(key)[0]
      expect(item?.phase).toBe('COMPLETED')
      expect(item?.title).toBe('评审默认 RPS')
      expect(item?.modelId).toBe(19)
    }
  })

  it('迟到的 REST 列表快照不得把已终态子代理打回 RUNNING（实时水位优先）', () => {
    const live = new Map<string, 'RUNNING' | 'COMPLETED'>([['4800', 'COMPLETED']])
    const store = createSubagentModule({ getLivePhase: (sid) => live.get(sid) })
    store.setSubagents('4717', [{ id: 4800, title: '评审方案', phase: 'RUNNING' }])
    expect(store.getSubagents('4717')[0]?.phase).toBe('COMPLETED')
  })
})
