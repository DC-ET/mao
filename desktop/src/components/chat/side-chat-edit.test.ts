// 回归：边路任务面板补齐「编辑重发」入口。
// 背景：编辑重发此前只接在主会话 ChatPanel，SideChatPanel 渲染 ChatRoundList 时未传
// can-edit-message 与编辑回调，边路任务里任何消息（即便就是最后一条用户消息、会话空闲）
// 都不显示编辑按钮。修法：判据与动作都走 chatSessionActions 的共用实现
// （canEditUserMessage / editAndResendMessage），避免主会话与边路再各写一份。
// 桌面 vitest 是 node 环境、无法挂载面板（与 side-chat-overlays 同法），故做源码结构断言。
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const sidePanel = readFileSync(new URL('./SideChatPanel.vue', import.meta.url), 'utf8')
const chatPanel = readFileSync(new URL('./ChatPanel.vue', import.meta.url), 'utf8')
const actions = readFileSync(new URL('../../composables/chatSessionActions.ts', import.meta.url), 'utf8')

function expectContains(src: string, needle: string) {
  expect(src, `源码中未找到 ${needle}`).toContain(needle)
}

describe('边路任务：编辑重发入口', () => {
  it('ChatRoundList 接线与主会话同口径（编辑态、判定回调与三类事件）', () => {
    for (const src of [sidePanel, chatPanel]) {
      expectContains(src, ':editing-message-id="editingMessageId"')
      expectContains(src, ':can-edit-message="canEditMessage"')
      expectContains(src, '@edit="startEdit"')
      expectContains(src, '@cancel-edit="cancelEdit"')
      expectContains(src, '@confirm-edit="confirmEdit"')
    }
  })

  it('边路任务复用共用判据与动作，不另写一份编辑实现', () => {
    expectContains(sidePanel, 'canEditUserMessage(')
    expectContains(sidePanel, 'editAndResendMessage({')
    expectContains(chatPanel, 'canEditUserMessage(')
    expectContains(actions, 'export function canEditUserMessage(')
    expectContains(actions, 'export async function editAndResendMessage(')
  })

  it('边路判据：无真实会话不可编辑，忙碌态含 sending / 派发态 / 激活相位', () => {
    expectContains(
      sidePanel,
      'const sideEditingBlocked = computed(() => sending.value || mainRunning.value || isSideActive.value)',
    )
    const start = sidePanel.indexOf('function canEditMessage(')
    expect(start).toBeGreaterThanOrEqual(0)
    const end = sidePanel.indexOf('\n}', start)
    const fn = sidePanel.slice(start, end)
    expectContains(fn, 'if (!hasRealSession.value) return false')
    expectContains(fn, 'canEditUserMessage(displayMessages.value, msg, sideEditingBlocked.value)')
  })

  it('边路动作参数：side 订阅 owner、忙碌态写 sending、切会话守卫与收尾', () => {
    const start = sidePanel.indexOf('async function editAndResend(')
    expect(start).toBeGreaterThanOrEqual(0)
    const end = sidePanel.indexOf('\n}', start)
    const fn = sidePanel.slice(start, end)
    for (const needle of [
      'executionMode: parentExecutionMode.value',
      'workspace: parentWorkspace.value',
      'isElectron,',
      'subscribeOwner: `side:${sidText}`',
      'isRunning: () => sideEditingBlocked.value',
      'sending.value = running',
      'isStillCurrent:',
      'onSettled:',
      'onRollback:',
    ]) {
      expectContains(fn, needle)
    }
  })
})
