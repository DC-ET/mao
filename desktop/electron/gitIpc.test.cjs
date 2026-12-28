'use strict'

// gitIpc：通道名集合、workspace 回退 getWorkspace()、失败形状逐字保持（技术方案 2026-11-19 §8）。
// Git 本身的行为由 gitStatus.test.cjs / gitOperations.test.cjs 负责，这里只测接线。
// 先替换底层导出，再加载被测模块（gitIpc.cjs 在 require 时解构导出值）。
const test = require('node:test')
const assert = require('node:assert/strict')

const gitStatusLib = require('./gitStatus.cjs')
const gitOpsLib = require('./gitOperations.cjs')

const calls = { repos: [], status: [], diff: [], commit: [], commitInput: [], stage: [], unstage: [] }
// gitIpc.cjs 在 require 时解构导出值，因此这里挂「转发桩」，用例内可再改底层行为
let listGitReposImpl = async (workspace) => {
  return { isRootGit: true, repos: [{ path: workspace }] }
}
let getGitFileDiffImpl = async () => { throw new Error('boom-diff') }
gitStatusLib.listGitRepos = async (workspace) => {
  calls.repos.push(workspace)
  return listGitReposImpl(workspace)
}
gitStatusLib.getGitStatus = async () => { throw new Error('boom-status') }
gitStatusLib.getGitFileDiff = async (workspace, repoPath, filePath, scope) => {
  calls.diff.push({ workspace, repoPath, filePath, scope })
  return getGitFileDiffImpl(workspace, repoPath, filePath, scope)
}
gitOpsLib.buildCommitInput = async (workspace, repoPath, scope) => {
  calls.commitInput.push({ workspace, repoPath, scope })
  return { files: [], truncated: false, diffBytes: 0 }
}
gitOpsLib.commit = async (workspace, repoPath, message, scope) => {
  calls.commit.push({ workspace, repoPath, message, scope })
  return { ok: true, committed: true }
}
gitOpsLib.stage = async (workspace, repoPath, paths) => {
  calls.stage.push({ workspace, repoPath, paths })
  return { ok: true, operation: 'stage' }
}
gitOpsLib.unstage = async (workspace, repoPath, paths) => {
  calls.unstage.push({ workspace, repoPath, paths })
  return { ok: true, operation: 'unstage' }
}
gitOpsLib.discard = async (workspace, repoPath, paths, expectedDigest) => ({ workspace, repoPath, paths, expectedDigest })

const { registerGitIpc } = require('./gitIpc.cjs')

const handlers = {}
const fakeIpc = { handle: (channel, cb) => { handlers[channel] = cb } }
registerGitIpc(fakeIpc, { getWorkspace: () => '/fallback/ws' })

// §5.6 的 19 条通道 + 撤销改动（2026-11-23）的 git-discard + 暂存改动（2026-12-28）的 git-stage / git-unstage
const EXPECTED_CHANNELS = [
  'git-repos', 'git-status', 'git-status-refresh', 'git-file-diff',
  'git-commit-input', 'git-commit', 'git-pull', 'git-push',
  'git-log', 'git-commit-files', 'git-commit-file-diff',
  'git-branch-compare', 'git-branch-compare-file-diff',
  'git-branches', 'git-stashes', 'git-remotes',
  'git-fetch', 'git-switch-branch', 'git-stash-op',
  'git-discard', 'git-stage', 'git-unstage',
]

test('通道名集合与今天一致（§5.6）', () => {
  assert.deepEqual(Object.keys(handlers).sort(), [...EXPECTED_CHANNELS].sort())
})

test('git-discard 透传路径与摘要，省略 paths 视为全部（null）', async () => {
  assert.deepEqual(
    await handlers['git-discard'](null, { repoPath: 'sub', paths: ['a.txt'] }),
    { workspace: '/fallback/ws', repoPath: 'sub', paths: ['a.txt'], expectedDigest: undefined },
  )
  assert.deepEqual(
    await handlers['git-discard'](null, { workspace: '/ws', expectedDigest: 'abc' }),
    { workspace: '/ws', repoPath: undefined, paths: null, expectedDigest: 'abc' },
  )
})

test('workspace 省略时回退 getWorkspace()；显式 workspace 原样透传', async () => {
  const result = await handlers['git-commit'](null, { repoPath: '/r', message: 'm' })
  assert.deepEqual(result, { ok: true, committed: true })
  assert.deepEqual(calls.commit[calls.commit.length - 1], { workspace: '/fallback/ws', repoPath: '/r', message: 'm', scope: undefined })

  await handlers['git-commit'](null, { workspace: '/explicit/ws', repoPath: '/r', message: 'm' })
  assert.equal(calls.commit[calls.commit.length - 1].workspace, '/explicit/ws')

  await handlers['git-repos'](null, {})
  assert.equal(calls.repos[calls.repos.length - 1], '/fallback/ws')
})

test('{ error } 通道失败形状逐字保持（git-status / git-repos）', async () => {
  const status = await handlers['git-status'](null, {})
  assert.deepEqual(status, { isGit: false, remoteStatusAvailable: false, error: 'boom-status' })

  listGitReposImpl = async () => { throw new Error('boom-repos') }
  const repos = await handlers['git-repos'](null, {})
  assert.deepEqual(repos, { isRootGit: false, repos: [], error: 'boom-repos' })
})

test('降级 diff 通道失败形状逐字保持（git-file-diff 带 unavailableReason）', async () => {
  const diff = await handlers['git-file-diff'](null, { path: 'a.txt' })
  assert.deepEqual(diff, {
    path: 'a.txt',
    changeType: 'MODIFIED',
    beforeContent: '',
    afterContent: '',
    unavailableReason: 'boom-diff',
  })
})

test('git-file-diff / git-commit-input / git-commit 透传 scope 参数', async () => {
  getGitFileDiffImpl = async (_workspace, _repoPath, filePath, scope) => ({ ok: filePath, scope })
  assert.deepEqual(
    await handlers['git-file-diff'](null, { repoPath: 'sub', path: 'a.txt', scope: 'staged' }),
    { ok: 'a.txt', scope: 'staged' },
  )
  assert.deepEqual(calls.diff[calls.diff.length - 1], {
    workspace: '/fallback/ws',
    repoPath: 'sub',
    filePath: 'a.txt',
    scope: 'staged',
  })
  assert.deepEqual(await handlers['git-file-diff'](null, { path: 'a.txt', scope: 'unstaged' }), { ok: 'a.txt', scope: 'unstaged' })
  // 缺省 scope 保持 undefined（旧口径）
  await handlers['git-file-diff'](null, { path: 'a.txt' })
  assert.equal(calls.diff[calls.diff.length - 1].scope, undefined)

  await handlers['git-commit-input'](null, { repoPath: 'sub', scope: 'staged' })
  assert.deepEqual(calls.commitInput[calls.commitInput.length - 1], { workspace: '/fallback/ws', repoPath: 'sub', scope: 'staged' })
  await handlers['git-commit-input'](null, {})
  assert.equal(calls.commitInput[calls.commitInput.length - 1].scope, undefined)

  await handlers['git-commit'](null, { repoPath: 'sub', message: 'm', scope: 'staged' })
  assert.deepEqual(calls.commit[calls.commit.length - 1], { workspace: '/fallback/ws', repoPath: 'sub', message: 'm', scope: 'staged' })
  await handlers['git-commit'](null, { repoPath: 'sub', message: 'm', scope: 'all' })
  assert.equal(calls.commit[calls.commit.length - 1].scope, 'all')
})

test('git-stage / git-unstage 原样透传 paths，不把缺省与 undefined 兜底成 null', async () => {
  assert.deepEqual(
    await handlers['git-stage'](null, { repoPath: 'sub', paths: ['a.txt', './dir/b.txt'] }),
    { ok: true, operation: 'stage' },
  )
  assert.deepEqual(calls.stage[calls.stage.length - 1], {
    workspace: '/fallback/ws',
    repoPath: 'sub',
    paths: ['a.txt', './dir/b.txt'],
  })

  await handlers['git-stage'](null, { paths: null })
  assert.deepEqual(calls.stage[calls.stage.length - 1], { workspace: '/fallback/ws', repoPath: undefined, paths: null })

  // 缺省 / undefined：保持 undefined 透传（由 stage 校验拒绝，不能退化成「全部」）
  await handlers['git-stage'](null, {})
  assert.equal(calls.stage[calls.stage.length - 1].paths, undefined)
  await handlers['git-stage'](null, { paths: undefined })
  assert.equal(calls.stage[calls.stage.length - 1].paths, undefined)

  await handlers['git-unstage'](null, { workspace: '/ws', repoPath: 'sub', paths: ['a.txt'] })
  assert.deepEqual(calls.unstage[calls.unstage.length - 1], { workspace: '/ws', repoPath: 'sub', paths: ['a.txt'] })
  await handlers['git-unstage'](null, { paths: null })
  assert.deepEqual(calls.unstage[calls.unstage.length - 1], { workspace: '/fallback/ws', repoPath: undefined, paths: null })
  await handlers['git-unstage'](null, {})
  assert.equal(calls.unstage[calls.unstage.length - 1].paths, undefined)
})

test('preload 与 electron.d.ts 同步暂存区相关签名与类型', () => {
  const fs = require('fs')
  const path = require('path')
  const preload = fs.readFileSync(path.join(__dirname, 'preload.cjs'), 'utf8')
  assert.match(preload, /gitFileDiff: \(workspace, repoPath, filePath, scope\) => ipcRenderer\.invoke\('git-file-diff', \{ workspace, repoPath, path: filePath, scope \}\)/)
  assert.match(preload, /gitCommitInput: \(workspace, repoPath, scope\) => ipcRenderer\.invoke\('git-commit-input', \{ workspace, repoPath, scope \}\)/)
  assert.match(preload, /gitCommit: \(workspace, repoPath, message, scope\) => ipcRenderer\.invoke\('git-commit', \{ workspace, repoPath, message, scope \}\)/)
  assert.match(preload, /gitStage: \(workspace, repoPath, paths\) => ipcRenderer\.invoke\('git-stage', \{ workspace, repoPath, paths \}\)/)
  assert.match(preload, /gitUnstage: \(workspace, repoPath, paths\) => ipcRenderer\.invoke\('git-unstage', \{ workspace, repoPath, paths \}\)/)

  const dts = fs.readFileSync(path.join(__dirname, '..', 'src', 'types', 'electron.d.ts'), 'utf8')
  // GitStatusResult 新字段
  assert.match(dts, /stagedFiles\?: GitChangedFileItem\[\]/)
  assert.match(dts, /unstagedFiles\?: GitChangedFileItem\[\]/)
  assert.match(dts, /stagingSupported\?: boolean/)
  // GitOperationResult.operation 联合（补齐既有遗漏的 discard，加 stage / unstage）
  assert.match(dts, /operation: 'commit' \| 'pull' \| 'push' \| 'fetch' \| 'switch' \| 'stash' \| 'discard' \| 'stage' \| 'unstage'/)
  // scope 参数与新增方法（与 preload 的实参顺序一致）
  assert.match(dts, /type GitDiffScope = 'staged' \| 'unstaged'/)
  assert.match(dts, /type GitCommitScope = 'staged' \| 'all'/)
  assert.match(dts, /gitFileDiff\(workspace: string \| undefined, repoPath: string \| undefined, path: string, scope\?: GitDiffScope\)/)
  assert.match(dts, /gitCommitInput\(workspace\?: string, repoPath\?: string, scope\?: GitCommitScope\)/)
  assert.match(dts, /gitCommit\(workspace: string \| undefined, repoPath: string \| undefined, message: string, scope\?: GitCommitScope\)/)
  assert.match(dts, /gitStage\(workspace: string \| undefined, repoPath: string \| undefined, paths: string\[\] \| null\)/)
  assert.match(dts, /gitUnstage\(workspace: string \| undefined, repoPath: string \| undefined, paths: string\[\] \| null\)/)
})
