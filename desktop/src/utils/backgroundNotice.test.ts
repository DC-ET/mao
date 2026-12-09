import { describe, expect, it } from 'vitest'
import type { ChatMessage, ToolCall } from '../types/chat'
import {
  NOTICE_COLLAPSE_CHARS,
  NOTICE_EXCERPT_CHARS,
  findSubagentCollectorCall,
  getBackgroundCompletion,
  isBackgroundNoticeFailed,
  isBackgroundNoticeVisible,
  isHiddenBackgroundNotice,
  isNoticeLong,
  noticeExcerpt
} from './backgroundNotice'

const META = { childSessionId: 42, executionId: 7, status: 'COMPLETED', agentType: 'reviewer' }

function tool(id: string, name: string, overrides: Partial<ToolCall> = {}): ToolCall {
  return { id, name, status: 'success', isExpanded: false, argsStreaming: false, ...overrides }
}

function noticeMessage(content: string, status = 'COMPLETED'): ChatMessage {
  return {
    id: '1',
    role: 'assistant',
    content,
    createdAt: '2026-09-29 10:00:00',
    metadata: {
      backgroundSubagentCompletion: {
        childSessionId: 42,
        executionId: 7,
        status,
        agentType: 'reviewer'
      }
    }
  }
}

describe('getBackgroundCompletion', () => {
  it('读出后台子代理完成通知的 metadata', () => {
    const meta = getBackgroundCompletion(noticeMessage('后台子代理（reviewer）已完成：ok'))
    expect(meta?.childSessionId).toBe(42)
    expect(meta?.status).toBe('COMPLETED')
    expect(meta?.agentType).toBe('reviewer')
  })

  it('普通消息没有通知 metadata', () => {
    expect(getBackgroundCompletion({
      id: '2', role: 'assistant', content: 'hi', createdAt: '2026-09-29 10:00:00'
    })).toBeNull()
    expect(getBackgroundCompletion({
      id: '3', role: 'user', content: 'hi', createdAt: '2026-09-29 10:00:00', metadata: {}
    })).toBeNull()
    // metadata 损坏（非对象）不当成通知
    expect(getBackgroundCompletion({
      id: '4', role: 'assistant', content: 'hi', createdAt: '2026-09-29 10:00:00',
      metadata: { backgroundSubagentCompletion: 'oops' }
    })).toBeNull()
  })
})

describe('isBackgroundNoticeFailed', () => {
  it('失败/取消需要展示原因摘要', () => {
    expect(isBackgroundNoticeFailed('FAILED')).toBe(true)
    expect(isBackgroundNoticeFailed('CANCELLED')).toBe(true)
  })

  it('完成与未知状态不展示摘要', () => {
    expect(isBackgroundNoticeFailed('COMPLETED')).toBe(false)
    expect(isBackgroundNoticeFailed(undefined)).toBe(false)
    expect(isBackgroundNoticeFailed('RUNNING')).toBe(false)
  })
})

// 完成态卡片不再展示（2026-12-09 用户反馈：卡片突兀、没人点；完成信息在工具行里已有）
describe('isBackgroundNoticeVisible', () => {
  it('失败/取消展示卡片：原因摘要有诊断价值', () => {
    expect(isBackgroundNoticeVisible({ status: 'FAILED' })).toBe(true)
    expect(isBackgroundNoticeVisible({ status: 'CANCELLED' })).toBe(true)
  })

  it('完成态与缺 metadata 不展示', () => {
    expect(isBackgroundNoticeVisible({ status: 'COMPLETED' })).toBe(false)
    expect(isBackgroundNoticeVisible({})).toBe(false)
    expect(isBackgroundNoticeVisible(null)).toBe(false)
    expect(isBackgroundNoticeVisible(undefined)).toBe(false)
  })
})

describe('isHiddenBackgroundNotice', () => {
  it('完成态通知整条从时间线丢掉（不留空气泡）', () => {
    expect(isHiddenBackgroundNotice(noticeMessage('后台子代理（reviewer）已完成：ok'))).toBe(true)
    expect(isHiddenBackgroundNotice(noticeMessage('后台子代理（reviewer）已完成：ok', 'RUNNING'))).toBe(true)
  })

  it('失败/取消通知与普通消息照常渲染', () => {
    expect(isHiddenBackgroundNotice(noticeMessage('后台子代理（reviewer）执行失败：boom', 'FAILED'))).toBe(false)
    expect(isHiddenBackgroundNotice(noticeMessage('后台子代理（reviewer）已取消', 'CANCELLED'))).toBe(false)
    expect(isHiddenBackgroundNotice({
      id: '2', role: 'assistant', content: 'hi', createdAt: '2026-09-29 10:00:00'
    })).toBe(false)
  })
})

describe('isNoticeLong', () => {
  it('超过折叠阈值才算长', () => {
    expect(isNoticeLong('x'.repeat(NOTICE_COLLAPSE_CHARS))).toBe(false)
    expect(isNoticeLong('x'.repeat(NOTICE_COLLAPSE_CHARS + 1))).toBe(true)
  })

  it('空内容不算长', () => {
    expect(isNoticeLong(undefined)).toBe(false)
    expect(isNoticeLong('')).toBe(false)
  })
})

describe('noticeExcerpt', () => {
  it('短内容原样返回（仅压平空白）', () => {
    expect(noticeExcerpt('  后台子代理（reviewer）执行失败：boom  ')).toBe('后台子代理（reviewer）执行失败：boom')
  })

  it('多行内容压成一行', () => {
    expect(noticeExcerpt('第一行\n第二行\t制表')).toBe('第一行 第二行 制表')
  })

  it('长内容截断并加省略号', () => {
    const excerpt = noticeExcerpt('x'.repeat(500))
    expect(excerpt).toHaveLength(NOTICE_EXCERPT_CHARS + 1)
    expect(excerpt.endsWith('…')).toBe(true)
  })

  it('空内容返回空串', () => {
    expect(noticeExcerpt(undefined)).toBe('')
    expect(noticeExcerpt('   ')).toBe('')
  })
})

describe('BUG-7：noticeExcerpt 码点安全截断', () => {
  it('emoji 恰落在切点上时不产生孤立代理项（渲染不再出现 U+FFFD）', () => {
    const text = 'x'.repeat(119) + '😀' + 'y'.repeat(5)
    const excerpt = noticeExcerpt(text)
    expect(excerpt.endsWith('…')).toBe(true)
    const body = excerpt.replace(/…$/, '')
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(body)).toBe(false)
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(body)).toBe(false)
  })
})

// 收集点锚定（2026-12-07）：完成卡片贴在 wait/check 行下方——主线程获知完成的位置。
describe('findSubagentCollectorCall', () => {
  const WAIT_RESULT = JSON.stringify({
    completed: 1,
    results: [{ success: true, task_id: 7, child_session_id: 42, status: 'COMPLETED', result: '结论' }],
    timed_out: false,
    all_completed: true,
  })

  it('wait_subagents 结果的 results[] 命中 child_session_id', () => {
    const calls = [
      tool('tc-1', 'shell', { result: '"ok"' }),
      tool('tc-2', 'wait_subagents', { result: WAIT_RESULT }),
    ]
    expect(findSubagentCollectorCall(calls, META)).toBe('tc-2')
  })

  it('check_subagent 结果按 task_id 命中', () => {
    const calls = [tool('tc-3', 'check_subagent', {
      result: JSON.stringify({ task_id: 7, status: 'COMPLETED' }),
    })]
    expect(findSubagentCollectorCall(calls, META)).toBe('tc-3')
  })

  it('多条匹配取最后一条；别的子代理结果不误配', () => {
    const other = JSON.stringify({ completed: 1, results: [{ task_id: 9, child_session_id: 99 }] })
    const calls = [
      tool('tc-1', 'wait_subagents', { result: WAIT_RESULT }),
      tool('tc-2', 'wait_subagents', { result: other }),
      tool('tc-3', 'wait_subagents', { result: WAIT_RESULT }),
    ]
    expect(findSubagentCollectorCall(calls, META)).toBe('tc-3')
  })

  it('无匹配/结果缺失/坏 JSON 时返回 null', () => {
    expect(findSubagentCollectorCall([tool('tc-1', 'wait_subagents', { result: '{"completed":0}' })], META)).toBeNull()
    expect(findSubagentCollectorCall([tool('tc-1', 'wait_subagents')], META)).toBeNull()
    expect(findSubagentCollectorCall([tool('tc-1', 'wait_subagents', { result: 'not-json' })], META)).toBeNull()
    expect(findSubagentCollectorCall(undefined, META)).toBeNull()
  })

  it('allowPending：结果未返回时预测到仍在运行的 wait 行（阻塞等待场景）', () => {
    const calls = [
      tool('tc-1', 'wait_subagents', { result: '{"completed":0,"results":[],"timed_out":true}' }),
      tool('tc-2', 'wait_subagents', { status: 'running' }),
    ]
    expect(findSubagentCollectorCall(calls, META, { allowPending: true })).toBe('tc-2')
    // 历史消息都是已结算调用：不给 allowPending 就不预测
    expect(findSubagentCollectorCall(calls, META)).toBeNull()
    // 已有结果匹配时优先结果，不预测 pending
    const withMatch = [
      tool('tc-1', 'wait_subagents', { result: WAIT_RESULT }),
      tool('tc-2', 'wait_subagents', { status: 'running' }),
    ]
    expect(findSubagentCollectorCall(withMatch, META, { allowPending: true })).toBe('tc-1')
  })
})
