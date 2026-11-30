import { describe, expect, it } from 'vitest';
import {
  ECP_BIND_LINK_TTL_MS,
  PASSWORD_BIND_LINK_TTL_MS,
  PENDING_CLAIM_STALE_MS,
  PENDING_RECOVER_GRACE_MS,
  bindLinkExpiresAt,
  bindLinkTtlMs,
  decidePendingRecovery,
  isLinkExpired,
  isPendingBindingDead,
  isPendingBindingRecoverable,
  isStaleClaimed,
  type PendingBindingLifecycleRow,
} from './pending-binding-policy.js';

const NOW = Date.parse('2026-11-30T10:00:00Z');

function sqlLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function row(overrides: Partial<PendingBindingLifecycleRow> = {}): PendingBindingLifecycleRow {
  return {
    id: 1,
    state: 's1',
    status: 'SENT',
    expiresAt: sqlLocal(NOW - 60_000),
    updatedAt: sqlLocal(NOW - 60_000),
    ...overrides,
  };
}

describe('pending binding policy', () => {
  it('链接有效期：ECP 5 分钟、密码 15 分钟', () => {
    expect(bindLinkTtlMs('oauth')).toBe(ECP_BIND_LINK_TTL_MS);
    expect(bindLinkTtlMs('password')).toBe(PASSWORD_BIND_LINK_TTL_MS);
    expect(bindLinkExpiresAt(NOW, 'oauth').getTime()).toBe(NOW + 5 * 60_000);
    expect(bindLinkExpiresAt(NOW, 'password').getTime()).toBe(NOW + 15 * 60_000);
  });

  it('用户可见的链接过期：严格按 expires_at 判断（无救援窗口）', () => {
    expect(isLinkExpired(row({ expiresAt: sqlLocal(NOW - 60_000) }), NOW)).toBe(true);
    expect(isLinkExpired(row({ expiresAt: sqlLocal(NOW + 60_000) }), NOW)).toBe(false);
    expect(isLinkExpired(row({ expiresAt: null }), NOW)).toBe(true);
  });

  it('记录死亡：expires_at + 救援窗口之后', () => {
    expect(isPendingBindingDead(row({ expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS - 1) }), NOW)).toBe(true);
    expect(isPendingBindingDead(row({ expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS + 1) }), NOW)).toBe(false);
    expect(isPendingBindingDead(row({ expiresAt: null }), NOW)).toBe(true);
  });

  it('恢复候选：窗口内 SENT / 卡住的 CLAIMED，死亡或未卡住的一律不选', () => {
    expect(isPendingBindingRecoverable(row(), NOW)).toBe(true);
    expect(isPendingBindingRecoverable(row({ expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS - 1) }), NOW)).toBe(false);
    expect(isPendingBindingRecoverable(row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - 60_000) }), NOW)).toBe(false);
    expect(isPendingBindingRecoverable(row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS - 1) }), NOW)).toBe(true);
    expect(isPendingBindingRecoverable(row({ status: 'COMPLETED' }), NOW)).toBe(false);
  });

  it('CLAIMED 卡住判定', () => {
    expect(isStaleClaimed(row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS + 1) }), NOW)).toBe(false);
    expect(isStaleClaimed(row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS - 1) }), NOW)).toBe(true);
    expect(isStaleClaimed(row({ status: 'CLAIMED', updatedAt: null }), NOW)).toBe(true);
    expect(isStaleClaimed(row({ status: 'SENT', updatedAt: null }), NOW)).toBe(false);
  });

  it('恢复决策：过期 > 幂等命中 > 已绑定 > 未绑定', () => {
    const base = { nowMs: NOW, senderBound: false, replayPersisted: false };
    expect(decidePendingRecovery({ ...base, row: row({ expiresAt: sqlLocal(NOW - PENDING_RECOVER_GRACE_MS - 1) }) })).toBe('expire');
    expect(decidePendingRecovery({ ...base, row: row(), replayPersisted: true, senderBound: true })).toBe('complete');
    expect(decidePendingRecovery({ ...base, row: row(), senderBound: true })).toBe('replay');
    expect(decidePendingRecovery({ ...base, row: row() })).toBe('skip');
    expect(decidePendingRecovery({ ...base, row: row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - PENDING_CLAIM_STALE_MS - 1) }) })).toBe('release');
  });

  it('恢复决策：正在执行中的 CLAIMED 与终态不动', () => {
    const base = { nowMs: NOW, senderBound: true, replayPersisted: false };
    expect(decidePendingRecovery({ ...base, row: row({ status: 'CLAIMED', updatedAt: sqlLocal(NOW - 1000) }) })).toBe('skip');
    expect(decidePendingRecovery({ ...base, row: row({ status: 'COMPLETED' }) })).toBe('skip');
    expect(decidePendingRecovery({ ...base, row: row({ status: 'FAILED' }) })).toBe('skip');
    expect(decidePendingRecovery({ ...base, row: row({ status: 'EXPIRED' }) })).toBe('skip');
  });
});
