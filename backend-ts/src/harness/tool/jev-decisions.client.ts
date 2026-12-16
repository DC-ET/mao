import { hasText } from '../../common/case.js';
import { errorText } from '../../common/errors.js';
import { parseJsonObjectSafe } from '../../common/safe-json.js';
import type { ChatUsage } from '../llm/chat-request.js';

/** 决策请求默认超时：与旧 Jev 前置决策一致，10 秒。 */
export const JEV_DECISION_TIMEOUT_MS = 10_000;

/** 决策模型连接参数：decision 类型的 base_url 是完整端点，不追加路径。 */
export interface JevDecisionConfig {
  /** llm_model.id：用于 llm_call.model_id 归因；模型测试探针为 null。 */
  modelRowId?: number | null;
  endpoint: string;
  model: string;
  apiKey: string;
}

/** noul 决策问题：answers[key].noul ∈ [0,1]。 */
export interface JevDecisionQuestion {
  key: string;
  instructions: string;
  criteria: { true: string; false: string };
}

export interface JevDecisionResult {
  probability: number;
  /** 上游响应里的 model；缺失时回落请求 model。 */
  model: string;
  /** 归一后的 token 用量，直接供 JevCallRecorder 记账。 */
  usage: ChatUsage | null;
  /** 上游返回的实际成本（微单位，美元 × 1e6）；未返回为 null。 */
  costMicros: number | null;
}

/** 评分 state：当前调用 + 可选同会话近期调用（云端审批扩展；LOCAL 前置决策不传）。 */
export interface JevDecisionState {
  tool: string;
  arguments: unknown;
  recentCalls?: Array<{ tool: string; arguments: unknown }>;
}

interface DecisionResponse {
  status: number;
  text: string;
  json: Record<string, unknown> | null;
}

/**
 * 调用 Jev Decisions 协议（TypeSafe System One / OpenRouter Decisions 同构）。
 * 任何协议/网络/超时失败都抛 Error，由调用方决定降级或转成可读错误。
 */
export async function askDecision(
  cfg: JevDecisionConfig,
  question: JevDecisionQuestion,
  state: JevDecisionState,
  options?: { timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<JevDecisionResult> {
  const endpoint = (cfg.endpoint ?? '').trim();
  const model = (cfg.model ?? '').trim();
  const apiKey = (cfg.apiKey ?? '').trim();
  if (!hasText(endpoint)) throw new Error('决策端点不能为空');
  if (!/^https?:\/\//i.test(endpoint)) throw new Error('决策端点需以 http:// 或 https:// 开头');
  if (!hasText(model)) throw new Error('决策模型名不能为空');
  if (!hasText(apiKey)) throw new Error('决策 API Key 不能为空');

  const body = {
    model,
    state,
    questions: {
      [question.key]: {
        type: 'noul',
        instructions: question.instructions,
        criteria: { true: question.criteria.true, false: question.criteria.false },
      },
    },
  };

  const timeoutMs = options?.timeoutMs ?? JEV_DECISION_TIMEOUT_MS;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    // 读完响应体后才释放超时：响应体停滞同样受 10s 限制，避免挂到 undici 默认超时。
    text = await response.text();
  } catch (e) {
    if (isAbortError(e)) throw new Error('决策接口超时，请检查端点是否可访问');
    throw new Error(`决策接口请求失败: ${errorText(e)}`);
  } finally {
    clearTimeout(timer);
  }

  const json = parseJsonObjectSafe(text);
  const res: DecisionResponse = { status: response.status, text, json };
  if (res.status === 401 || res.status === 403) {
    throw new Error(`决策 API Key 无效或无权限（HTTP ${res.status}）`);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`决策接口返回 HTTP ${res.status}${formatSnippet(res)}`);
  }

  const probability = readProbability(res.json, question.key);
  if (probability == null) {
    throw new Error(`决策接口已连通，但响应不符合决策协议${formatSnippet(res)}`);
  }
  const returnedModel = res.json && typeof res.json.model === 'string' && hasText(res.json.model)
    ? res.json.model.trim()
    : model;
  return {
    probability,
    model: returnedModel,
    usage: normalizeUsage(res.json?.usage),
    costMicros: extractCostMicros(res.json?.usage),
  };
}

function readProbability(json: Record<string, unknown> | null, key: string): number | null {
  if (!json) return null;
  const answers = json.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null;
  const raw = (answers as Record<string, unknown>)[key];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const answer = raw as Record<string, unknown>;
  if (answer.type !== 'noul' || typeof answer.noul !== 'number') return null;
  if (!Number.isFinite(answer.noul) || answer.noul < 0 || answer.noul > 1) return null;
  return answer.noul;
}

/** 归一 usage：与旧 jev-risk-assessor 的口径一致，脏值归 0，空 usage 返回 null。 */
function normalizeUsage(raw: unknown): ChatUsage | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const known = ['input_tokens', 'output_tokens', 'total_tokens', 'prompt_tokens', 'completion_tokens']
    .some((key) => key in obj);
  if (!known) return null;
  const promptTokens = firstPositiveToken(obj.input_tokens, obj.prompt_tokens);
  const completionTokens = firstPositiveToken(obj.output_tokens, obj.completion_tokens);
  const totalRaw = tokenCount(obj.total_tokens);
  const totalTokens = totalRaw > 0 ? totalRaw : promptTokens + completionTokens;
  return { promptTokens, completionTokens, totalTokens };
}

function firstPositiveToken(...values: unknown[]): number {
  for (const value of values) {
    const count = tokenCount(value);
    if (count > 0) return count;
  }
  return 0;
}

function tokenCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/** OpenRouter 通道可能直接返回 usage.cost（美元）；TypeSafe 直连未返回时为 null。 */
function extractCostMicros(raw: unknown): number | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cost = (raw as Record<string, unknown>).cost;
  if (typeof cost === 'number' && Number.isFinite(cost)) return Math.round(cost * 1_000_000);
  if (typeof cost === 'string' && cost.trim() !== '') {
    const parsed = Number(cost);
    if (Number.isFinite(parsed)) return Math.round(parsed * 1_000_000);
  }
  return null;
}

function formatSnippet(res: DecisionResponse): string {
  const raw = extractProviderMessage(res) || res.text.trim();
  if (!raw) return '';
  return `：${raw.replace(/\s+/g, ' ').slice(0, 180)}`;
}

function extractProviderMessage(res: DecisionResponse): string {
  const json = res.json;
  if (!json) return '';
  const err = json.error;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && !Array.isArray(err)) {
    const message = (err as Record<string, unknown>).message;
    if (typeof message === 'string') return message;
  }
  if (typeof json.message === 'string') return json.message;
  return '';
}

function isAbortError(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}
