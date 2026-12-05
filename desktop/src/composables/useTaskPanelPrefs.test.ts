import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import { ElMessage } from 'element-plus'
import { getToken } from '../utils/auth-storage'

vi.mock('../api', () => ({ api: { get: vi.fn(), put: vi.fn() } }))
vi.mock('element-plus', () => ({ ElMessage: { warning: vi.fn(), error: vi.fn() } }))
vi.mock('../utils/auth-storage', () => ({ getToken: vi.fn() }))

describe('多端冲突合并（PREFERENCE_CONFLICT 3032）', () => {
  const CONFLICT = Object.assign(new Error('conflict'), { code: 3032 })

  beforeEach(async () => {
    // savedVersion / loaded 是模块级状态：每个用例前重置，避免用例间串味
    vi.resetModules()
    vi.useFakeTimers()
    vi.mocked(api.get).mockReset()
    vi.mocked(api.put).mockReset()
    vi.mocked(ElMessage.error).mockClear()
    // 已登录：走服务端持久化路径
    vi.mocked(getToken).mockReturnValue('tok')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** 重新导入以拿到干净的模块级状态 */
  async function freshPrefs() {
    const mod = await import('./useTaskPanelPrefs')
    return mod.useTaskPanelPrefs()
  }

  /** 读取基线偏好（version 由服务端给定） */
  async function loadBaseline(data: Record<string, unknown>) {
    vi.mocked(api.get).mockResolvedValueOnce({ data })
    const prefs = await freshPrefs()
    await prefs.loadPrefs()
    return prefs
  }

  /** 等防抖保存 + 冲突重取合并 + 合并后的重试全部跑完 */
  async function flushSave() {
    await vi.advanceTimersByTimeAsync(300) // 防抖窗口
    await vi.runAllTimersAsync()
  }

  it('3032 冲突后重取服务端合并：别端的别名与折叠状态不再被本地旧快照覆盖', async () => {
    const prefs = await loadBaseline({
      groupAliases: { A: '甲' },
      version: 1,
    })

    // 本地只改了别名；此时手机上已同步，服务端 version 已到 5
    prefs.renameGroup('B', '乙')

    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    // 合并前重取：服务端折叠 [A]
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupAliases: { B: '乙' }, foldedGroups: ['A'], version: 5 },
    })
    vi.mocked(api.put).mockResolvedValueOnce({
      data: { groupAliases: { A: '甲', B: '乙' }, foldedGroups: ['A'], version: 6 },
    })
    await flushSave()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({
      // 两端别名都保留
      groupAliases: { A: '甲', B: '乙' },
      expectedVersion: 5,
    })
    // 自动恢复成功：不应再向用户弹错误
    expect(ElMessage.error).not.toHaveBeenCalled()
  })

  it('只保存了分组头像时也会加载，并在冲突合并时保留本地新头像', async () => {
    const prefs = await loadBaseline({
      groupAvatars: { 'CLOUD:mao': '/uploads/a.png' },
      version: 3,
    })
    expect(prefs.groupAvatars.value).toEqual({ 'CLOUD:mao': '/uploads/a.png' })

    prefs.setGroupAvatar('CLOUD:mao', '/uploads/b.png')
    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupAvatars: { 'CLOUD:other': '/uploads/c.png' }, version: 4 },
    })
    vi.mocked(api.put).mockResolvedValueOnce({
      data: { groupAvatars: {}, version: 5 },
    })
    await flushSave()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({
      groupAvatars: { 'CLOUD:mao': '/uploads/b.png', 'CLOUD:other': '/uploads/c.png' },
      expectedVersion: 4,
    })
  })

  it('合并时的重取也失败：明确提示用户刷新，而不是静默丢弃', async () => {
    const prefs = await loadBaseline({ version: 1 })

    prefs.foldGroup('A')

    // 持续冲突 + 合并时的重取也持续失败（别端一直在写），重试耗尽后应给出明确提示
    vi.mocked(api.put).mockRejectedValue(CONFLICT)
    vi.mocked(api.get).mockRejectedValue(new Error('network'))
    await flushSave()

    expect(ElMessage.error).toHaveBeenCalledWith(expect.stringContaining('冲突'))
  })
})

describe('foldedGroups 折叠集合', () => {
  const CONFLICT = Object.assign(new Error('conflict'), { code: 3032 })
  const localStorageMock = {
    getItem: vi.fn<(key: string) => string | null>(() => null),
    setItem: vi.fn<(key: string, value: string) => void>(),
    removeItem: vi.fn<(key: string) => void>(),
  }

  /** 重新导入以拿到干净的模块级状态（savedVersion / loaded） */
  async function freshPrefs() {
    const mod = await import('./useTaskPanelPrefs')
    return mod.useTaskPanelPrefs()
  }

  beforeEach(async () => {
    vi.resetModules()
    vi.useFakeTimers()
    vi.stubGlobal('localStorage', localStorageMock)
    localStorageMock.getItem.mockClear()
    localStorageMock.getItem.mockReturnValue(null)
    localStorageMock.setItem.mockClear()
    localStorageMock.removeItem.mockClear()
    vi.mocked(api.get).mockReset()
    vi.mocked(api.put).mockReset()
    vi.mocked(ElMessage.error).mockClear()
    vi.mocked(ElMessage.warning).mockClear()
    vi.mocked(getToken).mockReset()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('fold / unfold 往返：PUT body 含 foldedGroups，重复 fold 幂等不触发保存', async () => {
    vi.mocked(getToken).mockReturnValue('tok')
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupAliases: {}, groupAvatars: {}, foldedGroups: [], version: 1 },
    })
    vi.mocked(api.put).mockResolvedValue({ data: { version: 2 } })
    const prefs = await freshPrefs()
    await prefs.loadPrefs()

    prefs.foldGroup('CLOUD:x')
    await vi.advanceTimersByTimeAsync(300)
    expect(vi.mocked(api.put).mock.calls[0]?.[1]).toMatchObject({ foldedGroups: ['CLOUD:x'] })
    expect(prefs.isGroupFolded('CLOUD:x')).toBe(true)

    // 幂等：重复 fold 不再触发 PUT
    vi.mocked(api.put).mockClear()
    prefs.foldGroup('CLOUD:x')
    await vi.advanceTimersByTimeAsync(300)
    expect(api.put).not.toHaveBeenCalled()

    prefs.unfoldGroup('CLOUD:x')
    await vi.advanceTimersByTimeAsync(300)
    expect(vi.mocked(api.put).mock.calls.at(-1)?.[1]).toMatchObject({ foldedGroups: [] })
    expect(prefs.isGroupFolded('CLOUD:x')).toBe(false)
  })

  it('3032 合并：折叠集合取服务端 ∪ 本地（并集最不丢数据）', async () => {
    vi.mocked(getToken).mockReturnValue('tok')
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { foldedGroups: ['S'], version: 1 },
    })
    vi.mocked(api.put).mockResolvedValue({ data: { version: 7 } })
    const prefs = await freshPrefs()
    await prefs.loadPrefs()

    prefs.foldGroup('L')

    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    // 合并前重取：服务端折叠集合已变为 ['S', 'X']
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { foldedGroups: ['S', 'X'], version: 5 },
    })
    await vi.advanceTimersByTimeAsync(300)
    await vi.runAllTimersAsync()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({ foldedGroups: ['S', 'X', 'L'], expectedVersion: 5 })
    expect(prefs.foldedGroups.value).toEqual(new Set(['S', 'X', 'L']))
    expect(ElMessage.error).not.toHaveBeenCalled()
  })

  it('服务端仅有 foldedGroups（其余全空）时仍走服务端还原分支', async () => {
    // 回归：判定条件漏 foldedGroups 时，新设备登录唯一偏好是折叠集合会被静默丢弃
    vi.mocked(getToken).mockReturnValue('tok')
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { foldedGroups: ['CLOUD:x'], version: 3 },
    })
    const prefs = await freshPrefs()
    await prefs.loadPrefs()
    expect(prefs.foldedGroups.value).toEqual(new Set(['CLOUD:x']))
  })

  it('未登录：loadPrefs 读 localStorage 兜底，fold 后写入 localStorage', async () => {
    vi.mocked(getToken).mockReturnValue(null)
    localStorageMock.getItem.mockImplementation((key: string) =>
      key === 'task-group-folded' ? '["A"]' : null)
    const prefs = await freshPrefs()
    await prefs.loadPrefs()
    expect(prefs.foldedGroups.value).toEqual(new Set(['A']))

    prefs.foldGroup('B')
    await vi.advanceTimersByTimeAsync(300)
    expect(localStorageMock.setItem).toHaveBeenCalledWith('task-group-folded', JSON.stringify(['A', 'B']))
  })
})
