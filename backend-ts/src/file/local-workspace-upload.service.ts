import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import type { ActivityService } from '../session/activity.service.js';
import type { SendDownloadTicketService } from './send-download-ticket.service.js';
import type { RemoteFileProxyService } from './remote-file-proxy.service.js';
import { OP_LABEL } from './workspace-write.service.js';
import { normalizeLocalRelativePath, normalizeUploadRelativePath } from './local-workspace-write.service.js';

/** 上传暂存票据有效期（技术方案 2026-12-28 §4.5-4）：必须显著大于 upload WS 超时 600s。 */
export const LOCAL_UPLOAD_TICKET_TTL_MS = 30 * 60 * 1000;
/** per-user 在途上传上限（§4.5-3）。 */
export const LOCAL_UPLOAD_MAX_INFLIGHT_PER_USER = 2;
/** 残留暂存清扫阈值（§4.5-8）。 */
export const LOCAL_UPLOAD_STALE_MS = 60 * 60 * 1000;

export interface LocalUploadOptions {
  force?: boolean;
  overwrite?: boolean;
}

export interface LocalUploadFilePart {
  relativePath: string;
  bytes: Buffer;
}

interface StagedFile {
  relativePath: string;
  size: number;
  stagingPath: string;
}

interface StagedUpload {
  userId: number;
  files: StagedFile[];
  createdAt: number;
}

interface StagedFileHandle {
  stagingPath: string;
  size: number;
}

export interface LocalWorkspaceUploadServiceOptions {
  stagingRoot?: string;
  now?: () => number;
}

function joinRel(base: string, relativePath: string): string {
  return base === '.' ? relativePath : `${base}/${relativePath}`;
}

/**
 * LOCAL 会话文件上传（技术方案 2026-12-28 §4.5）：
 * 服务端落盘暂存 → 签短时 HMAC 票据 URL → 经 WS `op='upload'` 委托绑定设备流式拉取写盘 →
 * 回结果 → finally 清理暂存。暂存索引在进程内（当前单活蓝绿部署假设，见 §4.5-9）。
 */
export class LocalWorkspaceUploadService {
  private readonly stagedUploads = new Map<string, StagedUpload>();
  private readonly inFlightByUser = new Map<number, number>();
  private readonly stagingRoot: string;
  private readonly now: () => number;

  constructor(
    private readonly remoteFileProxy: Pick<RemoteFileProxyService, 'execute'>,
    private readonly activityService: Pick<ActivityService, 'record'>,
    private readonly tickets: Pick<SendDownloadTicketService, 'issue' | 'verify'>,
    private readonly apiPrefix: string,
    options: LocalWorkspaceUploadServiceOptions = {},
  ) {
    this.stagingRoot = options.stagingRoot ?? join(tmpdir(), 'mao-local-upload');
    this.now = options.now ?? (() => Date.now());
  }

  async upload(
    session: Session,
    dir: string | null | undefined,
    files: LocalUploadFilePart[],
    opts?: LocalUploadOptions,
  ): Promise<{ path: string }> {
    if (!Array.isArray(files) || files.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_MISSING, '缺少必要参数');
    }
    const normalizedDir = normalizeLocalRelativePath(dir == null || dir.trim() === '' ? '.' : dir);
    const normalizedFiles = files.map((file) => ({
      relativePath: normalizeUploadRelativePath(file.relativePath),
      bytes: file.bytes,
    }));
    const targets = normalizedFiles.map((file) => joinRel(normalizedDir, file.relativePath));
    if (!opts?.overwrite) {
      const seen = new Set<string>();
      for (const target of targets) {
        if (seen.has(target)) {
          throw new BusinessException(ErrorCode.WORKSPACE_TARGET_EXISTS, '目标已存在');
        }
        seen.add(target);
      }
    }
    for (let i = 0; i < targets.length; i += 1) {
      for (let j = i + 1; j < targets.length; j += 1) {
        const left = targets[i]!;
        const right = targets[j]!;
        if (left !== right && (right.startsWith(`${left}/`) || left.startsWith(`${right}/`))) {
          throw new BusinessException(ErrorCode.PARAM_INVALID, '上传路径互相冲突');
        }
      }
    }

    const userId = session.userId;
    if ((this.inFlightByUser.get(userId) ?? 0) >= LOCAL_UPLOAD_MAX_INFLIGHT_PER_USER) {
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
      const stagedFiles: StagedFile[] = [];
      for (let index = 0; index < normalizedFiles.length; index += 1) {
        const file = normalizedFiles[index]!;
        const stagingPath = join(stagingDir, `${index}.bin`);
        await writeFile(stagingPath, file.bytes);
        stagedFiles.push({ relativePath: file.relativePath, size: file.bytes.length, stagingPath });
      }
      this.stagedUploads.set(uploadId, {
        userId,
        files: stagedFiles,
        createdAt: this.now(),
      });
      registered = true;

      const base = this.apiPrefix.replace(/\/+$/, '');
      const filesParam = stagedFiles.map((file, index) => {
        const { ticket } = this.tickets.issue(`${uploadId}:${index}`, userId);
        const url = `${base}/v1/files/local-upload-staged`
          + `?id=${encodeURIComponent(uploadId)}&index=${index}&ticket=${encodeURIComponent(ticket)}`;
        return { relativePath: file.relativePath, size: file.size, url };
      });
      const data = await this.remoteFileProxy.execute(session, 'upload', {
        dir: normalizedDir,
        overwrite: opts?.overwrite === true,
        files: filesParam,
      });
      const path = (data as { path?: unknown } | null | undefined)?.path;
      if (typeof path !== 'string' || path.length === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '操作返回异常');
      }
      const sessionId = session.id;
      if (sessionId != null && sessionId > 0) {
        const detail: { actor: 'user'; op: string; force?: true } = { actor: 'user', op: 'upload' };
        if (opts?.force) detail.force = true;
        await this.activityService.record(
          sessionId,
          'file_user_write',
          path,
          `用户${OP_LABEL.upload ?? 'upload'}`,
          JSON.stringify(detail),
          'SUCCESS',
          null,
        );
      }
      return { path };
    } finally {
      if (registered) this.stagedUploads.delete(uploadId);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      const next = (this.inFlightByUser.get(userId) ?? 1) - 1;
      if (next <= 0) this.inFlightByUser.delete(userId);
      else this.inFlightByUser.set(userId, next);
    }
  }

  /**
   * 凭证下载端点的校验入口（§4.5-5）：票据签发格式 `fileId=uploadId:index`，绑定单文件 + 用户；
   * 任何一项不满足返回 null（路由统一 403，不泄露 uploadId / 暂存路径）。
   */
  resolveStagedFile(id: string, index: number, ticket: string): StagedFileHandle | null {
    if (id === '' || ticket === '' || !Number.isInteger(index) || index < 0) return null;
    const claims = this.tickets.verify(ticket);
    if (claims == null) return null;
    if (claims.fileId !== `${id}:${index}`) return null;
    const entry = this.stagedUploads.get(id);
    if (entry == null || claims.userId !== entry.userId) return null;
    const file = entry.files[index];
    if (file == null) return null;
    return { stagingPath: file.stagingPath, size: file.size };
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

  /** 清理超过 1 小时的残留暂存（含重启后索引丢失的孤儿目录；§4.5-8）。 */
  async sweepStale(nowMs: number = this.now()): Promise<void> {
    const expired: string[] = [];
    for (const [uploadId, entry] of this.stagedUploads) {
      if (nowMs - entry.createdAt >= LOCAL_UPLOAD_STALE_MS) expired.push(uploadId);
    }
    for (const uploadId of expired) {
      this.stagedUploads.delete(uploadId);
      await rm(join(this.stagingRoot, uploadId), { recursive: true, force: true }).catch(() => undefined);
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
        if (nowMs - lst.mtimeMs < LOCAL_UPLOAD_STALE_MS) continue;
        await rm(dir, { recursive: true, force: true });
      } catch {
        /* 并发已清理或权限异常：忽略，不影响本次上传 */
      }
    }
  }
}
