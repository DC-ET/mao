'use strict'

// LOCAL 文件管理写操作设备端实现（localWorkspaceWrite.cjs，技术方案 2026-12-28 §4.2.1 / §4.5-7）。
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const { executeWorkspaceWriteOp, copyLimits } = require('./localWorkspaceWrite.cjs')

function makeWorkspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mao-ws-write-'))
  const workspace = path.join(root, 'ws')
  fs.mkdirSync(workspace, { recursive: true })
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, workspace }
}

async function run(workspace, op, params, options) {
  return executeWorkspaceWriteOp(workspace, op, params, options)
}

function expectFail(result, code, message) {
  assert.strictEqual(result.ok, false)
  assert.strictEqual(result.code, code)
  if (message instanceof RegExp) assert.match(result.error, message)
  else if (message != null) assert.strictEqual(result.error, message)
}

test('mkdir：新建与自动补父级；已存在 3045；目标 symlink 2001', async (t) => {
  const { workspace } = makeWorkspace(t)
  const ok = await run(workspace, 'mkdir', { path: 'a/b' })
  assert.deepStrictEqual(ok, { ok: true, data: { path: 'a/b' } })
  assert.ok(fs.statSync(path.join(workspace, 'a/b')).isDirectory())
  expectFail(await run(workspace, 'mkdir', { path: 'a/b' }), 3045, '目录已存在')
  fs.symlinkSync(path.join(workspace, 'a'), path.join(workspace, 'link'))
  expectFail(await run(workspace, 'mkdir', { path: 'link' }), 2001, '目标是符号链接')
})

test('write：新建 / overwrite / 内容校验 / 类型互斥 / 原子写无临时文件残留', async (t) => {
  const { workspace } = makeWorkspace(t)
  const created = await run(workspace, 'write', { path: 'd/a.txt', content: 'hello' })
  assert.deepStrictEqual(created, { ok: true, data: { path: 'd/a.txt' } })
  assert.strictEqual(fs.readFileSync(path.join(workspace, 'd/a.txt'), 'utf8'), 'hello')
  assert.deepStrictEqual(fs.readdirSync(path.join(workspace, 'd')), ['a.txt'])

  expectFail(await run(workspace, 'write', { path: 'd/a.txt', content: 'x' }), 3045, '目标已存在')
  await run(workspace, 'write', { path: 'd/a.txt', content: 'next', overwrite: true })
  assert.strictEqual(fs.readFileSync(path.join(workspace, 'd/a.txt'), 'utf8'), 'next')

  expectFail(await run(workspace, 'write', { path: 'd', content: 'x', overwrite: true }), 2001, '不能用文件覆盖目录')
  expectFail(await run(workspace, 'write', { path: 'd/a.txt/b', content: 'x' }), 2001, '父路径不是目录')
  expectFail(await run(workspace, 'write', { path: 'a.txt', content: { bad: 1 } }), 2001, '文件内容不合法')
  expectFail(await run(workspace, 'write', { path: 'a.txt', content: 'a\0b' }), 2001, '文件内容不能包含空字节')
  expectFail(await run(workspace, 'write', { path: 'a.txt', content: 'x'.repeat(10 * 1024 * 1024 + 1) }), 2001, '文件内容超过 10MB')

  // 目标 symlink（指向工作区内）→ 2001
  fs.symlinkSync(path.join(workspace, 'd/a.txt'), path.join(workspace, 'sym.txt'))
  expectFail(await run(workspace, 'write', { path: 'sym.txt', content: 'x', overwrite: true }), 2001, '目标是符号链接')
})

test('rename：同目录改名、只改大小写、newName 校验（拒 \\ 与 :）、根保护、目标已存在 3045', async (t) => {
  const { workspace } = makeWorkspace(t)
  fs.mkdirSync(path.join(workspace, 'dir'))
  fs.writeFileSync(path.join(workspace, 'dir/a.txt'), 'a')
  fs.writeFileSync(path.join(workspace, 'dir/b.txt'), 'b')

  assert.deepStrictEqual(await run(workspace, 'rename', { path: 'dir/a.txt', newName: 'c.txt' }), { ok: true, data: { path: 'dir/c.txt' } })
  assert.strictEqual(fs.readFileSync(path.join(workspace, 'dir/c.txt'), 'utf8'), 'a')
  // 只改大小写：readdir 精确比对不把 c.txt → C.txt 误判为已存在
  const caseRename = await run(workspace, 'rename', { path: 'dir/c.txt', newName: 'C.txt' })
  assert.strictEqual(caseRename.ok, true)

  expectFail(await run(workspace, 'rename', { path: 'dir/b.txt', newName: 'C.txt' }), 3045, '目标已存在')
  expectFail(await run(workspace, 'rename', { path: 'dir/b.txt', newName: 'x/y' }), 2001, '名称不合法')
  expectFail(await run(workspace, 'rename', { path: 'dir/b.txt', newName: '..\\x' }), 2001, '名称不合法')
  expectFail(await run(workspace, 'rename', { path: 'dir/b.txt', newName: 'a:b' }), 2001, '名称不合法')
  expectFail(await run(workspace, 'rename', { path: '.', newName: 'x' }), 2001, '不能操作工作区根目录')
  expectFail(await run(workspace, 'rename', { path: 'nope.txt', newName: 'x.txt' }), 2001, '路径不存在')
})

test('move：移入已存在目录 / 目标存在 3045 / 自身与子目录保护 / 根保护', async (t) => {
  const { workspace } = makeWorkspace(t)
  fs.mkdirSync(path.join(workspace, 'dest'))
  fs.mkdirSync(path.join(workspace, 'src/sub'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'src/a.txt'), 'a')

  assert.deepStrictEqual(await run(workspace, 'move', { from: 'src/a.txt', to: 'dest' }), { ok: true, data: { path: 'dest/a.txt' } })
  assert.ok(fs.existsSync(path.join(workspace, 'dest/a.txt')))

  expectFail(await run(workspace, 'move', { from: 'dest/a.txt', to: 'dest' }), 2001, '不能移动到自身')
  expectFail(await run(workspace, 'move', { from: 'src', to: 'src/sub' }), 2001, '不能移进自己')
  expectFail(await run(workspace, 'move', { from: '.', to: 'dest' }), 2001, '不能操作工作区根目录')

  fs.writeFileSync(path.join(workspace, 'dest/b.txt'), 'b')
  fs.writeFileSync(path.join(workspace, 'b.txt'), 'new')
  expectFail(await run(workspace, 'move', { from: 'b.txt', to: 'dest/b.txt' }), 3045, '目标已存在')
  expectFail(await run(workspace, 'move', { from: 'b.txt', to: 'missing/b.txt' }), 2001, '目标目录不存在')
})

test('delete：文件 / 目录递归 / symlink 只删链接 / 根保护', async (t) => {
  const { root, workspace } = makeWorkspace(t)
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep')
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a')
  fs.mkdirSync(path.join(workspace, 'sub/deep'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'sub/deep/x.txt'), 'x')
  fs.symlinkSync(outside, path.join(workspace, 'outlink'))

  assert.deepStrictEqual(await run(workspace, 'delete', { path: 'a.txt' }), { ok: true, data: { path: 'a.txt' } })
  await run(workspace, 'delete', { path: 'sub' })
  assert.strictEqual(fs.existsSync(path.join(workspace, 'sub')), false)

  // symlink 只删链接本身，不碰目标目录
  const deleted = await run(workspace, 'delete', { path: 'outlink' })
  assert.strictEqual(deleted.ok, true)
  assert.strictEqual(fs.existsSync(path.join(workspace, 'outlink')), false)
  assert.strictEqual(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep')

  expectFail(await run(workspace, 'delete', { path: '.' }), 2001, '不能操作工作区根目录')
  expectFail(await run(workspace, 'delete', { path: 'missing' }), 2001, '路径不存在')
})

test('copy：文件覆盖语义 / 目录递归含 symlink 原样 / 自身与内部保护 / 上限 / 失败清理', async (t) => {
  const { workspace } = makeWorkspace(t)
  fs.mkdirSync(path.join(workspace, 'src/sub'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'src/a.txt'), 'a')
  fs.writeFileSync(path.join(workspace, 'src/sub/b.txt'), 'b')
  fs.symlinkSync('a.txt', path.join(workspace, 'src/link'))

  assert.deepStrictEqual(await run(workspace, 'copy', { from: 'src/a.txt', to: 'a-copy.txt' }), { ok: true, data: { path: 'a-copy.txt' } })
  expectFail(await run(workspace, 'copy', { from: 'src/a.txt', to: 'a-copy.txt' }), 3045, '目标已存在')
  await run(workspace, 'copy', { from: 'src/a.txt', to: 'a-copy.txt', overwrite: true })

  const dirCopy = await run(workspace, 'copy', { from: 'src', to: 'src-copy' })
  assert.deepStrictEqual(dirCopy, { ok: true, data: { path: 'src-copy' } })
  assert.strictEqual(fs.readFileSync(path.join(workspace, 'src-copy/sub/b.txt'), 'utf8'), 'b')
  assert.strictEqual(fs.readlinkSync(path.join(workspace, 'src-copy/link')), 'a.txt')
  // 复制到已存在目录 → 落入保留 basename
  fs.mkdirSync(path.join(workspace, 'dest'))
  assert.deepStrictEqual(await run(workspace, 'copy', { from: 'src/a.txt', to: 'dest' }), { ok: true, data: { path: 'dest/a.txt' } })

  expectFail(await run(workspace, 'copy', { from: 'src', to: 'src/sub' }), 2001, '不能复制到自身内部')
  // to 是已存在目录时落入 basename；目录复制到自身 → dest=src/src → 自身内部
  expectFail(await run(workspace, 'copy', { from: 'src', to: 'src' }), 2001, '不能复制到自身内部')
  fs.writeFileSync(path.join(workspace, 'plain'), 'p')
  expectFail(await run(workspace, 'copy', { from: 'plain', to: 'plain' }), 2001, '不能复制到自身')
  fs.mkdirSync(path.join(workspace, 'file-dir'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'file-dir/x'), 'x')
  expectFail(await run(workspace, 'copy', { from: 'file-dir', to: 'plain', overwrite: true }), 2001, '不能用目录覆盖文件')
  // 文件复制到已存在目录 → 落入目录内保留 basename（与 CLOUD place() 同口径）
  assert.deepStrictEqual(
    await run(workspace, 'copy', { from: 'plain', to: 'file-dir' }),
    { ok: true, data: { path: 'file-dir/plain' } },
  )
  expectFail(await run(workspace, 'copy', { from: 'plain', to: 'missing/plain' }), 2001, '目标目录不存在')

  // 上限（可调 copyLimits）：2 项 / 小字节
  fs.writeFileSync(path.join(workspace, 'big1.txt'), '12345')
  const beforeEntries = copyLimits.entries
  const beforeBytes = copyLimits.bytes
  copyLimits.entries = 1
  try {
    expectFail(await run(workspace, 'copy', { from: 'src', to: 'too-many' }), 2001, '复制内容过大，请改走下载-上传')
  } finally {
    copyLimits.entries = beforeEntries
  }
  copyLimits.bytes = 2
  try {
    expectFail(await run(workspace, 'copy', { from: 'big1.txt', to: 'too-big.txt' }), 2001, '复制内容过大，请改走下载-上传')
  } finally {
    copyLimits.bytes = beforeBytes
  }
})

test('路径校验与 realpath containment：.. / 绝对 / 反斜杠 / 盘符 / 冒号 / NUL / 父级 symlink 逃逸', async (t) => {
  const { root, workspace } = makeWorkspace(t)
  const outside = path.join(root, 'outside')
  fs.mkdirSync(outside)
  fs.symlinkSync(outside, path.join(workspace, 'escape'))

  for (const bad of ['../x', '/etc/passwd', 'a\\b', 'C:/x', 'a//b', 'a/./b', 'a:b', 'a\0b']) {
    expectFail(await run(workspace, 'mkdir', { path: bad }), 2001)
  }
  expectFail(await run(workspace, 'mkdir', { path: null }), 2001, '缺少文件路径')

  // 父级目录 symlink 指向工作区外：词法路径在 workspace 内也会被 realpath containment 拒绝
  expectFail(await run(workspace, 'mkdir', { path: 'escape/newdir' }), 1002, '路径访问被拒绝')
  expectFail(await run(workspace, 'write', { path: 'escape/pwn.txt', content: 'x' }), 1002, '路径访问被拒绝')
  expectFail(await run(workspace, 'delete', { path: 'escape/keep' }), 1002, '路径访问被拒绝')
  // 目标本身 symlink 指向工作区外（父在 workspace 内）：包含性校验拒绝
  fs.writeFileSync(path.join(outside, 'target.txt'), 'outside')
  fs.symlinkSync(path.join(outside, 'target.txt'), path.join(workspace, 'leaf-sym.txt'))
  expectFail(await run(workspace, 'write', { path: 'leaf-sym.txt', content: 'x', overwrite: true }), 1002, '路径访问被拒绝')

  // 工作区不存在
  expectFail(await run(path.join(root, 'missing-ws'), 'mkdir', { path: 'a' }), 2001, '工作区路径不存在')
  // 未知 op
  expectFail(await run(workspace, 'chmod', {}), 2001, /不支持的文件操作类型/)
})

test('upload：HTTP 拉取流式写盘、自动建目录、覆盖 / 重复 / 父子冲突 / 凭据失败 / size 不符', async (t) => {
  const { workspace } = makeWorkspace(t)
  const served = new Map([
    ['/a.txt', Buffer.from('hello')],
    ['/api/v1/files/local-upload-staged', Buffer.from('hello')],
    ['/sub-b.txt', Buffer.from('world!')],
    ['/big', Buffer.from('1234567890')],
  ])
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (!url.searchParams.get('ticket')) {
      res.statusCode = 403
      res.end('denied')
      return
    }
    const body = served.get(url.pathname)
    if (!body) {
      res.statusCode = 404
      res.end()
      return
    }
    res.statusCode = 200
    res.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const base = `http://127.0.0.1:${server.address().port}`

  const ok = await run(workspace, 'upload', {
    dir: 'docs',
    files: [
      { relativePath: 'a.txt', size: 5, url: '/api/v1/files/local-upload-staged?id=u&index=0&ticket=t' },
      { relativePath: 'sub/b.txt', size: 6, url: `${base}/sub-b.txt?ticket=t` },
    ],
  }, { apiBase: base })
  assert.deepStrictEqual(ok, { ok: true, data: { path: 'docs' } })
  assert.strictEqual(fs.readFileSync(path.join(workspace, 'docs/a.txt'), 'utf8'), 'hello')
  assert.strictEqual(fs.readFileSync(path.join(workspace, 'docs/sub/b.txt'), 'utf8'), 'world!')

  // 默认不覆盖已存在目标 → 3045；overwrite=true 覆盖
  const existing = { relativePath: 'a.txt', size: 5, url: `${base}/a.txt?ticket=t` }
  expectFail(await run(workspace, 'upload', { dir: 'docs', files: [existing] }, { apiBase: base }), 3045, '目标已存在')
  await run(workspace, 'upload', { dir: 'docs', files: [existing], overwrite: true }, { apiBase: base })

  // 同批重复目标（!overwrite → 3045）；父子冲突 → 2001
  expectFail(await run(workspace, 'upload', {
    dir: '.',
    files: [
      { relativePath: 'dup.txt', size: 1, url: `${base}/a.txt?ticket=t` },
      { relativePath: 'dup.txt', size: 1, url: `${base}/a.txt?ticket=t` },
    ],
  }, { apiBase: base }), 3045, '目标已存在')
  expectFail(await run(workspace, 'upload', {
    dir: '.',
    files: [
      { relativePath: 'p', size: 1, url: `${base}/a.txt?ticket=t` },
      { relativePath: 'p/q.txt', size: 1, url: `${base}/a.txt?ticket=t` },
    ],
  }, { apiBase: base }), 2001, '上传路径互相冲突')

  // dir 目标不是目录 / symlink
  fs.writeFileSync(path.join(workspace, 'file.txt'), 'f')
  expectFail(await run(workspace, 'upload', { dir: 'file.txt', files: [existing] }, { apiBase: base }), 2001, '上传目标不是目录')
  fs.symlinkSync(path.join(workspace, 'docs'), path.join(workspace, 'dirlink'))
  expectFail(await run(workspace, 'upload', { dir: 'dirlink', files: [existing], overwrite: true }, { apiBase: base }), 2001, '不能上传到符号链接')

  // 凭据失败（403）→ 上传凭据无效或已过期
  expectFail(await run(workspace, 'upload', {
    dir: '.',
    files: [{ relativePath: 'x.txt', size: 5, url: `${base}/a.txt` }],
  }, { apiBase: base }), 2001, '上传凭据无效或已过期')

  // size 不符 → 上传内容不完整，且不留下半成品
  expectFail(await run(workspace, 'upload', {
    dir: '.',
    files: [{ relativePath: 'bad.txt', size: 99, url: `${base}/a.txt?ticket=t` }],
  }, { apiBase: base }), 2001, '上传内容不完整')
  assert.strictEqual(fs.existsSync(path.join(workspace, 'bad.txt')), false)

  // 上传路径非法
  expectFail(await run(workspace, 'upload', {
    dir: '.',
    files: [{ relativePath: '../x.txt', size: 1, url: `${base}/a.txt?ticket=t` }],
  }, { apiBase: base }), 2001, '文件路径不合法')
  expectFail(await run(workspace, 'upload', { dir: '.', files: [] }, { apiBase: base }), 2001, '缺少必要参数')
})

test('copy 覆盖失败：只清临时文件，保留已存在的目标文件', async (t) => {
  const { workspace } = makeWorkspace(t)
  fs.writeFileSync(path.join(workspace, 'src.txt'), 'new-content')
  fs.writeFileSync(path.join(workspace, 'dst.txt'), 'old-content')
  const originalRename = fsp.rename
  fsp.rename = async (from, to) => {
    if (to === path.join(workspace, 'dst.txt')) {
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
    }
    return originalRename(from, to)
  }
  try {
    const result = await run(workspace, 'copy', { from: 'src.txt', to: 'dst.txt', overwrite: true })
    expectFail(result, 2001, '磁盘空间不足')
    assert.strictEqual(fs.readFileSync(path.join(workspace, 'dst.txt'), 'utf8'), 'old-content')
    assert.deepStrictEqual(fs.readdirSync(workspace).sort(), ['dst.txt', 'src.txt'])
  } finally {
    fsp.rename = originalRename
  }
})

test('路径边界：..foo 合法名称不误判越界；newName 超 255 字节拒绝；fs 错误收敛中文文案', async (t) => {
  const { workspace } = makeWorkspace(t)
  assert.deepStrictEqual(await run(workspace, 'mkdir', { path: '..env.d' }), { ok: true, data: { path: '..env.d' } })
  const written = await run(workspace, 'write', { path: '..env.d/k', content: 'v' })
  assert.strictEqual(written.ok, true)
  assert.ok(fs.existsSync(path.join(workspace, '..env.d/k')))

  fs.writeFileSync(path.join(workspace, 'f.txt'), 'x')
  expectFail(await run(workspace, 'rename', { path: 'f.txt', newName: 'a'.repeat(256) }), 2001, '名称过长')
  expectFail(await run(workspace, 'rename', { path: 'f.txt', newName: '中'.repeat(86) }), 2001, '名称过长')

  // 底层 fs 抛英文 errno（如 EACCES）时不泄露原始信息
  const originalMkdir = fsp.mkdir
  fsp.mkdir = async () => { throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' }) }
  try {
    expectFail(await run(workspace, 'mkdir', { path: 'denied' }), 2001, '没有权限')
  } finally {
    fsp.mkdir = originalMkdir
  }
})
