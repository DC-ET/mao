import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { hasText } from '../common/case.js';
import type { ClientImpersonation, ModelAuthType } from '@mao/contracts';
import { normalizeModelAuthType } from './types.js';
import type {
  LlmChatClient,
  LlmChatRequest,
  LlmChatResponse,
  LlmModel,
  LlmModelConfig,
  LlmModelRepository,
  ModelListFilter,
  ModelTestResult,
  RemoteModelListResult,
  SessionModelRepository,
} from './types.js';
import { fetchRemoteModelList, type RemoteModelListFetchParams } from './remote-model-list.js';
import { createStaticOnlyAuthResolver, type LlmAuthResolver } from '../harness/llm/llm-auth.js';
import {
  callImageGenerations,
  normalizeImageModelName,
  normalizeImageUsage,
  toImageApiError,
  type ImageApiConfig,
  type ImageApiResult,
} from '../harness/tool/image-api-client.js';
import { LLM_CALL_SCENES, LlmCallContext } from '../usage/llm-call-context.js';
import { harnessLog } from '../harness/log.js';
import { askDecision } from '../harness/tool/jev-decisions.client.js';
import type { AgentFeaturedModelBindingRepository } from '../agent/types.js';
import { errorText } from '../common/errors.js';

const TTS_TEST_TEXT = '你好，欢迎使用 Mao 语音合成测试。';
const TTS_TEST_AUDIO = { format: 'wav' };
/** 文生图试生成：固定的简单静物提示词（覆盖色彩/材质/光影，便于肉眼判断出图质量）+ 低质量，验证 /images/generations，不走聊天补全。 */
const IMAGE_PROBE_PROMPT = 'a professional product photo of a glossy red ceramic mug on a wooden table, soft studio lighting, sharp focus, realistic reflections, high detail';
const IMAGE_PROBE_SIZE = '1024x1024';
const IMAGE_PROBE_QUALITY = 'low';

/** 试生成记账端口，与图片工具的 ImageCallRecorder 同结构；未注入则不记流水。 */
interface ImageProbeRecorder {
  record(input: {
    model: LlmModel | null;
    resolvedModelName: string;
    usage: ReturnType<typeof normalizeImageUsage>;
    success: boolean;
    errorMessage?: string | null;
    durationMs: number;
    userId: number | null;
    sessionId: number | null;
    agentId: number | null;
  }): Promise<void>;
}

export interface ImageModelProbe {
  authResolver?: LlmAuthResolver;
  callGenerations?: (cfg: ImageApiConfig, params: {
    prompt: string;
    n?: number;
    size?: string;
    quality?: string;
  }) => Promise<ImageApiResult>;
  recorder?: ImageProbeRecorder | null;
}

/** 管理后台「拉取模型列表」依赖；缺省用固定 Key 解析器 + 真实 GET {baseUrl}/models。 */
export interface RemoteModelListProbe {
  authResolver?: LlmAuthResolver;
  fetchModels?: (params: RemoteModelListFetchParams) => Promise<string[]>;
}

const CLIENT_IMPERSONATION_VALUES = ['none', 'codex', 'claude_code'] as const;
const AUTH_TYPE_VALUES = ['api_key', 'ecp'] as const;
/** 模型类型白名单：decision = Jev Decisions 协议（前置决策，不参与会话/默认兜底）。 */
const MODEL_TYPE_VALUES = ['text', 'audio', 'image', 'decision'] as const;

/** 校验并归一 model_type：null/undefined/空串表示未提供；非法值显式拒绝。 */
function normalizeModelTypeInput(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!(MODEL_TYPE_VALUES as readonly string[]).includes(trimmed)) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `modelType 只能是 ${MODEL_TYPE_VALUES.join(' / ')} 之一`,
    );
  }
  return trimmed;
}

function normalizeClientImpersonation(
  value: string | null | undefined,
): ClientImpersonation | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!(CLIENT_IMPERSONATION_VALUES as readonly string[]).includes(trimmed)) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `clientImpersonation 只能是 ${CLIENT_IMPERSONATION_VALUES.join(' / ')} 之一`,
    );
  }
  return trimmed as ClientImpersonation;
}

/** 凭证方式写侧解析：null/undefined/空串表示未提供（返回 null，不更新）；非法值抛参数错误。 */
function normalizeAuthTypeInput(value: string | null | undefined): ModelAuthType | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (!(AUTH_TYPE_VALUES as readonly string[]).includes(trimmed)) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `authType 只能是 ${AUTH_TYPE_VALUES.join(' / ')} 之一`,
    );
  }
  return trimmed as ModelAuthType;
}

/**
 * 0/1 标志归一：0/false → 0，1/true/非零数 → 1；null/undefined = 未提供（返回 null）。
 * 前端表单可能直接提交布尔（JSON true/false），严格 `=== 1` 比较会漏判。
 */
function normalizeFlag01(value: number | boolean | null | undefined): number | null {
  if (value == null) return null;
  if (value === 0 || value === false) return 0;
  return 1;
}

/**
 * 默认模型必须对客户端可见（与「默认 Agent 必须客户端可见」同口径）。
 * 否则客户端新建态从 /v1/models/default 拿到的模型不在候选列表里，用户看到一个选不回来的名字。
 */
function requireDefaultModelVisible(isDefault: number, clientVisible: number): void {
  if (isDefault === 1 && clientVisible === 0) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      '默认模型必须对客户端可见，请先取消默认或打开「客户端可选」',
    );
  }
}

/** 运行时支持的语音协议：'' / openai-compatible（Chat 音频输出）与 openai-speech（专用 TTS）。 */
function isSupportedAudioProtocol(apiProtocol: string): boolean {
  return apiProtocol === '' || apiProtocol === 'openai-compatible' || apiProtocol === 'openai-speech';
}

/**
 * 语音默认模型必须 OpenAI 兼容或 OpenAI 专用 TTS（2026-11-27 特色工具模型绑定 /
 * 2026-12-22 语音生成双协议）：anthropic / openai-responses 适配器不序列化 audio 字段，
 * 默认指向这类模型会让所有未绑定 Agent 的 TTS / 微信语音「成功但无音频」。
 * apiProtocol 已归一：'' = OpenAI 兼容。
 */
function requireAudioDefaultCompatible(isDefault: number, modelType: string, apiProtocol: string): void {
  if (isDefault === 1 && modelType === 'audio' && !isSupportedAudioProtocol(apiProtocol)) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      '语音默认模型必须使用 OpenAI 兼容或 OpenAI 专用 TTS 协议',
    );
  }
}

/** openai-speech 仅允许 modelType=audio（2026-12-22 语音生成双协议 D3）。 */
function requireSpeechProtocolAudioOnly(modelType: string, apiProtocol: string): void {
  if (modelType !== 'audio' && apiProtocol === 'openai-speech') {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      '仅语音模型（modelType=audio）支持 OpenAI 专用 TTS 协议（openai-speech）',
    );
  }
}

/**
 * 提交值原始校验：image / decision 等非聊天协议类型在归一时会把 apiProtocol 强制置空，
 * 只看归一后的值会漏掉「非 audio 显式提交 openai-speech」的拒绝（验收要求 PARAM_INVALID）。
 */
function rejectSubmittedSpeechForNonAudio(
  modelType: string,
  submittedApiProtocol: string | null | undefined,
): void {
  if (
    modelType !== 'audio'
    && typeof submittedApiProtocol === 'string'
    && submittedApiProtocol.trim() === 'openai-speech'
  ) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      '仅语音模型（modelType=audio）支持 OpenAI 专用 TTS 协议（openai-speech）',
    );
  }
}

const TTS_VOICE_MAX_CHARS = 64;

/**
 * 语音音色归一（2026-12-22 语音生成双协议 D4）：
 * undefined=未提供（更新时保持原值）；null=清空；字符串 trim 后按码点长度 ≤64。
 */
function normalizeTtsVoice(value: string | null | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (value === null) return '';
  if (typeof value !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID.code, '语音音色必须是字符串');
  }
  const trimmed = value.trim();
  if ([...trimmed].length > TTS_VOICE_MAX_CHARS) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `语音音色最多 ${TTS_VOICE_MAX_CHARS} 个字符`,
    );
  }
  return trimmed;
}

const API_PROTOCOL_VALUES = ['', 'openai-compatible', 'anthropic', 'openai-responses', 'openai-speech'] as const;

/** 校验并归一 API 协议：openai-compatible 与空串都归一为 ''（OpenAI 兼容）；null/undefined 表示未提供。 */
function normalizeApiProtocol(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!(API_PROTOCOL_VALUES as readonly string[]).includes(trimmed)) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `apiProtocol 只能是 ${API_PROTOCOL_VALUES.filter((v) => v !== '').join(' / ')} 或留空`,
    );
  }
  return trimmed === 'openai-compatible' ? '' : trimmed;
}

const EFFORT_VALUES = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

/** 供应商请求体上限（字节）：null/0 表示未声明；非法值显式拒绝，避免阈值被写成负数。 */
function normalizeMaxRequestBodyBytes(value: number | null | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 0 || value > MAX_REQUEST_BODY_BYTES) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `请求体上限必须是 0~${MAX_REQUEST_BODY_BYTES} 之间的整数（字节），0 或留空表示未声明`,
    );
  }
  return value > 0 ? value : null;
}

/** 价格列 DECIMAL(12,6)：整数位 6 位、小数位 6 位。超上限直接写库会触发 MySQL 1264 让接口 500；
 *  小数位超过 6 位则被静默四舍五入（0.0000004 → 0.000000，一个"拿钱买"的模型变成免费模型），
 *  两者都必须在应用层显式拦截，不能依赖数据库行为。 */
const PRICE_MAX = 999999.999999;
const PRICE_DECIMALS = 6;
/** 请求体上限的合理上界（2GB），防止把阈值写成天文数字或负数。 */
const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024 * 1024;

/** 价格校验：null 表示不计成本；填写的值必须是非负有限数且完整落在 DECIMAL(12,6) 值域内。 */
function normalizePrice(value: number | null | undefined, field: string): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, `${field} 必须是非负数字`);
  }
  if (value > PRICE_MAX) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID,
      `${field} 不能超过 ${PRICE_MAX}（每百万 token 价格，成本单位）`,
    );
  }
  // 与「小数位会被截断」语义对齐：四舍五入后值变了就说明用户填了存不下的精度，
  // 直接拒绝而非替用户取整——静默取整会让 0 价与亚微价格无法区分。
  if (Number(value.toFixed(PRICE_DECIMALS)) !== value) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID,
      `${field} 最多保留 ${PRICE_DECIMALS} 位小数`,
    );
  }
  return value;
}

/** 校验并归一 reasoning effort：空串表示使用协议默认值；null/undefined 表示未提供。 */
function normalizeEffort(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (trimmed === '') return '';
  if (!(EFFORT_VALUES as readonly string[]).includes(trimmed)) {
    throw new BusinessException(
      ErrorCode.PARAM_INVALID.code,
      `effort 只能是 ${EFFORT_VALUES.join(' / ')} 或留空`,
    );
  }
  return trimmed;
}

export class ModelService {
  constructor(
    private readonly modelRepo: LlmModelRepository,
    private readonly sessionRepo: SessionModelRepository,
    private readonly llmClient: LlmChatClient,
    private readonly llmClients?: Map<string, LlmChatClient>,
    /** ECP 登录开关判定（写侧校验 ecp 凭证方式；未注入时视为未启用，fail-closed）。 */
    private readonly isEcpEnabled?: () => Promise<boolean>,
    /** 文生图试生成依赖；缺省用固定 Key 解析器 + 真实 Images API，不记流水。 */
    imageProbe?: ImageModelProbe,
    /**
     * Agent 特色工具模型绑定端口（2026-11-27）：deleteModel 清理绑定、updateModel 类型变更守卫用。
     * 可选注入：精简单测不传时跳过这两步（与 modelLookup 缺省同款的精简装配口径）。
     */
    private readonly featuredModelBindings?: AgentFeaturedModelBindingRepository,
    /**
     * 前置决策引用查询（approval.decisionModelId）：delete/停用/改类型前的保护。
     * 可选注入：精简单测不传时跳过引用保护。
     */
    private readonly decisionModelRef?: () => Promise<string | null>,
    /**
     * 云端审批引用查询（cloudApproval.policy.decisionModelId，2026-12-16）：同款保护。
     * 返回 JSON 里的模型 id 字符串或 null；未注入时跳过。
     */
    private readonly cloudApprovalModelRef?: () => Promise<string | null>,
    /** 拉取远程模型列表依赖（管理后台模型表单）；未注入时使用固定 Key 解析器与真实请求。 */
    remoteModelList?: RemoteModelListProbe,
  ) {
    this.imageAuthResolver = imageProbe?.authResolver ?? createStaticOnlyAuthResolver();
    this.imageCallGenerations = imageProbe?.callGenerations ?? callImageGenerations;
    this.imageRecorder = imageProbe?.recorder ?? null;
    this.remoteListAuthResolver = remoteModelList?.authResolver ?? createStaticOnlyAuthResolver();
    this.remoteListFetch = remoteModelList?.fetchModels ?? fetchRemoteModelList;
  }

  private readonly imageAuthResolver: LlmAuthResolver;
  private readonly imageCallGenerations: NonNullable<ImageModelProbe['callGenerations']>;
  private readonly imageRecorder: ImageProbeRecorder | null;
  private readonly remoteListAuthResolver: LlmAuthResolver;
  private readonly remoteListFetch: (params: RemoteModelListFetchParams) => Promise<string[]>;

  /** ecp 凭证方式要求系统已启用 ECP 飞书登录。 */
  private async requireEcpEnabled(): Promise<void> {
    const enabled = this.isEcpEnabled != null ? await this.isEcpEnabled().catch(() => false) : false;
    if (!enabled) {
      throw new BusinessException(
        ErrorCode.PARAM_INVALID.code,
        'ECP 飞书登录未启用，无法选择「ECP Token」凭证方式',
      );
    }
  }

  /**
   * 前置决策引用保护（D-3）：被 approval.decisionModelId 或 cloudApproval.policy 选中的
   * 模型拒绝删除/停用/改类型。读取失败按「未引用」处理并记 warn：不阻断运维，
   * 运行期 resolver 会返回 null 并降级。
   */
  private async assertNotReferencedByDecisionSetting(id: number): Promise<void> {
    const refs: Array<{ read: () => Promise<string | null>; label: string }> = [];
    if (this.decisionModelRef != null) refs.push({ read: this.decisionModelRef, label: '前置决策模型' });
    if (this.cloudApprovalModelRef != null) refs.push({ read: this.cloudApprovalModelRef, label: '云端智能审批' });
    for (const ref of refs) {
      let raw: string | null = null;
      try {
        raw = await ref.read();
      } catch (e) {
        harnessLog('warn', `[decision-model] read reference failed (id=${id}): ${(e as Error).message}`);
        continue;
      }
      const trimmed = (raw ?? '').trim();
      if (trimmed === '') continue;
      const referenced = Number(trimmed);
      if (!Number.isInteger(referenced) || referenced !== id) continue;
      throw new BusinessException(
        ErrorCode.PARAM_INVALID.code,
        `该模型正被系统设置选为${ref.label}，请先在系统设置中改选或清空后再操作`,
      );
    }
  }

  /** 按 apiProtocol 协议 code 选择连通性测试客户端，未注册的回落默认 OpenAI 兼容客户端。 */
  private chatClientFor(config: LlmModelConfig): LlmChatClient {
    const code = config.apiProtocol?.trim().toLowerCase();
    if (code != null && this.llmClients?.has(code)) return this.llmClients.get(code)!;
    return this.llmClient;
  }

  async listModels(
    page: number,
    size: number,
    keyword?: string | null,
    provider?: string | null,
    status?: number | null,
    supportsVision?: number | null,
    isDefault?: number | null,
    modelType?: string | null,
    /** 客户端可选筛选：1=可选 0=仅管理端；null/undefined=不筛。 */
    clientVisible?: number | null,
  ): Promise<{ records: LlmModel[]; total: number; page: number; size: number }> {
    const filter: ModelListFilter = {
      keyword, provider, status, supportsVision, isDefault, modelType, clientVisible,
    };
    const result = await this.modelRepo.selectPage(page, size, filter);
    return { records: result.records, total: result.total, page, size };
  }

  async listProviders(): Promise<string[]> {
    const providers = await this.modelRepo.listProviders();
    return providers
      .filter((provider): provider is string => typeof provider === 'string')
      .map((provider) => provider.trim())
      .filter((provider) => provider.length > 0);
  }

  /** clientVisibleOnly=true 只返回客户端可选模型（客户端选择器用）；缺省保持全量。 */
  listActiveModels(clientVisibleOnly = false): Promise<LlmModel[]> {
    return this.modelRepo.listActiveText(clientVisibleOnly);
  }

  /** 启用中的 decision 模型（系统设置「前置决策模型」下拉用）；忽略 client_visible。 */
  listActiveDecisionModels(): Promise<LlmModel[]> {
    return this.modelRepo.listActiveByType('decision');
  }

  /**
   * 语音模型解析（2026-11-27 特色工具模型绑定）：显式默认（is_default=1 且启用且协议兼容）
   * → 首个启用（改造前行为兜底）。微信语音回复经此方法，改默认后立即跟随。
   */
  async findFirstActiveAudioModel(): Promise<LlmModel | null> {
    return (await this.modelRepo.findDefaultByType('audio')) ?? this.modelRepo.findFirstActiveAudioModel();
  }

  /** 图片模型解析：显式默认（is_default=1 且启用）→ 首个启用（改造前行为兜底）。 */
  async findFirstActiveImageModel(): Promise<LlmModel | null> {
    return (await this.modelRepo.findDefaultByType('image')) ?? this.modelRepo.findFirstActiveByType('image');
  }

  /** 按类型取默认模型（is_default=1 且启用；audio 额外要求 OpenAI 兼容 / 专用 TTS 协议兼容）；无默认返回 null。 */
  getDefaultModelByType(type: 'text' | 'image' | 'audio'): Promise<LlmModel | null> {
    if (type === 'text') return this.modelRepo.findDefault();
    return this.modelRepo.findDefaultByType(type);
  }

  /** Agent 表单候选（2026-11-27）：启用、未软删的同类型模型（audio 仅 OpenAI 兼容 / OpenAI 专用 TTS），id ASC。 */
  async listFeaturedModelOptions(): Promise<{ image: LlmModel[]; audio: LlmModel[] }> {
    const [image, audio] = await Promise.all([
      this.modelRepo.listActiveByType('image'),
      this.modelRepo.listActiveByType('audio'),
    ]);
    return { image, audio };
  }

  getDefaultModel(): Promise<LlmModel | null> {
    return this.modelRepo.findDefault();
  }

  async getModel(id: number): Promise<LlmModel> {
    const model = await this.modelRepo.findById(id);
    if (!model) {
      throw new BusinessException(ErrorCode.MODEL_NOT_FOUND);
    }
    return model;
  }

  /**
   * 管理后台「拉取模型列表」：用表单当前的地址 / Key（编辑时 Key 留空回落到库中已存 Key，
   * ECP 凭证方式解析当前管理员本人的 ECP Token）向供应商 GET {baseUrl}/models，
   * 返回去重排序后的模型标识，并按同类型配置标记「已存在」。决策模型不支持。
   */
  async fetchRemoteModels(
    input: {
      baseUrl?: string | null;
      apiProtocol?: string | null;
      modelType?: string | null;
      apiKey?: string | null;
      authType?: string | null;
      clientImpersonation?: string | null;
      existingModelId?: number | null;
    },
    actorUserId: number,
  ): Promise<RemoteModelListResult> {
    const modelType = normalizeModelTypeInput(input.modelType) ?? 'text';
    if (modelType === 'decision') {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策模型不支持拉取模型列表');
    }
    const baseUrl = (input.baseUrl ?? '').trim();
    if (!/^https?:\/\//i.test(baseUrl)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '请先填写正确的 API 地址（以 http:// 或 https:// 开头）');
    }
    rejectSubmittedSpeechForNonAudio(modelType, input.apiProtocol);
    const apiProtocol = modelType === 'image' ? '' : (normalizeApiProtocol(input.apiProtocol) ?? '');
    requireSpeechProtocolAudioOnly(modelType, apiProtocol);
    const authType = normalizeAuthTypeInput(input.authType) ?? 'api_key';
    const existing = input.existingModelId != null
      ? await this.modelRepo.findById(input.existingModelId)
      : null;
    let apiKey = (input.apiKey ?? '').trim();
    if (authType === 'ecp') {
      apiKey = await this.remoteListAuthResolver.resolveApiKey(
        { id: existing?.id, modelId: existing?.modelId, apiKey: '', authType: 'ecp' },
        actorUserId,
      );
    } else if (apiKey === '') {
      const stored = (existing?.apiKey ?? '').trim();
      if (stored === '' || stored.startsWith('****')) {
        throw new BusinessException(ErrorCode.PARAM_INVALID.code, '请先填写 API Key');
      }
      apiKey = stored;
    } else if (apiKey.startsWith('****')) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, 'API Key 含掩码字符，请重新填写完整密钥');
    }
    const ids = await this.remoteListFetch({
      baseUrl,
      apiProtocol,
      apiKey,
      clientImpersonation: normalizeClientImpersonation(input.clientImpersonation) ?? 'none',
    });
    const existingIds = new Set(await this.modelRepo.listModelIdsByType(modelType));
    const currentModelId = (existing?.modelId ?? '').trim();
    if (currentModelId !== '') existingIds.delete(currentModelId);
    const models = [...ids]
      .sort((a, b) => a.localeCompare(b))
      .map((id) => ({ id, existing: existingIds.has(id) }));
    return { models, total: models.length };
  }

  async createModel(
    name: string,
    provider: string | null | undefined,
    baseUrl: string,
    apiKey: string | null | undefined,
    modelId: string,
    supportsVision: number | null | undefined,
    /** 默认模型标记：1/true=是 0/false=否；布尔同样接受（前端表单可能直接提交布尔）。 */
    isDefault: number | boolean | null | undefined,
    contextWindowTokens: number | null | undefined,
    modelType: string | null | undefined,
    clientImpersonation: string | null | undefined,
    apiProtocol: string | null | undefined,
    effort: string | null | undefined,
    priceInput: number | null | undefined,
    priceCacheRead: number | null | undefined,
    priceCacheWrite: number | null | undefined,
    priceOutput: number | null | undefined,
    maxRequestBodyBytes?: number | null,
    /** 凭证方式：api_key（默认）/ ecp（当前用户 ECP Token）。 */
    authType?: string | null,
    /** 客户端可选：缺省 1（可见）；0/false=仅管理端可配置。 */
    clientVisible?: number | boolean | null,
    /** 语音音色：仅 audio + openai-speech 保存；其余组合强制空串。 */
    ttsVoice?: string | null,
  ): Promise<LlmModel> {
    const authTypeValue = normalizeAuthTypeInput(authType) ?? 'api_key';
    // 最终类型/协议必须先算出来：is_default 按 model_type 作用域（2026-11-27 特色工具模型绑定），
    // 清默认与默认校验都要用到；且归一化可能抛 PARAM_INVALID，必须先于清默认（否则校验失败时旧默认已被清）。
    const modelTypeValue = normalizeModelTypeInput(modelType) ?? 'text';
    rejectSubmittedSpeechForNonAudio(modelTypeValue, apiProtocol);
    const decisionModel = modelTypeValue === 'decision';
    // 客户端可选：decision 强制 1（客户端只查 text）；其余缺省可见。
    const clientVisibleValue = decisionModel ? 1 : (normalizeFlag01(clientVisible) ?? 1);
    // decision 不参与默认兜底（D-2），强制 0。
    const isDefaultValue = decisionModel ? 0 : (normalizeFlag01(isDefault) ?? 0);
    if (decisionModel && authTypeValue === 'ecp') {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策模型不支持「ECP Token」凭证方式');
    }
    if (decisionModel && !/^https?:\/\//i.test((baseUrl ?? '').trim())) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策端点需以 http:// 或 https:// 开头');
    }
    if (decisionModel && !hasText(modelId)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策模型名不能为空');
    }
    // 文生图只走 Images API，决策只走 Decisions API：两者都不保存聊天协议与推理力度。
    const nonChatModel = modelTypeValue === 'image' || decisionModel;
    const apiProtocolValue = nonChatModel ? '' : (normalizeApiProtocol(apiProtocol) ?? '');
    requireSpeechProtocolAudioOnly(modelTypeValue, apiProtocolValue);
    const effortValue = nonChatModel ? '' : (normalizeEffort(effort) ?? '');
    const isSpeechAudio = modelTypeValue === 'audio' && apiProtocolValue === 'openai-speech';
    const ttsVoiceValue = isSpeechAudio ? (normalizeTtsVoice(ttsVoice) ?? '') : '';
    // 「默认必须客户端可见」仅约束 text：image/audio/decision 不参与客户端模型选择器。
    if (modelTypeValue === 'text') {
      requireDefaultModelVisible(isDefaultValue, clientVisibleValue);
    }
    requireAudioDefaultCompatible(isDefaultValue, modelTypeValue, apiProtocolValue);
    if (authTypeValue === 'ecp') await this.requireEcpEnabled();
    // api_key 模式必须有固定 Key：避免直连 API 创建出必然 401 的空 Key 模型（前端/CLI 均有必填校验）。
    if (authTypeValue === 'api_key' && !hasText(apiKey)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '请输入 API Key');
    }
    // 用归一后的值判断：前端可能提交布尔 true，裸比较会漏清旧默认标记（出现两个 is_default=1）。
    if (isDefaultValue === 1) {
      await this.modelRepo.clearDefaultFlag(modelTypeValue);
    }
    const model: LlmModel = {
      name,
      provider,
      apiProtocol: apiProtocolValue,
      effort: effortValue,
      ttsVoice: ttsVoiceValue,
      baseUrl: (baseUrl ?? '').trim(),
      // api_key 列 NOT NULL：ecp 模式（或未提供 Key 的创建请求）统一写空串占位。
      apiKey: apiKey ?? '',
      modelId,
      modelType: modelTypeValue,
      clientImpersonation: decisionModel ? 'none' : (normalizeClientImpersonation(clientImpersonation) ?? 'none'),
      authType: decisionModel ? 'api_key' : authTypeValue,
      supportsVision: decisionModel ? 0 : (supportsVision != null ? supportsVision : 0),
      isDefault: isDefaultValue,
      clientVisible: clientVisibleValue,
      contextWindowTokens: decisionModel ? null : contextWindowTokens,
      maxRequestBodyBytes: decisionModel ? null : (normalizeMaxRequestBodyBytes(maxRequestBodyBytes) ?? null),
      priceInput: decisionModel ? null : normalizePrice(priceInput, 'priceInput'),
      priceCacheRead: decisionModel ? null : normalizePrice(priceCacheRead, 'priceCacheRead'),
      priceCacheWrite: decisionModel ? null : normalizePrice(priceCacheWrite, 'priceCacheWrite'),
      priceOutput: decisionModel ? null : normalizePrice(priceOutput, 'priceOutput'),
      status: 1,
    };
    await this.modelRepo.insert(model);
    return model;
  }

  async updateModel(
    id: number,
    name: string | null | undefined,
    provider: string | null | undefined,
    baseUrl: string | null | undefined,
    apiKey: string | null | undefined,
    modelId: string | null | undefined,
    supportsVision: number | null | undefined,
    /** 默认模型标记：1/true=是 0/false=否；布尔同样接受（前端表单可能直接提交布尔）。 */
    isDefault: number | boolean | null | undefined,
    contextWindowTokens: number | null | undefined,
    modelType: string | null | undefined,
    clientImpersonation: string | null | undefined,
    apiProtocol: string | null | undefined,
    effort: string | null | undefined,
    priceInput: number | null | undefined,
    priceCacheRead: number | null | undefined,
    priceCacheWrite: number | null | undefined,
    priceOutput: number | null | undefined,
    maxRequestBodyBytes?: number | null,
    /** 凭证方式：未提供=保持原值；api_key / ecp 显式切换。 */
    authType?: string | null,
    /** 客户端可选：未提供=保持原值；0/false=仅管理端可配置。 */
    clientVisible?: number | boolean | null,
    /** 语音音色：仅最终为 audio + openai-speech 时生效；其余组合强制清空。 */
    ttsVoice?: string | null,
  ): Promise<LlmModel> {
    const model = await this.getModel(id);
    const isDefaultValue = normalizeFlag01(isDefault);
    // 先算「最终状态」再校验/清默认：is_default 按 model_type 作用域（2026-11-27 特色工具模型绑定），
    // 顺序颠倒会在 clearDefaultFlag 之后才发现组合非法（默认标记已被别的模型抢走）。
    const prevModelType = (model.modelType ?? 'text').trim() || 'text';
    const nextModelType = normalizeModelTypeInput(modelType) ?? prevModelType;
    rejectSubmittedSpeechForNonAudio(nextModelType, apiProtocol);
    const decisionModel = nextModelType === 'decision';
    const typeChanged = nextModelType !== prevModelType;
    const nextClientVisible = decisionModel ? 1 : (normalizeFlag01(clientVisible) ?? (model.clientVisible ?? 1));
    // image/decision 无聊天协议（强制清空）；其它类型按提交值归一，未提交则保留原值。
    // 语音专用 TTS 模型改为非 audio 且未显式提交协议时，原 openai-speech 不再适用，回落 OpenAI 兼容。
    const previousApiProtocol = model.apiProtocol ?? '';
    const nextApiProtocol = nextModelType === 'image' || decisionModel
      ? ''
      : (normalizeApiProtocol(apiProtocol)
          ?? ((typeChanged && nextModelType !== 'audio' && previousApiProtocol.trim() === 'openai-speech')
            ? ''
            : previousApiProtocol));
    requireSpeechProtocolAudioOnly(nextModelType, nextApiProtocol);
    let nextIsDefault = isDefaultValue ?? (model.isDefault ?? 0);
    if (decisionModel) nextIsDefault = 0;
    if (typeChanged) {
      await this.assertNotReferencedByDecisionSetting(id);
      // 绑定按 id 指向本模型，类型一变绑定语义就漂了（Agent 绑图片模型却变成文本模型）。
      // 有绑定时拒绝，提示先解绑（API 层能力，UI 本就禁用类型修改）。
      const bindings = this.featuredModelBindings != null
        ? await this.featuredModelBindings.countBindingsByModelId(id)
        : 0;
      if (bindings > 0) {
        throw new BusinessException(
          ErrorCode.PARAM_INVALID.code,
          '该模型已被 Agent 绑定为特色工具模型，请先在 Agent 中解绑后再修改类型',
        );
      }
      // 类型变更不继承默认标记：请求没有显式 isDefault=1 时强制归零，
      // 避免「文本默认模型改成图片后自动变成图片默认」。
      if (isDefaultValue == null) nextIsDefault = 0;
    }
    // 「默认必须客户端可见」仅约束 text：image/audio/decision 不参与客户端模型选择器。
    if (nextModelType === 'text') {
      requireDefaultModelVisible(nextIsDefault, nextClientVisible);
    }
    // 协议从兼容改成不兼容且最终是默认语音模型：拒绝，保证默认语音模型始终可用。
    requireAudioDefaultCompatible(nextIsDefault, nextModelType, nextApiProtocol);
    if (decisionModel) {
      // 按「提交值 ?? 现有值」校验最终状态：文本模型改类型为 decision 时若未补全字段，
      // 只校验本次提交值会放过空 endpoint/modelId（ecp 文本模型还会带空 apiKey），落成不可用决策模型。
      const finalBaseUrl = (baseUrl != null ? baseUrl : (model.baseUrl ?? '')).trim();
      const finalModelId = (modelId != null ? modelId : (model.modelId ?? '')).trim();
      const finalApiKey = (apiKey != null ? apiKey : (model.apiKey ?? '')).trim();
      if (!/^https?:\/\//i.test(finalBaseUrl)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策端点需以 http:// 或 https:// 开头');
      }
      if (!hasText(finalModelId)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策模型名不能为空');
      }
      if (!hasText(finalApiKey)) {
        throw new BusinessException(ErrorCode.PARAM_INVALID.code, '请输入 API Key');
      }
    }
    if (name != null) model.name = name;
    if (provider != null) model.provider = provider;
    if (baseUrl != null) model.baseUrl = baseUrl.trim();
    if (apiKey != null) model.apiKey = apiKey;
    if (modelId != null) model.modelId = modelId;
    if (typeChanged) model.modelType = nextModelType;
    if (nextModelType === 'image' || decisionModel) {
      // 文生图/决策没有聊天协议：无论本次是否提交，都清掉已存的协议与推理力度。
      model.apiProtocol = '';
      model.effort = '';
    } else {
      // 协议值已在上方按最终类型归一过（nextApiProtocol）；改为非 audio 类型时同步回写
      // （如 audio+openai-speech 改为 text 未提交协议时回落 OpenAI 兼容），其余只在显式提交时回写。
      if (apiProtocol != null || (typeChanged && nextModelType !== 'audio')) {
        model.apiProtocol = nextApiProtocol;
      }
      const effortValue = normalizeEffort(effort);
      if (effortValue != null) model.effort = effortValue;
    }
    // 音色只对 audio + openai-speech 生效：提交值覆盖/未提交保留；其余组合强制清空。
    if (nextModelType === 'audio' && nextApiProtocol === 'openai-speech') {
      const ttsVoiceValue = normalizeTtsVoice(ttsVoice);
      if (ttsVoiceValue !== undefined) model.ttsVoice = ttsVoiceValue;
    } else {
      model.ttsVoice = '';
    }
    const impersonation = normalizeClientImpersonation(clientImpersonation);
    if (decisionModel) {
      model.clientImpersonation = 'none';
    } else if (impersonation != null) {
      model.clientImpersonation = impersonation;
    }
    const authTypeValue = normalizeAuthTypeInput(authType);
    if (authTypeValue === 'ecp' && decisionModel) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '决策模型不支持「ECP Token」凭证方式');
    }
    if (decisionModel) {
      model.authType = 'api_key';
    } else if (authTypeValue != null) {
      // 仅在「从其它方式切到 ecp」时要求开关开启：开关关闭后仍允许编辑已是 ecp 的模型
      // （改名称/价格等），也允许切回 api_key。
      if (authTypeValue === 'ecp' && normalizeModelAuthType(model.authType) !== 'ecp') {
        await this.requireEcpEnabled();
      }
      model.authType = authTypeValue;
    }
    if (decisionModel) {
      model.supportsVision = 0;
      model.contextWindowTokens = null;
      model.maxRequestBodyBytes = null;
      model.priceInput = null;
      model.priceCacheRead = null;
      model.priceCacheWrite = null;
      model.priceOutput = null;
    } else {
      if (supportsVision != null) model.supportsVision = supportsVision;
      if (contextWindowTokens != null) model.contextWindowTokens = contextWindowTokens;
      const maxRequestBody = normalizeMaxRequestBodyBytes(maxRequestBodyBytes);
      if (maxRequestBody !== undefined) model.maxRequestBodyBytes = maxRequestBody;
      // 价格字段显式区分「未提供」（undefined=保留）与「提供为 null」（清空=不计成本）：
      // 前端编辑表单总是回传全部价格字段，清空输入框即显式置 null。
      if (priceInput !== undefined) model.priceInput = normalizePrice(priceInput, 'priceInput');
      if (priceCacheRead !== undefined) model.priceCacheRead = normalizePrice(priceCacheRead, 'priceCacheRead');
      if (priceCacheWrite !== undefined) model.priceCacheWrite = normalizePrice(priceCacheWrite, 'priceCacheWrite');
      if (priceOutput !== undefined) model.priceOutput = normalizePrice(priceOutput, 'priceOutput');
    }
    model.clientVisible = nextClientVisible;
    // 显式设默认时只清同类型旧默认；decision 不参与默认兜底，不触碰默认标记。
    if (isDefaultValue === 1 && !decisionModel) {
      await this.modelRepo.clearDefaultFlag(nextModelType);
    }
    model.isDefault = nextIsDefault;
    await this.modelRepo.updateById(model);
    return model;
  }

  async deleteModel(id: number): Promise<void> {
    const model = await this.getModel(id);
    if (model.isDefault != null && model.isDefault === 1) {
      throw new BusinessException(ErrorCode.MODEL_IS_DEFAULT);
    }
    await this.assertNotReferencedByDecisionSetting(id);
    // 清理 Agent 特色工具绑定（2026-11-27），避免悬空 id；清理失败的兜底是运行时
    // findById 返回 null → 工具隐藏（fail-closed），所以这里失败不阻断删除，但优先保证清成。
    if (this.featuredModelBindings != null) {
      try {
        const cleared = await this.featuredModelBindings.clearByModelId(id);
        if (cleared > 0) {
          harnessLog('info', `[featured-model] deleteModel id=${id} 清理了 ${cleared} 个 Agent 绑定列`);
        }
      } catch (e) {
        harnessLog('warn', `[featured-model] deleteModel id=${id} 清理 Agent 绑定失败（运行时按绑定失效处理）: ${(e as Error).message}`);
      }
    }
    const defaultModel = await this.getDefaultModel();
    const defaultModelId = defaultModel != null ? defaultModel.id! : null;
    await this.sessionRepo.reassignModelId(id, defaultModelId);
    await this.modelRepo.deleteById(id);
  }

  async updateStatus(id: number, status: number | null | undefined): Promise<void> {
    if (status == null || (status !== 0 && status !== 1)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID.code, '状态值只能是 0 或 1');
    }
    const model = await this.getModel(id);
    if (status === 0) {
      await this.assertNotReferencedByDecisionSetting(id);
    }
    // 「不能停用唯一启用模型」守卫仅约束 text（2026-11-27 特色工具模型绑定）：
    // image/audio 默认允许停用——解析器忽略停用默认并回退首个启用模型。
    if (status === 0 && model.isDefault != null && model.isDefault === 1
      && (model.modelType ?? 'text') === 'text') {
      // 只数「同样能当默认」的启用中 text 模型——findDefault() 带 model_type = 'text'，
      // 拿 audio/image 计数会让守卫在"还有别的默认可用"时误判为唯一而拒绝停用。
      const activeCount = await this.modelRepo.countActiveTextExcept(model.id!);
      if (activeCount === 0) {
        throw new BusinessException(ErrorCode.PARAM_INVALID.code, '不能停用唯一启用的模型，请先启用其他模型');
      }
      // 停用不动 is_default：默认指定是独立语义，取消只能走显式的 updateModel(isDefault = 0)。
      // 这里顺手清零会让 deleteModel 的守卫被绕过，且 findDefault()（要求 status = 1）
      // 随后返回 null → reassignModelId(id, null) 把所有 session.model_id 置 NULL，
      // 会话再跑时抛 MODEL_NOT_FOUND。
    }
    model.status = status;
    await this.modelRepo.updateById(model);
  }

  async testConnectivity(id: number, actorUserId?: number | null): Promise<ModelTestResult> {
    const model = await this.getModel(id);
    const config: LlmModelConfig = {
      id: model.id,
      name: model.name,
      provider: model.provider,
      apiProtocol: model.apiProtocol,
      ttsVoice: model.ttsVoice ?? undefined,
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      modelId: model.modelId,
      clientImpersonation: normalizeClientImpersonation(model.clientImpersonation) ?? 'none',
      authType: normalizeModelAuthType(model.authType),
    };
    const startTime = Date.now();
    if (model.modelType === 'audio') {
      return this.testAudioSynthesis(config, startTime, actorUserId);
    }
    if ((model.modelType ?? '').trim() === 'image') {
      return this.testImageGeneration(model, startTime, actorUserId);
    }
    if ((model.modelType ?? '').trim() === 'decision') {
      return this.testDecision(model, startTime);
    }

    try {
      const request: LlmChatRequest = {
        messages: [{ role: 'user', content: 'Hi' }],
      };
      const response = await LlmCallContext.runAsync({
        scene: LLM_CALL_SCENES.CONNECTIVITY_TEST,
        // 契约（shared/contracts/src/usage.ts）：连通性自检行 user_id 恒为 NULL，
        // 不进任何单用户聚合与预算。actorUserId 只用于取用户 ECP 凭证，不落到用量行。
        userId: null,
        sessionId: null,
        agentId: null,
      }, async () => this.chatClientFor(config).chat(request, config));
      return {
        connectivity: true,
        connectivityOutput: extractChatContent(response),
        durationMs: Date.now() - startTime,
      };
    } catch (e) {
      return {
        connectivity: false,
        connectivityOutput: null,
        error: `连通性测试失败: ${errorMessage(e)}`,
        durationMs: Date.now() - startTime,
      };
    }
  }

  private async testAudioSynthesis(config: LlmModelConfig, startTime: number, actorUserId?: number | null): Promise<ModelTestResult> {
    try {
      const request: LlmChatRequest = {
        messages: [{ role: 'assistant', content: TTS_TEST_TEXT }],
        audio: TTS_TEST_AUDIO,
      };
      const response = await LlmCallContext.runAsync({
        scene: LLM_CALL_SCENES.CONNECTIVITY_TEST,
        // 契约（shared/contracts/src/usage.ts）：连通性自检行 user_id 恒为 NULL，
        // 不进任何单用户聚合与预算。actorUserId 只用于取用户 ECP 凭证，不落到用量行。
        userId: null,
        sessionId: null,
        agentId: null,
      }, async () => this.chatClientFor(config).chat(request, config));
      if (!response?.choices || response.choices.length === 0) {
        return this.buildAudioTestFailure('语音合成接口未返回结果', startTime);
      }
      const audio = response.choices[0].message?.audio;
      if (!audio?.data || !audio.data.trim()) {
        return this.buildAudioTestFailure('语音合成接口未返回音频数据', startTime);
      }
      let audioBytes: Buffer;
      try {
        audioBytes = Buffer.from(audio.data, 'base64');
      } catch (e) {
        return this.buildAudioTestFailure(`音频数据解码失败: ${errorMessage(e)}`, startTime);
      }
      if (audioBytes.length === 0) {
        return this.buildAudioTestFailure('合成的音频数据为空', startTime);
      }
      const format = hasText(audio.format) ? audio.format! : 'wav';
      const wavInfo = format.toLowerCase() === 'wav' ? parseWavInfo(audioBytes) : null;
      if (wavInfo && wavInfo.sampleRate > 0 && wavInfo.durationMs > 0) {
        return {
          connectivity: true,
          audioTest: true,
          audioFormat: format,
          audioData: audio.data,
          audioSizeBytes: audioBytes.length,
          audioSampleRate: wavInfo.sampleRate,
          audioDurationMs: wavInfo.durationMs,
          durationMs: Date.now() - startTime,
        };
      }
      return {
        connectivity: true,
        audioTest: true,
        audioFormat: format,
        audioData: audio.data,
        audioSizeBytes: audioBytes.length,
        durationMs: Date.now() - startTime,
      };
    } catch (e) {
      return this.buildAudioTestFailure(`语音合成测试失败: ${errorMessage(e)}`, startTime);
    }
  }

  private async testDecision(model: LlmModel, startTime: number): Promise<ModelTestResult> {
    const fail = (error: string): ModelTestResult => ({
      connectivity: false,
      decisionTest: true,
      error,
      durationMs: Date.now() - startTime,
    });
    if ((model.authType ?? 'api_key') === 'ecp') {
      return fail('决策模型不支持「ECP Token」凭证方式');
    }
    const endpoint = (model.baseUrl ?? '').trim();
    const apiKey = (model.apiKey ?? '').trim();
    const decisionModel = (model.modelId ?? '').trim();
    if (endpoint === '') return fail('决策端点未配置');
    if (decisionModel === '') return fail('决策模型名未配置');
    if (apiKey === '') return fail('决策 API Key 未配置');
    try {
      const result = await askDecision(
        { endpoint, model: decisionModel, apiKey },
        {
          key: 'probe',
          instructions: 'Is this tool call read-only?',
          criteria: { true: 'Read-only inspection', false: 'Any write, delete, or external side effect' },
        },
        { tool: 'read_file', arguments: { path: 'README.md' } },
      );
      return {
        connectivity: true,
        decisionTest: true,
        decisionProbability: result.probability,
        decisionModel: result.model,
        durationMs: Date.now() - startTime,
      };
    } catch (e) {
      return fail(`决策测试失败: ${errorMessage(e)}`);
    }
  }

  private async testImageGeneration(
    model: LlmModel,
    startTime: number,
    actorUserId?: number | null,
  ): Promise<ModelTestResult> {
    const fail = (error: string, promptSent = false): ModelTestResult => ({
      connectivity: false,
      imageTest: true,
      error,
      durationMs: Date.now() - startTime,
      // 只在真的把请求发出去之后回显提示词：配置类早退（未配 base_url / model_id、取凭证失败）没有「生成用了什么」可言
      ...(promptSent ? { imagePrompt: IMAGE_PROBE_PROMPT } : {}),
    });
    const cfg = imageApiConfigFromModel(model);
    if (!cfg.baseUrl) return fail('文生图模型未配置 base_url');
    if (!cfg.model) return fail('文生图模型未配置 model_id');

    let upstreamAttempted = false;
    try {
      cfg.apiKey = await this.imageAuthResolver.resolveApiKey({
        id: model.id,
        modelId: model.modelId,
        apiKey: cfg.apiKey,
        authType: model.authType,
      }, actorUserId);
      upstreamAttempted = true;
      const result = await this.imageCallGenerations(cfg, {
        prompt: IMAGE_PROBE_PROMPT,
        n: 1,
        size: IMAGE_PROBE_SIZE,
        quality: IMAGE_PROBE_QUALITY,
      });
      if (!result.images?.length) {
        await this.recordImageProbe(model, cfg.model, normalizeImageUsage(result.usage), false, '图片生成接口未返回图片', startTime, actorUserId);
        return fail('试生成失败: 图片生成接口未返回图片', true);
      }
      await this.recordImageProbe(model, cfg.model, normalizeImageUsage(result.usage), true, null, startTime, actorUserId);
      const image = result.images[0]!;
      return {
        connectivity: true,
        imageTest: true,
        imagePrompt: IMAGE_PROBE_PROMPT,
        imageRevisedPrompt: result.revisedPrompt ?? null,
        imageData: image.bytes.toString('base64'),
        imageMime: image.mime,
        imageSizeBytes: image.bytes.length,
        imageSize: result.size ?? null,
        durationMs: Date.now() - startTime,
      };
    } catch (e) {
      const err = toImageApiError(e, cfg.apiKey);
      if (upstreamAttempted) {
        await this.recordImageProbe(
          model, cfg.model, err.usage ?? null, false, err.message, startTime, actorUserId,
        );
      }
      return fail(`试生成失败: ${err.message}`, upstreamAttempted);
    }
  }

  private async recordImageProbe(
    model: LlmModel,
    resolvedModelName: string,
    usage: ReturnType<typeof normalizeImageUsage>,
    success: boolean,
    errorMessage: string | null,
    startTime: number,
    actorUserId?: number | null,
  ): Promise<void> {
    if (!this.imageRecorder) return;
    try {
      await this.imageRecorder.record({
        model,
        resolvedModelName,
        usage,
        success,
        errorMessage,
        durationMs: Date.now() - startTime,
        // 试生成属连通性自检：记账行不得挂真实 user_id（契约同上），否则计入「我的用量」与预算。
        userId: null,
        sessionId: null,
        agentId: null,
      });
    } catch {
      // 记账失败不影响试生成结果
    }
  }

  private buildAudioTestFailure(error: string, startTime: number): ModelTestResult {
    return {
      connectivity: false,
      audioTest: true,
      error,
      durationMs: Date.now() - startTime,
    };
  }
}

/** 与 generate_image 的 buildImageApiConfig 同口径：去尾斜杠由客户端负责，这里只归一模型名。 */
function imageApiConfigFromModel(model: LlmModel): ImageApiConfig {
  return {
    baseUrl: (model.baseUrl ?? '').trim(),
    apiKey: (model.apiKey ?? '').trim(),
    model: normalizeImageModelName(model.modelId),
    clientImpersonation: model.clientImpersonation,
  };
}

function extractChatContent(response: LlmChatResponse | null | undefined): string | null {
  if (response == null || response.choices == null || response.choices.length === 0) {
    return null;
  }
  const message = response.choices[0].message;
  const content = contentToString(message?.content);
  if (content == null || content.trim().length === 0) {
    return null;
  }
  return content;
}

function contentToString(content: unknown): string {
  if (content == null) {
    return '';
  }
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    let out = '';
    for (const item of content) {
      if (item && typeof item === 'object') {
        const part = item as { type?: string; text?: string };
        if (part.type === 'text' && part.text != null) {
          out += part.text;
        }
      }
    }
    return out;
  }
  return String(content);
}

function errorMessage(err: unknown): string {
  return errorText(err);
}

export function parseWavInfo(bytes: Buffer): { sampleRate: number; durationMs: number } | null {
  if (bytes.length < 44) {
    return null;
  }
  if (bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) {
    return null;
  }
  if (bytes[8] !== 0x57 || bytes[9] !== 0x41 || bytes[10] !== 0x56 || bytes[11] !== 0x45) {
    return null;
  }
  let offset = 12;
  let channels = 1;
  let sampleRate = 0;
  let bitsPerSample = 16;
  let dataSize = 0;
  while (offset + 8 <= bytes.length) {
    const chunkId = bytes.subarray(offset, offset + 4).toString('ascii');
    // 小端无符号读取 chunk size。若按有符号解释，非 fmt/data chunk（如 JUNK）声明 0xFFFFFFxx 时
    // 会得到负数，使 offset 原地踏步、while 永不成立退出——同步死循环挂死事件循环。
    const chunkSize =
      (((bytes[offset + 7] & 0xff) << 24)
        | ((bytes[offset + 6] & 0xff) << 16)
        | ((bytes[offset + 5] & 0xff) << 8)
        | (bytes[offset + 4] & 0xff)) >>>
      0;
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= bytes.length) {
      sampleRate =
        ((bytes[bodyStart + 7] & 0xff) << 24)
        | ((bytes[bodyStart + 6] & 0xff) << 16)
        | ((bytes[bodyStart + 5] & 0xff) << 8)
        | (bytes[bodyStart + 4] & 0xff);
      channels = ((bytes[bodyStart + 3] & 0xff) << 8) | (bytes[bodyStart + 2] & 0xff);
      bitsPerSample = ((bytes[bodyStart + 15] & 0xff) << 8) | (bytes[bodyStart + 14] & 0xff);
    } else if (chunkId === 'data') {
      // 只认实际存在的字节：流式 / 截断的 WAV 会把 data 长度写成占位值（0x7FFFFFFF 最常见），
      // 采信声明值会把时长放大到数小时。
      dataSize = Math.min(chunkSize, Math.max(0, bytes.length - bodyStart));
    }
    const nextOffset = bodyStart + chunkSize + (chunkSize & 1);
    if (nextOffset <= offset) break; // chunkSize 已无符号，理论不达；兜底防未来改动 reintroduce 死循环
    offset = nextOffset;
  }
  if (sampleRate <= 0 || dataSize <= 0) {
    return null;
  }
  const bytesPerSecond = sampleRate * Math.max(channels, 1) * (bitsPerSample / 8);
  const durationMs = bytesPerSecond > 0 ? Math.floor((dataSize * 1000) / bytesPerSecond) : 0;
  return { sampleRate, durationMs };
}
