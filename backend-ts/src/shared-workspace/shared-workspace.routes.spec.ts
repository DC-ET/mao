import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { SHARED_WORKSPACE_UPDATED_EVENT, registerSharedWorkspaceRoutes } from './shared-workspace.routes.js';
import type { SharedWorkspaceService } from './shared-workspace.service.js';

describe('shared workspace routes', () => {
  function application(
    service: Partial<SharedWorkspaceService>,
    wsRegistry?: { send(userId: number, event: { type: string; sessionId: number | null; data: unknown }): void },
  ) {
    const app = Fastify();
    app.setErrorHandler(handleError);
    app.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    registerSharedWorkspaceRoutes(app, service as SharedWorkspaceService, { wsRegistry });
    return app;
  }

  it('member-candidates 不会被 :id 抢走', async () => {
    const searchCandidates = vi.fn(async () => []);
    const app = application({ searchCandidates });
    const res = await app.inject({ method: 'GET', url: '/v1/shared-workspaces/member-candidates?keyword=ab' });
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toBe(0);
    expect(searchCandidates).toHaveBeenCalledWith('ab');
    await app.close();
  });

  it('POST 创建透传名称', async () => {
    const create = vi.fn(async () => ({ id: 1, name: '协作', avatarUrl: null, workspacePath: '/tmp/x', creatorUserId: 7, role: 'ADMIN' }));
    const app = application({ create });
    const res = await app.inject({ method: 'POST', url: '/v1/shared-workspaces', payload: { name: '协作' } });
    expect(res.json().code).toBe(0);
    expect(create).toHaveBeenCalledWith(7, '协作');
    await app.close();
  });

  it('PATCH 透传名称与头像，并推给全部成员', async () => {
    const update = vi.fn(async () => ({ id: 3, name: '新名', avatarUrl: '/uploads/7/a.png', workspacePath: '/tmp/x', creatorUserId: 7, role: 'ADMIN' }));
    const listMemberUserIds = vi.fn(async () => [7, 8, 9]);
    const send = vi.fn();
    const app = application({ update, listMemberUserIds }, { send });
    const res = await app.inject({
      method: 'PATCH',
      url: '/v1/shared-workspaces/3',
      payload: { name: '新名', avatarUrl: '/uploads/7/a.png' },
    });
    expect(res.json().code).toBe(0);
    expect(update).toHaveBeenCalledWith(7, 3, { name: '新名', avatarUrl: '/uploads/7/a.png' });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls.map(([userId]) => userId)).toEqual([7, 8, 9]);
    expect(send.mock.calls[0][1]).toEqual({
      type: SHARED_WORKSPACE_UPDATED_EVENT,
      sessionId: null,
      data: { workspaceId: 3, name: '新名', avatarUrl: '/uploads/7/a.png' },
    });
    await app.close();
  });

  it('PATCH 失败时不广播', async () => {
    const update = vi.fn(async () => { throw new Error('forbidden'); });
    const listMemberUserIds = vi.fn(async () => [7]);
    const send = vi.fn();
    const app = application({ update, listMemberUserIds }, { send });
    const res = await app.inject({ method: 'PATCH', url: '/v1/shared-workspaces/3', payload: { name: '新名' } });
    expect(res.json().code).not.toBe(0);
    expect(send).not.toHaveBeenCalled();
    await app.close();
  });

  it('未注入 registry 时 PATCH 照常成功，只是不推送', async () => {
    const update = vi.fn(async () => ({ id: 3, name: '新名', avatarUrl: null, workspacePath: '/tmp/x', creatorUserId: 7, role: 'ADMIN' }));
    const listMemberUserIds = vi.fn(async () => [7]);
    const app = application({ update, listMemberUserIds });
    const res = await app.inject({ method: 'PATCH', url: '/v1/shared-workspaces/3', payload: { name: '新名' } });
    expect(res.json().code).toBe(0);
    expect(listMemberUserIds).not.toHaveBeenCalled();
    await app.close();
  });
});
