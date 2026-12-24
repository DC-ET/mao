import type { FastifyInstance } from 'fastify';
import { requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf, pathId, queryOptStr } from '../common/request.js';
import type { SharedWorkspaceRole, SharedWorkspaceVO } from '@mao/contracts';
import { wsEvent } from '../session/ws/ws-event.js';
import type { SharedWorkspaceService } from './shared-workspace.service.js';

/**
 * 共享工作区身份变更事件：用户级（sessionId=null），推给全部成员。
 *
 * 名称与头像归工作区所有、成员共用一份，而桌面端只在启动 / 手动刷新时拉列表；
 * 没有这条推送时，其他成员要等到下次刷新才看到管理员改的名字和头像。
 * 事件带变更后的名称与头像，客户端直接套用，不必再拉一次列表。
 */
export const SHARED_WORKSPACE_UPDATED_EVENT = 'shared_workspace_updated';

export interface SharedWorkspaceRouteDeps {
  /** 按用户广播 WS 事件（与任务面板偏好同一收口）；未注入时不推送（单测 / 精简装配）。 */
  wsRegistry?: { send(userId: number, event: { type: string; sessionId: number | null; data: unknown }): void } | null;
}

export function registerSharedWorkspaceRoutes(
  app: FastifyInstance,
  service: SharedWorkspaceService,
  deps: SharedWorkspaceRouteDeps = {},
): void {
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

  // 改名 / 换头像：两者都归工作区所有，只允许管理员（service 层校验），保存成功后推给全部成员。
  app.patch('/v1/shared-workspaces/:id', async (request, reply) => {
    const userId = requireUserId(request);
    const id = pathId(request, 'id');
    const body = bodyOf<{ name?: unknown; avatarUrl?: unknown }>(request);
    const workspace = await service.update(userId, id, body);
    await broadcastUpdated(service, deps.wsRegistry ?? null, workspace);
    return sendOk(reply, workspace);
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

/** 保存成功后再广播；推送失败不影响写入结果。发起人自己也会收到，客户端按最新值覆盖即可。 */
async function broadcastUpdated(
  service: SharedWorkspaceService,
  wsRegistry: SharedWorkspaceRouteDeps['wsRegistry'],
  workspace: SharedWorkspaceVO,
): Promise<void> {
  if (!wsRegistry) return;
  try {
    const memberIds = await service.listMemberUserIds(workspace.id);
    const event = wsEvent(SHARED_WORKSPACE_UPDATED_EVENT, null, {
      workspaceId: workspace.id,
      name: workspace.name,
      avatarUrl: workspace.avatarUrl,
    });
    for (const memberId of memberIds) wsRegistry.send(memberId, event);
  } catch (e) {
    console.warn(`[shared-workspace] failed to broadcast update for workspace ${workspace.id}: ${(e as Error).message}`);
  }
}
