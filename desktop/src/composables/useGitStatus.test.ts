import { nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { useGitStatus } from './useGitStatus'
import type { WorkspaceGitProvider } from './workspace-git-provider'
import type { GitChangedFile, GitStatusResult } from '../types/git'

/**
 * 首屏远端确认回归（2026-10-28）。
 *
 * 原缺陷：Git 管理器 Tab 首屏只发只读 getStatus，remoteStatusAvailable 恒为 false
 * 且 remoteStatusError 为空，徽标回落到默认文案「远端不可用 / 远端状态不可用」——
 * 用户什么都没做就被提示故障。修法是开启 confirmRemote 后补一次 refreshStatus
 * （内含 fetch --prune），让 ahead/behind 与徽标拿到真实远端状态。
 */
function status(overrides: Partial<GitStatusResult> = {}): GitStatusResult {
  return {
    isGit: true,
    repoRoot: '/ws/repo',
    branch: 'main',
    insertions: 0,
    deletions: 0,
    changedFileCount: 0,
    remotes: ['origin'],
    hasRemote: true,
    hasHead: true,
    detachedHead: false,
    remoteStatusAvailable: false,
    files: [],
    ...overrides,
  }
}

function fakeProvider(overrides: Partial<WorkspaceGitProvider> = {}) {
  const calls = { getStatus: 0, refreshStatus: 0 }
  const provider = {
    getRepos: vi.fn(),
    async getStatus() {
      calls.getStatus++
      return status()
    },
    async refreshStatus() {
      calls.refreshStatus++
      return status({ remoteStatusAvailable: true, remoteStatusError: undefined, aheadCount: 0, behindCount: 2 })
    },
    ...overrides,
  } as unknown as WorkspaceGitProvider
  return { provider, calls }
}

/** 等两轮 microtask + tick：本地读取与确认都是异步链。 */
async function settle() {
  await nextTick()
  await nextTick()
  await Promise.resolve()
  await nextTick()
}

describe('useGitStatus 远端确认', () => {
  it('默认（侧边栏口径）不触发 refreshStatus', async () => {
    const { provider, calls } = fakeProvider()
    useGitStatus(ref(provider))
    await settle()
    expect(calls.getStatus).toBe(1)
    expect(calls.refreshStatus).toBe(0)
  })

  it('confirmRemote 时先出本地状态，再补一次远端确认', async () => {
    const { provider, calls } = fakeProvider()
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) })
    await settle()
    expect(calls.getStatus).toBe(1)
    expect(calls.refreshStatus).toBe(1)
    // 确认结果覆盖本地缓存：徽标与 ahead/behind 以远端为准
    expect(s.status.value?.remoteStatusAvailable).toBe(true)
    expect(s.status.value?.behindCount).toBe(2)
    expect(s.remoteLoading.value).toBe(false)
  })

  it('确认在途期间 remoteLoading 为 true，供徽标显示「确认中」', async () => {
    let release: (v: GitStatusResult) => void = () => {}
    const { provider } = fakeProvider({
      refreshStatus: vi.fn(
        () =>
          new Promise<GitStatusResult>((resolve) => {
            release = resolve
          }),
      ),
    } as unknown as Partial<WorkspaceGitProvider>)
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) })
    await settle()
    expect(s.remoteLoading.value).toBe(true)
    release(status({ remoteStatusAvailable: true }))
    await settle()
    expect(s.remoteLoading.value).toBe(false)
    expect(s.status.value?.remoteStatusAvailable).toBe(true)
  })

  it('非 git 目录不发确认请求（没有远端可 fetch）', async () => {
    const { provider, calls } = fakeProvider({
      getStatus: vi.fn(async () => {
        calls.getStatus++
        return status({ isGit: false, remoteStatusAvailable: false })
      }),
    } as unknown as Partial<WorkspaceGitProvider>)
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) })
    await settle()
    expect(calls.getStatus).toBe(1)
    expect(calls.refreshStatus).toBe(0)
    expect(s.remoteLoading.value).toBe(false)
  })

  it('远端确认失败保留本地状态，不清空变更清单', async () => {
    const { provider } = fakeProvider({
      refreshStatus: vi.fn(async () => {
        throw new Error('fetch 失败')
      }),
    } as unknown as Partial<WorkspaceGitProvider>)
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) })
    await settle()
    expect(s.error.value).toBe('')
    expect(s.status.value?.isGit).toBe(true)
    expect(s.remoteLoading.value).toBe(false)
  })

  it('provider 变化（切会话/切仓库）后迟到确认结果不写回', async () => {
    let release: (v: GitStatusResult) => void = () => {}
    const slow = {
      getRepos: vi.fn(),
      async getStatus() {
        return status()
      },
      refreshStatus: vi.fn(
        () =>
          new Promise<GitStatusResult>((resolve) => {
            release = resolve
          }),
      ),
    } as unknown as WorkspaceGitProvider
    const fast = fakeProvider().provider
    const providerRef = ref<WorkspaceGitProvider>(slow)
    const s = useGitStatus(providerRef, { confirmRemote: ref(true) })
    await settle()
    expect(s.remoteLoading.value).toBe(true)

    providerRef.value = fast
    await settle()
    // 新 provider 的确认已把 remoteLoading 接管为 true，随后正常置回
    release(status({ remoteStatusAvailable: true, behindCount: 99 }))
    await settle()
    expect(s.status.value?.remoteStatusAvailable).toBe(true)
    // 迟到结果被丢弃：behindCount 来自新仓库的确认，而不是旧仓库的 99
    expect(s.status.value?.behindCount).toBe(2)
    expect(s.remoteLoading.value).toBe(false)
  })

  it('切回非确认模式不再补确认（侧边栏与大 Tab 口径不互相污染）', async () => {
    const { provider, calls } = fakeProvider()
    const confirm = ref(true)
    const providerRef = ref<WorkspaceGitProvider>(provider)
    useGitStatus(providerRef, { confirmRemote: confirm })
    await settle()
    expect(calls.refreshStatus).toBe(1)

    confirm.value = false
    providerRef.value = provider
    await settle()
    expect(calls.refreshStatus).toBe(1)
  })
})

/**
 * 远端确认必须绑定「刚刚读到 status 的那次读取 + 那个 provider」（2026-11-25 回归）。
 *
 * 原缺陷：读取被后发请求作废（序号变了、status 仍是旧仓库的 isGit=true）或 provider
 * 身份已换（多仓库包装层随仓库列表重建）时，仍会拿旧 status 补一次 refreshStatus。
 * 多仓库工作区里这时 provider 已退化成裸引用，请求不带 repoPath → 打到工作区根目录 →
 * 后端报「当前工作区不是 Git 仓库」，前端弹红条（关子代理 Tab、切会话回来时命中）。
 */
describe('useGitStatus 远端确认绑定读取', () => {
  it('读取被后发请求作废时不再补确认（旧 status 不得复用）', async () => {
    let releasePending: (v: GitStatusResult) => void = () => {}
    const counts = { getStatus: 0, refreshStatus: 0 }
    const provider = {
      getRepos: vi.fn(),
      getStatus: () => {
        counts.getStatus++
        // 前两次立刻返回（首屏 + 重叠对里的第一次），第三次挂起等测试放行
        if (counts.getStatus <= 2) return Promise.resolve(status())
        return new Promise<GitStatusResult>((resolve) => { releasePending = resolve })
      },
      refreshStatus: async () => {
        counts.refreshStatus++
        return status({ remoteStatusAvailable: true })
      },
    } as unknown as WorkspaceGitProvider
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) })
    await settle()
    expect(counts.refreshStatus).toBe(1)

    // 两次重叠的「读状态 + 确认远端」（provider watcher 与 onActivated 各一次）：
    // 第二次把第一次的读取作废了，第一次不得拿着首屏那份旧 status 再发一次确认
    void s.refreshWithRemoteConfirmation()
    void s.refreshWithRemoteConfirmation()
    await settle()
    releasePending(status())
    await settle()

    // 只有生效的那次补了确认：总数 2（首屏 1 + 接管的那次 1），而不是 3
    expect(counts.getStatus).toBe(3)
    expect(counts.refreshStatus).toBe(2)
  })

  it('读取途中 provider 换身份：旧 provider 不补确认，新 provider 自己确认一次', async () => {
    let releaseSlow: (v: GitStatusResult) => void = () => {}
    const slowRefresh = vi.fn(async () => status())
    const slow = {
      getRepos: vi.fn(),
      getStatus: vi.fn(() => new Promise<GitStatusResult>((resolve) => { releaseSlow = resolve })),
      refreshStatus: slowRefresh,
    } as unknown as WorkspaceGitProvider

    const fastCalls = { getStatus: 0, refreshStatus: 0 }
    const fast = {
      getRepos: vi.fn(),
      async getStatus() { fastCalls.getStatus++; return status() },
      async refreshStatus() { fastCalls.refreshStatus++; return status({ remoteStatusAvailable: true }) },
    } as unknown as WorkspaceGitProvider

    const providerRef = ref<WorkspaceGitProvider>(slow)
    useGitStatus(providerRef, { confirmRemote: ref(true) })
    await settle()
    expect(slowRefresh).not.toHaveBeenCalled()

    providerRef.value = fast
    await settle()
    releaseSlow(status())
    await settle()

    // 旧 provider 的读取迟到：不得拿它的 status 去补确认（否则打到已失效的仓库引用上）
    expect(slowRefresh).not.toHaveBeenCalled()
    expect(fastCalls.refreshStatus).toBe(1)
  })
})

describe('useGitStatus 暂存区字段', () => {
  const staged: GitChangedFile[] = [
    { path: 'a.ts', changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: true },
  ]
  const unstaged: GitChangedFile[] = [
    { path: 'b.ts', changeType: 'MODIFIED', insertions: 1, deletions: 1, staged: false },
  ]

  it('新端响应写入 stagedFiles / unstagedFiles / stagingSupported，files 仍取 files', async () => {
    const { provider } = fakeProvider({
      getStatus: vi.fn(async () => status({
        stagingSupported: true,
        stagedFiles: staged,
        unstagedFiles: unstaged,
        files: [...staged, ...unstaged],
      })),
    })
    const s = useGitStatus(ref(provider))
    await settle()

    expect(s.stagingSupported.value).toBe(true)
    expect(s.stagedFiles.value).toEqual(staged)
    expect(s.unstagedFiles.value).toEqual(unstaged)
    expect(s.files.value).toEqual([...staged, ...unstaged])
  })

  it('旧端响应（缺新字段）：stagingSupported=false、stagedFiles=[]、unstagedFiles 退化为 files', async () => {
    const { provider } = fakeProvider({
      getStatus: vi.fn(async () => status({ files: unstaged })),
    })
    const s = useGitStatus(ref(provider))
    await settle()

    expect(s.stagingSupported.value).toBe(false)
    expect(s.stagedFiles.value).toEqual([])
    expect(s.unstagedFiles.value).toEqual(unstaged)
    expect(s.files.value).toEqual(unstaged)
  })

  it('confirmRemote 的远端确认结果同样写入新 refs', async () => {
    const confirmResult = status({
      stagingSupported: true,
      stagedFiles: staged,
      unstagedFiles: [],
      remoteStatusAvailable: true,
    })
    const { provider } = fakeProvider({
      refreshStatus: vi.fn(async () => confirmResult),
    })
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) })
    await settle()

    expect(s.stagingSupported.value).toBe(true)
    expect(s.stagedFiles.value).toEqual(staged)
    expect(s.unstagedFiles.value).toEqual([])
    expect(s.files.value).toEqual([])
  })

  it('非 Git 状态也归零为 false 与空数组', async () => {
    const { provider } = fakeProvider({
      getStatus: vi.fn(async () => status({ isGit: false })),
    })
    const s = useGitStatus(ref(provider))
    await settle()

    expect(s.stagingSupported.value).toBe(false)
    expect(s.stagedFiles.value).toEqual([])
    expect(s.unstagedFiles.value).toEqual([])
    expect(s.files.value).toEqual([])
  })

  it('provider 为空 / 读取异常时清空两区清单并归零 stagingSupported', async () => {
    const first = fakeProvider({
      getStatus: vi.fn(async () => status({
        stagingSupported: true,
        stagedFiles: staged,
        unstagedFiles: unstaged,
        files: [...staged, ...unstaged],
      })),
    }).provider
    const providerRef = ref<WorkspaceGitProvider | null>(first)
    const s = useGitStatus(providerRef)
    await settle()
    expect(s.stagingSupported.value).toBe(true)
    expect(s.stagedFiles.value).toHaveLength(1)

    // provider 变为空（切会话 / 切仓库瞬间）
    providerRef.value = null
    await settle()
    expect(s.files.value).toEqual([])
    expect(s.stagedFiles.value).toEqual([])
    expect(s.unstagedFiles.value).toEqual([])
    expect(s.stagingSupported.value).toBe(false)

    // 读取异常
    const failing = fakeProvider({
      getStatus: vi.fn(async () => {
        throw new Error('读取 Git 状态失败')
      }),
    }).provider
    providerRef.value = failing
    await settle()
    expect(s.error.value).toBe('读取 Git 状态失败')
    expect(s.files.value).toEqual([])
    expect(s.stagedFiles.value).toEqual([])
    expect(s.unstagedFiles.value).toEqual([])
    expect(s.stagingSupported.value).toBe(false)
  })
})

describe('useGitStatus 乐观暂存更新', () => {
  const file = (path: string, overrides: Partial<GitChangedFile> = {}): GitChangedFile => ({
    path,
    changeType: 'MODIFIED',
    insertions: 1,
    deletions: 0,
    ...overrides,
  })

  async function ready() {
    const initial = status({
      stagingSupported: true,
      files: [],
      stagedFiles: [file('keep.ts', { staged: true })],
      unstagedFiles: [
        file('a.ts', { staged: false, untracked: true, changeType: 'CREATED' }),
        file('b.ts', { staged: false }),
      ],
      changedFileCount: 3,
    })
    const { provider } = fakeProvider({ getStatus: vi.fn(async () => initial) })
    const s = useGitStatus(ref(provider))
    await settle()
    return s
  }

  it('optimisticStage 立即把文件移入暂存区并更新变更计数（不发请求）', async () => {
    const s = await ready()
    s.optimisticStage(['a.ts'])
    expect(s.stagedFiles.value.map((f) => f.path)).toEqual(['keep.ts', 'a.ts'])
    expect(s.stagedFiles.value[1]).toMatchObject({ staged: true, untracked: false })
    expect(s.unstagedFiles.value.map((f) => f.path)).toEqual(['b.ts'])
    expect(s.status.value?.changedFileCount).toBe(3)
  })

  it('optimisticUnstage 立即把文件移回未暂存区；支持全部 paths=null', async () => {
    const s = await ready()
    s.optimisticUnstage(null)
    expect(s.stagedFiles.value).toEqual([])
    expect(s.unstagedFiles.value.map((f) => f.path)).toEqual(['a.ts', 'b.ts', 'keep.ts'])
    expect(s.status.value?.changedFileCount).toBe(3)
  })

  it('暂存区能力不可用（旧端）时乐观更新不生效', async () => {
    const { provider } = fakeProvider({
      getStatus: vi.fn(async () => status({ files: [file('old.ts')] })),
    })
    const s = useGitStatus(ref(provider))
    await settle()
    s.optimisticStage(null)
    expect(s.stagedFiles.value).toEqual([])
    expect(s.unstagedFiles.value.map((f) => f.path)).toEqual(['old.ts'])
  })
})
