const { execFile } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { resolveRepoDir, collectChangedFiles, collectStagedFiles, collectUnstagedFiles, collectPendingFiles } = require('./gitStatus.cjs')

const GIT_TIMEOUT_MS = 60_000
/** 测试可用 MAO_TEST_GIT_TIMEOUT_MS 覆盖以缩短挂起类用例的等待时间（小于 1s 视为无效）。 */
function gitTimeoutMs() {
  const override = Number(process.env.MAO_TEST_GIT_TIMEOUT_MS)
  return Number.isFinite(override) && override >= 1000 ? override : GIT_TIMEOUT_MS
}
const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024
const MAX_COMMIT_DIFF_BYTES = 200 * 1024
const MAX_COMMIT_MESSAGE_BYTES = 64 * 1024
const writeLocks = new Set()
/** 分支名合法性（git check-ref-format 子集），与后端 resolveSwitchTarget / 前端 isValidBranchName 同规则 */
const BRANCH_NAME_PATTERN = /^[A-Za-z0-9._/-]+$/
const STASH_REF_PATTERN = /^stash@\{\d+\}$/
const STASH_ACTIONS = ['apply', 'pop', 'drop']
/** 显式路径列表上限 / 单次 git 批量（discard / stage / unstage 共用；进行中标记与后端同口径） */
const MAX_PATH_LIST = 1000
const PATH_BATCH_SIZE = 200
const IN_PROGRESS_MARKERS = ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer']
const LITERAL_PATHSPECS = { env: { GIT_LITERAL_PATHSPECS: '1' } }
const DISCARD_PATH_MESSAGES = {
  invalid: '撤销路径无效',
  empty: '未指定要撤销的文件',
  tooMany: `一次最多撤销 ${MAX_PATH_LIST} 个文件，请使用撤销全部`,
}
const STAGE_PATH_MESSAGES = {
  invalid: '暂存路径无效',
  empty: '未指定要暂存的文件',
  tooMany: `一次最多暂存 ${MAX_PATH_LIST} 个文件，请使用全部暂存`,
}
const UNSTAGE_PATH_MESSAGES = {
  invalid: '取消暂存路径无效',
  empty: '未指定要取消暂存的文件',
  tooMany: `一次最多取消暂存 ${MAX_PATH_LIST} 个文件，请使用全部取消暂存`,
}

function runGit(cwd, args, options = {}) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      resolve(result)
    }
    const child = execFile('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      timeout: gitTimeoutMs(),
      killSignal: 'SIGKILL',
      // Windows：后台起控制台程序必须隐藏控制台窗口，否则每次调 git 都闪一个黑框
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...options.env },
    }, (error, stdout, stderr) => {
      finish({
        exitCode: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        timedOut: Boolean(error && (error.killed || error.code === 'ETIMEDOUT')),
      })
    })
    child.on('error', (error) => finish({ exitCode: 127, stdout: '', stderr: error.message || '', timedOut: false }))
    if (options.input != null) {
      child.stdin.end(options.input)
    }
  })
}

function sanitizeError(text) {
  const value = String(text || '').replace(/https?:\/\/[^\s/@]+:[^\s/@]+@/gi, 'https://***@').trim()
  return value.slice(0, 4000)
}

function operationError(operation, message, extra = {}) {
  return { success: false, operation, error: message, ...extra }
}

function describeGitFailure(result, fallback) {
  if (result.timedOut) return `Git 操作超过 ${Math.round(gitTimeoutMs() / 1000)} 秒，已终止`
  const detail = sanitizeError(result.stderr || result.stdout)
  if (/index\.lock|another git process/i.test(detail)) return 'Git index lock 被其他进程占用'
  if (/authentication failed|could not read username|permission denied \(publickey\)|terminal prompts disabled/i.test(detail)) {
    return 'Git 认证失败，请在本机配置 Git 凭证'
  }
  if (/non-fast-forward|fetch first|rejected/i.test(detail)) return '推送被拒绝（non-fast-forward），请先拉取并处理远端变更'
  return detail || fallback
}

async function resolveRepository(workspace, repoPath) {
  if (!workspace) throw new Error('工作区无效')
  const cwd = resolveRepoDir(workspace, repoPath)
  const root = await runGit(cwd, ['rev-parse', '--show-toplevel'])
  if (root.exitCode !== 0 || !root.stdout.trim()) throw new Error('当前工作区不是 Git 仓库')
  return path.resolve(root.stdout.trim())
}

async function getRemoteState(repoRoot) {
  const [branchResult, remotesResult, upstreamResult] = await Promise.all([
    runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    runGit(repoRoot, ['remote']),
    runGit(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
  ])
  const remotes = remotesResult.exitCode === 0
    ? remotesResult.stdout.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
    : []
  const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : undefined
  return {
    branch,
    remotes,
    hasRemote: remotes.length > 0,
    detachedHead: !branch,
    upstream: upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() || undefined : undefined,
  }
}

function isSensitivePath(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/').toLowerCase()
  const name = normalized.slice(normalized.lastIndexOf('/') + 1)
  if (name === '.env' || name.startsWith('.env.')) return true
  if (/\.(pem|key|p12|pfx)$/.test(name)) return true
  if (/^id_(rsa|dsa|ecdsa|ed25519)(?:[._-].*)?$/.test(name)) return true
  if (/(credential|credentials|secret|secrets)/.test(name)) return true
  return /(?:^|[._-])tokens?(?:[._-]|$)/.test(name)
}

function sliceUtf8(text, maxBytes) {
  if (maxBytes <= 0) return ''
  const buffer = Buffer.from(text, 'utf8')
  if (buffer.length <= maxBytes) return text
  let end = maxBytes
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--
  return buffer.subarray(0, end).toString('utf8')
}

function fairlyTruncateDiffs(entries, maxBytes = MAX_COMMIT_DIFF_BYTES) {
  const active = entries.filter((entry) => entry.diff)
  const allocations = new Map(active.map((entry) => [entry, 0]))
  let remaining = maxBytes
  let pending = active.slice()
  while (remaining > 0 && pending.length > 0) {
    const share = Math.floor(remaining / pending.length)
    let consumed = 0
    const next = []
    for (const entry of pending) {
      const current = allocations.get(entry) || 0
      const total = Buffer.byteLength(entry.diff, 'utf8')
      const allowance = share > 0 ? share : (consumed < remaining ? 1 : 0)
      const add = Math.min(allowance, total - current)
      allocations.set(entry, current + add)
      consumed += add
      if (current + add < total) next.push(entry)
    }
    if (consumed === 0) break
    remaining -= consumed
    pending = next
  }

  let diffBytes = 0
  for (const entry of entries) {
    if (!entry.diff) continue
    const originalBytes = Buffer.byteLength(entry.diff, 'utf8')
    const allocation = allocations.get(entry) || 0
    entry.diff = sliceUtf8(entry.diff, allocation)
    const actualBytes = Buffer.byteLength(entry.diff, 'utf8')
    diffBytes += actualBytes
    if (actualBytes < originalBytes) entry.truncated = true
    if (!entry.diff) delete entry.diff
  }
  return { diffBytes, truncated: entries.some((entry) => entry.truncated) }
}

/**
 * 单文件 diff：scope === 'staged' 走 `git diff --cached`（HEAD → index 的暂存范围），
 * 改名 / 复制条目同时传 oldPath 与新路径（只传新路径会被 git 渲染成整份新增、丢失旧路径删除语义）；
 * 其余（含缺省）沿用旧口径 HEAD → 工作区。
 */
async function buildFileDiff(repoRoot, file, scope) {
  if (scope === 'staged') {
    const args = ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--']
    if (file.oldPath) args.push(file.oldPath)
    args.push(file.path)
    const result = await runGit(repoRoot, args, LITERAL_PATHSPECS)
    if (result.exitCode !== 0) return ''
    if (/^Binary files .* differ$/m.test(result.stdout) || /^GIT binary patch$/m.test(result.stdout)) return null
    return result.stdout
  }
  if (file.untracked) {
    const absolute = path.resolve(repoRoot, file.path)
    if ((absolute !== repoRoot && !absolute.startsWith(repoRoot + path.sep)) || !fs.existsSync(absolute)) return ''
    const size = fs.statSync(absolute).size
    const limit = Math.min(size, MAX_COMMIT_DIFF_BYTES + 1)
    const handle = fs.openSync(absolute, 'r')
    const content = Buffer.alloc(limit)
    try {
      fs.readSync(handle, content, 0, limit, 0)
    } finally {
      fs.closeSync(handle)
    }
    if (content.includes(0)) return null
    return `diff --git a/${file.path} b/${file.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${file.path}\n@@ -0,0 +1 @@\n${content.toString('utf8').split('\n').map((line) => `+${line}`).join('\n')}`
  }
  let result = await runGit(repoRoot, ['diff', '--no-ext-diff', '--no-textconv', 'HEAD', '--', file.path], LITERAL_PATHSPECS)
  if (result.exitCode !== 0) {
    const head = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'])
    if (head.exitCode !== 0) {
      result = await runGit(repoRoot, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--', file.path], LITERAL_PATHSPECS)
    }
  }
  if (result.exitCode !== 0) return ''
  if (/^Binary files .* differ$/m.test(result.stdout) || /^GIT binary patch$/m.test(result.stdout)) return null
  return result.stdout
}

/**
 * 生成提交信息的变更输入。scope === 'staged' 取暂存清单（`git diff --cached` 范围），
 * 其余（含缺省）沿用旧 HEAD ↔ 工作区清单。
 */
async function buildCommitInput(workspace, repoPath, scope) {
  let repoRoot
  try {
    repoRoot = await resolveRepository(workspace, repoPath)
  } catch (error) {
    return { error: error.message || '读取 Git 变更失败' }
  }
  const stagedOnly = scope === 'staged'
  const changedMap = stagedOnly ? await collectStagedFiles(repoRoot) : await collectChangedFiles(repoRoot)
  const changed = Array.from(changedMap.values())
  if (stagedOnly && changed.length === 0) return { error: '没有已暂存的更改' }
  const files = []
  for (const file of changed) {
    const sensitive = isSensitivePath(file.path) || (file.oldPath && isSensitivePath(file.oldPath))
    const item = {
      path: file.path,
      changeType: file.changeType,
      insertions: file.insertions || 0,
      deletions: file.deletions || 0,
      binary: Boolean(file.binary),
      sensitive: Boolean(sensitive),
      truncated: false,
    }
    if (!item.binary && !item.sensitive) {
      const diff = await buildFileDiff(repoRoot, file, stagedOnly ? 'staged' : undefined)
      if (diff == null) item.binary = true
      else if (diff) item.diff = diff
    }
    files.push(item)
  }
  const summary = fairlyTruncateDiffs(files)
  return { files, truncated: summary.truncated, diffBytes: summary.diffBytes }
}

function validateCommitMessage(message) {
  if (typeof message !== 'string' || !message.trim()) throw new Error('提交信息不能为空')
  if (Buffer.byteLength(message, 'utf8') > MAX_COMMIT_MESSAGE_BYTES) throw new Error('提交信息过长')
  if (message.includes('\0')) throw new Error('提交信息包含非法字符')
  const normalized = message.replace(/\r\n/g, '\n').trim()
  return { normalized, title: normalized.split('\n')[0] }
}

async function withWriteLock(workspace, repoPath, operation, callback) {
  let repoRoot
  try {
    repoRoot = await resolveRepository(workspace, repoPath)
  } catch (error) {
    return operationError(operation, error.message || '当前工作区不是 Git 仓库')
  }
  const lockKey = process.platform === 'win32' ? repoRoot.toLowerCase() : repoRoot
  if (writeLocks.has(lockKey)) return operationError(operation, 'Git 操作进行中')
  writeLocks.add(lockKey)
  try {
    return await callback(repoRoot)
  } catch (error) {
    return operationError(operation, sanitizeError(error.message) || 'Git 操作失败')
  } finally {
    writeLocks.delete(lockKey)
  }
}

/**
 * 提交：scope === 'staged' 只提交暂存区（不做 `git add -A`），空暂存清单基于 `git diff --cached` 判断
 * （未暂存改动存在时 porcelain 仍非空，不能用来判空）；其余（缺省 / 'all'）沿用旧行为（add -A + commit）。
 * @param {string} workspace
 * @param {string} [repoPath]
 * @param {string} message
 * @param {'staged' | 'all'} [scope]
 */
async function commit(workspace, repoPath, message, scope) {
  return withWriteLock(workspace, repoPath, 'commit', async (repoRoot) => {
    let commitMessage
    try {
      commitMessage = validateCommitMessage(message)
    } catch (error) {
      return operationError('commit', error.message)
    }
    if (scope === 'staged') {
      const staged = await collectStagedFiles(repoRoot)
      if (staged.size === 0) return operationError('commit', '没有已暂存的更改')
    } else {
      const status = await runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all'])
      if (status.exitCode !== 0) return operationError('commit', describeGitFailure(status, '读取 Git 状态失败'))
      if (!status.stdout.trim()) return operationError('commit', '没有待提交的变更')

      const add = await runGit(repoRoot, ['add', '-A'])
      if (add.exitCode !== 0) return operationError('commit', describeGitFailure(add, 'Git add 失败'))
    }

    const [name, email] = await Promise.all([
      runGit(repoRoot, ['config', '--get', 'user.name']),
      runGit(repoRoot, ['config', '--get', 'user.email']),
    ])
    const identityArgs = name.exitCode === 0 && name.stdout.trim() && email.exitCode === 0 && email.stdout.trim()
      ? []
      : ['-c', 'user.name=Mao Agent', '-c', 'user.email=mao@mao.example.com']
    // 整条消息作为单个 -m：拆成 title/body 两个 -m 时 git 会用空行拼接，会改写用户原文
    const result = await runGit(repoRoot, [...identityArgs, 'commit', '--no-verify', '-m', commitMessage.normalized])
    if (result.exitCode !== 0) return operationError('commit', describeGitFailure(result, 'Git commit 失败'))

    const hash = await runGit(repoRoot, ['rev-parse', '--short', 'HEAD'])
    const branchState = await getRemoteState(repoRoot)
    return {
      success: true,
      operation: 'commit',
      message: `提交成功 ${hash.stdout.trim()}：${commitMessage.title}`,
      branch: branchState.branch,
      commitHash: hash.stdout.trim(),
      commitTitle: commitMessage.title,
    }
  })
}

async function hasConflicts(repoRoot) {
  const result = await runGit(repoRoot, ['diff', '--name-only', '--diff-filter=U'])
  return result.exitCode === 0 && Boolean(result.stdout.trim())
}

async function findStashRef(repoRoot, objectId) {
  const list = await runGit(repoRoot, ['stash', 'list', '--format=%H%x09%gd'])
  if (list.exitCode !== 0) return undefined
  for (const line of list.stdout.split(/\r?\n/)) {
    const [oid, ref] = line.split('\t')
    if (oid === objectId) return ref
  }
  return undefined
}

async function restoreStash(repoRoot, objectId, stashLabel) {
  const apply = await runGit(repoRoot, ['stash', 'apply', '--index', objectId])
  if (apply.exitCode !== 0) {
    const conflict = await hasConflicts(repoRoot)
    return { success: false, conflict, error: `自动恢复本地变更失败，已保留 ${stashLabel}（${objectId.slice(0, 12)}）：${describeGitFailure(apply, 'stash apply 失败')}` }
  }
  const stashRef = await findStashRef(repoRoot, objectId)
  if (!stashRef) return { success: false, conflict: false, error: `本地变更已恢复，但无法定位并清理 ${stashLabel}（${objectId.slice(0, 12)}）` }
  const drop = await runGit(repoRoot, ['stash', 'drop', stashRef])
  if (drop.exitCode !== 0) return { success: false, conflict: false, error: `本地变更已恢复，但清理 ${stashRef} 失败` }
  return { success: true }
}

async function pull(workspace, repoPath) {
  return withWriteLock(workspace, repoPath, 'pull', async (repoRoot) => {
    const remoteState = await getRemoteState(repoRoot)
    if (remoteState.detachedHead) return operationError('pull', 'detached HEAD 无法拉取，请先切换分支')
    if (!remoteState.hasRemote) return operationError('pull', '仓库未配置远端')

    const dirty = await runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all'])
    if (dirty.exitCode !== 0) return operationError('pull', describeGitFailure(dirty, '读取 Git 状态失败'))
    let stashId
    let stashLabel
    if (dirty.stdout.trim()) {
      stashLabel = `mao-auto-pull-${crypto.randomUUID()}`
      const before = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/stash'])
      const stash = await runGit(repoRoot, ['stash', 'push', '--include-untracked', '-m', stashLabel])
      if (stash.exitCode !== 0) return operationError('pull', describeGitFailure(stash, '创建自动 stash 失败'))
      const after = await runGit(repoRoot, ['rev-parse', '--verify', 'refs/stash'])
      if (after.exitCode !== 0 || after.stdout.trim() === before.stdout.trim()) {
        return operationError('pull', '创建自动 stash 失败，工作区可能在操作期间发生变化')
      }
      stashId = after.stdout.trim()
    }

    const pulled = await runGit(repoRoot, ['pull', '--no-edit'])
    const mergeHead = pulled.exitCode !== 0
      ? await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
      : { exitCode: 1 }
    const pullConflict = pulled.exitCode !== 0 && (await hasConflicts(repoRoot) || mergeHead.exitCode === 0)
    if (pullConflict) {
      return operationError('pull', `拉取进入未完成合并状态，已保留 ${stashLabel || '当前合并现场'}${stashId ? `（${stashId.slice(0, 12)}）` : ''}`, {
        branch: remoteState.branch,
        stashRef: stashId,
        conflict: true,
      })
    }

    if (stashId) {
      const restored = await restoreStash(repoRoot, stashId, stashLabel)
      if (!restored.success) {
        return operationError('pull', restored.error, { branch: remoteState.branch, stashRef: stashId, conflict: restored.conflict })
      }
    }
    if (pulled.exitCode !== 0) {
      return operationError('pull', describeGitFailure(pulled, 'Git pull 失败'), {
        branch: remoteState.branch,
        stashRef: stashId,
      })
    }
    return { success: true, operation: 'pull', message: '拉取成功', branch: remoteState.branch }
  })
}

async function push(workspace, repoPath) {
  return withWriteLock(workspace, repoPath, 'push', async (repoRoot) => {
    const state = await getRemoteState(repoRoot)
    if (state.detachedHead) return operationError('push', 'detached HEAD 无法推送，请先切换分支')
    if (!state.hasRemote) return operationError('push', '仓库未配置远端')

    let args = ['push']
    if (!state.upstream) {
      let remote
      if (state.remotes.includes('origin')) remote = 'origin'
      else if (state.remotes.length === 1) remote = state.remotes[0]
      else return operationError('push', '存在多个 remote 且未配置 upstream，请先手动配置')
      args = ['push', '--set-upstream', remote, state.branch]
    }
    const result = await runGit(repoRoot, args)
    if (result.exitCode !== 0) return operationError('push', describeGitFailure(result, 'Git push 失败'), { branch: state.branch })
    return { success: true, operation: 'push', message: '推送成功', branch: state.branch }
  })
}

/**
 * 解析切换分支目标（与后端 resolveSwitchTarget 同规则）：
 * <remote>/<branch> → git switch -c <local> --track <remote>/<branch>（不依赖 git switch 的 DWIM）；
 * create=true 且为普通分支名 → 基于当前 HEAD 新建本地分支 git switch -c <name>；
 * 其余 → git switch <branch>。
 * 本地新建路径的名字直接拼进 argv，首字符 `-` 会被 git 当 option 解析（option 注入），
 * 且与前端 isValidBranchName 的首字符规则不一致，故显式拒绝；普通切换路径校验保持不动。
 */
function resolveSwitchTarget(branch, create, remotes) {
  const name = String(branch || '').trim()
  const valid = name.length > 0
    && name.length <= 200
    && BRANCH_NAME_PATTERN.test(name)
    && !name.includes('..')
    && !name.includes('@{')
    && name !== '@'
    && !name.startsWith('/')
    && !name.endsWith('/')
    && !name.includes('//')
    && !name.endsWith('.')
    && name.split('/').every((part) => part.length > 0 && !part.startsWith('.') && !part.endsWith('.lock'))
  if (!valid) throw new Error('分支名无效')
  const slashIdx = name.indexOf('/')
  const remotePrefix = slashIdx > 0 ? name.slice(0, slashIdx) : ''
  const isRemoteRef = remotePrefix.length > 0 && remotes.includes(remotePrefix)
  if (isRemoteRef) {
    const local = name.slice(slashIdx + 1)
    return { args: ['switch', '-c', local, '--track', name], localBranch: local }
  }
  if (create) {
    if (name.startsWith('-')) throw new Error('分支名无效')
    return { args: ['switch', '-c', name], localBranch: name }
  }
  return { args: ['switch', name], localBranch: name }
}

/**
 * 显式获取远端更新（并行执行逐远端 fetch --prune，不动工作区）。
 * 获取全部远端：多远端仓库下非 upstream 远端的数据不再停留在旧状态；每个远端一个
 * 独立子进程并行执行，单个挂起不阻断其余远端，总等待以单个远端超时（60s）为界。
 * @param {string} workspace
 * @param {string} [repoPath]
 */
async function fetch(workspace, repoPath) {
  return withWriteLock(workspace, repoPath, 'fetch', async (repoRoot) => {
    const state = await getRemoteState(repoRoot)
    if (!state.hasRemote) return operationError('fetch', '仓库未配置远端')
    // 并行 fetch 全部远端（每个远端一个独立子进程、各自 60s 超时）：任意多个远端挂起时
    // 总耗时以单个远端超时为上界（串行会叠成 N×60s）；单个远端挂起/失败不影响其余远端，
    // 失败也天然归属到具体远端（无需解析 git 输出）。部分失败按成功提示，全部失败才报错。
    const results = await Promise.all(state.remotes.map(async (remote) => ({
      remote,
      result: await runGit(repoRoot, ['fetch', '--prune', remote]),
    })))
    const failures = results.filter((entry) => entry.result.exitCode !== 0)
    if (failures.length === state.remotes.length) {
      return operationError('fetch', failures.length === 1
        ? describeGitFailure(failures[0].result, '获取远端更新失败')
        : `全部远端获取失败：${failures.map((f) => f.remote).join('、')}`, { branch: state.branch })
    }
    if (failures.length > 0) {
      return {
        success: true,
        operation: 'fetch',
        message: `部分远端已更新（${failures.map((f) => f.remote).join('、')} 获取失败）`,
        branch: state.branch,
      }
    }
    return { success: true, operation: 'fetch', message: '远端已更新', branch: state.branch }
  })
}

/**
 * 切换分支：stash → switch → 恢复，与 pull 的 stash 生命周期逐行同构。
 * 守卫只查 detached HEAD，不要求配置 remote（无远端的纯本地仓库也应可切分支）。
 * 切换失败或恢复冲突均保留现场，错误消息含 stash 引用。
 * @param {string} workspace
 * @param {string} [repoPath]
 * @param {string} branch
 * @param {boolean} [create]
 */
async function switchBranch(workspace, repoPath, branch, create) {
  return withWriteLock(workspace, repoPath, 'switch', async (repoRoot) => {
    const state = await getRemoteState(repoRoot)
    if (state.detachedHead) return operationError('switch', 'detached HEAD 无法切换分支，请先切换分支')
    let target
    try {
      target = resolveSwitchTarget(branch, create === true, state.remotes)
    } catch (error) {
      return operationError('switch', error.message || '分支名无效')
    }

    const dirty = await runGit(repoRoot, ['status', '--porcelain', '--untracked-files=all'])
    if (dirty.exitCode !== 0) return operationError('switch', describeGitFailure(dirty, '读取 Git 状态失败'))
    let stashId
    let stashLabel
    if (dirty.stdout.trim()) {
      stashLabel = `mao-auto-switch-${crypto.randomUUID()}`
      const before = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'refs/stash'])
      const stash = await runGit(repoRoot, ['stash', 'push', '--include-untracked', '-m', stashLabel])
      if (stash.exitCode !== 0) return operationError('switch', describeGitFailure(stash, '创建自动 stash 失败'))
      const after = await runGit(repoRoot, ['rev-parse', '--verify', 'refs/stash'])
      if (after.exitCode !== 0 || after.stdout.trim() === before.stdout.trim()) {
        return operationError('switch', '创建自动 stash 失败，工作区可能在操作期间发生变化')
      }
      stashId = after.stdout.trim()
    }

    const switched = await runGit(repoRoot, target.args)
    if (switched.exitCode !== 0) {
      if (stashId) {
        const restored = await restoreStash(repoRoot, stashId, stashLabel)
        if (!restored.success) {
          return operationError('switch', restored.error, { branch: state.branch, stashRef: stashId, conflict: restored.conflict })
        }
      }
      // 同名本地分支已存在：git switch -c 非零退出兜底拦截，专判给出可读文案（不覆盖已有分支）
      if (/already exists/i.test(String(switched.stderr || switched.stdout || ''))) {
        return operationError('switch', '分支已存在，请换一个名字', { branch: state.branch, stashRef: stashId })
      }
      return operationError('switch', describeGitFailure(switched, '切换分支失败'), { branch: state.branch, stashRef: stashId })
    }
    if (stashId) {
      const restored = await restoreStash(repoRoot, stashId, stashLabel)
      if (!restored.success) {
        return operationError('switch', restored.error, { branch: state.branch, stashRef: stashId, conflict: restored.conflict })
      }
    }
    return { success: true, operation: 'switch', message: `已切换到分支 ${target.localBranch}`, branch: target.localBranch }
  })
}

/**
 * stash 操作（apply / pop / drop，白名单枚举）。
 * apply/pop 后检测冲突：有冲突返回 success:false + conflict:true 并保留现场（不自动 reset）。
 * @param {string} workspace
 * @param {string} [repoPath]
 * @param {string} action
 * @param {string} ref
 */
async function stashOp(workspace, repoPath, action, ref) {
  return withWriteLock(workspace, repoPath, 'stash', async (repoRoot) => {
    if (!STASH_ACTIONS.includes(action)) return operationError('stash', 'stash 操作类型无效')
    if (!STASH_REF_PATTERN.test(String(ref || ''))) return operationError('stash', 'stash 引用无效')
    let args
    if (action === 'apply') args = ['stash', 'apply', '--index', ref]
    else if (action === 'pop') args = ['stash', 'pop', '--index', ref]
    else args = ['stash', 'drop', ref]
    const result = await runGit(repoRoot, args)
    // apply/pop 冲突时 git 退出码为 1（预期内）：先判冲突走专用契约，再判真失败，
    // 否则冲突永远落进裸 git 错误分支，conflict 标记与「已保留现场」引导丢失
    if (action !== 'drop' && await hasConflicts(repoRoot)) {
      return operationError('stash', `stash ${action === 'apply' ? '应用' : '弹出'}产生冲突，已保留现场，请手动处理（${ref}）`, {
        conflict: true,
        stashRef: ref,
      })
    }
    if (result.exitCode !== 0) return operationError('stash', describeGitFailure(result, `stash ${action} 失败`))
    const state = await getRemoteState(repoRoot)
    const label = action === 'apply' ? '已应用' : action === 'pop' ? '已弹出' : '已丢弃'
    return { success: true, operation: 'stash', message: `${label} ${ref}`, branch: state.branch, stashRef: ref }
  })
}

/**
 * 显式路径列表校验（discard / stage / unstage 共用规则）：非数组、空数组拒绝；去重后上限 1000；
 * 每条去首部 `./`、反斜杠转 `/`，拒绝绝对路径、盘符、空段、`.`、`..`、NUL / 换行。
 * 未跟踪目录项（嵌套仓库）保留结尾 `/` 以对上变更集的键。
 */
function normalizePathList(paths, messages) {
  if (!Array.isArray(paths)) throw new Error(messages.invalid)
  if (paths.length === 0) throw new Error(messages.empty)
  const normalized = new Set(paths.map((raw) => {
    if (typeof raw !== 'string') throw new Error(messages.invalid)
    let value = raw.replace(/\\/g, '/')
    while (value.startsWith('./')) value = value.slice(2)
    const body = value.endsWith('/') ? value.slice(0, -1) : value
    if (!body || body.startsWith('/') || /^[A-Za-z]:/.test(body) || /[\0\r\n]/.test(body)
      || body.split('/').some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error(messages.invalid)
    }
    return value
  }))
  if (normalized.size > MAX_PATH_LIST) throw new Error(messages.tooMany)
  return [...normalized]
}

/** 撤销路径校验：null / undefined = 全部（旧行为）；其余规则见 normalizePathList。 */
function normalizeDiscardPaths(paths) {
  if (paths == null) return null
  return normalizePathList(paths, DISCARD_PATH_MESSAGES)
}

/**
 * 暂存 / 取消暂存的路径校验：仅 `null` 表示全部；`undefined`（缺参）、非数组与空数组一律拒绝，
 * 避免漏参退化成「全部」。
 */
function normalizeStagePaths(paths, messages) {
  if (paths === null) return null
  return normalizePathList(paths, messages)
}

/** 「撤销全部」确认摘要：路径默认排序后以 \n 连接取 SHA-256（与后端 discardDigest、前端 utils/git-manager 同算法） */
function discardDigest(paths) {
  return crypto.createHash('sha256').update([...paths].sort().join('\n'), 'utf8').digest('hex')
}

function chunk(items, size) {
  const batches = []
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size))
  return batches
}

function isDirectoryEntry(target) {
  try {
    return fs.lstatSync(target).isDirectory()
  } catch {
    return false
  }
}

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep)
}

/** 删掉一个文件或符号链接本身（不跟随），再自下而上删除变空的父目录（止于仓库根）；目录一律不删。 */
function removeWorktreeFile(repoRoot, relativePath) {
  const target = path.join(repoRoot, relativePath)
  let parent
  try {
    parent = fs.realpathSync(path.dirname(target))
  } catch {
    return
  }
  if (!isInside(repoRoot, parent)) throw new Error('路径访问被拒绝')
  const real = path.join(parent, path.basename(target))
  let stat = null
  try {
    stat = fs.lstatSync(real)
  } catch {
    stat = null
  }
  if (stat?.isDirectory()) return
  if (stat) {
    try {
      fs.unlinkSync(real)
    } catch (error) {
      throw new Error(`删除「${relativePath}」失败（${error.code || '未知错误'}）`)
    }
  }
  let current = parent
  while (current !== repoRoot && isInside(repoRoot, current)) {
    try {
      fs.rmdirSync(current)
    } catch {
      return
    }
    current = path.dirname(current)
  }
}

async function gitlinkPaths(repoRoot, paths, hasHead) {
  const found = new Set()
  for (const batch of chunk(paths, PATH_BATCH_SIZE)) {
    const listings = [await runGit(repoRoot, ['ls-files', '-s', '--', ...batch], LITERAL_PATHSPECS)]
    if (hasHead) listings.push(await runGit(repoRoot, ['ls-tree', 'HEAD', '--', ...batch], LITERAL_PATHSPECS))
    for (const listing of listings) {
      if (listing.exitCode !== 0) throw new Error(describeGitFailure(listing, '读取子模块信息失败'))
      for (const line of listing.stdout.split(/\r?\n/)) {
        const tab = line.indexOf('\t')
        if (tab > 0 && line.startsWith('160000 ')) found.add(line.slice(tab + 1))
      }
    }
  }
  return found
}

async function pendingOperationError(repoRoot) {
  const markers = await runGit(repoRoot, ['rev-parse', ...IN_PROGRESS_MARKERS.flatMap((name) => ['--git-path', name])])
  if (markers.exitCode !== 0) return describeGitFailure(markers, '读取仓库状态失败')
  const pending = markers.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    .some((marker) => fs.existsSync(path.resolve(repoRoot, marker)))
  if (pending) return '仓库有进行中的合并、变基或拣选，请先处理完再执行 Git 操作'
  if (await hasConflicts(repoRoot)) return '存在未解决的冲突，请先处理完再执行 Git 操作'
  return null
}

function discardMessage(all, done, skipped) {
  let message
  if (all && skipped === 0) message = '已撤销全部未提交改动'
  else if (done.length === 1) message = `已撤销 ${done[0]} 的改动`
  else message = `已撤销 ${done.length} 个文件的改动`
  return skipped > 0 ? `${message}，跳过 ${skipped} 项（嵌套仓库或子模块，需手动处理）` : message
}

/**
 * 撤销未提交改动（与后端 GitWriteOperationService.discard 逐条同规则，技术方案 2026-11-23）。
 * paths 为 null = 全部，须带 expectedDigest 且与当前变更集一致；类型按当前变更集重算；
 * 嵌套仓库目录项与子模块跳过；只 unlink 文件、rmdir 空目录，没有递归删除。
 * @param {string} workspace
 * @param {string} [repoPath]
 * @param {string[] | null} paths
 * @param {string} [expectedDigest]
 */
async function discard(workspace, repoPath, paths, expectedDigest) {
  return withWriteLock(workspace, repoPath, 'discard', async (resolvedRoot) => {
    const repoRoot = fs.realpathSync(resolvedRoot)
    let requested
    try {
      requested = normalizeDiscardPaths(paths)
    } catch (error) {
      return operationError('discard', error.message)
    }
    const pending = await pendingOperationError(repoRoot)
    if (pending) return operationError('discard', pending)
    const changes = await collectPendingFiles(repoRoot)
    if (changes.size === 0) return operationError('discard', '没有可撤销的改动')
    let targets
    if (requested == null) {
      if (typeof expectedDigest !== 'string' || !expectedDigest) return operationError('discard', '缺少改动确认摘要，请刷新后重试')
      if (discardDigest(changes.keys()) !== expectedDigest.toLowerCase()) return operationError('discard', '改动已变化，请刷新后重新确认')
      targets = [...changes.values()]
    } else {
      const missing = requested.find((item) => !changes.has(item))
      if (missing) return operationError('discard', `「${missing}」不在当前改动中，请刷新后重试`)
      targets = requested.map((item) => changes.get(item))
    }

    const hasHead = (await runGit(repoRoot, ['rev-parse', '--verify', '-q', 'HEAD'])).exitCode === 0
    const trackedPaths = targets.filter((file) => !file.untracked).flatMap((file) => (file.oldPath ? [file.path, file.oldPath] : [file.path]))
    const gitlinks = await gitlinkPaths(repoRoot, trackedPaths, hasHead)
    const restore = []
    const remove = []
    const unlink = []
    const done = []
    let skipped = 0
    for (const file of targets) {
      if (file.untracked) {
        if (file.path.endsWith('/') || isDirectoryEntry(path.join(repoRoot, file.path))) {
          skipped++
          continue
        }
        unlink.push(file.path)
      } else if (gitlinks.has(file.path) || (file.oldPath && gitlinks.has(file.oldPath))) {
        skipped++
        continue
      } else if (file.changeType === 'CREATED' || file.changeType === 'COPIED') {
        remove.push(file.path)
      } else if (file.changeType === 'RENAMED') {
        if (!hasHead || !file.oldPath) return operationError('discard', `「${file.path}」没有可恢复的提交内容`)
        restore.push(file.oldPath)
        remove.push(file.path)
      } else {
        if (!hasHead) return operationError('discard', `「${file.path}」没有可恢复的提交内容`)
        restore.push(file.path)
      }
      done.push(file.path)
    }
    if (done.length === 0) return operationError('discard', '嵌套仓库或子模块不支持撤销，请手动处理')

    for (const batch of chunk(restore, PATH_BATCH_SIZE)) {
      const result = await runGit(repoRoot, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...batch], LITERAL_PATHSPECS)
      if (result.exitCode !== 0) return operationError('discard', describeGitFailure(result, '撤销失败'))
    }
    for (const batch of chunk(remove, PATH_BATCH_SIZE)) {
      const result = await runGit(repoRoot, ['rm', '-f', '-q', '--ignore-unmatch', '--', ...batch], LITERAL_PATHSPECS)
      if (result.exitCode !== 0) return operationError('discard', describeGitFailure(result, '撤销失败'))
    }
    for (const item of [...remove, ...unlink]) removeWorktreeFile(repoRoot, item)
    const state = await getRemoteState(repoRoot)
    return { success: true, operation: 'discard', message: discardMessage(requested == null, done, skipped), branch: state.branch }
  })
}

/**
 * 暂存更改（真 git index）：paths === null 表示全部（`git add -A`）；显式路径校验在写锁内按当前未暂存清单
 * 重算（不信任前端），每批 ≤ 200 走 `git add -A -- <paths>`（GIT_LITERAL_PATHSPECS=1）。
 * 多批中途失败不回滚已生效批次（与 discard 一致），返回错误由前端刷新展示真实 index 状态。
 * @param {string} workspace
 * @param {string} [repoPath]
 * @param {string[] | null} paths
 */
async function stage(workspace, repoPath, paths) {
  return withWriteLock(workspace, repoPath, 'stage', async (repoRoot) => {
    let requested
    try {
      requested = normalizeStagePaths(paths, STAGE_PATH_MESSAGES)
    } catch (error) {
      return operationError('stage', error.message)
    }
    const pending = await pendingOperationError(repoRoot)
    if (pending) return operationError('stage', pending)
    const unstaged = await collectUnstagedFiles(repoRoot)
    if (requested == null) {
      if (unstaged.size === 0) return operationError('stage', '没有可暂存的更改')
      const add = await runGit(repoRoot, ['add', '-A'])
      if (add.exitCode !== 0) return operationError('stage', describeGitFailure(add, '暂存失败'))
      const state = await getRemoteState(repoRoot)
      return { success: true, operation: 'stage', message: '已暂存全部更改', branch: state.branch }
    }
    const missing = requested.find((item) => !unstaged.has(item))
    if (missing) return operationError('stage', `「${missing}」不在当前未暂存更改中，请刷新后重试`)
    for (const batch of chunk(requested, PATH_BATCH_SIZE)) {
      const add = await runGit(repoRoot, ['add', '-A', '--', ...batch], LITERAL_PATHSPECS)
      if (add.exitCode !== 0) return operationError('stage', describeGitFailure(add, '暂存失败'))
    }
    const state = await getRemoteState(repoRoot)
    return { success: true, operation: 'stage', message: `已暂存 ${requested.length} 个文件`, branch: state.branch }
  })
}

/**
 * 取消暂存（真 git index）：paths === null 表示全部（`git reset -q`）；显式路径须在当前暂存清单内，
 * 重命名 / 复制条目额外把 oldPath 一并 reset（只 reset 新路径会留下旧路径的暂存删除）。
 * 未出生 HEAD 同样可用（`git reset -q` / `git reset -q -- <path>`），工作区文件保留。
 * @param {string} workspace
 * @param {string} [repoPath]
 * @param {string[] | null} paths
 */
async function unstage(workspace, repoPath, paths) {
  return withWriteLock(workspace, repoPath, 'unstage', async (repoRoot) => {
    let requested
    try {
      requested = normalizeStagePaths(paths, UNSTAGE_PATH_MESSAGES)
    } catch (error) {
      return operationError('unstage', error.message)
    }
    const pending = await pendingOperationError(repoRoot)
    if (pending) return operationError('unstage', pending)
    const staged = await collectStagedFiles(repoRoot)
    if (requested == null) {
      if (staged.size === 0) return operationError('unstage', '没有可取消暂存的更改')
      const reset = await runGit(repoRoot, ['reset', '-q'])
      if (reset.exitCode !== 0) return operationError('unstage', describeGitFailure(reset, '取消暂存失败'))
      const state = await getRemoteState(repoRoot)
      return { success: true, operation: 'unstage', message: '已取消暂存全部更改', branch: state.branch }
    }
    const missing = requested.find((item) => !staged.has(item))
    if (missing) return operationError('unstage', `「${missing}」不在当前暂存更改中，请刷新后重试`)
    const resetPaths = new Set()
    for (const item of requested) {
      resetPaths.add(item)
      const entry = staged.get(item)
      if (entry && entry.changeType === 'RENAMED' && entry.oldPath) resetPaths.add(entry.oldPath)
    }
    for (const batch of chunk([...resetPaths], PATH_BATCH_SIZE)) {
      const reset = await runGit(repoRoot, ['reset', '-q', '--', ...batch], LITERAL_PATHSPECS)
      if (reset.exitCode !== 0) return operationError('unstage', describeGitFailure(reset, '取消暂存失败'))
    }
    const state = await getRemoteState(repoRoot)
    return { success: true, operation: 'unstage', message: `已取消暂存 ${requested.length} 个文件`, branch: state.branch }
  })
}

module.exports = {
  MAX_COMMIT_DIFF_BYTES,
  buildCommitInput,
  commit,
  discard,
  discardDigest,
  normalizeDiscardPaths,
  fairlyTruncateDiffs,
  fetch,
  getRemoteState,
  isSensitivePath,
  pull,
  push,
  resolveSwitchTarget,
  stage,
  stashOp,
  switchBranch,
  unstage,
  validateCommitMessage,
}
