// CreateMergeRequestDialog 单测（技术方案 2026-12-26 §4.5）：
// 纯 props 驱动的展示逻辑 + 打开 / 复制动作的 mock 断言。ElDialog 桩渲染默认与 footer 插槽。
// @vitest-environment jsdom
import { createApp, h, nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  openExternalUrl: vi.fn(),
  copyText: vi.fn(),
  messageSuccess: vi.fn(),
  messageWarning: vi.fn(),
  messageError: vi.fn(),
  overrides: {} as Record<string, unknown>,
  saved: [] as Array<{ host: string; override: unknown }>,
  cleared: [] as string[],
}))

vi.mock('element-plus', () => ({
  ElMessage: {
    success: mocks.messageSuccess,
    error: mocks.messageError,
    info: vi.fn(),
    warning: mocks.messageWarning,
  },
  ElTooltip: {
    name: 'ElTooltip',
    setup(_props: unknown, { slots }: any) { return () => slots.default?.() ?? null },
  },
  // 桩渲染默认插槽 + footer 插槽：footer 里的按钮文案与禁用态是断言对象
  ElDialog: {
    name: 'ElDialog',
    props: ['modelValue', 'title'],
    setup(_props: unknown, { slots }: any) {
      return () => h('div', { class: 'el-dialog-stub' }, [slots.default?.(), slots.footer?.()])
    },
  },
  ElButton: {
    name: 'ElButton',
    props: ['disabled', 'type', 'size'],
    setup(props: any, { slots }: any) {
      return () => h('button', { disabled: !!props.disabled, class: 'el-button-stub' }, slots.default?.())
    },
  },
}))

vi.mock('../../utils/capacitor', () => ({ openExternalUrl: mocks.openExternalUrl }))
vi.mock('../../utils/clipboard', () => ({ copyText: mocks.copyText }))
vi.mock('../../utils/mergeRequestUrl', async () => {
  const actual = await vi.importActual<typeof import('../../utils/mergeRequestUrl')>('../../utils/mergeRequestUrl')
  return {
    ...actual,
    loadMergeRequestOverrides: vi.fn(() => mocks.overrides),
    saveMergeRequestOverride: vi.fn((host: string, override: unknown) => { mocks.saved.push({ host, override }) }),
    clearMergeRequestOverride: vi.fn((host: string) => { mocks.cleared.push(host) }),
  }
})

import CreateMergeRequestDialog from './CreateMergeRequestDialog.vue'
import type { GitBranchInfo, GitRemoteInfo } from '../../types/git'

const remotes: GitRemoteInfo[] = [{ name: 'origin', fetchUrl: 'git@github.com:org/repo.git', pushUrl: '' }]

const branches: GitBranchInfo[] = [
  { name: 'main', isCurrent: false, isRemote: false },
  { name: 'origin/main', isCurrent: false, isRemote: true },
  { name: 'origin/feature/login', isCurrent: false, isRemote: true },
]

const baseProps = {
  visible: true,
  currentBranch: 'feature/login',
  upstream: 'origin/feature/login',
  aheadCount: 0,
  pushDisabledReason: '',
  branches,
  branchesLoading: false,
  branchesError: '',
  remotes,
  remotesLoading: false,
  remotesError: '',
}

async function mountDialog(props: Record<string, unknown> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const app = createApp({
    render: () => h(CreateMergeRequestDialog as any, { ...baseProps, ...props }),
  })
  app.mount(host)
  await nextTick()
  return { host, unmount: () => app.unmount() }
}

const text = (host: HTMLElement) => host.querySelector('.el-dialog-stub')?.textContent ?? ''

beforeEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
  mocks.overrides = {}
  mocks.saved = []
  mocks.cleared = []
  mocks.openExternalUrl.mockResolvedValue(true)
  mocks.copyText.mockResolvedValue(true)
})

describe('CreateMergeRequestDialog', () => {
  it('GitHub 远端自动识别：显示源 / 目标与预览地址', async () => {
    const { host, unmount } = await mountDialog()
    expect(text(host)).toContain('feature/login')
    expect(text(host)).toContain('main')
    const input = host.querySelector<HTMLInputElement>('.mr-url-input')
    expect(input?.value).toBe('https://github.com/org/repo/compare/main...feature%2Flogin?expand=1')
    // 地址可用时主按钮可点
    const openBtn = [...host.querySelectorAll<HTMLButtonElement>('.el-button-stub')].find((b) => b.textContent?.includes('在浏览器中打开'))
    expect(openBtn?.disabled).toBe(false)
    unmount()
  })

  it('本地名与远端名不同时展示「本地：xxx」', async () => {
    const { host, unmount } = await mountDialog({ upstream: 'origin/deploy-branch', currentBranch: 'deploy' })
    expect(text(host)).toContain('deploy-branch')
    expect(text(host)).toContain('本地：deploy')
    unmount()
  })

  it('ahead > 0 时显示未推送提示与「先推送」，推送进行中禁用', async () => {
    const { host, unmount } = await mountDialog({ aheadCount: 3 })
    expect(text(host)).toContain('3 个提交尚未推送')
    expect(text(host)).toContain('先推送')
    unmount()

    const { host: host2, unmount: unmount2 } = await mountDialog({ aheadCount: 3, pushDisabledReason: 'Git 操作进行中' })
    const pushBtn = host2.querySelector<HTMLButtonElement>('.mr-push-btn')
    expect(pushBtn?.disabled).toBe(true)
    unmount2()
  })

  it('默认目标分支命中主干候选；源分支自己不当目标', async () => {
    const { host, unmount } = await mountDialog()
    const select = host.querySelector<HTMLSelectElement>('.mr-target-select')
    expect(select?.value).toBe('main')
    unmount()

    // 当前分支就是 main：目标留空
    const { host: host2, unmount: unmount2 } = await mountDialog({ upstream: 'origin/main', currentBranch: 'main' })
    const select2 = host2.querySelector<HTMLSelectElement>('.mr-target-select')
    expect(select2?.value).toBe('')
    unmount2()
  })

  it('未识别主机时显示平台设置，指定 GitLab 后可构造地址', async () => {
    const corpRemotes: GitRemoteInfo[] = [{ name: 'origin', fetchUrl: 'https://***@git.corp.local/team/repo.git', pushUrl: '' }]
    const { host, unmount } = await mountDialog({ remotes: corpRemotes })
    expect(text(host)).toContain('未识别该托管平台')
    // 选 GitLab 单选
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    const gitlabRadio = radios.find((r) => r.parentElement?.textContent?.includes('GitLab'))
    expect(gitlabRadio).toBeTruthy()
    gitlabRadio!.checked = true
    gitlabRadio!.dispatchEvent(new Event('change'))
    await nextTick()
    const input = host.querySelector<HTMLInputElement>('.mr-url-input')
    expect(input?.value).toContain('https://git.corp.local/team/repo/-/merge_requests/new?')
    unmount()
  })

  it('远端读取中 / 失败时不下「没有远端」的结论', async () => {
    const { host, unmount } = await mountDialog({ remotesLoading: true })
    expect(text(host)).toContain('读取远端列表中')
    unmount()

    const { host: host2, unmount: unmount2 } = await mountDialog({ remotesError: '网络错误' })
    expect(text(host2)).toContain('网络错误')
    expect(text(host2)).toContain('重试')
    expect(text(host2)).not.toContain('当前仓库没有可识别的远端地址')
    unmount2()
  })

  it('本地路径远端：只提示不可识别并保留复制分支名', async () => {
    const localRemotes: GitRemoteInfo[] = [{ name: 'origin', fetchUrl: '/srv/git/repo.git', pushUrl: '' }]
    const { host, unmount } = await mountDialog({ remotes: localRemotes })
    expect(text(host)).toContain('当前仓库没有可识别的远端地址')
    expect(text(host)).toContain('复制分支名')
    unmount()
  })

  it('目标为空 / 与源相同时主按钮禁用并说明原因', async () => {
    // 没有目标候选（远端只有 origin/main 且源是 main）
    const { host, unmount } = await mountDialog({ upstream: 'origin/main', currentBranch: 'main' })
    const openBtn = [...host.querySelectorAll<HTMLButtonElement>('.el-button-stub')].find((b) => b.textContent?.includes('在浏览器中打开'))
    expect(openBtn?.disabled).toBe(true)
    expect(text(host)).toContain('请先选择目标分支')
    unmount()
  })

  it('点击复制分支名：成功 toast；失败 toast 错误', async () => {
    const { host, unmount } = await mountDialog()
    const copyBtn = host.querySelector<HTMLButtonElement>('.mr-copy-btn')
    copyBtn!.click()
    await nextTick()
    await Promise.resolve()
    expect(mocks.copyText).toHaveBeenCalledWith('feature/login')
    expect(mocks.messageSuccess).toHaveBeenCalledWith('分支名已复制')
    unmount()

    mocks.copyText.mockResolvedValue(false)
    const { host: host2, unmount: unmount2 } = await mountDialog()
    host2.querySelector<HTMLButtonElement>('.mr-copy-btn')!.click()
    await nextTick()
    await Promise.resolve()
    expect(mocks.messageError).toHaveBeenCalledWith('复制失败，请手动选择复制')
    unmount2()
  })

  it('点击打开：openExternalUrl 收到预览地址；被拦截时警告并全选地址', async () => {
    const { host, unmount } = await mountDialog()
    const input = host.querySelector<HTMLInputElement>('.mr-url-input')
    const selectSpy = vi.spyOn(input!, 'select')
    const openBtn = [...host.querySelectorAll<HTMLButtonElement>('.el-button-stub')].find((b) => b.textContent?.includes('在浏览器中打开'))
    openBtn!.click()
    await Promise.resolve()
    expect(mocks.openExternalUrl).toHaveBeenCalledWith('https://github.com/org/repo/compare/main...feature%2Flogin?expand=1')
    expect(mocks.messageWarning).not.toHaveBeenCalled()
    unmount()

    mocks.openExternalUrl.mockResolvedValue(false)
    const { host: host2, unmount: unmount2 } = await mountDialog()
    const input2 = host2.querySelector<HTMLInputElement>('.mr-url-input')
    const selectSpy2 = vi.spyOn(input2!, 'select')
    ;[...host2.querySelectorAll<HTMLButtonElement>('.el-button-stub')]
      .find((b) => b.textContent?.includes('在浏览器中打开'))!.click()
    await Promise.resolve()
    expect(mocks.messageWarning).toHaveBeenCalledWith('无法自动打开浏览器，请复制地址后手动打开')
    expect(selectSpy2).toHaveBeenCalled()
    unmount2()
    void selectSpy
  })

  it('openExternalUrl 抛错同样按失败处理，不抛未处理异常', async () => {
    mocks.openExternalUrl.mockRejectedValue(new Error('Unsupported external URL protocol'))
    const { host, unmount } = await mountDialog()
    ;[...host.querySelectorAll<HTMLButtonElement>('.el-button-stub')]
      .find((b) => b.textContent?.includes('在浏览器中打开'))!.click()
    await Promise.resolve()
    expect(mocks.messageWarning).toHaveBeenCalledWith('无法自动打开浏览器，请复制地址后手动打开')
    unmount()
  })

  it('已记住的覆盖表生效并显示清除入口', async () => {
    mocks.overrides = { 'git.corp.local': { kind: 'gitlab' } }
    const corpRemotes: GitRemoteInfo[] = [{ name: 'origin', fetchUrl: 'https://***@git.corp.local/team/repo.git', pushUrl: '' }]
    const { host, unmount } = await mountDialog({ remotes: corpRemotes })
    expect(text(host)).toContain('已按本机设置识别为 GitLab')
    const input = host.querySelector<HTMLInputElement>('.mr-url-input')
    expect(input?.value).toContain('/-/merge_requests/new?')
    unmount()
  })

  it('手动输入非法分支名时主按钮禁用', async () => {
    const { host, unmount } = await mountDialog()
    // 切手动输入
    ;[...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('手动输入'))!.click()
    await nextTick()
    const input = host.querySelector<HTMLInputElement>('.mr-target-input')
    input!.value = 'bad name'
    input!.dispatchEvent(new Event('input'))
    await nextTick()
    const openBtn = [...host.querySelectorAll<HTMLButtonElement>('.el-button-stub')].find((b) => b.textContent?.includes('在浏览器中打开'))
    expect(openBtn?.disabled).toBe(true)
    unmount()
  })

  it('已识别主机上源分支名 URL 不安全时给「分支名」原因，不误报未识别平台', async () => {
    // github.com 已内置识别；源分支含空格过不了 URL 安全口径
    const { host, unmount } = await mountDialog({ upstream: 'origin/bad name' })
    expect(text(host)).toContain('bad name')
    expect(text(host)).toContain('源分支名含空白或非法字符')
    expect(text(host)).not.toContain('未识别该托管平台')
    unmount()
  })

  it('取消勾选「记住此主机的设置」撤销本会话写入的覆盖', async () => {
    const corpRemotes: GitRemoteInfo[] = [{ name: 'origin', fetchUrl: 'https://***@git.corp.local/team/repo.git', pushUrl: '' }]
    const { host, unmount } = await mountDialog({ remotes: corpRemotes })
    // 选 GitLab：写入覆盖表
    const radios = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
    radios.find((r) => r.parentElement?.textContent?.includes('GitLab'))!.checked = true
    radios.find((r) => r.parentElement?.textContent?.includes('GitLab'))!.dispatchEvent(new Event('change'))
    await nextTick()
    expect(mocks.saved).toHaveLength(1)
    // 取消勾选：本会话写入的覆盖被清除
    const remember = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!
    remember.checked = false
    remember.dispatchEvent(new Event('change'))
    await nextTick()
    expect(mocks.cleared).toContain('git.corp.local')
    unmount()
  })
})
