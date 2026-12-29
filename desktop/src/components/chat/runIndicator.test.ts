import { describe, expect, it } from 'vitest'
import { runIndicatorStatus, runIndicatorTone, shouldShowRunIndicator, stripTrailingEllipsis } from './runIndicator'
import { getToolDisplayName } from '../../utils/toolDisplay'
import type { ChatMessage } from '../../types/chat'

function msg(id: string, role: ChatMessage['role'], extra: Partial<ChatMessage> = {}): ChatMessage {
  return { id, role, content: '', createdAt: '2026-12-02T10:00:00', ...extra }
}

const assistant = msg('a', 'assistant')
const user = msg('u', 'user', { content: '继续' })
const runningTool = msg('a', 'assistant', {
  toolCalls: [{ id: 't', name: 'read_file', input: {}, status: 'running', isExpanded: false, argsStreaming: false }],
})
const doneTool = msg('a', 'assistant', {
  toolCalls: [{ id: 't', name: 'read_file', input: {}, status: 'success', isExpanded: false, argsStreaming: false }],
})

describe('shouldShowRunIndicator', () => {
  it('执行期间常驻：不再随流式/工具/间隙切换显隐', () => {
    expect(shouldShowRunIndicator({ running: true, streaming: true, messages: [user, assistant] })).toBe(true)
    expect(shouldShowRunIndicator({ running: true, streaming: false, messages: [user, runningTool] })).toBe(true)
    expect(shouldShowRunIndicator({ running: true, streaming: false, messages: [] })).toBe(true)
  })

  it('未在执行时不画', () => {
    expect(shouldShowRunIndicator({ running: false, streaming: true, messages: [assistant] })).toBe(false)
  })

  it('拉历史或初始化工作区时隐藏（那两种场景自带整块 loading）', () => {
    expect(shouldShowRunIndicator({
      running: true,
      streaming: false,
      messages: [assistant],
      blockIdleIndicator: true,
    })).toBe(false)
  })
})

describe('runIndicatorStatus', () => {
  it('唤醒占位执行中显示处理结果，不把工具、审批或实际输出覆盖成等待态', () => {
    const dispatch = {
      sessionId: 9, revision: 2, mainState: 'RUNNING', activeChildren: 0, unhandledResults: 1,
      queuePausedReason: 'WAKE_RESERVED', queuedCount: 0, canSendNow: false, canStopTask: true,
    } as const
    const input = { running: true, dispatch }
    expect(runIndicatorStatus(input).text).toBe('正在处理子代理结果')
    expect(runIndicatorStatus({ ...input, pendingApprovals: 1 }).kind).toBe('waiting-approval')
    expect(runIndicatorStatus({ ...input, messages: [runningTool] }).kind).toBe('tool')
    expect(runIndicatorStatus({ ...input, streaming: true }).kind).toBe('streaming')
    expect(runIndicatorStatus({ ...input, dispatch: { ...dispatch, queuePausedReason: null } }).kind).toBe('waiting-model')
    expect(runIndicatorStatus({
      ...input,
      dispatch: { ...dispatch, queuePausedReason: null },
      phase: 'COMPLETED',
    }).text).toBe('正在结束本轮…')
  })

  it('等待子代理按快照或活动工具识别，单纯后台执行不转圈', () => {
    const dispatch = {
      sessionId: 9, revision: 1, mainState: 'WAITING_SUBAGENTS', activeChildren: 2, unhandledResults: 0,
      queuePausedReason: 'CHILDREN_ACTIVE', queuedCount: 1, canSendNow: false, canStopTask: true,
    } as const
    expect(runIndicatorStatus({ running: true, dispatch }).text).toBe('正在等待 2 个子代理完成')
    const messages = [msg('a', 'assistant', {
      toolCalls: [{ ...runningTool.toolCalls![0]!, name: 'wait_subagents' }],
    })]
    expect(runIndicatorStatus({ running: true, messages }).text).toBe('正在等待子代理完成')
    expect(runIndicatorStatus({ running: true, messages, dispatch: { ...dispatch, mainState: 'RUNNING' } }).text)
      .toBe('正在等待 2 个子代理完成')
    expect(shouldShowRunIndicator({ running: true, dispatch: { ...dispatch, mainState: 'IDLE' } })).toBe(false)
  })

  it('等待用户动作优先：提问 > 审批', () => {
    expect(runIndicatorStatus({ running: true, pendingQuestions: 1, pendingApprovals: 1 }).kind).toBe('waiting-answer')
    expect(runIndicatorStatus({ running: true, pendingApprovals: 1, messages: [runningTool] }).kind).toBe('waiting-approval')
  })

  it('工具执行中点名到具体工具（取最后一个在跑的）', () => {
    const status = runIndicatorStatus({ running: true, messages: [user, runningTool] })
    expect(status.kind).toBe('tool')
    expect(status.text).toBe(`正在${getToolDisplayName('read_file')}…`)
  })

  it('shell await_async 执行中底部状态显示「正在等待后台命令…」而非「正在执行命令…」', () => {
    const awaitMsg = msg('a', 'assistant', {
      toolCalls: [{
        id: 't-await',
        name: 'shell',
        input: { action: 'await_async', session_id: 'sh-1', yield_time_ms: 60000 },
        status: 'running',
        isExpanded: false,
        argsStreaming: false,
      }],
    })
    const status = runIndicatorStatus({ running: true, messages: [user, awaitMsg] })
    expect(status).toEqual({ kind: 'tool', text: '正在等待后台命令…' })
  })

  it('工具已结束不点名工具', () => {
    expect(runIndicatorStatus({ running: true, messages: [doneTool] }).kind).toBe('waiting-model')
  })

  it('流式输出与思考阶段各给各的文案', () => {
    expect(runIndicatorStatus({ running: true, streaming: true, messages: [assistant] }).kind).toBe('streaming')
    expect(runIndicatorStatus({ running: true, thinking: true, messages: [assistant] }).kind).toBe('thinking')
    // 流式优先于思考（正文已开始吐字）
    expect(runIndicatorStatus({ running: true, streaming: true, thinking: true, messages: [assistant] }).kind).toBe('streaming')
  })

  it('其余间隙显示等待模型响应', () => {
    expect(runIndicatorStatus({ running: true, messages: [assistant] }).kind).toBe('waiting-model')
  })

  it('压缩上下文中：覆盖工具/流式/思考/等待模型，但不压过用户动作', () => {
    expect(runIndicatorStatus({ running: true, compacting: true })).toEqual(
      { kind: 'compacting', text: '正在整理上下文…' },
    )
    expect(runIndicatorStatus({ running: true, compacting: true, messages: [runningTool] }).kind).toBe('compacting')
    expect(runIndicatorStatus({ running: true, compacting: true, streaming: true, thinking: true }).kind).toBe('compacting')
    expect(runIndicatorStatus({ running: true, compacting: true, pendingQuestions: 1 }).kind).toBe('waiting-answer')
    expect(runIndicatorStatus({ running: true, compacting: true, pendingApprovals: 1 }).kind).toBe('waiting-approval')
    // 压缩结束回落原有判定：有工具点工具，否则等模型
    expect(runIndicatorStatus({ running: true, compacting: false, messages: [runningTool] }).kind).toBe('tool')
    expect(runIndicatorStatus({ running: true, compacting: false, messages: [doneTool] }).kind).toBe('waiting-model')
  })

  it('相位已终态、执行权未释放时显示结束本轮，不说等待模型', () => {
    expect(runIndicatorStatus({ running: true, phase: 'COMPLETED', messages: [doneTool] }).kind).toBe('finishing')
    expect(runIndicatorStatus({ running: true, phase: 'COMPLETED', streaming: true }).kind).toBe('streaming')
    expect(runIndicatorStatus({ running: true, phase: 'RUNNING', messages: [doneTool] }).kind).toBe('waiting-model')
  })
})

describe('runIndicatorTone', () => {
  it('执行全程一律中性灰（含等待回答/等待审批）', () => {
    for (const kind of ['thinking', 'tool', 'streaming', 'finishing', 'waiting-model', 'waiting-answer', 'waiting-approval', 'compacting'] as const) {
      expect(runIndicatorTone(kind, false), kind).toBe('gray')
    }
  })

  it('重试异常是唯一保留橙色的时刻', () => {
    expect(runIndicatorTone('waiting-model', true)).toBe('warn')
    expect(runIndicatorTone('thinking', true)).toBe('warn')
  })
})

describe('stripTrailingEllipsis', () => {
  it('剥掉结尾省略号，正文交给溶解动效点承担', () => {
    expect(stripTrailingEllipsis('正在等待模型响应…')).toBe('正在等待模型响应')
    expect(stripTrailingEllipsis('正在等待模型响应……')).toBe('正在等待模型响应')
  })

  it('只剥结尾，句中与英文省略号不动', () => {
    expect(stripTrailingEllipsis('等待你审批…（3 项）')).toBe('等待你审批…（3 项）')
    expect(stripTrailingEllipsis('正在读取 a...b')).toBe('正在读取 a...b')
    expect(stripTrailingEllipsis('正在思考')).toBe('正在思考')
  })
})
