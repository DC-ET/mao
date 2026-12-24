import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerSharedWorkspaceRoutes } from './shared-workspace.routes.js';
import type { SharedWorkspaceService } from './shared-workspace.service.js';

describe('shared workspace routes', () => {
  function application(service: Partial<SharedWorkspaceService>) {
    const app = Fastify();
    app.setErrorHandler(handleError);
    app.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    registerSharedWorkspaceRoutes(app, service as SharedWorkspaceService);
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
    const create = vi.fn(async () => ({ id: 1, name: '协作', workspacePath: '/tmp/x', creatorUserId: 7, role: 'ADMIN' }));
    const app = application({ create });
    const res = await app.inject({ method: 'POST', url: '/v1/shared-workspaces', payload: { name: '协作' } });
    expect(res.json().code).toBe(0);
    expect(create).toHaveBeenCalledWith(7, '协作');
    await app.close();
  });
});
