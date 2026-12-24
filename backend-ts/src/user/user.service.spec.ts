import { describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { UserService } from './user.service.js';
import type { PasswordHasher, Role, User, UserRepository } from './types.js';
import type { PermissionService } from '../permission/permission.service.js';

function user(id: number, username: string, displayName: string, email: string | null, passwordHash: string | null, status: number): User {
  return { id, username, displayName, email, passwordHash, status };
}

describe('UserService', () => {
  const userRepo: UserRepository = {
    findById: vi.fn(),
    findByUsername: vi.fn(),
    countByUsername: vi.fn(),
    countByEmailExcept: vi.fn(),
    insert: vi.fn(async (u) => {
      u.id = 11;
      return 11;
    }),
    updateById: vi.fn(),
    updateFields: vi.fn(),
    selectPage: vi.fn(),
  };
  const permissionService = {
    assignRoles: vi.fn(),
    changeRolesWithAdminGuard: vi.fn(),
    assertCanChangeRoles: vi.fn(),
    assertCanDisableUser: vi.fn(),
    updateUserStatusWithAdminGuard: vi.fn(),
    batchGetUserRoles: vi.fn(),
    getUserRoles: vi.fn(),
  } as unknown as PermissionService;
  const hasher: PasswordHasher = {
    hash: vi.fn(async () => 'hash'),
    matches: vi.fn(),
  };
  const service = new UserService(userRepo, permissionService, hasher);

  it('listUsersBuildsPagedQuery', async () => {
    vi.mocked(userRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    const result = await service.listUsers(1, 10, ' alice ', 1);
    expect(result.current).toBe(1);
    expect(result.size).toBe(10);
    expect(userRepo.selectPage).toHaveBeenCalled();
  });

  it('listUsersForwardsRoleIdAndRejectsNonPositive', async () => {
    vi.mocked(userRepo.selectPage).mockClear();
    vi.mocked(userRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listUsers(2, 10, 'bob', 1, 'ECP', 4);
    expect(userRepo.selectPage).toHaveBeenCalledWith(2, 10, 'bob', 1, 'ECP', 4, null);
    await expect(service.listUsers(1, 10, undefined, undefined, undefined, 0)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.listUsers(1, 10, undefined, undefined, undefined, -3)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.listUsers(1, 10, undefined, undefined, undefined, 1.5)).rejects.toBeInstanceOf(BusinessException);
    expect(userRepo.selectPage).toHaveBeenCalledTimes(1);
  });

  it('listUsersForwardsExcludeRoleIdAndRejectsNonPositive', async () => {
    vi.mocked(userRepo.selectPage).mockClear();
    vi.mocked(userRepo.selectPage).mockResolvedValue({ records: [], total: 0 });
    await service.listUsers(1, 20, 'ann', undefined, undefined, undefined, 6);
    expect(userRepo.selectPage).toHaveBeenCalledWith(1, 20, 'ann', undefined, undefined, null, 6);
    await expect(service.listUsers(1, 10, undefined, undefined, undefined, undefined, 0))
      .rejects.toThrow('excludeRoleId 必须为正整数');
    expect(userRepo.selectPage).toHaveBeenCalledTimes(1);
  });

  it('getUserThrowsWhenMissing', async () => {
    vi.mocked(userRepo.findById).mockResolvedValue(null);
    await expect(service.getUser(99)).rejects.toBeInstanceOf(BusinessException);
  });

  it('createUserValidatesEncodesAndAssignsDefaultRole', async () => {
    vi.mocked(userRepo.countByUsername).mockResolvedValue(0);
    vi.mocked(hasher.hash).mockResolvedValue('hash');
    const created = await service.createUser('  alice_1  ', ' Alice ', ' a@example.test ', 'Passw0rd!', null, null);
    expect(created.username).toBe('alice_1');
    expect(created.displayName).toBe('Alice');
    expect(created.email).toBe('a@example.test');
    expect(created.passwordHash).toBe('hash');
    expect(created.status).toBe(1);
    expect(userRepo.insert).toHaveBeenCalledWith(created);
    expect(permissionService.assignRoles).toHaveBeenCalledWith(created.id, [2]);
  });

  it('createUserGeneratesDefaultAvatarWhenNoAvatarProvided', async () => {
    vi.mocked(userRepo.countByUsername).mockResolvedValue(0);
    vi.mocked(hasher.hash).mockResolvedValue('hash');
    const defaultAvatar = vi.fn(() => '/uploads/avatars/user-abc.svg');
    const withAvatar = new UserService(userRepo, permissionService, hasher, undefined, defaultAvatar);
    const created = await withAvatar.createUser('bob', ' 鲍勃 ', null, 'Passw0rd!', null, null);
    expect(defaultAvatar).toHaveBeenCalledWith('bob', '鲍勃');
    expect(created.avatarUrl).toBe('/uploads/avatars/user-abc.svg');
  });

  it('createUserRejectsInvalidDuplicateOrWeakCredentials', async () => {
    await expect(service.createUser('x', 'X', null, 'Passw0rd!', null, null)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.createUser('alice', 'X', null, 'password', null, null)).rejects.toBeInstanceOf(BusinessException);
    vi.mocked(userRepo.countByUsername).mockResolvedValue(1);
    await expect(service.createUser('alice', 'X', null, 'Passw0rd!', null, null)).rejects.toBeInstanceOf(BusinessException);
  });

  it('updateUserAppliesOptionalFieldsAndRoles', async () => {
    const existing = user(7, 'alice', 'Alice', 'old@example.test', 'hash', 1);
    vi.mocked(userRepo.findById).mockResolvedValue(existing);
    const updated = await service.updateUser(7, ' New Name ', '', [1, 2], 0, 1);
    expect(updated.displayName).toBe('New Name');
    expect(updated.email).toBeNull();
    expect(updated.status).toBe(0);
    expect(permissionService.assertCanDisableUser).toHaveBeenCalledWith(7, 1);
    expect(permissionService.changeRolesWithAdminGuard).toHaveBeenCalledWith(7, [1, 2]);
    // 禁用写入走守卫事务（检查与 status 写入原子），整行写不再覆盖 status
    expect(permissionService.updateUserStatusWithAdminGuard).toHaveBeenCalledWith(7, 1, 0);
    expect(userRepo.updateById).toHaveBeenCalledWith(existing);
  });

  it('updateUserStatusDelegatesToGuardedWriteAndRejectsInvalidValues', async () => {
    const existing = user(8, 'bob', 'Bob', null, 'hash', 1);
    vi.mocked(userRepo.findById).mockResolvedValue(existing);
    await service.updateUserStatus(8, 0, 1);
    expect(permissionService.updateUserStatusWithAdminGuard).toHaveBeenCalledWith(8, 1, 0);
    // 非法取值直接拒绝（本地登录只认 0 禁用、筛选按 0/1 分组，任意整数会语义错乱）
    await expect(service.updateUserStatus(8, 5, 1)).rejects.toBeInstanceOf(BusinessException);
    await expect(service.updateUserStatus(8, -1, 1)).rejects.toBeInstanceOf(BusinessException);
  });

  it('resetPasswordSetsLocalPasswordForExternalAndLocalUsers', async () => {
    vi.mocked(userRepo.findById).mockResolvedValue(null);
    await expect(service.resetPassword(404, 'Newpass1')).rejects.toBeInstanceOf(BusinessException);

    const external = user(9, 'ldap', 'Ldap', null, null, 1);
    vi.mocked(userRepo.findById).mockResolvedValue(external);
    await expect(service.resetPassword(9, 'password')).rejects.toBeInstanceOf(BusinessException);
    expect(external.passwordHash).toBeNull();

    vi.mocked(hasher.hash).mockResolvedValue('new-hash');
    await service.resetPassword(9, 'Newpass1');
    expect(external.passwordHash).toBe('new-hash');
    expect(userRepo.updateById).toHaveBeenCalledWith(external);

    const local = user(10, 'local', 'Local', null, 'old', 1);
    vi.mocked(userRepo.findById).mockResolvedValue(local);
    await service.resetPassword(10, 'Newpass1');
    expect(local.passwordHash).toBe('new-hash');
    expect(userRepo.updateById).toHaveBeenCalledWith(local);
  });

  it('resolveAuthSource', () => {
    expect(UserService.resolveAuthSource({ username: 'a', passwordHash: 'x' })).toBe('LOCAL');
    expect(UserService.resolveAuthSource({ username: 'a', feishuUserId: 'f' })).toBe('FEISHU');
    expect(UserService.resolveAuthSource({ username: 'a', externalProvider: 'ecp' })).toBe('ECP');
    expect(UserService.resolveAuthSource({ username: 'a', externalProvider: 'company_sso' })).toBe('COMPANY_SSO');
    expect(UserService.resolveAuthSource({ username: 'a', externalProvider: 'unknown_provider' })).toBe('LDAP');
    // 本地密码优先于外部绑定；已绑定外部身份的账号不再计入 LDAP。
    expect(UserService.resolveAuthSource({ username: 'a', passwordHash: 'x', externalProvider: 'ecp' })).toBe('LOCAL');
    expect(UserService.resolveAuthSource({ username: 'a', feishuUserId: 'f', externalProvider: 'ecp' })).toBe('ECP');
    expect(UserService.resolveAuthSource({ username: 'a', externalProvider: ' ' })).toBe('LDAP');
    expect(UserService.resolveAuthSource({ username: 'a' })).toBe('LDAP');
  });

  it('batchGetUserRoles delegates', async () => {
    const map = new Map<number, Role[]>();
    vi.mocked(permissionService.batchGetUserRoles).mockResolvedValue(map);
    await expect(service.batchGetUserRoles([1])).resolves.toBe(map);
  });
});

describe('UserService 邮箱变更通知钩子（V162 决策 2）', () => {
  function localService(listener?: (userId: number, email: string | null) => void) {
    const userRepo = {
      findById: vi.fn(),
      findByUsername: vi.fn(),
      countByUsername: vi.fn(),
      countByEmailExcept: vi.fn(async () => 0),
      insert: vi.fn(async (u) => { u.id = 11; return 11; }),
      updateById: vi.fn(),
      updateFields: vi.fn(),
      selectPage: vi.fn(),
      findEmailById: vi.fn(),
    } as unknown as UserRepository;
    const permissionService = {
      assignRoles: vi.fn(), changeRolesWithAdminGuard: vi.fn(), assertCanChangeRoles: vi.fn(),
      assertCanDisableUser: vi.fn(), updateUserStatusWithAdminGuard: vi.fn(),
      batchGetUserRoles: vi.fn(), getUserRoles: vi.fn(),
    } as unknown as PermissionService;
    const hasher: PasswordHasher = { hash: vi.fn(async () => 'hash'), matches: vi.fn() };
    const listenerSpy = listener ?? vi.fn();
    return { service: new UserService(userRepo, permissionService, hasher, listenerSpy), userRepo, listenerSpy };
  }

  it('自助改邮箱：实际变化后触发钩子（含改为空）', async () => {
    const { service, userRepo, listenerSpy } = localService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', 'old@example.test', 'hash', 1));
    await service.updateOwnProfile(7, null, 'new@example.test', null);
    expect(listenerSpy).toHaveBeenCalledWith(7, 'new@example.test');

    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', 'new@example.test', 'hash', 1));
    await service.updateOwnProfile(7, null, '', null);
    expect(listenerSpy).toHaveBeenLastCalledWith(7, null);
  });

  it('自助未改邮箱（相同值）：不触发钩子', async () => {
    const { service, userRepo, listenerSpy } = localService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', 'same@example.test', 'hash', 1));
    await service.updateOwnProfile(7, null, 'same@example.test', null);
    expect(listenerSpy).not.toHaveBeenCalled();
  });

  it('未注入监听器时改邮箱不报错（兼容既有装配）', async () => {
    const userRepo = {
      findById: vi.fn(async () => user(7, 'alice', 'Alice', 'old@example.test', 'hash', 1)),
      findByUsername: vi.fn(), countByUsername: vi.fn(), countByEmailExcept: vi.fn(async () => 0),
      insert: vi.fn(), updateById: vi.fn(), updateFields: vi.fn(), selectPage: vi.fn(), findEmailById: vi.fn(),
    } as unknown as UserRepository;
    const permissionService = {
      assignRoles: vi.fn(), changeRolesWithAdminGuard: vi.fn(), assertCanChangeRoles: vi.fn(),
      assertCanDisableUser: vi.fn(), updateUserStatusWithAdminGuard: vi.fn(),
      batchGetUserRoles: vi.fn(), getUserRoles: vi.fn(),
    } as unknown as PermissionService;
    const hasher: PasswordHasher = { hash: vi.fn(), matches: vi.fn() };
    const service = new UserService(userRepo, permissionService, hasher);
    await expect(service.updateOwnProfile(7, null, 'new@example.test', null)).resolves.toBeUndefined();
  });

  it('管理端改邮箱：触发钩子；格式非法拒绝（垃圾地址不进密文）', async () => {
    const { service, userRepo, listenerSpy } = localService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', 'old@example.test', 'hash', 1));
    await service.updateUser(7, null, 'admin-set@example.test', null, null, 1);
    expect(listenerSpy).toHaveBeenCalledWith(7, 'admin-set@example.test');

    await expect(service.updateUser(7, null, 'not-an-email', null, null, 1)).rejects.toThrow(/邮箱格式不正确/);
    expect(listenerSpy).toHaveBeenCalledTimes(1);
  });

  it('管理端未改邮箱（email 入参为 null 占位以外无变化）：不触发钩子', async () => {
    const { service, userRepo, listenerSpy } = localService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', null, 'hash', 1));
    // email 入参为 null 表示「本次不修改邮箱」：不触发
    await service.updateUser(7, null, null, null, null, 1);
    expect(listenerSpy).not.toHaveBeenCalled();
  });
});

describe('UserService.changeOwnPassword（自助改密，登录态即可）', () => {
  function changeService() {
    const userRepo = {
      findById: vi.fn(),
      findByUsername: vi.fn(),
      countByUsername: vi.fn(),
      countByEmailExcept: vi.fn(),
      insert: vi.fn(),
      updateById: vi.fn(),
      updateFields: vi.fn(),
      selectPage: vi.fn(),
    } as unknown as UserRepository;
    const permissionService = {
      assignRoles: vi.fn(), changeRolesWithAdminGuard: vi.fn(), assertCanChangeRoles: vi.fn(),
      assertCanDisableUser: vi.fn(), updateUserStatusWithAdminGuard: vi.fn(),
      batchGetUserRoles: vi.fn(), getUserRoles: vi.fn(),
    } as unknown as PermissionService;
    const hasher: PasswordHasher = { hash: vi.fn(async () => 'new-hash'), matches: vi.fn() };
    const listenerSpy = vi.fn();
    return { service: new UserService(userRepo, permissionService, hasher, listenerSpy), userRepo, hasher, listenerSpy };
  }

  it('本地账号：旧密码匹配后经 updateFields 仅更新 passwordHash，不触发邮箱钩子、不整行写', async () => {
    const { service, userRepo, hasher, listenerSpy } = changeService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', 'a@example.test', 'old-hash', 1));
    vi.mocked(hasher.matches).mockResolvedValue(true);
    await service.changeOwnPassword(7, 'OldPass1', 'NewPass2');
    expect(hasher.matches).toHaveBeenCalledWith('OldPass1', 'old-hash');
    expect(hasher.hash).toHaveBeenCalledWith('NewPass2');
    expect(userRepo.updateFields).toHaveBeenCalledTimes(1);
    expect(userRepo.updateFields).toHaveBeenCalledWith(7, { passwordHash: 'new-hash' });
    expect(userRepo.updateById).not.toHaveBeenCalled();
    expect(listenerSpy).not.toHaveBeenCalled();
  });

  it('旧密码不匹配或为空 → 「当前密码不正确」，且空值不进 crypto 比较、不写入', async () => {
    const { service, userRepo, hasher } = changeService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', null, 'old-hash', 1));
    vi.mocked(hasher.matches).mockResolvedValue(false);
    await expect(service.changeOwnPassword(7, 'WrongPass1', 'NewPass2')).rejects.toMatchObject({ code: 2001, message: '当前密码不正确' });
    await expect(service.changeOwnPassword(7, '', 'NewPass2')).rejects.toMatchObject({ code: 2001, message: '当前密码不正确' });
    expect(hasher.matches).toHaveBeenCalledTimes(1); // 空旧密码走 hasText 短路
    expect(userRepo.updateFields).not.toHaveBeenCalled();
  });

  it('新密码与当前密码相同 → 「新密码不能与当前密码相同」', async () => {
    const { service, userRepo, hasher } = changeService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', null, 'SamePass1', 1));
    vi.mocked(hasher.matches).mockResolvedValue(true);
    await expect(service.changeOwnPassword(7, 'SamePass1', 'SamePass1')).rejects.toMatchObject({ code: 2001, message: '新密码不能与当前密码相同' });
    expect(userRepo.updateFields).not.toHaveBeenCalled();
  });

  it('新密码不合规 → PASSWORD_INVALID（3019）', async () => {
    const { service, userRepo, hasher } = changeService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'alice', 'Alice', null, 'OldPass1', 1));
    vi.mocked(hasher.matches).mockResolvedValue(true);
    await expect(service.changeOwnPassword(7, 'OldPass1', 'short')).rejects.toMatchObject({ code: 3019 });
    await expect(service.changeOwnPassword(7, 'OldPass1', 'password')).rejects.toMatchObject({ code: 3019 });
    expect(userRepo.updateFields).not.toHaveBeenCalled();
  });

  it('非本地账号（passwordHash 为空）→ 「第三方登录」明确拒绝，不做旧密码比较', async () => {
    const { service, userRepo, hasher } = changeService();
    vi.mocked(userRepo.findById).mockResolvedValue(user(7, 'ldap', 'Ldap', null, null, 1));
    await expect(service.changeOwnPassword(7, 'OldPass1', 'NewPass2')).rejects.toMatchObject({ code: 2001, message: '当前账号为第三方登录，不支持修改本地密码，请前往对应平台修改' });
    expect(hasher.matches).not.toHaveBeenCalled();
    expect(userRepo.updateFields).not.toHaveBeenCalled();
  });
});

