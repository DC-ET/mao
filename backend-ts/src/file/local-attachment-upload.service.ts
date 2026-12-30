import { randomUUID } from 'node:crypto';
import { createReadStream, type ReadStream } from 'node:fs';
import { chmod, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import type { SendDownloadTicketService } from './send-download-ticket.service.js';
import type { RemoteFileProxyService } from './remote-file-proxy.service.js';

/** 附件暂存票据有效期（技术方案 2026-12-29 §4.1.1）：必须显著大于 attachment_upload WS 超时 600s。 */
export const LOCAL_ATTACHMENT_TICKET_TTL_MS = 30 * 60 * 1000;
/** per-user 在途上传上限。 */
export const LOCAL_ATTACHMENT_MAX_INFLIGHT_PER_USER = 2;
/** 残留暂存清扫阈值。 */
export const LOCAL_ATTACHMENT_STALE_MS = 60 * 60 * 1000;
/** 上传配置取不到 / 非正数时的兜底上限（与设备端 DEFAULT_MAX_SIZE_MB 同值）。 */
export const LOCAL_ATTACHMENT_DEFAULT_MAX_SIZE_MB = 100;

interface StagedAttachment {
  userId: number;
  stagingPath: string;
  size: number;
  createdAt: number;
}

export interface StagedAttachmentHandle {
  stagingPath: string;
  size: number;
}

export interface LocalAttachmentUploadServiceOptions {
  stagingRoot?: string;
  now?: () => number;
  /** 后台上传配置的单文件上限（MB）；取不到 / 非正数回落默认 100。 */
  getMaxSizeMb?: () => Promise<number | undefined>;
  defaultMaxSizeMb?: number;
}

/**
 * LOCAL 会话浏览器端附件中继（技术方案 2026-12-29 §4.1.1）：
 * 服务端落盘暂存 → 签短时 HMAC 票据 URL → 经 WS `op='attachment_upload'` 委托绑定设备流式拉取并写入
 * `~/.mao/attachments/<hostKey>/<sessionId>/` → 回传绝对路径 → finally 清理暂存。
 * 镜像 LocalWorkspaceUploadService 的暂存 / 票据 / 清理 / 在途上限口径（同样假设当前单活实例部署）。
 */
export class LocalAttachmentUploadService {
  private readonly stagedUploads = new Map<string, StagedAttachment>();
  /** uploadId → 已打开的下载流（清理暂存前必须先 destroy，避免流把文件送完）。 */
  private readonly activeStreams = new Map<string, Set<ReadStream>>();
  private readonly inFlightByUser = new Map<number, number>();
  private readonly stagingRoot: string;
  private readonly now: () => number;
  private readonly defaultMaxSizeMb: number;

  constructor(
    private readonly remoteFileProxy: Pick<RemoteFileProxyService, 'execute'>,
    private readonly tickets: Pick<SendDownloadTicketService, 'issue' | 'verify'>,
    private readonly apiPrefix: string,
    private readonly options: LocalAttachmentUploadServiceOptions = {},
  ) {
    this.stagingRoot = options.stagingRoot ?? join(tmpdir(), 'mao-local-attachment-upload');
    this.now = options.now ?? (() => Date.now());
    this.defaultMaxSizeMb = options.defaultMaxSizeMb ?? LOCAL_ATTACHMENT_DEFAULT_MAX_SIZE_MB;
  }

  async upload(
    session: Session,
    file: { filename: string; bytes: Buffer },
  ): Promise<{ absolutePath: string; fileName: string }> {
    if (session.executionMode !== 'LOCAL') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '仅本地任务支持该上传入口');
    }
    const sessionId = session.id;
    if (typeof sessionId !== 'number' || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '会话无效');
    }
    if (!file || !Buffer.isBuffer(file.bytes) || file.bytes.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件为空');
    }
    const maxSizeMb = await this.resolveMaxSizeMb();
    if (file.bytes.length > maxSizeMb * 1024 * 1024) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `文件超过 ${maxSizeMb}MB 限制`);
    }

    const userId = session.userId;
    if ((this.inFlightByUser.get(userId) ?? 0) >= LOCAL_ATTACHMENT_MAX_INFLIGHT_PER_USER) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '上传任务过多，请稍后重试');
    }
    this.inFlightByUser.set(userId, (this.inFlightByUser.get(userId) ?? 0) + 1);
    await this.sweepStale();

    const uploadId = randomUUID();
    const stagingDir = join(this.stagingRoot, uploadId);
    let registered = false;
    try {
      await this.ensureStagingRoot();
      await mkdir(stagingDir, { recursive: true, mode: 0o700 });
      const stagingPath = join(stagingDir, '0.bin');
      await writeFile(stagingPath, file.bytes);
      this.stagedUploads.set(uploadId, {
        userId,
        stagingPath,
        size: file.bytes.length,
        createdAt: this.now(),
      });
      registered = true;

      const base = this.apiPrefix.replace(/\/+$/, '');
      const { ticket } = this.tickets.issue(uploadId, userId);
      const url = `${base}/v1/files/local-attachment-staged`
        + `?id=${encodeURIComponent(uploadId)}&ticket=${encodeURIComponent(ticket)}`;
      const data = await this.remoteFileProxy.execute(session, 'attachment_upload', {
        sessionId,
        fileName: file.filename,
        size: file.bytes.length,
        url,
        maxSizeMb,
      });
      const result = data as { absolutePath?: unknown; fileName?: unknown } | null | undefined;
      const absolutePath = typeof result?.absolutePath === 'string' ? result.absolutePath : '';
      const fileName = typeof result?.fileName === 'string' ? result.fileName : '';
      if (absolutePath.length === 0 || fileName.length === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '操作返回异常');
      }
      return { absolutePath, fileName };
    } finally {
      if (registered) this.stagedUploads.delete(uploadId);
      // 先断开活动下载流再删暂存（超时/取消后不能让已打开的流继续把整份文件送完）
      this.destroyActiveStreams(uploadId);
      await rm(stagingDir, { recursive: true, force: true }).catch((e: unknown) => {
        // 删不掉（例如 Windows 进程仍占用）时保留日志；孤儿目录由 sweepStale 1 小时后兜底清理
        console.warn(`[local-attachment] 暂存清理失败 uploadId=${uploadId}: ${(e as Error).message}`);
      });
      const next = (this.inFlightByUser.get(userId) ?? 1) - 1;
      if (next <= 0) this.inFlightByUser.delete(userId);
      else this.inFlightByUser.set(userId, next);
    }
  }

  /**
   * 凭证下载端点的校验入口（§4.1.2）：票据绑定 uploadId + 用户；任何一项不满足返回 null
   * （路由统一 403，不泄露 uploadId / 暂存路径）。
   */
  resolveStagedFile(id: string, ticket: string): StagedAttachmentHandle | null {
    if (id === '' || ticket === '') return null;
    const claims = this.tickets.verify(ticket);
    if (claims == null) return null;
    if (claims.fileId !== id) return null;
    const entry = this.stagedUploads.get(id);
    if (entry == null || claims.userId !== entry.userId) return null;
    return { stagingPath: entry.stagingPath, size: entry.size };
  }

  /**
   * 票据校验并打开暂存文件的只读流；登记进活动流表，供超时 / 清扫时主动 destroy
   *（POSIX 下 unlink 后已打开的 fd 仍可读完全文；Windows 下占用还会让 rm 失败并留下孤儿文件）。
   */
  openStagedStream(id: string, ticket: string): { stream: ReadStream; size: number } | null {
    const handle = this.resolveStagedFile(id, ticket);
    if (handle == null) return null;
    const stream = createReadStream(handle.stagingPath);
    let set = this.activeStreams.get(id);
    if (set == null) {
      set = new Set();
      this.activeStreams.set(id, set);
    }
    set.add(stream);
    const release = (): void => {
      const current = this.activeStreams.get(id);
      if (current == null) return;
      current.delete(stream);
      if (current.size === 0) this.activeStreams.delete(id);
    };
    stream.once('close', release);
    stream.once('error', release);
    return { stream, size: handle.size };
  }

  private destroyActiveStreams(id: string): void {
    const set = this.activeStreams.get(id);
    if (set == null) return;
    this.activeStreams.delete(id);
    for (const stream of set) stream.destroy();
  }

  /** 暂存根目录安全校验：拒符号链接/非目录/属主不符，权限收敛为 0700。 */
  private async ensureStagingRoot(): Promise<void> {
    try {
      const lst = await lstat(this.stagingRoot);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '上传暂存目录不可用');
      }
      if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '上传暂存目录不可用');
      }
      if ((lst.mode & 0o077) !== 0) await chmod(this.stagingRoot, 0o700).catch(() => undefined);
      return;
    } catch (e) {
      if (e instanceof BusinessException) throw e;
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '上传暂存目录不可用');
      }
    }
    await mkdir(this.stagingRoot, { recursive: true, mode: 0o700 });
    await chmod(this.stagingRoot, 0o700).catch(() => undefined);
  }

  /** 清理超过 1 小时的残留暂存（含重启后索引丢失的孤儿目录）。 */
  async sweepStale(nowMs: number = this.now()): Promise<void> {
    const expired: string[] = [];
    for (const [uploadId, entry] of this.stagedUploads) {
      if (nowMs - entry.createdAt >= LOCAL_ATTACHMENT_STALE_MS) expired.push(uploadId);
    }
    for (const uploadId of expired) {
      this.stagedUploads.delete(uploadId);
      this.destroyActiveStreams(uploadId);
      await rm(join(this.stagingRoot, uploadId), { recursive: true, force: true }).catch((e: unknown) => {
        console.warn(`[local-attachment] 过期暂存清理失败 uploadId=${uploadId}: ${(e as Error).message}`);
      });
    }
    let names: string[];
    try {
      names = await readdir(this.stagingRoot);
    } catch {
      return;
    }
    for (const name of names) {
      if (this.stagedUploads.has(name)) continue;
      const dir = join(this.stagingRoot, name);
      try {
        const lst = await lstat(dir);
        if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
        if (nowMs - lst.mtimeMs < LOCAL_ATTACHMENT_STALE_MS) continue;
        await rm(dir, { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[local-attachment] 孤儿暂存清理失败 dir=${name}: ${(e as Error).message}`);
        }
      }
    }
  }

  private async resolveMaxSizeMb(): Promise<number> {
    try {
      const raw = await this.options.getMaxSizeMb?.();
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    } catch {
      /* 配置读取失败：回落默认值，与设备同口径 */
    }
    return this.defaultMaxSizeMb;
  }
}
