/**
 * 2026-12-10 回归：分屏后焦点切到非 chat 屏（点右屏的 Git / 文件 Tab），右侧边栏
 * 状态圆点假死（用户反馈「数据冻结」）。
 *
 * 根因：TaskView 的 currentPhase 只镜像「焦点 Pane」的私有 phase（分屏方案 §7.1），
 * 焦点 Pane 没有 chat、paneChatPhases 恒为 IDLE；而右侧边栏（inspectorPhase）与
 * CenterPaneLayout 的 agent-running 都消费这个焦点镜像——边栏展示对象仍是主会话，
 * 状态却跟着焦点屏走，点开非对话 Tab 即冻结。
 *
 * 修复口径：主会话真实相位（mainChatPhase）跟随 chatPaneId（chat 实际所属屏），
 * 不随焦点漂移；currentPhase 的焦点镜像语义保留给其他消费方。
 * 这里复刻 TaskView 的镜像逻辑（同 code-review-verify-mainchatpane.test.ts 的做法），
 * 断言 mainChatPhase 的取值口径与 currentPhase 的差异。
 */
import { describe, expect, it } from 'vitest'
import { computed, nextTick, reactive, ref, watch } from 'vue'
import type { CenterPaneId } from '../../types/file-browser'
import type { TaskPhase } from '../../stores/session'

function createHost() {
  const currentPhase = ref<TaskPhase>('IDLE')
  const activePaneId = ref<CenterPaneId>('main')
  const chatPaneId = ref<CenterPaneId>('main')
  const paneChatPhases = reactive<Record<CenterPaneId, TaskPhase>>({ main: 'IDLE', secondary: 'IDLE' })
  function reportPhase(paneId: CenterPaneId, phase: TaskPhase) {
    paneChatPhases[paneId] = phase
    if (activePaneId.value === paneId) currentPhase.value = phase
  }
  watch(activePaneId, (paneId) => {
    currentPhase.value = paneChatPhases[paneId] ?? 'IDLE'
  })
  // 与 TaskView.vue 的 mainChatPhase 同口径：跟随 chatPaneId，而非焦点 Pane
  const mainChatPhase = computed<TaskPhase>(() => paneChatPhases[chatPaneId.value] ?? 'IDLE')
  return { currentPhase, mainChatPhase, activePaneId, chatPaneId, paneChatPhases, reportPhase }
}

describe('mainChatPhase 跟随 chatPaneId，焦点漂移不影响边栏状态', () => {
  it('chat 在 main 且流式中：焦点切到 secondary，mainChatPhase 仍是 RUNNING（currentPhase 已被盖成 IDLE）', async () => {
    const host = createHost()
    // chat 在 main 屏并进入 RUNNING
    host.reportPhase('main', 'RUNNING')
    expect(host.mainChatPhase.value).toBe('RUNNING')

    // 焦点切到 secondary（用户点了右屏的非对话 Tab）
    host.activePaneId.value = 'secondary'
    await nextTick()
    // 焦点镜像被 secondary 的 IDLE 盖掉（旧缺陷：边栏消费它就假死）
    expect(host.currentPhase.value).toBe('IDLE')
    // 修复口径：主会话相位仍取 chat 所在屏的真实值
    expect(host.mainChatPhase.value).toBe('RUNNING')
  })

  it('chat 被移到 secondary 后，mainChatPhase 跟着切到 secondary 的 phase', async () => {
    const host = createHost()
    // chat 在 secondary 流式（焦点在 main 看文件 Tab）
    host.chatPaneId.value = 'secondary'
    host.reportPhase('secondary', 'WAITING_APPROVAL')
    await nextTick()
    expect(host.mainChatPhase.value).toBe('WAITING_APPROVAL')
    // 焦点切到 secondary 也不变（chat 就在那屏）
    host.activePaneId.value = 'secondary'
    await nextTick()
    expect(host.mainChatPhase.value).toBe('WAITING_APPROVAL')
  })

  it('chat 终态后 mainChatPhase 收敛为 COMPLETED，与焦点位置无关', async () => {
    const host = createHost()
    host.reportPhase('main', 'RUNNING')
    host.activePaneId.value = 'secondary'
    await nextTick()
    expect(host.mainChatPhase.value).toBe('RUNNING')
    host.reportPhase('main', 'COMPLETED')
    expect(host.mainChatPhase.value).toBe('COMPLETED')
  })
})
