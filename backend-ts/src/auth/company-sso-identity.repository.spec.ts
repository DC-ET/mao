import { describe, expect, it, vi } from 'vitest';
import type { Db } from '../db/db.js';
import type { DefaultUserAvatarFactory } from '../user/default-avatar.js';
import { CompanySsoIdentityRepository } from './company-sso-identity.repository.js';

const identity = { subject: '3089', email: 'Synthetic@example.test', displayName: 'Test', expiresAt: Date.now() + 3600000, avatarUrl: 'https://sso.example.com/a.png' };
const user = { id: 4, username: 'test', email: identity.email, status: 1, deleted: 0 };

function setup(options: { binding?: boolean; matches?: object[]; boundUser?: object | null; other?: { id: number; subject: string } | boolean; failInsert?: boolean; role?: boolean } = {}, defaultAvatar?: DefaultUserAvatarFactory) {
  const tx = {
    queryOne: vi.fn(async (sql: string) => {
      if (sql.includes('user_identity_write_lock')) return { id: 1 };
      if (sql.includes('username =')) return null;
      if (sql.includes('subject =')) return options.binding ? { userId: 4 } : null;
      if (sql.includes('`user` WHERE id')) return options.boundUser === undefined ? user : options.boundUser;
      if (sql.includes('user_id')) {
        if (!options.other) return null;
        return options.other === true ? { id: 9, subject: '3089' } : options.other;
      }
      if (sql.includes('FROM role')) return options.role === false ? null : { id: 2 };
      throw new Error(`Unexpected test query: ${sql}`);
    }),
    query: vi.fn().mockResolvedValue(options.matches ?? []),
    insert: vi.fn(async (table: string) => {
      if (options.failInsert && table === 'user_external_identity') throw new Error('synthetic write failure');
      return 4;
    }),
    updateById: vi.fn(),
  };
  let committed = false;
  let rolledBack = false;
  const db = { transaction: vi.fn(async (fn: (db: Db) => Promise<unknown>) => {
    try { const result = await fn(tx as unknown as Db); committed = true; return result; }
    catch (error) { rolledBack = true; throw error; }
  }) };
  return { repo: new CompanySsoIdentityRepository(db as unknown as Db, defaultAvatar), tx, state: () => ({ committed, rolledBack }) };
}

describe('CompanySsoIdentityRepository', () => {
  it('reuses the email account when another environment id is already bound', async () => {
    const { repo, tx } = setup({ matches: [user], other: { id: 9, subject: '3089' } });
    expect(await repo.resolve({ ...identity, subject: '9999' })).toEqual({ user, action: 'existing' });
    expect(tx.updateById).toHaveBeenCalledWith('user_external_identity', 9, { subject: identity.email, emailAtBinding: identity.email });
    expect(tx.insert).not.toHaveBeenCalled();
  });

  it('keeps an existing email binding when the Mao user email no longer matches', async () => {
    const { repo, tx } = setup({ binding: true });
    expect(await repo.resolve({ ...identity, email: 'Changed@example.test' })).toEqual({ user, action: 'existing' });
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.updateById).not.toHaveBeenCalled();
  });

  it('binds unique existing account without overwriting it', async () => {
    const { repo, tx } = setup({ matches: [user] });
    expect(await repo.resolve(identity)).toEqual({ user, action: 'bound' });
    expect(tx.insert).toHaveBeenCalledTimes(1);
    expect(tx.insert).toHaveBeenCalledWith('user_external_identity', expect.objectContaining({ userId: 4, subject: identity.email }));
    expect(tx.insert.mock.calls.map(([table]) => table)).not.toContain('user_role');
  });

  it('creates user, ordinary role and identity in one transaction', async () => {
    const { repo, tx, state } = setup();
    expect((await repo.resolve(identity)).action).toBe('created');
    expect(tx.insert.mock.calls.map(([table]) => table)).toEqual(['user', 'user_role', 'user_external_identity']);
    expect(tx.insert).toHaveBeenCalledWith('user_external_identity', expect.objectContaining({ subject: identity.email }));
    expect(tx.insert).toHaveBeenCalledWith('user', expect.objectContaining({ username: 'synthetic', avatarUrl: identity.avatarUrl }));
    expect(state().committed).toBe(true);
    expect(tx.queryOne.mock.calls[0][0]).toContain('user_identity_write_lock');
  });

  it('omits the avatar column when claims carry none', async () => {
    const { repo, tx } = setup();
    await repo.resolve({ ...identity, avatarUrl: undefined });
    expect(tx.insert).toHaveBeenCalledWith('user', expect.not.objectContaining({ avatarUrl: expect.anything() }));
  });

  it('uses the default avatar factory when claims carry no avatar', async () => {
    const defaultAvatar = vi.fn(() => '/uploads/avatars/user-sso.svg');
    const { repo, tx } = setup({}, defaultAvatar);
    await repo.resolve({ ...identity, avatarUrl: undefined });
    expect(defaultAvatar).toHaveBeenCalledWith('synthetic', identity.displayName);
    expect(tx.insert).toHaveBeenCalledWith('user', expect.objectContaining({ avatarUrl: '/uploads/avatars/user-sso.svg' }));
  });

  it('writes claims.avatar only when provisioning a new account', async () => {
    const { repo, tx } = setup();
    await repo.resolve({ ...identity, avatarUrl: 'https://sso.example.com/a.png' });
    expect(tx.insert).toHaveBeenCalledWith('user', expect.objectContaining({ avatarUrl: 'https://sso.example.com/a.png' }));
  });

  it('never overwrites an existing account avatar on bind or existing login', async () => {
    const bound = setup({ matches: [user] });
    await bound.repo.resolve({ ...identity, avatarUrl: 'https://sso.example.com/a.png' });
    expect(bound.tx.insert).not.toHaveBeenCalledWith('user', expect.anything());
    const existing = setup({ binding: true });
    await existing.repo.resolve({ ...identity, avatarUrl: 'https://sso.example.com/a.png' });
    expect(existing.tx.insert).not.toHaveBeenCalledWith('user', expect.anything());
    expect(existing.tx.updateById).not.toHaveBeenCalled();
  });

  it('suffixes the email prefix username when it is already taken', async () => {
    const { repo, tx } = setup();
    tx.queryOne.mockImplementation(async (sql: string) => {
      if (sql.includes('user_identity_write_lock')) return { id: 1 };
      if (sql.includes('username =')) return { id: 9 };
      if (sql.includes('subject =')) return null;
      if (sql.includes('FROM role')) return { id: 2 };
      return null;
    });
    await repo.resolve(identity);
    expect(tx.insert).toHaveBeenCalledWith('user', expect.objectContaining({ username: expect.stringMatching(/^synthetic_[0-9a-f]{8}$/) }));
  });

  it.each([
    [{ matches: [user, user] }, 409],
    [{ matches: [{ ...user, status: 0 }] }, 403], [{ matches: [{ ...user, deleted: 1 }] }, 403],
    [{ binding: true, boundUser: null }, 403],
    [{ role: false }, 503],
  ] as const)('rejects unsafe mapping %j', async (options, status) => {
    const { repo, tx, state } = setup(options as Parameters<typeof setup>[0]);
    await expect(repo.resolve(identity)).rejects.toMatchObject({ status });
    expect(tx.insert).not.toHaveBeenCalled();
    expect(state().rolledBack).toBe(true);
  });

  it('rereads a concurrent winning binding only after rollback', async () => {
    const options: { binding?: boolean; matches?: object[] } = { matches: [user] };
    const { repo, tx } = setup(options);
    tx.insert.mockImplementation(async (table) => {
      if (table === 'user_external_identity') {
        options.matches = [user];
        options.binding = true;
        tx.query.mockResolvedValue([user]);
        tx.queryOne.mockImplementation(async (sql: string) => {
          if (sql.includes('user_identity_write_lock')) return { id: 1 };
          if (sql.includes('user_id')) return { id: 9, subject: identity.email };
          throw new Error(`Unexpected test query: ${sql}`);
        });
        throw Object.assign(new Error('synthetic duplicate'), { code: 'ER_DUP_ENTRY' });
      }
      return 4;
    });
    expect(await repo.resolve(identity)).toEqual({ user, action: 'existing' });
    expect(tx.insert).toHaveBeenCalledTimes(1);
  });

  it('rolls back account and role creation when binding fails', async () => {
    const { repo, state } = setup({ failInsert: true });
    await expect(repo.resolve(identity)).rejects.toThrow('synthetic write failure');
    expect(state()).toEqual({ committed: false, rolledBack: true });
  });
});
