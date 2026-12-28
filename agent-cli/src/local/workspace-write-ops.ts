import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';

/**
 * LOCAL 会话文件管理写操作设备端实现——CLI 版（技术方案 2026-12-28 §4.3）。
 * 与桌面 desktop/electron/localWorkspaceWrite.cjs 同构：语义 / 文案 / 错误码对齐
 * backend-ts workspace-write.service.ts，以同一组单测向量锚定（两端不共享代码）。
 *
 * 信任收窄在 executor 层（resolveWorkspace）；本模块只做相对路径语法校验 + realpath containment。
 */

const MAX_WRITE_CONTENT_BYTES = 10 * 1024 * 1024;
const MAX_COPY_ENTRIES = 10_000;
const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024;
export const copyLimits = { entries: MAX_COPY_ENTRIES, bytes: MAX_COPY_BYTES };

class OpError extends Error {
  code: number;
  constructor(message: string, code = 2001) {
    super(message);
    this.code = code;
  }
}

function fail(message: string, code = 2001): never {
  throw new OpError(message, code);
}

/** 系统 fs 错误收敛为中文文案，不把英文 errno / 设备绝对路径漏给前端。 */
function describeFsError(e: unknown): string {
  const code = e && typeof e === 'object' && typeof (e as NodeJS.ErrnoException).code === 'string'
    ? (e as NodeJS.ErrnoException).code
    : '';
  switch (code) {
    case 'EACCES':
    case 'EPERM': return '没有权限';
    case 'ENOSPC': return '磁盘空间不足';
    case 'ENAMETOOLONG': return '名称过长';
    case 'ENOTDIR': return '父路径不是目录';
    case 'EISDIR': return '目标是一个目录';
    case 'EBUSY': return '文件正被占用';
    case 'ENOENT': return '路径不存在';
    default: return '操作失败';
  }
}

function escapesRoot(rel: string): boolean {
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

function parseRelativePath(rel: unknown): string[] {
  if (typeof rel !== 'string' || rel.length === 0) fail('缺少文件路径', 2001);
  if (rel.length > 512) fail('文件路径不合法', 2001);
  if (rel.includes('\\') || rel.includes('\0')) fail('文件路径不合法', 2001);
  if (rel.startsWith('/') || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) fail('文件路径不合法', 2001);
  if (rel === '.') return [];
  const segments = rel.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..' || seg.includes(':'))) {
    fail('文件路径不合法', 2001);
  }
  return segments;
}

function joinRel(baseRel: string, childRel: string): string {
  return !baseRel || baseRel === '.' ? childRel : `${baseRel}/${childRel}`;
}

function posixDirname(rel: string): string {
  const index = rel.lastIndexOf('/');
  return index < 0 ? '.' : rel.slice(0, index);
}

function isWithinParent(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || !escapesRoot(rel);
}

function realJoined(abs: string, keepLeafSymlink: boolean): string {
  const missing: string[] = [];
  let current = abs;
  if (keepLeafSymlink) {
    try {
      if (fs.lstatSync(abs).isSymbolicLink()) {
        missing.push(path.basename(abs));
        current = path.dirname(abs);
      }
    } catch { /* 叶子还不存在 */ }
  }
  for (;;) {
    let exists = false;
    try {
      fs.lstatSync(current);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.push(path.basename(current));
    current = parent;
  }
  let real = current;
  try {
    real = fs.realpathSync(current);
  } catch {
    real = current;
  }
  return missing.reverse().reduce((p, seg) => path.join(p, seg), real);
}

function canonicalPath(abs: string): string {
  return realJoined(abs, true);
}

interface Target {
  abs: string;
  rel: string;
  real: string;
  rootReal: string;
}

function resolveTarget(workspace: string, rel: unknown, opts: { keepLeafSymlink?: boolean } = {}): Target {
  if (typeof workspace !== 'string' || workspace.trim() === '') fail('缺少工作区路径', 2001);
  const segments = parseRelativePath(rel);
  const root = path.resolve(workspace);
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    fail('工作区路径不存在', 2001);
  }
  const abs = path.resolve(root, ...segments);
  const lexical = path.relative(root, abs);
  if (escapesRoot(lexical)) fail('路径访问被拒绝', 1002);
  const real = realJoined(abs, opts.keepLeafSymlink === true);
  if (!isWithinParent(rootReal, real)) fail('路径访问被拒绝', 1002);
  return { abs, rel: segments.length === 0 ? '.' : segments.join('/'), real, rootReal };
}

interface EntryStat {
  isDirectory: boolean;
  isSymbolicLink: boolean;
}

async function statExactAt(parent: string, name: string | null): Promise<EntryStat | null> {
  if (name == null) {
    try {
      const lst = await fsp.lstat(parent);
      return { isDirectory: lst.isDirectory(), isSymbolicLink: lst.isSymbolicLink() };
    } catch {
      return null;
    }
  }
  let names: string[];
  try {
    names = await fsp.readdir(parent);
  } catch {
    return null;
  }
  if (!names.includes(name)) return null;
  try {
    const lst = await fsp.lstat(path.join(parent, name));
    return { isDirectory: lst.isDirectory(), isSymbolicLink: lst.isSymbolicLink() };
  } catch {
    return null;
  }
}

async function statExact(target: Target): Promise<EntryStat | null> {
  return statExactAt(path.dirname(target.abs), path.basename(target.abs));
}

function assertNotRoot(target: Target): void {
  if (target.rel === '.' || target.real === target.rootReal) fail('不能操作工作区根目录', 2001);
}

function assertNewName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || name.length === 0 || name !== name.trim()) fail('名称不合法', 2001);
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')
    || name.includes(':') || name.includes('\0')) fail('名称不合法', 2001);
  if (Buffer.byteLength(name, 'utf8') > 255) fail('名称过长', 2001);
}

async function requireExisting(target: Target): Promise<EntryStat> {
  const stat = await statExact(target);
  if (!stat) fail('路径不存在', 2001);
  return stat;
}

async function assertAbsent(target: Target, op: 'mkdir' | 'rename' | 'move'): Promise<void> {
  const stat = await statExact(target);
  if (!stat) return;
  if (stat.isSymbolicLink) fail('目标是符号链接', 2001);
  fail(op === 'mkdir' ? '目录已存在' : '目标已存在', 3045);
}

async function assertCanCreateFile(target: Target, overwrite: boolean): Promise<void> {
  const parentStat = await statExactAt(path.dirname(target.abs), null);
  if (parentStat && !parentStat.isDirectory) fail('父路径不是目录', 2001);
  const stat = await statExact(target);
  if (!stat) return;
  if (stat.isSymbolicLink) fail('目标是符号链接', 2001);
  if (stat.isDirectory) fail('不能用文件覆盖目录', 2001);
  if (!overwrite) fail('目标已存在', 3045);
}

async function assertCopyTarget(target: Target, sourceIsDirectory: boolean, overwrite: boolean): Promise<void> {
  const stat = await statExact(target);
  if (!stat) return;
  if (stat.isSymbolicLink) fail('目标是符号链接', 2001);
  if (stat.isDirectory !== sourceIsDirectory) {
    fail(sourceIsDirectory ? '不能用目录覆盖文件' : '不能用文件覆盖目录', 2001);
  }
  if (sourceIsDirectory || !overwrite) fail('目标已存在', 3045);
}

async function assertParentDirectory(destAbs: string): Promise<void> {
  const parent = path.dirname(destAbs);
  const stat = await statExactAt(parent, null);
  if (stat && stat.isDirectory) return;
  if (stat && stat.isSymbolicLink) {
    try {
      if (fs.lstatSync(fs.realpathSync(parent)).isDirectory()) return;
    } catch { /* 断掉的符号链接不能当目录用 */ }
  }
  fail('目标目录不存在', 2001);
}

async function writeBytesAtomic(abs: string, bytes: Buffer): Promise<void> {
  const dir = path.dirname(abs);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.mao-write-${randomUUID()}`);
  try {
    await fsp.writeFile(tmp, bytes);
    await fsp.rename(tmp, abs);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw e;
  }
}

async function doMkdir(workspace: string, params: Record<string, any>): Promise<{ path: string }> {
  const target = resolveTarget(workspace, params.path);
  await assertAbsent(target, 'mkdir');
  await fsp.mkdir(target.abs, { recursive: true });
  return { path: target.rel };
}

async function doWrite(workspace: string, params: Record<string, any>): Promise<{ path: string }> {
  const text = params.content == null ? '' : params.content;
  if (typeof text !== 'string') fail('文件内容不合法', 2001);
  if (text.includes('\0')) fail('文件内容不能包含空字节', 2001);
  if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_CONTENT_BYTES) fail('文件内容超过 10MB', 2001);
  const overwrite = params.overwrite === true;
  const target = resolveTarget(workspace, params.path);
  await assertCanCreateFile(target, overwrite);
  await writeBytesAtomic(target.abs, Buffer.from(text, 'utf8'));
  return { path: target.rel };
}

async function doRename(workspace: string, params: Record<string, any>): Promise<{ path: string }> {
  assertNewName(params.newName);
  const source = resolveTarget(workspace, params.path, { keepLeafSymlink: true });
  assertNotRoot(source);
  const destRel = joinRel(posixDirname(source.rel), params.newName);
  const dest = resolveTarget(workspace, destRel);
  await requireExisting(source);
  if (source.rel !== dest.rel) await assertAbsent(dest, 'rename');
  await assertParentDirectory(dest.abs);
  if (source.abs !== dest.abs) await fsp.rename(source.abs, dest.abs);
  return { path: dest.rel };
}

async function place(workspace: string, from: unknown, to: unknown, op: 'move' | 'copy'): Promise<{
  source: Target;
  dest: Target;
  sourceIsDirectory: boolean;
}> {
  const source = resolveTarget(workspace, from, { keepLeafSymlink: true });
  assertNotRoot(source);
  const sourceStat = await requireExisting(source);
  let dest = resolveTarget(workspace, to);
  const destStat = await statExact(dest);
  if (destStat && destStat.isSymbolicLink) fail('目标是符号链接', 2001);
  if (destStat && destStat.isDirectory) {
    dest = resolveTarget(workspace, joinRel(dest.rel, path.basename(source.abs)));
  }
  const sourceKey = canonicalPath(source.abs);
  const destKey = canonicalPath(dest.abs);
  if (source.rel === dest.rel || sourceKey === destKey) {
    fail(op === 'move' ? '不能移动到自身' : '不能复制到自身', 2001);
  }
  const sourceIsDirectory = sourceStat.isDirectory && !sourceStat.isSymbolicLink;
  if (sourceIsDirectory && (isWithinParent(source.abs, dest.abs) || isWithinParent(sourceKey, destKey))) {
    fail(op === 'move' ? '不能移进自己' : '不能复制到自身内部', 2001);
  }
  const parentStat = await statExactAt(path.dirname(dest.abs), null);
  if (parentStat && !parentStat.isDirectory && !parentStat.isSymbolicLink) {
    fail('目标父路径不是目录', 2001);
  }
  return { source, dest, sourceIsDirectory };
}

async function doMove(workspace: string, params: Record<string, any>): Promise<{ path: string }> {
  const placed = await place(workspace, params.from, params.to, 'move');
  await assertAbsent(placed.dest, 'move');
  await assertParentDirectory(placed.dest.abs);
  await fsp.rename(placed.source.abs, placed.dest.abs);
  return { path: placed.dest.rel };
}

async function measureTree(root: string): Promise<{ entries: number; bytes: number }> {
  let entries = 0;
  let bytes = 0;
  async function walk(p: string): Promise<void> {
    const lst = await fsp.lstat(p);
    entries += 1;
    if (lst.isSymbolicLink()) {
      bytes += lst.size;
      return;
    }
    if (lst.isDirectory()) {
      const names = await fsp.readdir(p);
      for (const name of names) await walk(path.join(p, name));
      return;
    }
    bytes += lst.size;
  }
  await walk(root);
  return { entries, bytes };
}

async function copyTree(from: string, to: string, sourceIsDirectory: boolean, overwrite: boolean): Promise<void> {
  const measured = await measureTree(from);
  if (measured.entries > copyLimits.entries || measured.bytes > copyLimits.bytes) {
    fail('复制内容过大，请改走下载-上传', 2001);
  }
  if (!sourceIsDirectory) {
    const lst = await fsp.lstat(from);
    if (lst.isSymbolicLink()) {
      if (overwrite) await fsp.rm(to, { force: true }).catch(() => undefined);
      await fsp.symlink(await fsp.readlink(from), to);
      return;
    }
    // 单文件覆盖走 tmp+rename：失败只清 tmp，绝不删除已存在的目标文件（B2）
    const dir = path.dirname(to);
    const tmp = path.join(dir, `.mao-write-${randomUUID()}`);
    try {
      await fsp.cp(from, tmp, { force: false });
      await fsp.rename(tmp, to);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
    return;
  }
  // 目录目标在 assertCopyTarget 已保证不存在，失败时清掉半成品目标目录
  try {
    await fsp.cp(from, to, { recursive: true, verbatimSymlinks: true, force: overwrite });
  } catch (e) {
    await fsp.rm(to, { recursive: true, force: true }).catch(() => undefined);
    throw e;
  }
}

async function doCopy(workspace: string, params: Record<string, any>): Promise<{ path: string }> {
  const overwrite = params.overwrite === true;
  const placed = await place(workspace, params.from, params.to, 'copy');
  await assertCopyTarget(placed.dest, placed.sourceIsDirectory, overwrite);
  await assertParentDirectory(placed.dest.abs);
  await copyTree(placed.source.abs, placed.dest.abs, placed.sourceIsDirectory, overwrite);
  return { path: placed.dest.rel };
}

async function doDelete(workspace: string, params: Record<string, any>): Promise<{ path: string }> {
  const target = resolveTarget(workspace, params.path, { keepLeafSymlink: true });
  assertNotRoot(target);
  const stat = await requireExisting(target);
  if (stat.isSymbolicLink || !stat.isDirectory) {
    await fsp.rm(target.abs, { recursive: false, force: false });
  } else {
    await fsp.rm(target.abs, { recursive: true, force: false });
  }
  return { path: target.rel };
}

function resolveUploadUrl(rawUrl: string, apiBase?: string): URL {
  try {
    if (/^https?:\/\//i.test(rawUrl)) return new URL(rawUrl);
    if (typeof apiBase === 'string' && apiBase.length > 0) return new URL(rawUrl, apiBase);
    return new URL(rawUrl);
  } catch {
    fail('上传地址不合法', 2001);
  }
}

function downloadToFile(rawUrl: string, destPath: string, expectedSize: number | null, apiBase?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = resolveUploadUrl(rawUrl, apiBase);
    } catch (e) {
      reject(e);
      return;
    }
    const client = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
    if (client == null) {
      reject(new OpError('上传地址不合法', 2001));
      return;
    }
    let settled = false;
    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    const settleReject = (err: unknown): void => {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    };
    const req = client.get(parsed, (res) => {
      void (async () => {
        try {
          if (res.statusCode !== 200) {
            res.destroy();
            throw new OpError('上传凭据无效或已过期', 2001);
          }
          await pipeline(res, fs.createWriteStream(destPath));
          const stat = await fsp.stat(destPath);
          if (expectedSize != null && stat.size !== expectedSize) throw new OpError('上传内容不完整', 2001);
          settle(() => resolve());
        } catch (e) {
          settleReject(e);
        }
      })();
    });
    req.setTimeout(120_000, () => req.destroy(new OpError('上传超时', 2001)));
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settleReject(e instanceof OpError ? e : new OpError('上传失败', 2001));
    });
  });
}

async function doUpload(
  workspace: string,
  params: Record<string, any>,
  options: { apiBase?: string } = {},
): Promise<{ path: string }> {
  const dirInput = params.dir == null || params.dir === '' ? '.' : params.dir;
  const files = Array.isArray(params.files) ? params.files : [];
  if (files.length === 0) fail('缺少必要参数', 2001);
  const overwrite = params.overwrite === true;
  const dirTarget = resolveTarget(workspace, dirInput);
  const dirStat = await statExact(dirTarget);
  if (dirStat && dirStat.isSymbolicLink) fail('不能上传到符号链接', 2001);
  if (dirStat && !dirStat.isDirectory) fail('上传目标不是目录', 2001);
  const planned = files.map((file: any) => {
    if (file == null || typeof file !== 'object') fail('文件路径不合法', 2001);
    const segments = parseRelativePath(file.relativePath);
    if (segments.length === 0) fail('文件路径不合法', 2001);
    const rel = joinRel(dirTarget.rel, segments.join('/'));
    const target = resolveTarget(workspace, rel);
    if (typeof file.url !== 'string' || file.url.length === 0) fail('上传地址不合法', 2001);
    const size = typeof file.size === 'number' && Number.isFinite(file.size) && file.size >= 0 ? file.size : null;
    return { target, url: file.url as string, size };
  });
  const canonicals = planned.map((item) => canonicalPath(item.target.abs));
  if (!overwrite) {
    const seen = new Set<string>();
    for (const key of canonicals) {
      if (seen.has(key)) fail('目标已存在', 3045);
      seen.add(key);
    }
  }
  for (let i = 0; i < canonicals.length; i += 1) {
    for (let j = i + 1; j < canonicals.length; j += 1) {
      const left = canonicals[i]!;
      const right = canonicals[j]!;
      if (left !== right && (right.startsWith(left + path.sep) || left.startsWith(right + path.sep))) {
        fail('上传路径互相冲突', 2001);
      }
    }
  }
  for (const item of planned) {
    await assertCanCreateFile(item.target, overwrite);
  }
  if (!dirStat) await fsp.mkdir(dirTarget.abs, { recursive: true });
  for (const item of planned) {
    const dir = path.dirname(item.target.abs);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(item.target.abs)}.mao-upload-${randomUUID()}`);
    try {
      await downloadToFile(item.url, tmp, item.size, options.apiBase);
      await fsp.rename(tmp, item.target.abs);
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      throw e;
    }
  }
  return { path: dirTarget.rel };
}

export type WorkspaceWriteResult =
  | { ok: true; data: { path: string } }
  | { ok: false; error: string; code: number };

export interface WorkspaceWriteOptions {
  apiBase?: string;
}

/**
 * 执行一次设备端文件管理写操作。永不抛错（失败收敛为 { ok:false, error, code }）。
 */
export async function executeWorkspaceWriteOp(
  workspace: string,
  op: string,
  params: Record<string, unknown>,
  options: WorkspaceWriteOptions = {},
): Promise<WorkspaceWriteResult> {
  try {
    const p = params != null && typeof params === 'object' && !Array.isArray(params)
      ? params as Record<string, any>
      : {};
    switch (op) {
      case 'mkdir': return { ok: true, data: await doMkdir(workspace, p) };
      case 'write': return { ok: true, data: await doWrite(workspace, p) };
      case 'rename': return { ok: true, data: await doRename(workspace, p) };
      case 'move': return { ok: true, data: await doMove(workspace, p) };
      case 'delete': return { ok: true, data: await doDelete(workspace, p) };
      case 'copy': return { ok: true, data: await doCopy(workspace, p) };
      case 'upload': return { ok: true, data: await doUpload(workspace, p, options) };
      default: fail(`不支持的文件操作类型: ${String(op)}`, 2001);
    }
  } catch (e) {
    if (e instanceof OpError) return { ok: false, error: e.message, code: e.code };
    return { ok: false, error: describeFsError(e), code: 2001 };
  }
}
