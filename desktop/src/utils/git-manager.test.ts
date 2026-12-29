import { describe, expect, it, vi } from 'vitest'
import {
  buildGitTree,
  collectDirPaths,
  collectPendingPaths,
  collectStageNodePaths,
  collectTreeFilePaths,
  formatRelativeTime,
  GIT_NODE_PATH_LIMIT,
  gitDiscardDigest,
  gitMergeRequestDisabledReason,
  gitPullDisabledReason,
  gitPushDisabledReason,
  gitStageDisabledReason,
  gitSyncDisabledReason,
  inferDefaultTargetBranch,
  isValidBranchName,
  isValidStashRef,
  optimisticStageFiles,
  optimisticUnstageFiles,
  parseBranchLine,
  parseRefsDecorations,
  parseStashLine,
  sanitizeRemoteUrl,
  splitUpstream,
} from './git-manager'
import type { GitChangedFile, GitTreeNode } from '../types/git'

describe('parseRefsDecorations', () => {
  it('拆分 HEAD -> main、远端与 tag 并分类', () => {
    const refs = parseRefsDecorations('HEAD -> main, origin/main, tag: v1.0', ['origin'])
    expect(refs).toEqual([
      { kind: 'head', name: 'main' },
      { kind: 'remote', name: 'origin/main' },
      { kind: 'tag', name: 'v1.0' },
    ])
  })

  it('无 remotes 参数时含 / 的段按 remote 兜底', () => {
    expect(parseRefsDecorations('HEAD -> feature/x, origin/feature/x')).toEqual([
      { kind: 'head', name: 'feature/x' },
      { kind: 'remote', name: 'origin/feature/x' },
    ])
  })

  it('remotes 已知时本地分支的斜杠不误判为 remote', () => {
    expect(parseRefsDecorations('feature/x', ['origin'])).toEqual([{ kind: 'branch', name: 'feature/x' }])
  })

  it('空值与纯 HEAD', () => {
    expect(parseRefsDecorations(undefined)).toEqual([])
    expect(parseRefsDecorations('')).toEqual([])
    expect(parseRefsDecorations('HEAD')).toEqual([{ kind: 'head', name: 'HEAD' }])
  })
})

describe('parseBranchLine', () => {
  it('解析当前分支、upstream 与 ahead/behind', () => {
    const parsed = parseBranchLine('* main abc1234 [origin/main: ahead 2, behind 3] latest subject')
    expect(parsed).toEqual({
      name: 'main',
      isCurrent: true,
      upstream: 'origin/main',
      ahead: 2,
      behind: 3,
      lastCommitHash: 'abc1234',
      lastCommitTitle: 'latest subject',
    })
  })

  it('无 upstream、无 ahead/behind', () => {
    const parsed = parseBranchLine('  feature def5678 some work')
    expect(parsed).toEqual({
      name: 'feature',
      isCurrent: false,
      upstream: undefined,
      ahead: undefined,
      behind: undefined,
      lastCommitHash: 'def5678',
      lastCommitTitle: 'some work',
    })
  })

  it('gone 跟踪态保留 upstream 名但不解析 ahead/behind', () => {
    // git branch -vv 实测输出：`  side 6d39768 [origin/side: gone] side`
    const parsed = parseBranchLine('  side 6d39768 [origin/side: gone] side')
    expect(parsed?.upstream).toBe('origin/side')
    expect(parsed?.ahead).toBeUndefined()
    expect(parsed?.behind).toBeUndefined()
  })

  it('空仓库未出生分支无 hash', () => {
    const parsed = parseBranchLine('* main')
    expect(parsed?.name).toBe('main')
    expect(parsed?.isCurrent).toBe(true)
    expect(parsed?.lastCommitHash).toBeUndefined()
    expect(parsed?.lastCommitTitle).toBeUndefined()
  })

  it('空行返回 null', () => {
    expect(parseBranchLine('')).toBeNull()
    expect(parseBranchLine('   ')).toBeNull()
  })
})

describe('parseStashLine', () => {
  it('NUL 分隔解析 ref/message/date', () => {
    const parsed = parseStashLine(`stash@{0}\u0000On branch main: mao-auto-pull-abc\u00002026-10-28T10:00:00+08:00`)
    expect(parsed).toEqual({
      ref: 'stash@{0}',
      message: 'On branch main: mao-auto-pull-abc',
      date: '2026-10-28T10:00:00+08:00',
    })
  })

  it('缺字段时兜底空串', () => {
    expect(parseStashLine('stash@{0}')).toEqual({ ref: 'stash@{0}', message: '', date: '' })
    expect(parseStashLine('')).toBeNull()
  })
})

describe('formatRelativeTime', () => {
  const now = new Date('2026-10-28T12:00:00+08:00')

  it('按跨度给中文相对时间', () => {
    expect(formatRelativeTime('2026-10-28T11:59:40+08:00', now)).toBe('刚刚')
    expect(formatRelativeTime('2026-10-28T11:30:00+08:00', now)).toBe('30 分钟前')
    expect(formatRelativeTime('2026-10-28T09:00:00+08:00', now)).toBe('3 小时前')
    expect(formatRelativeTime('2026-10-25T12:00:00+08:00', now)).toBe('3 天前')
    expect(formatRelativeTime('2026-08-28T12:00:00+08:00', now)).toBe('2 个月前')
    expect(formatRelativeTime('2024-10-28T12:00:00+08:00', now)).toBe('2 年前')
  })

  it('无法解析时原样返回', () => {
    expect(formatRelativeTime('not-a-date', now)).toBe('not-a-date')
    expect(formatRelativeTime('', now)).toBe('')
  })
})

describe('sanitizeRemoteUrl', () => {
  it('user:pass@ 与 user@ 都脱敏', () => {
    expect(sanitizeRemoteUrl('https://user:token@example.com/a.git')).toBe('https://***@example.com/a.git')
    expect(sanitizeRemoteUrl('https://user@example.com/a.git')).toBe('https://***@example.com/a.git')
    expect(sanitizeRemoteUrl('ssh://git@example.com/a.git')).toBe('ssh://***@example.com/a.git')
    expect(sanitizeRemoteUrl('https://example.com/a.git')).toBe('https://example.com/a.git')
    expect(sanitizeRemoteUrl('')).toBe('')
  })
})

describe('isValidBranchName', () => {
  it('接受合法分支名', () => {
    for (const name of ['main', 'feature/x', 'release-1.2', 'a_b.c', 'origin/main']) {
      expect(isValidBranchName(name)).toBe(true)
    }
  })

  it('拒绝 git check-ref-format 明令禁止的形态', () => {
    for (const name of ['', 'a..b', 'a b', 'a~1', 'a^b', 'a:b', 'a?b', 'a[b', 'a\\b', '/a', 'a/', 'a//b', 'a.', '.a', 'a.lock', 'a@{1', '@', '-x', '-']) {
      expect(isValidBranchName(name)).toBe(false)
    }
    expect(isValidBranchName('x'.repeat(201))).toBe(false)
  })
})

describe('isValidStashRef', () => {
  it('只接受 stash@{n}', () => {
    expect(isValidStashRef('stash@{0}')).toBe(true)
    expect(isValidStashRef('stash@{12}')).toBe(true)
    expect(isValidStashRef('stash@{}')).toBe(false)
    expect(isValidStashRef('stash@{0')).toBe(false)
    expect(isValidStashRef('refs/stash')).toBe(false)
    expect(isValidStashRef('')).toBe(false)
  })
})

// pull / push 禁用原因：侧边栏变更工具栏与中央 Git 管理器顶部状态条共用（0.0.376 入口上移后不再各写一份）。
describe('gitSyncDisabledReason', () => {
  const ready = {
    hasRemote: true,
    remoteStatusAvailable: true,
  }

  it('远端就绪且无占用：可点', () => {
    expect(gitSyncDisabledReason(ready)).toBe('')
    expect(gitSyncDisabledReason({})).toBe('仓库未配置远端')
  })

  it('按优先级给出第一处不满足的原因', () => {
    expect(gitSyncDisabledReason({ ...ready, operation: 'commit' })).toBe('Git 操作进行中')
    expect(gitSyncDisabledReason({ ...ready, operation: 'fetch' })).toBe('Git 操作进行中')
    expect(gitSyncDisabledReason({ ...ready, loading: true })).toBe('正在读取 Git 状态')
    expect(gitSyncDisabledReason({ ...ready, error: 'boom' })).toBe('Git 状态不可用')
    expect(gitSyncDisabledReason({ ...ready, detachedHead: true })).toBe('detached HEAD，请先切换分支')
    expect(gitSyncDisabledReason({ remoteStatusAvailable: true })).toBe('仓库未配置远端')
  })

  it('远端状态未确认：优先展示真实失败原因', () => {
    expect(gitSyncDisabledReason({ ...ready, remoteStatusAvailable: false, remoteStatusError: 'fetch 失败' }))
      .toBe('fetch 失败')
    expect(gitSyncDisabledReason({ ...ready, remoteStatusAvailable: false })).toBe('请刷新以确认远端状态')
  })
})

describe('gitPullDisabledReason', () => {
  const ready = {
    hasRemote: true,
    remoteStatusAvailable: true,
    upstream: 'origin/main',
    behindCount: 2,
  }

  it('有 upstream 且落后：可点', () => {
    expect(gitPullDisabledReason(ready)).toBe('')
  })

  it('无 upstream / 无落后提交时禁用', () => {
    expect(gitPullDisabledReason({ ...ready, upstream: undefined })).toBe('当前分支未配置 upstream')
    expect(gitPullDisabledReason({ ...ready, behindCount: 0 })).toBe('没有可拉取的更新')
    expect(gitPullDisabledReason({ ...ready, behindCount: undefined })).toBe('没有可拉取的更新')
  })

  it('共用原因优先于 pull 专属原因', () => {
    expect(gitPullDisabledReason({ ...ready, operation: 'push', behindCount: 0 })).toBe('Git 操作进行中')
  })
})

describe('gitPushDisabledReason', () => {
  const ready = {
    hasRemote: true,
    remoteStatusAvailable: true,
    hasHead: true,
    hasCommitsToPush: true,
  }

  it('有 HEAD 且确认可推送：可点', () => {
    expect(gitPushDisabledReason(ready)).toBe('')
  })

  it('空仓库 / 无提交可推 / 状态未确认时禁用', () => {
    expect(gitPushDisabledReason({ ...ready, hasHead: false })).toBe('没有可推送的提交')
    expect(gitPushDisabledReason({ ...ready, hasCommitsToPush: false })).toBe('没有可推送的提交')
    expect(gitPushDisabledReason({ ...ready, hasCommitsToPush: undefined })).toBe('无法确认可推送状态')
  })

  it('共用原因优先于 push 专属原因', () => {
    expect(gitPushDisabledReason({ ...ready, operation: 'pull', hasCommitsToPush: false })).toBe('Git 操作进行中')
  })
})

describe('gitMergeRequestDisabledReason', () => {
  const ready = {
    hasRemote: true,
    remoteStatusAvailable: true,
    hasHead: true,
    hasCommitsToPush: false,
    upstream: 'origin/main',
  }

  it('有 upstream 且共用条件满足：可点', () => {
    expect(gitMergeRequestDisabledReason(ready)).toBe('')
  })

  it('无 upstream / 空串 / origin/HEAD：置灰并提示先推送', () => {
    expect(gitMergeRequestDisabledReason({ ...ready, upstream: undefined })).toBe('当前分支未配置远端跟踪分支，请先推送后再新建合并请求')
    expect(gitMergeRequestDisabledReason({ ...ready, upstream: '' })).toBe('当前分支未配置远端跟踪分支，请先推送后再新建合并请求')
    expect(gitMergeRequestDisabledReason({ ...ready, upstream: 'origin/HEAD' })).toBe('当前分支未配置远端跟踪分支，请先推送后再新建合并请求')
    expect(gitMergeRequestDisabledReason({ ...ready, upstream: 'local-branch-without-slash' })).toBe('当前分支未配置远端跟踪分支，请先推送后再新建合并请求')
  })

  it('共用原因优先于合并请求专属原因', () => {
    expect(gitMergeRequestDisabledReason({ ...ready, operation: 'push' })).toBe('Git 操作进行中')
    expect(gitMergeRequestDisabledReason({ ...ready, detachedHead: true })).toBe('detached HEAD，请先切换分支')
    expect(gitMergeRequestDisabledReason({ ...ready, hasRemote: false })).toBe('仓库未配置远端')
    expect(gitMergeRequestDisabledReason({ ...ready, remoteStatusAvailable: false })).toBe('请刷新以确认远端状态')
  })
})

describe('splitUpstream', () => {
  it('正常拆分远端名与分支名（分支名可含斜杠）', () => {
    expect(splitUpstream('origin/main')).toEqual({ remote: 'origin', branch: 'main' })
    expect(splitUpstream('origin/feature/x')).toEqual({ remote: 'origin', branch: 'feature/x' })
    expect(splitUpstream('upstream/dev')).toEqual({ remote: 'upstream', branch: 'dev' })
  })

  it('无斜杠 / 首尾斜杠 / 空值返回 null', () => {
    expect(splitUpstream('main')).toBeNull()
    expect(splitUpstream('/main')).toBeNull()
    expect(splitUpstream('origin/')).toBeNull()
    expect(splitUpstream('')).toBeNull()
    expect(splitUpstream(null)).toBeNull()
    expect(splitUpstream(undefined)).toBeNull()
  })

  it('origin/HEAD 符号引用返回 null', () => {
    expect(splitUpstream('origin/HEAD')).toBeNull()
  })
})

describe('inferDefaultTargetBranch', () => {
  it('main 优先于 master 等后续候选', () => {
    expect(inferDefaultTargetBranch(['master', 'main', 'develop'], 'feature/x')).toBe('main')
    expect(inferDefaultTargetBranch(['master', 'develop', 'dev'], 'feature/x')).toBe('master')
    expect(inferDefaultTargetBranch(['develop', 'dev'], 'feature/x')).toBe('develop')
    expect(inferDefaultTargetBranch(['dev', 'trunk'], 'feature/x')).toBe('dev')
    expect(inferDefaultTargetBranch(['trunk', 'development'], 'feature/x')).toBe('trunk')
    expect(inferDefaultTargetBranch(['development'], 'feature/x')).toBe('development')
  })

  it('候选全部未命中返回空串', () => {
    expect(inferDefaultTargetBranch(['release/1.0', 'hotfix'], 'feature/x')).toBe('')
    expect(inferDefaultTargetBranch([], 'feature/x')).toBe('')
  })

  it('源分支自己不当默认目标', () => {
    expect(inferDefaultTargetBranch(['main'], 'main')).toBe('')
    expect(inferDefaultTargetBranch(['main', 'master'], 'main')).toBe('master')
  })
})

describe('buildGitTree / collectDirPaths（变更视图与分支对比视图共用）', () => {
  const file = (path: string): GitChangedFile => ({ path, changeType: 'MODIFIED', insertions: 1, deletions: 0 })

  it('空清单返回 []', () => {
    expect(buildGitTree([])).toEqual([])
    expect(buildGitTree([{ path: '', changeType: 'MODIFIED', insertions: 0, deletions: 0 }])).toEqual([])
  })

  it('目录在前、文件在后，各自按名称排序', () => {
    const tree = buildGitTree([file('b.txt'), file('a.txt'), file('src/x.ts')])
    expect(tree.map((n) => `${n.kind}:${n.name}`)).toEqual(['dir:src', 'file:a.txt', 'file:b.txt'])
  })

  it('嵌套目录按层级展开，非单链不压缩', () => {
    const tree = buildGitTree([file('src/components/git/A.vue'), file('src/utils/b.ts')])
    const src = tree[0]
    expect(src.kind).toBe('dir')
    if (src.kind !== 'dir') return
    expect(src.path).toBe('src')
    expect(src.children.map((c) => c.name)).toEqual(['components/git', 'utils'])
  })

  it('单链目录压缩为 a/b/c 包名样式', () => {
    const tree = buildGitTree([file('a/b/c/only.ts')])
    expect(tree).toHaveLength(1)
    const node = tree[0]
    expect(node.kind).toBe('dir')
    if (node.kind !== 'dir') return
    expect(node.name).toBe('a/b/c')
    expect(node.path).toBe('a/b/c')
    expect(node.children).toHaveLength(1)
    expect(node.children[0].kind).toBe('file')
  })

  it('rename 行按新路径建树，旧路径只作为 file.oldPath 展示', () => {
    const renamed: GitChangedFile = { path: 'src/new.ts', oldPath: 'src/old.ts', changeType: 'RENAMED', insertions: 2, deletions: 1 }
    const tree = buildGitTree([renamed])
    const dir = tree[0]
    expect(dir.kind).toBe('dir')
    if (dir.kind !== 'dir') return
    expect(dir.name).toBe('src')
    const leaf = dir.children[0]
    expect(leaf.kind).toBe('file')
    if (leaf.kind !== 'file') return
    expect(leaf.path).toBe('src/new.ts')
    expect(leaf.file.oldPath).toBe('src/old.ts')
  })

  it('collectDirPaths 收集可折叠目录节点', () => {
    const tree = buildGitTree([file('a/b/c/x.ts'), file('d/y.ts')])
    const out = new Set<string>()
    collectDirPaths(tree, out)
    expect(out.has('a/b/c')).toBe(true)
    expect(out.has('d')).toBe(true)
  })
})

describe('discard helpers', () => {
  it('gitDiscardDigest 与后端 / Electron 同一测试向量（排序后 \\n 连接取 SHA-256）', async () => {
    expect(await gitDiscardDigest(['src/b.ts', 'a.txt', '中文.png']))
      .toBe('b725ad5be7af285c2495ae3c1689c6e2bd2cdd13c515da0c48dcc1a609d24061')
  })

  it('crypto.subtle 不可用时回退纯 JS SHA-256（HTTP 部署）', async () => {
    vi.stubGlobal('crypto', {})
    try {
      expect(await gitDiscardDigest(['src/b.ts', 'a.txt', '中文.png']))
        .toBe('b725ad5be7af285c2495ae3c1689c6e2bd2cdd13c515da0c48dcc1a609d24061')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('collectTreeFilePaths 收齐目录节点下的全部文件路径', () => {
    const files = ['src/a.ts', 'src/lib/b.ts', 'README.md'].map((path) => ({
      path, changeType: 'MODIFIED', insertions: 0, deletions: 0,
    })) as GitChangedFile[]
    const src = buildGitTree(files).find((node) => node.kind === 'dir')!
    expect(collectTreeFilePaths(src).sort()).toEqual(['src/a.ts', 'src/lib/b.ts'])
  })
})

describe('collectStageNodePaths（目录暂存路径收集）', () => {
  const fileNode = (path: string): GitTreeNode => ({
    kind: 'file',
    name: path.split('/').pop() || path,
    path,
    file: { path, changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: false },
  })

  it('文件节点返回自身路径，不受目录上限影响', () => {
    expect(collectStageNodePaths(fileNode('root.txt'))).toEqual({ paths: ['root.txt'], tooMany: false })
  })

  it('目录节点收集子树全部文件路径；超过上限标记 tooMany，恰好等于上限不标记', () => {
    const dir = (count: number): GitTreeNode => ({
      kind: 'dir',
      name: 'big',
      path: 'big',
      children: Array.from({ length: count }, (_, idx) => fileNode(`big/f${idx}.txt`)),
    })
    const over = collectStageNodePaths(dir(GIT_NODE_PATH_LIMIT + 1))
    expect(over.tooMany).toBe(true)
    expect(over.paths).toHaveLength(GIT_NODE_PATH_LIMIT + 1)
    expect(over.paths[0]).toBe('big/f0.txt')

    const atLimit = collectStageNodePaths(dir(GIT_NODE_PATH_LIMIT))
    expect(atLimit.tooMany).toBe(false)
    expect(atLimit.paths).toHaveLength(GIT_NODE_PATH_LIMIT)

    const customLimit = collectStageNodePaths(dir(3), 2)
    expect(customLimit.tooMany).toBe(true)
  })
})

describe('collectPendingPaths（暂存区与未暂存区并集）', () => {
  const file = (path: string, staged?: boolean): GitChangedFile => ({
    path, changeType: 'MODIFIED', insertions: 0, deletions: 0, staged,
  })

  it('并集去重并排序：同路径两区并存只算一次', () => {
    const staged = [file('src/b.ts', true), file('a.txt', true)]
    const unstaged = [file('a.txt', false), file('src/c.ts', false)]
    expect(collectPendingPaths(staged, unstaged)).toEqual(['a.txt', 'src/b.ts', 'src/c.ts'])
  })

  it('降级路径（staged 为空数组）等价于未暂存清单，空清单返回 []', () => {
    expect(collectPendingPaths([], [file('b.ts'), file('a.ts')])).toEqual(['a.ts', 'b.ts'])
    expect(collectPendingPaths([], [])).toEqual([])
  })

  it('并集路径直接喂给 gitDiscardDigest 与后端 digest 同向量', async () => {
    const paths = collectPendingPaths([file('src/b.ts', true)], [file('a.txt'), file('中文.png')])
    expect(await gitDiscardDigest(paths))
      .toBe('b725ad5be7af285c2495ae3c1689c6e2bd2cdd13c515da0c48dcc1a609d24061')
  })
})

describe('optimisticStageFiles / optimisticUnstageFiles（暂存点击乐观更新）', () => {
  const entry = (
    path: string,
    overrides: Partial<GitChangedFile> = {},
  ): GitChangedFile => ({
    path,
    changeType: 'MODIFIED',
    insertions: 1,
    deletions: 0,
    staged: false,
    ...overrides,
  })

  it('暂存指定路径：从未暂存区移入暂存区，untracked 清零并标 staged', () => {
    const staged = [entry('a.ts', { staged: true })]
    const unstaged = [
      entry('b.ts', { untracked: true, changeType: 'CREATED' }),
      entry('c.ts'),
    ]
    const next = optimisticStageFiles(staged, unstaged, ['b.ts'])
    expect(next.stagedFiles.map((f) => f.path)).toEqual(['a.ts', 'b.ts'])
    expect(next.stagedFiles[1]).toMatchObject({ staged: true, untracked: false, changeType: 'CREATED' })
    expect(next.unstagedFiles.map((f) => f.path)).toEqual(['c.ts'])
    // 不修改入参对象
    expect(unstaged[0].staged).toBe(false)
  })

  it('暂存同路径两区并存：目标分区合并增删统计，未暂存区移除该路径', () => {
    const staged = [entry('same.ts', { staged: true, insertions: 2, deletions: 1 })]
    const unstaged = [entry('same.ts', { insertions: 3, deletions: 4 })]
    const next = optimisticStageFiles(staged, unstaged, ['same.ts'])
    expect(next.stagedFiles).toHaveLength(1)
    expect(next.stagedFiles[0]).toMatchObject({ staged: true, insertions: 5, deletions: 5, untracked: false })
    expect(next.unstagedFiles).toEqual([])
  })

  it('暂存全部（paths=null）：未暂存区清空，路径全部进入暂存区', () => {
    const staged = [entry('a.ts', { staged: true, oldPath: 'old-a.ts', changeType: 'RENAMED' })]
    const unstaged = [entry('a.ts', { insertions: 2 }), entry('b.ts')]
    const next = optimisticStageFiles(staged, unstaged, null)
    expect(next.stagedFiles.map((f) => f.path)).toEqual(['a.ts', 'b.ts'])
    expect(next.stagedFiles[0]).toMatchObject({ oldPath: 'old-a.ts', insertions: 3, staged: true })
    expect(next.unstagedFiles).toEqual([])
  })

  it('取消暂存指定路径：从暂存区移回未暂存区，合并同路径改动并保留 oldPath', () => {
    const staged = [
      entry('rename.ts', { staged: true, oldPath: 'old.ts', changeType: 'RENAMED', insertions: 1 }),
      entry('keep.ts', { staged: true }),
    ]
    const unstaged = [entry('rename.ts', { insertions: 2, deletions: 1 })]
    const next = optimisticUnstageFiles(staged, unstaged, ['rename.ts'])
    expect(next.stagedFiles.map((f) => f.path)).toEqual(['keep.ts'])
    expect(next.unstagedFiles).toHaveLength(1)
    expect(next.unstagedFiles[0]).toMatchObject({
      path: 'rename.ts',
      oldPath: 'old.ts',
      staged: false,
      insertions: 3,
      deletions: 1,
    })
  })

  it('取消暂存全部（paths=null）：暂存区清空，路径全部回到未暂存区', () => {
    const staged = [entry('a.ts', { staged: true }), entry('b.ts', { staged: true, untracked: false })]
    const unstaged = [entry('b.ts', { untracked: true })]
    const next = optimisticUnstageFiles(staged, unstaged, null)
    expect(next.stagedFiles).toEqual([])
    expect(next.unstagedFiles.map((f) => f.path)).toEqual(['b.ts', 'a.ts'])
    expect(next.unstagedFiles[0]).toMatchObject({ staged: false, untracked: true, insertions: 2 })
  })
})

describe('gitStageDisabledReason', () => {
  const ready = { stagingSupported: true, fileCount: 2 }

  it('就绪且目标分区有文件：可点（fileCount / hasFiles 两种入参）', () => {
    expect(gitStageDisabledReason(ready, 'stage')).toBe('')
    expect(gitStageDisabledReason(ready, 'unstage')).toBe('')
    expect(gitStageDisabledReason({ stagingSupported: true, hasFiles: true }, 'stage')).toBe('')
  })

  it('读取中 / 错误 / 任意写操作进行中优先禁用', () => {
    expect(gitStageDisabledReason({ ...ready, loading: true }, 'stage')).toBe('正在读取 Git 状态')
    expect(gitStageDisabledReason({ ...ready, error: 'boom' }, 'unstage')).toBe('Git 状态不可用')
    expect(gitStageDisabledReason({ ...ready, operation: 'commit' }, 'stage')).toBe('Git 操作进行中')
    expect(gitStageDisabledReason({ ...ready, operation: 'stage' }, 'unstage')).toBe('Git 操作进行中')
    expect(gitStageDisabledReason({ ...ready, operation: 'discard' }, 'unstage')).toBe('Git 操作进行中')
  })

  it('降级（stagingSupported 非 true / 缺省）禁用', () => {
    expect(gitStageDisabledReason({ ...ready, stagingSupported: false }, 'stage')).toBe('不支持暂存操作')
    expect(gitStageDisabledReason({ fileCount: 2 }, 'unstage')).toBe('不支持暂存操作')
  })

  it('目标分区为空时按动作给出「没有可暂存 / 取消暂存的更改」', () => {
    expect(gitStageDisabledReason({ stagingSupported: true, fileCount: 0 }, 'stage')).toBe('没有可暂存的更改')
    expect(gitStageDisabledReason({ stagingSupported: true, fileCount: 0 }, 'unstage')).toBe('没有可取消暂存的更改')
    expect(gitStageDisabledReason({ stagingSupported: true, hasFiles: false }, 'stage')).toBe('没有可暂存的更改')
    expect(gitStageDisabledReason({ stagingSupported: true }, 'unstage')).toBe('没有可取消暂存的更改')
  })
})
