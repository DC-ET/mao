// 技术方案 2026-12-29：会话切换乐观预提交 / 未读合并纯函数 + TaskView 关键守卫源码断言。
// TaskView 无挂载级单测，沿用 task-view-session-load-error.test.ts 的源码断言风格。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Session, TaskPhase } from '../../stores/session/types'
import { detailSnapshotForMerge, sessionPreviewFromEntity } from '../../utils/sessionPreview'

const taskView = readFileSync(new URL('./TaskView.vue', import.meta.url), 'utf8')

function makeEntity(overrides: Partial<Session> = {}): Session {
  return {
    id: '9',
    agentId: '1',
    agentName: 'a',
    title: 't9',
    executionMode: 'CLOUD',
    status: 'ACTIVE',
    phase: 'IDLE',
    createdAt: '2026-12-29T00:00:00',
    updatedAt: '2026-12-29T00:00:00',
    messageCount: 0,
    elapsedMs: 0,
    running: false,
    permissionLevel: 'READ_WRITE',
    projectKey: 'proj',
    workspace: '/ws/proj',
    ...overrides,
  }
}

describe('sessionPreviewFromEntity（乐观预提交取数）', () => {
  it('列表实体齐全且非当前会话、非子会话 → 返回六字段完整补丁', () => {
    expect(sessionPreviewFromEntity(makeEntity(), '8')).toEqual({
      agentId: '1',
      executionMode: 'CLOUD',
      permissionLevel: 'READ_WRITE',
      projectKey: 'proj',
      workspace: '/ws/proj',
      currentPhase: 'IDLE',
    })
  })

  it('workspace / projectKey 缺失时写空串（整组覆盖，不保留旧会话值）', () => {
    const patch = sessionPreviewFromEntity(makeEntity({ workspace: undefined, projectKey: undefined }), '8')
    expect(patch?.workspace).toBe('')
    expect(patch?.projectKey).toBe('')
  })

  it('livePhase 优先于实体 phase', () => {
    const patch = sessionPreviewFromEntity(makeEntity({ phase: 'IDLE' }), '8', 'RUNNING' as TaskPhase)
    expect(patch?.currentPhase).toBe('RUNNING')
  })

  it('同 sid 重试 / 子会话 / 无实体 / 身份字段缺失 → 不预提交', () => {
    expect(sessionPreviewFromEntity(makeEntity(), '9')).toBeNull()
    expect(sessionPreviewFromEntity(makeEntity({ sessionType: 'SIDE_TASK' }), '8')).toBeNull()
    expect(sessionPreviewFromEntity(makeEntity({ sessionType: 'SUBAGENT' }), '8')).toBeNull()
    expect(sessionPreviewFromEntity(null, '8')).toBeNull()
    expect(sessionPreviewFromEntity(makeEntity({ executionMode: undefined as never }), '8')).toBeNull()
    expect(sessionPreviewFromEntity(makeEntity({ agentId: '' }), '8')).toBeNull()
    expect(sessionPreviewFromEntity(makeEntity({ permissionLevel: undefined }), '8')).toBeNull()
  })
})

describe('detailSnapshotForMerge（未读竞态 D14）', () => {
  it('本地已读 false 时强制快照 unread=false，其余字段保持原样', () => {
    const data = { id: '9', unread: true, title: 't9' }
    expect(detailSnapshotForMerge(data, false)).toEqual({ id: '9', unread: false, title: 't9' })
  })

  it('本地未读 true / undefined 时保留快照值', () => {
    expect(detailSnapshotForMerge({ id: '9', unread: true }, true).unread).toBe(true)
    expect(detailSnapshotForMerge({ id: '9', unread: true }, undefined).unread).toBe(true)
    expect(detailSnapshotForMerge({ id: '9', unread: false }, false).unread).toBe(false)
  })
})

describe('TaskView 会话切换链源码守卫', () => {
  it('loadSession 先同步 previewSession，再 await 共享详情请求', () => {
    const loadStart = taskView.indexOf('async function loadSession(')
    expect(loadStart).toBeGreaterThan(0)
    const previewAt = taskView.indexOf('previewSession(sid)', loadStart)
    const detailAt = taskView.indexOf('await sessionStore.fetchSessionDetail(sid)', loadStart)
    expect(previewAt).toBeGreaterThan(loadStart)
    expect(detailAt).toBeGreaterThan(previewAt)
  })

  it('previewSession 使用纯函数取数并按 refs → setActiveSession 顺序提交', () => {
    const fnStart = taskView.indexOf('function previewSession(')
    const fnEnd = taskView.indexOf('async function loadSession(', fnStart)
    const body = taskView.slice(fnStart, fnEnd)
    expect(body).toContain('sessionPreviewFromEntity(')
    expect(body.indexOf('agentId.value = patch.agentId')).toBeLessThan(body.indexOf('sessionStore.setActiveSession(sid)'))
    expect(body.indexOf('workspace.value = patch.workspace')).toBeLessThan(body.indexOf('sessionStore.setActiveSession(sid)'))
  })

  it('loadSession catch 的显式 gen 守卫在 loadError=true 之前（过期失败静默丢弃）', () => {
    const loadStart = taskView.indexOf('async function loadSession(')
    const loadEnd = taskView.indexOf('/** 还原链主体', loadStart)
    const body = taskView.slice(loadStart, loadEnd)
    // 取外层 catch（跳过 resolveSessionOpenTarget 回调里的内层 catch）
    const agentAwaitAt = body.indexOf('await agentStore.fetchAgent')
    expect(agentAwaitAt).toBeGreaterThan(0)
    const catchAt = body.indexOf('} catch {', agentAwaitAt)
    expect(catchAt).toBeGreaterThan(agentAwaitAt)
    const catchBody = body.slice(catchAt, body.indexOf('const persistedActive', catchAt))
    const guardAt = catchBody.indexOf('if (gen !== loadGeneration) return')
    const errorAt = catchBody.indexOf('loadError.value = true')
    expect(guardAt).toBeGreaterThanOrEqual(0)
    expect(errorAt).toBeGreaterThan(guardAt)
  })

  it('lastViewedSession.modelId watcher 只更新与当前 activeSession 同 sid 的 lastViewedSession', () => {
    expect(taskView).toContain('sessionId: String(sid)')
    expect(taskView).toContain("String(sessionStore.activeSessionId ?? '') === String(lastViewedSession.value.sessionId ?? '')")
  })

  it('lastViewedSession 写入前有 gen 校验', () => {
    const loadStart = taskView.indexOf('async function loadSession(')
    const loadEnd = taskView.indexOf('/** 还原链主体', loadStart)
    const body = taskView.slice(loadStart, loadEnd)
    const lastViewedAt = body.indexOf('lastViewedSession.value = {')
    expect(lastViewedAt).toBeGreaterThan(0)
    const before = body.slice(0, lastViewedAt)
    expect(before.lastIndexOf('if (gen !== loadGeneration) return')).toBeGreaterThan(before.indexOf('agentStore.fetchAgent'))
  })

  it('detail 合并前先做 unread 本地已读优先处理', () => {
    const loadStart = taskView.indexOf('async function loadSession(')
    const loadEnd = taskView.indexOf('/** 还原链主体', loadStart)
    const body = taskView.slice(loadStart, loadEnd)
    expect(body).toContain('const snapshot = detailSnapshotForMerge(data, localUnread)')
    expect(body.indexOf('detailSnapshotForMerge(data, localUnread)'))
      .toBeLessThan(body.indexOf('sessionStore.updateSessionFromSnapshot(sid, snapshot, phaseAtRequest)'))
    expect(body).toContain('if (snapshot.unread)')
  })

  it('restoreSessionTabs 不再接收值拷贝的 loadGeneration 参数，内部读外层实时变量', () => {
    const signature = taskView.slice(
      taskView.indexOf('async function restoreSessionTabs('),
      taskView.indexOf('): Promise<void> {', taskView.indexOf('async function restoreSessionTabs(')),
    )
    expect(signature).not.toContain('loadGeneration:')
    expect(signature).not.toMatch(/const\s+loadGeneration/)
    const callAt = taskView.indexOf('await restoreSessionTabs(')
    expect(taskView.slice(callAt, callAt + 120)).toContain('restoreSessionTabs(sid, gen, persistedActive)')
    const fnStart = taskView.indexOf('async function restoreSessionTabs(')
    const fnEnd = taskView.indexOf('async function navigateToLatestSession(', fnStart)
    expect(taskView.slice(fnStart, fnEnd)).toContain('if (gen !== loadGeneration) return')
  })
})
