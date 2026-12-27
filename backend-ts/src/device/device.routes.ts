import type { FastifyInstance } from 'fastify';
import { requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf, pathParam, queryOptStr } from '../common/request.js';
import type { DeviceService } from './device.service.js';

export function registerDeviceRoutes(app: FastifyInstance, deviceService: DeviceService): void {
  app.get('/v1/users/me/devices', async (request, reply) => {
    const userId = requireUserId(request);
    const deviceId = queryOptStr(request, 'deviceId') ?? null;
    return sendOk(reply, await deviceService.listMine(userId, deviceId));
  });

  app.patch('/v1/users/me/devices/:deviceId', async (request, reply) => {
    const userId = requireUserId(request);
    const deviceId = pathParam(request, 'deviceId');
    const body = bodyOf<{ deviceName?: unknown }>(request);
    const currentDeviceId = queryOptStr(request, 'deviceId') ?? null;
    return sendOk(reply, await deviceService.renameMine(userId, deviceId, body.deviceName, currentDeviceId));
  });

  app.delete('/v1/users/me/devices/:deviceId', async (request, reply) => {
    const userId = requireUserId(request);
    const deviceId = pathParam(request, 'deviceId');
    await deviceService.removeMine(userId, deviceId);
    return sendOk(reply);
  });

  app.get('/v1/users/me/devices/:deviceId/local-workspaces', async (request, reply) => {
    const userId = requireUserId(request);
    const deviceId = pathParam(request, 'deviceId');
    return sendOk(reply, await deviceService.listDeviceWorkspaces(userId, deviceId));
  });
}
