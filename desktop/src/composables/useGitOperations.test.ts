// 两步提交（中央 Tab）在 useGitOperations 里的分发与 toast 口径：
// commit-with-message 必须透传 message/repoPath 到 provider.commitWithMessage，
// 成功 toast 与一步提交同款（含短哈希与标题），失败只 toast 不抛错，且沿用全局防重入。
import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}))

import { ElMessage } from 'element-plus'
import { ref } from 'vue'
import { useGitOperations } from './useGitOperations'

function stubProvider(overrides: Record<string, unknown> = {}) {
  return {
    commit: vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'abc1234', commitTitle: 'feat: x' })),
    commitWithMessage: vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'def5678', commitTitle: 'wip 随手一改' })),
    ...overrides,
  } as any
}

describe('useGitOperations commit-with-message', () => {
  beforeEach(() => {
    vi.mocked(ElMessage.success).mockClear()
    vi.mocked(ElMessage.error).mockClear()
  })

  it('透传 message 与 repoPath，成功 toast 含短哈希与标题', async () => {
    const p = stubProvider()
    const { run } = useGitOperations(ref(p))

    const result = await run('commit-with-message', 'wip 随手一改', 'sub-repo')

    expect(p.commitWithMessage).toHaveBeenCalledWith('wip 随手一改', 'sub-repo')
    expect(result?.success).toBe(true)
    expect(ElMessage.success).toHaveBeenCalledWith('提交成功 def5678：wip 随手一改')
  })

  it('失败只 toast 具体原因，不向调用方抛错', async () => {
    const p = stubProvider({ commitWithMessage: vi.fn(async () => ({ success: false, operation: 'commit', error: '提交信息不能为空' })) })
    const { run } = useGitOperations(ref(p))

    const result = await run('commit-with-message', '   ')

    expect(result?.success).toBe(false)
    expect(ElMessage.error).toHaveBeenCalledWith('提交信息不能为空')
  })

  it('provider 缺失时直接返回 null', async () => {
    const { run } = useGitOperations(ref(null))
    expect(await run('commit-with-message', 'x')).toBeNull()
  })

  it('在途时第二次调用直接返回 null（与一步提交共用防重入）', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    const p = stubProvider({ commitWithMessage: vi.fn(() => new Promise((resolve) => { resolveFirst = resolve })) })
    const { run } = useGitOperations(ref(p))

    const first = run('commit-with-message', '第一条')
    expect(await run('commit-with-message', '第二条')).toBeNull()

    resolveFirst({ success: true, operation: 'commit', commitHash: 'aaa', commitTitle: '第一条' })
    expect((await first)?.success).toBe(true)
    expect(p.commitWithMessage).toHaveBeenCalledTimes(1)
    expect(p.commitWithMessage).toHaveBeenCalledWith('第一条')
  })
})

describe('useGitOperations discard', () => {
  it('把 null（全部）与摘要、路径数组原样交给 provider.discard', async () => {
    const discard = vi.fn(async () => ({ success: true, operation: 'discard', message: '已撤销全部未提交改动' }))
    const { run } = useGitOperations(ref(stubProvider({ discard })))

    await run('discard', null, 'digest-1')
    await run('discard', ['a.txt', 'src/b.ts'])

    expect(discard.mock.calls).toEqual([[null, 'digest-1'], [['a.txt', 'src/b.ts']]])
    expect(ElMessage.success).toHaveBeenCalledWith('已撤销全部未提交改动')
  })
})

describe('useGitOperations stage / unstage', () => {
  beforeEach(() => {
    vi.mocked(ElMessage.success).mockClear()
    vi.mocked(ElMessage.error).mockClear()
  })

  it('stage 分发到 provider.stage，paths 原样透传（null 全部 / 显式数组），成功 toast 用服务端文案', async () => {
    const stage = vi.fn(async () => ({ success: true, operation: 'stage', message: '已暂存 1 个文件' }))
    const { run } = useGitOperations(ref(stubProvider({ stage })))

    const single = await run('stage', ['a.txt'])
    expect(stage).toHaveBeenCalledWith(['a.txt'])
    expect(single?.success).toBe(true)
    expect(ElMessage.success).toHaveBeenCalledWith('已暂存 1 个文件')

    await run('stage', null)
    expect(stage).toHaveBeenLastCalledWith(null)
  })

  it('unstage 分发到 provider.unstage，失败只 toast 原因不抛错', async () => {
    const unstage = vi.fn(async () => ({ success: false, operation: 'unstage', error: '没有可取消暂存的更改' }))
    const { run } = useGitOperations(ref(stubProvider({ unstage })))

    const result = await run('unstage', null, 'sub-repo')
    expect(unstage).toHaveBeenCalledWith(null, 'sub-repo')
    expect(result?.success).toBe(false)
    expect(ElMessage.error).toHaveBeenCalledWith('没有可取消暂存的更改')
  })

  it('成功但无 message 时按操作名兜底文案', async () => {
    const stage = vi.fn(async () => ({ success: true, operation: 'stage' }))
    const unstage = vi.fn(async () => ({ success: true, operation: 'unstage' }))
    const { run } = useGitOperations(ref(stubProvider({ stage, unstage })))

    await run('stage', ['a.txt'])
    expect(ElMessage.success).toHaveBeenCalledWith('暂存成功')
    await run('unstage', ['a.txt'])
    expect(ElMessage.success).toHaveBeenLastCalledWith('取消暂存成功')
  })

  it('与其它写操作全局互斥：在途时第二次调用直接返回 null', async () => {
    let resolveFirst: (value: unknown) => void = () => {}
    const stage = vi.fn(() => new Promise((resolve) => { resolveFirst = resolve }))
    const commit = vi.fn(async () => ({ success: true, operation: 'commit' }))
    const p = stubProvider({ stage, commit })
    const { run, operation } = useGitOperations(ref(p))

    const first = run('stage', ['a.txt'])
    expect(operation.value).toBe('stage')
    expect(await run('commit', undefined, 'staged')).toBeNull()
    expect(await run('stage', ['b.txt'])).toBeNull()
    expect(commit).not.toHaveBeenCalled()
    expect(stage).toHaveBeenCalledTimes(1)

    resolveFirst({ success: true, operation: 'stage', message: '已暂存 1 个文件' })
    expect((await first)?.success).toBe(true)
    expect(operation.value).toBeNull()
  })
})

describe('useGitOperations commit scope 透传', () => {
  it('commit 的第二参 scope 与 commit-with-message 的第三参 scope 原样交给 provider', async () => {
    const commit = vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'abc1234', commitTitle: 'feat: x' }))
    const commitWithMessage = vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'def5678', commitTitle: 'msg' }))
    const p = stubProvider({ commit, commitWithMessage })
    const { run } = useGitOperations(ref(p))

    await run('commit', undefined, 'staged')
    expect(commit).toHaveBeenCalledWith(undefined, 'staged')

    await run('commit-with-message', 'feat: x', undefined, 'staged')
    expect(commitWithMessage).toHaveBeenCalledWith('feat: x', undefined, 'staged')

    await run('commit-with-message', 'feat: x', 'sub-repo', 'all')
    expect(commitWithMessage).toHaveBeenLastCalledWith('feat: x', 'sub-repo', 'all')
  })
})
