import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { Db } from '../db/db.js';
import { sqlCall } from '../testing/db-call.js';
import { fakeDbPool } from '../testing/fake-db-pool.js';
import { MysqlUserCommandRepository } from './command.repository.js';
import { registerAdminSystemCommandRoutes } from './admin-system-command.routes.js';
import type { UserCommand, UserCommandRepository } from './types.js';

function createRepo(overrides: Partial<UserCommandRepository> = {}): UserCommandRepository {
  return {
    listByUserId: vi.fn(async () => []),
    listVisibleSystemForUser: vi.fn(async () => []),
    listIllegalSystemVisibilities: vi.fn(async () => []),
    isVisibleToUser: vi.fn(async () => false),
    listActiveRoles: vi.fn(async () => []),
    findActiveRolesByIds: vi.fn(async (ids: number[]) => ids.map((id) => ({
      id,
      name: `角色${id}`,
      code: `R${id}`,
    }))),
    listActiveRoleGrants: vi.fn(async () => []),
    listPersonalAll: vi.fn(async () => []),
    listPersonalFiltered: vi.fn(async () => []),
    listPersonalPaged: vi.fn(async () => ({ records: [], total: 0 })),
    findByIdAndUserId: vi.fn(async () => null),
    findByUserIdAndName: vi.fn(async () => null),
    insert: vi.fn(async (c) => {
      c.id = 100;
      return 100;
    }),
    insertWithVisibility: vi.fn(async (c, visibility) => {
      c.id = 100;
      c.visibility = visibility;
      return 100;
    }),
    updateById: vi.fn(async () => undefined),
    updateWithVisibility: vi.fn(async () => undefined),
    deleteById: vi.fn(async () => undefined),
    ...overrides,
  };
}

async function createApp(options: {
  admin?: boolean;
  commandRepo?: UserCommandRepository;
  commands?: {
    system?: UserCommand[];
    personal?: UserCommand[];
    findByIdAndUserId?: (id: number, userId: number) => UserCommand | null;
  };
}) {
  const system = options.commands?.system ?? [];
  const personal = options.commands?.personal ?? [];
  const commandRepo = options.commandRepo ?? createRepo({
    listByUserId: vi.fn(async (userId: number) => (userId === 0 ? system : [])),
    listPersonalAll: vi.fn(async () => personal),
    listPersonalPaged: vi.fn(async (pageNum: number, pageSize: number, keyword?: string, userId?: number) => {
      const filtered = personal.filter((c) =>
        (!keyword || c.name.includes(keyword) || c.content.includes(keyword))
        && (userId == null || c.userId === userId));
      const start = (pageNum - 1) * pageSize;
      return { records: filtered.slice(start, start + pageSize), total: filtered.length };
    }),
    findByIdAndUserId: vi.fn(async (id: number, userId: number) => {
      if (options.commands?.findByIdAndUserId) {
        return options.commands.findByIdAndUserId(id, userId);
      }
      return [...system, ...personal].find((c) => c.id === id && c.userId === userId) ?? null;
    }),
  });

  const app = Fastify();
  app.setErrorHandler(handleError);
  app.addHook('preHandler', (req, _r, done) => {
    req.userId = 9;
    done();
  });
  registerAdminSystemCommandRoutes(app, {
    commandRepo,
    permissionService: { hasPermission: vi.fn(async () => options.admin !== false) },
    userLookup: {
      findByIds: vi.fn(async (ids: number[]) => ids.map((id) => ({
        id,
        username: `user${id}`,
        displayName: `用户${id}`,
      }))),
    },
  });
  return { app, commandRepo };
}

describe('admin system/user command routes', () => {
  it('listsSystemCommandsAndManagesCrud', async () => {
    const system: UserCommand[] = [{
      id: 1,
      userId: 0,
      name: 'code_review',
      content: '审查代码',
      createdAt: '2026-01-01 10:00:00',
    }];
    const { app, commandRepo } = await createApp({
      commands: { system },
    });

    const list = JSON.parse((await app.inject({ method: 'GET', url: '/v1/admin/system-commands' })).body);
    expect(list.code).toBe(0);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({ id: 1, name: 'code_review', content: '审查代码', userId: 0 });

    const created = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/system-commands',
      payload: { name: 'plan', content: '写方案' },
    })).body);
    expect(created.code).toBe(0);
    expect(created.data.id).toBe(100);
    expect(created.data.visibility).toBe('all');
    expect(created.data.roleIds).toEqual([]);
    expect(commandRepo.insertWithVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 0, name: 'plan' }),
      'all',
      [],
    );

    const badName = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/system-commands',
      payload: { name: 'bad name', content: 'x' },
    })).body);
    expect(badName.code).toBeGreaterThan(0);

    await app.close();
  });

  it('listsPersonalCommandsWithUserAndDeletesThem', async () => {
    const personal: UserCommand[] = [{
      id: 21,
      userId: 7,
      name: 'my_cmd',
      content: '个人指令内容',
      createdAt: '2026-02-02 11:00:00',
    }];
    const { app, commandRepo } = await createApp({
      commands: { personal },
    });

    const list = JSON.parse((await app.inject({ method: 'GET', url: '/v1/admin/user-commands' })).body);
    expect(list.code).toBe(0);
    expect(list.data).toHaveLength(1);
    expect(list.data[0]).toMatchObject({
      id: 21,
      userId: 7,
      name: 'my_cmd',
      username: 'user7',
      displayName: '用户7',
    });

    const detail = JSON.parse((await app.inject({
      method: 'GET',
      url: '/v1/admin/user-commands/7/21',
    })).body);
    expect(detail.code).toBe(0);
    expect(detail.data.name).toBe('my_cmd');

    const deleted = JSON.parse((await app.inject({
      method: 'DELETE',
      url: '/v1/admin/user-commands/7/21',
    })).body);
    expect(deleted.code).toBe(0);
    expect(commandRepo.deleteById).toHaveBeenCalledWith(21);

    const missing = JSON.parse((await app.inject({
      method: 'DELETE',
      url: '/v1/admin/user-commands/7/999',
    })).body);
    expect(missing.code).toBe(404);

    const invalidUser = JSON.parse((await app.inject({
      method: 'GET',
      url: '/v1/admin/user-commands/0/21',
    })).body);
    expect(invalidUser.code).toBe(400);

    await app.close();
  });

  it('promotesPersonalCommandToSystemCommandAndKeepsTheOriginal', async () => {
    const personal: UserCommand[] = [{
      id: 21,
      userId: 7,
      name: 'my_cmd',
      content: '个人指令内容',
    }];
    const { app, commandRepo } = await createApp({ commands: { personal } });

    const promoted = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: {},
    })).body);
    expect(promoted.code).toBe(0);
    expect(promoted.data).toMatchObject({
      id: 100,
      userId: 0,
      name: 'my_cmd',
      content: '个人指令内容',
    });
    expect(commandRepo.insertWithVisibility).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 0,
        name: 'my_cmd',
        content: '个人指令内容',
      }),
      'all',
      [],
    );
    expect(commandRepo.deleteById).not.toHaveBeenCalled();

    const renamed = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: { name: ' shared_cmd ', content: '调整后的内容' },
    })).body);
    expect(renamed.code).toBe(0);
    expect(commandRepo.insertWithVisibility).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 0,
        name: 'shared_cmd',
        content: '调整后的内容',
      }),
      'all',
      [],
    );

    await app.close();
  });

  it('rejectsPromoteWhenNameConflictsSourceMissingOrInvalid', async () => {
    const commandRepo = createRepo({
      findByIdAndUserId: vi.fn(async (id: number, userId: number) => {
        if (id === 21 && userId === 7) {
          return { id: 21, userId: 7, name: 'my_cmd', content: '个人指令内容' };
        }
        return null;
      }),
      findByUserIdAndName: vi.fn(async (_userId: number, name: string) => (
        name === 'my_cmd' ? { id: 1, userId: 0, name: 'my_cmd', content: '已有系统指令' } : null
      )),
    });
    const { app } = await createApp({ commandRepo });

    const duplicate = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: {},
    })).body);
    expect(duplicate.code).toBe(3012);
    expect(commandRepo.insertWithVisibility).not.toHaveBeenCalled();

    const missing = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/999/promote',
      payload: {},
    })).body);
    expect(missing.code).toBe(404);

    const invalidUser = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/0/21/promote',
      payload: {},
    })).body);
    expect(invalidUser.code).toBe(400);

    const badName = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: { name: 'bad name' },
    })).body);
    expect(badName.code).toBeGreaterThan(0);

    const emptyContent = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: { name: 'fresh_name', content: '   ' },
    })).body);
    expect(emptyContent.code).toBeGreaterThan(0);
    expect(commandRepo.insertWithVisibility).not.toHaveBeenCalled();

    await app.close();
  });

  it('rejectsPromoteForNonAdmin', async () => {
    const { app } = await createApp({
      admin: false,
      commands: {
        personal: [{ id: 21, userId: 7, name: 'my_cmd', content: '个人指令内容' }],
      },
    });
    const res = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: {},
    })).body);
    expect(res.code).toBe(1002);
    await app.close();
  });

  it('rejectsNonAdminAccess', async () => {
    const { app } = await createApp({ admin: false });
    const res = JSON.parse((await app.inject({ method: 'GET', url: '/v1/admin/user-commands' })).body);
    expect(res.code).toBe(1002);
    await app.close();
  });

  it('listsPersonalCommandsWithoutPagingParamsKeepsLegacyFullArray', async () => {
    const personal: UserCommand[] = [
      { id: 1, userId: 7, name: 'cmd_a', content: '内容A' },
      { id: 2, userId: 8, name: 'cmd_b', content: '内容B' },
    ];
    const { app, commandRepo } = await createApp({ commands: { personal } });

    const res = await app.inject({ method: 'GET', url: '/v1/admin/user-commands' });
    const list = JSON.parse(res.body);
    expect(list.code).toBe(0);
    expect(Array.isArray(list.data)).toBe(true);
    expect(list.data).toHaveLength(2);
    // 无 x-total-count 头，保持旧的全量行为
    expect(res.headers['x-total-count']).toBeUndefined();
    expect(commandRepo.listPersonalPaged).not.toHaveBeenCalled();
    expect(commandRepo.listPersonalAll).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('filtersAndPaginatesPersonalCommandsWhenParamsPresent', async () => {
    const personal: UserCommand[] = [
      { id: 1, userId: 7, name: 'build_project', content: '构建项目' },
      { id: 2, userId: 8, name: 'test_all', content: '运行测试' },
      { id: 3, userId: 8, name: 'build_doc', content: '生成文档' },
    ];
    const { app, commandRepo } = await createApp({ commands: { personal } });

    // keyword 命中 name/content
    const byName = JSON.parse((await app.inject({
      method: 'GET', url: '/v1/admin/user-commands?keyword=build&pageNum=1&pageSize=10',
    })).body);
    expect(byName.data.map((c: { name: string }) => c.name)).toEqual(['build_project', 'build_doc']);

    const byContent = JSON.parse((await app.inject({
      method: 'GET', url: '/v1/admin/user-commands?keyword=%E6%B5%8B%E8%AF%95&pageNum=1&pageSize=10',
    })).body);
    expect(byContent.data.map((c: { name: string }) => c.name)).toEqual(['test_all']);

    // 分页截断 + x-total-count 总数
    const paged = await app.inject({ method: 'GET', url: '/v1/admin/user-commands?pageNum=2&pageSize=2' });
    const pagedBody = JSON.parse(paged.body);
    expect(pagedBody.data).toHaveLength(1);
    expect(pagedBody.data[0].name).toBe('build_doc');
    expect(paged.headers['x-total-count']).toBe('3');

    // 仅 keyword（无分页参数）也走过滤路径
    expect(vi.mocked(commandRepo.listPersonalPaged).mock.calls.every((call) => call[0] >= 1 && call[1] >= 1)).toBe(true);
    await app.close();
  });

  it('filtersPersonalCommandsByUserIdWhenParamPresent', async () => {
    const personal: UserCommand[] = [
      { id: 1, userId: 7, name: 'cmd_a7', content: '内容A' },
      { id: 2, userId: 8, name: 'cmd_b8', content: '内容B' },
    ];
    const { app, commandRepo } = await createApp({ commands: { personal } });

    // 仅 userId（无分页参数）也走过滤路径，并透出 x-total-count
    const res = await app.inject({ method: 'GET', url: '/v1/admin/user-commands?userId=7' });
    const body = JSON.parse(res.body);
    expect(body.code).toBe(0);
    expect(body.data.map((c: { username: string | null }) => c.username)).toEqual(['user7']);
    expect(res.headers['x-total-count']).toBe('1');
    expect(commandRepo.listPersonalPaged).toHaveBeenCalledWith(1, 20, undefined, 7);
    await app.close();
  });

  it('escapesLikeWildcardsInPersonalCommandKeywordAtRepositoryLayer', async () => {
    const query = vi.fn(async () => [[], []]);
    const db = new Db(fakeDbPool({ query }));
    const repo = new MysqlUserCommandRepository(db);
    await repo.listPersonalPaged(1, 10, '100%_off');
    // LIKE 通配符 % _ 必须转义，防止关键词注入通配语义
    const { sql, values: params } = sqlCall(query.mock.calls[0]);
    expect(sql).toContain('LIKE ?');
    expect(params).toContain('%100\\%\\_off%');
  });

  it('rejectsRolesWithoutIdsUnknownRolesAndIllegalVisibilityWithoutWriting', async () => {
    const system: UserCommand[] = [{ id: 1, userId: 0, name: 'review', content: '审查', visibility: 'roles' }];
    const { app, commandRepo } = await createApp({ commands: { system } });

    const empty = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/system-commands',
      payload: { name: 'warehouse', content: '检查', visibility: 'roles', roleIds: [] },
    })).body);
    expect(empty.code).toBe(2001);
    expect(empty.message).toContain('至少选择一个角色');

    vi.mocked(commandRepo.findActiveRolesByIds).mockResolvedValueOnce([]);
    const unknown = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/system-commands',
      payload: { name: 'warehouse', content: '检查', visibility: 'roles', roleIds: [8] },
    })).body);
    expect(unknown.code).toBe(2001);
    expect(unknown.message).toContain('未知或已删除');

    const bad = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/system-commands',
      payload: { name: 'warehouse', content: '检查', visibility: 'public', roleIds: [2] },
    })).body);
    expect(bad.code).toBe(2001);
    expect(commandRepo.insertWithVisibility).not.toHaveBeenCalled();
    expect(commandRepo.updateById).not.toHaveBeenCalled();
    expect(commandRepo.updateWithVisibility).not.toHaveBeenCalled();

    await app.close();
  });

  it('clearsRoleRowsWhenVisibilityBecomesAllAndIgnoresRoleIdsWhenOmitted', async () => {
    const system: UserCommand[] = [{ id: 1, userId: 0, name: 'review', content: '审查', visibility: 'roles' }];
    const { app, commandRepo } = await createApp({ commands: { system } });

    const kept = JSON.parse((await app.inject({
      method: 'PUT',
      url: '/v1/admin/system-commands/1',
      payload: { content: '审查 v2', roleIds: [3] },
    })).body);
    expect(kept.code).toBe(0);
    expect(commandRepo.updateById).toHaveBeenCalledTimes(1);
    expect(commandRepo.updateWithVisibility).not.toHaveBeenCalled();

    const cleared = JSON.parse((await app.inject({
      method: 'PUT',
      url: '/v1/admin/system-commands/1',
      payload: { content: '审查 v3', visibility: 'all', roleIds: [3] },
    })).body);
    expect(cleared.code).toBe(0);
    expect(commandRepo.updateWithVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1, content: '审查 v3' }),
      'all',
      [],
    );

    await app.close();
  });

  it('promotesWithRolesAndDeletesCommandRoleRowsWithTheCommand', async () => {
    const personal: UserCommand[] = [{ id: 21, userId: 7, name: 'my_cmd', content: '个人' }];
    const { app, commandRepo } = await createApp({ commands: { personal } });

    const promoted = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/user-commands/7/21/promote',
      payload: { visibility: 'roles', roleIds: [4, 3] },
    })).body);
    expect(promoted.code).toBe(0);
    expect(promoted.data.visibility).toBe('roles');
    expect(commandRepo.insertWithVisibility).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 0, name: 'my_cmd' }),
      'roles',
      [3, 4],
    );

    vi.mocked(commandRepo.findByIdAndUserId).mockResolvedValueOnce({ id: 9, userId: 0, name: 'review', content: 'x' });
    const deleted = JSON.parse((await app.inject({
      method: 'DELETE',
      url: '/v1/admin/system-commands/9',
    })).body);
    expect(deleted.code).toBe(0);
    expect(commandRepo.deleteById).toHaveBeenCalledWith(9);

    await app.close();
  });

  it('listsRoleOptionsForCommandReadersWithoutPermissionIds', async () => {
    const commandRepo = createRepo({
      listActiveRoles: vi.fn(async () => [{ id: 2, name: '普通用户', code: 'USER' }]),
    });
    const app = Fastify();
    app.setErrorHandler(handleError);
    app.addHook('preHandler', (req, _r, done) => {
      req.userId = 9;
      done();
    });
    registerAdminSystemCommandRoutes(app, {
      commandRepo,
      permissionService: { hasPermission: vi.fn(async (_userId, code) => code === 'command:read') },
    });

    const res = JSON.parse((await app.inject({
      method: 'GET',
      url: '/v1/admin/system-commands/role-options',
    })).body);
    expect(res.code).toBe(0);
    expect(res.data).toEqual([{ id: 2, name: '普通用户', code: 'USER' }]);
    expect(JSON.stringify(res.data)).not.toContain('permissionIds');

    const denied = JSON.parse((await app.inject({
      method: 'POST',
      url: '/v1/admin/system-commands',
      payload: { name: 'x', content: 'y' },
    })).body);
    expect(denied.code).toBe(1002);

    await app.close();
  });
});
