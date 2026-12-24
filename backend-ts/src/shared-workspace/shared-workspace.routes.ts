import type { FastifyInstance } from 'fastify';
import { requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf, pathId, queryOptStr } from '../common/request.js';
import type { SharedWorkspaceRole } from '@mao/contracts';
import type { SharedWorkspaceService } from './shared-workspace.service.js';

export function registerSharedWorkspaceRoutes(app: FastifyInstance, service: SharedWorkspaceService): void {
  app.post('/v1/shared-workspaces', async (request, reply) => {
    const userId = requireUserId(request);
    const body = bodyOf<{ name?: unknown }>(request);
    return sendOk(reply, await service.create(userId, body.name));
  });

  app.get('/v1/shared-workspaces', async (request, reply) => {
    const userId = requireUserId(request);
    return sendOk(reply, await service.listMine(userId));
  });

  // 静态路径必须写在 /:id 之前，否则 member-candidates 会被当成 id。
  app.get('/v1/shared-workspaces/member-candidates', async (request, reply) => {
    requireUserId(request);
    const keyword = queryOptStr(request, 'keyword') ?? '';
    return sendOk(reply, await service.searchCandidates(keyword));
  });

  app.patch('/v1/shared-workspaces/:id', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request, 'id');
    const body = bodyOf<{ name?: unknown }>(request);
    return sendOk(reply, await service.rename(userId, id, body.name));
  });

  app.get('/v1/shared-workspaces/:id/members', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request, 'id');
    return sendOk(reply, await service.listMembers(userId, id));
  });

  app.post('/v1/shared-workspaces/:id/members', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request, 'id');
    const body = bodyOf<{ userId?: unknown; role?: SharedWorkspaceRole | null }>(request);
    const targetUserId = Number(body.userId);
    return sendOk(reply, await service.addMember(userId, id, targetUserId, body.role ?? 'MEMBER'));
  });

  app.patch('/v1/shared-workspaces/:id/members/:userId', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request, 'id');
    const targetUserId = pathId(request, 'userId');
    const body = bodyOf<{ role?: unknown }>(request);
    return sendOk(reply, await service.updateMemberRole(userId, id, targetUserId, body.role));
  });
}
