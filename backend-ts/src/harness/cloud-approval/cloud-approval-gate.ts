import { harnessLog } from '../log.js';
import { BusinessException } from '../../common/business-exception.js';
import { ErrorCode } from '../../common/error-code.js';
import { toJson } from '../tool/json.js';
import { matchShellDenyList } from '../shell/command-deny-list.js';
import { SystemSettingService, CLOUD_APPROVAL_POLICY_KEY } from '../../settings/settings.service.js';
import type { LlmModel } from '../../model/types.js';
import type { UserRepository } from './cloud-approval-ports.js';
import type { CloudApprovalPolicy } from './cloud-approval-policy.js';
import {
  parseCloudApprovalPolicy,
  normalizeCloudApprovalUserMode,
  resolveCloudApprovalEnabled,
} from './cloud-approval-policy.js';
import { classifyToolCall, resolveShellAction } from './cloud-approval-classifier.js';
import { resolveDecisionModelById } from './resolve-decision-model.js';
import { CloudApprovalAssessor } from './cloud-approval-assessor.js';
import type { CloudApprovalRecentCall } from './cloud-approval-assessor.js';

/** 拒绝错误码（内部工具消息用；客户端展示层统一映射为普通失败，不透出该码）。 */
export const CLOUD_APPROVAL_DENIED_CODE = 'CLOUD_APPROVAL_DENIED';

/** 拒绝结果 JSON：error 键保证 normalizeToolResult 判错；code 供内部工具消息定位。 */
function denialJson(message: string): string {
  return toJson({ error: message, code: CLOUD_APPROVAL_DENIED_CODE });
}

/** 历史样本上限（技术方案 §3.1）：同会话最近 5 次需审批调用。 */
export const MAX_RECENT_CALLS = 5;

/** 一次工具调用的最小身份集合：gate 只依赖这些字段决策。 */
export interface CloudApprovalInvocationContext {
  toolName: string;
  argumentsJson: string;
  userId: number | null;
  sessionId: number | null;
  agentId: number | null;
  /** 同会话最近 5 次需审批调用（agent-loop 懒构建后传入；null = 未构建/降级）。 */
  recentCalls: CloudApprovalRecentCall[] | null;
  /** 历史里已被 Jev 拒绝过的 (tool, arguments) 精确键；命中即短路不再评分。 */
  deniedKeys: ReadonlySet<string> | null;
}

export interface CloudApprovalGateDeps {
  settings: Pick<SystemSettingService, 'getValue'>;
  userRepo: UserRepository;
  modelLookup: (id: number) => Promise<LlmModel | null>;
  assessor: CloudApprovalAssessor;
}

export interface CloudApprovalGateResult {
  /** 'denied' = 返回拒绝错误，不执行；'allowed' = 进入原执行链；'error' = 返回原错误（黑名单/参数）。 */
  outcome: 'allowed' | 'denied' | 'error';
  /** outcome=denied/error 时的工具结果 JSON 字符串。 */
  raw?: string;
  /** 评分相关的内部信息：供测试断言与限频日志（不进工具消息）。 */
  debug?: { assessed: boolean; probability?: number; threshold?: number; reason?: string };
}

/**
 * 云端审批门（技术方案 §2）：插在 dispatchFullOutcome 所有执行分支之前，仅对 CLOUD 生效。
 *
 * 顺序：CLOUD 参数解析 → 既有 Shell 黑名单（不受开关影响）→ 固定免审 → 策略判断
 * → 精确短路 → Jev 评分。任何依赖故障（配置读取失败/模型失效/熔断/评分失败）都放行，
 * 不会捕获权限失败、任务取消或工具异常——那些发生在 gate 之后的原执行链里。
 */
export class CloudApprovalGate {
  constructor(private readonly deps: CloudApprovalGateDeps) {}

  async check(invocation: CloudApprovalInvocationContext): Promise<CloudApprovalGateResult> {
    const { toolName, argumentsJson } = invocation;

    // 1) 既有 Shell 黑名单先于 Jev 且不受任何开关影响（exec 校验 command、write_stdin 校验 input）。
    const denyMatch = matchShellCommandOrInput(toolName, argumentsJson);
    if (denyMatch) {
      harnessLog('warn', `[cloud-approval] deny-list blocked ${toolName} [${denyMatch.id}] before assessment`);
      return {
        outcome: 'error',
        raw: denialJson(`命令被拒绝：${denyMatch.reason}`),
      };
    }

    // 2) 固定免审清单。
    if (classifyToolCall(toolName, argumentsJson) === 'exempt') {
      return { outcome: 'allowed', debug: { assessed: false } };
    }

    // 3) 读取策略与用户覆盖；任何一步不可得都放行（关闭时不查模型不发请求）。
    let policy: CloudApprovalPolicy;
    try {
      policy = parseCloudApprovalPolicy(await this.deps.settings.getValue(CLOUD_APPROVAL_POLICY_KEY));
    } catch (e) {
      harnessLog('warn', `[cloud-approval] policy read failed, failing open: ${(e as Error).message}`);
      return { outcome: 'allowed', debug: { assessed: false, reason: 'policy_read_failed' } };
    }
    const userMode = normalizeCloudApprovalUserMode(await this.userModeOf(invocation.userId, invocation.sessionId));
    if (!resolveCloudApprovalEnabled(policy, userMode)) {
      return { outcome: 'allowed', debug: { assessed: false } };
    }

    // 4) 解析决策模型；失效视为审批依赖故障 → 降级放行并告警。
    const cfg = resolveDecisionModelById(policy.decisionModelId, await this.lookupModelSafe(policy.decisionModelId));
    if (!cfg) {
      harnessLog('warn', `[cloud-approval] decision model unavailable (id=${policy.decisionModelId}), failing open`);
      return { outcome: 'allowed', debug: { assessed: false, reason: 'model_unavailable' } };
    }

    // 5) 精确短路：与本次执行内已被拒绝的调用完全一致 → 直接拒绝，不再请求 Jev。
    const denyKey = invocation.deniedKeys?.has(denyKeyOf(toolName, argumentsJson));
    if (denyKey === true) {
      const raw = denialMessage(policy.threshold, null);
      return { outcome: 'denied', raw, debug: { assessed: false, threshold: policy.threshold, reason: 'exact_short_circuit' } };
    }

    // 6) 熔断：开启期间跳过 Jev 直接放行。
    const modelKey = String(cfg.modelRowId ?? cfg.endpoint);
    const acquire = this.deps.assessor.tryAcquire(modelKey);
    if (!acquire.allowed) {
      return { outcome: 'allowed', debug: { assessed: false, reason: 'circuit_open' } };
    }

    // 7) 评分。失败（超时/网络/非 2xx/无效概率）放行——降级不是低风险判定。
    const result = await this.deps.assessor.assess(cfg, {
      toolName,
      arguments: parseArguments(argumentsJson),
      recentCalls: (invocation.recentCalls ?? []).slice(0, MAX_RECENT_CALLS),
      userId: invocation.userId,
      sessionId: invocation.sessionId,
      agentId: invocation.agentId,
      threshold: policy.threshold,
      criteria: { highRiskCriteria: policy.highRiskCriteria, lowRiskCriteria: policy.lowRiskCriteria },
    }, acquire.generation);
    if (!result.ok) {
      return {
        outcome: 'allowed',
        debug: { assessed: false, reason: result.reason || 'assess_failed' },
      };
    }
    if (!result.highRisk) {
      return { outcome: 'allowed', debug: { assessed: true, probability: result.probability, threshold: policy.threshold } };
    }
    return {
      outcome: 'denied',
      raw: denialMessage(policy.threshold, result.probability),
      debug: { assessed: true, probability: result.probability, threshold: policy.threshold },
    };
  }

  private async userModeOf(userId: number | null, sessionId: number | null): Promise<string> {
    if (userId != null) {
      const user = await this.deps.userRepo.findById(userId).catch(() => null);
      if (user) return user.cloudApprovalMode ?? 'INHERIT';
    }
    if (sessionId != null) {
      // 归属缺失时按 sessionId 回查；仍无法确定则按全局策略并告警，不改执行身份。
      const owner = await this.deps.userRepo.findOwnerIdBySessionId(sessionId).catch(() => null);
      if (owner != null) {
        const user = await this.deps.userRepo.findById(owner).catch(() => null);
        if (user) return user.cloudApprovalMode ?? 'INHERIT';
      }
      harnessLog('warn', `[cloud-approval] owner unknown for session=${sessionId}, falling back to global policy`);
    }
    return 'INHERIT';
  }

  private async lookupModelSafe(id: number | null) {
    if (id == null) return null;
    try {
      return await this.deps.modelLookup(id);
    } catch (e) {
      harnessLog('warn', `[cloud-approval] model lookup failed (id=${id}): ${(e as Error).message}`);
      return null;
    }
  }
}

/** 达到阈值的拒绝消息：含分数、阈值与改用安全方案的提示（技术方案 §3.2）。 */
export function denialMessage(threshold: number, probability: number | null): string {
  if (probability == null) {
    return denialJson(
      `本次工具调用被云端安全策略拒绝（同一次执行内与先前被拒调用一致）。当前拦截阈值 ${threshold} 分。`
      + '请重新评估操作风险，选择更安全的替代方案，不得变换执行方式绕过审批。',
    );
  }
  const score = Math.round(probability * 100);
  return denialJson(
    `本次工具调用被云端安全策略拒绝。危险评分 ${score} 分，达到拦截阈值 ${threshold} 分。`
    + '请重新评估操作风险，选择更安全的替代方案，不得变换执行方式绕过审批。',
  );
}

/** 精确短路键：工具名 + 完整参数（参数有变化即不命中）。 */
export function denyKeyOf(toolName: string, argumentsJson: string): string {
  return `${toolName}\u0000${argumentsJson}`;
}

/** 黑名单前置检查：shell.exec 校验 command，shell.write_stdin 校验 input；其余工具不做文本猜测。 */
export function matchShellCommandOrInput(toolName: string, argumentsJson: string) {
  if (toolName !== 'shell') return null;
  try {
    const parsed = JSON.parse(argumentsJson) as Record<string, unknown>;
    const action = resolveShellAction(parsed);
    if (action === 'exec') return matchShellDenyList(asText(parsed.command));
    if (action === 'write_stdin') return matchShellDenyList(asText(parsed.input));
    return null;
  } catch {
    // 参数不是合法 JSON：黑名单无从检查，交给工具自身的参数错误；不能因解析失败放行文本，
    // 也不能在这里拦——保持与原行为一致（工具内 parseArgsOrError 报参数错误）。
    return null;
  }
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseArguments(argumentsJson: string): unknown {
  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return argumentsJson;
  }
}

/** 供路由层保存策略时校验（不实例化 gate）。 */
export function assertPolicyUsableWhenEnabled(policy: CloudApprovalPolicy): void {
  if (!policy.enabled) return;
  if (policy.decisionModelId == null) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '开启云端智能审批前必须选择决策模型');
  }
}
