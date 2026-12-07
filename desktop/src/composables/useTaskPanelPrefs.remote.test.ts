import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api'
import { getToken } from '../utils/auth-storage'

vi.mock('../api', () => ({ api: { get: vi.fn(), put: vi.fn() } }))
vi.mock('element-plus', () => ({ ElMessage: { warning: vi.fn(), error: vi.fn() } }))
vi.mock('../utils/auth-storage', () => ({ getToken: vi.fn() }))

/**
 * 别端写入后（CLI `mao pref task-panel set`、另一台设备、飞书）的偏好同步。
 *
 * 回归背景：偏好原先只在进入面板时拉一次，已打开的面板不会随服务端变化刷新，
 * 表现为「CLI 改了工作区头像，桌面端列表还是旧头像」。服务端现在在 PUT 成功后
 * 广播 task_panel_updated{version}，客户端据此重拉。
 */
describe('别端写入后的偏好同步（task_panel_updated）', () => {
  beforeEach(async () => {
    // savedVersion / loaded / 在途定时器都是模块级状态，每个用例重置
    vi.resetModules()
    vi.useFakeTimers()
    vi.mocked(api.get).mockReset()
    vi.mocked(api.put).mockReset()
    vi.mocked(getToken).mockReturnValue('tok')
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function freshModule() {
    return import('./useTaskPanelPrefs')
  }

  /** 用一份服务端快照把本地状态初始化到指定版本 */
  async function loadBaseline(data: Record<string, unknown>) {
    vi.mocked(api.get).mockResolvedValueOnce({ data })
    const mod = await freshModule()
    const prefs = mod.useTaskPanelPrefs()
    await prefs.loadPrefs()
    return { mod, prefs }
  }

  it('服务端推送更高版本时重拉整表，工作区头像随之更新', async () => {
    const { mod, prefs } = await loadBaseline({
      groupAvatars: { 'CLOUD:mao': '/uploads/old.png' },
      version: 10,
    })
    expect(prefs.groupAvatars.value).toEqual({ 'CLOUD:mao': '/uploads/old.png' })

    // CLI 写了新头像，版本推进到 11
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        groupAvatars: { 'CLOUD:mao': '/uploads/new.png', 'CLOUD:bookly': '/uploads/b.png' },
        groupAliases: { 'CLOUD:mao': '主仓库' },
        foldedGroups: ['CLOUD:old'],
        version: 11,
      },
    })

    await mod.applyRemoteTaskPanelUpdate(11)

    expect(prefs.groupAvatars.value).toEqual({
      'CLOUD:mao': '/uploads/new.png',
      'CLOUD:bookly': '/uploads/b.png',
    })
    expect(prefs.groupAliases.value).toEqual({ 'CLOUD:mao': '主仓库' })
    expect(prefs.foldedGroups.value).toEqual(new Set(['CLOUD:old']))
  })

  it('自己 PUT 成功的回环帧（版本未前进）不触发重拉', async () => {
    const { mod } = await loadBaseline({ groupAvatars: {}, version: 20 })
    await mod.applyRemoteTaskPanelUpdate(20)
    // 只有 loadBaseline 的那一次 GET
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(1)
  })

  it('更低版本的迟到帧不触发重拉，避免回退到旧快照', async () => {
    const { mod } = await loadBaseline({ groupAvatars: {}, version: 30 })
    await mod.applyRemoteTaskPanelUpdate(29)
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(1)
  })

  it('本地有未发出的改动（防抖窗口内）时跳过，避免冲掉本地编辑', async () => {
    const { mod, prefs } = await loadBaseline({
      groupAliases: { A: '甲' },
      version: 40,
    })

    // 用户刚重命名，仍在 300ms 防抖窗口内，尚未 PUT
    prefs.renameGroup('B', '乙')
    expect(prefs.groupAliases.value).toEqual({ A: '甲', B: '乙' })

    await mod.applyRemoteTaskPanelUpdate(41)

    // 没有重拉，本地待保存的改动仍在
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(1)
    expect(prefs.groupAliases.value).toEqual({ A: '甲', B: '乙' })
  })

  it('本地有在途 PUT 时跳过，等它自己收敛版本', async () => {
    const { mod, prefs } = await loadBaseline({ groupAvatars: {}, version: 50 })
    prefs.foldGroup('CLOUD:x')
    // 让防抖到期、PUT 挂起（不 resolve），模拟在途请求
    let releasePut: (v: unknown) => void = () => {}
    vi.mocked(api.put).mockReturnValueOnce(new Promise((resolve) => {
      releasePut = resolve as (v: unknown) => void
    }) as never)
    await vi.advanceTimersByTimeAsync(300)

    await mod.applyRemoteTaskPanelUpdate(51)
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(1)

    releasePut({ data: { foldedGroups: ['CLOUD:x'], version: 51 } })
    await vi.runAllTimersAsync()
  })

  it('第七轮 BUG-2：登出换号后 loadPrefs 不得回显上一账号偏好（模块级状态须重置）', async () => {
    // A 登录拉取
    const { mod, prefs } = await loadBaseline({
      groupAliases: { 'CLOUD:/a-ws': 'A 的别名' },
      groupAvatars: {},
      foldedGroups: [],
      version: 3,
    })
    expect(prefs.groupAliases.value).toEqual({ 'CLOUD:/a-ws': 'A 的别名' })

    // 模拟 auth.clearLocalSession：修复后应调用 resetTaskPanelPrefs（当前导出不存在 => 本用例先红）
    const resetFn = (mod as unknown as { resetTaskPanelPrefs?: () => void }).resetTaskPanelPrefs
    expect(typeof resetFn).toBe('function')
    resetFn!()

    // B 登录：首次 loadPrefs 必须真的发 GET 并拿到 B 数据
    vi.mocked(getToken).mockReturnValue('tokB')
    vi.mocked(api.get).mockResolvedValueOnce({
      data: {
        groupAliases: { 'CLOUD:/b-ws': 'B 的别名' },
        groupAvatars: {},
        foldedGroups: [],
        version: 1,
      },
    })
    await prefs.loadPrefs()
    expect(vi.mocked(api.get)).toHaveBeenCalledTimes(2)
    expect(prefs.groupAliases.value).toEqual({ 'CLOUD:/b-ws': 'B 的别名' })
  })

  it('未登录（无 token）时不请求服务端', async () => {
    vi.mocked(getToken).mockReturnValue(null)
    const mod = await freshModule()
    await mod.applyRemoteTaskPanelUpdate(60)
    expect(vi.mocked(api.get)).not.toHaveBeenCalled()
  })

  it('重拉失败时保留当前 UI，不清空已有头像', async () => {
    const { mod, prefs } = await loadBaseline({
      groupAvatars: { 'CLOUD:mao': '/uploads/keep.png' },
      version: 70,
    })
    vi.mocked(api.get).mockRejectedValueOnce(new Error('network'))

    await mod.applyRemoteTaskPanelUpdate(71)

    expect(prefs.groupAvatars.value).toEqual({ 'CLOUD:mao': '/uploads/keep.png' })
  })
})
