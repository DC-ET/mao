import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerAuditLogRoutes } from '../audit/audit.routes.js';
import { registerMcpServerRoutes } from '../harness/mcp/controller/mcp-server.routes.js';
import { registerPermissionRoutes } from './permission.routes.js';
import { registerScheduledTaskRoutes } from '../schedule/scheduled-task.routes.js';

function appWith(allow: string[]) {
  const app = Fastify();
  app.setErrorHandler(handleError);
  app.addHook('preHandler', (req, _r, done) => {
    req.userId = 7;
    done();
  });
  const hasPermission = vi.fn(async (_userId: number, code: string) => allow.includes(code));
  return { app, hasPermission };
}

describe('admin permission gates', () => {
  it('lets user:write list roles without opening the permission catalog', async () => {
    const { app, hasPermission } = appWith(['user:write']);
    const createRole = vi.fn();
    registerPermissionRoutes(app, {
      hasPermission,
      listRoles: async () => [{ id: 3, name: '运营', code: 'OPS', description: null }],
      getRolePermissionIds: async () => [],
      countRoleUsers: async () => 0,
      createRole,
      updateRole: async () => null,
      listPermissions: async () => [],
      assignPermissions: async () => undefined,
      changeRolesWithAdminGuard: async () => undefined,
    } as never);

    const roles = JSON.parse((await app.inject({ method: 'GET', url: '/v1/roles' })).body);
    expect(roles.code).toBe(0);
    expect(roles.data[0].code).toBe('OPS');
    const catalog = JSON.parse((await app.inject({ method: 'GET', url: '/v1/permissions' })).body);
    expect(catalog.code).toBe(1002);
    const created = JSON.parse((await app.inject({
      method: 'POST', url: '/v1/roles', payload: { name: 'n', code: 'N' },
    })).body);
    expect(created.code).toBe(1002);
    expect(createRole).not.toHaveBeenCalled();
    await app.close();
  });

  it('gates role member batch endpoints behind role:write', async () => {
    const addRoleUsers = vi.fn(async () => ({ added: 2 }));
    const removeRoleUsers = vi.fn(async () => ({ removed: 1 }));
    const stubs = (hasPermission: ReturnType<typeof vi.fn>) => ({
      hasPermission,
      listRoles: async () => [],
      getRolePermissionIds: async () => [],
      countRoleUsers: async () => 0,
      createRole: vi.fn(),
      updateRole: async () => null,
      listPermissions: async () => [],
      assignPermissions: async () => undefined,
      addRoleUsers,
      removeRoleUsers,
      changeRolesWithAdminGuard: async () => undefined,
    });

    // role:read 能看角色列表，但批量增删成员是 role:write
    const readOnly = appWith(['role:read']);
    registerPermissionRoutes(readOnly.app, stubs(readOnly.hasPermission) as never);
    const blockedAdd = JSON.parse((await readOnly.app.inject({
      method: 'POST', url: '/v1/roles/1/users', payload: { userIds: [2, 3] },
    })).body);
    expect(blockedAdd.code).toBe(1002);
    const blockedRemove = JSON.parse((await readOnly.app.inject({
      method: 'DELETE', url: '/v1/roles/1/users', payload: { userIds: [2] },
    })).body);
    expect(blockedRemove.code).toBe(1002);
    expect(addRoleUsers).not.toHaveBeenCalled();
    expect(removeRoleUsers).not.toHaveBeenCalled();
    await readOnly.app.close();

    const allowed = appWith(['role:write']);
    registerPermissionRoutes(allowed.app, stubs(allowed.hasPermission) as never);
    const added = JSON.parse((await allowed.app.inject({
      method: 'POST', url: '/v1/roles/1/users', payload: { userIds: [2, 3] },
    })).body);
    expect(added.code).toBe(0);
    expect(added.data).toEqual({ added: 2 });
    expect(addRoleUsers).toHaveBeenCalledWith(1, [2, 3]);
    const removed = JSON.parse((await allowed.app.inject({
      method: 'DELETE', url: '/v1/roles/1/users', payload: { userIds: [2] },
    })).body);
    expect(removed.code).toBe(0);
    expect(removed.data).toEqual({ removed: 1 });
    expect(removeRoleUsers).toHaveBeenCalledWith(1, [2]);
    await allowed.app.close();
  });

  it('gates role delete behind role:write', async () => {
    const deleteRole = vi.fn(async () => undefined);
    const stubs = (hasPermission: ReturnType<typeof vi.fn>) => ({
      hasPermission,
      listRoles: async () => [],
      getRolePermissionIds: async () => [],
      countRoleUsers: async () => 0,
      createRole: vi.fn(),
      updateRole: async () => null,
      deleteRole,
      listPermissions: async () => [],
      assignPermissions: async () => undefined,
      changeRolesWithAdminGuard: async () => undefined,
    });

    const readOnly = appWith(['role:read']);
    registerPermissionRoutes(readOnly.app, stubs(readOnly.hasPermission) as never);
    const blocked = JSON.parse((await readOnly.app.inject({ method: 'DELETE', url: '/v1/roles/3' })).body);
    expect(blocked.code).toBe(1002);
    expect(deleteRole).not.toHaveBeenCalled();
    await readOnly.app.close();

    const allowed = appWith(['role:write']);
    registerPermissionRoutes(allowed.app, stubs(allowed.hasPermission) as never);
    const deleted = JSON.parse((await allowed.app.inject({ method: 'DELETE', url: '/v1/roles/3' })).body);
    expect(deleted.code).toBe(0);
    expect(deleteRole).toHaveBeenCalledWith(3);
    await allowed.app.close();
  });

  it('lists restricted agents for a role behind role:read', async () => {
    const listRestrictedAgentsForRole = vi.fn(async () => [{ id: 8, name: '财务助手' }]);
    const stubs = (hasPermission: ReturnType<typeof vi.fn>) => ({
      hasPermission,
      listRoles: async () => [],
      getRolePermissionIds: async () => [],
      countRoleUsers: async () => 0,
      createRole: vi.fn(),
      updateRole: async () => null,
      listPermissions: async () => [],
      assignPermissions: async () => undefined,
      changeRolesWithAdminGuard: async () => undefined,
    });

    const denied = appWith([]);
    registerPermissionRoutes(denied.app, stubs(denied.hasPermission) as never, undefined, {
      listRestrictedAgentsForRole,
    } as never);
    const blocked = JSON.parse((await denied.app.inject({ method: 'GET', url: '/v1/roles/3/visible-agents' })).body);
    expect(blocked.code).toBe(1002);
    expect(listRestrictedAgentsForRole).not.toHaveBeenCalled();
    await denied.app.close();

    const allowed = appWith(['role:read']);
    registerPermissionRoutes(allowed.app, stubs(allowed.hasPermission) as never, undefined, {
      listRestrictedAgentsForRole,
    } as never);
    const ok = JSON.parse((await allowed.app.inject({ method: 'GET', url: '/v1/roles/3/visible-agents' })).body);
    expect(ok.code).toBe(0);
    expect(ok.data).toEqual([{ id: 8, name: '财务助手' }]);
    expect(listRestrictedAgentsForRole).toHaveBeenCalledWith(3);
    await allowed.app.close();
  });

  it('requires audit:read for audit logs', async () => {
    const denied = appWith([]);
    const list = vi.fn(async () => ({ records: [], total: 0, page: 1, size: 20 }));
    registerAuditLogRoutes(denied.app, {
      auditLogService: { list, get: vi.fn() } as never,
      permissionService: { hasPermission: denied.hasPermission },
    });
    const blocked = JSON.parse((await denied.app.inject({ method: 'GET', url: '/v1/audit/logs' })).body);
    expect(blocked.code).toBe(1002);
    expect(list).not.toHaveBeenCalled();
    await denied.app.close();

    const allowed = appWith(['audit:read']);
    registerAuditLogRoutes(allowed.app, {
      auditLogService: { list, get: vi.fn(async () => ({ id: 1 })) } as never,
      permissionService: { hasPermission: allowed.hasPermission },
    });
    const ok = JSON.parse((await allowed.app.inject({ method: 'GET', url: '/v1/audit/logs' })).body);
    expect(ok.code).toBe(0);
    await allowed.app.close();
  });

  it('lets agent:write load enabled MCP servers without mcp:read', async () => {
    const { app, hasPermission } = appWith(['agent:write']);
    const listEnabled = vi.fn(async () => [{ id: 1, name: 'fs' }]);
    const list = vi.fn(async () => []);
    registerMcpServerRoutes(app, {
      mcpServerService: { listEnabled, list } as never,
      mcpClientManager: {} as never,
      userMcpPreferenceService: {} as never,
      permissionService: { hasPermission },
    });
    const enabled = JSON.parse((await app.inject({ method: 'GET', url: '/v1/mcp-servers/enabled' })).body);
    expect(enabled.code).toBe(0);
    expect(listEnabled).toHaveBeenCalled();
    const governance = JSON.parse((await app.inject({ method: 'GET', url: '/v1/mcp-servers' })).body);
    expect(governance.code).toBe(1002);
    expect(list).not.toHaveBeenCalled();
    await app.close();
  });

  it('uses scheduled-task:read for cross-user task lists', async () => {
    const jwt = {
      validateAccessToken: () => true,
      getUserIdFromToken: () => 7,
    };
    const listAll = vi.fn(async () => ({ records: [], total: 0 }));
    const listByUser = vi.fn(async () => []);

    const denied = Fastify();
    denied.setErrorHandler(handleError);
    registerScheduledTaskRoutes(denied, {
      jwt: jwt as never,
      service: { listAll, listByUser } as never,
      permission: { hasPermission: async (_userId: number, code: string) => code === 'session:read' } as never,
      sessionService: { findSession: vi.fn(async () => null) } as never,
    });
    const blocked = JSON.parse((await denied.inject({
      method: 'GET', url: '/v1/scheduled-tasks/all', headers: { authorization: 'Bearer t' },
    })).body);
    expect(blocked.code).toBe(1002);
    expect(listAll).not.toHaveBeenCalled();
    const own = JSON.parse((await denied.inject({
      method: 'GET', url: '/v1/scheduled-tasks', headers: { authorization: 'Bearer t' },
    })).body);
    expect(own.code).toBe(0);
    expect(listByUser).toHaveBeenCalled();
    await denied.close();

    const allowed = Fastify();
    allowed.setErrorHandler(handleError);
    registerScheduledTaskRoutes(allowed, {
      jwt: jwt as never,
      service: { listAll, listByUser } as never,
      permission: { hasPermission: async (_userId: number, code: string) => code === 'scheduled-task:read' } as never,
      sessionService: { findSession: vi.fn(async () => null) } as never,
    });
    const ok = JSON.parse((await allowed.inject({
      method: 'GET', url: '/v1/scheduled-tasks/all', headers: { authorization: 'Bearer t' },
    })).body);
    expect(ok.code).toBe(0);
    expect(listAll).toHaveBeenCalled();
    await allowed.close();
  });

  it('lets any authenticated user preview cron without scheduled-task:read', async () => {
    const jwt = {
      validateAccessToken: () => true,
      getUserIdFromToken: () => 7,
    };
    const previewCron = vi.fn(() => ({ valid: true, oneShot: false, nextFireTimes: ['2026-10-27 09:00:00'], message: null }));

    // 默认角色用户：一个 scheduled-task 权限码都没有（V001/V121 的口径）
    const app = Fastify();
    app.setErrorHandler(handleError);
    registerScheduledTaskRoutes(app, {
      jwt: jwt as never,
      service: { previewCron } as never,
      permission: { hasPermission: async () => false } as never,
      sessionService: { findSession: vi.fn(async () => null) } as never,
    });
    const ok = JSON.parse((await app.inject({
      method: 'POST', url: '/v1/scheduled-tasks/cron-preview',
      headers: { authorization: 'Bearer t' },
      payload: { expression: '0 0 9 * * ?', count: 3 },
    })).body);
    expect(ok.code).toBe(0);
    expect(previewCron).toHaveBeenCalledWith('0 0 9 * * ?', 3);
    const anon = JSON.parse((await app.inject({
      method: 'POST', url: '/v1/scheduled-tasks/cron-preview',
      payload: { expression: '0 0 9 * * ?' },
    })).body);
    expect(anon.code).toBe(1001);
    expect(previewCron).toHaveBeenCalledTimes(1);
    await app.close();
  });
});
