import type { FastifyInstance } from 'fastify';
import { requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf } from '../common/request.js';
import type { UserTaskPanelPreferenceService } from './task-panel-preference.service.js';
import type { UserWeixinPreferenceService } from './weixin-preference.service.js';
import type { TaskPanelPreferenceSaveState, TaskPanelPreferenceStateWithVersion, WeixinPreferenceVO } from './types.js';

export interface PreferenceRouteDeps {
  weixinPreferenceService: UserWeixinPreferenceService;
  taskPanelPreferenceService: UserTaskPanelPreferenceService;
  weixinVoiceReplyDefault: boolean;
}

interface SaveWeixinPreferenceRequest {
  voiceReply?: boolean | null;
}

interface TaskPanelPreferenceRequest {
  groupOrder?: string[] | null;
  collapsedGroups?: string[] | null;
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
  const { taskPanelPreferenceService } = deps;

  app.get('/v1/user-preferences/task-panel', async (request, reply) => {
    const userId = requireUserId(request);
    return sendOk(reply, toTaskPanelVO(await taskPanelPreferenceService.get(userId)));
  });

  app.put('/v1/user-preferences/task-panel', async (request, reply) => {
    const userId = requireUserId(request);
    const body = bodyOf<TaskPanelPreferenceRequest>(request);
    const state: TaskPanelPreferenceSaveState = {
      groupOrder: body.groupOrder ?? [],
      collapsedGroups: body.collapsedGroups ?? [],
      // 旧客户端不传 groupAliases / groupAvatars / foldedGroups 时保留已有值（service 层区分 undefined 与显式清空）。
      groupAliases: body.groupAliases ?? undefined,
      groupAvatars: body.groupAvatars ?? undefined,
      foldedGroups: body.foldedGroups ?? undefined,
      expectedVersion: body.expectedVersion == null ? null : Number(body.expectedVersion),
    };
    return sendOk(reply, toTaskPanelVO(await taskPanelPreferenceService.save(userId, state)));
  });
}

function toTaskPanelVO(state: TaskPanelPreferenceStateWithVersion): TaskPanelPreferenceStateWithVersion {
  return {
    groupOrder: state.groupOrder,
    collapsedGroups: state.collapsedGroups,
    groupAliases: state.groupAliases,
    groupAvatars: state.groupAvatars,
    foldedGroups: state.foldedGroups,
    version: state.version,
  };
}
