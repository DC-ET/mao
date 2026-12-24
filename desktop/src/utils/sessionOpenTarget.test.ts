import { describe, expect, it } from 'vitest'
import { resolveSessionOpenTarget, type SessionOpenDetail } from './sessionOpenTarget'

function catalog(rows: SessionOpenDetail[]) {
  const map = new Map(rows.map((row) => [String(row.id), row]))
  return async (id: string) => map.get(id) ?? null
}

describe('resolveSessionOpenTarget', () => {
  it('主会话直接作为打开目标', async () => {
    const target = await resolveSessionOpenTarget(2696, catalog([
      { id: 2696, sessionType: 'NORMAL', title: '排查云端工作区列表不刷新' },
    ]))
    expect(target).toEqual({ rootSessionId: '2696' })
  })

  it('边路任务解析到父主会话并带上边路 Tab', async () => {
    const target = await resolveSessionOpenTarget(2697, catalog([
      { id: 2697, sessionType: 'SIDE_TASK', parentSessionId: 2696, title: '排查工作区选择器骨架屏', phase: 'COMPLETED' },
      { id: 2696, sessionType: 'NORMAL', title: '排查云端工作区列表不刷新' },
    ]))
    expect(target).toEqual({
      rootSessionId: '2696',
      sideTask: {
        id: 2697,
        title: '排查工作区选择器骨架屏',
        parentSessionId: 2696,
        phase: 'COMPLETED',
      },
    })
  })

  it('深层边路任务沿父链走到根主会话', async () => {
    const target = await resolveSessionOpenTarget(30, catalog([
      { id: 30, sessionType: 'SIDE_TASK', parentSessionId: 20, title: '深层排查' },
      { id: 20, sessionType: 'SIDE_TASK', parentSessionId: 10, title: '边路任务' },
      { id: 10, sessionType: 'NORMAL', title: '主会话' },
    ]))
    expect(target?.rootSessionId).toBe('10')
    expect(target?.sideTask?.id).toBe(30)
  })

  it('子代理挂在边路任务下时仍打开根主会话', async () => {
    const target = await resolveSessionOpenTarget(88, catalog([
      { id: 88, sessionType: 'SUBAGENT', parentSessionId: 20, title: '调研' },
      { id: 20, sessionType: 'SIDE_TASK', parentSessionId: 10, title: '边路任务' },
      { id: 10, sessionType: 'NORMAL', title: '主会话' },
    ]))
    expect(target).toEqual({
      rootSessionId: '10',
      subagent: {
        id: 88,
        title: '调研',
        parentSessionId: 20,
        phase: null,
      },
    })
  })

  it('父链断裂或成环时返回 null', async () => {
    expect(await resolveSessionOpenTarget(1, catalog([
      { id: 1, sessionType: 'SIDE_TASK', parentSessionId: null, title: '孤儿边路' },
    ]))).toBeNull()

    expect(await resolveSessionOpenTarget(1, catalog([
      { id: 1, sessionType: 'SIDE_TASK', parentSessionId: 2, title: 'A' },
      { id: 2, sessionType: 'SIDE_TASK', parentSessionId: 1, title: 'B' },
    ]))).toBeNull()
  })
})
