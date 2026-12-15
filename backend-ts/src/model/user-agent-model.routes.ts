import type { FastifyInstance } from 'fastify';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { bodyOf, pathId } from '../common/request.js';
import { requirePermission, requireUserId, sendOk } from '../common/http-error.js';
import type { UserAgentModelService } from './user-agent-model.service.js';
import type { UserRepository } from '../user/types.js';

export interface UserAgentModelRouteDeps {
  userAgentModelService: UserAgentModelService;
  permissionService: { hasPermission(userId: number, code: string): Promise<boolean> };
  userRepo: Pick<UserRepository, 'findById'>;
}

interface SetPreferenceRequest {
  modelId?: number | null;
}

function parseModelId(body: SetPreferenceRequest): number {
  const modelId = body.modelId;
  if (typeof modelId !== 'number' || !Number.isSafeInteger(modelId) || modelId <= 0) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'modelId 必须为正整数');
  }
  return modelId;
}

export function registerUserAgentModelRoutes(app: FastifyInstance, deps: UserAgentModelRouteDeps): void {
  const { userAgentModelService, permissionService, userRepo } = deps;

  app.get('/v1/users/me/agent-models', async (request, reply) => {
    const userId = requireUserId(request);
    return sendOk(reply, await userAgentModelService.listForUser(userId));
  });

  app.put('/v1/users/me/agent-models/:agentId', async (request, reply) => {
    const userId = requireUserId(request);
    const agentId = pathId(request, 'agentId');
    await userAgentModelService.setPreference(
      userId, agentId, parseModelId(bodyOf<SetPreferenceRequest>(request)), { requireClientVisible: true },
    );
    return sendOk(reply);
  });

  app.delete('/v1/users/me/agent-models/:agentId', async (request, reply) => {
    const userId = requireUserId(request);
    await userAgentModelService.clearPreference(userId, pathId(request, 'agentId'));
    return sendOk(reply);
  });

  app.get('/v1/users/:id/agent-models', async (request, reply) => {
    const currentUserId = requireUserId(request);
    await requirePermission(permissionService, currentUserId, 'user:read');
    const targetUserId = pathId(request);
    await requireTargetUser(userRepo, targetUserId);
    return sendOk(reply, await userAgentModelService.listForUser(targetUserId, { includeAllAgents: true }));
  });

  app.put('/v1/users/:id/agent-models/:agentId', async (request, reply) => {
    const currentUserId = requireUserId(request);
    await requirePermission(permissionService, currentUserId, 'user:write');
    const targetUserId = pathId(request);
    await requireTargetUser(userRepo, targetUserId);
    const agentId = pathId(request, 'agentId');
    const modelId = parseModelId(bodyOf<SetPreferenceRequest>(request));
    await userAgentModelService.setPreference(targetUserId, agentId, modelId);
    request.log.info(`[user-agent-model] admin=${currentUserId} target=${targetUserId} agent=${agentId} model=${modelId}`);
    return sendOk(reply);
  });

  app.delete('/v1/users/:id/agent-models/:agentId', async (request, reply) => {
    const currentUserId = requireUserId(request);
    await requirePermission(permissionService, currentUserId, 'user:write');
    const targetUserId = pathId(request);
    await requireTargetUser(userRepo, targetUserId);
    const agentId = pathId(request, 'agentId');
    await userAgentModelService.clearPreference(targetUserId, agentId);
    request.log.info(`[user-agent-model] admin=${currentUserId} target=${targetUserId} agent=${agentId} model=null`);
    return sendOk(reply);
  });
}

async function requireTargetUser(userRepo: Pick<UserRepository, 'findById'>, userId: number): Promise<void> {
  const user = await userRepo.findById(userId);
  if (user == null) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '用户不存在');
  }
}
