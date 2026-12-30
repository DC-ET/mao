import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

/**
 * 浏览器端附件中继的设备端落盘（技术方案 2026-12-29 §4.2.2）：
 * 把服务端暂存的票据 URL 流式拉取到 `~/.mao/attachments/<hostKey>/<sessionId>/<sanitizedName>`，
 * 与桌面 `desktop/electron/chatAttachment.cjs` 的 `saveAttachmentFromUrlAsync` 同口径
 * （sanitize / 重名 -1 递增 / 大小与空 / tmp + rename / 固定落点）。两端改动需同步。
 */

const MAX_NAME_LENGTH = 100;
const FALLBACK_NAME = 'attachment';
const DEFAULT_MAX_SIZE_MB = 100;
/** 单次附件中继下载总时长上限，必须小于服务端 attachment_upload 的 600s 超时。 */
const DOWNLOAD_TOTAL_TIMEOUT_MS = 550_000;
const UNIQUE_NAME_MAX_ATTEMPTS = 10000;
const WINDOWS_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export interface AttachmentSaveParams {
  url: string;
  fileName: string;
  size: number;
  maxSizeMb?: number;
  sessionId: number;
  /** 设备当前连接的 API 基址（用于解析根相对 URL 与推导 hostKey）。 */
  apiBase?: string;
  /** 仅单测覆盖；缺省 os.homedir()。 */
  homeDir?: string;
  /** 仅单测覆盖：单次下载总时长上限（缺省 550s，小于服务端 600s 超时）。 */
  totalTimeoutMs?: number;
}

export type AttachmentSaveResult =
  | { ok: true; absolutePath: string; fileName: string }
  | { ok: false; error: string };

function truncateName(name: string): string {
  if (name.length <= MAX_NAME_LENGTH) return name;
  const ext = path.extname(name);
  if (ext.length >= MAX_NAME_LENGTH) return name.slice(0, MAX_NAME_LENGTH);
  const stem = name.slice(0, name.length - ext.length);
  return stem.slice(0, MAX_NAME_LENGTH - ext.length) + ext;
}

/** 文件名 sanitize：basename 化、剥控制字符、Windows 保留名加 `_`、超长截断（保留扩展名，总长 ≤100）。幂等。 */
export function sanitizeAttachmentName(raw: unknown): string {
  let name = String(raw ?? '');
  const segments = name.split(/[\\/]/);
  name = segments[segments.length - 1] ?? '';
  name = name.replace(CONTROL_CHARS, '');
  name = name.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!name) return FALLBACK_NAME;
  const stem = name.slice(0, name.length - path.extname(name).length);
  if (WINDOWS_RESERVED.test(stem)) {
    name = `_${name}`;
  }
  name = truncateName(name);
  name = name.replace(/[. ]+$/, '');
  if (!name) return FALLBACK_NAME;
  return name;
}

function isValidHostKey(hostKey: string): boolean {
  if (typeof hostKey !== 'string') return false;
  if (!hostKey || hostKey !== hostKey.trim()) return false;
  if (/[\\/]/.test(hostKey)) return false;
  if (hostKey === '.' || hostKey === '..') return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(hostKey)) return false;
  return true;
}

/** 由设备连接的 API 基址推导 hostKey：与桌面 `serverConfig.serverHostKey` 同口径（host 或 host_port）。 */
export function hostKeyFromBaseUrl(baseUrl: string): string {
  try {
    const url = new URL(baseUrl);
    const host = url.hostname || 'default';
    return url.port ? `${host}_${url.port}` : host;
  } catch {
    return 'default';
  }
}

export function resolveAttachmentTarget(
  homeDir: string,
  hostKey: string,
  sessionId: number,
  name: string,
): string {
  if (!isValidHostKey(hostKey)) throw new Error('服务器标识无效，无法确定附件目录');
  if (typeof sessionId !== 'number' || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
    throw new Error('会话无效');
  }
  const safeName = sanitizeAttachmentName(name);
  const home = path.resolve(String(homeDir || ''));
  let realHome = home;
  try {
    realHome = fs.realpathSync(home);
  } catch {
    /* home 不存在等异常交由后续写入报错 */
  }
  const maoDir = path.join(realHome, '.mao');
  if (fs.existsSync(maoDir) && !fs.statSync(maoDir).isDirectory()) {
    throw new Error('~/.mao 已存在且不是目录，请手动检查后重试');
  }
  const target = path.resolve(realHome, '.mao', 'attachments', hostKey, String(sessionId), safeName);
  const rel = path.relative(realHome, target);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error('附件目录必须位于 ~/.mao/attachments 下');
  }
  return target;
}

export function uniqueName(dir: string, name: string): string {
  if (!fs.existsSync(path.join(dir, name))) return name;
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let i = 1; i <= UNIQUE_NAME_MAX_ATTEMPTS; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!fs.existsSync(path.join(dir, candidate))) return candidate;
  }
  throw new Error('同名文件过多，请重命名后重试');
}

function resolveDownloadUrl(rawUrl: string, apiBase?: string): URL {
  const raw = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!raw) throw new Error('附件下载地址不合法');
  let parsed: URL;
  try {
    if (/^https?:\/\//i.test(raw)) parsed = new URL(raw);
    else if (typeof apiBase === 'string' && apiBase.length > 0) parsed = new URL(raw, apiBase);
    else parsed = new URL(raw);
  } catch {
    throw new Error('附件下载地址不合法');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('附件下载地址不合法');
  }
  return parsed;
}

function downloadAttachment(
  parsed: URL,
  destPath: string,
  limits: { size: number; maxBytes: number; maxSizeMb: number; totalTimeoutMs?: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    const client = parsed.protocol === 'https:' ? https : http;
    let settled = false;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    let abortActive: ((message: string) => void) | null = null;
    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (totalTimer != null) {
        clearTimeout(totalTimer);
        totalTimer = null;
      }
      if (err) reject(err);
      else resolve();
    };
    const req = client.get(parsed, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        finish(new Error('附件下载凭据无效或已过期'));
        return;
      }
      const out = fs.createWriteStream(destPath);
      let received = 0;
      let failed = false;
      const abort = (message: string): void => {
        if (failed) return;
        failed = true;
        res.destroy();
        out.destroy();
        finish(new Error(message));
      };
      abortActive = abort;
      res.on('data', (chunk: Buffer) => {
        if (failed) return;
        received += chunk.length;
        if (received > limits.maxBytes) {
          abort(`文件超过 ${limits.maxSizeMb}MB 限制`);
          return;
        }
        if (received > limits.size) {
          abort('附件内容不完整');
          return;
        }
        if (!out.write(chunk)) {
          res.pause();
          out.once('drain', () => res.resume());
        }
      });
      res.on('end', () => {
        if (failed) return;
        if (received !== limits.size) {
          abort('附件内容不完整');
          return;
        }
        out.end(() => finish());
      });
      res.on('error', () => abort('附件下载失败'));
      out.on('error', (e: Error) => abort(e?.message || '附件下载失败'));
    });
    req.setTimeout(120_000, () => req.destroy(new Error('附件下载超时')));
    const totalTimeoutMs = typeof limits.totalTimeoutMs === 'number' && limits.totalTimeoutMs > 0
      ? limits.totalTimeoutMs
      : DOWNLOAD_TOTAL_TIMEOUT_MS;
    totalTimer = setTimeout(() => {
      if (settled) return;
      if (abortActive) abortActive('附件下载超时');
      else {
        req.destroy(new Error('附件下载超时'));
        finish(new Error('附件下载超时'));
      }
    }, totalTimeoutMs);
    req.on('error', (e: Error) => finish(e instanceof Error ? e : new Error('附件下载失败')));
  });
}

export async function saveAttachmentFromUrl(params: AttachmentSaveParams): Promise<AttachmentSaveResult> {
  try {
    if (typeof params.fileName !== 'string' || params.fileName.trim() === '') {
      return { ok: false, error: '文件名无效' };
    }
    if (typeof params.sessionId !== 'number' || !Number.isSafeInteger(params.sessionId) || params.sessionId <= 0) {
      return { ok: false, error: '会话无效' };
    }
    const size = typeof params.size === 'number' && Number.isFinite(params.size) && params.size > 0
      ? params.size
      : NaN;
    if (!Number.isFinite(size)) return { ok: false, error: '文件为空，无法发送' };
    const maxSizeMb = typeof params.maxSizeMb === 'number' && Number.isFinite(params.maxSizeMb) && params.maxSizeMb > 0
      ? params.maxSizeMb
      : DEFAULT_MAX_SIZE_MB;
    if (size > maxSizeMb * 1024 * 1024) {
      return { ok: false, error: `文件超过 ${maxSizeMb}MB 限制` };
    }
    const homeDir = params.homeDir ?? os.homedir();
    const hostKey = hostKeyFromBaseUrl(params.apiBase ?? '');
    const target = resolveAttachmentTarget(homeDir, hostKey, params.sessionId, params.fileName);
    const dir = path.dirname(target);
    const finalName = uniqueName(dir, path.basename(target));
    const finalPath = path.join(dir, finalName);
    const url = resolveDownloadUrl(params.url, params.apiBase);
    await fsp.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${finalName}.mao-dl-${randomUUID()}`);
    try {
      await downloadAttachment(url, tmp, {
        size,
        maxBytes: maxSizeMb * 1024 * 1024,
        maxSizeMb,
        totalTimeoutMs: params.totalTimeoutMs,
      });
      await fsp.rename(tmp, finalPath);
      return { ok: true, absolutePath: finalPath, fileName: path.basename(finalPath) };
    } catch (e) {
      await fsp.rm(tmp, { force: true }).catch(() => undefined);
      return { ok: false, error: e instanceof Error ? e.message : '附件下载失败' };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : '附件下载失败' };
  }
}
