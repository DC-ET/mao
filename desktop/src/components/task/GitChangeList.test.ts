// 变更清单的两套提交交互分界（0.0.372）：
// - 侧边栏（默认）：工具栏 ✓ 一步提交，点击 emit commit，无提交信息框；
// - 中央 Git 管理器（twoStepCommit）：工具栏 ✓ 让位给提交信息框——
//   多行输入 + ✨ LLM 生成 + 提交按钮；空消息禁用提交；生成中 ✨ 禁用；提交中按钮禁用；
//   没有待提交变更时整个提交框不渲染。
// @vitest-environment jsdom
import { createApp, h, nextTick, reactive } from 'vue'
import { describe, expect, it, vi } from 'vitest'

// element-plus 只桩到本组件用到的三件：ElMessage（toast）、ElTooltip / ElDialog（透传渲染）
vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
  ElTooltip: { name: 'ElTooltip', setup(_props: unknown, { slots }: any) { return () => slots.default?.() ?? null } },
  ElDialog: { name: 'ElDialog', setup() { return () => null } },
}))

import GitChangeList from './GitChangeList.vue'

const files = [
  { path: 'a.txt', changeType: 'MODIFIED', insertions: 3, deletions: 1 },
  { path: 'src/b.ts', changeType: 'CREATED', insertions: 10, deletions: 0 },
]

function mountComponent(props: Record<string, unknown> = {}) {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const state = reactive({ commitMessage: '' })
  const listeners = {
    onCommit: vi.fn(),
    onGenerateCommitMessage: vi.fn(),
    onCommitWithMessage: vi.fn(),
    onStage: vi.fn(),
    onUnstage: vi.fn(),
  }
  const app = createApp({
    setup() {
      return { state, files, listeners }
    },
    render() {
      return h(GitChangeList as any, {
        files,
        ...props,
        commitMessage: state.commitMessage,
        'onUpdate:commit-message': (value: string) => { state.commitMessage = value },
        ...listeners,
      } as any)
    },
  })
  app.mount(host)
  return { host, state, listeners, app }
}

function q(host: HTMLElement, selector: string) {
  return host.querySelector(selector) as HTMLElement | null
}

describe('GitChangeList 提交交互', () => {
  it('侧边栏模式：工具栏 ✓ 一步提交，无提交信息框', async () => {
    const { host, listeners, app } = mountComponent()
    const commitBtn = q(host, '.git-action-btn[aria-label="提交代码"]')
    expect(commitBtn).toBeTruthy()
    expect(q(host, '.git-commit-box')).toBeNull()

    commitBtn!.click()
    await nextTick()
    expect(listeners.onCommit).toHaveBeenCalled()
    app.unmount()
  })

  it('两步模式：工具栏 ✓ 隐藏，提交信息框替代它', async () => {
    const { host, app } = mountComponent({ twoStepCommit: true })
    expect(q(host, '.git-action-btn[aria-label="提交代码"]')).toBeNull()
    expect(q(host, '.git-commit-box')).toBeTruthy()
    expect(q(host, 'textarea.git-commit-input')).toBeTruthy()
    expect(q(host, '.git-commit-generate')).toBeTruthy()
    expect(q(host, '.git-commit-submit')).toBeTruthy()
    app.unmount()
  })

  it('两步模式：空消息禁用提交，输入后启用并带上消息提交', async () => {
    const { host, state, listeners, app } = mountComponent({ twoStepCommit: true })
    const submit = q(host, '.git-commit-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)

    const textarea = q(host, 'textarea.git-commit-input') as HTMLTextAreaElement
    textarea.value = 'wip 随手一改\n\n第二段'
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
    expect(state.commitMessage).toBe('wip 随手一改\n\n第二段')
    expect(submit.disabled).toBe(false)

    submit.click()
    await nextTick()
    expect(listeners.onCommitWithMessage).toHaveBeenCalled()
    app.unmount()
  })

  it('两步模式：点 ✨ 触发生成；生成中 ✨ 禁用', async () => {
    const { host, listeners, app } = mountComponent({ twoStepCommit: true })
    const generate = q(host, '.git-commit-generate') as HTMLButtonElement

    generate.click()
    await nextTick()
    expect(listeners.onGenerateCommitMessage).toHaveBeenCalled()
    expect(generate.disabled).toBe(false)

    const generating = mountComponent({ twoStepCommit: true, generating: true })
    const generatingBtn = q(generating.host, '.git-commit-generate') as HTMLButtonElement
    expect(generatingBtn.disabled).toBe(true)
    generating.app.unmount()
    app.unmount()
  })

  it('两步模式：提交进行中禁用提交按钮', async () => {
    const { host, app } = mountComponent({ twoStepCommit: true, committing: true })
    const submit = q(host, '.git-commit-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    app.unmount()
  })

  it('两步模式：没有待提交变更时整个提交框不渲染', async () => {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const app = createApp({
      render: () => h(GitChangeList as any, { files: [], twoStepCommit: true } as any),
    })
    app.mount(host)
    expect(q(host, '.git-commit-box')).toBeNull()
    expect(host.textContent).toContain('没有待提交的变更')
    app.unmount()
  })
})

// ===== 暂存区两分区（技术方案 2026-12-28 §4.7.1）=====
const stagedFiles = [
  { path: 'staged.txt', changeType: 'MODIFIED', insertions: 1, deletions: 1, staged: true },
]
const unstagedFiles = [
  { path: 'unstaged.txt', changeType: 'MODIFIED', insertions: 2, deletions: 0, staged: false },
]

const sectionTitles = (host: HTMLElement) =>
  [...host.querySelectorAll('.git-section-header .git-section-title')].map((el) =>
    (el.textContent || '').replace(/\s+/g, ' ').trim(),
  )

describe('GitChangeList 暂存区两分区', () => {
  it('暂存区能力可用：暂存的更改在前、更改在后，各自计数', () => {
    const { host, app } = mountComponent({
      files: unstagedFiles,
      stagedFiles,
      stagingSupported: true,
    })
    expect(sectionTitles(host)).toEqual(['暂存的更改 1', '更改 1'])
    app.unmount()
  })

  it('只有暂存区有文件：仍展示该分区标题，不展示空分区的「更改」', () => {
    const { host, app } = mountComponent({
      files: [],
      stagedFiles,
      stagingSupported: true,
      twoStepCommit: true,
    })
    expect(sectionTitles(host)).toEqual(['暂存的更改 1'])
    expect(host.textContent).not.toContain('工作区很干净')
    // 并集非空 → 两步提交框照常出现（旧逻辑只看 files.length 会漏掉）
    expect(q(host, '.git-commit-box')).toBeTruthy()
    app.unmount()
  })

  it('只有未暂存有文件：展示「更改」分区标题', () => {
    const { host, app } = mountComponent({
      files: unstagedFiles,
      stagedFiles: [],
      stagingSupported: true,
    })
    expect(sectionTitles(host)).toEqual(['更改 1'])
    app.unmount()
  })

  it('降级模式（stagingSupported=false）：单列表、无分区标题、无暂存按钮', () => {
    const { host, app } = mountComponent({
      files: unstagedFiles,
      stagedFiles,
      showStageActions: true,
    })
    expect(q(host, '.git-section-header')).toBeNull()
    expect(q(host, '.git-stage-btn')).toBeNull()
    expect(sectionTitles(host)).toEqual([])
    app.unmount()
  })

  it('只读模式（不传 showStageActions）：两分区都在，但没有暂存 / 取消暂存按钮', () => {
    const { host, app } = mountComponent({
      files: unstagedFiles,
      stagedFiles,
      stagingSupported: true,
    })
    expect(sectionTitles(host)).toEqual(['暂存的更改 1', '更改 1'])
    expect(host.querySelectorAll('.git-section-actions').length).toBe(0)
    expect(q(host, '.git-stage-btn')).toBeNull()
    app.unmount()
  })
})

describe('GitChangeList 暂存 / 取消暂存动作', () => {
  const mountCentral = (props: Record<string, unknown> = {}) =>
    mountComponent({
      files: unstagedFiles,
      stagedFiles,
      stagingSupported: true,
      showStageActions: true,
      ...props,
    })

  it('分组头按钮：aria-label / title 一致，点击发出 stage(null) / unstage(null)', async () => {
    const { host, listeners, app } = mountCentral()
    const stageAll = q(host, 'button[aria-label="暂存全部更改"]') as HTMLButtonElement
    const unstageAll = q(host, 'button[aria-label="取消暂存全部更改"]') as HTMLButtonElement
    expect(stageAll.title).toBe('暂存全部更改')
    expect(unstageAll.title).toBe('取消暂存全部更改')

    stageAll.click()
    await nextTick()
    expect(listeners.onStage).toHaveBeenCalledWith(null)

    unstageAll.click()
    await nextTick()
    expect(listeners.onUnstage).toHaveBeenCalledWith(null)
    app.unmount()
  })

  it('文件行与目录行内按钮：文件发单路径，目录发子树全部文件路径', async () => {
    const { host, listeners, app } = mountCentral({
      files: [
        { path: 'dir/a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: false },
        { path: 'dir/b.txt', changeType: 'CREATED', insertions: 2, deletions: 0, staged: false },
        { path: 'root.txt', changeType: 'MODIFIED', insertions: 0, deletions: 1, staged: false },
      ],
    })
    const rowStage = q(host, 'button[aria-label="暂存 root.txt"]') as HTMLButtonElement
    expect(rowStage).toBeTruthy()
    expect(rowStage.title).toBe('暂存 root.txt')
    rowStage.click()
    await nextTick()
    expect(listeners.onStage).toHaveBeenCalledWith(['root.txt'])

    const rowUnstage = q(host, 'button[aria-label="取消暂存 staged.txt"]') as HTMLButtonElement
    expect(rowUnstage).toBeTruthy()
    rowUnstage.click()
    await nextTick()
    expect(listeners.onUnstage).toHaveBeenCalledWith(['staged.txt'])

    // 目录行也有行内暂存按钮：点击发出子树全部文件路径
    const dirRow = host.querySelector('.git-node-row.is-dir') as HTMLElement
    const dirStage = dirRow.querySelector('.git-stage-btn') as HTMLButtonElement
    expect(dirStage).toBeTruthy()
    expect(dirStage.getAttribute('aria-label')).toBe('暂存目录 dir')
    expect(dirStage.title).toBe('暂存目录 dir')
    dirStage.click()
    await nextTick()
    expect(listeners.onStage).toHaveBeenLastCalledWith(['dir/a.txt', 'dir/b.txt'])
    app.unmount()
  })

  it('暂存区目录行内按钮：取消暂存发出目录下全部文件路径', async () => {
    const { host, listeners, app } = mountCentral({
      files: [],
      stagedFiles: [
        { path: 'sdir/a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0, staged: true },
        { path: 'sdir/b.txt', changeType: 'MODIFIED', insertions: 2, deletions: 1, staged: true },
      ],
    })
    const dirUnstage = q(host, 'button[aria-label="取消暂存目录 sdir"]') as HTMLButtonElement
    expect(dirUnstage).toBeTruthy()
    expect(dirUnstage.title).toBe('取消暂存目录 sdir')
    dirUnstage.click()
    await nextTick()
    expect(listeners.onUnstage).toHaveBeenCalledWith(['sdir/a.txt', 'sdir/b.txt'])
    app.unmount()
  })

  it('操作进行中：暂存 / 取消暂存按钮禁用并旋转，title 写禁用原因', () => {
    const { host, app } = mountCentral({ operation: 'stage' })
    const stageAll = q(host, 'button[aria-label="暂存全部更改"]') as HTMLButtonElement
    const unstageAll = q(host, 'button[aria-label="取消暂存全部更改"]') as HTMLButtonElement
    expect(stageAll.disabled).toBe(true)
    expect(unstageAll.disabled).toBe(true)
    expect(stageAll.title).toBe('Git 操作进行中')
    expect(stageAll.querySelector('.spinning')).toBeTruthy()
    expect(unstageAll.querySelector('.spinning')).toBeNull()

    const rowStage = q(host, 'button[aria-label="暂存 unstaged.txt"]') as HTMLButtonElement
    expect(rowStage.disabled).toBe(true)
    expect(rowStage.title).toBe('Git 操作进行中')
    app.unmount()
  })

  it('提交中：暂存按钮同样禁用', () => {
    const { host, app } = mountCentral({ committing: true })
    const stageAll = q(host, 'button[aria-label="暂存全部更改"]') as HTMLButtonElement
    expect(stageAll.disabled).toBe(true)
    expect(stageAll.title).toBe('提交进行中')
    app.unmount()
  })
})

describe('GitChangeList 工具栏与提交区按两区并集判定', () => {
  it('侧边栏（一步提交）：只有暂存区文件时 ✓ 仍可点', () => {
    const { host, app } = mountComponent({
      files: [],
      stagedFiles,
      stagingSupported: true,
    })
    const commitBtn = q(host, '.git-action-btn[aria-label="提交代码"]') as HTMLButtonElement
    expect(commitBtn).toBeTruthy()
    expect(commitBtn.disabled).toBe(false)
    app.unmount()
  })

  it('两区都空：✓ 禁用，提示没有待提交的变更', () => {
    const { host, app } = mountComponent({
      files: [],
      stagedFiles: [],
      stagingSupported: true,
    })
    const commitBtn = q(host, '.git-action-btn[aria-label="提交代码"]') as HTMLButtonElement
    expect(commitBtn.disabled).toBe(true)
    expect(host.textContent).toContain('没有待提交的变更')
    app.unmount()
  })

  it('两步提交：只有暂存区文件且已填消息时提交按钮可点', async () => {
    const { host, state, app } = mountComponent({
      files: [],
      stagedFiles,
      stagingSupported: true,
      twoStepCommit: true,
    })
    expect((q(host, '.git-commit-submit') as HTMLButtonElement).disabled).toBe(true)
    state.commitMessage = 'feat: 只提交暂存区'
    await nextTick()
    const submit = q(host, '.git-commit-submit') as HTMLButtonElement
    expect(submit.disabled).toBe(false)
    app.unmount()
  })
})
