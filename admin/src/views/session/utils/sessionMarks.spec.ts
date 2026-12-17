import { describe, expect, it } from 'vitest'
import type { SessionSource } from '@mao/contracts'
import {
  SESSION_SOURCE_GLYPHS,
  agentInitial,
  executionModeKind,
  executionModeTip,
  sessionSourceGlyph,
  sessionTypeKind,
  sessionTypeTip,
} from './sessionMarks'

describe('sessionTypeKind', () => {
  it('主会话用头像，边路和子代理用专用图标', () => {
    expect(sessionTypeKind('NORMAL')).toBe('agent')
    expect(sessionTypeKind(null)).toBe('agent')
    expect(sessionTypeKind(undefined)).toBe('agent')
    expect(sessionTypeKind('SIDE_TASK')).toBe('side_task')
    expect(sessionTypeKind('SUBAGENT')).toBe('subagent')
  })

  it('未知类型保留原文，不假装成主会话', () => {
    expect(sessionTypeKind('LEGACY')).toBe('text')
  })
})

describe('sessionTypeTip', () => {
  it('有父会话时带上编号，主会话带上 Agent 名', () => {
    expect(sessionTypeTip({ sessionType: 'SIDE_TASK', parentSessionId: 12 })).toBe('边路任务 · 父会话 #12')
    expect(sessionTypeTip({ sessionType: 'SUBAGENT' })).toBe('由主会话委派的子代理')
    expect(sessionTypeTip({ sessionType: 'NORMAL', agentName: '梁子' })).toBe('主会话 · 梁子')
    expect(sessionTypeTip({ sessionType: 'LEGACY' })).toBe('LEGACY')
  })
})

describe('agentInitial', () => {
  it('取首字，拉丁字母大写，空名用问号', () => {
    expect(agentInitial('梁子')).toBe('梁')
    expect(agentInitial('mao')).toBe('M')
    expect(agentInitial('  ')).toBe('?')
    expect(agentInitial(null)).toBe('?')
  })
})

describe('executionModeKind', () => {
  it('云端和本地各有图标，未知值保留原文', () => {
    expect(executionModeKind('CLOUD')).toBe('cloud')
    expect(executionModeKind('LOCAL')).toBe('local')
    expect(executionModeKind('EDGE')).toBe('text')
    expect(executionModeTip('CLOUD')).toBe('云端')
    expect(executionModeTip('LOCAL')).toBe('本地')
    expect(executionModeTip(null)).toBe('-')
  })
})

describe('sessionSourceGlyph', () => {
  it('覆盖全部来源，缺省当 Web，未知来源不编造图标', () => {
    const sources: SessionSource[] = [
      'web', 'embed', 'desktop', 'cli', 'android', 'feishu', 'dingtalk', 'weixin', 'signal', 'openapi',
    ]
    for (const source of sources) {
      expect(sessionSourceGlyph(source)).toBe(SESSION_SOURCE_GLYPHS[source])
    }
    expect(sessionSourceGlyph(null)).toBe('web')
    expect(sessionSourceGlyph('')).toBe('web')
    expect(sessionSourceGlyph('fax')).toBeNull()
  })
})
