import { harnessLog } from '../log.js';
import type { LlmModel } from '../../model/types.js';
import { APPROVAL_DECISION_MODEL_ID_KEY } from '../../settings/settings.service.js';
import type { JevDecisionConfig } from './jev-decisions.client.js';

/**
 * 前置决策模型解析：系统设置 approval.decisionModelId → llm_model（decision）。
 * 未配置、配置失效（非数字 / 不存在 / 已删 / 停用 / 类型不符 / 凭证方式非 api_key）
 * 或字段缺失时返回 null，由 JevRiskAssessor 降级为 LLM 审批。
 * 每次决策即时读取（不缓存），admin 改配置对下一次决策生效。
 */
export class DecisionModelResolver {
  constructor(
    private readonly settingLookup: (key: string) => Promise<string | null>,
    private readonly modelLookup: (id: number) => Promise<LlmModel | null>,
  ) {}

  async resolve(): Promise<JevDecisionConfig | null> {
    let raw: string | null = null;
    try {
      raw = await this.settingLookup(APPROVAL_DECISION_MODEL_ID_KEY);
    } catch (e) {
      harnessLog('warn', `Decision model setting read failed, disabling prefilter: ${(e as Error).message}`);
      return null;
    }
    const trimmed = (raw ?? '').trim();
    if (trimmed === '') return null;
    const id = Number(trimmed);
    if (!Number.isInteger(id) || id <= 0) {
      harnessLog('warn', `approval.decisionModelId is not a valid model id: ${trimmed}, disabling prefilter`);
      return null;
    }

    let model: LlmModel | null = null;
    try {
      model = await this.modelLookup(id);
    } catch (e) {
      harnessLog('warn', `Decision model lookup failed (id=${id}), disabling prefilter: ${(e as Error).message}`);
      return null;
    }
    if (!model || model.deleted === 1) {
      harnessLog('warn', `approval.decisionModelId=${id} not found or deleted, disabling prefilter`);
      return null;
    }
    if (model.status !== 1) {
      harnessLog('warn', `approval.decisionModelId=${id} is disabled, disabling prefilter`);
      return null;
    }
    if ((model.modelType ?? '') !== 'decision') {
      harnessLog('warn', `approval.decisionModelId=${id} is not a decision model, disabling prefilter`);
      return null;
    }
    if (model.authType !== 'api_key') {
      harnessLog('warn', `approval.decisionModelId=${id} does not use api_key auth, disabling prefilter`);
      return null;
    }
    const endpoint = (model.baseUrl ?? '').trim();
    const decisionModel = (model.modelId ?? '').trim();
    const apiKey = (model.apiKey ?? '').trim();
    if (endpoint === '' || decisionModel === '' || apiKey === '') {
      harnessLog('warn', `approval.decisionModelId=${id} has empty endpoint/model/apiKey, disabling prefilter`);
      return null;
    }
    return {
      modelRowId: model.id ?? null,
      endpoint,
      model: decisionModel,
      apiKey,
    };
  }
}
