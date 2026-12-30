import { describe, expect, it, vi } from 'vitest'
import {
  extractCitationsFromMetadata,
  extractToolPreviewFromMetadata,
  mapApiMessagesToChat,
  mapCompactionEvents,
  mapProgressNotes,
  normalizeApiToolCall
} from './chatMessage'

describe('extractToolPreviewFromMetadata', () => {
  it('keeps inline base64 for legacy / export payloads', () => {
    const preview = extractToolPreviewFromMetadata(JSON.stringify({
      attachments: [{ mime: 'image/png', path: 'a.png', data_uri: 'data:image/png;base64,AAA' }]
    }))
    expect(preview).toMatchObject({ media_type: 'image', mime: 'image/png', data_uri: 'data:image/png;base64,AAA' })
    expect(preview?.attachmentIndex).toBeUndefined()
  })

  it('compact 载荷只留附件定位信息，不返回 base64', () => {
    const preview = extractToolPreviewFromMetadata(JSON.stringify({
      attachments: [{ mime: 'image/png', path: 'bw-check7.png' }]
    }))
    expect(preview).toEqual({
      media_type: 'image',
      mime: 'image/png',
      path: 'bw-check7.png',
      attachmentIndex: 0
    })
  })

  it('没有 attachments / 非法 JSON 时返回 undefined', () => {
    expect(extractToolPreviewFromMetadata(null)).toBeUndefined()
    expect(extractToolPreviewFromMetadata('not-json')).toBeUndefined()
    expect(extractToolPreviewFromMetadata(JSON.stringify({ attachments: [] }))).toBeUndefined()
  })
})

describe('mapApiMessagesToChat shell 状态', () => {
  function shellMessages(content: string) {
    return mapApiMessagesToChat([
      {
        id: 1,
        role: 'ASSISTANT',
        content: '',
        toolCalls: JSON.stringify([{ id: 'call-sh', type: 'function', function: { name: 'shell', arguments: '{"command":"git pull"}' } }]),
      },
      { id: 2, role: 'TOOL', toolCallId: 'call-sh', content },
    ])
  }

  it('等待未结束（exit_code -1 且 completed=false）记为成功', () => {
    const messages = shellMessages(JSON.stringify({ exit_code: -1, completed: false, output: '' }))
    expect(messages[0].toolCalls?.[0].status).toBe('success')
  })

  it('命令已结束的非零退出码仍记为失败', () => {
    const messages = shellMessages(JSON.stringify({ exit_code: 1, completed: true, output: '' }))
    expect(messages[0].toolCalls?.[0].status).toBe('error')
  })
})

describe('mapApiMessagesToChat 附件定位', () => {
  const assistant = {
    id: 1,
    role: 'ASSISTANT',
    content: '',
    toolCalls: JSON.stringify([{ id: 'call-1', type: 'function', function: { name: 'page_screenshot', arguments: '{}' } }]),
    createdAt: '2026-10-23 10:00:00'
  }

  it('把会话/消息 id 补到 compact 预览上，供展开时按需取图', () => {
    const messages = mapApiMessagesToChat([
      assistant,
      {
        id: 2,
        role: 'TOOL',
        toolCallId: 'call-1',
        content: '{"media_type":"image","mime":"image/png","path":"bw-check7.png"}',
        metadata: JSON.stringify({ attachments: [{ mime: 'image/png', path: 'bw-check7.png' }] }),
        createdAt: '2026-10-23 10:00:01'
      }
    ], '1396')

    expect(messages[0].toolCalls?.[0].preview).toMatchObject({
      media_type: 'image',
      attachmentIndex: 0,
      sessionId: '1396',
      messageId: '2'
    })
  })

  it('内联 base64 的旧载荷不需要附件定位', () => {
    const messages = mapApiMessagesToChat([
      assistant,
      {
        id: 2,
        role: 'TOOL',
        toolCallId: 'call-1',
        content: '{"media_type":"image","mime":"image/png"}',
        metadata: JSON.stringify({ attachments: [{ mime: 'image/png', data_uri: 'data:image/png;base64,AAA' }] }),
        createdAt: '2026-10-23 10:00:01'
      }
    ], '1396')

    expect(messages[0].toolCalls?.[0].preview?.data_uri).toBe('data:image/png;base64,AAA')
    expect(messages[0].toolCalls?.[0].preview?.sessionId).toBeUndefined()
  })
})

describe('mapApiMessagesToChat metadata', () => {
  const assistant = {
    id: 1,
    role: 'ASSISTANT',
    content: '',
    toolCalls: [{ id: 'call-1', name: 'read_file', input: {}, status: 'success' }],
    metadata: JSON.stringify({ citations: [
      { n: 2, url: 'https://example.com/b', title: 'B' },
      { n: 1, url: 'https://example.com/a', title: 'A' },
      { n: 1, url: 'https://example.com/duplicate' },
      { n: 0, url: 'https://example.com/invalid' },
      { n: 3, url: 'javascript:alert(1)' },
      { n: 4, url: 'https://example.com/d' }
    ] }),
    createdAt: '2026-10-23 10:00:00'
  }

  it('preserves message metadata and normalized citations', () => {
    const [message] = mapApiMessagesToChat([assistant])
    expect(message.metadata).toMatchObject({ citations: expect.any(Array) })
    expect(message.citations).toEqual([
      { n: 1, url: 'https://example.com/a', title: 'A' },
      { n: 2, url: 'https://example.com/b', title: 'B' },
      { n: 4, url: 'https://example.com/d', title: '' }
    ])
  })

  it('maps approval marks, truncated results and tool timing on TOOL results', () => {
    const [message] = mapApiMessagesToChat([
      assistant,
      {
        id: 2,
        role: 'TOOL',
        toolCallId: 'call-1',
        content: '{"error":"denied"}',
        metadata: {
          approvalMark: { mode: 'rule', approved: true, reason: '允许读取', ruleId: 7 },
          resultTruncated: true
        }
      }
    ])
    expect(message.toolCalls?.[0]).toMatchObject({
      status: 'error',
      approvalMark: { mode: 'rule', approved: true, reason: '允许读取', ruleId: 7 },
      resultTruncated: true
    })
  })

  it('maps yolo approval mark from TOOL metadata', () => {
    const [message] = mapApiMessagesToChat([
      assistant,
      {
        id: 2,
        role: 'TOOL',
        toolCallId: 'call-1',
        content: '{"ok":true}',
        metadata: {
          approvalMark: { mode: 'yolo', approved: true, reason: '执行端自动放行（--yolo）' }
        }
      }
    ])
    expect(message.toolCalls?.[0]).toMatchObject({
      status: 'success',
      approvalMark: { mode: 'yolo', approved: true, reason: '执行端自动放行（--yolo）' }
    })
  })

  it('keeps valid startedAtMs from live/hydrated tool calls', () => {
    const [message] = mapApiMessagesToChat([{
      ...assistant,
      toolCalls: [{ id: 'call-1', name: 'read_file', status: 'running', startedAtMs: 12345 }]
    }])
    expect(message.toolCalls?.[0].startedAtMs).toBe(12345)
  })

  it('matches out-of-order tool results and preserves attachment locators', () => {
    const messages = mapApiMessagesToChat([
      {
        id: 2,
        role: 'TOOL',
        toolCallId: 'call-1',
        content: '{"ok":true}',
        metadata: { attachments: [{ mime: 'image/png', path: 'a.png' }], resultTruncated: true }
      },
      assistant
    ], '42')
    expect(messages).toHaveLength(1)
    expect(messages[0].toolCalls?.[0]).toMatchObject({
      result: '{"ok":true}',
      status: 'success',
      resultTruncated: true,
      preview: { sessionId: '42', messageId: '2', attachmentIndex: 0 }
    })
  })

  it('reports orphan tool results without dropping other messages', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const messages = mapApiMessagesToChat([
        { id: 2, role: 'TOOL', toolCallId: 'missing', content: 'x' },
        { id: 3, role: 'USER', content: 'hello' }
      ])
      expect(messages.map(message => message.content)).toEqual(['hello'])
      expect(warn).toHaveBeenCalledWith('[admin chat] unmatched tool result: toolCallId=missing')
    } finally {
      warn.mockRestore()
    }
  })

  it('ignores invalid metadata and approval marks', () => {
    expect(extractCitationsFromMetadata('not-json')).toEqual([])
    const [message] = mapApiMessagesToChat([
      assistant,
      {
        id: 2,
        role: 'TOOL',
        toolCallId: 'call-1',
        content: '{}',
        metadata: { approvalMark: { mode: 'unknown', approved: true } }
      }
    ])
    expect(message.toolCalls?.[0].approvalMark).toBeUndefined()
    expect(message.toolCalls?.[0].resultTruncated).toBeUndefined()
  })
})

describe('progress note and compaction mappers', () => {
  it('drops empty-id historical notes but supports live notes on request', () => {
    const raw = [
      { id: 1, text: ' 正在检查 ', round: '2', anchorMsgId: 8 },
      { id: 2, text: '' },
      { text: '实时播报', round: 3, anchorMsgId: null }
    ]
    expect(mapProgressNotes(raw)).toEqual([
      { id: '1', text: ' 正在检查 ', round: 2, anchorMsgId: '8', createdAt: undefined }
    ])
    expect(mapProgressNotes(raw, true)).toHaveLength(2)
    expect(mapProgressNotes(undefined)).toEqual([])
  })

  it('normalizes compaction event fields and filters incomplete anchors', () => {
    expect(mapCompactionEvents([
      {
        id: 5,
        triggerMode: 'mid_loop',
        prevBoundaryMsgId: 7,
        boundaryMsgId: 9,
        compactedMessageCount: '4',
        summaryTokens: 100,
        savedTokens: 200,
        durationMs: 300,
        compactModel: 'compact-model'
      },
      { id: 6, boundaryMsgId: '' }
    ])).toEqual([{
      id: '5',
      triggerMode: 'mid_loop',
      prevBoundaryMsgId: '7',
      boundaryMsgId: '9',
      compactedMessageCount: 4,
      summaryTokens: 100,
      savedTokens: 200,
      durationMs: 300,
      compactModel: 'compact-model',
      createdAt: undefined
    }])
    expect(mapCompactionEvents(null)).toEqual([])
  })
})

describe('normalizeApiToolCall function 形态 status', () => {
  it('读取条目自身 status，保留 OpenAI function 参数解析', () => {
    const call = normalizeApiToolCall({
      id: 'call_1',
      status: 'running',
      summary: '向用户提问（等待回复，1 个问题）',
      function: { name: 'ask_user_questions', arguments: '{"questions":[{"id":"q1"}]}' }
    })
    expect(call.status).toBe('running')
    expect(call.summary).toContain('向用户提问')
    expect(call.input).toEqual({ questions: [{ id: 'q1' }] })
  })
})
