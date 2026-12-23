import type { FastifyInstance } from 'fastify';
import { requireAnyRequestPermission, requirePermission, requireRequestPermission, requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf, pathId } from '../common/request.js';
import type { Permission, Role } from '../user/types.js';
import type { PermissionService } from './permission.service.js';
import type { RoleSkillGrantService } from './role-skill-grant.service.js';
import type { AgentRoleVisibilityService } from '../agent/agent-role-visibility.service.js';

export function registerPermissionRoutes(
  app: FastifyInstance,
  permissionService: PermissionService,
  roleSkillGrants?: RoleSkillGrantService,
  roleVisibility?: AgentRoleVisibilityService,
): void {
  app.get('/v1/roles', async (request, reply) => {
    await requireAnyRequestPermission(permissionService, request, ['role:read', 'user:write']);
    const roles = await permissionService.listRoles();
    const voList = await Promise.all(roles.map((r) => toRoleVO(r, permissionService)));
    return sendOk(reply, voList);
  });

  app.post('/v1/roles', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    const body = bodyOf<{ name?: string; code?: string; description?: string }>(request);
    const role = await permissionService.createRole(body.name ?? '', body.code ?? '', body.description);
    return sendOk(reply, await toRoleVO(role, permissionService));
  });

  app.put('/v1/roles/:id', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    const body = bodyOf<{ name?: string; description?: string }>(request);
    const role = await permissionService.updateRole(pathId(request), body.name, body.description);
    return sendOk(reply, role ? await toRoleVO(role, permissionService) : null);
  });

  app.delete('/v1/roles/:id', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    await permissionService.deleteRole(pathId(request));
    return sendOk(reply);
  });

  app.get('/v1/permissions', async (request, reply) => {
    await requireRequestPermission(permissionService, request, 'role:read');
    const list = await permissionService.listPermissions();
    return sendOk(reply, list.map(toPermissionVO));
  });

  app.put('/v1/roles/:id/permissions', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    const body = bodyOf<{ permissionIds?: number[] }>(request);
    await permissionService.assignPermissions(pathId(request), body.permissionIds ?? []);
    return sendOk(reply);
  });

  app.post('/v1/roles/:id/users', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    const body = bodyOf<{ userIds?: number[] }>(request);
    // 角色侧批量添加成员：幂等，已加入的用户跳过，返回实际新增数
    const result = await permissionService.addRoleUsers(pathId(request), body.userIds ?? []);
    return sendOk(reply, result);
  });

  app.delete('/v1/roles/:id/users', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    const body = bodyOf<{ userIds?: number[] }>(request);
    // 角色侧批量移除成员：幂等，未绑定的用户跳过；ADMIN 角色带最后管理员守卫
    const result = await permissionService.removeRoleUsers(pathId(request), body.userIds ?? []);
    return sendOk(reply, result);
  });

  app.put('/v1/users/:id/roles', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'user:write');
    const body = bodyOf<{ roleIds?: number[] }>(request);
    const targetUserId = pathId(request);
    const roleIds = body.roleIds ?? [];
    // 断言 + 写入同事务（锁 ADMIN 绑定），避免并发双降级清空全部管理员
    await permissionService.changeRolesWithAdminGuard(targetUserId, roleIds);
    return sendOk(reply);
  });

  if (roleSkillGrants) {
    registerRoleSkillGrantRoutes(app, permissionService, roleSkillGrants);
  }

  app.get('/v1/roles/:id/visible-agents', async (request, reply) => {
    await requireRequestPermission(permissionService, request, 'role:read');
    const roleId = pathId(request);
    if (roleVisibility == null) {
      return sendOk(reply, []);
    }
    return sendOk(reply, await roleVisibility.listRestrictedAgentsForRole(roleId));
  });
}

function registerRoleSkillGrantRoutes(
  app: FastifyInstance,
  permissionService: PermissionService,
  roleSkillGrants: RoleSkillGrantService,
): void {
  app.get('/v1/roles/:id/skills', async (request, reply) => {
    await requireRequestPermission(permissionService, request, 'role:read');
    const grants = await roleSkillGrants.listForRole(pathId(request));
    return sendOk(reply, grants);
  });

  app.put('/v1/roles/:id/skills', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'role:write');
    const body = bodyOf<{ grants?: unknown }>(request);
    await roleSkillGrants.replaceForRole(pathId(request), body.grants);
    return sendOk(reply);
  });

  app.get('/v1/role-skill-grants', async (request, reply) => {
    await requireRequestPermission(permissionService, request, 'role:read');
    return sendOk(reply, await roleSkillGrants.listAll());
  });
}

async function toRoleVO(role: Role, permissionService: PermissionService) {
  return {
    id: role.id,
    name: role.name,
    code: role.code,
    description: role.description,
    permissionIds: await permissionService.getRolePermissionIds(role.id!),
    userCount: await permissionService.countRoleUsers(role.id!),
  };
}

function toPermissionVO(perm: Permission) {
  return {
    id: perm.id,
    name: perm.name,
    code: perm.code,
    description: perm.description,
  };
}
