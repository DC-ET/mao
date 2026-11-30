/**
 * 待绑定消息（未绑定用户触发的消息）的统一生命周期策略。
 *
 * 飞书与钉钉共用同一套口径：
 * - 记录只在「绑定链接有效期 + 救援窗口」内可被 claim / 补投；
 * - 过期即 EXPIRED，不再进入任何恢复路径；
 * - 启动恢复只救「补投中断」（CLAIMED 卡住、或绑定成功但补投丢失），
 *   绝不在重启时给未绑定用户重发绑定卡，也绝不重跑超期消息。
 */

/** OAuth/ECP 绑定链接有效期：与 ECP state 的 STATE_EXPIRES_SECONDS=300 对齐。 */
export const ECP_BIND_LINK_TTL_MS = 5 * 60_000;

/** 密码绑定链接有效期：比 OAuth 宽（用户要打字），文案与 TTL 共用本常量。 */
export const PASSWORD_BIND_LINK_TTL_MS = 15 * 60_000;

/** 补投救援窗口：链接过期后再给这么久的「补投中断」救援时间，超过即 EXPIRED。 */
export const PENDING_RECOVER_GRACE_MS = 60 * 60_000;

/** CLAIMED 行超过该时长视为补投中断（进程崩溃/重启），可被恢复重放。 */
export const PENDING_CLAIM_STALE_MS = 10 * 60_000;

/** 终态（COMPLETED/FAILED/EXPIRED）行保留天数，超期删除。 */
export const PENDING_TERMINAL_RETENTION_DAYS = 30;

/** 补投幂等标记：写在会话 user 消息 metadata 上，恢复时据此跳过重复执行。 */
export const PENDING_BINDING_STATE_METADATA_KEY = 'pendingBindingState';

export type PendingBindingStatus = 'PENDING' | 'SENT' | 'CLAIMED' | 'COMPLETED' | 'FAILED' | 'EXPIRED';

export type PendingBindingAuthMode = 'oauth' | 'password';

/** 绑定链接有效期：OAuth/ECP 与密码两档。 */
export function bindLinkTtlMs(mode: PendingBindingAuthMode): number {
  return mode === 'password' ? PASSWORD_BIND_LINK_TTL_MS : ECP_BIND_LINK_TTL_MS;
}

/** 落库时写入的 expires_at：创建时刻 + 链接有效期。 */
export function bindLinkExpiresAt(nowMs: number, mode: PendingBindingAuthMode): Date {
  return new Date(nowMs + bindLinkTtlMs(mode));
}

/** 生命周期的统一行形状（两渠道 repository 映射到它）。 */
export interface PendingBindingLifecycleRow {
  id?: number;
  state: string;
  status?: string | null;
  /** 绑定链接/卡片有效期；存量行为 null 时按「已过期」处理。 */
  expiresAt?: string | null;
  updatedAt?: string | null;
}

function timeOf(value: string | null | undefined): number | null {
  if (value == null || value === '') return null;
  const ms = Date.parse(value.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : null;
}

/** 链接是否已过期（严格口径，用户可见的「链接已失效」）：供绑定预览/complete 使用。 */
export function isLinkExpired(row: PendingBindingLifecycleRow, nowMs: number = Date.now()): boolean {
  const expiresAt = timeOf(row.expiresAt);
  if (expiresAt == null) return true;
  return expiresAt <= nowMs;
}

/**
 * 记录是否已彻底死亡：链接过期后超过救援窗口。
 * PENDING（卡片未发出）与 SENT/CLAIMED（等待绑定）都适用。
 */
export function isPendingBindingDead(row: PendingBindingLifecycleRow, nowMs: number = Date.now()): boolean {
  const expiresAt = timeOf(row.expiresAt);
  if (expiresAt == null) return true;
  return expiresAt + PENDING_RECOVER_GRACE_MS < nowMs;
}

/** claim 口径：SENT 且未超过「有效期 + 救援窗口」。 */
export function isPendingBindingClaimable(row: PendingBindingLifecycleRow, nowMs: number = Date.now()): boolean {
  if (row.status !== 'SENT') return false;
  return !isPendingBindingDead(row, nowMs);
}

/** CLAIMED 是否卡住（补投中断）。 */
export function isStaleClaimed(row: PendingBindingLifecycleRow, nowMs: number = Date.now()): boolean {
  if (row.status !== 'CLAIMED') return false;
  const updatedAt = timeOf(row.updatedAt);
  if (updatedAt == null) return true;
  return updatedAt < nowMs - PENDING_CLAIM_STALE_MS;
}

/**
 * 恢复候选：启动/周期巡检需要处理的两种行。
 * - SENT 且仍在救援窗口内（可能「绑定成功但补投丢失」）
 * - CLAIMED 且卡住超过 PENDING_CLAIM_STALE_MS（补投中断）
 */
export function isPendingBindingRecoverable(row: PendingBindingLifecycleRow, nowMs: number = Date.now()): boolean {
  if (row.status === 'CLAIMED') return isStaleClaimed(row, nowMs) && !isPendingBindingDead(row, nowMs);
  if (row.status === 'SENT') return !isPendingBindingDead(row, nowMs);
  return false;
}

export type PendingRecoveryDecision = 'replay' | 'complete' | 'release' | 'expire' | 'skip';

/**
 * 恢复决策（纯函数，两渠道共用）：
 * - 已死（超过有效期 + 救援窗口）→ expire
 * - 补投已落库（幂等标记命中）→ complete（只收尾状态，不重复执行）
 * - 发送者已绑定 → replay（救回丢失的补投）
 * - 未绑定：CLAIMED 卡住 → release 回 SENT 等用户绑定；SENT → 不动（绝不重发卡片）
 */
export function decidePendingRecovery(params: {
  row: PendingBindingLifecycleRow;
  nowMs?: number;
  senderBound: boolean;
  replayPersisted: boolean;
}): PendingRecoveryDecision {
  const nowMs = params.nowMs ?? Date.now();
  const { row } = params;
  if (row.status === 'COMPLETED' || row.status === 'FAILED' || row.status === 'EXPIRED') return 'skip';
  if (isPendingBindingDead(row, nowMs)) return 'expire';
  const inFlightClaimed = row.status === 'CLAIMED' && !isStaleClaimed(row, nowMs);
  if (inFlightClaimed) return 'skip';
  if (params.replayPersisted) return 'complete';
  if (params.senderBound) return 'replay';
  if (row.status === 'CLAIMED') return 'release';
  return 'skip';
}
