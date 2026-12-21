import { describe, expect, it } from 'vitest'
import {
  hasOwnPendingApproval,
  hasOwnPendingQuestion,
  hasTreePendingApproval,
  hasTreePendingQuestion,
  sessionPendingKind,
  tabPendingKind,
  type PendingSignalsStoreLike,
} from './sessionPendingSignals'

/** 构造最小 store 面：实时审批计数 / 实时提问列表 / 会话实体 / 边路缓存 / 根键反查。 */
function makeStore(overrides: Partial<PendingSignalsStoreLike> = {}): PendingSignalsStoreLike {
  return {
    sessionPendingApprovals: new Map(),
    sessionPendingQuestions: new Map(),
    getSessionEntity: () => null,
    getSideTasks: () => [],
    findSideTaskRootKey: () => null,
    ...overrides,
  }
}

describe('sessionPendingSignals 自身口径', () => {
  it('实时审批计数 > 0 判待审批，实时提问列表非空判待回答', () => {
    const store = makeStore({
      sessionPendingApprovals: new Map([['7', 2]]),
      sessionPendingQuestions: new Map([['9', [{ requestId: 'r1' }]]]),
    })
    expect(hasOwnPendingApproval(store, '7')).toBe(true)
    expect(hasOwnPendingApproval(store, '9')).toBe(false)
    expect(hasOwnPendingQuestion(store, '9')).toBe(true)
    expect(hasOwnPendingQuestion(store, '7')).toBe(false)
  })

  it('实时态为空时回退会话实体 VO 自身字段（刷新后恢复）', () => {
    const store = makeStore({
      getSessionEntity: sid => sid === '7'
        ? { pendingApprovalCount: 1, pendingQuestionCount: 0 }
        : { pendingApprovalCount: 0, pendingQuestionCount: 3 },
    })
    expect(hasOwnPendingApproval(store, '7')).toBe(true)
    expect(hasOwnPendingQuestion(store, '7')).toBe(false)
    expect(hasOwnPendingQuestion(store, '3')).toBe(true)
    expect(hasOwnPendingApproval(store, '3')).toBe(false)
  })

  it('会话实体缺席（getSideTasks 之外的会话 / mock 未给）不误报', () => {
    expect(hasOwnPendingApproval(makeStore(), '42')).toBe(false)
    expect(hasOwnPendingQuestion(makeStore(), '42')).toBe(false)
    expect(sessionPendingKind(makeStore(), '42')).toBeNull()
  })

  it('sessionPendingKind 审批优先于回答', () => {
    const store = makeStore({
      sessionPendingApprovals: new Map([['7', 1]]),
      sessionPendingQuestions: new Map([['7', [{ requestId: 'r1' }]]]),
    })
    expect(sessionPendingKind(store, '7')).toBe('approval')
  })
})

describe('sessionPendingSignals 树聚合口径', () => {
  it('tree 字段兜底（实时态缺失、刷新后恢复）', () => {
    const store = makeStore({
      getSessionEntity: () => ({ treePendingApprovalCount: 1, treePendingQuestionCount: 2 }),
    })
    expect(hasTreePendingApproval(store, '7')).toBe(true)
    expect(hasTreePendingQuestion(store, '7')).toBe(true)
  })

  it('边路缓存 VO 计数聚合到父会话', () => {
    const store = makeStore({
      getSideTasks: () => [
        { id: 101, pendingApprovalCount: 0, pendingQuestionCount: 1 },
        { id: 102, pendingApprovalCount: 1 },
      ],
    })
    expect(hasTreePendingApproval(store, '7')).toBe(true)
    expect(hasTreePendingQuestion(store, '7')).toBe(true)
  })

  it('边路实时态聚合：实时表记在边路 id 名下时父会话树口径可见', () => {
    const store = makeStore({
      sessionPendingQuestions: new Map([['101', [{ requestId: 'r1' }]]]),
      getSideTasks: () => [{ id: 101 }],
    })
    expect(hasTreePendingQuestion(store, '7')).toBe(true)
    expect(hasTreePendingApproval(store, '7')).toBe(false)
  })

  it('自身口径不受树聚合影响（chat Tab 与侧栏口径分离的关键）', () => {
    // 边路有待回答，主会话自身无：自身口径 false，树口径 true
    const store = makeStore({
      getSideTasks: () => [{ id: 101, pendingQuestionCount: 1 }],
    })
    expect(hasOwnPendingQuestion(store, '7')).toBe(false)
    expect(hasTreePendingQuestion(store, '7')).toBe(true)
    expect(sessionPendingKind(store, '7')).toBeNull()
  })
})

describe('sessionPendingSignals tabPendingKind', () => {
  it('chat 页签按会话自身口径（树聚合的边路信号不上主 Tab）', () => {
    const store = makeStore({
      getSideTasks: () => [{ id: 101, pendingQuestionCount: 1 }],
    })
    expect(tabPendingKind(store, { type: 'chat' }, '7')).toBeNull()
  })

  it('chat 页签：实时审批 > 实时提问 > VO 自身字段，审批优先', () => {
    const approval = makeStore({ sessionPendingApprovals: new Map([['7', 1]]) })
    expect(tabPendingKind(approval, { type: 'chat' }, '7')).toBe('approval')

    const question = makeStore({ sessionPendingQuestions: new Map([['7', [{ requestId: 'r1' }]]]) })
    expect(tabPendingKind(question, { type: 'chat' }, '7')).toBe('question')

    const vo = makeStore({
      getSessionEntity: () => ({ pendingApprovalCount: 1, pendingQuestionCount: 1 }),
    })
    expect(tabPendingKind(vo, { type: 'chat' }, '7')).toBe('approval')
  })

  it('side_task 页签精确匹配 sideSessionId：实时表直查', () => {
    const store = makeStore({
      sessionPendingApprovals: new Map([['101', 1]]),
      sessionPendingQuestions: new Map([['101', [{ requestId: 'r1' }]]]),
    })
    expect(tabPendingKind(store, { type: 'side_task', sideSessionId: 101 }, '7')).toBe('approval')
  })

  it('side_task 页签：实时态缺失时经 findSideTaskRootKey 反查根键用边路 VO 计数兜底', () => {
    const store = makeStore({
      getSideTasks: () => [{ id: 101, pendingQuestionCount: 1 }],
      findSideTaskRootKey: sid => (sid === 101 ? '7' : null),
    })
    expect(tabPendingKind(store, { type: 'side_task', sideSessionId: 101 }, '7')).toBe('question')
    // 非本边路的缓存条目不串
    expect(tabPendingKind(store, { type: 'side_task', sideSessionId: 102 }, '7')).toBeNull()
  })

  it('side_task 页签：根键反查不到（缓存未含该边路）为 null，不误报', () => {
    const store = makeStore({
      getSideTasks: () => [{ id: 101, pendingQuestionCount: 1 }],
      findSideTaskRootKey: () => null,
    })
    expect(tabPendingKind(store, { type: 'side_task', sideSessionId: 101 }, '7')).toBeNull()
  })

  it('占位边路页签（sideSessionId <= 0 或缺失）与文件 / diff / 轨迹页签恒为 null；subagent 实时直查同 side_task', () => {
    const store = makeStore({
      sessionPendingApprovals: new Map([['-1770123', 1]]),
      getSideTasks: () => [{ id: 101, pendingApprovalCount: 1 }],
      findSideTaskRootKey: sid => (sid === 101 ? '7' : null),
    })
    expect(tabPendingKind(store, { type: 'side_task', sideSessionId: -1770123 }, '7')).toBeNull()
    expect(tabPendingKind(store, { type: 'side_task' }, '7')).toBeNull()
    expect(tabPendingKind(store, { type: 'side_task', sideSessionId: 0 }, '7')).toBeNull()
    expect(tabPendingKind(store, { type: 'file' }, '7')).toBeNull()
    expect(tabPendingKind(store, { type: 'diff' }, '7')).toBeNull()
    expect(tabPendingKind(store, { type: 'trace' }, '7')).toBeNull()
    expect(tabPendingKind(store, { type: 'subagent', sideSessionId: 101 }, '7')).toBe('approval')
    expect(tabPendingKind(store, { type: 'subagent', sideSessionId: 102 }, '7')).toBeNull()
  })

  it('chat 页签在新建态（sessionKey 为空）不误报', () => {
    const store = makeStore({
      sessionPendingApprovals: new Map([['', 1]]),
    })
    expect(tabPendingKind(store, { type: 'chat' }, '')).toBeNull()
    expect(tabPendingKind(store, { type: 'chat' }, null)).toBeNull()
  })
})
