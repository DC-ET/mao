import { describe, expect, it } from 'vitest'
import {
  apiProtocolSuffix,
  audioDefaultDisabled,
  protocolOptionsFor,
  showsTtsVoice,
} from './modelProtocol'

describe('modelProtocol（语音生成双协议）', () => {
  it('audio 协议选项收窄为两项，文本保持三项，image/decision 不适用', () => {
    expect(protocolOptionsFor('audio').map((o) => o.value)).toEqual(['openai-compatible', 'openai-speech'])
    expect(protocolOptionsFor('audio').map((o) => o.label)).toEqual([
      'OpenAI 兼容（Chat 音频输出）',
      'OpenAI 专用 TTS（/audio/speech）',
    ])
    expect(protocolOptionsFor('text').map((o) => o.value)).toEqual([
      'openai-compatible', 'anthropic', 'openai-responses',
    ])
    expect(protocolOptionsFor('image')).toEqual([])
    expect(protocolOptionsFor('decision')).toEqual([])
  })

  it('各类型/协议的后缀映射', () => {
    expect(apiProtocolSuffix('audio', 'openai-compatible')).toBe('/chat/completions')
    expect(apiProtocolSuffix('audio', 'openai-speech')).toBe('/audio/speech')
    expect(apiProtocolSuffix('text', 'openai-responses')).toBe('/responses')
    expect(apiProtocolSuffix('text', 'anthropic')).toBe('/messages')
    expect(apiProtocolSuffix('image', 'openai-speech')).toBe('/images/generations')
    expect(apiProtocolSuffix('decision', 'anything')).toBe('')
    expect(apiProtocolSuffix('audio', 'unknown')).toBe('')
  })

  it('audio 默认开关仅对两种受支持协议放行', () => {
    expect(audioDefaultDisabled('audio', 'openai-compatible')).toBe(false)
    expect(audioDefaultDisabled('audio', 'openai-speech')).toBe(false)
    expect(audioDefaultDisabled('audio', 'anthropic')).toBe(true)
    expect(audioDefaultDisabled('audio', 'openai-responses')).toBe(true)
    expect(audioDefaultDisabled('text', 'anthropic')).toBe(false)
  })

  it('语音音色仅 audio + openai-speech 显示', () => {
    expect(showsTtsVoice('audio', 'openai-speech')).toBe(true)
    expect(showsTtsVoice('audio', 'openai-compatible')).toBe(false)
    expect(showsTtsVoice('text', 'openai-speech')).toBe(false)
    expect(showsTtsVoice('image', 'openai-speech')).toBe(false)
  })
})
