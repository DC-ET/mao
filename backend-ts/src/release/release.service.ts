import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import YAML from 'yaml';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';

/**
 * 客户端发布工作台：两阶段（stage → commit）把更新包写进 uploadDir/releases。
 *
 * - 暂存目录在 uploadDir 的**同级**，不挂进 /uploads/ 静态树，避免半成品被公开下载；
 *   commit 用 rename 落位（同文件系统原子），顺序为「安装包先、更新清单最后」，
 *   复刻 scripts/publish-mac-release.sh 的 manifest-last 语义。
 * - commit 解析 latest-mac.yml / latest.yml / latest-linux.yml / android-latest.json，核对被引用文件
 *   在本批次暂存里，或已在发布目录且 sha512 / size 与清单一致，防止传错包或传坏文件。
 */

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
const STAGE_TTL_MS = 6 * 60 * 60 * 1000;
const ALLOWED_EXTENSIONS = new Set(['.yml', '.yaml', '.json', '.zip', '.dmg', '.exe', '.apk', '.blockmap', '.deb', '.appimage', '.rpm', '.tar.gz']);
const MANIFEST_NAMES = new Set(['latest-mac.yml', 'latest.yml', 'latest-linux.yml', 'android-latest.json']);
const TOKEN_PATTERN = /^[a-f0-9]{32}$/i;

export interface StagedFile {
  name: string;
  size: number;
  sha512: string;
}

export interface StageResult {
  token: string;
  files: StagedFile[];
}

export interface ReleaseFileVO {
  name: string;
  size: number;
  mtime: number;
  url: string;
}

export interface CommitResult {
  files: string[];
}

interface ManifestRef {
  url: string;
  sha512?: string;
  size?: number;
}

interface ManifestParseResult {
  refs: ManifestRef[];
  problems: string[];
}

function fail(message: string): never {
  throw new BusinessException(ErrorCode.RELEASE_PUBLISH_FAILED, message);
}

/** 仅允许发布产物形态的纯文件名，彻底挡住路径穿越与隐藏文件。 */
export function assertSafeFileName(name: string): string {
  if (
    name.length === 0 || name.length > 200
    || name !== basename(name) || name.includes('..') || /[\\/]/.test(name)
    || name.startsWith('.') || /[\x00-\x1f\x7f]/.test(name)
  ) {
    fail(`非法文件名: ${name || '(空)'}`);
  }
  const lower = name.toLowerCase();
  // 复合后缀 .tar.gz 的 extname() 只取最后一段 .gz，需先整体识别再单后缀判断
  const ext = lower.endsWith('.tar.gz') ? '.tar.gz' : extname(lower);
  if (!ALLOWED_EXTENSIONS.has(ext)) fail(`不支持的文件类型: ${ext || name}`);
  return name;
}

/** commit 顺序：普通文件在前，更新清单最后（manifest-last）。 */
export function commitOrder(names: readonly string[]): string[] {
  return [
    ...names.filter((name) => !MANIFEST_NAMES.has(name)).sort(),
    ...names.filter((name) => MANIFEST_NAMES.has(name)).sort(),
  ];
}

function nameFromDownloadUrl(raw: string): string {
  let pathname = raw;
  try {
    pathname = new URL(raw).pathname;
  } catch {
    // 相对 URL：原样取最后一段
  }
  return decodeURIComponent(pathname.split(/[?#]/)[0]!.split('/').pop() ?? '');
}

/** 流式计算已落位文件的 sha512，避免把 160MB+ 安装包整个读进内存。 */
async function sha512OfFile(path: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('base64');
}

/** 解析一份更新清单，返回被引用文件与格式问题（不核对实际字节）。 */
function parseManifest(name: string, text: string): ManifestParseResult {
  const refs: ManifestRef[] = [];
  const problems: string[] = [];
  try {
    if (name.endsWith('.json')) {
      const doc = JSON.parse(text) as { downloadUrl?: unknown };
      if (typeof doc.downloadUrl !== 'string' || doc.downloadUrl.length === 0) {
        problems.push(`${name} 缺少 downloadUrl`);
        return { refs, problems };
      }
      refs.push({ url: nameFromDownloadUrl(doc.downloadUrl) });
      return { refs, problems };
    }
    const doc = YAML.parse(text) as { files?: unknown } | null;
    if (!doc || !Array.isArray(doc.files)) {
      problems.push(`${name} 缺少 files 列表`);
      return { refs, problems };
    }
    for (const entry of doc.files as Array<Record<string, unknown>>) {
      if (typeof entry?.url !== 'string') {
        problems.push(`${name} 存在缺少 url 的条目`);
        continue;
      }
      const ref: ManifestRef = { url: entry.url };
      if (typeof entry.sha512 === 'string') ref.sha512 = entry.sha512;
      if (typeof entry.size === 'number') ref.size = entry.size;
      refs.push(ref);
    }
  } catch {
    problems.push(`${name} 不是合法的 ${name.endsWith('.json') ? 'JSON' : 'YAML'} 文件`);
  }
  return { refs, problems };
}

export class ReleaseService {
  private readonly releasesDir: string;
  private readonly stagingRoot: string;

  constructor(releasesDir: string, stagingRoot: string) {
    this.releasesDir = releasesDir;
    this.stagingRoot = stagingRoot;
    mkdirSync(this.releasesDir, { recursive: true });
    mkdirSync(this.stagingRoot, { recursive: true });
    this.cleanupStale();
  }

  // ---- 暂存会话 ----

  createStage(): string {
    const token = randomUUID().replace(/-/g, '');
    mkdirSync(join(this.stagingRoot, token), { recursive: true });
    this.writeIndex(token, []);
    return token;
  }

  private stageDir(token: string): string {
    if (!TOKEN_PATTERN.test(token)) fail('非法暂存令牌');
    const dir = join(this.stagingRoot, token);
    if (!existsSync(dir)) fail('暂存会话不存在或已过期，请重新上传');
    return dir;
  }

  private indexFile(token: string): string {
    return join(this.stageDir(token), '.index.json');
  }

  private writeIndex(token: string, files: StagedFile[]): void {
    writeFileSync(this.indexFile(token), JSON.stringify(files), 'utf8');
  }

  listStaged(token: string): StagedFile[] {
    const file = this.indexFile(token);
    if (!existsSync(file)) return [];
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StagedFile[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  /** 流式写入一个 part：计数 + sha512 + 体积上限，成功后才改名为正式暂存文件。 */
  async stageFile(token: string, filename: string, body: Readable): Promise<StagedFile> {
    const dir = this.stageDir(token);
    const name = assertSafeFileName(filename);
    const tmpPath = join(dir, `${name}.part`);
    const finalPath = join(dir, name);
    let written = 0;
    const hash = createHash('sha512');
    const guard = new Transform({
      transform: (chunk: Buffer, _enc, callback) => {
        written += chunk.length;
        if (written > MAX_FILE_BYTES) {
          callback(new BusinessException(ErrorCode.RELEASE_PUBLISH_FAILED, `文件 ${name} 超过 2GB 上限`));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(body, guard, createWriteStream(tmpPath));
    renameSync(tmpPath, finalPath);
    const staged: StagedFile = { name, size: written, sha512: hash.digest('base64') };
    this.writeIndex(token, [...this.listStaged(token).filter((item) => item.name !== name), staged]);
    return staged;
  }

  cancelStage(token: string): void {
    rmSync(this.stageDir(token), { recursive: true, force: true });
  }

  private cleanupStale(): void {
    try {
      for (const entry of readdirSync(this.stagingRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = join(this.stagingRoot, entry.name);
        try {
          if (Date.now() - statSync(dir).mtimeMs > STAGE_TTL_MS) {
            rmSync(dir, { recursive: true, force: true });
          }
        } catch {
          // 单个会话清理失败不影响其它会话
        }
      }
    } catch {
      // 首次启动目录为空
    }
  }

  // ---- 提交 ----

  async commit(token: string): Promise<CommitResult> {
    const dir = this.stageDir(token);
    const staged = this.listStaged(token);
    if (staged.length === 0) fail('暂存会话为空，没有需要发布的文件');

    const stagedMap = new Map(staged.map((file) => [file.name, file]));
    const publishedStates = new Map<string, 'ok' | 'missing' | 'mismatch'>();
    const invalid: string[] = [];
    const missing: string[] = [];
    const mismatch: string[] = [];

    for (const name of MANIFEST_NAMES) {
      if (!stagedMap.has(name)) continue;
      const { refs, problems } = parseManifest(name, readFileSync(join(dir, name), 'utf8'));
      invalid.push(...problems);
      for (const ref of refs) {
        try {
          assertSafeFileName(ref.url);
        } catch {
          invalid.push(`${name} 引用了非法文件名: ${ref.url || '(空)'}`);
          continue;
        }
        const target = stagedMap.get(ref.url);
        if (!target) {
          // 不在本批次里：若线上已有同名同内容文件则视为已就位，只有缺失或内容不一致才拦下。
          const state = await this.publishedState(ref, publishedStates);
          if (state === 'missing' && !missing.includes(ref.url)) missing.push(ref.url);
          if (state === 'mismatch' && !mismatch.includes(ref.url)) mismatch.push(ref.url);
          continue;
        }
        if (ref.sha512 != null && ref.sha512 !== target.sha512) {
          if (!mismatch.includes(ref.url)) mismatch.push(ref.url);
        } else if (ref.size != null && ref.size !== target.size) {
          if (!mismatch.includes(ref.url)) mismatch.push(ref.url);
        }
      }
    }

    const problems: string[] = [];
    if (invalid.length) problems.push(`清单格式错误: ${invalid.join('、')}`);
    if (missing.length) problems.push(`清单引用但未上传且线上不存在: ${missing.join('、')}`);
    if (mismatch.length) problems.push(`sha512 / 大小不一致: ${mismatch.join('、')}`);
    if (problems.length) fail(problems.join('；'));

    const ordered = commitOrder(staged.map((file) => file.name));
    for (const name of ordered) {
      const from = join(dir, name);
      const to = join(this.releasesDir, name);
      try {
        renameSync(from, to);
      } catch (err) {
        // 跨设备（EXDEV）场景退化为复制 + 删除，仍保证清单最后落位
        if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
        copyFileSync(from, to);
        unlinkSync(from);
      }
    }
    rmSync(dir, { recursive: true, force: true });
    return { files: ordered };
  }

  /**
   * 清单引用但不在本批次的上传文件：发布目录已有同名文件且 size / sha512 与清单一致，
   * 视为已就位。这样安装包先分批上传、最后单独修正更新清单时不必整批重传。
   */
  private async publishedState(
    ref: ManifestRef,
    cache: Map<string, 'ok' | 'missing' | 'mismatch'>,
  ): Promise<'ok' | 'missing' | 'mismatch'> {
    const cached = cache.get(ref.url);
    if (cached) return cached;
    const path = join(this.releasesDir, ref.url);
    let state: 'ok' | 'missing' | 'mismatch' = 'ok';
    if (!existsSync(path)) {
      state = 'missing';
    } else {
      const size = statSync(path).size;
      if (ref.size != null && ref.size !== size) {
        state = 'mismatch';
      } else if (ref.sha512 != null && (await sha512OfFile(path)) !== ref.sha512) {
        state = 'mismatch';
      }
    }
    cache.set(ref.url, state);
    return state;
  }

  // ---- 目录浏览 / 删除 ----

  list(): ReleaseFileVO[] {
    return readdirSync(this.releasesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && !entry.name.startsWith('.'))
      .map((entry) => {
        const stat = statSync(join(this.releasesDir, entry.name));
        return {
          name: entry.name,
          size: stat.size,
          mtime: stat.mtimeMs,
          url: `/uploads/releases/${encodeURIComponent(entry.name)}`,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  remove(name: string): void {
    const safe = assertSafeFileName(name);
    for (const manifest of MANIFEST_NAMES) {
      const path = join(this.releasesDir, manifest);
      if (!existsSync(path)) continue;
      const { refs, problems } = parseManifest(manifest, readFileSync(path, 'utf8'));
      if (problems.length > 0) console.warn(`发布清单解析异常, manifest=${manifest}: ${problems.join('; ')}`);
      if (refs.some((ref) => ref.url === safe)) {
        fail(`文件 ${safe} 仍被 ${manifest} 引用，请先发布新的更新清单`);
      }
    }
    const path = join(this.releasesDir, safe);
    if (!existsSync(path)) fail(`文件不存在: ${safe}`);
    unlinkSync(path);
  }
}
