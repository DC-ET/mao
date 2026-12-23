import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../../common/http-error.js';
import type { JwtService } from '../../crypto/jwt.service.js';
import { DEFAULT_NOTIFICATION_EVENT_PREFERENCE } from '../ops/event-preference.service.js';
import { registerTaskNotificationPreferenceRoutes } from './preference.routes.js';
import type { TaskNotificationPreferenceService } from './preference.service.js';
import type { NotificationEventPreferenceService } from '../ops/event-preference.service.js';

describe('notification-events preference routes', () => {
  function build() {
    const jwt = {
      validateAccessToken: vi.fn((token: string) => token === 'good'),
      getUserIdFromToken: vi.fn(() => 7),
    } as unknown as JwtService;
    const preference = {
      get: vi.fn(),
      save: vi.fn(),
      sendTest: vi.fn(),
    } as unknown as TaskNotificationPreferenceService;
    const eventPreference = {
      get: vi.fn(async () => ({ ...DEFAULT_NOTIFICATION_EVENT_PREFERENCE })),
      save: vi.fn(async (_userId: number, patch: Record<string, unknown>) => ({
        ...DEFAULT_NOTIFICATION_EVENT_PREFERENCE,
        ...patch,
      })),
    } as unknown as NotificationEventPreferenceService;
    const app = Fastify();
    app.setErrorHandler(handleError);
    registerTaskNotificationPreferenceRoutes(app, { jwt, preference, eventPreference });
    return { app, eventPreference };
  }

  it('GET /v1/user-preferences/notification-events 需登录并返回 11 个开关', async () => {
    const { app, eventPreference } = build();
    const unauthorized = await app.inject({ method: 'GET', url: '/v1/user-preferences/notification-events' });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.json().code).toBe(1001);
    expect(eventPreference.get).not.toHaveBeenCalled();

    const res = await app.inject({
      method: 'GET',
      url: '/v1/user-preferences/notification-events',
      headers: { authorization: 'Bearer good' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ code: 0, data: DEFAULT_NOTIFICATION_EVENT_PREFERENCE });
    expect(eventPreference.get).toHaveBeenCalledWith(7);
  });

  it('PUT /v1/user-preferences/notification-events 透传部分字段', async () => {
    const { app, eventPreference } = build();
    const res = await app.inject({
      method: 'PUT',
      url: '/v1/user-preferences/notification-events',
      headers: { authorization: 'Bearer good' },
      payload: { budgetWarnEnabled: false },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().code).toBe(0);
    expect(eventPreference.save).toHaveBeenCalledWith(7, { budgetWarnEnabled: false });
  });
});
