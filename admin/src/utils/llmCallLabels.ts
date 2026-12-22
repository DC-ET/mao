import type { ApiProtocol, LlmCallScene } from '@mao/contracts'

/**
 * 场景中文名。键类型是契约联合 `LlmCallScene`，**漏一项编译期即失败**——
 * 这是 0.0.279 之前三份手写清单漂移的根治手段（那次 `feedback_experience_draft`
 * 漏改，明细/饼图/轨迹/导出全显示英文枚举，筛选下拉也缺项）。
 *
 * 与 desktop 的 `src/utils/llmCallLabels.ts` 保持同一份文案：两端同源字段不分叉。
 */
const SCENE_LABELS: Record<LlmCallScene, string> = {
  agent: '对话',
  compaction: '上下文压缩',
  session_title: '会话标题',
  git_commit_message: 'Git 提交信息',
  feedback_experience_draft: '负反馈转经验',
  jev_prefilter: 'Jev 前置决策',
  cloud_tool_approval: '云端审批评估',
  cloud_approval_test: '云端审批测试',
  danger_assess: '危险评估',
  proxy_approve: '代理审批',
  voice_synthesis: '语音合成',
  feishu_summarize: '飞书摘要',
  connectivity_test: '连通性测试',
  memory_extract: '记忆抽取',
  image_generation: '图片生成',
  session_progress: '执行进展播报',
  unknown: '未知',
}

/** 场景筛选下拉选项，顺序与契约声明一致（从汉化表派生，不再手写第二份清单）。 */
export const LLM_CALL_SCENE_OPTIONS: ReadonlyArray<{ value: LlmCallScene; label: string }> =
  Object.entries(SCENE_LABELS).map(([value, label]) => ({ value: value as LlmCallScene, label }))

export function llmCallSceneLabel(scene?: string | null): string {
  if (!scene) return '未知'
  return SCENE_LABELS[scene as LlmCallScene] ?? scene
}

/**
 * 模型类型中文名（llm_model.model_type）。文案与模型管理页的 tab 标签同一套
 * （ModelListView.vue：文本模型 / 语音模型 / 图片模型 / 决策模型）。
 *
 * 用于「按模型」汇总的分组（技术方案 2026-11-24 §7.2）：图片模型的 token 量级与
 * 文本模型不可比，混排会扭曲榜单，故按类型分组展示。NULL（模型行已删 / 历史行）归「未知」。
 */
const MODEL_TYPE_LABELS: Record<string, string> = {
  text: '文本',
  audio: '语音',
  image: '图片',
  decision: '决策',
}

export function modelTypeLabel(modelType?: string | null): string {
  if (!modelType) return '未知'
  return MODEL_TYPE_LABELS[modelType] ?? modelType
}

/**
 * 协议中文名。键类型是契约联合 `ApiProtocol`（外加后端 NULL 归一的 `unknown`），漏一项编译期即失败。
 *
 * 与 desktop 的 `src/utils/llmCallLabels.ts` 保持同一份文案：llm_call.protocol 两端都展示。
 */
const PROTOCOL_LABELS: Record<ApiProtocol | 'unknown', string> = {
  'openai-compatible': 'OpenAI 兼容',
  anthropic: 'Anthropic',
  'openai-responses': 'OpenAI Responses',
  'openai-speech': 'OpenAI 专用 TTS',
  'jev-decisions': 'Jev Decisions',
  unknown: '未知',
}

/**
 * 协议中文名：空串（含纯空白）= OpenAI 兼容，与 llm_model.api_protocol 同语义（见迁移 V091）；
 * NULL/未记录与后端聚合口径一致归「未知」。未知 code（含历史脏值）回落原文，不吞掉信息。
 */
export function llmCallProtocolLabel(protocol?: string | null): string {
  if (protocol == null) return PROTOCOL_LABELS.unknown
  const code = protocol.trim().toLowerCase()
  if (!code) return PROTOCOL_LABELS['openai-compatible']
  return PROTOCOL_LABELS[code as ApiProtocol | 'unknown'] ?? protocol
}

/** 成本展示：与模型价格填写单位一致，最多保留 3 位小数（小金额不丢精度）。 */
export function formatCost(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '-'
  const abs = Math.abs(value)
  if (abs >= 10000) return value.toLocaleString('zh-CN', { maximumFractionDigits: 0 })
  if (abs >= 1000) return value.toLocaleString('zh-CN', { maximumFractionDigits: 1 })
  return value.toLocaleString('zh-CN', { maximumFractionDigits: 3 })
}

export function formatMs(ms?: number | null): string {
  if (ms == null || ms < 0) return '-'
  if (ms < 1000) return `${ms}ms`
  return `${(ms / 1000).toFixed(2)}s`
}
