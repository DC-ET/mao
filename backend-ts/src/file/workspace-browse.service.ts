import {
  closeSync, createWriteStream, existsSync, lstatSync, openSync, readFileSync,
  readSync, readdirSync, rmSync, statSync, type Stats,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import archiver from 'archiver';
import sharp from 'sharp';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { utf8Prefix } from '../common/utf8.js';
import { EXPERIENCE_MOUNT_NAME } from '../harness/experience/experience-index.service.js';
import {
  experienceMountPointsAt,
  isExperienceMountRelative,
} from '../harness/experience/experience-mount-path.js';
import { ImageFileSupport } from '../harness/tool/image-file-support.js';
import { PathSandbox, SecurityException } from '../harness/safety/path-sandbox.js';
import { StrictPathResolver } from '../harness/safety/strict-path.js';

const MAX_ENTRIES = 500;
/**
 * 单次打包条目数硬上限：UI 选区受当前目录列表 500 项约束远够用。
 * 不设上限时，恶意大 body（生产 bodyLimit 为 52MB）叠加 O(n²) 的去重 / 包含校验
 * 全是同步循环，单个已认证请求即可长时间阻塞整个后端事件循环。
 */
const MAX_ZIP_ENTRIES = 1000;
const MAX_SEARCH_RESULTS = 100;
const MAX_SEARCH_SCANNED_DIRS = 2000;
const MAX_SEARCH_DEPTH = 12;
/** 递归搜索时跳过的目录：体积大且不会是用户要找的业务文件 */
const SEARCH_EXCLUDED_DIRS = new Set(['.git', 'node_modules']);
const DEFAULT_READ_LIMIT = 5000;
const MAX_READ_LIMIT = 5000;
const MAX_CONTENT_BYTES = 512 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ZIP_BYTES = 1024 * 1024 * 1024;
/** 缩略图原图上限：解码大图很吃内存，且网格里只是 160px 的占位图 */
const THUMBNAIL_MAX_SOURCE_BYTES = 20 * 1024 * 1024;
const DEFAULT_THUMBNAIL_SIZE = 160;
const MAX_THUMBNAIL_SIZE = 320;
const THUMBNAIL_MIME = 'image/webp';
/** 缩略图内存缓存条数：一条 ~10KB，缓存到「换页/切回目录」不用重算的量级 */
const THUMBNAIL_CACHE_MAX = 400;

export interface DirectoryEntryDTO {
  name: string;
  path: string;
  isDirectory: boolean;
  size: number;
  isSymlink: boolean;
  /** 修改时间（epoch ms），供前端按时间排序；搜索接口不返回 */
  mtimeMs?: number;
}

export interface DirectoryListingDTO {
  entries: DirectoryEntryDTO[];
  truncated: boolean;
  /** 工作区绝对根路径（服务端）：条目 path 是相对它的相对路径，供前端拼「复制绝对路径」 */
  workspaceRoot: string;
  /** 当前目录是本会话的团队经验挂载：文件管理只读。缺省表示可写。 */
  readOnly?: boolean;
}

export interface WorkspaceSearchDTO {
  entries: DirectoryEntryDTO[];
  truncated: boolean;
  /** 同 DirectoryListingDTO.workspaceRoot：搜索结果 path 的相对基准 */
  workspaceRoot: string;
}

export interface FileContentDTO {
  content: string;
  total_lines: number;
  media_type?: string;
  mime?: string;
  data_uri?: string;
}

export interface DownloadResult {
  path: string;
  size: number;
  fileName: string;
}

/** 网格缩略图：统一输出 webp，前端按 blob 直接喂 <img> */
export interface ThumbnailResult {
  bytes: Buffer;
  mime: string;
}

export interface ZipResult {
  zipPath: string;
  size: number;
  fileName: string;
}

/** 打包源条目：absPath 已过沙箱校验；entryRoot 为 zip 内的根 entry 名 */
interface ZipSourceItem {
  /** 沙箱解析后的绝对路径（文件或目录） */
  absPath: string;
  /** zip 内的根 entry 名：文件 = 文件名；目录 = 目录名（其子树挂在该前缀下） */
  entryRoot: string;
}

export class WorkspaceBrowseService {
  private maxZipBytes = DEFAULT_MAX_ZIP_BYTES;
  /** 缩略图缓存：key = 绝对路径 + mtime + size + 目标边长，文件一改 key 即失效 */
  private readonly thumbnailCache = new Map<string, ThumbnailResult>();

  constructor(private readonly pathSandbox: PathSandbox) {}

  setMaxZipBytes(bytes: number): void {
    this.maxZipBytes = bytes;
  }

  listDirectory(
    sessionWorkspace: string,
    relativeDir: string | null | undefined,
    experienceDir?: string | null,
  ): DirectoryListingDTO {
    const workspaceRoot = this.pathSandbox.getEffectiveWorkspaceRoot(sessionWorkspace);
    // 工作区根整体缺失（如被用户从工作区总览删除）在严格解析之前给出可理解文案——
    // StrictPathResolver 对缺失根抛 SecurityException「路径访问被拒绝」，用户无法理解（§4.1-4）
    if (!existsSync(sessionWorkspace)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区目录不存在（可能已被删除）');
    }
    const dir = this.normalizeRelativeDir(relativeDir);
    const dirPath = this.resolvePath(dir, sessionWorkspace, experienceDir);
    if (!existsSync(dirPath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '目录不存在');
    }
    if (!statSync(dirPath).isDirectory()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不是目录');
    }
    const entries: DirectoryEntryDTO[] = [];
    let truncated = false;
    let children: string[];
    try {
      children = readdirSync(dirPath).sort((a, b) => a.localeCompare(b));
    } catch (e) {
      console.warn(`Failed to list directory: ${dirPath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取目录失败');
    }
    if (children.length > MAX_ENTRIES) {
      truncated = true;
    }
    for (const name of children) {
      if (entries.length >= MAX_ENTRIES) break;
      const child = join(dirPath, name);
      const entry: DirectoryEntryDTO = {
        name,
        path: relative(workspaceRoot, resolve(child)).replace(/\\/g, '/'),
        isSymlink: false,
        isDirectory: false,
        size: 0,
        mtimeMs: 0,
      };
      try {
        const lst = lstatSync(child);
        entry.isSymlink = lst.isSymbolicLink();
        entry.isDirectory = lst.isDirectory() && !entry.isSymlink;
        if (this.isGrantedExperienceMount(entry, sessionWorkspace, experienceDir)) {
          entry.isDirectory = true;
        }
        entry.size = lst.size;
        entry.mtimeMs = lst.mtimeMs;
      } catch {
        entry.size = 0;
      }
      entries.push(entry);
    }
    entries.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) {
        return a.isDirectory ? -1 : 1;
      }
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'accent' });
    });
    const readOnly = this.isExperienceListing(dir, sessionWorkspace, experienceDir);
    return { entries, truncated, workspaceRoot, ...(readOnly ? { readOnly: true } : {}) };
  }

  /**
   * 按文件名递归搜索工作区文件（大小写不敏感子串匹配）。
   * 有界遍历：跳过 .git/node_modules 与符号链接，目录数/深度/结果数均有上限，
   * 超限时返回 truncated=true，避免大工作区拖垮请求。
   */
  searchFiles(
    sessionWorkspace: string,
    pattern: string,
    limit: number | null | undefined,
    experienceDir?: string | null,
  ): WorkspaceSearchDTO {
    if (pattern == null || pattern.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '搜索关键词不能为空');
    }
    const lower = pattern.trim().toLowerCase();
    const maxResults = Math.min(Math.max(limit ?? MAX_SEARCH_RESULTS, 1), MAX_SEARCH_RESULTS);
    const rootPath = this.resolvePath('.', sessionWorkspace);
    if (!existsSync(rootPath) || !statSync(rootPath).isDirectory()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '工作区不存在');
    }
    const entries: DirectoryEntryDTO[] = [];
    let truncated = false;
    let scanned = 0;
    const queue: { abs: string; rel: string; depth: number }[] = [{ abs: rootPath, rel: '', depth: 0 }];
    while (queue.length > 0) {
      if (entries.length >= maxResults || scanned >= MAX_SEARCH_SCANNED_DIRS) {
        truncated = true;
        break;
      }
      const cur = queue.shift()!;
      scanned++;
      let dirents;
      try {
        dirents = readdirSync(cur.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of dirents) {
        if (entries.length >= maxResults) {
          truncated = true;
          break;
        }
        let lst: Stats;
        try {
          lst = lstatSync(join(cur.abs, e.name));
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) {
          // 只跟随工作区根上、且确实指向本会话经验库的「团队经验」。库内其他链接仍跳过。
          if (
            cur.rel === ''
            && e.name === EXPERIENCE_MOUNT_NAME
            && experienceDir
            && experienceMountPointsAt(sessionWorkspace, experienceDir)
            && cur.depth < MAX_SEARCH_DEPTH
          ) {
            queue.push({ abs: join(cur.abs, e.name), rel: e.name, depth: cur.depth + 1 });
          }
          continue;
        }
        if (lst.isDirectory()) {
          if (SEARCH_EXCLUDED_DIRS.has(e.name)) continue;
          if (cur.depth >= MAX_SEARCH_DEPTH) {
            truncated = true;
            continue;
          }
          queue.push({
            abs: join(cur.abs, e.name),
            rel: cur.rel ? `${cur.rel}/${e.name}` : e.name,
            depth: cur.depth + 1,
          });
          continue;
        }
        if (!lst.isFile()) continue;
        if (e.name.toLowerCase().includes(lower)) {
          entries.push({
            name: e.name,
            path: cur.rel ? `${cur.rel}/${e.name}` : e.name,
            isDirectory: false,
            isSymlink: false,
            size: lst.size,
          });
        }
      }
    }
    entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: 'accent' }));
    return { entries, truncated, workspaceRoot: rootPath };
  }

  downloadFile(sessionWorkspace: string, relativePath: string | null | undefined, experienceDir?: string | null): DownloadResult {
    if (relativePath == null || relativePath.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不能为空');
    }
    const filePath = this.resolvePath(relativePath, sessionWorkspace, experienceDir);
    if (!existsSync(filePath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `文件不存在：${relativePath}`);
    }
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不是普通文件：${relativePath}`);
    }
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch (e) {
      console.warn(`Failed to stat file for download: ${filePath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取文件失败');
    }
    return { path: filePath, size, fileName: basename(filePath) };
  }

  readPdfFile(sessionWorkspace: string, relativePath: string | null | undefined, experienceDir?: string | null): DownloadResult {
    if (relativePath == null || relativePath.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不能为空');
    }
    if (!relativePath.toLowerCase().endsWith('.pdf')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '仅支持预览 .pdf 文件');
    }
    const filePath = this.resolvePath(relativePath, sessionWorkspace, experienceDir);
    if (!existsSync(filePath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `文件不存在：${relativePath}`);
    }
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不是普通文件：${relativePath}`);
    }
    let head: Buffer;
    try {
      head = readN(filePath, 8);
    } catch (e) {
      console.warn(`Failed to read pdf header: ${filePath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取文件失败');
    }
    if (!isPdfHeader(head, head.length)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不是有效的 PDF 文件或文件已损坏：${relativePath}`);
    }
    let size = 0;
    try {
      size = statSync(filePath).size;
    } catch (e) {
      console.warn(`Failed to stat pdf file: ${filePath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取文件失败');
    }
    return { path: filePath, size, fileName: basename(filePath) };
  }

  async zipDirectory(sessionWorkspace: string, relativeDir: string | null | undefined, experienceDir?: string | null): Promise<ZipResult> {
    const workspaceRoot = this.pathSandbox.getEffectiveWorkspaceRoot(sessionWorkspace);
    const dir = this.normalizeRelativeDir(relativeDir);
    const dirPath = this.resolvePath(dir, sessionWorkspace, experienceDir);
    if (!existsSync(dirPath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '目录不存在');
    }
    if (!statSync(dirPath).isDirectory()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不是目录');
    }
    let totalBytes = 0;
    walkFiles(dirPath, (p, st) => {
      if (!lstatSync(p).isSymbolicLink() && st.isFile()) {
        totalBytes += st.size;
      }
    });
    if (totalBytes > this.maxZipBytes) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `目录过大（${formatSize(totalBytes)}），请选择子目录下载`);
    }
    const rootName = this.resolveZipRootName(dirPath, workspaceRoot);
    const zipPath = join(tmpdir(), `mao-workspace-${randomUUID()}.zip`);
    let written = false;
    try {
      await writeZip([{ absPath: dirPath, entryRoot: rootName }], zipPath);
      written = true;
    } catch (e) {
      console.warn(`Failed to write zip for directory: ${dirPath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '打包目录失败');
    } finally {
      if (!written) {
        try { rmSync(zipPath, { force: true }); } catch { /* ignore */ }
      }
    }
    let zipSize = 0;
    try {
      zipSize = statSync(zipPath).size;
    } catch {
      zipSize = 0;
    }
    return { zipPath, size: zipSize, fileName: `${rootName}.zip` };
  }

  /**
   * 多选打包下载（技术方案 2026-11-14）：把选中的文件 / 目录合并为一个 zip。
   * UI 选区天然来自当前目录列表（同父必不同名、不跨目录），这里只做逐项
   * 沙箱校验与防御性去重；任意相对路径组合 API 层面允许，不强制同目录。
   */
  async zipEntries(sessionWorkspace: string, paths: string[] | null | undefined, experienceDir?: string | null): Promise<ZipResult> {
    if (!Array.isArray(paths)) {
      throw new BusinessException(ErrorCode.PARAM_MISSING, '缺少必要参数');
    }
    if (paths.length > MAX_ZIP_ENTRIES) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `选中条目过多（${paths.length}），请减少选中项或分批下载`);
    }
    const trimmed: string[] = [];
    const seenTrimmed = new Set<string>();
    for (const p of paths) {
      if (typeof p !== 'string' || p.trim().length === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不能为空');
      }
      if (!seenTrimmed.has(p.trim())) {
        seenTrimmed.add(p.trim());
        trimmed.push(p.trim());
      }
    }
    if (trimmed.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '下载目标不能为空');
    }
    const workspaceRoot = this.pathSandbox.getEffectiveWorkspaceRoot(sessionWorkspace);
    const resolved: { absPath: string; isDir: boolean }[] = [];
    const seenAbs = new Set<string>();
    for (const p of trimmed) {
      const absPath = this.resolvePath(p, sessionWorkspace, experienceDir);
      if (seenAbs.has(absPath)) continue;
      if (!existsSync(absPath)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `文件不存在：${p}`);
      }
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink() || (!lst.isFile() && !lst.isDirectory())) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `不是普通文件：${p}`);
      }
      seenAbs.add(absPath);
      resolved.push({ absPath, isDir: lst.isDirectory() });
    }
    // 防御性去重（API 直调才会触发）：内层条目位于外层目录子树内时跳过——
    // 外层目录已包含它，避免 archiver 产出重复 entry 名。
    const sourceItems: ZipSourceItem[] = [];
    for (const item of resolved) {
      const nested = resolved.some((o) => o !== item && o.isDir && isStrictlyInside(item.absPath, o.absPath));
      if (nested) continue;
      sourceItems.push({ absPath: item.absPath, entryRoot: basename(item.absPath) });
    }
    if (sourceItems.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '下载目标不能为空');
    }
    // 跨目录选中同名条目无法平铺（重名 entry 语义不明），显式拒绝
    const rootNames = new Set<string>();
    for (const item of sourceItems) {
      if (rootNames.has(item.entryRoot)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, `选中项存在重名：${item.entryRoot}，无法合并打包`);
      }
      rootNames.add(item.entryRoot);
    }
    let totalBytes = 0;
    for (const item of sourceItems) {
      if (lstatSync(item.absPath).isFile()) {
        totalBytes += statSync(item.absPath).size;
        continue;
      }
      walkFiles(item.absPath, (p, st) => {
        if (!lstatSync(p).isSymbolicLink() && st.isFile()) {
          totalBytes += st.size;
        }
      });
    }
    if (totalBytes > this.maxZipBytes) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `所选内容过大（${formatSize(totalBytes)}），请减少选中项或分批下载`);
    }
    const zipPath = join(tmpdir(), `mao-workspace-${randomUUID()}.zip`);
    let written = false;
    try {
      await writeZip(sourceItems, zipPath);
      written = true;
    } catch (e) {
      console.warn(`Failed to write zip for selected entries in workspace: ${sessionWorkspace}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '打包选中项失败');
    } finally {
      if (!written) {
        try { rmSync(zipPath, { force: true }); } catch { /* ignore */ }
      }
    }
    let zipSize = 0;
    try {
      zipSize = statSync(zipPath).size;
    } catch {
      zipSize = 0;
    }
    // dir === root 分支：basename 即工作区根名，与 resolveZipRootName 同源
    const baseName = this.resolveZipRootName(workspaceRoot, workspaceRoot);
    return { zipPath, size: zipSize, fileName: `${baseName}-${zipStamp()}.zip` };
  }

  async readFile(
    sessionWorkspace: string,
    relativePath: string | null | undefined,
    offset: number,
    limit: number,
    experienceDir?: string | null,
  ): Promise<FileContentDTO> {
    if (relativePath == null || relativePath.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不能为空');
    }
    const filePath = this.resolvePath(relativePath, sessionWorkspace, experienceDir);
    if (!existsSync(filePath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `文件不存在：${relativePath}`);
    }
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不是普通文件：${relativePath}`);
    }
    const imageMime = previewImageMimeOf(relativePath);
    if (imageMime) {
      return this.readImageFile(filePath, relativePath, imageMime);
    }
    // 文本预览整文件读入内存，必须先做大小上限（与图片/PDF 路径对齐），防止大文件触发 OOM
    if (lst.size > MAX_TEXT_PREVIEW_BYTES) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `文件过大（${formatSize(lst.size)}），文本预览上限为 ${formatSize(MAX_TEXT_PREVIEW_BYTES)}，请下载后查看`,
      );
    }
    const effectiveOffset = Math.max(offset, 0);
    const effectiveLimit = limit > 0 ? Math.min(limit, MAX_READ_LIMIT) : DEFAULT_READ_LIMIT;
    let allLines: string[];
    try {
      const raw = readFileSync(filePath);
      if (raw.includes(0)) {
        throw new Error('nul');
      }
      const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      allLines = text.split('\n');
      if (allLines.length > 0 && allLines[allLines.length - 1] === '' && text.endsWith('\n')) {
        allLines = text.replace(/\n$/, '').split('\n');
        if (text.length === 0) allLines = [];
      }
    } catch {
      console.warn(`Failed to read file as text: ${filePath}`);
      throw new BusinessException(ErrorCode.PARAM_INVALID, '二进制文件，无法预览');
    }
    const totalLines = allLines.length;
    const from = Math.min(effectiveOffset, totalLines);
    const to = Math.min(from + effectiveLimit, totalLines);
    let content = allLines.slice(from, to).join('\n');
    const bytes = Buffer.from(content, 'utf8');
    if (bytes.length > MAX_CONTENT_BYTES) {
      content = utf8Prefix(bytes, MAX_CONTENT_BYTES);
    }
    return { content, total_lines: totalLines };
  }

  private async readImageFile(filePath: string, relativePath: string, declaredMime: string): Promise<FileContentDTO> {
    let sizeBytes: number;
    try {
      sizeBytes = statSync(filePath).size;
    } catch (e) {
      console.warn(`Failed to stat image file: ${filePath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取文件失败');
    }
    if (sizeBytes > ImageFileSupport.MAX_IMAGE_BYTES) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `文件过大（${ImageFileSupport.formatSize(sizeBytes)}），图片预览上限为 ${ImageFileSupport.formatSize(ImageFileSupport.MAX_IMAGE_BYTES)}`,
      );
    }
    let bytes: Buffer;
    try {
      bytes = readFileSync(filePath);
    } catch (e) {
      console.warn(`Failed to read image file: ${filePath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取文件失败');
    }
    // SVG 是文本格式，没有二进制魔数：按 <svg 出现判定，避免把改了扩展名的文本当图片塞给 <img>。
    // 其余格式仍按魔数校验，防止 .png 实为可执行内容被当作图片回给浏览器。
    const detectedMime = declaredMime === SVG_MIME
      ? (looksLikeSvg(bytes) ? SVG_MIME : undefined)
      : ImageFileSupport.detectMimeFromBytes(bytes);
    if (!detectedMime) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不支持的图片格式或文件内容无效：${relativePath}`);
    }
    const dataUri = `data:${detectedMime};base64,${bytes.toString('base64')}`;
    let width: number | undefined;
    let height: number | undefined;
    try {
      const meta = await sharp(bytes).metadata();
      width = meta.width;
      height = meta.height;
    } catch {
      // ignore
    }
    let summary = `${relativePath} (${detectedMime}, ${ImageFileSupport.formatSize(sizeBytes)}`;
    if (width != null && height != null) {
      summary += `, ${width}×${height}`;
    }
    summary += ')';
    return {
      content: summary,
      total_lines: 0,
      media_type: 'image',
      mime: detectedMime,
      data_uri: dataUri,
    };
  }

  /**
   * 网格缩略图：按 path + mtime + 文件大小做内存缓存，统一输出 webp（不放大）。
   * 白名单只收位图与 SVG；解码失败抛出可读错误，由前端回落到类型图标。
   */
  async thumbnail(
    sessionWorkspace: string,
    relativePath: string | null | undefined,
    size: number | null | undefined,
    experienceDir?: string | null,
  ): Promise<ThumbnailResult> {
    if (relativePath == null || relativePath.trim().length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不能为空');
    }
    const declaredMime = previewImageMimeOf(relativePath);
    if (declaredMime == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '仅支持图片缩略图');
    }
    const filePath = this.resolvePath(relativePath, sessionWorkspace, experienceDir);
    if (!existsSync(filePath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `文件不存在：${relativePath}`);
    }
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不是普通文件：${relativePath}`);
    }
    if (lst.size > THUMBNAIL_MAX_SOURCE_BYTES) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `图片过大（${formatSize(lst.size)}），缩略图原图上限为 ${formatSize(THUMBNAIL_MAX_SOURCE_BYTES)}`,
      );
    }
    const target = clampThumbnailSize(size);
    const cacheKey = `${filePath}|${lst.mtimeMs}|${lst.size}|${target}`;
    const cached = this.thumbnailCache.get(cacheKey);
    if (cached != null) return cached;

    let bytes: Buffer;
    try {
      bytes = readFileSync(filePath);
    } catch (e) {
      console.warn(`Failed to read image for thumbnail: ${filePath}`, e);
      throw new BusinessException(ErrorCode.INTERNAL_ERROR, '读取文件失败');
    }
    const detectedMime = declaredMime === SVG_MIME
      ? (looksLikeSvg(bytes) ? SVG_MIME : undefined)
      : ImageFileSupport.detectMimeFromBytes(bytes);
    if (!detectedMime) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `不支持的图片格式或文件内容无效：${relativePath}`);
    }
    let out: Buffer;
    try {
      out = await sharp(bytes, { density: 150 })
        .rotate()
        .resize(target, target, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 72 })
        .toBuffer();
    } catch (e) {
      console.warn(`Failed to generate thumbnail: ${filePath}`, e);
      throw new BusinessException(ErrorCode.PARAM_INVALID, `无法生成缩略图：${relativePath}`);
    }
    const result: ThumbnailResult = { bytes: out, mime: THUMBNAIL_MIME };
    this.rememberThumbnail(cacheKey, result);
    return result;
  }

  private rememberThumbnail(key: string, result: ThumbnailResult): void {
    this.thumbnailCache.set(key, result);
    while (this.thumbnailCache.size > THUMBNAIL_CACHE_MAX) {
      const oldest = this.thumbnailCache.keys().next().value;
      if (oldest == null) break;
      this.thumbnailCache.delete(oldest);
    }
  }

  private normalizeRelativeDir(relativeDir: string | null | undefined): string {
    if (relativeDir == null || relativeDir.trim().length === 0 || relativeDir === '.') {
      return '.';
    }
    return relativeDir;
  }

  /** 根上的「团队经验」链接确实指向这次放行的经验库时，目录列表把它标成可进入的目录。 */
  private isGrantedExperienceMount(
    entry: DirectoryEntryDTO,
    sessionWorkspace: string,
    experienceDir?: string | null,
  ): boolean {
    return entry.path === EXPERIENCE_MOUNT_NAME
      && entry.isSymlink
      && !!experienceDir
      && experienceMountPointsAt(sessionWorkspace, experienceDir);
  }

  private isExperienceListing(relativeDir: string, sessionWorkspace: string, experienceDir?: string | null): boolean {
    return !!experienceDir
      && isExperienceMountRelative(relativeDir)
      && experienceMountPointsAt(sessionWorkspace, experienceDir);
  }

  private resolvePath(userPath: string, sessionWorkspace: string, experienceDir?: string | null): string {
    try {
      // 严格解析（技术方案 §5.9 越界收口）：REST 文件服务以会话工作区为唯一根。
      // 唯一例外是当前会话的「团队经验」：链接目标必须正好落在该 Agent 的经验库内，
      // 其他符号链接、其他 Agent 的库、共享目录其余部分仍然拒绝。
      const extra = experienceDir && isExperienceMountRelative(userPath) && experienceMountPointsAt(sessionWorkspace, experienceDir)
        ? [experienceDir]
        : [];
      return new StrictPathResolver(sessionWorkspace, extra).resolve(userPath);
    } catch (e) {
      if (e instanceof SecurityException) {
        throw new BusinessException(ErrorCode.FORBIDDEN, '路径访问被拒绝');
      }
      throw new BusinessException(ErrorCode.PARAM_INVALID, (e as Error).message);
    }
  }

  private resolveZipRootName(dirPath: string, workspaceRoot: string): string {
    try {
      const normalizedDir = resolve(dirPath);
      const normalizedRoot = resolve(workspaceRoot);
      return normalizedDir === normalizedRoot ? basename(normalizedRoot) : basename(normalizedDir);
    } catch {
      return 'workspace';
    }
  }
}

function isPdfHeader(head: Buffer, read: number): boolean {
  let offset = 0;
  if (read >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf) {
    offset = 3;
  }
  if (read - offset < 5) return false;
  return head[offset] === 0x25 && head[offset + 1] === 0x50 && head[offset + 2] === 0x44
    && head[offset + 3] === 0x46 && head[offset + 4] === 0x2d;
}

function readN(filePath: string, n: number): Buffer {
  const buf = Buffer.alloc(n);
  const fd = openSync(filePath, 'r');
  try {
    const read = readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function walkFiles(dir: string, visit: (p: string, st: Stats) => void): void {
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = join(cur, e.name);
      try {
        const lst = lstatSync(p);
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) stack.push(p);
        else visit(p, lst);
      } catch {
        // skip
      }
    }
  }
}

/** child 是否位于 dir 子树内（严格内部，不含 dir 本身） */
function isStrictlyInside(child: string, dir: string): boolean {
  const rel = relative(dir, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

const SVG_MIME = 'image/svg+xml';

/**
 * 文件管理/预览的图片白名单：比 LLM 图片入参（ImageFileSupport）宽一档——
 * SVG 是网格里最常见的图标资源，必须能出缩略图、能按图片预览。
 */
const PREVIEW_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': SVG_MIME,
};

function previewImageMimeOf(p: string | null | undefined): string | undefined {
  if (p == null || p.trim() === '') return undefined;
  const lower = p.toLowerCase();
  for (const [ext, mime] of Object.entries(PREVIEW_IMAGE_MIME_BY_EXT)) {
    if (lower.endsWith(ext)) return mime;
  }
  return undefined;
}

/** SVG 无二进制魔数：开头 4KB 里出现 <svg 就认（允许 XML 声明 / 注释 / BOM 在前） */
function looksLikeSvg(bytes: Buffer): boolean {
  const head = bytes.subarray(0, 4096).toString('utf8');
  return /<svg[\s>]/i.test(head);
}

function clampThumbnailSize(size: number | null | undefined): number {
  if (size == null || !Number.isFinite(size) || size <= 0) return DEFAULT_THUMBNAIL_SIZE;
  return Math.min(Math.max(Math.round(size), 32), MAX_THUMBNAIL_SIZE);
}

/** 服务端本地时间戳：YYYYMMDD-HHmm（zip 建议文件名用） */
function zipStamp(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

async function writeZip(items: ZipSourceItem[], zipPath: string): Promise<void> {
  await new Promise<void>((resolveP, reject) => {
    const output = createWriteStream(zipPath);
    const archive = archiver('zip', { zlib: { level: 5 } });
    output.on('close', () => resolveP());
    // 写盘失败（磁盘满等）不挂 error 监听会变成未捕获的 'error' 事件把进程带崩
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    const entries: { name: string; path: string }[] = [];
    for (const item of items) {
      const lst = lstatSync(item.absPath);
      if (lst.isSymbolicLink() || (!lst.isFile() && !lst.isDirectory())) continue;
      // 根 entry 本身：文件 = 文件名；目录 = 占位根，子树挂其前缀下
      entries.push({ name: item.entryRoot, path: item.absPath });
      if (lst.isDirectory()) {
        const walk = (d: string) => {
          for (const e of readdirSync(d, { withFileTypes: true })) {
            const p = join(d, e.name);
            if (lstatSync(p).isSymbolicLink()) continue;
            entries.push({ name: `${item.entryRoot}/${relative(item.absPath, p).replace(/\\/g, '/')}`, path: p });
            if (e.isDirectory()) walk(p);
          }
        };
        walk(item.absPath);
      }
    }
    // 占位与子树统一排序后 append，保持确定性输出
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const lst = lstatSync(e.path);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        archive.append(Buffer.alloc(0), { name: `${e.name}/` });
      } else if (lst.isFile()) {
        archive.file(e.path, { name: e.name });
      }
    }
    // finalize() 的拒绝与 archive 'error' 同源；这里接住，避免重复拒绝无人处理
    // 变成 unhandledRejection 终止进程（与 skill-sync writeSyncZip 同类问题）
    void archive.finalize().catch(() => undefined);
  });
}
