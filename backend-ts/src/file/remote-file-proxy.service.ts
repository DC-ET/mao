import { randomUUID } from 'node:crypto';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import { wsEvent } from '../session/ws/ws-event.js';
import type { StreamingWsRegistry } from '../session/ws/streaming-ws-registry.js';
import type { LocalToolSessionRegistry } from '../harness/local/local-tool-session-registry.js';

/** LOCAL 会话文件代理的读操作集合（技术方案 2026-11-17 §4.1）。bytes op P2 引入。 */
export type RemoteFileReadOp = 'list' | 'read' | 'search' | 'files';
/** LOCAL 会话文件管理写操作（技术方案 2026-12-28 §4.1.3）：六操作 + 上传。 */
export type RemoteFileWriteOp = 'mkdir' | 'write' | 'rename' | 'move' | 'delete' | 'copy' | 'upload';
export type RemoteAttachmentOp = 'attachment_upload';
/**
 * LOCAL 会话远程 Git 操作集合（技术方案 2026-12-30 §4.2）：读 + 写共 22 个，
 * 设备端复用既有 preload git 桥执行，读写共用 `git_op` 单一能力位。
 */
export type RemoteGitOp =
  | 'git_repos' | 'git_status' | 'git_status_refresh' | 'git_file_diff' | 'git_log'
  | 'git_commit_files' | 'git_commit_file_diff' | 'git_branch_compare' | 'git_branch_compare_file_diff'
  | 'git_branches' | 'git_stashes' | 'git_remotes' | 'git_commit_input'
  | 'git_commit' | 'git_pull' | 'git_push' | 'git_fetch' | 'git_switch_branch'
  | 'git_stash_op' | 'git_discard' | 'git_stage' | 'git_unstage';
export type RemoteFileOp = RemoteFileReadOp | RemoteFileWriteOp | RemoteAttachmentOp | RemoteGitOp;

/** git_* 前缀判定：能力位、文案档位、结果归一化共用。 */
export function isGitRemoteOp(op: RemoteFileOp): op is RemoteGitOp {
  return op.startsWith('git_');
}

const REMOTE_FILE_WRITE_OPS: ReadonlySet<string> = new Set([
  'mkdir', 'write', 'rename', 'move', 'delete', 'copy', 'upload',
]);

/** 写 op（含上传）：走 `file_op_write` 能力声明与独立超时档；attachment_upload 不算 workspace 写 op。 */
export function isWriteRemoteFileOp(op: RemoteFileOp): op is RemoteFileWriteOp {
  return REMOTE_FILE_WRITE_OPS.has(op);
}

export type RemoteFileCapability = 'file_op' | 'file_op_write' | 'attachment_upload' | 'git_op';

/** 每类 op 需要设备显式声明的能力位（技术方案 2026-12-29 §4.1.3）。 */
export function requiredFileCapability(op: RemoteFileOp): RemoteFileCapability {
  if (op === 'attachment_upload') return 'attachment_upload';
  if (isGitRemoteOp(op)) return 'git_op';
  return isWriteRemoteFileOp(op) ? 'file_op_write' : 'file_op';
}

/** 设备回帧允许透传的错误码白名单（技术方案 2026-12-28 §4.1.3-5）：防 1001 等被映射成 401。 */
export const REMOTE_FILE_ERROR_CODES = new Set([2001, 3045, 1002]);


interface PendingFileOp {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  /** 请求实际下发到的连接：断线 failAllForSocket 只失败该连接的请求（连接交接不误杀）。 */
  socket: { id: string } | null;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * 超时档位（D9）：search 的设备端 BFS 有界但大目录可能秒级，单独放宽；写 op 含盘上 IO 单独分档。
 * git_* 档位按典型耗时设定（非各段设备命令 60s 上限求和）；极端挂满时服务端先超时，前端预算仍大于服务端（§9-5 同类开放问题）。
 */
const OP_TIMEOUT_MS: Record<RemoteFileOp, number> = {
  list: 15_000,
  read: 15_000,
  files: 15_000,
  search: 30_000,
  mkdir: 30_000,
  write: 30_000,
  rename: 30_000,
  move: 60_000,
  delete: 60_000,
  copy: 300_000,
  upload: 600_000,
  attachment_upload: 600_000,
  // Git op 超时档（技术方案 2026-12-30 §4.2）：必须严格小于前端对应端点 axios timeout（§4.4.3）。
  git_repos: 45_000,
  git_status: 20_000,
  git_status_refresh: 140_000,
  git_file_diff: 20_000,
  git_log: 20_000,
  git_commit_files: 20_000,
  git_commit_file_diff: 20_000,
  git_branch_compare: 25_000,
  git_branch_compare_file_diff: 20_000,
  git_branches: 20_000,
  git_stashes: 20_000,
  git_remotes: 20_000,
  git_commit_input: 30_000,
  git_commit: 90_000,
  git_pull: 120_000,
  git_push: 120_000,
  git_fetch: 120_000,
  git_switch_branch: 90_000,
  git_stash_op: 60_000,
  git_discard: 60_000,
  git_stage: 45_000,
  git_unstage: 45_000,
};

const DISPATCH_MESSAGES: Record<'read' | 'write' | 'attachment' | 'git', Record<'cliOnly' | 'noCapable' | 'offline', string>> = {
  read: {
    cliOnly: '该任务由终端 CLI（mao-agent）执行，当前版本暂不支持远程浏览本地文件，请升级 mao-agent 后重试',
    noCapable: '执行端客户端不支持远程浏览本地文件，请升级桌面客户端或 mao-agent 后重试',
    offline: '执行端设备「{deviceName}」已离线，无法浏览本地文件',
  },
  write: {
    cliOnly: '该任务由终端 CLI（mao-agent）执行，当前版本暂不支持远程管理本地文件，请升级 mao-agent 后重试',
    noCapable: '执行端客户端版本过旧，暂不支持远程管理本地文件，请升级桌面客户端或 mao-agent 后重试',
    offline: '执行端设备「{deviceName}」已离线，无法管理本地文件',
  },
  attachment: {
    cliOnly: '执行端版本过旧，暂不支持接收本地任务附件，请升级桌面客户端或 mao-agent 后重试',
    noCapable: '执行端版本过旧，暂不支持接收本地任务附件，请升级桌面客户端或 mao-agent 后重试',
    offline: '执行端设备「{deviceName}」已离线，无法接收本地任务附件',
  },
  git: {
    cliOnly: '该任务由终端 CLI（mao-agent）执行，暂不支持远程 Git 管理，请在桌面客户端打开该任务',
    noCapable: '执行端客户端版本过旧，暂不支持远程 Git 管理，请升级桌面客户端后重试',
    offline: '执行端设备「{deviceName}」已离线，无法查看本地 Git 信息',
  },
};

/** 未绑定会话的拒绝文案（对齐 2026-11-05 D15 文案体系）：不广播猜测执行端（D4）。 */
export const REMOTE_FILE_UNBOUND_MESSAGE = '该本地任务未登记执行端设备，请在桌面客户端打开一次完成登记';

export interface RemoteFileProxyDeps {
  wsRegistry: StreamingWsRegistry;
  localToolSessions: Pick<LocalToolSessionRegistry, 'resolveTarget'>;
}

/**
 * LOCAL 会话文件树远程代理（技术方案 2026-11-17）：
 * 浏览器 / 移动端对 LOCAL 会话的文件浏览请求经 WS 定向转发给会话绑定的执行端设备，
 * 设备端 renderer 复用既有 preload 文件原语执行后回传。请求-响应 + 超时 + 断线清理，
 * 机制镜像 LocalToolSessionRegistry 的工具委托，但走独立事件（file_op_request / file_op_result），
 * 不带审批语义、不进 ToolRegistry。
 */
export class RemoteFileProxyService {
  private readonly pending = new Map<string, PendingFileOp>();

  constructor(
    private readonly wsRegistry: StreamingWsRegistry,
    private readonly localToolSessions: Pick<LocalToolSessionRegistry, 'resolveTarget'>,
  ) {}

  /**
   * 代理一次文件浏览操作：解析会话绑定设备 → client-type 感知定向投递（D11）→ 等待回包
   * （D9 超时）→ 按 op 归一化为 CLOUD browse 端点的 DTO 形状（§4.1-5）。全部拒绝路径
   * 抛 BusinessException（中文文案，axios 拦截器可直接展示）。
   * 离线判定收敛在 sendToFileCapableDevice 的全存活连接扫描：不先用 hasDeviceConnection
   * （单执行连接槽口径）做预检——执行连接半死但同设备其它 electron 连接存活时会被误判离线。
   */
  async execute(session: Session, op: RemoteFileOp, params: Record<string, unknown>): Promise<unknown> {
    const target = await this.localToolSessions.resolveTarget(session.id ?? null);
    if (target == null || target.deviceId == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, REMOTE_FILE_UNBOUND_MESSAGE);
    }
    const deviceName = session.targetDeviceName ?? target.deviceId;
    const requestId = randomUUID();
    const event = wsEvent('file_op_request', session.id ?? null, {
      requestId,
      op,
      params,
      workspace: session.workspace,
    });
    const write = isWriteRemoteFileOp(op);
    const capability = requiredFileCapability(op);
    const dispatch = this.wsRegistry.sendToFileCapableDevice(target.userId, target.deviceId, event, capability);
    const messages = DISPATCH_MESSAGES[isGitRemoteOp(op) ? 'git' : op === 'attachment_upload' ? 'attachment' : write ? 'write' : 'read'];
    if (dispatch.status === 'cliOnly') {
      // 仅剩旧版 CLI（未声明能力）：升级提示而非「暂不支持」——升级即可用。
      // 注意 git_op 档的 cliOnly 语义不同（无 electron 仅 CLI 连接，含已声明 file_op 的现行 CLI，见 streaming-ws-registry）。
      throw new BusinessException(ErrorCode.PARAM_INVALID, messages.cliOnly);
    }
    if (dispatch.status === 'noCapable') {
      // 连接都在且都显式声明能力但无目标能力：客户端版本过旧（技术方案 2026-11-18 §4.1-4 / 2026-12-28 D3）
      throw new BusinessException(ErrorCode.PARAM_INVALID, messages.noCapable);
    }
    if (dispatch.status !== 'delivered') {
      // 设备无任何可写连接（离线 / 刚断开）：立即回错，不空等超时（镜像 local-tool-session-registry 的处理）
      throw new BusinessException(ErrorCode.PARAM_INVALID, messages.offline.replace('{deviceName}', deviceName));
    }
    const timeoutMs = OP_TIMEOUT_MS[op];
    const data = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new BusinessException(ErrorCode.PARAM_INVALID, `执行端设备响应超时（${Math.round(timeoutMs / 1000)} 秒），请稍后重试`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(requestId, { resolve, reject, socket: dispatch.socket, timer });
    });
    return this.normalizeResult(op, data, session);
  }

  /** 设备端回包入口（ws-handler 的 file_op_result 转发）：ok=false 时 data 为中文错误串，code 为白名单错误码。 */
  complete(requestId: string, ok: boolean, data: unknown, code?: number): void {
    const entry = this.pending.get(requestId);
    if (entry == null) return;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (ok) {
      entry.resolve(data);
      return;
    }
    const message = typeof data === 'string' && data.trim().length > 0 ? data : '执行端设备处理文件请求失败';
    if (typeof code === 'number' && REMOTE_FILE_ERROR_CODES.has(code)) {
      entry.reject(new BusinessException(code, message));
      return;
    }
    entry.reject(new BusinessException(ErrorCode.PARAM_INVALID, message));
  }

  /** 连接断开清理：只失败实际下发到该连接的请求（镜像 failAllForSocket 口径）。 */
  failAllForSocket(socket: { id: string } | null | undefined): void {
    if (socket == null) return;
    for (const [requestId, entry] of [...this.pending]) {
      if (entry.socket !== socket) continue;
      this.pending.delete(requestId);
      clearTimeout(entry.timer);
      entry.reject(new BusinessException(ErrorCode.PARAM_INVALID, '执行端设备连接已断开，请稍后重试'));
    }
  }

  /** 当前在途请求数（spec 断言用）。 */
  pendingSize(): number {
    return this.pending.size;
  }

  /**
   * 结果归一化（§4.1-5）：设备端 list-directory 条目时间字段是 mtime（epoch ms），
   * CLOUD DTO 是 mtimeMs；目录 / 搜索结果统一补 workspaceRoot（前端 getAbsolutePath 依赖）。
   * files（listWorkspaceFiles）返回数组与 CLOUD DTO 完全同形，仅包一层 { files }；
   * read（localReadFile）形状与 CLOUD FileContentDTO 一致，原样透传。
   */
  private normalizeResult(op: RemoteFileOp, data: unknown, session: Session): unknown {
    // Git op 结果原样透传（技术方案 2026-12-30 §4.1.2）：不做文件 op 的 list/search/files 归一。
    if (isGitRemoteOp(op)) return data;
    if (op === 'list' || op === 'search') {
      const raw = data as { entries?: unknown; truncated?: boolean } | null;
      const entries = Array.isArray(raw?.entries)
        ? (raw!.entries as Array<Record<string, unknown>>).map((entry) => {
          const { mtime, ...rest } = entry;
          return typeof mtime === 'number' ? { ...rest, mtimeMs: mtime } : entry;
        })
        : [];
      return { entries, truncated: raw?.truncated === true, workspaceRoot: session.workspace };
    }
    if (op === 'files') {
      return { files: Array.isArray(data) ? data : [] };
    }
    return data;
  }
}
