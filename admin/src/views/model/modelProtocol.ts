/**
 * 模型表单协议相关纯函数（2026-12-22 语音生成双协议 §4.6）。
 * 提取出来便于 vitest 直接覆盖：协议选项、URL 后缀、默认开关禁用与音色字段显隐。
 */
export interface ModelProtocolOption {
  value: string
  label: string
}

export const AUDIO_PROTOCOL_OPTIONS: ReadonlyArray<ModelProtocolOption> = [
  { value: 'openai-compatible', label: 'OpenAI 兼容（Chat 音频输出）' },
  { value: 'openai-speech', label: 'OpenAI 专用 TTS（/audio/speech）' },
]

export const TEXT_PROTOCOL_OPTIONS: ReadonlyArray<ModelProtocolOption> = [
  { value: 'openai-compatible', label: 'OpenAI 兼容（ChatCompletions）' },
  { value: 'anthropic', label: 'Anthropic（Messages）' },
  { value: 'openai-responses', label: 'OpenAI（Responses）' },
]

/** 按模型类型返回 API 协议下拉选项；image / decision 不展示协议选择器。 */
export function protocolOptionsFor(modelType: string): ModelProtocolOption[] {
  if (modelType === 'audio') return AUDIO_PROTOCOL_OPTIONS.map((o) => ({ ...o }))
  if (modelType === 'text') return TEXT_PROTOCOL_OPTIONS.map((o) => ({ ...o }))
  return []
}

/** API 地址后追加的路径后缀：与各适配器拼接保持一致。 */
export function apiProtocolSuffix(modelType: string, apiProtocol: string): string {
  if (modelType === 'decision') return ''
  if (modelType === 'image') return '/images/generations'
  const suffixes: Record<string, string> = {
    'openai-compatible': '/chat/completions',
    anthropic: '/messages',
    'openai-responses': '/responses',
    'openai-speech': '/audio/speech',
  }
  return suffixes[apiProtocol] ?? ''
}

/** 语音模型默认开关禁用判定：只有 OpenAI 兼容与 OpenAI 专用 TTS 协议可设为默认。 */
export function audioDefaultDisabled(modelType: string, apiProtocol: string): boolean {
  return modelType === 'audio' && apiProtocol !== 'openai-compatible' && apiProtocol !== 'openai-speech'
}

/** 语音音色输入框显隐：仅 audio + openai-speech 显示。 */
export function showsTtsVoice(modelType: string, apiProtocol: string): boolean {
  return modelType === 'audio' && apiProtocol === 'openai-speech'
}
