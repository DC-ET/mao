import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Agent } from '../agent/types.js';
import { USER_MODEL_PREFERENCE_ENABLED_KEY } from '../settings/settings.service.js';
import type { LlmModel } from './types.js';
import type { MysqlUserAgentModelRepository } from './user-agent-model.repository.js';
import type { UserAgentModelItemVO, UserAgentModelListVO } from './user-agent-model.types.js';

/** 只依赖必要方法的窄接口，便于单测和小装配复用。 */
export interface UserAgentModelAgentLookup {
  selectList(keyword?: string | null, includeDisabled?: boolean, clientVisibleOnly?: boolean): Promise<Agent[]>;
  findById(id: number): Promise<Agent | null>;
  findByIds(ids: number[]): Promise<Agent[]>;
}

export interface UserAgentModelModelLookup {
  findById(id: number): Promise<LlmModel | null>;
  findByIds(ids: number[]): Promise<LlmModel[]>;
}

export interface UserAgentModelSettingLookup {
  getValue(key: string): Promise<string | null>;
}

function isEnabledFlag(raw: string | null | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return value === '' || value === 'true' || value === '1';
}

function isAgentEnabled(agent: Agent): boolean {
  return (agent.enabled ?? 1) === 1;
}

function isAgentClientVisible(agent: Agent): boolean {
  return (agent.clientVisible ?? 1) === 1;
}

/** 偏好模型的运行时有效性：与 D4 一致。 */
export function isPreferenceModelAvailable(model: LlmModel | null): boolean {
  return model != null
    && (model.deleted ?? 0) !== 1
    && model.status === 1
    && (model.modelType ?? 'text') === 'text'
    && (model.clientVisible ?? 1) === 1;
}

/**
 * 用户级 Agent 模型偏好服务（技术方案 2026-12-15）。
 * 读写与解析都集中在这里；各入口只负责「在正确的轮次/锁内调用」。
 */
export class UserAgentModelService {
  constructor(
    private readonly preferenceRepo: MysqlUserAgentModelRepository,
    private readonly settingLookup: UserAgentModelSettingLookup,
    private readonly agentLookup: UserAgentModelAgentLookup,
    private readonly modelLookup: UserAgentModelModelLookup,
    private readonly agentRoleVisibility?: {
      isAgentVisibleToUser(userId: number, agent: Agent): Promise<boolean>;
      filterAgentsForClient(userId: number, agents: Agent[]): Promise<Agent[]>;
    },
  ) {}

  /** 全局开关：缺省/空/true/1 为开启，false/0 关闭。每次直读，不缓存。 */
  async isEnabled(): Promise<boolean> {
    return isEnabledFlag(await this.settingLookup.getValue(USER_MODEL_PREFERENCE_ENABLED_KEY));
  }

  /**
   * 解析用户在某 Agent 下的偏好模型；无偏好、开关关闭、Agent 不可用、模型失效均返回 null。
   * 不写回、不删除，调用方按 null 回落到原有逻辑。
   */
  async resolveForUser(userId: number | null | undefined, agentId: number | null | undefined): Promise<number | null> {
    if (userId == null || agentId == null) return null;
    if (!(await this.isEnabled())) return null;
    // Agent 有效性与偏好一次联表查出（方案 §5.1）：Agent 停用/删除时直接无偏好。
    const preference = await this.preferenceRepo.findEffective(userId, agentId);
    if (preference == null) return null;
    const model = await this.modelLookup.findById(preference.modelId);
    return isPreferenceModelAvailable(model) ? model!.id! : null;
  }

  /** 列表：客户端只列可见 Agent；已有偏好的停用/隐藏 Agent 也保留只读行。 */
  async listForUser(userId: number, opts: { includeAllAgents?: boolean } = {}): Promise<UserAgentModelListVO> {
    const includeAllAgents = opts.includeAllAgents === true;
    const enabled = await this.isEnabled();
    const preferences = await this.preferenceRepo.listByUser(userId);
    const listedAgents = includeAllAgents
      ? await this.agentLookup.selectList(null, false, false)
      : await this.agentLookup.selectList(null, false, true);
    const baseAgents = !includeAllAgents && this.agentRoleVisibility != null
      ? await this.agentRoleVisibility.filterAgentsForClient(userId, listedAgents)
      : listedAgents;
    const byId = new Map<number, Agent>();
    for (const agent of baseAgents) {
      if (agent.id != null) byId.set(agent.id, agent);
    }
    // 已有偏好的 Agent 即使已停用/隐藏也要返回（只读、可清除）；软删除的查不到则自然忽略。
    const missingAgentIds = [...new Set(preferences.map((p) => p.agentId))].filter((id) => !byId.has(id));
    if (missingAgentIds.length > 0) {
      const extraAgents = await this.agentLookup.findByIds(missingAgentIds);
      for (const agent of extraAgents) {
        if (agent.id != null) byId.set(agent.id, agent);
      }
    }

    const agents = [...byId.values()].sort((a, b) => {
      const defaultDiff = Number(b.isDefault ?? 0) - Number(a.isDefault ?? 0);
      return defaultDiff !== 0 ? defaultDiff : (a.id ?? 0) - (b.id ?? 0);
    });
    const preferenceByAgent = new Map(preferences.map((p) => [p.agentId, p]));
    const modelIds = new Set<number>();
    for (const agent of agents) {
      if (agent.defaultModelId != null) modelIds.add(agent.defaultModelId);
      const pref = preferenceByAgent.get(agent.id!);
      if (pref != null) modelIds.add(pref.modelId);
    }
    const models = await this.modelLookup.findByIds([...modelIds]);
    const modelById = new Map(models.map((m) => [m.id!, m]));

    const listedIds = new Set(baseAgents.map((agent) => agent.id).filter((id): id is number => id != null));
    const items: UserAgentModelItemVO[] = agents.map((agent) => {
      const pref = preferenceByAgent.get(agent.id!);
      const defaultModel = agent.defaultModelId != null ? modelById.get(agent.defaultModelId) ?? null : null;
      const prefModel = pref != null ? modelById.get(pref.modelId) ?? null : null;
      return {
        agentId: agent.id!,
        agentName: agent.name,
        agentDefaultModelId: agent.defaultModelId ?? null,
        agentDefaultModelName: defaultModel?.name ?? null,
        modelId: pref?.modelId ?? null,
        modelName: prefModel?.name ?? null,
        modelAvailable: pref == null ? false : isPreferenceModelAvailable(prefModel),
        agentAvailable: isAgentEnabled(agent) && (includeAllAgents || listedIds.has(agent.id!)),
      };
    });
    return { enabled, agents: items };
  }

  /** 用户/管理员写入偏好：校验开关、Agent 与模型有效性；客户端路径额外要求 Agent 对客户端可见。 */
  async setPreference(
    userId: number,
    agentId: number,
    modelId: number,
    opts: { requireClientVisible?: boolean } = {},
  ): Promise<void> {
    if (!(await this.isEnabled())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '个人模型偏好功能已关闭');
    }
    const agent = await this.agentLookup.findById(agentId);
    if (agent == null || !isAgentEnabled(agent)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'Agent 不存在或已停用');
    }
    if (opts.requireClientVisible === true && !isAgentClientVisible(agent)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'Agent 未对客户端开放');
    }
    if (opts.requireClientVisible === true && this.agentRoleVisibility != null
      && !(await this.agentRoleVisibility.isAgentVisibleToUser(userId, agent))) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该 Agent 对当前账号不可用');
    }
    const model = await this.modelLookup.findById(modelId);
    if (!isPreferenceModelAvailable(model)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '模型不存在、已停用或不对客户端开放');
    }
    await this.preferenceRepo.upsert(userId, agentId, modelId);
  }

  /** 用户/管理员清除偏好；开关关闭时同样拒绝写入（页面只读，服务端兜底）。 */
  async clearPreference(userId: number, agentId: number): Promise<void> {
    if (!(await this.isEnabled())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '个人模型偏好功能已关闭');
    }
    await this.preferenceRepo.delete(userId, agentId);
  }
}
