// TaskSidebarSessionRow 行内快捷操作（真实挂载 + element-plus 图标按标签名渲染）。
// 回归：行内「重命名」铅笔按钮已移除（重命名只走右键菜单「编辑标题」），
// 标准分组悬停只剩归档、已归档分组只剩恢复 + 删除。聚焦列表与归档区共用本行组件，
// 因此这里的三条用例同时覆盖三个入口。
// @vitest-environment jsdom
import { createApp, h, reactive } from 'vue'
import { createPinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  if (typeof window !== 'undefined' && !window.matchMedia) {
    ;(window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  }
})

// element-plus 图标按标签名渲染的未知元素，其余组件真实渲染；只 mock store
const agentStore = reactive({ getAgentById: vi.fn(() => undefined) })
vi.mock('../../stores/agent', () => ({ useAgentStore: () => agentStore }))
vi.mock('../../utils/avatar', () => ({ resolveAvatarUrl: (url?: string) => url ?? '' }))

import TaskSidebarSessionRow from './TaskSidebarSessionRow.vue'
import TaskFocusList from './TaskFocusList.vue'
import TaskArchivedSection from './TaskArchivedSection.vue'

const session = (id: string) => ({
  id,
  agentId: '1',
  agentName: 'a',
  title: 't1',
  summary: 't1',
  executionMode: 'CLOUD',
  workspace: null,
  status: 'ACTIVE',
  phase: 'IDLE',
  createdAt: '2026-08-01T00:00:00',
  updatedAt: '2026-08-01T00:00:00',
} as any)

/** 行组件需要的全部回调：只关心渲染结果，回调给空实现 */
function rowHandlers() {
  return {
    toggleSelect: () => {},
    openContextMenu: () => {},
    onEditKeydown: () => {},
    onEditBlur: () => {},
    confirmDelete: () => {},
    cancelDelete: () => {},
    isDeleting: () => false,
    confirmEdit: () => {},
    cancelEdit: () => {},
    startArchive: () => {},
    startDelete: () => {},
    doUnarchive: () => {},
    isArchiving: () => false,
    selectSession: () => {},
  }
}

function mount(component: any, props: Record<string, unknown>) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(component as any, { ...rowHandlers(), ...props } as any) })
  app.use(createPinia())
  app.mount(host)
  return { host, app }
}

/** 行内快捷操作按钮的 title 集合（图标按钮无可见文本，title/aria-label 是唯一语义） */
const actionTitles = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('.session-item-actions button'))
    .map(el => el.getAttribute('title'))
    .filter(Boolean)

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('TaskSidebarSessionRow 行内操作按钮', () => {
  it('标准分组：悬停只有归档，没有重命名铅笔', () => {
    const { host, app } = mount(TaskSidebarSessionRow, {
      session: session('1'),
      status: 'idle',
      active: false,
      showActions: true,
    })
    expect(actionTitles(host)).toEqual(['归档'])
    app.unmount()
  })

  it('已归档分组：只有恢复 + 删除，没有重命名铅笔', () => {
    const { host, app } = mount(TaskSidebarSessionRow, {
      session: session('1'),
      status: 'idle',
      active: false,
      showActions: true,
      zone: 'archived',
    })
    expect(actionTitles(host)).toEqual(['恢复', '删除任务'])
    app.unmount()
  })

  it('聚焦列表共用行组件：同样不渲染重命名按钮', () => {
    const { host, app } = mount(TaskFocusList, {
      focusLoading: false,
      focusError: false,
      attentionSessions: [],
      runningSessions: [],
      unreadSessions: [],
      doneSessions: [session('1')],
      doneTotal: 1,
      activeSessionId: null,
      confirmingDeleteId: null,
      editingSessionId: null,
      showItemActions: true,
      loadFocus: () => {},
      markingAllRead: false,
      markAllUnreadRead: () => {},
      workspaceLabel: () => '',
      statusOf: () => 'idle',
    })
    expect(actionTitles(host)).toEqual(['归档'])
    app.unmount()
  })

  it('归档区共用行组件：同样不渲染重命名按钮', () => {
    const { host, app } = mount(TaskArchivedSection, {
      archiveCollapsed: false,
      archivedCount: 1,
      archivedLoading: false,
      archivedSessions: [session('1')],
      activeSessionId: null,
      confirmingDeleteId: null,
      editingSessionId: null,
      showItemActions: true,
      toggleArchive: () => {},
      loadArchive: () => {},
      workspaceLabel: () => '',
    })
    expect(actionTitles(host)).toEqual(['恢复', '删除任务'])
    app.unmount()
  })
})
