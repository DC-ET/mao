import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useTaskPanelPrefs } from './useTaskPanelPrefs'
import { SIGNAL_GROUP_KEY } from '../utils/cloud-project'
import { api } from '../api'
import { ElMessage } from 'element-plus'
import { getToken } from '../utils/auth-storage'

vi.mock('../api', () => ({ api: { get: vi.fn(), put: vi.fn() } }))
vi.mock('element-plus', () => ({ ElMessage: { warning: vi.fn(), error: vi.fn() } }))
vi.mock('../utils/auth-storage', () => ({ getToken: vi.fn() }))

const KEYS = ['A', 'B', 'C', 'D', 'E']

describe('onDragEnd 分组拖拽排序', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('向下拖：指示线在目标分组上边缘，应插到目标前面（回归：VTN-ABM 落到梁子下面）', () => {
    const prefs = useTaskPanelPrefs()
    prefs.onDragEnd(1, 3, KEYS)
    expect(prefs.groupOrder.value).toEqual(['A', 'C', 'B', 'D', 'E'])
  })

  it('相邻向下拖：插到下一组前面等价于原地不动', () => {
    const prefs = useTaskPanelPrefs()
    prefs.onDragEnd(1, 2, KEYS)
    expect(prefs.groupOrder.value).toEqual(KEYS)
  })

  it('向上拖：插到目标前面，行为不变', () => {
    const prefs = useTaskPanelPrefs()
    prefs.onDragEnd(3, 1, KEYS)
    expect(prefs.groupOrder.value).toEqual(['A', 'D', 'B', 'C', 'E'])
  })
})

describe('sortGroups 未排序分组的兜底顺序', () => {
  it('信号哨兵分组排在最后（CLOUD/非 CLOUD 之后、字典序之前）', () => {
    const prefs = useTaskPanelPrefs()
    const sorted = prefs.sortGroups([
      { key: SIGNAL_GROUP_KEY },
      { key: 'LOCAL:/Users/me/code' },
      { key: 'CLOUD:/opt/mao-data/workspace/1/projects/demo' },
      { key: 'EMBED:7' },
      { key: 'CLOUD:临时工作区' }
    ])
    expect(sorted.map((g) => g.key)).toEqual([
      'CLOUD:临时工作区',
      'EMBED:7',
      'CLOUD:/opt/mao-data/workspace/1/projects/demo',
      'LOCAL:/Users/me/code',
      SIGNAL_GROUP_KEY
    ])
  })
})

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

  it('3032 冲突后重取服务端合并：别端的顺序与折叠状态不再被本地旧快照覆盖', async () => {
    const prefs = await loadBaseline({
      groupOrder: ['A', 'B'],
      collapsedGroups: ['B'],
      groupAliases: { A: '甲' },
      version: 1,
    })

    // 本地只改了别名；此时手机上已同步，服务端 version 已到 5
    prefs.renameGroup('B', '乙')

    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    // 合并前重取：服务端顺序 [B, A]、折叠 [A]
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupOrder: ['B', 'A'], collapsedGroups: ['A'], groupAliases: { B: '乙' }, version: 5 },
    })
    vi.mocked(api.put).mockResolvedValueOnce({
      data: { groupOrder: ['B', 'A'], collapsedGroups: ['A'], groupAliases: { A: '甲', B: '乙' }, version: 6 },
    })
    await flushSave()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({
      // 服务端顺序为基线，本地旧顺序不被写回
      groupOrder: ['B', 'A'],
      // 折叠状态取并集：本地 B 折叠 + 服务端 A 折叠
      collapsedGroups: ['A', 'B'],
      // 两端别名都保留
      groupAliases: { A: '甲', B: '乙' },
      expectedVersion: 5,
    })
    // 自动恢复成功：不应再向用户弹错误
    expect(ElMessage.error).not.toHaveBeenCalled()
  })

  it('本地独有的新分组 key 追加到服务端顺序末尾，不丢掉服务端已有分组', async () => {
    const prefs = await loadBaseline({
      groupOrder: ['A'],
      collapsedGroups: [],
      groupAliases: {},
      version: 2,
    })

    // 本地拖拽引入了一个手机上还没有的分组 key
    prefs.onDragEnd(0, 1, ['A', 'C'])

    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupOrder: ['B', 'A'], collapsedGroups: [], groupAliases: {}, version: 9 },
    })
    vi.mocked(api.put).mockResolvedValueOnce({
      data: { groupOrder: ['B', 'A', 'C'], collapsedGroups: [], groupAliases: {}, version: 10 },
    })
    await flushSave()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({ groupOrder: ['B', 'A', 'C'], expectedVersion: 9 })
  })

  it('只保存了分组头像时也会加载，并在冲突合并时保留本地新头像', async () => {
    const prefs = await loadBaseline({
      groupOrder: [],
      collapsedGroups: [],
      groupAliases: {},
      groupAvatars: { 'CLOUD:mao': '/uploads/a.png' },
      version: 3,
    })
    expect(prefs.groupAvatars.value).toEqual({ 'CLOUD:mao': '/uploads/a.png' })

    prefs.setGroupAvatar('CLOUD:mao', '/uploads/b.png')
    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupOrder: [], collapsedGroups: [], groupAliases: {}, groupAvatars: { 'CLOUD:other': '/uploads/c.png' }, version: 4 },
    })
    vi.mocked(api.put).mockResolvedValueOnce({
      data: { groupOrder: [], collapsedGroups: [], groupAliases: {}, groupAvatars: {}, version: 5 },
    })
    await flushSave()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({
      groupAvatars: { 'CLOUD:mao': '/uploads/b.png', 'CLOUD:other': '/uploads/c.png' },
      expectedVersion: 4,
    })
  })

  it('合并时的重取也失败：明确提示用户刷新，而不是静默丢弃', async () => {
    const prefs = await loadBaseline({
      groupOrder: ['A'],
      collapsedGroups: [],
      groupAliases: {},
      version: 1,
    })

    prefs.toggleGroupCollapsed('A')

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
      data: { groupOrder: [], collapsedGroups: [], groupAliases: {}, groupAvatars: {}, foldedGroups: [], version: 1 },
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
      data: { groupOrder: [], collapsedGroups: [], groupAliases: {}, groupAvatars: {}, foldedGroups: ['S'], version: 1 },
    })
    vi.mocked(api.put).mockResolvedValue({ data: { version: 7 } })
    const prefs = await freshPrefs()
    await prefs.loadPrefs()

    prefs.foldGroup('L')

    vi.mocked(api.put).mockRejectedValueOnce(CONFLICT)
    // 合并前重取：服务端折叠集合已变为 ['S', 'X']
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupOrder: [], collapsedGroups: [], groupAliases: {}, groupAvatars: {}, foldedGroups: ['S', 'X'], version: 5 },
    })
    await vi.advanceTimersByTimeAsync(300)
    await vi.runAllTimersAsync()

    const lastPut = vi.mocked(api.put).mock.calls.at(-1)
    expect(lastPut?.[1]).toMatchObject({ foldedGroups: ['S', 'X', 'L'], expectedVersion: 5 })
    expect(prefs.foldedGroups.value).toEqual(new Set(['S', 'X', 'L']))
    expect(ElMessage.error).not.toHaveBeenCalled()
  })

  it('服务端仅有 foldedGroups（其余四项全空）时仍走服务端还原分支', async () => {
    // 回归：判定条件漏 foldedGroups 时，新设备登录唯一偏好是折叠集合会被静默丢弃
    vi.mocked(getToken).mockReturnValue('tok')
    vi.mocked(api.get).mockResolvedValueOnce({
      data: { groupOrder: [], collapsedGroups: [], groupAliases: {}, groupAvatars: {}, foldedGroups: ['CLOUD:x'], version: 3 },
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
