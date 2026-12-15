import { describe, expect, it } from 'vitest'
import { decideNewTaskModel } from './new-task-model'
import { preferenceModelIdFor, toAgentModelPreferenceSnapshot } from './agent-model-preference'

const visible = (ids: number[]) => new Set(ids)

describe('decideNewTaskModel（新建会话模型预填）', () => {
  it('用户手选过：任何情况下都不覆盖（含存在个人偏好）', () => {
    expect(decideNewTaskModel({
      touched: true, preferenceModelId: 6, explicitModelId: 8, agentModelId: 9, visibleModelIds: visible([6, 8, 9]),
    })).toEqual({ action: 'keep' })
    expect(decideNewTaskModel({
      touched: true, preferenceModelId: 6, explicitModelId: 8, agentModelId: 9, visibleModelIds: visible([]),
    })).toEqual({ action: 'keep' })
  })

  it('未手选：个人偏好优先于显式模型与 Agent 默认模型', () => {
    expect(decideNewTaskModel({
      preferenceModelId: 6, explicitModelId: 8, agentModelId: 9, visibleModelIds: visible([6, 8, 9]),
    })).toEqual({ action: 'set', modelId: 6 })
  })

  it('未手选：偏好缺失/为空时按 显式模型 > Agent 默认 > 全局默认 回落', () => {
    expect(decideNewTaskModel({
      preferenceModelId: null, explicitModelId: 8, agentModelId: 9, visibleModelIds: visible([8]),
    })).toEqual({ action: 'set', modelId: 8 })
    expect(decideNewTaskModel({
      preferenceModelId: undefined, explicitModelId: null, agentModelId: 9, visibleModelIds: visible([]),
    })).toEqual({ action: 'set', modelId: 9 })
    expect(decideNewTaskModel({
      preferenceModelId: null, explicitModelId: 7, agentModelId: null, visibleModelIds: visible([]),
    })).toEqual({ action: 'global' })
  })

  it('未手选：显式模型可见时优先用它', () => {
    expect(decideNewTaskModel({
      explicitModelId: 8, agentModelId: 9, visibleModelIds: visible([8]),
    })).toEqual({ action: 'set', modelId: 8 })
  })

  it('未手选：显式模型不可见但等于 Agent 默认模型 → 仍然用它（服务端放行隐藏默认模型）', () => {
    expect(decideNewTaskModel({
      explicitModelId: 9, agentModelId: 9, visibleModelIds: visible([]),
    })).toEqual({ action: 'set', modelId: 9 })
  })

  it('未手选：显式模型不可见且不是 Agent 默认 → 回落到 Agent 默认模型', () => {
    expect(decideNewTaskModel({
      explicitModelId: 8, agentModelId: 9, visibleModelIds: visible([]),
    })).toEqual({ action: 'set', modelId: 9 })
  })

  it('未手选：没有显式模型时用 Agent 默认模型', () => {
    expect(decideNewTaskModel({
      agentModelId: 9, visibleModelIds: visible([1]),
    })).toEqual({ action: 'set', modelId: 9 })
  })

  it('未手选：Agent 没有默认模型 → 用全局默认', () => {
    expect(decideNewTaskModel({
      explicitModelId: 7, agentModelId: null, visibleModelIds: visible([]),
    })).toEqual({ action: 'global' })
  })
})

describe('Agent 模型偏好快照（缓存只保留有效偏好）', () => {
  const base = {
    agentName: 'Agent',
    agentDefaultModelId: null,
    agentDefaultModelName: null,
    modelName: 'gpt-4o',
    modelAvailable: true,
    agentAvailable: true,
  }

  it('开关关闭：偏好分支整体不参与', () => {
    const snapshot = toAgentModelPreferenceSnapshot({
      enabled: false,
      agents: [{ ...base, agentId: 1, modelId: 5 }],
    })
    expect(snapshot.enabled).toBe(false)
    expect(preferenceModelIdFor(snapshot, 1)).toBeNull()
  })

  it('开关开启：只保留 Agent 可用且模型可用的偏好', () => {
    const snapshot = toAgentModelPreferenceSnapshot({
      enabled: true,
      agents: [
        { ...base, agentId: 1, modelId: 5 },
        { ...base, agentId: 2, modelId: 6, modelAvailable: false },
        { ...base, agentId: 3, modelId: 7, agentAvailable: false },
        { ...base, agentId: 4, modelId: null },
      ],
    })
    expect(snapshot.byAgentId).toEqual(new Map([[1, 5]]))
    expect(preferenceModelIdFor(snapshot, 1)).toBe(5)
    expect(preferenceModelIdFor(snapshot, '1')).toBe(5)
    expect(preferenceModelIdFor(snapshot, 2)).toBeNull()
    expect(preferenceModelIdFor(snapshot, 3)).toBeNull()
    expect(preferenceModelIdFor(snapshot, 4)).toBeNull()
    expect(preferenceModelIdFor(snapshot, null)).toBeNull()
  })

  it('响应为空/缺字段：返回空快照', () => {
    expect(toAgentModelPreferenceSnapshot(null).byAgentId.size).toBe(0)
    expect(toAgentModelPreferenceSnapshot(undefined).enabled).toBe(false)
    expect(toAgentModelPreferenceSnapshot({ enabled: true, agents: [] }).byAgentId.size).toBe(0)
  })
})
