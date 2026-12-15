import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerUserAgentModelRoutes } from './user-agent-model.routes.js';
import type { UserAgentModelService } from './user-agent-model.service.js';

function buildApp(options: {
  permissions?: string[];
  currentUserId?: number;
  userFound?: boolean;
} = {}) {
  const permissions = options.permissions ?? [];
  const service = {
    listForUser: vi.fn(async () => ({ enabled: true, agents: [] })),
    setPreference: vi.fn(async () => undefined),
    clearPreference: vi.fn(async () => undefined),
  } as unknown as UserAgentModelService;
  const app = Fastify();
  app.setErrorHandler(handleError);
  app.addHook('preHandler', (request, _reply, done) => {
    (request as unknown as { userId: number }).userId = options.currentUserId ?? 7;
    done();
  });
  registerUserAgentModelRoutes(app, {
    userAgentModelService: service,
    permissionService: {
      hasPermission: vi.fn(async (_userId: number, code: string) => permissions.includes(code)),
    },
    userRepo: {
      findById: vi.fn(async (id: number) => (options.userFound === false ? null : { id })),
    } as never,
  });
  return { app, service };
}

describe('user agent model routes', () => {
  it('用户侧 GET/PUT/DELETE 只操作当前登录用户', async () => {
    const { app, service } = buildApp();
    const list = await app.inject({ method: 'GET', url: '/v1/users/me/agent-models' });
    expect(list.statusCode).toBe(200);
    expect(service.listForUser).toHaveBeenCalledWith(7);

    const put = await app.inject({ method: 'PUT', url: '/v1/users/me/agent-models/3', payload: { modelId: 20 } });
    expect(put.statusCode).toBe(200);
    expect(service.setPreference).toHaveBeenCalledWith(7, 3, 20, { requireClientVisible: true });

    const del = await app.inject({ method: 'DELETE', url: '/v1/users/me/agent-models/3' });
    expect(del.statusCode).toBe(200);
    expect(service.clearPreference).toHaveBeenCalledWith(7, 3);
  });

  it('用户侧 modelId 非法拒绝', async () => {
    const { app } = buildApp();
    for (const modelId of [0, -1, 'abc', null]) {
      const res = await app.inject({ method: 'PUT', url: '/v1/users/me/agent-models/3', payload: { modelId } });
      expect(res.statusCode).toBe(200);
      expect(res.json().code).toBe(2001);
    }
  });

  it('管理侧读接口要求 user:read，写接口要求 user:write', async () => {
    const readOnly = buildApp({ permissions: ['user:read'] });
    expect((await readOnly.app.inject({ method: 'GET', url: '/v1/users/8/agent-models' })).statusCode).toBe(200);
    expect(readOnly.service.listForUser).toHaveBeenCalledWith(8, { includeAllAgents: true });
    expect((await readOnly.app.inject({ method: 'PUT', url: '/v1/users/8/agent-models/3', payload: { modelId: 20 } })).statusCode).toBe(403);

    const writer = buildApp({ permissions: ['user:write'] });
    expect((await writer.app.inject({ method: 'PUT', url: '/v1/users/8/agent-models/3', payload: { modelId: 20 } })).statusCode).toBe(200);
    expect(writer.service.setPreference).toHaveBeenCalledWith(8, 3, 20);
    expect((await writer.app.inject({ method: 'DELETE', url: '/v1/users/8/agent-models/3' })).statusCode).toBe(200);
    expect(writer.service.clearPreference).toHaveBeenCalledWith(8, 3);
  });

  it('目标用户不存在返回业务错误', async () => {
    const { app } = buildApp({ permissions: ['user:read'], userFound: false });
    const res = await app.inject({ method: 'GET', url: '/v1/users/999/agent-models' });
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toBe(2001);
  });
});
