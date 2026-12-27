// TaskSidebarSessionRow 行内快捷操作（真实挂载 + element-plus 图标按标签名渲染）。
// 回归：行内「重命名」铅笔按钮已移除（重命名只走右键菜单「编辑标题」），
// 标准分组悬停只剩归档、已归档分组只剩恢复 + 删除。聚焦列表与归档区共用本行组件，
// 因此这里的三条用例同时覆盖三个入口。
// @vitest-environment jsdom
import { createApp, h, nextTick, reactive } from 'vue'
import { createPinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  if (typeof window !== 'undefined' && !window.matchMedia) {
    ;(window as any).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  }
})

// element-plus 图标按标签名渲染的未知元素，其余组件真实渲染；只 mock store
const agentStore = reactive({ getAgentById: vi.fn(() => undefined), activeAgent: undefined as any })
const sessionStore = reactive({
  getSessionDispatch: vi.fn(() => undefined),
  setSessionFavorite: vi.fn(async () => true),
})
vi.mock('../../stores/agent', () => ({ useAgentStore: () => agentStore }))
vi.mock('../../stores/session', () => ({ useSessionStore: () => sessionStore }))
vi.mock('../../utils/avatar', () => ({ resolveAvatarUrl: (url?: string) => url ?? '' }))

import TaskSidebarSessionRow from './TaskSidebarSessionRow.vue'
import TaskFocusList from './TaskFocusList.vue'
import { useDraftStore } from '../../stores/draft'
import {
  createMemoryDraftPersistence,
  resetDraftPersistence,
  setDraftPersistence,
  type DraftMeta,
} from '../../stores/draft-persist'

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

function mount(component: any, props: Record<string, unknown>, pinia = createPinia()) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({ render: () => h(component as any, { ...rowHandlers(), ...props } as any) })
  app.use(pinia)
  app.mount(host)
  return { host, app, pinia }
}

/** 行内快捷操作按钮的 title 集合（图标按钮无可见文本，title/aria-label 是唯一语义） */
const actionTitles = (host: HTMLElement) =>
  Array.from(host.querySelectorAll('.session-item-actions button'))
    .map(el => el.getAttribute('title'))
    .filter(Boolean)

beforeEach(() => {
  document.body.innerHTML = ''
  sessionStore.setSessionFavorite.mockClear()
  sessionStore.setSessionFavorite.mockImplementation(async () => true)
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
})

describe('TaskSidebarSessionRow 草稿预览', () => {
  it('有本机草稿时副标题显示「草稿」标记与草稿正文，而不是最近一条消息', async () => {
    const { host, app, pinia } = mount(TaskSidebarSessionRow, {
      session: { ...session('1'), lastUserText: '上一条已发送' },
      status: 'idle',
      active: false,
    })
    useDraftStore(pinia).setDraft('s:1', { html: '<p>还没发</p>', text: '还没发', files: [] })
    await nextTick()
    const sub = host.querySelector('.row-sub') as HTMLElement
    expect(sub.classList.contains('is-draft')).toBe(true)
    expect(host.querySelector('.draft-tag')?.textContent).toBe('草稿')
    expect(sub.textContent).toBe('草稿还没发')
    app.unmount()
  })

  it('草稿清空后回退到最近一条用户消息', async () => {
    const { host, app, pinia } = mount(TaskSidebarSessionRow, {
      session: { ...session('1'), lastUserText: '上一条已发送' },
      status: 'idle',
      active: false,
    })
    const draftStore = useDraftStore(pinia)
    draftStore.setDraft('s:1', { html: '<p>还没发</p>', text: '还没发', files: [] })
    await nextTick()
    expect(host.querySelector('.draft-tag')).toBeTruthy()
    draftStore.clearDraft('s:1')
    await nextTick()
    expect(host.querySelector('.draft-tag')).toBeNull()
    expect(host.querySelector('.row-sub')?.textContent).toBe('上一条已发送')
    app.unmount()
  })

  it('草稿只有待发图片时显示占位文案', async () => {
    const { host, app, pinia } = mount(TaskSidebarSessionRow, {
      session: session('1'),
      status: 'idle',
      active: false,
    })
    useDraftStore(pinia).setDraft('s:1', {
      html: '',
      text: '',
      files: [{ file: new File(['x'], 'x.png'), previewUrl: 'blob:x' }],
    })
    await nextTick()
    expect(host.querySelector('.row-sub')?.textContent).toBe('草稿图片')
    app.unmount()
  })

  it('刷新后只有落库 meta 时也能显示草稿（列表读 hydrate 的 meta）', async () => {
    const persistence = createMemoryDraftPersistence()
    setDraftPersistence(persistence)
    try {
      const meta: DraftMeta = {
        userId: 7,
        draftKey: 's:1',
        html: '<p>刷新前写了一半</p>',
        text: '刷新前写了一半',
        quotes: [],
        files: [],
        updatedAt: Date.now(),
      }
      await persistence.writeMeta(meta, [], [])

      const { host, app, pinia } = mount(TaskSidebarSessionRow, {
        session: session('1'),
        status: 'idle',
        active: false,
      })
      await useDraftStore(pinia).hydrate(7)
      await nextTick()
      expect(host.querySelector('.draft-tag')?.textContent).toBe('草稿')
      expect(host.querySelector('.row-sub')?.textContent).toBe('草稿刷新前写了一半')
      app.unmount()
    } finally {
      resetDraftPersistence()
    }
  })
})


describe('TaskSidebarSessionRow 收藏星标', () => {
  it('已收藏会话显示可点星标，未收藏渲染空心星（悬停才露出）', async () => {
    const fav = mount(TaskSidebarSessionRow, {
      session: { ...session('1'), isFavorite: true },
      status: 'idle',
      active: false,
    })
    await nextTick()
    const favStar = fav.host.querySelector('.row-favorite-star') as HTMLButtonElement
    expect(favStar).toBeTruthy()
    expect(favStar.tagName).toBe('BUTTON')
    expect(favStar.classList.contains('is-idle')).toBe(false)
    expect(favStar.getAttribute('aria-label')).toBe('取消收藏')
    fav.app.unmount()

    const plain = mount(TaskSidebarSessionRow, {
      session: session('2'),
      status: 'idle',
      active: false,
    })
    await nextTick()
    const idleStar = plain.host.querySelector('.row-favorite-star') as HTMLButtonElement
    expect(idleStar).toBeTruthy()
    expect(idleStar.classList.contains('is-idle')).toBe(true)
    expect(idleStar.getAttribute('aria-label')).toBe('收藏')
    plain.app.unmount()
  })

  it('点击未收藏星标调用 setSessionFavorite(id, true)，且不选中会话', async () => {
    const selectSession = vi.fn()
    const { host, app } = mount(TaskSidebarSessionRow, {
      session: session('1'),
      status: 'idle',
      active: false,
      selectSession,
    })
    await nextTick()
    ;(host.querySelector('.row-favorite-star') as HTMLButtonElement).click()
    await nextTick()
    expect(sessionStore.setSessionFavorite).toHaveBeenCalledWith('1', true)
    expect(selectSession).not.toHaveBeenCalled()
    app.unmount()
  })

  it('点击已收藏星标调用 setSessionFavorite(id, false)', async () => {
    const { host, app } = mount(TaskSidebarSessionRow, {
      session: { ...session('1'), isFavorite: true },
      status: 'idle',
      active: false,
    })
    await nextTick()
    ;(host.querySelector('.row-favorite-star') as HTMLButtonElement).click()
    await nextTick()
    expect(sessionStore.setSessionFavorite).toHaveBeenCalledWith('1', false)
    app.unmount()
  })

  it('已归档行不提供星标切换；已收藏时只展示只读星标', async () => {
    const plain = mount(TaskSidebarSessionRow, {
      session: { ...session('1'), status: 'ARCHIVED' },
      status: 'idle',
      active: false,
      zone: 'archived',
    })
    await nextTick()
    expect(plain.host.querySelector('.row-favorite-star')).toBeNull()
    plain.app.unmount()

    const fav = mount(TaskSidebarSessionRow, {
      session: { ...session('2'), status: 'ARCHIVED', isFavorite: true },
      status: 'idle',
      active: false,
      zone: 'archived',
    })
    await nextTick()
    const star = fav.host.querySelector('.row-favorite-star') as HTMLElement
    expect(star.tagName).toBe('SPAN')
    expect(star.classList.contains('is-readonly')).toBe(true)
    fav.app.unmount()
  })
})

// 回归：会话行的小圆标是智能体头像，读 agents 缓存；缓存未就绪时至少对当前会话
// 用同 id 的 activeAgent（loadSession 已拉详情）兜底，避免只显示字母。
describe('TaskSidebarSessionRow 智能体头像', () => {
  beforeEach(() => {
    agentStore.getAgentById.mockReset()
    agentStore.getAgentById.mockReturnValue(undefined)
    agentStore.activeAgent = undefined
  })

  it('agents 缓存为空时用同 id 的 activeAgent 渲染头像图片', async () => {
    agentStore.activeAgent = { id: '1', name: '気', avatarUrl: '/uploads/agent-1.png' }
    const { host, app } = mount(TaskSidebarSessionRow, {
      session: session('1'),
      status: 'idle',
      active: true,
    })
    await nextTick()
    const badge = host.querySelector('.avatar-agent') as HTMLElement
    expect(badge.classList.contains('is-photo')).toBe(true)
    expect(badge.querySelector('img')?.getAttribute('src')).toBe('/uploads/agent-1.png')
    app.unmount()
  })

  it('activeAgent 与行 agentId 不一致时不借用，仍显示字母兜底', async () => {
    agentStore.activeAgent = { id: '2', name: '别的', avatarUrl: '/uploads/agent-2.png' }
    const { host, app } = mount(TaskSidebarSessionRow, {
      session: session('1'),
      status: 'idle',
      active: false,
    })
    await nextTick()
    const badge = host.querySelector('.avatar-agent') as HTMLElement
    expect(badge.querySelector('img')).toBeNull()
    expect(badge.textContent).toBe('A')
    app.unmount()
  })
})
