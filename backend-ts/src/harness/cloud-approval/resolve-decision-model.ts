/** resolveDecisionModelById 需要的模型字段子集（LlmModel 与 settings ModelLookup 均满足）。 */
export interface DecisionModelLike {
  id?: number | null;
  deleted?: number | null;
  status?: number | null;
  modelType?: string | null;
  authType?: string | null;
  baseUrl?: string | null;
  modelId?: string | null;
  apiKey?: string | null;
}

/**
 * 按模型 ID 校验 decision 模型并构造连接（从 decision-model-resolver.ts 抽取的公共逻辑）。
 * LOCAL 的 DecisionModelResolver 读取 system_setting 键，云端按策略 JSON 里的 id 取模型；
 * 两者共用这里的字段校验口径，保证「模型管理维护、引用即校验」的语义一致。
 * 返回 null 表示模型缺失/停用/类型不符/凭证缺失，调用方按「审批依赖故障」降级放行。
 */
export function resolveDecisionModelById(
  id: number | null,
  model: DecisionModelLike | null | undefined,
): import('../tool/jev-decisions.client.js').JevDecisionConfig | null {
  if (id == null || !Number.isInteger(id) || id <= 0) return null;
  if (!model || (model.deleted ?? 0) === 1) return null;
  if (model.status !== 1) return null;
  if ((model.modelType ?? '') !== 'decision') return null;
  if (model.authType !== 'api_key') return null;
  const endpoint = (model.baseUrl ?? '').trim();
  const decisionModel = (model.modelId ?? '').trim();
  const apiKey = (model.apiKey ?? '').trim();
  if (endpoint === '' || decisionModel === '' || apiKey === '') return null;
  return {
    modelRowId: model.id ?? null,
    endpoint,
    model: decisionModel,
    apiKey,
  };
}
