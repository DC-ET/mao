// @vitest-environment jsdom
/**
 * 共享工作区成员抽屉的交互契约：
 * - 权限视角：管理员有搜索框和角色菜单，普通成员只读；
 * - 创建人行只有徽标、没有角色菜单（后端拒绝改创建人）；
 * - 添加成员：已是成员的候选置灰，键盘 ↓ + Enter 可加，不默认高亮首项；
 * - 改角色：乐观更新，失败回滚；把自己降级要先确认；
 * - 搜索竞态：晚返回的旧关键词结果不得覆盖新结果；
 * - 头部：显示工作区自己的名称与头像（成员共用一份），改名 / 换头像事件到达即同步。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus, { ElMessage, ElMessageBox } from 'element-plus'

const mocks = vi.hoisted(() => ({
  api: { get: vi.fn(), post: vi.fn(), patch: vi.fn() },
  auth: { user: { id: 0 } as { id: number } | null },
}))

vi.mock('../../api', () => ({ api: mocks.api }))
vi.mock('../../stores/auth', () => ({ useAuthStore: () => mocks.auth }))

import { resetSharedWorkspaceAvatars } from '../../utils/sharedWorkspaceAvatars'
import { resetSharedWorkspaceNames } from '../../utils/sharedWorkspaceNames'
import { applySharedWorkspaceUpdate } from '../../utils/sharedWorkspaceUpdate'
import SharedWorkspaceMembersDrawer from './SharedWorkspaceMembersDrawer.vue'

const WS_ID = 12
const CREATOR = 3
const OTHER_ADMIN = 5
const MEMBER = 7
const NEWBIE = 99
const DEBOUNCE_MS = 250

const workspace = (role: 'ADMIN' | 'MEMBER') => ({
  id: WS_ID,
  name: 'ET共享',
  avatarUrl: null,
  workspacePath: '/data/shared/12',
  creatorUserId: CREATOR,
  role,
})

const memberRows = [
  { userId: CREATOR, role: 'ADMIN', username: 'yangjiayi', displayName: '杨佳毅', avatarUrl: null },
  { userId: OTHER_ADMIN, role: 'ADMIN', username: 'lisi', displayName: '李四', avatarUrl: null },
  { userId: MEMBER, role: 'MEMBER', username: 'maomao', displayName: '毛毛', avatarUrl: null },
]

const candidateRows = [
  { id: NEWBIE, username: 'newbie', displayName: '新人', avatarUrl: null },
  { id: MEMBER, username: 'maomao', displayName: '毛毛', avatarUrl: null },
]

interface ApiOptions {
  role?: 'ADMIN' | 'MEMBER'
  members?: typeof memberRows
  candidates?: typeof candidateRows
  patchReject?: boolean
}

const clone = <T>(rows: T[]): T[] => rows.map(row => ({ ...row }))

function mockApi(options: ApiOptions = {}) {
  // 每次返回新副本：组件把响应数组直接当成员列表用（添加成员时会 push），
  // 共享同一个数组对象会被上一个用例污染。
  mocks.api.get.mockImplementation(async (url: string) => {
    if (url === '/shared-workspaces') return { data: [workspace(options.role ?? 'ADMIN')] }
    if (url === `/shared-workspaces/${WS_ID}/members`) return { data: clone(options.members ?? memberRows) }
    if (url === '/shared-workspaces/member-candidates') return { data: clone(options.candidates ?? candidateRows) }
    throw new Error(`unexpected GET ${url}`)
  })
  mocks.api.post.mockImplementation(async (_url: string, body: { userId: number; role: string }) => {
    if (options.patchReject) throw new Error('add failed')
    return { data: { userId: body.userId, role: body.role, username: 'newbie', displayName: '新人', avatarUrl: null } }
  })
  mocks.api.patch.mockImplementation(async (url: string, body: { role: string }) => {
    if (options.patchReject) throw new Error('patch failed')
    const userId = Number(url.split('/').pop())
    return { data: { userId, role: body.role, username: 'x', displayName: null, avatarUrl: null } }
  })
}

const q = (selector: string) => document.body.querySelector(selector)
const qa = (selector: string) => Array.from(document.body.querySelectorAll(selector))
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve()
  await nextTick()
  await nextTick()
}

let app: ReturnType<typeof createApp> | null = null
let host: HTMLElement | null = null
let successSpy: ReturnType<typeof vi.spyOn>

async function mount() {
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp({
    render: () => h(SharedWorkspaceMembersDrawer as never, { visible: true, workspaceId: WS_ID } as never),
  })
  app.use(createPinia())
  app.use(ElementPlus)
  app.config.warnHandler = () => {}
  app.mount(host)
  await flush()
}

function unmount() {
  app?.unmount()
  app = null
  host?.remove()
  host = null
  document.body.innerHTML = ''
}

/** 第 n 个成员行（按分组后的渲染顺序）。 */
const item = (index: number) => qa('.sw-item')[index] as HTMLElement

/** 当前打开的角色菜单里的选项：其余行的菜单也在 DOM 里，但处于隐藏状态。 */
function openRoleOptions(): HTMLButtonElement[] {
  const popper = qa('.sw-role-popper').find(el =>
    el.getAttribute('aria-hidden') !== 'true' && (el as HTMLElement).style.display !== 'none')
  return popper ? Array.from(popper.querySelectorAll('.sw-role-opt')) : []
}

/** 点击触发按钮后等菜单打开：EP 的 onOpen 走 setTimeout(0)，只等微任务等不到。 */
async function openRoleMenu() {
  await wait(20)
  await flush()
}

async function typeKeyword(keyword: string) {
  const input = q('.sw-search-input') as HTMLInputElement
  input.value = keyword
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(DEBOUNCE_MS + 80)
  await flush()
  return input
}

describe('SharedWorkspaceMembersDrawer', () => {
  beforeEach(() => {
    mocks.api.get.mockReset()
    mocks.api.post.mockReset()
    mocks.api.patch.mockReset()
    mocks.auth.user = { id: CREATOR }
    successSpy = vi.spyOn(ElMessage, 'success').mockImplementation(() => ({ close: vi.fn() }) as never)
  })

  afterEach(() => {
    unmount()
    // 名称 / 头像是模块级共享表（任务栏、选择器、抽屉共用），用例之间必须清干净
    resetSharedWorkspaceNames()
    resetSharedWorkspaceAvatars()
    vi.restoreAllMocks()
  })

  it('管理员视角：按角色分组，创建人只有徽标，其余行有角色菜单', async () => {
    mockApi({ role: 'ADMIN' })
    await mount()

    expect(qa('.sw-group-head').map(el => el.textContent?.trim())).toEqual(['管理员2', '成员1'])
    expect(q('.sw-subtitle')?.textContent).toBe('3 位成员 · 你是管理员')
    expect(q('.sw-title')?.textContent).toBe('ET共享')
    expect(q('.sw-search-input')).toBeTruthy()

    // 创建人行：徽标 + 角色文字，没有菜单
    expect(item(0).textContent).toContain('杨佳毅')
    expect(item(0).querySelector('.sw-badge')?.textContent).toBe('创建人')
    expect(item(0).querySelector('.sw-role-trigger')).toBeNull()
    expect(item(0).querySelector('.sw-role-text')?.textContent).toBe('管理员')
    expect(item(0).querySelector('.sw-chip-self')?.textContent).toBe('你')

    // 非创建人行：有角色菜单
    expect(item(1).querySelector('.sw-role-trigger')?.textContent).toContain('管理员')
    expect(item(2).querySelector('.sw-role-trigger')?.textContent).toContain('成员')
    expect(item(2).querySelector('.sw-badge')).toBeNull()
  })

  it('头部未自定义：显示工作区原名与默认剪影头像', async () => {
    mockApi({ role: 'ADMIN' })
    await mount()

    expect(q('.sw-title')?.textContent).toBe('ET共享')
    expect(q('.sw-tile .sw-tile-glyph')).toBeTruthy()
    expect(q('.sw-tile img')).toBeNull()
  })

  it('头部显示工作区自己的名称与头像，改名 / 换头像事件到达即同步', async () => {
    mockApi({ role: 'ADMIN' })
    await mount()
    expect(q('.sw-title')?.textContent).toBe('ET共享')

    // 管理员在任务栏改名、换头像：服务端推来事件，抽屉开着也立刻跟着变
    applySharedWorkspaceUpdate({ workspaceId: WS_ID, name: '共享', avatarUrl: 'https://cdn.example.com/logo.png' })
    await flush()
    expect(q('.sw-title')?.textContent).toBe('共享')
    expect(q('.sw-tile img')?.getAttribute('src')).toBe('https://cdn.example.com/logo.png')
    expect(q('.sw-tile .sw-tile-glyph')).toBeNull()

    // 恢复默认头像
    applySharedWorkspaceUpdate({ workspaceId: WS_ID, name: '共享', avatarUrl: null })
    await flush()
    expect(q('.sw-tile img')).toBeNull()
    expect(q('.sw-tile .sw-tile-glyph')).toBeTruthy()
  })

  it('成员视角：只读，没有搜索框和角色菜单', async () => {
    mocks.auth.user = { id: MEMBER }
    mockApi({ role: 'MEMBER' })
    await mount()

    expect(q('.sw-search-input')).toBeNull()
    expect(q('.sw-readonly')?.textContent).toContain('只有管理员')
    expect(qa('.sw-role-trigger')).toHaveLength(0)
    expect(qa('.sw-role-text').map(el => el.textContent)).toEqual(['管理员', '管理员', '成员'])
    expect(item(0).querySelector('.sw-badge')?.textContent).toBe('创建人')
    expect(item(2).querySelector('.sw-chip-self')?.textContent).toBe('你')
    expect(q('.sw-subtitle')?.textContent).toBe('3 位成员 · 你是成员')
  })

  it('添加成员：已是成员的候选置灰，点击后进列表并提示', async () => {
    mockApi({ role: 'ADMIN' })
    await mount()
    await typeKeyword('新')

    expect(mocks.api.get).toHaveBeenCalledWith('/shared-workspaces/member-candidates', { params: { keyword: '新' } })
    const rows = qa('.sw-candidate') as HTMLButtonElement[]
    expect(rows).toHaveLength(2)
    expect(rows[1].disabled).toBe(true)
    expect(rows[1].textContent).toContain('已是成员')

    rows[0].click()
    await flush()

    expect(mocks.api.post).toHaveBeenCalledWith(`/shared-workspaces/${WS_ID}/members`, { userId: NEWBIE, role: 'MEMBER' })
    expect(qa('.sw-item')).toHaveLength(4)
    expect(q('.sw-members')?.textContent).toContain('新人')
    expect(successSpy).toHaveBeenCalledWith('已添加 新人')
    // 添加后清空搜索并收起面板
    expect(q('.sw-panel')).toBeNull()
    expect((q('.sw-search-input') as HTMLInputElement).value).toBe('')
  })

  it('键盘操作：↓ 选中第一个可添加项，Enter 添加；Esc 只收面板', async () => {
    mockApi({ role: 'ADMIN' })
    await mount()
    const input = await typeKeyword('新')

    // 不默认高亮：直接 Enter 不应添加任何人
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    expect(mocks.api.post).not.toHaveBeenCalled()

    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    await flush()
    expect(qa('.sw-candidate')[0].classList.contains('is-active')).toBe(true)

    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    input.dispatchEvent(escape)
    await flush()
    expect(q('.sw-panel')).toBeNull()
    expect(escape.defaultPrevented).toBe(true)

    input.dispatchEvent(new Event('focus', { bubbles: true }))
    await flush()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    await flush()
    expect(mocks.api.post).toHaveBeenCalledWith(`/shared-workspaces/${WS_ID}/members`, { userId: NEWBIE, role: 'MEMBER' })
  })

  it('改角色：菜单带说明，选中后乐观更新并移到管理员分组', async () => {
    mockApi({ role: 'ADMIN' })
    await mount()

    const trigger = item(2).querySelector('.sw-role-trigger') as HTMLButtonElement
    trigger.click()
    await openRoleMenu()
    const opts = openRoleOptions()
    expect(opts).toHaveLength(2)
    // 选项顺序固定为「管理员、成员」：成员行的当前角色是第 2 项
    expect(opts[0].getAttribute('aria-selected')).toBe('false')
    expect(opts[1].getAttribute('aria-selected')).toBe('true')
    expect(opts[0].textContent).toContain('可以修改名称与头像、添加成员、修改成员角色')
    expect(opts[1].textContent).toContain('可以在此工作区协作')

    opts[0].click()
    await flush()

    expect(mocks.api.patch).toHaveBeenCalledWith(`/shared-workspaces/${WS_ID}/members/${MEMBER}`, { role: 'ADMIN' })
    expect(qa('.sw-group-head').map(el => el.textContent?.trim())).toEqual(['管理员3'])
    expect(successSpy).toHaveBeenCalledWith('毛毛 已设为管理员')
  })

  it('改角色失败：回滚到原角色', async () => {
    mockApi({ role: 'ADMIN', patchReject: true })
    await mount()

    const trigger = item(2).querySelector('.sw-role-trigger') as HTMLButtonElement
    trigger.click()
    await openRoleMenu()
    openRoleOptions()[0].click()
    await flush()

    expect(mocks.api.patch).toHaveBeenCalled()
    expect(qa('.sw-group-head').map(el => el.textContent?.trim())).toEqual(['管理员2', '成员1'])
    expect(successSpy).not.toHaveBeenCalled()
  })

  it('把自己降级：先确认，取消则不发请求；确认后界面转为只读', async () => {
    mocks.auth.user = { id: OTHER_ADMIN }
    mockApi({ role: 'ADMIN' })
    const confirmSpy = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue(new Error('cancel'))
    await mount()

    const selfTrigger = item(1).querySelector('.sw-role-trigger') as HTMLButtonElement
    expect(item(1).querySelector('.sw-chip-self')?.textContent).toBe('你')

    selfTrigger.click()
    await openRoleMenu()
    openRoleOptions()[1].click()
    await flush()
    expect(confirmSpy).toHaveBeenCalled()
    expect(mocks.api.patch).not.toHaveBeenCalled()
    expect(q('.sw-search-input')).toBeTruthy()

    confirmSpy.mockResolvedValue({ value: '', action: 'confirm' } as never)
    selfTrigger.click()
    await openRoleMenu()
    openRoleOptions()[1].click()
    await flush()

    expect(mocks.api.patch).toHaveBeenCalledWith(`/shared-workspaces/${WS_ID}/members/${OTHER_ADMIN}`, { role: 'MEMBER' })
    expect(q('.sw-search-input')).toBeNull()
    expect(q('.sw-readonly')).toBeTruthy()
    expect(q('.sw-subtitle')?.textContent).toBe('3 位成员 · 你是成员')
  })

  it('搜索竞态：晚返回的旧关键词结果不覆盖新结果', async () => {
    // 旧关键词的响应一直挂起，直到新关键词的结果已经渲染后再放行
    let resolveStale: (value: unknown) => void = () => {}
    mocks.api.get.mockImplementation((url: string, config?: { params?: { keyword?: string } }) => {
      if (url === '/shared-workspaces') return Promise.resolve({ data: [workspace('ADMIN')] })
      if (url === `/shared-workspaces/${WS_ID}/members`) return Promise.resolve({ data: clone(memberRows) })
      if (url === '/shared-workspaces/member-candidates') {
        if (config?.params?.keyword === 'a') {
          return new Promise(resolve => { resolveStale = resolve })
        }
        return Promise.resolve({ data: [{ id: 2, username: 'ab-user', displayName: 'AB 用户', avatarUrl: null }] })
      }
      throw new Error(`unexpected GET ${url}`)
    })
    await mount()

    await typeKeyword('a')
    expect(mocks.api.get).toHaveBeenCalledWith('/shared-workspaces/member-candidates', { params: { keyword: 'a' } })
    await typeKeyword('ab')
    expect(q('.sw-candidates')?.textContent).toContain('AB 用户')

    resolveStale({ data: [{ id: 1, username: 'a-user', displayName: 'A 用户', avatarUrl: null }] })
    await flush()
    expect(q('.sw-candidates')?.textContent).toContain('AB 用户')
    expect(q('.sw-candidates')?.textContent).not.toContain('A 用户')
  })

  it('加载失败：给出重试入口，重试成功后恢复列表', async () => {
    mocks.api.get.mockRejectedValueOnce(new Error('boom'))
    await mount()
    expect(q('.sw-state')?.textContent).toContain('成员列表加载失败')
    expect(qa('.sw-item')).toHaveLength(0)
    // 还没拿到数据时不知道我是不是管理员：只读提示和角色说明都不该出现
    expect(q('.sw-readonly')).toBeNull()
    expect(q('.sw-foot')).toBeNull()

    mockApi({ role: 'ADMIN' })
    ;(q('.sw-retry') as HTMLButtonElement).click()
    await flush()
    expect(qa('.sw-item')).toHaveLength(3)
    expect(q('.sw-state')).toBeNull()
  })
})
