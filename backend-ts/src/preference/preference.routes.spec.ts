import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { handleError } from '../common/http-error.js';
import { registerUserTaskPanelPreferenceRoutes, TASK_PANEL_UPDATED_EVENT } from './preference.routes.js';
import type { UserTaskPanelPreferenceService } from './task-panel-preference.service.js';
import type { TaskPanelPreferenceStateWithVersion } from './types.js';

/**
 * 任务面板偏好写入后的 WS 广播。
 *
 * 回归背景：CLI / 别端用 REST 改了分组头像，已打开的桌面端面板不会刷新
 * （`useTaskPanelPrefs` 只在进入面板时拉一次）。服务端在 PUT 成功后按用户广播
 * `task_panel_updated{version}`，客户端据此重拉整表。
 */

const SAVED: TaskPanelPreferenceStateWithVersion = {
  groupAliases: { 'CLOUD:mao': '主仓库' },
  groupAvatars: { 'CLOUD:mao': '/uploads/new.png' },
  foldedGroups: ['CLOUD:old'],
  version: 7,
};

function buildApp(options: {
  save?: () => Promise<TaskPanelPreferenceStateWithVersion>;
  withRegistry?: boolean;
  registryThrows?: boolean;
  unauthenticated?: boolean;
} = {}) {
  const sent: Array<{ userId: number; event: { type: string; sessionId: number | null; data: unknown } }> = [];
  const registry = {
    send: (userId: number, event: { type: string; sessionId: number | null; data: unknown }) => {
      if (options.registryThrows) throw new Error('ws down');
      sent.push({ userId, event });
    },
  };
  const taskPanelPreferenceService = {
    get: vi.fn(async () => SAVED),
    save: vi.fn(options.save ?? (async () => SAVED)),
  } as unknown as UserTaskPanelPreferenceService;

  const app = Fastify();
  app.setErrorHandler(handleError);
  if (options.unauthenticated !== true) {
    app.addHook('preHandler', (request, _reply, done) => {
      (request as unknown as { userId: number }).userId = 9;
      done();
    });
  }
  registerUserTaskPanelPreferenceRoutes(app, {
    weixinPreferenceService: {} as never,
    weixinVoiceReplyDefault: false,
    taskPanelPreferenceService,
    wsRegistry: options.withRegistry === false ? null : registry,
  });
  return { app, sent, taskPanelPreferenceService };
}

describe('task-panel 偏好保存后的 WS 广播', () => {
  it('保存成功后按用户广播 task_panel_updated，带新版本号且不绑会话', async () => {
    const { app, sent } = buildApp();

    const res = await app.inject({
      method: 'PUT',
      url: '/v1/user-preferences/task-panel',
      payload: { groupAvatars: { 'CLOUD:mao': '/uploads/new.png' } },
    });

    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].userId).toBe(9);
    expect(sent[0].event.type).toBe(TASK_PANEL_UPDATED_EVENT);
    expect(sent[0].event.sessionId).toBeNull();
    expect(sent[0].event.data).toEqual({ version: 7 });
  });

  it('广播在保存之后：保存抛冲突（3032）时一帧都不发', async () => {
    const conflict = Object.assign(new Error('偏好设置已在其他端被修改'), { code: 3032 });
    const { app, sent } = buildApp({ save: async () => { throw conflict; } });

    const res = await app.inject({
      method: 'PUT',
      url: '/v1/user-preferences/task-panel',
      payload: { foldedGroups: ['CLOUD:x'], expectedVersion: 3 },
    });

    expect(res.statusCode).not.toBe(200);
    expect(sent).toHaveLength(0);
  });

  it('未注入 registry（精简装配 / 单测）时保存照常成功，不报错', async () => {
    const { app, sent } = buildApp({ withRegistry: false });

    const res = await app.inject({
      method: 'PUT',
      url: '/v1/user-preferences/task-panel',
      payload: { foldedGroups: ['CLOUD:x'] },
    });

    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(0);
  });

  it('广播本身抛错不影响写入结果（推送失败不能让用户保存失败）', async () => {
    const { app } = buildApp({ registryThrows: true });

    const res = await app.inject({
      method: 'PUT',
      url: '/v1/user-preferences/task-panel',
      payload: { foldedGroups: ['CLOUD:x'] },
    });

    expect(res.statusCode).toBe(200);
    expect((res.json().data as TaskPanelPreferenceStateWithVersion).version).toBe(7);
  });

  it('GET 只读不广播', async () => {
    const { app, sent } = buildApp();
    const res = await app.inject({ method: 'GET', url: '/v1/user-preferences/task-panel' });
    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(0);
  });
});
