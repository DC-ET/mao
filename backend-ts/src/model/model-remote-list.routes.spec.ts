import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { ErrorCode } from '../common/error-code.js';
import { handleError } from '../common/http-error.js';
import { registerModelRoutes } from './model.routes.js';
import type { ModelService } from './model.service.js';

describe('model routes（拉取模型列表）', () => {
  function buildApp(options: { permissions?: string[] } = {}) {
    const permissions = options.permissions ?? ['model:write'];
    const fetchRemoteModels = vi.fn(async () => ({
      models: [{ id: 'gpt-4o', existing: false }],
      total: 1,
    }));
    const app = Fastify();
    app.setErrorHandler(handleError);
    app.addHook('preHandler', (request, _reply, done) => {
      (request as unknown as { userId: number }).userId = 9;
      done();
    });
    registerModelRoutes(app, {
      modelService: { fetchRemoteModels } as unknown as ModelService,
      permissionService: {
        hasPermission: vi.fn(async (_userId: number, code: string) => permissions.includes(code)),
      },
    });
    return { app, fetchRemoteModels };
  }

  it('POST /v1/models/remote-list 要求 model:write 并透传参数与当前管理员 id', async () => {
    const { app, fetchRemoteModels } = buildApp();
    const payload = {
      baseUrl: 'https://api.example.test/v1',
      apiProtocol: 'anthropic',
      modelType: 'audio',
      apiKey: '',
      authType: 'api_key',
      clientImpersonation: 'claude_code',
      existingModelId: 7,
    };
    const res = await app.inject({ method: 'POST', url: '/v1/models/remote-list', payload });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual({ models: [{ id: 'gpt-4o', existing: false }], total: 1 });
    expect(fetchRemoteModels).toHaveBeenCalledWith(payload, 9);
  });

  it('无 model:write 权限时拒绝', async () => {
    const { app, fetchRemoteModels } = buildApp({ permissions: ['model:read'] });
    const res = await app.inject({ method: 'POST', url: '/v1/models/remote-list', payload: {} });
    expect(res.json().code).toBe(ErrorCode.FORBIDDEN.code);
    expect(fetchRemoteModels).not.toHaveBeenCalled();
  });
});
