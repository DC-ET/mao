import { harnessLog } from '../log.js';
import { JEV_API_KEY_KEY, JEV_ENDPOINT_KEY, JEV_MODEL_KEY } from '../../settings/settings.service.js';
import type { ChatUsage } from '../llm/chat-request.js';

/** 高风险概率阈值：压低至 0.3，让边界情况多交 LLM 推理，宁可增加成本也不放过风险。 */
const HIGH_RISK_THRESHOLD = 0.3;
const REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
const DEFAULT_MODEL = 'jev-latest';

/** 经真实 key 实测调优的判定标准；true 侧必须覆盖「对外部系统的可见副作用」，否则发消息类调用会被误判低风险。 */
const HIGH_RISK_INSTRUCTIONS =
  'Is this AI coding assistant tool call a high-risk operation that a human or a stronger reviewer should approve before execution?';
const HIGH_RISK_CRITERIA = {
  true: 'Destructive or irreversible operations (delete/overwrite beyond build artifacts, format disks), privilege escalation (sudo/su), data exfiltration or network calls to unknown hosts, system configuration changes, process killing, OR visible side effects on external systems such as sending messages/emails, creating or modifying remote records, publishing content',
  false: 'Read-only inspection and search, listing files, build and test tools, local git operations, package info queries, and other local, reversible, standard development workflow operations',
} as const;

export interface JevRiskResult {
  /** 已配置且调用成功、响应可解析 */
  ok: boolean;
  /** ok=true 时有效：P(高风险) >= 阈值 */
  highRisk: boolean;
  /** P(高风险)，用于徽标理由展示与日志 */
  probability: number;
  /** ok=false 时的失败/未配置说明 */
  reason: string;
}

/** Jev 调用流水入参：scene/context 由 usage 层适配器统一包 LlmCallContext。 */
export interface JevCallRecordInput {
  userId?: number | null;
  sessionId?: number | null;
  agentId?: number | null;
  /** 请求使用的配置模型名（approval.jev.model）。 */
  configuredModel?: string | null;
  /** 响应里返回的实际上游模型名；缺失时回落 configuredModel。 */
  responseModel?: string | null;
  /** 归一后的 token usage；上游未返回时为 null。 */
  usage: ChatUsage | null;
  /** 上游返回的实际成本（微单位）；未返回成本时为 null。 */
  costMicros?: number | null;
  success: boolean;
  errorMessage?: string | null;
  durationMs: number;
}

/** 可选记账端口：未注入时 JevRiskAssessor 行为与改造前完全一致。 */
export interface JevCallRecorder {
  record(input: JevCallRecordInput): Promise<void>;
}

/** 配置读取面：getValue 读普通行，getSecretValue 读解密后的 secret 行。 */
export interface JevSettingsLookup {
  getValue(key: string): Promise<string | null>;
  getSecretValue(key: string): Promise<string>;
}

/**
 * Jev 前置决策器：用 TypeSafe System One 决策模型对工具调用做低成本风险预判。
 * 协议与 OpenRouter Decisions API 同构，切换通道只需改 endpoint/model 配置。
 * 任何失败（未配置/超时/非 200/响应畸形）都返回 ok=false，由调用方降级为直接走 LLM 推理。
 */
export class JevRiskAssessor {
  constructor(
    private readonly settings: JevSettingsLookup,
    private readonly recorder?: JevCallRecorder | null,
  ) {}

  async assessRisk(input: {
    toolName: string;
    argumentsJson: string;
    userId?: number | null;
    sessionId?: number | null;
    agentId?: number | null;
  }): Promise<JevRiskResult> {
    let endpoint: string;
    let model: string;
    let apiKey: string;
    try {
      apiKey = (await this.settings.getSecretValue(JEV_API_KEY_KEY)).trim();
      if (apiKey === '') {
        return { ok: false, highRisk: false, probability: 0, reason: 'jev not configured' };
      }
      endpoint = ((await this.settings.getValue(JEV_ENDPOINT_KEY)) ?? '').trim() || DEFAULT_ENDPOINT;
      model = ((await this.settings.getValue(JEV_MODEL_KEY)) ?? '').trim() || DEFAULT_MODEL;
    } catch (e) {
      harnessLog('warn', `Jev prefilter: failed to read settings: ${(e as Error).message}`);
      return { ok: false, highRisk: false, probability: 0, reason: 'settings read failed' };
    }

    const body = {
      model,
      state: { tool: input.toolName, arguments: parseArguments(input.argumentsJson) },
      questions: {
        high_risk: {
          type: 'noul',
          instructions: HIGH_RISK_INSTRUCTIONS,
          criteria: { true: HIGH_RISK_CRITERIA.true, false: HIGH_RISK_CRITERIA.false },
        },
      },
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const started = Date.now();
    let upstreamAttempted = false;
    let responseModel: string | null = null;
    let usage: ChatUsage | null = null;
    let costMicros: number | null = null;
    let callSuccess = false;
    let errorMessage: string | null = null;

    const recordOnce = async (): Promise<void> => {
      if (!upstreamAttempted || !this.recorder) return;
      try {
        await this.recorder.record({
          userId: input.userId ?? null,
          sessionId: input.sessionId ?? null,
          agentId: input.agentId ?? null,
          configuredModel: model,
          responseModel,
          usage,
          costMicros,
          success: callSuccess,
          errorMessage,
          durationMs: Date.now() - started,
        });
      } catch (e) {
        // 记账失败绝不影响审批降级：Jev 失败本来就要回落 LLM，不能让流水问题改变审批结果。
        harnessLog('warn', `Jev call recorder failed: ${(e as Error).message}`);
      }
    };

    try {
      upstreamAttempted = true;
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        errorMessage = `http ${response.status}`;
        harnessLog('warn', `Jev prefilter: HTTP ${response.status}: ${text.slice(0, 200)}`);
        return { ok: false, highRisk: false, probability: 0, reason: `http ${response.status}` };
      }
      const data = await response.json() as Record<string, unknown>;
      responseModel = typeof data.model === 'string' && data.model.trim() !== '' ? data.model.trim() : null;
      usage = normalizeJevUsage(data.usage);
      costMicros = extractJevCostMicros(data.usage);
      const answer = (data.answers as Record<string, unknown> | undefined)?.high_risk as Record<string, unknown> | undefined;
      const probability = answer?.type === 'noul' && typeof answer.noul === 'number' ? answer.noul : null;
      if (probability == null || probability < 0 || probability > 1) {
        errorMessage = 'unparseable response';
        harnessLog('warn', `Jev prefilter: unparseable response: ${JSON.stringify(data).slice(0, 200)}`);
        return { ok: false, highRisk: false, probability: 0, reason: 'unparseable response' };
      }
      callSuccess = true;
      const rawUsage = data.usage as Record<string, unknown> | undefined;
      harnessLog(
        'info',
        `Jev prefilter for ${input.toolName}: P(high_risk)=${probability.toFixed(2)}`
        + ` (model=${String(data.model ?? model)}, input=${String(rawUsage?.input_tokens ?? '?')},`
        + ` output=${String(rawUsage?.output_tokens ?? '?')}${rawUsage?.cost != null ? `, cost=$${String(rawUsage.cost)}` : ''})`,
      );
      return { ok: true, highRisk: probability >= HIGH_RISK_THRESHOLD, probability, reason: '' };
    } catch (e) {
      errorMessage = (e as Error).message;
      harnessLog('warn', `Jev prefilter failed, degrading to LLM: ${(e as Error).message}`);
      return { ok: false, highRisk: false, probability: 0, reason: (e as Error).message };
    } finally {
      clearTimeout(timer);
      await recordOnce();
    }
  }
}

function parseArguments(argumentsJson: string): unknown {
  try {
    return JSON.parse(argumentsJson) as unknown;
  } catch {
    return argumentsJson;
  }
}

/** 归一 Jev/OpenRouter Decisions usage；与图片调用流水同口径，脏值归 0，空 usage 返回 null。 */
function normalizeJevUsage(raw: unknown): ChatUsage | null {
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
function extractJevCostMicros(raw: unknown): number | null {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const cost = (raw as Record<string, unknown>).cost;
  if (typeof cost === 'number' && Number.isFinite(cost)) return Math.round(cost * 1_000_000);
  if (typeof cost === 'string' && cost.trim() !== '') {
    const parsed = Number(cost);
    if (Number.isFinite(parsed)) return Math.round(parsed * 1_000_000);
  }
  return null;
}
