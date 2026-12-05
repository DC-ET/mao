import type { FastifyInstance } from 'fastify';
import { requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf } from '../common/request.js';
import type { UserTaskPanelPreferenceService } from './task-panel-preference.service.js';
import type { UserWeixinPreferenceService } from './weixin-preference.service.js';
import type { TaskPanelPreferenceSaveState, TaskPanelPreferenceStateWithVersion, WeixinPreferenceVO } from './types.js';
import { wsEvent } from '../session/ws/ws-event.js';

/**
 * 任务面板偏好变更事件：用户级（sessionId=null）。
 *
 * 切分组头像 / 别名 / 折叠走的是 REST（CLI、桌面、飞书都可能触发），而桌面端
 * `useTaskPanelPrefs` 只在进入面板时拉一次。没有这条推送时，别端写入后已打开的面板
 * 会一直显示旧头像，直到手动刷新。事件只带 version，由客户端决定是否重拉整表。
 */
export const TASK_PANEL_UPDATED_EVENT = 'task_panel_updated';

export interface PreferenceRouteDeps {
  weixinPreferenceService: UserWeixinPreferenceService;
  taskPanelPreferenceService: UserTaskPanelPreferenceService;
  weixinVoiceReplyDefault: boolean;
  /** 按用户广播 WS 事件（与 InboxService 同一收口）；未注入时不推送（单测 / 精简装配）。 */
  wsRegistry?: { send(userId: number, event: { type: string; sessionId: number | null; data: unknown }): void } | null;
}

interface SaveWeixinPreferenceRequest {
  voiceReply?: boolean | null;
}

interface TaskPanelPreferenceRequest {
  groupAliases?: Record<string, string> | null;
  groupAvatars?: Record<string, string> | null;
  foldedGroups?: string[] | null;
  /** 客户端 GET 时拿到的 version；带上即启用乐观锁校验。 */
  expectedVersion?: number | null;
}

/** 区分「旧客户端未传（保留已有别名）」与「显式传 {}（清空）」。 */

export function registerPreferenceRoutes(app: FastifyInstance, deps: PreferenceRouteDeps): void {
  registerUserWeixinPreferenceRoutes(app, deps);
  registerUserTaskPanelPreferenceRoutes(app, deps);
}

export function registerUserWeixinPreferenceRoutes(app: FastifyInstance, deps: PreferenceRouteDeps): void {
  const { weixinPreferenceService, weixinVoiceReplyDefault } = deps;

  app.get('/v1/user-preferences/weixin', async (request, reply) => {
    const userId = requireUserId(request);
    const row = await weixinPreferenceService.get(userId);
    const vo: WeixinPreferenceVO = {
      voiceReply: row != null && row.voiceReply != null ? row.voiceReply === 1 : weixinVoiceReplyDefault,
    };
    return sendOk(reply, vo);
  });

  app.put('/v1/user-preferences/weixin', async (request, reply) => {
    const userId = requireUserId(request);
    const body = bodyOf<SaveWeixinPreferenceRequest>(request);
    const voiceReply = body.voiceReply === true;
    await weixinPreferenceService.save(userId, voiceReply);
    return sendOk(reply, { voiceReply } satisfies WeixinPreferenceVO);
  });
}

export function registerUserTaskPanelPreferenceRoutes(app: FastifyInstance, deps: PreferenceRouteDeps): void {
  const { taskPanelPreferenceService, wsRegistry } = deps;

  app.get('/v1/user-preferences/task-panel', async (request, reply) => {
    const userId = requireUserId(request);
    return sendOk(reply, toTaskPanelVO(await taskPanelPreferenceService.get(userId)));
  });

  app.put('/v1/user-preferences/task-panel', async (request, reply) => {
    const userId = requireUserId(request);
    const body = bodyOf<TaskPanelPreferenceRequest>(request);
    const state: TaskPanelPreferenceSaveState = {
      // 旧客户端不传 groupAliases / groupAvatars / foldedGroups 时保留已有值（service 层区分 undefined 与显式清空）。
      groupAliases: body.groupAliases ?? undefined,
      groupAvatars: body.groupAvatars ?? undefined,
      foldedGroups: body.foldedGroups ?? undefined,
      expectedVersion: body.expectedVersion == null ? null : Number(body.expectedVersion),
    };
    const saved = toTaskPanelVO(await taskPanelPreferenceService.save(userId, state));
    // 保存成功后再广播：冲突（3032）时不该通知任何端。推送失败不影响写入结果。
    if (wsRegistry) {
      try {
        wsRegistry.send(userId, wsEvent(TASK_PANEL_UPDATED_EVENT, null, { version: saved.version }));
      } catch (e) {
        console.warn(`[preference] failed to broadcast task-panel update for user ${userId}: ${(e as Error).message}`);
      }
    }
    return sendOk(reply, saved);
  });
}

function toTaskPanelVO(state: TaskPanelPreferenceStateWithVersion): TaskPanelPreferenceStateWithVersion {
  return {
    groupAliases: state.groupAliases,
    groupAvatars: state.groupAvatars,
    foldedGroups: state.foldedGroups,
    version: state.version,
  };
}
