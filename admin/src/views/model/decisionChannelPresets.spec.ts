import { describe, expect, it } from 'vitest'
import {
  DECISION_CHANNEL_PRESETS,
  detectDecisionChannelPreset,
  presetEndpointAndModel,
} from './decisionChannelPresets'

describe('decisionChannelPresets', () => {
  it('按完整端点识别 TypeSafe / OpenRouter 通道', () => {
    expect(detectDecisionChannelPreset(DECISION_CHANNEL_PRESETS.typesafe.endpoint)).toBe('typesafe')
    expect(detectDecisionChannelPreset(` ${DECISION_CHANNEL_PRESETS.openrouter.endpoint} `)).toBe('openrouter')
  })

  it('手填端点、空值与近似地址一律 custom', () => {
    expect(detectDecisionChannelPreset('')).toBe('custom')
    expect(detectDecisionChannelPreset(null)).toBe('custom')
    expect(detectDecisionChannelPreset('https://api.typesafe.ai/v1/systemone/extra')).toBe('custom')
    expect(detectDecisionChannelPreset('https://example.test/decisions')).toBe('custom')
  })

  it('选中预设回填端点与模型名，自定义不覆盖用户输入', () => {
    expect(presetEndpointAndModel('typesafe')).toEqual({
      endpoint: 'https://api.typesafe.ai/v1/systemone',
      model: 'jev-latest',
    })
    expect(presetEndpointAndModel('openrouter')).toEqual({
      endpoint: 'https://openrouter.ai/api/alpha/decisions',
      model: 'typesafe/jev-1.13',
    })
    expect(presetEndpointAndModel('custom')).toBeNull()
  })
})
