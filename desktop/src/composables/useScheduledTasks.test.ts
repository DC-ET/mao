// 「上次执行」状态汉化回归用例（2026-10-13 round3 BUG-6）。
//
// 原缺陷：statusLabel 的 case 没覆盖 CANCELLED（以及 MISSED / RUNNING），
// 后端 scheduled-task.service.ts 的 markTaskResult / settleQueuedExecution
// 确实会把 lastExecutionStatus 落成这几个值，前端只能显示 "-"。
import { describe, expect, it, vi } from 'vitest'

vi.mock('../api', () => ({
  api: {
    get: vi.fn(async () => ({ code: 0, data: [] })),
    post: vi.fn(async () => ({ code: 0, data: {} })),
    put: vi.fn(async () => ({ code: 0, data: {} })),
    delete: vi.fn(async () => ({ code: 0, data: {} })),
  },
  createScheduledTask: vi.fn(async () => {
    throw new Error('createScheduledTask mock 未在本用例设置')
  }),
}))

import { api, createScheduledTask } from '../api'
import {
  reactivationFeedback,
  scheduledTaskBucket,
  statusToggleFeedback,
  useScheduledTasks,
} from './useScheduledTasks'
import type { ScheduledTask } from './useScheduledTasks'
import type { ScheduledTaskEditFields } from '../utils/scheduledTaskEdit'

const BASE_TASK: ScheduledTask = {
  id: 1, userId: 7, agentId: 2, sessionId: 3,
  name: '每日汇总', prompt: '汇总昨天的销售数据', cronExpression: '0 0 9 * * ?',
  status: 'ACTIVE', lastFireTime: null, lastExecutionStatus: null,
  nextFireTime: '2026-10-27 09:00:00', fireCount: 3, finished: 0, finishedAt: null,
  createdAt: '2026-10-01 09:00:00',
}
const OTHER_TASK: ScheduledTask = { ...BASE_TASK, id: 2, name: '另一个任务' }

const EDIT_FIELDS: ScheduledTaskEditFields = {
  name: '改过的名字', cronExpression: '0 0 8 * * ?', prompt: '新的提示词',
  once: false, retryMax: 2, retryIntervalMinutes: 5, missedPolicy: 'RUN_ONCE',
}

describe('scheduledTaskBucket', () => {
  it('未完结且 ACTIVE 归启用中', () => {
    expect(scheduledTaskBucket({ finished: 0, status: 'ACTIVE' })).toBe('enabled')
  })

  it('未完结且 PAUSED 归已暂停，不进启用中', () => {
    expect(scheduledTaskBucket({ finished: 0, status: 'PAUSED' })).toBe('paused')
  })

  it('完结优先于启停', () => {
    expect(scheduledTaskBucket({ finished: 1, status: 'ACTIVE' })).toBe('finished')
    expect(scheduledTaskBucket({ finished: 1, status: 'PAUSED' })).toBe('finished')
  })

  it('finished 为布尔时同样判定', () => {
    expect(scheduledTaskBucket({ finished: true as unknown as number, status: 'ACTIVE' })).toBe('finished')
    expect(scheduledTaskBucket({ finished: false as unknown as number, status: 'PAUSED' })).toBe('paused')
  })
})

describe('statusToggleFeedback', () => {
  it('从已暂停重新启用时切到启用中', () => {
    expect(statusToggleFeedback('paused', 'ACTIVE')).toEqual({
      tab: 'enabled',
      message: '任务已启用，已切换到启用中',
    })
  })

  it('已在启用中时再启用不切 Tab', () => {
    expect(statusToggleFeedback('enabled', 'ACTIVE')).toEqual({ tab: null, message: null })
  })

  it('在启用中暂停时留在当前列表，并说明去向', () => {
    expect(statusToggleFeedback('enabled', 'PAUSED')).toEqual({
      tab: null,
      message: '已暂停，可在「已暂停」查看',
    })
  })

  it('在已完结档暂停不提示', () => {
    expect(statusToggleFeedback('finished', 'PAUSED')).toEqual({ tab: null, message: null })
  })
})

describe('reactivationFeedback', () => {
  it('重新排期后仍启用则切到启用中', () => {
    expect(reactivationFeedback({ finished: 0, status: 'ACTIVE' })).toEqual({
      tab: 'enabled',
      message: '任务已重新激活，已切换到启用中',
    })
  })

  it('重新排期后仍暂停则切到已暂停', () => {
    expect(reactivationFeedback({ finished: 0, status: 'PAUSED' })).toEqual({
      tab: 'paused',
      message: '任务已重新激活，已切换到已暂停',
    })
  })
})

describe('useScheduledTasks 三档分组', () => {
  it('暂停任务不出现在启用中，已完结不论启停都进已完结', async () => {
    const enabled = { ...BASE_TASK, id: 1, status: 'ACTIVE', finished: 0 }
    const paused = { ...BASE_TASK, id: 2, status: 'PAUSED', finished: 0, name: '暂停的' }
    const finished = { ...BASE_TASK, id: 3, status: 'ACTIVE', finished: 1, name: '完结的' }
    const finishedPaused = { ...BASE_TASK, id: 4, status: 'PAUSED', finished: 1, name: '完结且停' }
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: [enabled, paused, finished, finishedPaused] } as never)
    const { fetchTasks, enabledTasks, pausedTasks, finishedTasks } = useScheduledTasks()
    await fetchTasks()
    expect(enabledTasks.value.map(t => t.id)).toEqual([1])
    expect(pausedTasks.value.map(t => t.id)).toEqual([2])
    expect(finishedTasks.value.map(t => t.id)).toEqual([3, 4])
  })

  it('接口 data 不是数组时列表回落为空，避免页面读 length 崩溃', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: null } as never)
    const { fetchTasks, tasks } = useScheduledTasks()
    await fetchTasks()
    expect(tasks.value).toEqual([])
  })
})

describe('useScheduledTasks.toggleStatus', () => {
  it('暂停成功把 status 改成 PAUSED 并返回 true', async () => {
    vi.mocked(api.put).mockResolvedValueOnce({ code: 0, data: {} } as never)
    const task = { ...BASE_TASK, status: 'ACTIVE' }
    const { toggleStatus } = useScheduledTasks()
    await expect(toggleStatus(task)).resolves.toBe(true)
    expect(task.status).toBe('PAUSED')
    expect(api.put).toHaveBeenCalledWith('/scheduled-tasks/1', { status: 'PAUSED' })
  })

  it('失败不改 status 并返回 false', async () => {
    vi.mocked(api.put).mockRejectedValueOnce(new Error('保存失败'))
    const task = { ...BASE_TASK, status: 'PAUSED' }
    const { toggleStatus } = useScheduledTasks()
    await expect(toggleStatus(task)).resolves.toBe(false)
    expect(task.status).toBe('PAUSED')
  })

  it('同一任务请求未完成时再次调用返回 false，不发第二次请求', async () => {
    vi.mocked(api.put).mockClear()
    let release!: () => void
    const hang = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(api.put).mockReturnValueOnce(hang as never)
    const task = { ...BASE_TASK, status: 'ACTIVE' }
    const { toggleStatus, togglingIds } = useScheduledTasks()
    const first = toggleStatus(task)
    expect(await toggleStatus(task)).toBe(false)
    expect(api.put).toHaveBeenCalledTimes(1)
    expect(togglingIds.value.has(1)).toBe(true)
    release()
    await expect(first).resolves.toBe(true)
    expect(task.status).toBe('PAUSED')
    expect(togglingIds.value.has(1)).toBe(false)
  })
})

describe('useScheduledTasks.statusLabel', () => {
  it('CANCELLED 显示「取消」而不是 "-"', () => {
    const { statusLabel } = useScheduledTasks()
    expect(statusLabel('CANCELLED')).toBe('取消')
  });

  it('MISSED / RUNNING 有对应文案', () => {
    const { statusLabel } = useScheduledTasks()
    expect(statusLabel('MISSED')).toBe('错过')
    expect(statusLabel('RUNNING')).toBe('运行中')
  });

  it('statusLabel 与 runBadge 对同一状态给出一致文案', () => {
    const { statusLabel, runBadge } = useScheduledTasks()
    for (const status of ['COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED', 'MISSED', 'RUNNING', 'QUEUED']) {
      expect(statusLabel(status)).toBe(runBadge({ status, attempt: 1 } as never))
    }
  });

  it('未登记状态仍回退 "-"', () => {
    const { statusLabel } = useScheduledTasks()
    expect(statusLabel('SOMETHING_NEW')).toBe('-')
  });
})

// 桌面端定时任务编辑（技术方案 §8）：updateTask / fetchTaskDetail 的契约。
// updateTask 的载荷由 utils/scheduledTaskEdit.buildUpdatePayload 构造、刻意不含 status，
// 这里锁「原位替换 + 原样透传 + 失败不动数组」三条，防接错字段或误传 status。
describe('useScheduledTasks.updateTask / fetchTaskDetail', () => {
  it('updateTask 成功后原位替换列表行并返回最新任务', async () => {
    const updated: ScheduledTask = { ...BASE_TASK, name: '改过的名字', cronExpression: '0 0 8 * * ?' }
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: [BASE_TASK, OTHER_TASK] } as never)
    vi.mocked(api.put).mockResolvedValueOnce({ code: 0, data: updated } as never)
    const { fetchTasks, updateTask, tasks } = useScheduledTasks()
    await fetchTasks()

    const result = await updateTask(1, EDIT_FIELDS)

    expect(result).toEqual(updated)
    expect(tasks.value).toEqual([updated, OTHER_TASK])
    expect(api.put).toHaveBeenCalledWith('/scheduled-tasks/1', EDIT_FIELDS)
  })

  it('updateTask 失败返回 null 且数组原封不动', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: [BASE_TASK, OTHER_TASK] } as never)
    vi.mocked(api.put).mockRejectedValueOnce(new Error('保存失败'))
    const { fetchTasks, updateTask, tasks } = useScheduledTasks()
    await fetchTasks()
    const before = tasks.value

    expect(await updateTask(1, EDIT_FIELDS)).toBeNull()
    expect(tasks.value).toBe(before)
  })

  it('fetchTaskDetail 成功返回任务、失败返回 null', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: BASE_TASK } as never)
    const { fetchTaskDetail } = useScheduledTasks()
    expect(await fetchTaskDetail(1)).toEqual(BASE_TASK)

    vi.mocked(api.get).mockRejectedValueOnce(new Error('详情获取失败'))
    expect(await fetchTaskDetail(1)).toBeNull()
  })
})

// 手动「立即执行」（docs/plan/2026-11/2026-11-03-scheduled-task-run-now-technical-design.md §7.2）：
// 锁 runningIds 防重入 + 成功/失败返回值 + 请求路径正确。
describe('useScheduledTasks.runNow', () => {
  it('成功返回 true 且请求 POST /scheduled-tasks/:id/run，结束后清 runningIds', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ code: 0, data: {} } as never)
    const { runNow, runningIds } = useScheduledTasks()
    await expect(runNow(BASE_TASK)).resolves.toBe(true)
    expect(api.post).toHaveBeenCalledWith('/scheduled-tasks/1/run')
    expect(runningIds.value.has(1)).toBe(false)
  })

  it('失败返回 false（拦截器已 toast，不再重复提示）', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('该定时任务正在执行中，请稍后再试'))
    const { runNow, runningIds } = useScheduledTasks()
    await expect(runNow(BASE_TASK)).resolves.toBe(false)
    expect(runningIds.value.has(1)).toBe(false)
  })

  it('同一任务进行中重复调用直接返回 false，不发第二次请求', async () => {
    vi.mocked(api.post).mockClear()
    let release!: () => void
    const hang = new Promise<void>((resolve) => { release = resolve })
    vi.mocked(api.post).mockReturnValueOnce(hang as never)
    const { runNow, runningIds } = useScheduledTasks()
    const first = runNow(BASE_TASK)
    expect(await runNow(BASE_TASK)).toBe(false)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(runningIds.value.has(1)).toBe(true)
    release()
    await expect(first).resolves.toBe(true)
    expect(runningIds.value.has(1)).toBe(false)
  })
})

describe('useScheduledTasks.createTask', () => {
  it('创建成功后返回任务并插入共享列表顶部（去重同 id）', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: [BASE_TASK, OTHER_TASK] } as never)
    const created: ScheduledTask = { ...BASE_TASK, id: 3, name: '新任务', status: 'ACTIVE', finished: 0 }
    vi.mocked(createScheduledTask).mockResolvedValueOnce(created as never)
    const { fetchTasks, createTask, tasks } = useScheduledTasks()
    await fetchTasks()

    const payload = {
      sessionId: 3, name: '新任务', prompt: '任务本体', cronExpression: '0 0 9 * * ?',
      once: false, retryMax: 2, retryIntervalMinutes: 5, missedPolicy: 'RUN_ONCE' as const,
    }
    const result = await createTask(payload)

    expect(result).toEqual(created)
    expect(createScheduledTask).toHaveBeenCalledWith(payload)
    expect(tasks.value.map((t) => t.id)).toEqual([3, 1, 2])
  })

  it('创建失败返回 null 且不改动列表', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ code: 0, data: [BASE_TASK, OTHER_TASK] } as never)
    vi.mocked(createScheduledTask).mockRejectedValueOnce(new Error('创建失败'))
    const { fetchTasks, createTask, tasks } = useScheduledTasks()
    await fetchTasks()
    const before = tasks.value

    const result = await createTask({
      sessionId: 3, name: '新任务', prompt: '任务本体', cronExpression: '0 0 9 * * ?',
    })

    expect(result).toBeNull()
    expect(tasks.value).toBe(before)
  })
})
