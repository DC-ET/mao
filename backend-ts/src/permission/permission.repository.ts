import type { Db } from '../db/db.js';
import { notDeleted } from '../db/db.js';
import type {
  Permission,
  PermissionRepository,
  Role,
  RoleDeleteStatus,
  RolePermission,
  RolePermissionRepository,
  RoleRepository,
  UserRole,
  UserRoleRepository,
} from '../user/types.js';

export class MysqlRoleRepository implements RoleRepository {
  constructor(private readonly db: Db) {}

  findById(id: number): Promise<Role | null> {
    return this.db.queryOne<Role>(`SELECT * FROM role WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  findByCode(code: string): Promise<Role | null> {
    return this.db.queryOne<Role>(`SELECT * FROM role WHERE code = ? AND ${notDeleted()}`, [code]);
  }

  findAll(): Promise<Role[]> {
    return this.db.query<Role>(`SELECT * FROM role WHERE ${notDeleted()}`);
  }

  findByIds(ids: number[]): Promise<Role[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    const ph = ids.map(() => '?').join(',');
    return this.db.query<Role>(`SELECT * FROM role WHERE id IN (${ph}) AND ${notDeleted()}`, ids);
  }

  async insert(role: Role): Promise<number> {
    return this.db.insert('role', {
      name: role.name,
      code: role.code,
      description: role.description,
      deleted: 0,
    });
  }

  async updateById(role: Role): Promise<void> {
    if (role.id == null) {
      return;
    }
    await this.db.updateById('role', role.id, {
      name: role.name,
      code: role.code,
      description: role.description,
    });
  }

  async softDeleteIfNoMembers(id: number, builtinCodes: readonly string[]): Promise<RoleDeleteStatus> {
    const builtin = new Set(builtinCodes);
    return this.db.transaction(async (tx) => {
      const role = await tx.queryOne<Role>(
        'SELECT * FROM `role` WHERE id = ? AND deleted = 0 FOR UPDATE',
        [id],
      );
      if (!role) return 'missing';
      if (builtin.has(role.code)) return 'builtin';
      const members = await tx.query<{ id: number }>(
        'SELECT id FROM user_role WHERE role_id = ? FOR UPDATE',
        [id],
      );
      if (members.length > 0) return 'has_members';
      await tx.execute('DELETE FROM role_permission WHERE role_id = ?', [id]);
      await tx.execute('DELETE FROM role_skill_grant WHERE role_id = ?', [id]);
      await tx.execute('DELETE FROM user_command_role WHERE role_id = ?', [id]);
      await tx.execute('DELETE FROM agent_role_visibility WHERE role_id = ?', [id]);
      // deleted_token = id 让 (name, token) / (code, token) 让出存活行的 0，同一编码可以再建。
      await tx.execute(
        'UPDATE `role` SET deleted = 1, deleted_token = ? WHERE id = ? AND deleted = 0',
        [id, id],
      );
      return 'deleted';
    });
  }
}

export class MysqlPermissionRepository implements PermissionRepository {
  constructor(private readonly db: Db) {}

  findAll(): Promise<Permission[]> {
    return this.db.query<Permission>('SELECT * FROM permission');
  }

  findByIds(ids: number[]): Promise<Permission[]> {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    const ph = ids.map(() => '?').join(',');
    return this.db.query<Permission>(`SELECT * FROM permission WHERE id IN (${ph})`, ids);
  }

  async countByIdsAndCode(ids: number[], code: string): Promise<number> {
    if (ids.length === 0) {
      return 0;
    }
    const ph = ids.map(() => '?').join(',');
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM permission WHERE id IN (${ph}) AND code = ?`,
      [...ids, code],
    );
    return Number(row?.cnt ?? 0);
  }
}

export class MysqlUserRoleRepository implements UserRoleRepository {
  constructor(private readonly db: Db) {}

  /** 在独立事务中执行先删后插，避免半截状态。 */
  async transaction<T>(fn: (tx: MysqlUserRoleRepository) => Promise<T>): Promise<T> {
    return this.db.transaction((txDb) => fn(new MysqlUserRoleRepository(txDb)));
  }

  findByUserId(userId: number): Promise<UserRole[]> {
    return this.db.query<UserRole>('SELECT * FROM user_role WHERE user_id = ?', [userId]);
  }

  findByUserIds(userIds: number[]): Promise<UserRole[]> {
    if (userIds.length === 0) {
      return Promise.resolve([]);
    }
    const ph = userIds.map(() => '?').join(',');
    return this.db.query<UserRole>(`SELECT * FROM user_role WHERE user_id IN (${ph})`, userIds);
  }

  findByRoleId(roleId: number): Promise<UserRole[]> {
    return this.db.query<UserRole>('SELECT * FROM user_role WHERE role_id = ?', [roleId]);
  }

  /** FOR UPDATE 锁定某角色的全部绑定行，供最后管理员检查与写入串行化。 */
  async findByRoleIdForUpdate(roleId: number): Promise<UserRole[]> {
    return this.db.query<UserRole>('SELECT * FROM user_role WHERE role_id = ? FOR UPDATE', [roleId]);
  }

  async countByRoleId(roleId: number): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM user_role WHERE role_id = ?',
      [roleId],
    );
    return Number(row?.cnt ?? 0);
  }

  async countByUserAndRole(userId: number, roleId: number): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM user_role WHERE user_id = ? AND role_id = ?',
      [userId, roleId],
    );
    return Number(row?.cnt ?? 0);
  }

  async deleteByUserId(userId: number): Promise<void> {
    await this.db.execute('DELETE FROM user_role WHERE user_id = ?', [userId]);
  }

  async deleteByUserAndRole(userId: number, roleId: number): Promise<void> {
    await this.db.execute('DELETE FROM user_role WHERE user_id = ? AND role_id = ?', [userId, roleId]);
  }

  async insert(row: UserRole): Promise<void> {
    await this.db.insert('user_role', { userId: row.userId, roleId: row.roleId });
  }

  /**
   * 在持有方当前连接上写用户状态。transaction() 构造的 tx 实例持有事务连接，
   * 经它写入才能与 findByRoleIdForUpdate 的锁同事务提交（最后管理员检查 + 禁用原子化）。
   */
  async updateUserStatus(userId: number, status: number | null): Promise<void> {
    await this.db.updateById('user', userId, { status });
  }
}

export class MysqlRolePermissionRepository implements RolePermissionRepository {
  constructor(private readonly db: Db) {}

  /** 在独立事务中执行先删后插，避免半截状态。 */
  async transaction<T>(fn: (tx: MysqlRolePermissionRepository) => Promise<T>): Promise<T> {
    return this.db.transaction((txDb) => fn(new MysqlRolePermissionRepository(txDb)));
  }

  findByRoleId(roleId: number): Promise<RolePermission[]> {
    return this.db.query<RolePermission>('SELECT * FROM role_permission WHERE role_id = ?', [roleId]);
  }

  findByRoleIds(roleIds: number[]): Promise<RolePermission[]> {
    if (roleIds.length === 0) {
      return Promise.resolve([]);
    }
    const ph = roleIds.map(() => '?').join(',');
    return this.db.query<RolePermission>(`SELECT * FROM role_permission WHERE role_id IN (${ph})`, roleIds);
  }

  async deleteByRoleId(roleId: number): Promise<void> {
    await this.db.execute('DELETE FROM role_permission WHERE role_id = ?', [roleId]);
  }

  async insert(row: RolePermission): Promise<void> {
    await this.db.insert('role_permission', { roleId: row.roleId, permissionId: row.permissionId });
  }
}
