export interface User {
  id?: number;
  username: string;
  displayName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  passwordHash?: string | null;
  feishuUserId?: string | null;
  /** 由 user_external_identity 带出（只读，不落 user 表），用于判定外部登录来源。 */
  externalProvider?: string | null;
  status?: number | null;
  /** 用户级运行时模式覆盖（技术方案 §5.12）：'docker' / 'host' / null=跟随全局。 */
  runtimeMode?: string | null;
  /**
   * 云端智能审批三态覆盖（V239，2026-12-16 技术方案）：
   * INHERIT 跟随全局 / FORCE_ON 强制开启 / FORCE_OFF 强制关闭。仅管理接口写入。
   */
  cloudApprovalMode?: string | null;
  lastLoginAt?: string | null;
  deleted?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface Role {
  id?: number;
  name: string;
  code: string;
  description?: string | null;
  deleted?: number;
}

export interface Permission {
  id?: number;
  name: string;
  code: string;
  description?: string | null;
}

export interface UserRole {
  id?: number;
  userId: number;
  roleId: number;
}

export interface RolePermission {
  id?: number;
  roleId: number;
  permissionId: number;
}

import type { UserInfoVO, LoginVO } from '@mao/contracts';
export type { UserInfoVO, LoginVO };

export interface PasswordHasher {
  hash(raw: string): Promise<string>;
  matches(raw: string, hash: string): Promise<boolean>;
}

export interface UserRepository {
  findById(id: number): Promise<User | null>;
  findByIds(ids: number[]): Promise<User[]>;
  findByUsername(username: string): Promise<User | null>;
  findByEmail?(email: string): Promise<User | null>;
  /** 邮件通知渠道收件地址查询（V162）：按 id 只取 email 列，用户不存在返回 null。 */
  findEmailById(userId: number): Promise<string | null>;
  findByFeishuUserId?(feishuUserId: string): Promise<User | null>;
  countByUsername(username: string): Promise<number>;
  countByEmailExcept(email: string, userId: number): Promise<number>;
  insert(user: User): Promise<number>;
  updateById(user: User): Promise<void>;
  updateFields(id: number, fields: Record<string, unknown>): Promise<void>;
  /** 云端审批三态（V239）：单列写，返回归一化值；用户不存在/已删返回 null。 */
  updateCloudApprovalMode?(id: number, mode: string): Promise<string | null>;
  readCloudApprovalMode?(id: number): Promise<string | null>;
  countCloudApprovalForceOn?(): Promise<number>;
  selectPage(page: number, size: number, keyword?: string, status?: number | null, authSource?: string | null, roleId?: number | null, excludeRoleId?: number | null): Promise<{ records: User[]; total: number }>;
}

/** 软删结果：预置角色、仍有成员、角色已不存在，或已删除。 */
export type RoleDeleteStatus = 'missing' | 'builtin' | 'has_members' | 'deleted';

export interface RoleRepository {
  findById(id: number): Promise<Role | null>;
  findByCode(code: string): Promise<Role | null>;
  findAll(): Promise<Role[]>;
  findByIds(ids: number[]): Promise<Role[]>;
  insert(role: Role): Promise<number>;
  updateById(role: Role): Promise<void>;
  /**
   * 同一事务内锁角色行和成员绑定：预置角色与仍有成员的角色不删。
   * 删掉时同时清权限、技能授权、系统指令可见范围，并把 deleted_token 写成角色 id 以释放名称/编码。
   */
  softDeleteIfNoMembers(id: number, builtinCodes: readonly string[]): Promise<RoleDeleteStatus>;
}

export interface PermissionRepository {
  findAll(): Promise<Permission[]>;
  findByIds(ids: number[]): Promise<Permission[]>;
  countByIdsAndCode(ids: number[], code: string): Promise<number>;
}

export interface UserRoleRepository {
  findByUserId(userId: number): Promise<UserRole[]>;
  findByUserIds(userIds: number[]): Promise<UserRole[]>;
  findByRoleId(roleId: number): Promise<UserRole[]>;
  /** FOR UPDATE 锁定某角色全部绑定行（Mysql 实现提供）。 */
  findByRoleIdForUpdate?(roleId: number): Promise<UserRole[]>;
  countByRoleId(roleId: number): Promise<number>;
  countByUserAndRole(userId: number, roleId: number): Promise<number>;
  deleteByUserId(userId: number): Promise<void>;
  /** 角色侧批量移除成员：按 (userId, roleId) 精确删除，不影响该用户的其他角色。 */
  deleteByUserAndRole(userId: number, roleId: number): Promise<void>;
  insert(row: UserRole): Promise<void>;
  /** 可选：在事务中执行先删后插（Mysql 实现提供）。 */
  transaction?<T>(fn: (tx: UserRoleRepository) => Promise<T>): Promise<T>;
  /**
   * 可选：在持有方当前连接上写用户状态（Mysql 实现提供）。
   * 供「最后管理员检查 + 禁用写入」同事务原子化使用：transaction() 构造的
   * tx 实例持有事务连接，经它写入才能与 FOR UPDATE 锁同事务提交。
   */
  updateUserStatus?(userId: number, status: number | null): Promise<void>;
}

export interface RolePermissionRepository {
  findByRoleId(roleId: number): Promise<RolePermission[]>;
  findByRoleIds(roleIds: number[]): Promise<RolePermission[]>;
  deleteByRoleId(roleId: number): Promise<void>;
  insert(row: RolePermission): Promise<void>;
  /** 可选：在事务中执行先删后插（Mysql 实现提供）。 */
  transaction?<T>(fn: (tx: RolePermissionRepository) => Promise<T>): Promise<T>;
}
