import type { PageResult } from './pagination';

/**
 * 模型管理契约。
 * 注意：ModelVO 含 `apiKey` 字段，后端会原样返回（管理后台编辑模型时用于回显完整 Key）。
 * 若后续需要脱敏，须同步调整前端「留空则不修改」的编辑逻辑，避免把脱敏值写回覆盖原 Key。
 */
export type ClientImpersonation = 'none' | 'codex' | 'claude_code';

/**
 * 模型凭证方式：
 * - api_key：使用模型配置的固定 API Key（存量默认，行为不变）；
 * - ecp：调用时实时解析「本次调用触发用户」的 ECP Token 作为 Bearer，配置里的 API Key 不参与。
 */
export type ModelAuthType = 'api_key' | 'ecp';

/**
 * API 协议 code，与 `llm_model.api_protocol` / `llm_call.protocol` 同取值。
 * 注意空串是第三种写法：存量数据用 '' 表示 OpenAI 兼容（见迁移 V091），
 * 入库原样保留，由聚合 SQL 与展示侧汉化表按此语义归一；联合内只声明显式 code。
 *
 * `openai-speech` 仅用于 `model_type=audio` 的 OpenAI 专用 TTS（POST /audio/speech）。
 * `jev-decisions` 仅出现在 llm_call.protocol（Jev 前置决策旁路记账，见
 * backend-ts/src/usage/jev-call-recorder.ts），不是 llm_model.api_protocol 的可选值
 * （模型服务 API_PROTOCOL_VALUES 不含它，模型表单下拉也不展示）。
 */
export type ApiProtocol = 'openai-compatible' | 'anthropic' | 'openai-responses' | 'openai-speech' | 'jev-decisions';

/** reasoning effort 合法显式值；'' = 协议默认值（high）。写入侧 DTO 用 `EffortValue | ''`（OD-30）。 */
export type EffortValue = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelVO {
  id?: number;
  name?: string;
  provider?: string | null;
  /** 读侧保持 string：历史行可能带联合外脏值（入库原样保留），消费端按 unknown 值回落展示。 */
  apiProtocol?: string | null;
  /** reasoning effort：none/low/medium/high/xhigh/max，空串=协议默认值（high）。读侧保持 string（历史脏值同上）。 */
  effort?: string | null;
  /** 语音音色（仅 model_type=audio 且 api_protocol=openai-speech 生效；空串=alloy 默认）。 */
  ttsVoice?: string | null;
  baseUrl?: string;
  apiKey?: string;
  modelId?: string;
  modelType?: string | null;
  clientImpersonation?: ClientImpersonation;
  /** 凭证方式；缺省/未知值按 'api_key' 处理（兼容存量行与旧前端）。 */
  authType?: ModelAuthType;
  contextWindowTokens?: number | null;
  /** 供应商请求体上限（字节）；null=未声明。用于推导压缩的请求体体积阈值。 */
  maxRequestBodyBytes?: number | null;
  /** 每百万「非缓存」输入 token 价格（成本单位；null=该类不计成本）。仅影响后续调用的成本快照，不追溯历史。 */
  priceInput?: number | null;
  /** 每百万缓存命中输入 token 价格（成本单位；null=该类不计成本）。语义同 priceInput。 */
  priceCacheRead?: number | null;
  /** 每百万缓存写入输入 token 价格（成本单位；Anthropic cache_creation；OpenAI 系无此概念）。语义同 priceInput。 */
  priceCacheWrite?: number | null;
  /** 每百万输出 token 价格（成本单位；null=该类不计成本）。语义同 priceInput。 */
  priceOutput?: number | null;
  supportsVision?: boolean;
  isDefault?: boolean;
  status?: number | null;
  /**
   * 客户端可选：true=桌面/Web/安卓/mao chat 的模型选择器可选；false=仅管理端可配置。
   * 只影响选择器候选，不影响运行时解析（Agent 默认模型/机器人/浮窗/已绑定会话照旧可用）。
   */
  clientVisible?: boolean;
  createdAt?: string | null;
}

export interface ModelPageResult extends PageResult<ModelVO> {}

export interface ModelListFilter {
  keyword?: string | null;
  provider?: string | null;
  status?: number | null;
  supportsVision?: number | null;
  isDefault?: number | null;
  modelType?: string | null;
  /** 客户端可选筛选：1=可选 0=仅管理端；null/undefined=不筛。 */
  clientVisible?: number | null;
}

/** 管理后台「拉取模型列表」候选项：id 为上游模型标识。 */ 
export interface RemoteModelItem {
  id: string;
  /** 系统中是否已有同类型、同模型标识的配置（编辑当前模型时不计自身）。 */ 
  existing: boolean;
}

/** POST /v1/models/remote-list 的返回体。 */ 
export interface RemoteModelListResult {
  models: RemoteModelItem[];
  total: number;
}

/** 特色工具模型候选项（2026-11-27 特色工具模型绑定）：只含启用、未软删、协议兼容（audio）的模型。 */
export interface FeaturedModelOption {
  id: number;
  name: string;
  /** 该类型（image / audio）的默认模型标记。 */
  isDefault: boolean;
}

/** 特色工具能力可用性（GET /v1/models/availability 的 image / audio 成员）。 */
export interface FeaturedModelAvailability {
  /** 未绑定 Agent 时是否至少有一个可用模型 */
  available: boolean;
  /** 未绑定 Agent 时的实际模型名（默认 → 首个启用） */
  modelName: string | null;
  /** Agent 表单候选列表；默认模型在前，其余按 id ASC。 */
  models: FeaturedModelOption[];
}
