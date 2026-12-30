// 本地 Git 提交失败原因透传回归用例（2026-10-13 round3 BUG-5）。
//
// 原缺陷：gitCommitInput 的失败契约是返回 { error: string }（字符串），
// 而 failedOperation 只对 Error 实例保留 message，直接传字符串会被换成
// 笼统的「Git 操作失败」，排障时看不到真实原因。
import { describe, expect, it, vi, beforeEach } from 'vitest'

vi.mock('../api', () => ({
  api: {
    get: vi.fn(async () => ({ code: 0, data: [] })),
    post: vi.fn(async () => ({ code: 0, data: {} })),
    put: vi.fn(async () => ({ code: 0, data: {} })),
    delete: vi.fn(async () => ({ code: 0, data: {} })),
  },
}))

import { ref } from 'vue'
import { createCloudGitProvider, createLocalGitProvider, useWorkspaceGitProvider } from './workspace-git-provider'
import { api } from '../api'

describe('createLocalGitProvider.commit', () => {
  beforeEach(() => {
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('gitCommitInput 解析仓库失败时透传具体原因，而不是笼统的「Git 操作失败」', async () => {
    // Electron 侧 buildCommitInput 在 resolveRepository 抛错时返回 { error: message }（字符串）。
    const gitCommitInput = vi.fn(async () => ({ error: '当前工作区不是 Git 仓库' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitInput } }

    const provider = createLocalGitProvider('/tmp/ws', '1')
    const result = await provider.commit()

    expect(result.success).toBe(false)
    expect(result.error).toBe('当前工作区不是 Git 仓库')
  });

  it('多仓库模式下所选子仓库被外部删除时同样透传原因', async () => {
    const gitCommitInput = vi.fn(async () => ({ error: '目录不存在' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitInput } }

    const provider = createLocalGitProvider('/tmp/ws', '1')
    const result = await provider.commit('sub-repo')

    expect(result.success).toBe(false)
    expect(result.error).toBe('目录不存在')
  });
})

// ===== Git 管理器中央 Tab：provider 九方法（LOCAL IPC / CLOUD REST） =====

describe('createLocalGitProvider git manager methods', () => {
  beforeEach(() => {
    vi.mocked(api.post).mockClear()
    vi.mocked(api.get).mockClear()
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('getLog 透传分页参数与 repoPath，解包数组', async () => {
    const gitLog = vi.fn(async () => [{ hash: 'h', shortHash: 'h', title: 't', author: 'a', date: 'd' }])
    ;(globalThis as any).window = { electronAPI: { gitLog } }
    const provider = createLocalGitProvider('/tmp/ws', '1')

    const entries = await provider.getLog({ limit: 50, offset: 100, allBranches: true }, 'sub-repo')
    expect(gitLog).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', { limit: 50, offset: 100, allBranches: true })
    expect(entries).toHaveLength(1)
    expect(entries[0].parents).toEqual([])
  })

  it('读方法遇 IPC { error } 抛错，供各视图展示错误 + 重试', async () => {
    const gitLog = vi.fn(async () => ({ error: '当前工作区不是 Git 仓库' }))
    ;(globalThis as any).window = { electronAPI: { gitLog } }
    const provider = createLocalGitProvider('/tmp/ws', '1')
    await expect(provider.getLog()).rejects.toThrow('当前工作区不是 Git 仓库')
  })

  it('getCommitFiles 归一化返回，缺失字段兜底', async () => {
    const gitCommitFiles = vi.fn(async () => ({ hash: 'abc', files: [{ path: 'a', changeType: 'MODIFIED', insertions: 1, deletions: 0 }] }))
    ;(globalThis as any).window = { electronAPI: { gitCommitFiles } }
    const provider = createLocalGitProvider('/tmp/ws', '1')

    const result = await provider.getCommitFiles('abc1234', 'sub-repo')
    expect(gitCommitFiles).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'abc1234')
    expect(result.files).toHaveLength(1)

    const gitCommitFilesBad = vi.fn(async () => ({ error: '提交不存在' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitFiles: gitCommitFilesBad } }
    await expect(createLocalGitProvider('/tmp/ws', '1').getCommitFiles('abc1234')).rejects.toThrow('提交不存在')
  })

  it('getCommitFileDiff 归一化 before/after', async () => {
    const gitCommitFileDiff = vi.fn(async () => ({ path: 'a', changeType: 'MODIFIED', beforeContent: 'x\n', afterContent: 'y\n' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitFileDiff } }
    const provider = createLocalGitProvider('/tmp/ws', '1')

    const diff = await provider.getCommitFileDiff('abc1234', 'a.txt', 'sub-repo')
    expect(gitCommitFileDiff).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'abc1234', 'a.txt', undefined)
    expect(diff.afterContent).toBe('y\n')

    // 改名提交必须把 oldPath 透传到 IPC：before 取自父提交的旧路径
    await provider.getCommitFileDiff('abc1234', 'b.txt', 'sub-repo', 'a.txt')
    expect(gitCommitFileDiff).toHaveBeenLastCalledWith('/tmp/ws', 'sub-repo', 'abc1234', 'b.txt', 'a.txt')
  })

  it('getBranches/getStashes/getRemotes 解包数组', async () => {
    const gitBranches = vi.fn(async () => [{ name: 'main', isCurrent: true, isRemote: false }])
    const gitStashes = vi.fn(async () => [{ ref: 'stash@{0}', message: 'wip', date: 'd' }])
    const gitRemotes = vi.fn(async () => [{ name: 'origin', fetchUrl: 'u', pushUrl: 'u' }])
    ;(globalThis as any).window = { electronAPI: { gitBranches, gitStashes, gitRemotes } }
    const provider = createLocalGitProvider('/tmp/ws', '1')

    expect(await provider.getBranches('r')).toHaveLength(1)
    expect(await provider.getStashes('r')).toHaveLength(1)
    expect(await provider.getRemotes('r')).toHaveLength(1)
    expect(gitBranches).toHaveBeenCalledWith('/tmp/ws', 'r')
  })

  it('fetchRemote/switchBranch/stashOp 成功后落 LOCAL 活动记录', async () => {
    const gitFetch = vi.fn(async () => ({ success: true, operation: 'fetch', message: '远端已更新' }))
    const gitSwitchBranch = vi.fn(async () => ({ success: true, operation: 'switch', branch: 'main' }))
    const gitStashOp = vi.fn(async () => ({ success: true, operation: 'stash', message: '已应用 stash@{0}' }))
    ;(globalThis as any).window = { electronAPI: { gitFetch, gitSwitchBranch, gitStashOp } }
    const provider = createLocalGitProvider('/tmp/ws', '7')

    const fetched = await provider.fetchRemote('sub-repo')
    expect(fetched.success).toBe(true)
    expect(gitFetch).toHaveBeenCalledWith('/tmp/ws', 'sub-repo')

    const switched = await provider.switchBranch('main', { create: true }, 'sub-repo')
    expect(switched.success).toBe(true)
    expect(gitSwitchBranch).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'main', true)

    const stashed = await provider.stashOp('pop', 'stash@{0}', 'sub-repo')
    expect(stashed.success).toBe(true)
    expect(gitStashOp).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'pop', 'stash@{0}')

    // 三个写操作各记一次活动，operation 白名称为 fetch/switch/stash
    expect(vi.mocked(api.post)).toHaveBeenCalledTimes(3)
    const operations = vi.mocked(api.post).mock.calls.map((c) => (c[1] as any).result.operation)
    expect(operations).toEqual(['fetch', 'switch', 'stash'])
  })

  it('写操作 IPC 抛错时转 failedOperation 且不中断', async () => {
    const gitFetch = vi.fn(async () => { throw new Error('fetch 失败') })
    ;(globalThis as any).window = { electronAPI: { gitFetch } }
    const provider = createLocalGitProvider('/tmp/ws', '1')

    const result = await provider.fetchRemote()
    expect(result.success).toBe(false)
    expect(result.operation).toBe('fetch')
    expect(result.error).toBe('fetch 失败')
  })
})

describe('createCloudGitProvider git manager methods', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockClear()
    vi.mocked(api.post).mockClear()
  })

  it('读方法按 REST 端点与查询参数取数，非数组兜底空列表', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [{ hash: 'h' }] } as never)
    const provider = createCloudGitProvider('7')

    // 旧后端不返回 parents：兜底为 []
    expect(await provider.getLog({ limit: 50, offset: 0 }, 'r')).toEqual([{ hash: 'h', parents: [] }])
    expect(vi.mocked(api.get).mock.calls[0]).toEqual(['/files/workspace-git-log', {
      params: { sessionId: 7, repoPath: 'r', limit: 50, offset: 0, path: undefined },
      skipErrorToast: true,
    }])

    vi.mocked(api.get).mockResolvedValue({ data: null } as never)
    expect(await provider.getBranches('r')).toEqual([])
    expect(vi.mocked(api.get).mock.calls[1]).toEqual(['/files/workspace-git-branches', { params: { sessionId: 7, repoPath: 'r' }, skipErrorToast: true }])
  })

  it('getLog 的 allBranches 透传为查询参数，已有 parents 原样保留', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: [{ hash: 'h', parents: ['p'] }] } as never)
    const provider = createCloudGitProvider('7')
    expect(await provider.getLog({ allBranches: true })).toEqual([{ hash: 'h', parents: ['p'] }])
    expect(vi.mocked(api.get).mock.calls[0][1]).toMatchObject({ params: { allBranches: true } })
  })

  it('getCommitFileDiff 请求失败转 unavailableReason，不抛错', async () => {
    vi.mocked(api.get).mockRejectedValue(new Error('提交不存在'))
    const provider = createCloudGitProvider('7')

    const diff = await provider.getCommitFileDiff('abc1234', 'a.txt', 'r')
    expect(diff.path).toBe('a.txt')
    expect(diff.unavailableReason).toBe('提交不存在')
    expect(vi.mocked(api.get).mock.calls[0]).toEqual(['/files/workspace-git-commit-file-diff', {
      params: { sessionId: 7, repoPath: 'r', hash: 'abc1234', path: 'a.txt', oldPath: undefined },
      skipErrorToast: true,
    }])

    // 改名提交的 oldPath 进查询参数
    await createCloudGitProvider('7').getCommitFileDiff('abc1234', 'b.txt', 'r', 'a.txt')
    expect(vi.mocked(api.get).mock.calls[1]).toEqual(['/files/workspace-git-commit-file-diff', {
      params: { sessionId: 7, repoPath: 'r', hash: 'abc1234', path: 'b.txt', oldPath: 'a.txt' },
      skipErrorToast: true,
    }])
  })

  it('写方法失败转 failedOperation，保留 operation 标识', async () => {
    vi.mocked(api.post).mockRejectedValue(new Error('分支名无效'))
    const provider = createCloudGitProvider('7')

    const switched = await provider.switchBranch('bad..name', undefined, 'r')
    expect(switched.success).toBe(false)
    expect(switched.operation).toBe('switch')
    expect(switched.error).toBe('分支名无效')
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-switch-branch', {
      sessionId: 7, repoPath: 'r', branch: 'bad..name', create: false,
    }, { timeout: 150_000, skipErrorToast: true }])
  })

  it('refreshStatus 150s / fetchRemote 180s 超时预算调用（须大于服务端对应 op 档位）', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: {} } as never)
    const provider = createCloudGitProvider('7')

    await provider.refreshStatus('r')
    await provider.fetchRemote('r')

    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-refresh', {
      sessionId: 7, repoPath: 'r',
    }, { timeout: 150_000, skipErrorToast: true }])
    expect(vi.mocked(api.post).mock.calls[1]).toEqual(['/files/workspace-git-fetch', {
      sessionId: 7, repoPath: 'r',
    }, { timeout: 180_000, skipErrorToast: true }])
  })
})

// ===== 两步提交（中央 Tab）：generateCommitMessage / commitWithMessage =====

describe('createLocalGitProvider two-step commit', () => {
  beforeEach(() => {
    vi.mocked(api.post).mockClear()
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('generateCommitMessage 收集变更 + 调 LLM 接口返回消息，不触发提交', async () => {
    const changes = { files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], diffBytes: 10, truncated: false }
    const gitCommitInput = vi.fn(async () => changes)
    const gitCommit = vi.fn()
    ;(globalThis as any).window = { electronAPI: { gitCommitInput, gitCommit } }
    vi.mocked(api.post).mockResolvedValue({ data: { title: 'feat: x', message: 'feat: x\n\n- y' } } as never)

    const provider = createLocalGitProvider('/tmp/ws', '1')
    const generated = await provider.generateCommitMessage('sub-repo')

    expect(generated.message).toBe('feat: x\n\n- y')
    expect(gitCommitInput).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', undefined)
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/git-commit-message', {
      sessionId: 1, changes,
    }, { timeout: 150_000, skipErrorToast: true }])
    expect(gitCommit).not.toHaveBeenCalled()
  })

  it('generateCommitMessage 把 scope 透传给 gitCommitInput（生成暂存区提交信息）', async () => {
    const changes = { files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], diffBytes: 10, truncated: false }
    const gitCommitInput = vi.fn(async () => changes)
    ;(globalThis as any).window = { electronAPI: { gitCommitInput } }
    vi.mocked(api.post).mockResolvedValue({ data: { title: 'feat: x', message: 'feat: x' } } as never)

    await createLocalGitProvider('/tmp/ws', '1').generateCommitMessage('sub-repo', 'staged')

    expect(gitCommitInput).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'staged')
  })

  it('generateCommitMessage 读取变更失败时抛具体原因（与一步提交同款透传）', async () => {
    const gitCommitInput = vi.fn(async () => ({ error: '当前工作区不是 Git 仓库' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitInput } }

    await expect(createLocalGitProvider('/tmp/ws', '1').generateCommitMessage()).rejects.toThrow('当前工作区不是 Git 仓库')
  })

  it('commitWithMessage 带用户消息调 IPC 并落 LOCAL 活动记录', async () => {
    const gitCommit = vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'abc1234', commitTitle: 'wip 随手一改' }))
    ;(globalThis as any).window = { electronAPI: { gitCommit } }

    const result = await createLocalGitProvider('/tmp/ws', '7').commitWithMessage('wip 随手一改', 'sub-repo')

    expect(result.success).toBe(true)
    expect(gitCommit).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'wip 随手一改', undefined)
    expect(vi.mocked(api.post).mock.calls[0]?.[0]).toBe('/files/workspace-git-activity')
  })

  it('commit 把 scope 透传给 gitCommitInput 与 gitCommit', async () => {
    const changes = { files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], diffBytes: 10, truncated: false }
    const gitCommitInput = vi.fn(async () => changes)
    const gitCommit = vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'abc1234', commitTitle: 'feat: x' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitInput, gitCommit } }
    vi.mocked(api.post).mockResolvedValue({ data: { title: 'feat: x', message: 'feat: x' } } as never)

    const result = await createLocalGitProvider('/tmp/ws', '7').commit('sub-repo', 'staged')

    expect(result.success).toBe(true)
    expect(gitCommitInput).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'staged')
    expect(gitCommit).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'feat: x', 'staged')
  })

  it('commitWithMessage 把 scope 透传给 gitCommit', async () => {
    const gitCommit = vi.fn(async () => ({ success: true, operation: 'commit', commitHash: 'abc1234', commitTitle: 'wip' }))
    ;(globalThis as any).window = { electronAPI: { gitCommit } }

    await createLocalGitProvider('/tmp/ws', '7').commitWithMessage('wip', 'sub-repo', 'all')

    expect(gitCommit).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'wip', 'all')
  })
})

describe('createCloudGitProvider two-step commit', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockClear()
    vi.mocked(api.post).mockClear()
  })

  it('generateCommitMessage 走服务端组装端点（diff 载荷不下发前端）', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { title: 'feat: x', message: 'feat: x\n\n- y' } } as never)

    const generated = await createCloudGitProvider('7').generateCommitMessage('r')

    expect(generated.title).toBe('feat: x')
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-commit-message', {
      sessionId: 7, repoPath: 'r',
    }, { timeout: 180_000, skipErrorToast: true }])
  })

  it('commitWithMessage 把用户消息带进 commit 端点，失败转 failedOperation', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'commit', commitHash: 'h', commitTitle: 't' } } as never)

    const result = await createCloudGitProvider('7').commitWithMessage('wip 随手一改', 'r')

    expect(result.success).toBe(true)
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-commit', {
      sessionId: 7, repoPath: 'r', message: 'wip 随手一改',
    }, { timeout: 270_000, skipErrorToast: true }])

    vi.mocked(api.post).mockRejectedValue(new Error('提交信息不能为空'))
    const failed = await createCloudGitProvider('7').commitWithMessage('   ', 'r')
    expect(failed.success).toBe(false)
    expect(failed.error).toBe('提交信息不能为空')
  })

  it('CLOUD generateCommitMessage / commitWithMessage / commit 显式 scope 进请求体，缺省不带', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'commit' } } as never)
    const provider = createCloudGitProvider('7')

    await provider.generateCommitMessage('r', 'staged')
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-commit-message', {
      sessionId: 7, repoPath: 'r', scope: 'staged',
    }, { timeout: 180_000, skipErrorToast: true }])

    await provider.commitWithMessage('msg', 'r', 'staged')
    expect(vi.mocked(api.post).mock.calls[1]).toEqual(['/files/workspace-git-commit', {
      sessionId: 7, repoPath: 'r', message: 'msg', scope: 'staged',
    }, { timeout: 270_000, skipErrorToast: true }])

    await provider.commit('r', 'all')
    expect(vi.mocked(api.post).mock.calls[2]).toEqual(['/files/workspace-git-commit', {
      sessionId: 7, repoPath: 'r', scope: 'all',
    }, { timeout: 270_000, skipErrorToast: true }])

    // 缺省 scope 不写进请求体（旧端忽略多余字段，保持既有请求形状）
    await provider.commit('r')
    expect(vi.mocked(api.post).mock.calls[3]).toEqual(['/files/workspace-git-commit', {
      sessionId: 7, repoPath: 'r',
    }, { timeout: 270_000, skipErrorToast: true }])
  })
})

describe('getFileDiff scope', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset()
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('CLOUD：scope 走查询参数，缺省不带 scope', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: { path: 'a.ts', changeType: 'MODIFIED', beforeContent: 'x', afterContent: 'y' } } as never)
    const provider = createCloudGitProvider('7')

    await provider.getFileDiff('a.ts', 'r', 'staged')
    expect(vi.mocked(api.get).mock.calls[0]).toEqual(['/files/workspace-git-diff', {
      params: { sessionId: 7, repoPath: 'r', path: 'a.ts', scope: 'staged' },
      skipErrorToast: true,
    }])

    await provider.getFileDiff('a.ts', 'r')
    expect(vi.mocked(api.get).mock.calls[1]).toEqual(['/files/workspace-git-diff', {
      params: { sessionId: 7, repoPath: 'r', path: 'a.ts' },
      skipErrorToast: true,
    }])
  })

  it('LOCAL：scope 作为第四参透传给 gitFileDiff IPC', async () => {
    const gitFileDiff = vi.fn(async () => ({ path: 'a.ts', changeType: 'MODIFIED', beforeContent: 'x', afterContent: 'y' }))
    ;(globalThis as any).window = { electronAPI: { gitFileDiff } }
    const provider = createLocalGitProvider('/tmp/ws', '1')

    const staged = await provider.getFileDiff('a.ts', 'sub-repo', 'staged')
    expect(gitFileDiff).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', 'a.ts', 'staged')
    expect(staged.afterContent).toBe('y')

    await provider.getFileDiff('a.ts', 'sub-repo', 'unstaged')
    expect(gitFileDiff).toHaveBeenLastCalledWith('/tmp/ws', 'sub-repo', 'a.ts', 'unstaged')
  })
})

describe('normalizeStatus 暂存区字段', () => {
  beforeEach(() => {
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('新端响应：两区列表按所在分区补写 staged，files 保留为 staged:false', async () => {
    const gitStatus = vi.fn(async () => ({
      isGit: true,
      branch: 'main',
      insertions: 2,
      deletions: 1,
      changedFileCount: 2,
      remotes: [],
      hasRemote: false,
      hasHead: true,
      detachedHead: false,
      remoteStatusAvailable: false,
      stagingSupported: true,
      // 端上缺省 / 写反的 staged 标记一律按所在列表覆盖
      stagedFiles: [{ path: 'a.ts', changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: false }],
      unstagedFiles: [{ path: 'b.ts', changeType: 'MODIFIED', insertions: 1, deletions: 1, staged: true }],
      files: [{ path: 'a.ts', changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: true }],
    }))
    ;(globalThis as any).window = { electronAPI: { gitStatus } }

    const result = await createLocalGitProvider('/tmp/ws', '1').getStatus('sub-repo')

    expect(gitStatus).toHaveBeenCalledWith('/tmp/ws', 'sub-repo')
    expect(result.stagingSupported).toBe(true)
    expect(result.stagedFiles?.map((f) => [f.path, f.staged])).toEqual([['a.ts', true]])
    expect(result.unstagedFiles?.map((f) => [f.path, f.staged])).toEqual([['b.ts', false]])
    expect(result.files.map((f) => [f.path, f.staged])).toEqual([['a.ts', false]])
  })

  it('旧端响应（缺新字段）：stagingSupported=false，stagedFiles=[]，unstagedFiles=files', async () => {
    const gitStatus = vi.fn(async () => ({
      isGit: true,
      branch: 'main',
      insertions: 1,
      deletions: 0,
      changedFileCount: 1,
      remotes: [],
      hasRemote: false,
      hasHead: true,
      detachedHead: false,
      remoteStatusAvailable: false,
      files: [{ path: 'a.ts', changeType: 'MODIFIED', insertions: 1, deletions: 0 }],
    }))
    ;(globalThis as any).window = { electronAPI: { gitStatus } }

    const result = await createLocalGitProvider('/tmp/ws', '1').getStatus()

    expect(result.stagingSupported).toBe(false)
    expect(result.stagedFiles).toEqual([])
    expect(result.unstagedFiles).toEqual([
      { path: 'a.ts', oldPath: undefined, changeType: 'MODIFIED', untracked: false, insertions: 1, deletions: 0, binary: false, staged: false },
    ])
    expect(result.files).toHaveLength(1)
  })

  it('非 Git / 错误状态也显式带 stagingSupported=false 与两个空数组', async () => {
    const gitStatus = vi.fn(async () => ({ isGit: false, error: '当前工作区不是 Git 仓库' }))
    ;(globalThis as any).window = { electronAPI: { gitStatus } }

    const result = await createLocalGitProvider('/tmp/ws', '1').getStatus()

    expect(result.isGit).toBe(false)
    expect(result.stagingSupported).toBe(false)
    expect(result.stagedFiles).toEqual([])
    expect(result.unstagedFiles).toEqual([])
    expect(result.files).toEqual([])
    expect(result.error).toBe('当前工作区不是 Git 仓库')
  })

  it('CLOUD getStatus 同样归一化新字段', async () => {
    vi.mocked(api.get).mockResolvedValue({ data: {
      isGit: true,
      insertions: 0,
      deletions: 0,
      changedFileCount: 1,
      remotes: [],
      hasRemote: false,
      hasHead: false,
      detachedHead: false,
      remoteStatusAvailable: false,
      stagingSupported: true,
      stagedFiles: [{ path: 'staged.ts', changeType: 'CREATED', insertions: 1, deletions: 0 }],
      unstagedFiles: [{ path: 'untracked.ts', changeType: 'CREATED', untracked: true, insertions: 0, deletions: 0 }],
      files: [],
    } } as never)

    const result = await createCloudGitProvider('7').getStatus('r')

    expect(result.stagingSupported).toBe(true)
    expect(result.stagedFiles?.[0]).toMatchObject({ path: 'staged.ts', staged: true })
    expect(result.unstagedFiles?.[0]).toMatchObject({ path: 'untracked.ts', staged: false, untracked: true })
    expect(result.files).toEqual([])
  })
})

describe('stage / unstage', () => {
  beforeEach(() => {
    vi.mocked(api.post).mockClear()
    vi.mocked(api.post).mockReset()
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('CLOUD stage / unstage 打对应端点并原样透传 paths / repoPath', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'stage', message: '已暂存 1 个文件' } } as any)
    const provider = createCloudGitProvider('3')

    const staged = await provider.stage(['a.ts'], 'sub-repo')
    expect(staged.success).toBe(true)
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-stage', {
      sessionId: 3, repoPath: 'sub-repo', paths: ['a.ts'],
    }, { timeout: 60_000, skipErrorToast: true }])

    await provider.unstage(null, 'sub-repo')
    expect(vi.mocked(api.post).mock.calls[1]).toEqual(['/files/workspace-git-unstage', {
      sessionId: 3, repoPath: 'sub-repo', paths: null,
    }, { timeout: 60_000, skipErrorToast: true }])
  })

  it('CLOUD paths 缺省原样透传，不兜底成 null', async () => {
    vi.mocked(api.post).mockResolvedValue({ data: { success: false, operation: 'stage', error: '未指定要暂存的文件' } } as any)
    const provider = createCloudGitProvider('3')

    const result = await provider.stage(undefined as unknown as string[])
    expect(result.success).toBe(false)
    const body = vi.mocked(api.post).mock.calls[0][1] as any
    expect(Object.prototype.hasOwnProperty.call(body, 'paths')).toBe(true)
    expect(body.paths).toBeUndefined()
  })

  it('CLOUD unstage 失败转 failedOperation，保留 unstage 标识', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('「a.ts」不在当前暂存更改中，请刷新后重试'))
    const result = await createCloudGitProvider('3').unstage(['a.ts'])
    expect(result).toMatchObject({
      success: false,
      operation: 'unstage',
      error: '「a.ts」不在当前暂存更改中，请刷新后重试',
    })
  })

  it('CLOUD 会话未就绪时 stage / unstage 返回失败而不发请求', async () => {
    const provider = createCloudGitProvider('')
    expect(await provider.stage(['a.ts'])).toMatchObject({ success: false, operation: 'stage', error: '会话未就绪' })
    expect(await provider.unstage(null)).toMatchObject({ success: false, operation: 'unstage', error: '会话未就绪' })
    expect(vi.mocked(api.post)).not.toHaveBeenCalled()
  })

  it('LOCAL stage 走 gitStage IPC 并落 stage 活动记录', async () => {
    const gitStage = vi.fn(async () => ({ success: true, operation: 'stage', message: '已暂存 1 个文件' }))
    ;(globalThis as any).window = { electronAPI: { gitStage } }

    const result = await createLocalGitProvider('/tmp/ws', '7').stage(['a.ts'], 'sub-repo')

    expect(result.success).toBe(true)
    expect(gitStage).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', ['a.ts'])
    const recorded = vi.mocked(api.post).mock.calls[0]
    expect(recorded[0]).toBe('/files/workspace-git-activity')
    expect((recorded[1] as any).result).toMatchObject({ operation: 'stage', success: true, repoPath: 'sub-repo' })
  })

  it('LOCAL stage 不等待活动审计落库：慢审计不影响操作结果返回与列表刷新', async () => {
    let releasePost: (value: unknown) => void = () => {}
    vi.mocked(api.post).mockImplementationOnce(() => new Promise((resolve) => { releasePost = resolve }) as any)
    const gitStage = vi.fn(async () => ({ success: true, operation: 'stage', message: '已暂存 1 个文件' }))
    ;(globalThis as any).window = { electronAPI: { gitStage } }

    const result = await createLocalGitProvider('/tmp/ws', '7').stage(['a.ts'])
    expect(result.success).toBe(true)
    expect(vi.mocked(api.post)).toHaveBeenCalledTimes(1)
    releasePost({ code: 0, data: {} })
  })

  it('LOCAL unstage 走 gitUnstage IPC，失败 / 抛错也记活动', async () => {
    const gitUnstage = vi.fn(async () => ({ success: false, operation: 'unstage', error: '没有可取消暂存的更改' }))
    ;(globalThis as any).window = { electronAPI: { gitUnstage } }

    const failed = await createLocalGitProvider('/tmp/ws', '7').unstage(null, 'sub-repo')
    expect(failed.success).toBe(false)
    expect(gitUnstage).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', null)
    expect(vi.mocked(api.post).mock.calls[0][0]).toBe('/files/workspace-git-activity')
    expect((vi.mocked(api.post).mock.calls[0][1] as any).result).toMatchObject({ operation: 'unstage', success: false })

    const throwing = vi.fn(async () => { throw new Error('reset 失败') })
    ;(globalThis as any).window = { electronAPI: { gitUnstage: throwing } }
    const crashed = await createLocalGitProvider('/tmp/ws', '7').unstage(['a.ts'])
    expect(crashed).toMatchObject({ success: false, operation: 'unstage', error: 'reset 失败' })
    expect(vi.mocked(api.post)).toHaveBeenCalledTimes(2)
  })
})

// ===== 分支对比：compareBranches / compareBranchFileDiff（LOCAL IPC / CLOUD REST） =====

describe('compareBranches / compareBranchFileDiff', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset()
    ;(globalThis as any).window = { electronAPI: {} }
  })

  it('CLOUD：compareBranches 透传 base/target/repoPath 并归一化结果', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({
      code: 0,
      data: { base: 'main', target: 'feature', aheadCount: 2, behindCount: 1, files: [{ path: 'x.ts' }] },
    } as never)
    const provider = createCloudGitProvider('7')
    const result = await provider.compareBranches('main', 'feature', 'sub')

    expect(vi.mocked(api.get).mock.calls[0]).toEqual(['/files/workspace-git-branch-compare', {
      params: { sessionId: 7, repoPath: 'sub', base: 'main', target: 'feature' },
      skipErrorToast: true,
    }])
    expect(result.aheadCount).toBe(2)
    expect(result.behindCount).toBe(1)
    expect(result.files.length).toBe(1)
  })

  it('CLOUD：compareBranches 失败直接抛错（不可降级成空列表）', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('两个分支没有共同祖先，无法对比'))
    const provider = createCloudGitProvider('7')
    await expect(provider.compareBranches('a', 'b')).rejects.toThrow('两个分支没有共同祖先，无法对比')
  })

  it('CLOUD：compareBranchFileDiff 透传参数并在失败时返回降级对象', async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error('读取分支对比 diff 失败'))
    const provider = createCloudGitProvider('7')
    const diff = await provider.compareBranchFileDiff('main', 'feature', 'src/b.ts', 'sub', 'src/a.ts')

    expect(vi.mocked(api.get).mock.calls[0]).toEqual(['/files/workspace-git-branch-compare-file-diff', {
      params: { sessionId: 7, repoPath: 'sub', base: 'main', target: 'feature', path: 'src/b.ts', oldPath: 'src/a.ts' },
      skipErrorToast: true,
    }])
    expect(diff.beforeContent).toBe('')
    expect(diff.unavailableReason).toBe('读取分支对比 diff 失败')
  })

  it('LOCAL：compareBranches 解包对象结果，{ error } 时抛错', async () => {
    const gitBranchCompare = vi.fn(async () => ({ base: 'a', target: 'b', aheadCount: 1, behindCount: 0, files: [] }))
    ;(globalThis as any).window = { electronAPI: { gitBranchCompare } }
    const provider = createLocalGitProvider('/tmp/ws', '1')
    const result = await provider.compareBranches('a', 'b', 'sub')
    expect(gitBranchCompare).toHaveBeenCalledWith('/tmp/ws', 'sub', 'a', 'b')
    expect(result.aheadCount).toBe(1)

    const failing = vi.fn(async () => ({ error: '分支不存在' }))
    ;(globalThis as any).window = { electronAPI: { gitBranchCompare: failing } }
    await expect(createLocalGitProvider('/tmp/ws', '1').compareBranches('a', 'b')).rejects.toThrow('分支不存在')
  })

  it('LOCAL：compareBranchFileDiff 透传 oldPath 并归一化结果', async () => {
    const gitBranchCompareFileDiff = vi.fn(async () => ({
      path: 'src/b.ts',
      changeType: 'RENAMED',
      beforeContent: 'old',
      afterContent: 'new',
      truncated: true,
    }))
    ;(globalThis as any).window = { electronAPI: { gitBranchCompareFileDiff } }
    const provider = createLocalGitProvider('/tmp/ws', '1')
    const diff = await provider.compareBranchFileDiff('main', 'feature', 'src/b.ts', 'sub', 'src/a.ts')

    expect(gitBranchCompareFileDiff).toHaveBeenCalledWith('/tmp/ws', 'sub', 'main', 'feature', 'src/b.ts', 'src/a.ts')
    expect(diff.changeType).toBe('RENAMED')
    expect(diff.truncated).toBe(true)
  })
})

describe('discard', () => {
  beforeEach(() => {
    vi.mocked(api.post).mockClear()
  })

  it('CLOUD 打到 /files/workspace-git-discard，透传 paths / expectedDigest / repoPath', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ data: { success: true, operation: 'discard' } } as any)
    const provider = createCloudGitProvider('3')
    const result = await provider.discard(null, 'abc', 'sub-repo')
    expect(result.success).toBe(true)
    expect(vi.mocked(api.post)).toHaveBeenCalledWith('/files/workspace-git-discard', {
      sessionId: 3, repoPath: 'sub-repo', paths: null, expectedDigest: 'abc',
    }, { timeout: 90_000, skipErrorToast: true })
  })

  it('CLOUD 会话未就绪时返回失败而不发请求', async () => {
    const result = await createCloudGitProvider('').discard(['a.txt'])
    expect(result).toMatchObject({ success: false, operation: 'discard', error: '会话未就绪' })
    expect(vi.mocked(api.post)).not.toHaveBeenCalled()
  })

  it('LOCAL 走 gitDiscard IPC 并落 discard 活动记录', async () => {
    const gitDiscard = vi.fn(async () => ({ success: false, operation: 'discard', error: '改动已变化，请刷新后重新确认' }))
    ;(globalThis as any).window = { electronAPI: { gitDiscard } }
    const result = await createLocalGitProvider('/tmp/ws', '7').discard(['a.txt'], undefined, 'sub-repo')
    expect(result.success).toBe(false)
    expect(gitDiscard).toHaveBeenCalledWith('/tmp/ws', 'sub-repo', ['a.txt'], undefined)
    const recorded = vi.mocked(api.post).mock.calls[0]
    expect(recorded[0]).toBe('/files/workspace-git-activity')
    expect((recorded[1] as any).result).toMatchObject({ operation: 'discard', success: false, repoPath: 'sub-repo' })
  })
})

describe('createCloudGitProvider 慢端点 timeout 表（服务端档位严格小于前端）', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
    vi.mocked(api.get).mockResolvedValue({ data: {} } as never)
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'x' } } as never)
  })

  it('repos / pull / push / stash / discard / stage / unstage / switch 均显式 timeout', async () => {
    const provider = createCloudGitProvider('7')
    await provider.getRepos()
    expect(vi.mocked(api.get).mock.calls[0]).toEqual(['/files/workspace-git-repos', { params: { sessionId: 7 }, timeout: 60_000, skipErrorToast: true }])
    await provider.pull('r')
    expect(vi.mocked(api.post).mock.calls[0]).toEqual(['/files/workspace-git-pull', { sessionId: 7, repoPath: 'r' }, { timeout: 180_000, skipErrorToast: true }])
    await provider.push('r')
    expect(vi.mocked(api.post).mock.calls[1]).toEqual(['/files/workspace-git-push', { sessionId: 7, repoPath: 'r' }, { timeout: 180_000, skipErrorToast: true }])
    await provider.stashOp('apply', 'stash@{0}', 'r')
    expect(vi.mocked(api.post).mock.calls[2]).toEqual(['/files/workspace-git-stash', { sessionId: 7, repoPath: 'r', action: 'apply', ref: 'stash@{0}' }, { timeout: 90_000, skipErrorToast: true }])
    await provider.discard(['a.txt'], undefined, 'r')
    expect(vi.mocked(api.post).mock.calls[3]).toEqual(['/files/workspace-git-discard', { sessionId: 7, repoPath: 'r', paths: ['a.txt'], expectedDigest: undefined }, { timeout: 90_000, skipErrorToast: true }])
    await provider.stage(['a.txt'], 'r')
    expect(vi.mocked(api.post).mock.calls[4]).toEqual(['/files/workspace-git-stage', { sessionId: 7, repoPath: 'r', paths: ['a.txt'] }, { timeout: 60_000, skipErrorToast: true }])
    await provider.unstage(['a.txt'], 'r')
    expect(vi.mocked(api.post).mock.calls[5]).toEqual(['/files/workspace-git-unstage', { sessionId: 7, repoPath: 'r', paths: ['a.txt'] }, { timeout: 60_000, skipErrorToast: true }])
    await provider.switchBranch('main', undefined, 'r')
    expect(vi.mocked(api.post).mock.calls[6]).toEqual(['/files/workspace-git-switch-branch', { sessionId: 7, repoPath: 'r', branch: 'main', create: false }, { timeout: 150_000, skipErrorToast: true }])
  })

  it('全部 Git provider 请求都带 skipErrorToast（错误由内联状态 / 操作结果呈现，拦截器不弹全局错误条）', async () => {
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
    vi.mocked(api.get).mockResolvedValue({ data: [] } as never)
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'x' } } as never)
    const provider = createCloudGitProvider('7')
    await provider.getRepos()
    await provider.getStatus('r')
    await provider.refreshStatus('r')
    await provider.getFileDiff('a.ts', 'r')
    await provider.commit('r')
    await provider.generateCommitMessage('r')
    await provider.commitWithMessage('msg', 'r')
    await provider.stage(null, 'r')
    await provider.unstage(null, 'r')
    await provider.pull('r')
    await provider.push('r')
    await provider.getLog({}, 'r')
    await provider.getCommitFiles('abc', 'r')
    await provider.getCommitFileDiff('abc', 'a.ts', 'r')
    await provider.compareBranches('main', 'feature', 'r')
    await provider.compareBranchFileDiff('main', 'feature', 'a.ts', 'r')
    await provider.getBranches('r')
    await provider.getStashes('r')
    await provider.getRemotes('r')
    await provider.fetchRemote('r')
    await provider.switchBranch('main', undefined, 'r')
    await provider.stashOp('apply', 'stash@{0}', 'r')
    await provider.discard(['a.ts'], 'd', 'r')

    const calls = [...vi.mocked(api.get).mock.calls, ...vi.mocked(api.post).mock.calls]
    expect(calls).toHaveLength(23)
    for (const call of calls) {
      expect(call[call.length - 1]).toMatchObject({ skipErrorToast: true })
    }

    // LOCAL 直连路径的 LLM 生成与活动审计请求同样静默（失败由操作结果 / 调用方提示）
    vi.mocked(api.post).mockReset()
    const gitCommitInput = vi.fn(async () => ({ files: [{ path: 'a.ts', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], truncated: false, diffBytes: 1 }))
    const gitCommit = vi.fn(async () => ({ success: true, operation: 'commit' }))
    ;(globalThis as any).window = { electronAPI: { gitCommitInput, gitCommit } }
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'commit', title: 't', message: 'm' } } as never)
    await createLocalGitProvider('/tmp/ws', '7').commit()
    const localCalls = vi.mocked(api.post).mock.calls
    expect(localCalls).toHaveLength(2)
    for (const call of localCalls) {
      expect(call[call.length - 1]).toMatchObject({ skipErrorToast: true })
    }
  })
})

describe('useWorkspaceGitProvider 解析矩阵', () => {
  beforeEach(() => {
    vi.mocked(api.get).mockReset()
    vi.mocked(api.post).mockReset()
    vi.mocked(api.get).mockResolvedValue({ data: { isRootGit: false, repos: [] } } as never)
    vi.mocked(api.post).mockResolvedValue({ data: { success: true, operation: 'pull' } } as never)
    ;(globalThis as any).window = {}
  })

  const build = (
    mode: string, workspace: string, sid: string | null, proxySid: string | null, resolved: boolean,
  ) => useWorkspaceGitProvider(ref(mode), ref(workspace), ref(sid), ref(proxySid), ref(resolved)).value

  it('CLOUD 任意端 → HTTP，不受 deviceResolved 影响', async () => {
    const provider = build('CLOUD', '/ws', '7', null, false)
    expect(provider).not.toBeNull()
    await provider!.getRepos()
    expect(vi.mocked(api.get)).toHaveBeenCalledWith('/files/workspace-git-repos', { params: { sessionId: 7 }, timeout: 60_000, skipErrorToast: true })
  })

  it('LOCAL 浏览器 / 非执行端 → 复用 createCloudGitProvider（走 localProxySessionId）', async () => {
    const provider = build('LOCAL', '/ws', '11', '11', true)
    expect(provider).not.toBeNull()
    await provider!.getRepos()
    expect(vi.mocked(api.get)).toHaveBeenCalledWith('/files/workspace-git-repos', { params: { sessionId: 11 }, timeout: 60_000, skipErrorToast: true })
  })

  it('LOCAL 执行端本机 Electron → createLocalGitProvider（本机 IPC）', async () => {
    const gitRepos = vi.fn(async () => ({ isRootGit: false, repos: [] }))
    ;(globalThis as any).window = { electronAPI: { gitStatus: vi.fn(), gitRepos } }
    const provider = build('LOCAL', '/ws', '11', null, true)
    expect(provider).not.toBeNull()
    await provider!.getRepos()
    expect(gitRepos).toHaveBeenCalledWith('/ws')
    expect(vi.mocked(api.get)).not.toHaveBeenCalled()
  })

  it('LOCAL 设备身份未解析完成前返回 null', () => {
    ;(globalThis as any).window = { electronAPI: { gitStatus: vi.fn() } }
    expect(build('LOCAL', '/ws', '11', '11', false)).toBeNull()
    expect(build('LOCAL', '/ws', '11', null, false)).toBeNull()
  })

  it('LOCAL 未绑定设备：Electron 本机仍走 IPC；浏览器为 null', () => {
    ;(globalThis as any).window = { electronAPI: { gitStatus: vi.fn() } }
    expect(build('LOCAL', '/ws', '11', null, true)).not.toBeNull()
    ;(globalThis as any).window = {}
    expect(build('LOCAL', '/ws', '11', null, true)).toBeNull()
  })

  it('LOCAL 非执行端 Electron（双机互看，localProxySessionId 非空）→ 代理而非本机 IPC', async () => {
    const gitRepos = vi.fn()
    ;(globalThis as any).window = { electronAPI: { gitStatus: vi.fn(), gitRepos } }
    const provider = build('LOCAL', '/ws', '22', '22', true)
    expect(provider).not.toBeNull()
    await provider!.getRepos()
    expect(gitRepos).not.toHaveBeenCalled()
    expect(vi.mocked(api.get)).toHaveBeenCalledWith('/files/workspace-git-repos', { params: { sessionId: 22 }, timeout: 60_000, skipErrorToast: true })
  })

  it('LOCAL 代理下 pull / getRepos 承接服务端 BusinessException', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('执行端客户端版本过旧，暂不支持远程 Git 管理，请升级桌面客户端后重试'))
    const provider = build('LOCAL', '/ws', '11', '11', true)
    const result = await provider!.pull('mao')
    expect(result).toMatchObject({
      success: false, operation: 'pull', error: '执行端客户端版本过旧，暂不支持远程 Git 管理，请升级桌面客户端后重试',
    })
    vi.mocked(api.get).mockRejectedValueOnce(new Error('执行端设备「X」已离线，无法查看本地 Git 信息'))
    const repos = await provider!.getRepos()
    expect(repos.error).toBe('执行端设备「X」已离线，无法查看本地 Git 信息')
  })
  it('LOCAL 代理下 pull 的 {success:false, conflict:true, stashRef} 原样传递', async () => {
    ;(globalThis as any).window = {}
    const conflictResult = { success: false, operation: 'pull', error: '拉取进入未完成合并状态', conflict: true, stashRef: 'stash@{0}' }
    vi.mocked(api.post).mockResolvedValueOnce({ data: conflictResult } as never)
    const provider = build('LOCAL', '/ws', '11', '11', true)
    await expect(provider!.pull('mao')).resolves.toEqual(conflictResult)
  });
})
