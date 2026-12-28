'use strict'

/**
 * LOCAL 会话文件管理写操作设备端实现（技术方案 2026-12-28 §4.2.1）。
 * 纯 CJS、不 require('electron')：IPC 入口薄封装 + 本模块可单测。
 * 语义 / 文案 / 错误码对齐 backend-ts workspace-write.service.ts（单一事实来源）；
 * 与 agent-cli/src/local/file-ops.ts 同构（两端不共享代码，以同一组单测向量锚定）。
 *
 * 安全边界：只接受工作区相对路径（workspace 内且经 realpath 归一，父级 symlink 逃逸拒绝），
 * 不触碰 resolveWorkspacePath / requestToolApproval / currentWorkspace。
 */

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const http = require('node:http')
const https = require('node:https')
const { randomUUID } = require('node:crypto')
const { pipeline } = require('node:stream/promises')

const MAX_WRITE_CONTENT_BYTES = 10 * 1024 * 1024
const MAX_COPY_ENTRIES = 10_000
const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024
/** 测试可下调（与 backend copyLimits 同口径）。 */
const copyLimits = { entries: MAX_COPY_ENTRIES, bytes: MAX_COPY_BYTES }

class OpError extends Error {
  constructor(message, code = 2001) {
    super(message)
    this.code = code
  }
}

function fail(message, code = 2001) {
  throw new OpError(message, code)
}

/** 系统 fs 错误收敛为中文文案，不把英文 errno / 设备绝对路径漏给前端。 */
function describeFsError(e) {
  const code = e && typeof e === 'object' && typeof e.code === 'string' ? e.code : ''
  switch (code) {
    case 'EACCES':
    case 'EPERM': return '没有权限'
    case 'ENOSPC': return '磁盘空间不足'
    case 'ENAMETOOLONG': return '名称过长'
    case 'ENOTDIR': return '父路径不是目录'
    case 'EISDIR': return '目标是一个目录'
    case 'EBUSY': return '文件正被占用'
    case 'ENOENT': return '路径不存在'
    default: return '操作失败'
  }
}

function escapesRoot(rel) {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
}

function ok(data) {
  return { ok: true, data }
}

function parseRelativePath(rel) {
  if (typeof rel !== 'string' || rel.length === 0) fail('缺少文件路径', 2001)
  if (rel.length > 512) fail('文件路径不合法', 2001)
  if (rel.includes('\\') || rel.includes('\0')) fail('文件路径不合法', 2001)
  if (rel.startsWith('/') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) fail('文件路径不合法', 2001)
  if (rel === '.') return []
  const segments = rel.split('/')
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..' || seg.includes(':'))) {
    fail('文件路径不合法', 2001)
  }
  return segments
}

function joinRel(baseRel, childRel) {
  return !baseRel || baseRel === '.' ? childRel : `${baseRel}/${childRel}`
}

function posixDirname(rel) {
  const index = rel.lastIndexOf('/')
  return index < 0 ? '.' : rel.slice(0, index)
}

function isWithinParent(parent, child) {
  const rel = path.relative(parent, child)
  return rel === '' || !escapesRoot(rel)
}

/** realpath 口径：对已存在的最深祖先 realpath 后拼回缺失尾段（镜像 backend realJoined）。 */
function realJoined(abs, keepLeafSymlink) {
  const missing = []
  let current = abs
  if (keepLeafSymlink) {
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) {
        missing.push(path.basename(abs))
        current = path.dirname(abs)
      }
    } catch { /* 叶子还不存在 */ }
  }
  for (;;) {
    let exists = false
    try {
      fs.lstatSync(current)
      exists = true
    } catch {
      exists = false
    }
    if (exists) break
    const parent = path.dirname(current)
    if (parent === current) break
    missing.push(path.basename(current))
    current = parent
  }
  let real = current
  try {
    real = fs.realpathSync(current)
  } catch {
    real = current
  }
  return missing.reverse().reduce((p, seg) => path.join(p, seg), real)
}

function canonicalPath(abs) {
  return realJoined(abs, true)
}

function resolveTarget(workspace, rel, opts = {}) {
  if (typeof workspace !== 'string' || workspace.trim() === '') fail('缺少工作区路径', 2001)
  const segments = parseRelativePath(rel)
  const root = path.resolve(workspace)
  let rootReal
  try {
    rootReal = fs.realpathSync(root)
  } catch {
    fail('工作区路径不存在', 2001)
  }
  const abs = path.resolve(root, ...segments)
  const lexical = path.relative(root, abs)
  if (escapesRoot(lexical)) fail('路径访问被拒绝', 1002)
  const real = realJoined(abs, opts.keepLeafSymlink === true)
  if (!isWithinParent(rootReal, real)) fail('路径访问被拒绝', 1002)
  return { abs, rel: segments.length === 0 ? '.' : segments.join('/'), real, rootReal }
}

async function statExactAt(parent, name) {
  if (name == null) {
    try {
      const lst = await fsp.lstat(parent)
      return { isDirectory: lst.isDirectory(), isSymbolicLink: lst.isSymbolicLink() }
    } catch {
      return null
    }
  }
  let names
  try {
    names = await fsp.readdir(parent)
  } catch {
    return null
  }
  if (!names.includes(name)) return null
  try {
    const lst = await fsp.lstat(path.join(parent, name))
    return { isDirectory: lst.isDirectory(), isSymbolicLink: lst.isSymbolicLink() }
  } catch {
    return null
  }
}

async function statExact(target) {
  return statExactAt(path.dirname(target.abs), path.basename(target.abs))
}

function assertNotRoot(target) {
  if (target.rel === '.' || target.real === target.rootReal) fail('不能操作工作区根目录', 2001)
}

function assertNewName(name) {
  if (typeof name !== 'string' || name.length === 0 || name !== name.trim()) fail('名称不合法', 2001)
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')
    || name.includes(':') || name.includes('\0')) fail('名称不合法', 2001)
  if (Buffer.byteLength(name, 'utf8') > 255) fail('名称过长', 2001)
}

async function requireExisting(target) {
  const stat = await statExact(target)
  if (!stat) fail('路径不存在', 2001)
  return stat
}

async function assertAbsent(target, op) {
  const stat = await statExact(target)
  if (!stat) return
  if (stat.isSymbolicLink) fail('目标是符号链接', 2001)
  fail(op === 'mkdir' ? '目录已存在' : '目标已存在', 3045)
}

async function assertCanCreateFile(target, overwrite) {
  const parentStat = await statExactAt(path.dirname(target.abs), null)
  if (parentStat && !parentStat.isDirectory) fail('父路径不是目录', 2001)
  const stat = await statExact(target)
  if (!stat) return
  if (stat.isSymbolicLink) fail('目标是符号链接', 2001)
  if (stat.isDirectory) fail('不能用文件覆盖目录', 2001)
  if (!overwrite) fail('目标已存在', 3045)
}

async function assertCopyTarget(target, sourceIsDirectory, overwrite) {
  const stat = await statExact(target)
  if (!stat) return
  if (stat.isSymbolicLink) fail('目标是符号链接', 2001)
  if (stat.isDirectory !== sourceIsDirectory) {
    fail(sourceIsDirectory ? '不能用目录覆盖文件' : '不能用文件覆盖目录', 2001)
  }
  if (sourceIsDirectory || !overwrite) fail('目标已存在', 3045)
}

async function assertParentDirectory(destAbs) {
  const parent = path.dirname(destAbs)
  const stat = await statExactAt(parent, null)
  if (stat && stat.isDirectory) return
  if (stat && stat.isSymbolicLink) {
    try {
      if (fs.lstatSync(fs.realpathSync(parent)).isDirectory()) return
    } catch { /* 断掉的符号链接不能当目录用 */ }
  }
  fail('目标目录不存在', 2001)
}

async function writeBytesAtomic(abs, bytes) {
  const dir = path.dirname(abs)
  await fsp.mkdir(dir, { recursive: true })
  const tmp = path.join(dir, `.mao-write-${randomUUID()}`)
  try {
    await fsp.writeFile(tmp, bytes)
    await fsp.rename(tmp, abs)
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined)
    throw e
  }
}

async function doMkdir(workspace, params) {
  const target = resolveTarget(workspace, params.path)
  await assertAbsent(target, 'mkdir')
  await fsp.mkdir(target.abs, { recursive: true })
  return { path: target.rel }
}

async function doWrite(workspace, params) {
  const text = params.content == null ? '' : params.content
  if (typeof text !== 'string') fail('文件内容不合法', 2001)
  if (text.includes('\0')) fail('文件内容不能包含空字节', 2001)
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_CONTENT_BYTES) fail('文件内容超过 10MB', 2001)
  const overwrite = params.overwrite === true
  const target = resolveTarget(workspace, params.path)
  await assertCanCreateFile(target, overwrite)
  await writeBytesAtomic(target.abs, Buffer.from(text, 'utf8'))
  return { path: target.rel }
}

async function doRename(workspace, params) {
  assertNewName(params.newName)
  const source = resolveTarget(workspace, params.path, { keepLeafSymlink: true })
  assertNotRoot(source)
  const destRel = joinRel(posixDirname(source.rel), params.newName)
  const dest = resolveTarget(workspace, destRel)
  await requireExisting(source)
  if (source.rel !== dest.rel) await assertAbsent(dest, 'rename')
  await assertParentDirectory(dest.abs)
  if (source.abs !== dest.abs) await fsp.rename(source.abs, dest.abs)
  return { path: dest.rel }
}

async function place(workspace, from, to, op) {
  const source = resolveTarget(workspace, from, { keepLeafSymlink: true })
  assertNotRoot(source)
  const sourceStat = await requireExisting(source)
  let dest = resolveTarget(workspace, to)
  const destStat = await statExact(dest)
  if (destStat && destStat.isSymbolicLink) fail('目标是符号链接', 2001)
  if (destStat && destStat.isDirectory) {
    dest = resolveTarget(workspace, joinRel(dest.rel, path.basename(source.abs)))
  }
  const sourceKey = canonicalPath(source.abs)
  const destKey = canonicalPath(dest.abs)
  if (source.rel === dest.rel || sourceKey === destKey) {
    fail(op === 'move' ? '不能移动到自身' : '不能复制到自身', 2001)
  }
  const sourceIsDirectory = sourceStat.isDirectory && !sourceStat.isSymbolicLink
  if (sourceIsDirectory && (isWithinParent(source.abs, dest.abs) || isWithinParent(sourceKey, destKey))) {
    fail(op === 'move' ? '不能移进自己' : '不能复制到自身内部', 2001)
  }
  const parentStat = await statExactAt(path.dirname(dest.abs), null)
  if (parentStat && !parentStat.isDirectory && !parentStat.isSymbolicLink) {
    fail('目标父路径不是目录', 2001)
  }
  return { source, dest, sourceIsDirectory }
}

async function doMove(workspace, params) {
  const placed = await place(workspace, params.from, params.to, 'move')
  await assertAbsent(placed.dest, 'move')
  await assertParentDirectory(placed.dest.abs)
  await fsp.rename(placed.source.abs, placed.dest.abs)
  return { path: placed.dest.rel }
}

async function measureTree(root) {
  let entries = 0
  let bytes = 0
  async function walk(p) {
    const lst = await fsp.lstat(p)
    entries += 1
    if (lst.isSymbolicLink()) {
      bytes += lst.size
      return
    }
    if (lst.isDirectory()) {
      const names = await fsp.readdir(p)
      for (const name of names) await walk(path.join(p, name))
      return
    }
    bytes += lst.size
  }
  await walk(root)
  return { entries, bytes }
}

async function copyTree(from, to, sourceIsDirectory, overwrite) {
  const measured = await measureTree(from)
  if (measured.entries > copyLimits.entries || measured.bytes > copyLimits.bytes) {
    fail('复制内容过大，请改走下载-上传', 2001)
  }
  if (!sourceIsDirectory) {
    const lst = await fsp.lstat(from)
    if (lst.isSymbolicLink()) {
      if (overwrite) await fsp.rm(to, { force: true }).catch(() => undefined)
      await fsp.symlink(await fsp.readlink(from), to)
      return
    }
    // 单文件覆盖走 tmp+rename：失败只清 tmp，绝不删除已存在的目标文件（B2）
    const dir = path.dirname(to)
    const tmp = path.join(dir, `.mao-write-${randomUUID()}`)
    try {
      await fsp.cp(from, tmp, { force: false })
      await fsp.rename(tmp, to)
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined)
      throw e
    }
    return
  }
  // 目录目标在 assertCopyTarget 已保证不存在，失败时清掉半成品目标目录
  try {
    await fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, force: overwrite })
  } catch (e) {
    await fsp.rm(to, { recursive: true, force: true }).catch(() => undefined)
    throw e
  }
}

async function doCopy(workspace, params) {
  const overwrite = params.overwrite === true
  const placed = await place(workspace, params.from, params.to, 'copy')
  await assertCopyTarget(placed.dest, placed.sourceIsDirectory, overwrite)
  await assertParentDirectory(placed.dest.abs)
  await copyTree(placed.source.abs, placed.dest.abs, placed.sourceIsDirectory, overwrite)
  return { path: placed.dest.rel }
}

async function doDelete(workspace, params) {
  const target = resolveTarget(workspace, params.path, { keepLeafSymlink: true })
  assertNotRoot(target)
  const stat = await requireExisting(target)
  if (stat.isSymbolicLink || !stat.isDirectory) {
    await fsp.rm(target.abs, { recursive: false, force: false })
  } else {
    await fsp.rm(target.abs, { recursive: true, force: false })
  }
  return { path: target.rel }
}

function resolveUploadUrl(rawUrl, apiBase) {
  try {
    if (/^https?:\/\//i.test(rawUrl)) return new URL(rawUrl)
    if (typeof apiBase === 'string' && apiBase.length > 0) return new URL(rawUrl, apiBase)
    return new URL(rawUrl)
  } catch {
    fail('上传地址不合法', 2001)
  }
}

function downloadToFile(rawUrl, destPath, expectedSize, apiBase) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = resolveUploadUrl(rawUrl, apiBase)
    } catch (e) {
      reject(e)
      return
    }
    const client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null
    if (client == null) {
      reject(new OpError('上传地址不合法', 2001))
      return
    }
    let settled = false
    const done = (fn, arg) => {
      if (settled) return
      settled = true
      fn(arg)
    }
    const req = client.get(parsed, (res) => {
      void (async () => {
        try {
          if (res.statusCode !== 200) {
            res.destroy()
            throw new OpError('上传凭据无效或已过期', 2001)
          }
          await pipeline(res, fs.createWriteStream(destPath))
          const stat = await fsp.stat(destPath)
          if (expectedSize != null && stat.size !== expectedSize) throw new OpError('上传内容不完整', 2001)
          done(resolve)
        } catch (e) {
          done(reject, e)
        }
      })()
    })
    req.setTimeout(120_000, () => req.destroy(new OpError('上传超时', 2001)))
    req.on('error', (e) => done(reject, e instanceof OpError ? e : new OpError('上传失败', 2001)))
  })
}

async function doUpload(workspace, params, options) {
  const dirInput = params.dir == null || params.dir === '' ? '.' : params.dir
  const files = Array.isArray(params.files) ? params.files : []
  if (files.length === 0) fail('缺少必要参数', 2001)
  const overwrite = params.overwrite === true
  const dirTarget = resolveTarget(workspace, dirInput)
  const dirStat = await statExact(dirTarget)
  if (dirStat && dirStat.isSymbolicLink) fail('不能上传到符号链接', 2001)
  if (dirStat && !dirStat.isDirectory) fail('上传目标不是目录', 2001)
  const planned = files.map((file) => {
    if (file == null || typeof file !== 'object') fail('文件路径不合法', 2001)
    const segments = parseRelativePath(file.relativePath)
    if (segments.length === 0) fail('文件路径不合法', 2001)
    const rel = joinRel(dirTarget.rel, segments.join('/'))
    const target = resolveTarget(workspace, rel)
    if (typeof file.url !== 'string' || file.url.length === 0) fail('上传地址不合法', 2001)
    const size = typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0 ? file.size : null
    return { target, url: file.url, size }
  })
  const canonicals = planned.map((item) => canonicalPath(item.target.abs))
  if (!overwrite) {
    const seen = new Set()
    for (const key of canonicals) {
      if (seen.has(key)) fail('目标已存在', 3045)
      seen.add(key)
    }
  }
  for (let i = 0; i < canonicals.length; i += 1) {
    for (let j = i + 1; j < canonicals.length; j += 1) {
      const left = canonicals[i]
      const right = canonicals[j]
      if (left !== right && (right.startsWith(left + path.sep) || left.startsWith(right + path.sep))) {
        fail('上传路径互相冲突', 2001)
      }
    }
  }
  for (const item of planned) {
    await assertCanCreateFile(item.target, overwrite)
  }
  if (!dirStat) await fsp.mkdir(dirTarget.abs, { recursive: true })
  for (const item of planned) {
    const dir = path.dirname(item.target.abs)
    await fsp.mkdir(dir, { recursive: true })
    const tmp = path.join(dir, `.${path.basename(item.target.abs)}.mao-upload-${randomUUID()}`)
    try {
      await downloadToFile(item.url, tmp, item.size, options && options.apiBase)
      await fsp.rename(tmp, item.target.abs)
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined)
      throw e
    }
  }
  return { path: dirTarget.rel }
}

/**
 * 执行一次设备端文件管理写操作。永不抛错（失败收敛为 { ok:false, error, code }）。
 * @param {string} workspace
 * @param {string} op
 * @param {Record<string, unknown>} params
 * @param {{ apiBase?: string }} [options]
 * @returns {Promise<{ ok: true, data: { path: string } } | { ok: false, error: string, code: number }>}
 */
async function executeWorkspaceWriteOp(workspace, op, params, options = {}) {
  try {
    const p = params != null && typeof params === 'object' && !Array.isArray(params) ? params : {}
    switch (op) {
      case 'mkdir': return ok(await doMkdir(workspace, p))
      case 'write': return ok(await doWrite(workspace, p))
      case 'rename': return ok(await doRename(workspace, p))
      case 'move': return ok(await doMove(workspace, p))
      case 'delete': return ok(await doDelete(workspace, p))
      case 'copy': return ok(await doCopy(workspace, p))
      case 'upload': return ok(await doUpload(workspace, p, options))
      default: fail(`不支持的文件操作类型: ${String(op)}`, 2001)
    }
  } catch (e) {
    if (e instanceof OpError) return { ok: false, error: e.message, code: e.code }
    return { ok: false, error: describeFsError(e), code: 2001 }
  }
}

module.exports = { executeWorkspaceWriteOp, copyLimits }
