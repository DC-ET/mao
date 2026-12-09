// 代码审查验证用例（docs/code-review 报告配套）：
// 每个 it 对应报告中的一个 bug，断言「设计契约要求的行为」——当前失败即证明 bug 存在；
// 后续 worker 修复后应全部转绿，届时可转正为回归用例。
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'

const SRC = join(process.cwd(), 'src')

function readSrc(rel: string): string {
  return readFileSync(join(SRC, rel), 'utf8')
}

/** 提取源码中 `function <name>` 的函数体（与 center-tab-efficiency.test.ts 同手法） */
function functionBody(src: string, fn: string): string {
  const at = src.indexOf(`function ${fn}`)
  if (at === -1) return ''
  let depth = 0
  let started = false
  for (let i = at; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') { depth++; started = true }
    else if (ch === '}') {
      depth--
      if (started && depth === 0) return src.slice(at, i + 1)
    }
  }
  return src.slice(at)
}

/** 递归收集 src 下所有源码文件路径 */
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|vue)$/.test(name)) out.push(p)
  }
  return out
}

vi.mock('../stores/session', () => ({
  useSessionStore: () => ({
    setViewingSideTask: vi.fn(),
    markSideTaskRead: vi.fn(async () => undefined),
    getSessionEntity: vi.fn(() => null),
    activeSession: null,
    fileQuoteRevision: vi.fn(() => 0),
  }),
}))

const store = new Map<string, string>()
vi.stubGlobal('localStorage', {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
  clear: () => store.clear(),
})

const { setTabSending, useCenterTabs } = await import('../composables/useCenterTabs')
const { openSideTaskTabFor, removeSessionTabsFor } = await import('../composables/useCenterTabs')

const SESSION_ID = '42'

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  removeSessionTabsFor(SESSION_ID)
  setTabSending('chat', false)
})

describe('代码审查验证：BUG-2 D19 流式禁移未覆盖边路 / 子代理 Tab', () => {
  it('SideChatPanel 与 SubagentChatPanel 必须把自身 sending 登记进 setTabSending（D19：chat/side_task/subagent 均适用）', () => {
    const sideSrc = readSrc('components/chat/SideChatPanel.vue')
    const subSrc = readSrc('components/chat/SubagentChatPanel.vue')
    // 两个面板都有实例级 sending（D19 要保护的状态），但源码中没有任何 setTabSending 调用
    expect(sideSrc).toContain('setTabSending')
    expect(subSrc).toContain('setTabSending')
  })

  it('D19 契约（回归）：边路 Tab（side:7）登记 sending 后 moveTabToPane 拒绝，注销后放行', () => {
    const tabs = useCenterTabs(ref<string | null>(SESSION_ID))
    openSideTaskTabFor(SESSION_ID, 7, '边路任务')
    tabs.openFileTab('/ws/a.ts', 'a.ts')
    tabs.splitPane('chat', 'right')
    // 模拟边路面板流式中：面板经 setTabSending(props.tabId, true) 登记自身状态
    setTabSending('side:7', true)
    // D19 契约：流式中的 Tab 禁止跨 Pane 移动（remount 会丢实例级 sending/startedAt）
    expect(tabs.moveTabToPane({ tabId: 'side:7', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(false)
    // 面板退出流式（或卸载兜底清除）后恢复放行
    setTabSending('side:7', false)
    expect(tabs.moveTabToPane({ tabId: 'side:7', fromPaneId: 'main', toPaneId: 'secondary' })).toBe(true)
  })
})

describe('代码审查验证：BUG-3 跨 Pane 页签级 drop 丢失 before/after 锚点', () => {
  it('onTabDragover 为跨 Pane 拖拽显示中点指示线，onTabDrop 的跨 Pane 分支必须携带 targetTabId/place', () => {
    const src = readSrc('components/center/CenterTabBar.vue')
    const dragoverBody = functionBody(src, 'onTabDragover')
    const dropBody = functionBody(src, 'onTabDrop')
    // dragover 不区分 sourcePaneId：跨 Pane 拖到页签上同样显示 before/after 插入指示线
    expect(dragoverBody).not.toContain('sourcePaneId')
    expect(dragoverBody).toContain('reorderHint.value = { tabId: tab.id, place }')
    // drop 跨 Pane 分支应把指示线位置作为锚点传给 moveTabToPane（设计 §6.3 落点 1）
    expect(dropBody).toContain('targetTabId')
  })
})

describe('代码审查验证：BUG-4 分屏布局偏好持久化未接线（D14）', () => {
  it('persistCenterSplitLayout / readCenterSplitLayout 在 src 中除自身外必须有调用方', () => {
    const files = walk(SRC).filter(f =>
      !f.endsWith('center-split-layout.ts')
      && !f.endsWith('.test.ts')
      && !f.includes('code-review-verify'))
    const callers = files.filter(f => {
      const s = readFileSync(f, 'utf8')
      return s.includes('persistCenterSplitLayout') || s.includes('readCenterSplitLayout')
    })
    expect(callers.length).toBeGreaterThan(0)
  })
})

describe('代码审查验证：BUG-5 窄窗自动收敛未保留焦点 Pane（§9.2）', () => {
  it('窄窗收敛必须 collapseToPane(activePaneId)：保留焦点 Pane 及其激活 Tab', () => {
    const src = readSrc('views/task/TaskView.vue')
    expect(src).toMatch(/collapseToPane\(activePaneId\.value\)/)
  })
})
