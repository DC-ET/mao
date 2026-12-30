import { afterEach, describe, expect, it, vi, type Mock } from 'vitest'
import { executeLocalFileOp, FILE_OP_MAX_FRAME_BYTES, GIT_OP_MAX_FRAME_BYTES } from './local-file-op'

function stubElectronApi(overrides: Record<string, Mock> = {}) {
  ;(globalThis as any).window = {
    electronAPI: {
      listDirectory: overrides.listDirectory ?? vi.fn(async () => ({ entries: [], truncated: false })),
      localReadFile: overrides.localReadFile ?? vi.fn(async () => ({ content: 'hi', total_lines: 1 })),
      listWorkspaceFiles: overrides.listWorkspaceFiles ?? vi.fn(async () => [{ path: 'a.txt', name: 'a.txt', size: 1 }]),
      localWorkspaceWrite: overrides.localWorkspaceWrite ?? vi.fn(async () => ({ ok: true, data: { path: 'x' } })),
    },
  }
}

afterEach(() => {
  delete (globalThis as any).window
  vi.restoreAllMocks()
})

const BASE_REQUEST = { requestId: 'r1', workspace: '/Users/yang/proj' }

describe('executeLocalFileOp（LOCAL 文件代理设备端执行器）', () => {
  it('非 Electron 环境回不支持文案，不抛错', async () => {
    ;(globalThis as any).window = {}
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'list', params: {} })
    expect(frame).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: false, error: '当前客户端不支持执行文件操作',
    })
  })

  it('list：相对路径解析后调 listDirectory 并透传 workspace', async () => {
    const listDirectory = vi.fn(async () => ({ entries: [{ name: 'a.txt', path: 'a.txt', isDirectory: false, size: 1, isSymlink: false, mtime: 1 }], truncated: false }))
    stubElectronApi({ listDirectory })
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'list', params: { dir: 'src' } })
    expect(frame.ok).toBe(true)
    expect(listDirectory).toHaveBeenCalledWith('/Users/yang/proj/src', '/Users/yang/proj')
    expect((frame.data as { entries: unknown[] }).entries).toHaveLength(1)
  })

  it('list：缺省 dir 视为工作区根', async () => {
    const listDirectory = vi.fn(async () => ({ entries: [], truncated: false }))
    stubElectronApi({ listDirectory })
    await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'list', params: {} })
    expect(listDirectory).toHaveBeenCalledWith('/Users/yang/proj', '/Users/yang/proj')
  })

  it('containment 校验：.. 逃逸与绝对路径越界一律拒绝（localReadFile 无 IPC 侧校验）', async () => {
    const localReadFile = vi.fn()
    stubElectronApi({ localReadFile })
    for (const path of ['../../etc/passwd', '/etc/passwd', 'a/../../../etc/passwd']) {
      const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'read', params: { path } })
      expect(frame.ok).toBe(false)
      expect(frame.error).toBe('路径越出工作区范围')
    }
    expect(localReadFile).not.toHaveBeenCalled()
  })

  it('containment 校验：Windows 盘符工作区的相对 / 绝对路径放行与越界拒绝', async () => {
    const localReadFile = vi.fn(async () => ({ content: 'x', total_lines: 1 }))
    stubElectronApi({ localReadFile })
    const winRequest = { requestId: 'r1', workspace: 'C:\\Users\\yang\\proj' }
    for (const path of ['a.txt', 'C:\\Users\\yang\\proj\\a.txt', 'sub\\..\\b.txt']) {
      const frame = await executeLocalFileOp(11, { ...winRequest, op: 'read', params: { path } })
      expect(frame.ok).toBe(true)
    }
    // 盘符头部拼接必须带分隔符：否则工作区内合法路径会被误判越界（曾致 Windows 全废）
    expect(localReadFile).toHaveBeenLastCalledWith({ path: 'C:\\Users\\yang\\proj\\b.txt', offset: 0, limit: 5000 })
    for (const path of ['..\\escape.txt', 'D:\\evil.txt', 'C:\\Users\\other\\secret']) {
      const frame = await executeLocalFileOp(11, { ...winRequest, op: 'read', params: { path } })
      expect(frame.ok).toBe(false)
      expect(frame.error).toBe('路径越出工作区范围')
    }
    expect(localReadFile).toHaveBeenCalledTimes(3)
  })

  it('containment 校验：UNC 工作区放行内部路径、拒绝越界', async () => {
    const localReadFile = vi.fn(async () => ({ content: 'x', total_lines: 1 }))
    stubElectronApi({ localReadFile })
    const uncRequest = { requestId: 'r1', workspace: '\\\\server\\share\\ws' }
    const inside = await executeLocalFileOp(11, { ...uncRequest, op: 'read', params: { path: 'f.txt' } })
    expect(inside.ok).toBe(true)
    expect(localReadFile).toHaveBeenLastCalledWith({ path: '\\\\server\\share\\ws\\f.txt', offset: 0, limit: 5000 })
    const outside = await executeLocalFileOp(11, { ...uncRequest, op: 'read', params: { path: '..\\..\\other\\x' } })
    expect(outside.ok).toBe(false)
    // workspace 退化为根目录：包含性失去意义，一律拒绝
    const root = await executeLocalFileOp(11, { requestId: 'r1', workspace: '/', op: 'read', params: { path: '/etc/passwd' } })
    expect(root.ok).toBe(false)
  })

  it('read：工作区内的相对与绝对路径放行', async () => {
    const localReadFile = vi.fn(async () => ({ content: 'x', total_lines: 1 }))
    stubElectronApi({ localReadFile })
    await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'read', params: { path: 'docs/../a.txt' } })
    expect(localReadFile).toHaveBeenCalledWith({ path: '/Users/yang/proj/a.txt', offset: 0, limit: 5000 })
    await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'read', params: { path: '/Users/yang/proj/sub/b.txt' } })
    expect(localReadFile).toHaveBeenLastCalledWith({ path: '/Users/yang/proj/sub/b.txt', offset: 0, limit: 5000 })
  })

  it('设备端 IPC 返回 { error } 字段时收敛为失败帧', async () => {
    stubElectronApi({ listDirectory: vi.fn(async () => ({ error: 'Access denied: path outside workspace' })) })
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'list', params: { dir: 'x' } })
    expect(frame.ok).toBe(false)
    expect(frame.error).toBe('Access denied: path outside workspace')
  })

  it('search：透传 pattern/limit，经 searchLocalWorkspace 逐层 IPC 遍历', async () => {
    const listDirectory = vi.fn(async (abs: string) => {
      if (abs === '/Users/yang/proj') {
        return {
          entries: [
            { name: 'src', path: 'src', isDirectory: true, size: 0, isSymlink: false },
            { name: 'target-report.txt', path: 'target-report.txt', isDirectory: false, size: 1, isSymlink: false },
          ],
          truncated: false,
        }
      }
      return { entries: [], truncated: false }
    })
    stubElectronApi({ listDirectory })
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'search', params: { pattern: 'report', limit: 50 } })
    expect(frame.ok).toBe(true)
    expect((frame.data as { entries: Array<{ name: string }> }).entries.map((e) => e.name)).toEqual(['target-report.txt'])
    // 空 pattern 直接拒绝
    const bad = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'search', params: { pattern: ' ' } })
    expect(bad.ok).toBe(false)
  })

  it('files：透传 workspace/filter/limit 调 listWorkspaceFiles', async () => {
    const listWorkspaceFiles = vi.fn(async () => [{ path: 'a.txt', name: 'a.txt', size: 1 }])
    stubElectronApi({ listWorkspaceFiles })
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'files', params: { filter: 'a', limit: 20 } })
    expect(frame.ok).toBe(true)
    expect(listWorkspaceFiles).toHaveBeenCalledWith('/Users/yang/proj', 'a', 20)
    expect(frame.data).toEqual([{ path: 'a.txt', name: 'a.txt', size: 1 }])
  })

  it('尺寸预检按最终整帧 UTF-8 字节：中文长文本超 700KB 回友好错误且错误帧本身远小于上限', async () => {
    // 300k 个中文字符 = UTF-16 长度 30 万（字符串 length 预检会误判在限内），UTF-8 ≈ 900KB
    const big = '中'.repeat(300_000)
    expect(big.length).toBeLessThan(FILE_OP_MAX_FRAME_BYTES)
    stubElectronApi({ localReadFile: vi.fn(async () => ({ content: big, total_lines: 1 })) })
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'read', params: { path: 'a.txt' } })
    expect(frame.ok).toBe(false)
    expect(frame.error).toBe('文件过大，移动端暂不支持查看该文件')
    expect(JSON.stringify(frame).length).toBeLessThan(200)
  })

  it('正常尺寸内容不受预检影响', async () => {
    stubElectronApi({ localReadFile: vi.fn(async () => ({ content: 'x'.repeat(100_000), total_lines: 1 })) })
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'read', params: { path: 'a.txt' } })
    expect(frame.ok).toBe(true)
    expect(JSON.stringify(frame).length).toBeLessThan(FILE_OP_MAX_FRAME_BYTES)
  })

  it('未知 op 与异常 IPC 都收敛为失败帧（永不向服务端抛错）', async () => {
    stubElectronApi({ listDirectory: vi.fn(async () => { throw new Error('IPC failed') }) })
    const unknownOp = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'evil' as never, params: {} })
    expect(unknownOp.ok).toBe(false)
    const ipcError = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'list', params: {} })
    expect(ipcError.ok).toBe(false)
    expect(ipcError.error).toBe('IPC failed')
  })

  it('写 op：转发 localWorkspaceWrite 并解包 { ok, data }；失败透传 error + code', async () => {
    const localWorkspaceWrite = vi.fn(async (): Promise<
      { ok: true; data: { path: string } } | { ok: false; error: string; code?: number }
    > => ({ ok: true, data: { path: 'dir/new.txt' } }))
    stubElectronApi({ localWorkspaceWrite })
    const frame = await executeLocalFileOp(11, {
      ...BASE_REQUEST, op: 'mkdir', params: { path: 'dir' },
    })
    expect(localWorkspaceWrite).toHaveBeenCalledWith({
      workspace: '/Users/yang/proj', op: 'mkdir', params: { path: 'dir' },
    })
    expect(frame).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: true, data: { path: 'dir/new.txt' },
    })

    localWorkspaceWrite.mockResolvedValueOnce({ ok: false, error: '目标已存在', code: 3045 })
    const conflict = await executeLocalFileOp(11, {
      ...BASE_REQUEST, op: 'write', params: { path: 'a.txt', content: '' },
    })
    expect(conflict).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: false, error: '目标已存在', code: 3045,
    })

    localWorkspaceWrite.mockResolvedValueOnce({ ok: false, error: '路径访问被拒绝', code: 1002 })
    const forbidden = await executeLocalFileOp(11, {
      ...BASE_REQUEST, op: 'delete', params: { path: '../x' },
    })
    expect(forbidden.code).toBe(1002)
  })

  it('写 op：旧壳没有 localWorkspaceWrite 时回不支持文案，不抛错', async () => {
    ;(globalThis as any).window = {
      electronAPI: {
        listDirectory: vi.fn(async () => ({ entries: [], truncated: false })),
        localReadFile: vi.fn(async () => ({ content: '', total_lines: 0 })),
        listWorkspaceFiles: vi.fn(async () => []),
      },
    }
    const frame = await executeLocalFileOp(11, { ...BASE_REQUEST, op: 'mkdir', params: { path: 'a' } })
    expect(frame.ok).toBe(false)
    expect(frame.error).toBe('当前客户端不支持执行文件操作')
  })

  it('attachment_upload：转发 localSaveAttachment，不依赖 workspace；旧壳 / 非法会话回失败帧', async () => {
    const localSaveAttachment = vi.fn(async (): Promise<
      { ok: true; absolutePath: string; fileName: string } | { ok: false; error: string }
    > => ({
      ok: true, absolutePath: '/home/u/.mao/attachments/host/11/a.txt', fileName: 'a.txt',
    }))
    ;(globalThis as any).window = {
      electronAPI: {
        listDirectory: vi.fn(),
        localReadFile: vi.fn(),
        listWorkspaceFiles: vi.fn(),
        localWorkspaceWrite: vi.fn(),
        localSaveAttachment,
      },
    }
    const params = {
      sessionId: 11,
      fileName: 'a.txt',
      size: 2,
      url: '/api/v1/files/local-attachment-staged?id=u&ticket=t',
      maxSizeMb: 100,
    }
    const frame = await executeLocalFileOp(11, {
      requestId: 'r1', workspace: '', op: 'attachment_upload', params,
    })
    expect(localSaveAttachment).toHaveBeenCalledWith(params)
    expect(frame).toEqual({
      type: 'file_op_result',
      sessionId: 11,
      requestId: 'r1',
      ok: true,
      data: { absolutePath: '/home/u/.mao/attachments/host/11/a.txt', fileName: 'a.txt' },
    })

    localSaveAttachment.mockResolvedValueOnce({ ok: false, error: '文件超过 100MB 限制' })
    const failed = await executeLocalFileOp(11, {
      requestId: 'r1', workspace: '/Users/yang/proj', op: 'attachment_upload', params,
    })
    expect(failed.ok).toBe(false)
    expect(failed.error).toBe('文件超过 100MB 限制')

    const badSession = await executeLocalFileOp(11, {
      requestId: 'r1', workspace: '/Users/yang/proj', op: 'attachment_upload',
      params: { ...params, sessionId: '1/../../x' },
    })
    expect(badSession.ok).toBe(false)
    expect(badSession.error).toBe('会话无效')

    ;(globalThis as any).window = {
      electronAPI: {
        listDirectory: vi.fn(),
        localReadFile: vi.fn(),
        listWorkspaceFiles: vi.fn(),
        localWorkspaceWrite: vi.fn(),
      },
    }
    const oldShell = await executeLocalFileOp(11, {
      requestId: 'r1', workspace: '/Users/yang/proj', op: 'attachment_upload', params,
    })
    expect(oldShell.ok).toBe(false)
    expect(oldShell.error).toBe('当前客户端不支持执行文件操作')
  })
})

const GIT_BRIDGE_NAMES = [
  'gitRepos', 'gitStatus', 'refreshGitStatus', 'gitFileDiff', 'gitLog', 'gitCommitInput',
  'gitCommit', 'gitPull', 'gitPush', 'gitFetch', 'gitSwitchBranch', 'gitStashOp',
  'gitDiscard', 'gitStage', 'gitUnstage', 'gitBranches', 'gitStashes', 'gitRemotes',
  'gitCommitFiles', 'gitCommitFileDiff', 'gitBranchCompare', 'gitBranchCompareFileDiff',
] as const

function gitBridges(result: unknown = { ok: true }, overrides: Record<string, unknown> = {}) {
  const api: Record<string, unknown> = {}
  for (const name of GIT_BRIDGE_NAMES) api[name] = vi.fn(async () => result)
  return { ...api, ...overrides } as Record<string, Mock>
}

describe('executeLocalFileOp git_* 分发（技术方案 2026-12-30）', () => {
  const WS = '/Users/yang/proj'

  it('22 个 git op 调对应 preload 桥，参数透传且显式传 workspace', async () => {
    const cases: Array<{ op: string; params: Record<string, unknown>; bridge: string; args: unknown[] }> = [
      { op: 'git_repos', params: {}, bridge: 'gitRepos', args: [WS] },
      { op: 'git_status', params: { repoPath: 'mao' }, bridge: 'gitStatus', args: [WS, 'mao'] },
      { op: 'git_status_refresh', params: { repoPath: 'mao' }, bridge: 'refreshGitStatus', args: [WS, 'mao'] },
      { op: 'git_file_diff', params: { repoPath: 'mao', path: 'a.txt', scope: 'staged' }, bridge: 'gitFileDiff', args: [WS, 'mao', 'a.txt', 'staged'] },
      { op: 'git_log', params: { repoPath: 'mao', options: { limit: 20, offset: 10, path: 'p', keyword: 'k', allBranches: true } }, bridge: 'gitLog', args: [WS, 'mao', { limit: 20, offset: 10, path: 'p', keyword: 'k', allBranches: true }] },
      { op: 'git_commit_files', params: { repoPath: 'mao', hash: 'abc1234' }, bridge: 'gitCommitFiles', args: [WS, 'mao', 'abc1234'] },
      { op: 'git_commit_file_diff', params: { repoPath: 'mao', hash: 'abc1234', path: 'b.txt', oldPath: 'a.txt' }, bridge: 'gitCommitFileDiff', args: [WS, 'mao', 'abc1234', 'b.txt', 'a.txt'] },
      { op: 'git_branch_compare', params: { repoPath: 'mao', base: 'main', target: 'feature' }, bridge: 'gitBranchCompare', args: [WS, 'mao', 'main', 'feature'] },
      { op: 'git_branch_compare_file_diff', params: { repoPath: 'mao', base: 'main', target: 'feature', path: 'b.txt', oldPath: 'a.txt' }, bridge: 'gitBranchCompareFileDiff', args: [WS, 'mao', 'main', 'feature', 'b.txt', 'a.txt'] },
      { op: 'git_branches', params: { repoPath: 'mao' }, bridge: 'gitBranches', args: [WS, 'mao'] },
      { op: 'git_stashes', params: { repoPath: 'mao' }, bridge: 'gitStashes', args: [WS, 'mao'] },
      { op: 'git_remotes', params: { repoPath: 'mao' }, bridge: 'gitRemotes', args: [WS, 'mao'] },
      { op: 'git_commit_input', params: { repoPath: 'mao', scope: 'staged' }, bridge: 'gitCommitInput', args: [WS, 'mao', 'staged'] },
      { op: 'git_commit', params: { repoPath: 'mao', message: 'wip', scope: 'all' }, bridge: 'gitCommit', args: [WS, 'mao', 'wip', 'all'] },
      { op: 'git_pull', params: { repoPath: 'mao' }, bridge: 'gitPull', args: [WS, 'mao'] },
      { op: 'git_push', params: { repoPath: 'mao' }, bridge: 'gitPush', args: [WS, 'mao'] },
      { op: 'git_fetch', params: { repoPath: 'mao' }, bridge: 'gitFetch', args: [WS, 'mao'] },
      { op: 'git_switch_branch', params: { repoPath: 'mao', branch: 'feature', create: true }, bridge: 'gitSwitchBranch', args: [WS, 'mao', 'feature', true] },
      { op: 'git_stash_op', params: { repoPath: 'mao', action: 'pop', ref: 'stash@{0}' }, bridge: 'gitStashOp', args: [WS, 'mao', 'pop', 'stash@{0}'] },
      { op: 'git_discard', params: { repoPath: 'mao', paths: ['a.txt'], expectedDigest: 'digest-1' }, bridge: 'gitDiscard', args: [WS, 'mao', ['a.txt'], 'digest-1'] },
      { op: 'git_stage', params: { repoPath: 'mao', paths: ['a.txt'] }, bridge: 'gitStage', args: [WS, 'mao', ['a.txt']] },
      { op: 'git_unstage', params: { repoPath: 'mao', paths: ['a.txt'] }, bridge: 'gitUnstage', args: [WS, 'mao', ['a.txt']] },
    ]
    for (const c of cases) {
      const bridges = gitBridges()
      ;(globalThis as any).window = { electronAPI: { ...bridges } }
      const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: c.op as never, params: c.params })
      expect(frame.ok, c.op).toBe(true)
      expect(bridges[c.bridge], c.op).toHaveBeenCalledWith(...c.args)
    }
    expect(GIT_BRIDGE_NAMES).toHaveLength(22)
    expect(new Set(GIT_BRIDGE_NAMES).size).toBe(22)
  })

  it('旧壳缺 git 桥 → 回「当前客户端不支持远程 Git 操作」，不抛错', async () => {
    ;(globalThis as any).window = { electronAPI: { listDirectory: vi.fn() } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_repos', params: {} })
    expect(frame.ok).toBe(false)
    expect(frame.error).toBe('当前客户端不支持远程 Git 操作')
  })

  it('workspace 缺失 → 失败帧', async () => {
    ;(globalThis as any).window = { electronAPI: { ...gitBridges() } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: '', op: 'git_repos', params: {} })
    expect(frame.ok).toBe(false)
    expect(frame.error).toBe('缺少工作区路径')
  })

  it('读类 { error } / { isGit:false, error } / { isRootGit:false, repos:[], error } → 失败帧', async () => {
    ;(globalThis as any).window = { electronAPI: { ...gitBridges({ isRootGit: false, repos: [], error: '扫描 Git 仓库失败' }) } }
    const repos = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_repos', params: {} })
    expect(repos).toEqual({ type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: false, error: '扫描 Git 仓库失败' })

    ;(globalThis as any).window = { electronAPI: { ...gitBridges({ isGit: false, remoteStatusAvailable: false, error: '路径访问被拒绝' }) } }
    const status = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_status', params: { repoPath: '..' } })
    expect(status.ok).toBe(false)
    expect(status.error).toBe('路径访问被拒绝')
  })

  it('写结果 GitOperationResult(success:false, error, conflict, stashRef) 原样成功帧透传（不被 {error} 规则吞掉）', async () => {
    const result = { success: false, operation: 'pull', error: '拉取进入未完成合并状态', conflict: true, stashRef: 'stash@{0}' }
    ;(globalThis as any).window = { electronAPI: { ...gitBridges(result) } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_pull', params: { repoPath: 'mao' } })
    expect(frame).toEqual({ type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: true, data: result })
  })

  it('diff 降级 { unavailableReason } 作为成功数据透传', async () => {
    const diff = { path: 'a.txt', changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: '文件过大' }
    ;(globalThis as any).window = { electronAPI: { ...gitBridges(diff) } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_commit_file_diff', params: { hash: 'abc1234', path: 'a.txt' } })
    expect(frame.ok).toBe(true)
    expect((frame.data as { unavailableReason?: string }).unavailableReason).toBe('文件过大')
  })

  it('git_commit 空消息原样下发设备（由 validateCommitMessage 返回业务失败），缺消息才报错', async () => {
    const gitCommit = vi.fn(async () => ({ success: false, operation: 'commit', error: '提交信息不能为空' }))
    ;(globalThis as any).window = { electronAPI: { ...gitBridges({}, { gitCommit }) } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_commit', params: { repoPath: 'mao', message: '' } })
    expect(gitCommit).toHaveBeenCalledWith(WS, 'mao', '', 'all')
    expect(frame.ok).toBe(true)
    expect(frame.data).toEqual({ success: false, operation: 'commit', error: '提交信息不能为空' })
  })

  it('参数校验：缺必填 / 非法 action / paths undefined 不变成 null', async () => {
    const bridges = gitBridges()
    ;(globalThis as any).window = { electronAPI: { ...bridges } }
    const missingMessage = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_commit', params: { repoPath: 'mao' } })
    expect(missingMessage.ok).toBe(false)
    expect(missingMessage.error).toBe('缺少提交信息')

    const badAction = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_stash_op', params: { repoPath: 'mao', action: 'reset', ref: 'stash@{0}' } })
    expect(badAction.ok).toBe(false)
    expect(badAction.error).toBe('stash 操作类型无效')

    await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_stage', params: { repoPath: 'mao' } })
    expect(bridges.gitStage).toHaveBeenCalledWith(WS, 'mao', undefined)
  })

  it('diff 帧超 3MB：UTF-8 安全截断并置 truncated:true，整帧不超预算', async () => {
    const beforeContent = 'a'.repeat(2 * 1024 * 1024)
    const afterContent = '中'.repeat(700 * 1024)
    const diff = { path: 'a.txt', changeType: 'MODIFIED', beforeContent, afterContent }
    ;(globalThis as any).window = { electronAPI: { ...gitBridges(diff) } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_file_diff', params: { repoPath: 'mao', path: 'a.txt' } })
    expect(frame.ok).toBe(true)
    const data = frame.data as { beforeContent: string; afterContent: string; truncated: boolean; path: string }
    expect(data.truncated).toBe(true)
    expect(data.path).toBe('a.txt')
    expect(data.beforeContent.length + data.afterContent.length).toBeLessThan(beforeContent.length + afterContent.length)
    // 截断结果必须是原内容的前缀（UTF-8 安全，不切开代理对）
    expect(beforeContent.startsWith(data.beforeContent)).toBe(true)
    expect(afterContent.startsWith(data.afterContent)).toBe(true)
    expect(new TextEncoder().encode(JSON.stringify(frame)).length).toBeLessThanOrEqual(GIT_OP_MAX_FRAME_BYTES)
  })

  it('非 diff 的 git op 超 3MB → 失败帧提示缩小范围', async () => {
    ;(globalThis as any).window = { electronAPI: { ...gitBridges({ huge: 'x'.repeat(3 * 1024 * 1024 + 1024) }) } }
    const frame = await executeLocalFileOp(11, { requestId: 'r1', workspace: WS, op: 'git_repos', params: {} })
    expect(frame.ok).toBe(false)
    expect(frame.error).toBe('Git 返回数据过大（git_repos），请缩小查询范围后重试')
  })
})
