import type { FastifyInstance } from 'fastify';
import { requirePermission, requireUserId, sendOk } from '../common/http-error.js';
import { bodyOf, pathParam } from '../common/request.js';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { SystemSettingService, CLOUD_APPROVAL_POLICY_KEY } from './settings.service.js';
import type { ModelLookup } from './types.js';
import { CloudApprovalTestService } from './cloud-approval-test.service.js';
import type { LlmCallService } from '../usage/llm-call.service.js';
import {
  parseCloudApprovalPolicy,
  normalizeCloudApprovalPolicyInput,
  resolveCloudApprovalEnabled,
  normalizeCloudApprovalUserMode,
  DEFAULT_HIGH_RISK_CRITERIA,
  DEFAULT_LOW_RISK_CRITERIA,
} from '../harness/cloud-approval/cloud-approval-policy.js';
import { resolveDecisionModelById } from '../harness/cloud-approval/resolve-decision-model.js';

/** 用户三态读写端口：cloud_approval_mode 只允许经管理接口写入（技术方案 §4.1）。 */
export interface CloudApprovalUserModeStore {
  readMode(userId: number): Promise<string | null>;
  updateMode(userId: number, mode: string): Promise<string>;
  /** 全局关时清空模型的前置检查：仍有 FORCE_ON 用户则拒绝。 */
  countForceOnUsers(): Promise<number>;
}

export interface CloudApprovalRoutesDeps {
  systemSettingService: SystemSettingService;
  modelLookup: ModelLookup;
  userModeStore: CloudApprovalUserModeStore;
  permissionService: { hasPermission(userId: number, code: string): Promise<boolean> };
  /** 规则测试依赖（可选）：settingRepo + 记账服务；未注入时测试端点不可用。 */
  settingRepo?: import('./types.js').SystemSettingRepository;
  llmCallService?: LlmCallService | null;
}

/**
 * 云端智能审批配置接口（2026-12-16 技术方案 §4.2）：
 * - GET/PUT /v1/cloud-approval/policy（settings:read / settings:write）：整体 JSON 策略。
 * - GET/PUT /v1/users/:id/cloud-approval（user:read / user:write）：用户三态与生效态。
 * PUT 策略与写用户三态复用 settings.service.update 的 validateValue 分支，通用键值更新不可绕过校验。
 */
export function registerCloudApprovalRoutes(app: FastifyInstance, deps: CloudApprovalRoutesDeps): void {
  const { systemSettingService, modelLookup, userModeStore, permissionService } = deps;
  app.get('/v1/cloud-approval/policy', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'settings:read');
    const raw = await systemSettingService.getValue(CLOUD_APPROVAL_POLICY_KEY);
    return sendOk(reply, { policy: parseCloudApprovalPolicy(raw) });
  });

  app.put('/v1/cloud-approval/policy', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'settings:write');
    const body = bodyOf<{ policy?: unknown }>(request);
    const normalized = normalizeCloudApprovalPolicyInput(body.policy);
    await assertPolicyModelAvailable(normalized, modelLookup, userModeStore);
    await systemSettingService.update(CLOUD_APPROVAL_POLICY_KEY, JSON.stringify(normalized));
    return sendOk(reply, { policy: normalized });
  });

  // 默认规则模板（恢复默认按钮用）：settings:read 即可取，不落库。
  app.get('/v1/cloud-approval/default-criteria', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'settings:read');
    return sendOk(reply, { policy: { highRiskCriteria: DEFAULT_HIGH_RISK_CRITERIA, lowRiskCriteria: DEFAULT_LOW_RISK_CRITERIA } });
  });

  app.get('/v1/users/:id/cloud-approval', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'user:read');
    const targetId = parseUserId(pathParam(request, 'id'));
    const mode = normalizeCloudApprovalUserMode(await userModeStore.readMode(targetId));
    const raw = await systemSettingService.getValue(CLOUD_APPROVAL_POLICY_KEY);
    const policy = parseCloudApprovalPolicy(raw);
    const modelState = await policyModelState(policy, modelLookup);
    return sendOk(reply, {
      mode,
      effectiveEnabled: resolveCloudApprovalEnabled(policy, mode) && modelState === 'available',
      globalEnabled: policy.enabled,
      modelState,
    });
  });

  app.put('/v1/users/:id/cloud-approval', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'user:write');
    const targetId = parseUserId(pathParam(request, 'id'));
    const body = bodyOf<{ mode?: unknown }>(request);
    const rawMode = body.mode;
    if (typeof rawMode !== 'string'
      || !['INHERIT', 'FORCE_ON', 'FORCE_OFF'].includes(rawMode.trim().toUpperCase())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'mode 仅支持 INHERIT / FORCE_ON / FORCE_OFF');
    }
    const mode = normalizeCloudApprovalUserMode(rawMode);
    // 强制开启但全局无可用模型：直接拒绝，避免「开了却全走降级放行」的静默失效。
    if (mode === 'FORCE_ON') {
      const raw = await systemSettingService.getValue(CLOUD_APPROVAL_POLICY_KEY);
      const policy = parseCloudApprovalPolicy(raw);
      const modelState = await policyModelState(policy, modelLookup);
      if (modelState !== 'available') {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '全局策略暂未配置可用决策模型，无法强制开启');
      }
    }
    const saved = await userModeStore.updateMode(targetId, mode);
    return sendOk(reply, { mode: saved });
  });

  // 规则测试（技术方案 §6）：settings:write；请求用草稿，不持久化、不执行工具、
  // 不触发线上熔断（独立评分链路）。测试产生模型费用并记 CLOUD_APPROVAL_TEST 流水（归操作管理员）。
  app.post('/v1/cloud-approval/test', async (request, reply) => {
    const userId = requireUserId(request);
    await requirePermission(permissionService, userId, 'settings:write');
    if (deps.settingRepo == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '规则测试未装配');
    }
    const body = bodyOf<{ draft?: unknown; input?: { tool?: unknown; arguments?: unknown; recentCalls?: unknown } }>(request);
    const scoped = new CloudApprovalTestService({
      settingRepo: deps.settingRepo,
      modelLookup,
      llmCallService: deps.llmCallService ?? null,
      actorUserId: userId,
    });
    if (body.input != null) {
      const tool = typeof body.input.tool === 'string' ? body.input.tool : '';
      const args = (body.input.arguments ?? {}) as Record<string, unknown>;
      if (tool === '' || typeof args !== 'object' || Array.isArray(args)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '测试输入必须包含 tool 与 arguments 对象');
      }
      const recentCalls = Array.isArray(body.input.recentCalls)
        ? body.input.recentCalls.slice(0, 5).map((c) => c as { tool: string; arguments: Record<string, unknown> })
        : undefined;
      const row = await scoped.runOne({ tool, arguments: args, recentCalls }, body.draft);
      return sendOk(reply, { rows: [row], pass: row.decision !== 'error' && !row.mismatch });
    }
    const result = await scoped.runBatch(body.draft);
    return sendOk(reply, result);
  });
}

function parseUserId(raw: string): number {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '无效的用户 ID');
  }
  return id;
}

/** 策略保存联动校验（技术方案 §4.1）：enabled 必须有模型；清空模型时不得残留 FORCE_ON 用户。 */
async function assertPolicyModelAvailable(
  policy: ReturnType<typeof normalizeCloudApprovalPolicyInput>,
  modelLookup: ModelLookup,
  userModeStore: CloudApprovalUserModeStore,
): Promise<void> {
  if (policy.decisionModelId == null) {
    if (policy.enabled) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '开启云端智能审批前必须选择决策模型');
    }
    const forceOn = await userModeStore.countForceOnUsers();
    if (forceOn > 0) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID,
        `仍有 ${forceOn} 个用户强制开启云端审批，清空决策模型前请先改回跟随或强制关闭`,
      );
    }
    return;
  }
  const model = await modelLookup.findById(policy.decisionModelId);
  if (resolveDecisionModelById(policy.decisionModelId, model) == null) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID,
      '指定的模型不是可用的决策模型（需启用中的 decision 模型且使用 API Key 凭证、端点/模型名/Key 齐全）',
    );
  }
}

type PolicyModelState = 'available' | 'no_model' | 'model_unusable';

async function policyModelState(policy: ReturnType<typeof parseCloudApprovalPolicy>, modelLookup: ModelLookup): Promise<PolicyModelState> {
  if (policy.decisionModelId == null) return 'no_model';
  const model = await modelLookup.findById(policy.decisionModelId);
  return resolveDecisionModelById(policy.decisionModelId, model) != null ? 'available' : 'model_unusable';
}
