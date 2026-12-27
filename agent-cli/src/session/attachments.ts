import fs from 'node:fs';
import path from 'node:path';
import { CliError } from '../util/exit-codes';
import { formatSize } from '../util/format-size';

/** 待发附件：登记后随下一条消息发出。path 是 realpath 后的本机绝对路径。 */
export interface PendingAttachment {
  path: string;
  name: string;
  size: number;
}

export type NormalizeResult =
  | { ok: true; item: PendingAttachment }
  | { ok: false; input: string; reason: string };

/** 上传 / 引用解析后的单文件结果（prepareAttachments 的产物）。 */
export interface PreparedRef {
  path: string;
  name: string;
}

export interface PrepareFailure {
  name: string;
  reason: string;
}

export interface PrepareResult {
  refs: PreparedRef[];
  failures: PrepareFailure[];
}

/**
 * 把 `/attach` 的参数串切成路径数组。
 *
 * 分词规则（技术方案 2026-12-26 §4.1）：
 * - 引号外的空白是分隔符；`"…"` / `'…'` 内的空白与另一种引号是普通字符，引号本身去掉。
 * - 引号外的反斜杠只在后跟 `\`、`"`、`'`、空格、Tab 时是转义（对应 bash / zsh 拖入
 *   文件产生的 `My\ Files/a.png`）；其余情况保留原样，`C:\Users\me\a.png` 不受影响。
 * - 不解释 `\n`、`\t` 等转义序列；未闭合的引号按「到行尾都在引号内」处理。
 */
export function splitAttachArgs(input: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  const pushToken = () => {
    if (hasToken) out.push(cur);
    cur = '';
    hasToken = false;
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote != null) {
      // 引号内：另一种引号与反斜杠都是普通字符；闭合引号本身去掉
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
        hasToken = true;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      const next = input[i + 1];
      if (next === '\\' || next === '"' || next === "'" || next === ' ' || next === '\t') {
        cur += next;
        hasToken = true;
        i++;
        continue;
      }
    }
    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  pushToken();
  return out;
}

/**
 * MSYS2 / Git Bash 拖入的 `/c/Users/…` 转成 `C:\Users\…`。
 * 只在 Windows 且带 MSYSTEM 环境变量时生效（cmd / PowerShell 下 `/c/…` 按字面处理），
 * 否则 Node 会把 `/c/Users` 解析成当前盘符根下的 `\c\Users`，登记必失败。
 */
function convertMsysPath(p: string, platform: string, msystem: string | undefined): string {
  if (platform !== 'win32' || !msystem) return p;
  const m = /^\/([a-zA-Z])\/(.+)$/.exec(p);
  if (!m) return p;
  return `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
}

/**
 * 展开 `~`、按 cwd 解析相对路径、stat + realpath；失败给出中文原因。
 * realpath 把符号链接解析到真实文件：LOCAL read_file 的 assertNotSymlink 拒绝软链，
 * 引用真实路径正好规避；name 与 size 也都取真实路径上的。
 */
export async function normalizeAttachPath(
  input: string,
  deps: { cwd: string; home: string; platform?: string; msystem?: string },
): Promise<NormalizeResult> {
  const fail = (reason: string): NormalizeResult => ({ ok: false, input, reason });
  const trimmed = input.trim();
  if (!trimmed) return fail('路径为空');
  const platform = deps.platform ?? process.platform;
  const msystem = deps.msystem ?? process.env.MSYSTEM;
  let p = convertMsysPath(trimmed, platform, msystem);
  if (p === '~' || p.startsWith('~/')) {
    p = path.join(deps.home, p.slice(1));
  } else if (p.startsWith('~\\') && platform === 'win32') {
    p = path.join(deps.home, p.slice(1));
  }
  const abs = path.resolve(deps.cwd, p);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(abs);
  } catch {
    return fail('文件不存在或不是普通文件');
  }
  if (!stat.isFile()) return fail('文件不存在或不是普通文件');
  try {
    const real = await fs.promises.realpath(abs);
    return {
      ok: true,
      item: { path: real, name: path.basename(real), size: stat.size },
    };
  } catch {
    // realpath 失败（Windows 上罕见）：stat 已确认存在，直接用解析后的绝对路径
    return { ok: true, item: { path: abs, name: path.basename(abs), size: stat.size } };
  }
}

/** 与桌面 uploadPendingFiles 同一规则：有正文则换行追加，多个引用以空格相连。 */
export function buildAttachedMessage(text: string, refs: readonly string[]): string {
  if (refs.length === 0) return text;
  const joined = refs.map((r) => `@{${r}}@`).join(' ');
  return text ? `${text}\n${joined}` : joined;
}

/** `/attach` 无参数时的列表回显。 */
export function formatAttachList(items: readonly PendingAttachment[]): string {
  if (items.length === 0) return '(没有待发附件)';
  const rows = items
    .map((item, i) => `  ${i + 1}. ${item.name}  (${formatSize(item.size)})\n     ${item.path}`)
    .join('\n');
  return `待发附件 ${items.length} 个，随下一条消息发送：\n${rows}`;
}

/**
 * 进程内的待发附件列表：序号从 1 开始，只在内存里（进程退出即清空）。
 * 同一路径重复登记返回 false；去重键在 win32 / darwin 上不区分大小写。
 */
export class PendingAttachments {
  private readonly items: PendingAttachment[] = [];
  private readonly caseInsensitive: boolean;

  constructor(opts?: { caseInsensitive?: boolean }) {
    this.caseInsensitive = Boolean(opts?.caseInsensitive);
  }

  private keyOf(p: string): string {
    return this.caseInsensitive ? p.toLowerCase() : p;
  }

  get size(): number {
    return this.items.length;
  }

  add(item: PendingAttachment): boolean {
    const key = this.keyOf(item.path);
    if (this.items.some((it) => this.keyOf(it.path) === key)) return false;
    this.items.push(item);
    return true;
  }

  list(): readonly PendingAttachment[] {
    return [...this.items];
  }

  /** 移除第 index 个（1 起）；越界返回 null。 */
  remove(index: number): PendingAttachment | null {
    const i = index - 1;
    if (!Number.isInteger(i) || i < 0 || i >= this.items.length) return null;
    return this.items.splice(i, 1)[0] ?? null;
  }

  /** 取走全部待发附件（发送前调用）；发送失败用 restore 放回。 */
  drain(): PendingAttachment[] {
    return this.items.splice(0, this.items.length);
  }

  restore(items: readonly PendingAttachment[]): void {
    // 保持登记顺序：按原列表顺序回填
    for (const item of [...items].reverse()) {
      const key = this.keyOf(item.path);
      if (this.items.some((it) => this.keyOf(it.path) === key)) continue;
      this.items.unshift(item);
    }
  }

  clear(): PendingAttachment[] {
    return this.items.splice(0, this.items.length);
  }
}

interface UploadConfigCache {
  maxBytes?: number;
  resolved: boolean;
}

/**
 * CLOUD 附件上传编排：逐个上传、单文件失败只记原因不阻断；发送前按服务端配置
 * 做大小预检（服务端先把文件读进内存再校验，不预检会让超限文件白传一遍）。
 * LOCAL 不经过这里（chat.ts 的 prepareAttachments 直接返回本机路径）。
 */
export async function uploadAttachments(
  items: readonly PendingAttachment[],
  deps: {
    sessionId: number;
    upload: (absPath: string) => Promise<{ absolutePath: string }>;
    maxBytes: () => Promise<number | undefined>;
  },
): Promise<PrepareResult> {
  const refs: PreparedRef[] = [];
  const failures: PrepareFailure[] = [];
  const cache: UploadConfigCache = { resolved: false };
  const maxBytesOf = async (): Promise<number | undefined> => {
    if (cache.resolved) return cache.maxBytes;
    cache.resolved = true;
    try {
      cache.maxBytes = await deps.maxBytes();
    } catch {
      cache.maxBytes = undefined;   // 取不到配置：跳过预检，交给服务端校验
    }
    return cache.maxBytes;
  };
  const limitMb = (limit: number): number =>
    // 展示口径与 chat.ts 的预检来源一致：maxSizeMb 是整数 MB；字节换算回 MB 时向上取整，
    // 避免「配置 1MB、按字节是 1048576、floor 后显示 0MB」的怪文案
    Math.max(1, Math.ceil(limit / (1024 * 1024)));
  for (const item of items) {
    const limit = await maxBytesOf();
    if (limit != null && item.size > limit) {
      failures.push({ name: item.name, reason: `文件大小超过限制: ${limitMb(limit)}MB` });
      continue;
    }
    try {
      const uploaded = await deps.upload(item.path);
      refs.push({ path: uploaded.absolutePath, name: item.name });
    } catch (err) {
      failures.push({ name: item.name, reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return { refs, failures };
}

/** 发送前的会话守卫：没有就绪的会话时不能上传。 */
export function requireUploadSession(sessionId: number | undefined | null): number {
  if (sessionId == null || !Number.isFinite(sessionId) || sessionId <= 0) {
    throw new CliError('会话未就绪，无法上传附件。');
  }
  return sessionId;
}
