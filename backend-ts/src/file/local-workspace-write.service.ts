import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import type { ActivityService } from '../session/activity.service.js';
import type { RemoteFileWriteOp, RemoteFileProxyService } from './remote-file-proxy.service.js';
import { MAX_WRITE_CONTENT_BYTES, OP_LABEL } from './workspace-write.service.js';

const MAX_RELATIVE_PATH_LENGTH = 512;

export interface LocalWriteOptions {
  force?: boolean;
  overwrite?: boolean;
}

/**
 * LOCAL 工作区相对路径校验（技术方案 2026-12-28 §4.1.2，服务端唯一口径）：
 * `\` 归一为 `/`（D13 兼容 Windows listDirectory 返回值）；拒绝绝对路径 / 盘符 / NUL /
 * 空段 / `.` / `..` / 段内 `:`。单独的 `.` 表示工作区根。
 */
export function normalizeLocalRelativePath(input: unknown): string {
  if (typeof input !== 'string' || input.length === 0 || input.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不合法');
  }
  const normalized = input.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不合法');
  }
  if (normalized === '.') return '.';
  const segments = normalized.split('/');
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..' || seg.includes(':'))) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不合法');
  }
  return normalized;
}

/** 上传文件的相对路径：在路径校验基础上不允许整路径为 `.`（必须是文件路径而非目录根）。 */
export function normalizeUploadRelativePath(input: unknown): string {
  const normalized = normalizeLocalRelativePath(input);
  if (normalized === '.') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '文件路径不合法');
  }
  return normalized;
}

/** 改名的新名称：单段名称，拒 `/`、`\`、`:`、NUL（Windows 上 `\` 会被 path.join 当分隔符导致越界）。 */
export function assertLocalBaseName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || name.length === 0 || name !== name.trim()) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '名称不合法');
  }
  if (name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes(':') || name.includes('\0')) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '名称不合法');
  }
  if (Buffer.byteLength(name, 'utf8') > 255) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '名称过长');
  }
}

function isRootPath(path: string): boolean {
  return path === '.';
}

/**
 * LOCAL 会话文件管理六写操作（技术方案 2026-12-28 §4.1.2）：
 * 服务端只做路径语法 / 内容大小 / 根保护等前置校验，经 `RemoteFileProxyService`
 * 委托会话绑定的执行端设备在会话工作区内执行；成功后写 `file_user_write` 活动记录
 * （与 CLOUD `WorkspaceWriteService.record` 同形）。上传由 `LocalWorkspaceUploadService` 负责。
 */
export class LocalWorkspaceWriteService {
  constructor(
    private readonly remoteFileProxy: Pick<RemoteFileProxyService, 'execute'>,
    private readonly activityService: Pick<ActivityService, 'record'>,
  ) {}

  async mkdir(session: Session, userPath: string, opts?: LocalWriteOptions): Promise<{ path: string }> {
    const path = normalizeLocalRelativePath(userPath);
    return this.run(session, 'mkdir', { path }, opts?.force);
  }

  async write(
    session: Session,
    userPath: string,
    content: string | null | undefined,
    opts?: LocalWriteOptions,
  ): Promise<{ path: string }> {
    if (content != null && typeof content !== 'string') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件内容不合法');
    }
    const text = content ?? '';
    if (text.includes('\0')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件内容不能包含空字节');
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_WRITE_CONTENT_BYTES) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '文件内容超过 10MB');
    }
    const path = normalizeLocalRelativePath(userPath);
    return this.run(
      session,
      'write',
      { path, content: text, overwrite: opts?.overwrite === true },
      opts?.force,
    );
  }

  async rename(session: Session, userPath: string, newName: string, opts?: LocalWriteOptions): Promise<{ path: string }> {
    const path = normalizeLocalRelativePath(userPath);
    assertLocalBaseName(newName);
    if (isRootPath(path)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不能操作工作区根目录');
    }
    return this.run(session, 'rename', { path, newName }, opts?.force, (returned) => `${path} → ${returned}`);
  }

  async move(session: Session, from: string, to: string, opts?: LocalWriteOptions): Promise<{ path: string }> {
    const fromPath = normalizeLocalRelativePath(from);
    const toPath = normalizeLocalRelativePath(to);
    if (isRootPath(fromPath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不能操作工作区根目录');
    }
    return this.run(session, 'move', { from: fromPath, to: toPath }, opts?.force, (returned) => `${fromPath} → ${returned}`);
  }

  async delete(session: Session, userPath: string, opts?: LocalWriteOptions): Promise<{ path: string }> {
    const path = normalizeLocalRelativePath(userPath);
    if (isRootPath(path)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不能操作工作区根目录');
    }
    return this.run(session, 'delete', { path }, opts?.force);
  }

  async copy(session: Session, from: string, to: string, opts?: LocalWriteOptions): Promise<{ path: string }> {
    const fromPath = normalizeLocalRelativePath(from);
    const toPath = normalizeLocalRelativePath(to);
    if (isRootPath(fromPath)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不能操作工作区根目录');
    }
    return this.run(
      session,
      'copy',
      { from: fromPath, to: toPath, overwrite: opts?.overwrite === true },
      opts?.force,
      (returned) => `${fromPath} → ${returned}`,
    );
  }

  private async run(
    session: Session,
    op: RemoteFileWriteOp,
    params: Record<string, unknown>,
    force: boolean | undefined,
    targetOf: (returnedPath: string) => string = (returnedPath) => returnedPath,
  ): Promise<{ path: string }> {
    const data = await this.remoteFileProxy.execute(session, op, params);
    const path = (data as { path?: unknown } | null | undefined)?.path;
    if (typeof path !== 'string' || path.length === 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '操作返回异常');
    }
    const sessionId = session.id;
    if (sessionId != null && sessionId > 0) {
      const detail: { actor: 'user'; op: string; force?: true } = { actor: 'user', op };
      if (force) detail.force = true;
      await this.activityService.record(
        sessionId,
        'file_user_write',
        targetOf(path),
        `用户${OP_LABEL[op] ?? op}`,
        JSON.stringify(detail),
        'SUCCESS',
        null,
      );
    }
    return { path };
  }
}
