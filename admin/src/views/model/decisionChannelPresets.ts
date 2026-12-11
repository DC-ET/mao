/**
 * 决策模型通道预设（2026-12-11）。
 * TypeSafe Jev 与 OpenRouter Decisions 使用同一套 Jev Decisions（noul）协议，
 * 请求/响应结构一致，差异只在端点与模型名；这里只做表单回填，不引入后端概念。
 */
export interface DecisionChannelPresetDef {
  label: string
  endpoint: string
  model: string
}

export const DECISION_CHANNEL_PRESETS = {
  typesafe: {
    label: 'TypeSafe Jev',
    endpoint: 'https://api.typesafe.ai/v1/systemone',
    model: 'jev-latest',
  },
  openrouter: {
    label: 'OpenRouter Decisions',
    endpoint: 'https://openrouter.ai/api/alpha/decisions',
    model: 'typesafe/jev-1.13',
  },
} as const satisfies Record<string, DecisionChannelPresetDef>

export type DecisionChannelPreset = keyof typeof DECISION_CHANNEL_PRESETS | 'custom'

/** 按完整端点识别通道；只认精确匹配，其余（含手填自定义端点）一律 custom。 */
export function detectDecisionChannelPreset(baseUrl: string | null | undefined): DecisionChannelPreset {
  const endpoint = (baseUrl ?? '').trim()
  const keys = Object.keys(DECISION_CHANNEL_PRESETS) as Array<keyof typeof DECISION_CHANNEL_PRESETS>
  return keys.find((key) => DECISION_CHANNEL_PRESETS[key].endpoint === endpoint) ?? 'custom'
}

/** 选中预设时返回要回填的端点与模型名；自定义返回 null（保留用户当前输入）。 */
export function presetEndpointAndModel(
  preset: DecisionChannelPreset,
): { endpoint: string; model: string } | null {
  if (preset === 'custom') return null
  const def = DECISION_CHANNEL_PRESETS[preset]
  return { endpoint: def.endpoint, model: def.model }
}
