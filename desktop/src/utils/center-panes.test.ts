// center-pane 归属持久化（center-pane-persistence §2）的读写 / 过滤 / 清理用例。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
  // clearAll 系清理按 length + key(i) 遍历，stub 必须实现（node 环境无原生 localStorage）
  get length() { return store.size },
  key: (i: number) => [...store.keys()][i] ?? null,
})

const {
  getPersistedCenterPanes,
  persistCenterPanes,
  clearPersistedCenterPanes,
  clearAllPersistedCenterPanes,
  isRestorablePaneTabId,
} = await import('./center-panes')

const KEY = 'mao:center-panes:100'

function basePayload() {
  return {
    panes: [
      { id: 'main', tabIds: ['side:12'], activeTabId: 'side:12' },
      { id: 'secondary', tabIds: ['side:34'], activeTabId: 'side:34' },
    ] as Array<{ id: 'main' | 'secondary'; tabIds: string[]; activeTabId: string }>,
    chatPaneId: 'main' as const,
    activePaneId: 'secondary' as const,
  }
}

beforeEach(() => {
  localStorage.clear()
})

describe('isRestorablePaneTabId', () => {
  it('可还原类型：chat / trace / side / subagent 通过，文件类全部拒绝', () => {
    for (const id of ['chat', 'trace', 'trace:7', 'side:12', 'subagent:34']) {
      expect(isRestorablePaneTabId(id)).toBe(true)
    }
    for (const id of [
      'file:/w/a.ts', 'file:w:a.ts', 'diff:/w/a.ts', 'git-diff:/w/a.ts',
      'git-commit-diff:abc:/w/a.ts', 'git-branch-diff:main->dev:/w/a.ts',
      'file-manager', 'git', 'browser-live', 'workspace', 'fm:/w', 'delivery:key',
      'side:-1000', '',
    ]) {
      expect(isRestorablePaneTabId(id), id).toBe(false)
    }
  })
})

describe('persistCenterPanes', () => {
  it('双 Pane 正常写入并回读一致', () => {
    persistCenterPanes('100', basePayload())
    const parsed = getPersistedCenterPanes('100')
    expect(parsed).toMatchObject({
      v: 1,
      chatPaneId: 'main',
      activePaneId: 'secondary',
    })
    expect(parsed?.panes).toHaveLength(2)
    expect(parsed?.panes[0]).toMatchObject({ id: 'main', tabIds: ['side:12'], activeTabId: 'side:12' })
  })

  it('secondary 无 Tab 且不拥有 chat → 删 key（单屏不留脏数据）', () => {
    persistCenterPanes('100', basePayload())
    persistCenterPanes('100', {
      panes: [
        { id: 'main', tabIds: ['side:12'], activeTabId: 'chat' },
        { id: 'secondary', tabIds: [], activeTabId: 'chat' },
      ],
      chatPaneId: 'main',
      activePaneId: 'main',
    })
    expect(store.has(KEY)).toBe(false)
  })

  it('secondary 无 Tab 但拥有 chat（[side | chat] 分屏）→ 合法双屏，保留', () => {
    persistCenterPanes('100', {
      panes: [
        { id: 'main', tabIds: ['side:12'], activeTabId: 'side:12' },
        { id: 'secondary', tabIds: [], activeTabId: 'chat' },
      ],
      chatPaneId: 'secondary',
      activePaneId: 'secondary',
    })
    expect(getPersistedCenterPanes('100')).not.toBeNull()
    expect(getPersistedCenterPanes('100')?.chatPaneId).toBe('secondary')
  })

  it('占位会话 __new_task__ 不写', () => {
    persistCenterPanes('__new_task__', basePayload())
    expect(store.size).toBe(0)
  })

  it('空会话 id 不写', () => {
    persistCenterPanes('', basePayload())
    expect(store.size).toBe(0)
  })
})

describe('getPersistedCenterPanes 校验', () => {
  it('坏 JSON 回退 null', () => {
    store.set(KEY, '{not json')
    expect(getPersistedCenterPanes('100')).toBeNull()
  })

  it('版本不符回退 null', () => {
    persistCenterPanes('100', basePayload())
    const raw = JSON.parse(store.get(KEY)!)
    raw.v = 2
    store.set(KEY, JSON.stringify(raw))
    expect(getPersistedCenterPanes('100')).toBeNull()
  })

  it('单 Pane 记录回退 null（不存在合法单屏记录）', () => {
    persistCenterPanes('100', basePayload())
    const raw = JSON.parse(store.get(KEY)!)
    raw.panes = raw.panes.slice(0, 1)
    store.set(KEY, JSON.stringify(raw))
    expect(getPersistedCenterPanes('100')).toBeNull()
  })

  it('pane id 重复回退 null', () => {
    persistCenterPanes('100', basePayload())
    const raw = JSON.parse(store.get(KEY)!)
    raw.panes[1].id = 'main'
    store.set(KEY, JSON.stringify(raw))
    expect(getPersistedCenterPanes('100')).toBeNull()
  })

  it('chatPaneId / activePaneId 悬空回退 null', () => {
    persistCenterPanes('100', basePayload())
    const raw = JSON.parse(store.get(KEY)!)
    raw.activePaneId = 'tertiary'
    store.set(KEY, JSON.stringify(raw))
    expect(getPersistedCenterPanes('100')).toBeNull()
  })

  it('tabIds 里的 chat（旧版脏数据）读取时剔除，其余保留', () => {
    store.set(KEY, JSON.stringify({
      v: 1,
      panes: [
        { id: 'main', tabIds: ['chat', 'side:12'], activeTabId: 'chat' },
        { id: 'secondary', tabIds: ['side:34'], activeTabId: 'side:34' },
      ],
      chatPaneId: 'main',
      activePaneId: 'secondary',
      ts: 0,
    }))
    const parsed = getPersistedCenterPanes('100')
    expect(parsed?.panes[0].tabIds).toEqual(['side:12'])
  })

  it('空会话 id 回退 null', () => {
    expect(getPersistedCenterPanes('')).toBeNull()
  })
})

describe('清理链', () => {
  it('clearPersistedCenterPanes 删除指定会话记录', () => {
    persistCenterPanes('100', basePayload())
    persistCenterPanes('200', basePayload())
    clearPersistedCenterPanes('100')
    expect(store.has(KEY)).toBe(false)
    expect(getPersistedCenterPanes('200')).not.toBeNull()
  })

  it('clearAllPersistedCenterPanes 清全部（登出换号）', () => {
    persistCenterPanes('100', basePayload())
    persistCenterPanes('200', basePayload())
    store.set('mao:center-active-tab:100', '{"type":"side_task","sideSessionId":1}')
    clearAllPersistedCenterPanes()
    expect([...store.keys()].filter(k => k.startsWith('mao:center-panes:'))).toEqual([])
    // 不误伤其他前缀
    expect(store.has('mao:center-active-tab:100')).toBe(true)
  })

  it('clearPersistedCenterPanes 空会话 id 安全', () => {
    expect(() => clearPersistedCenterPanes('')).not.toThrow()
  })
})
