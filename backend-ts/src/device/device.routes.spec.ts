import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { registerDeviceRoutes } from './device.routes.js';
import type { DeviceService } from './device.service.js';

describe('device routes', () => {
  function application(deviceService: Partial<DeviceService>) {
    const app = Fastify();
    app.setErrorHandler(handleError);
    app.addHook('preHandler', (req, _r, done) => {
      req.userId = 7;
      done();
    });
    registerDeviceRoutes(app, deviceService as DeviceService);
    return app;
  }

  it('GET /v1/users/me/devices 透传可选 deviceId', async () => {
    const listMine = vi.fn(async () => ({ localDevices: [], onlineClients: [] }));
    const app = application({ listMine });
    const res = await app.inject({ method: 'GET', url: '/v1/users/me/devices?deviceId=dev-a' });
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toBe(0);
    expect(listMine).toHaveBeenCalledWith(7, 'dev-a');
    await app.close();
  });

  it('DELETE 在线设备走业务信封', async () => {
    const removeMine = vi.fn(async () => {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '在线设备不能移除，请先退出该设备上的 Mao');
    });
    const app = application({ removeMine });
    const res = await app.inject({ method: 'DELETE', url: '/v1/users/me/devices/dev-a' });
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toBe(2001);
    expect(res.json().message).toContain('在线设备不能移除');
    await app.close();
  });

  it('GET local-workspaces 设备不存在回 DEVICE_NOT_FOUND', async () => {
    const listDeviceWorkspaces = vi.fn(async () => {
      throw new BusinessException(ErrorCode.DEVICE_NOT_FOUND);
    });
    const app = application({ listDeviceWorkspaces });
    const res = await app.inject({ method: 'GET', url: '/v1/users/me/devices/missing/local-workspaces' });
    expect(res.json().code).toBe(3066);
    await app.close();
  });
});
