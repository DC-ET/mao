// Node 环境的 Vue 插件只给 SFC 生成 ssrRender。这里用 compiler-dom 补一份客户端
// render，再用无 DOM 渲染器点按钮、读文本。
// 覆盖：摘要懒加载的迟到响应不得跨会话回填；记忆条数相同的会话切换仍要重拉 snippet；
// 上下文入口从检查器页签改为任务信息区的徽标 + 详情抽屉（抽屉随之懒加载、切会话自动收起）；
// 运行轨迹入口改为点任务状态徽标（不再有独立「轨迹」按钮；主会话 / 边路 / 子代理视图均可点，
// 各自打开对应会话的轨迹）；头部会话 ID 行（0.0.346）展示 + 点击复制 + 无会话不渲染。
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import * as Vue from 'vue'
import { computed, h, nextTick, reactive, ref, defineComponent, createRenderer } from 'vue'
import { parse, compileScript } from '@vue/compiler-sfc'
import { compile } from '@vue/compiler-dom'

vi.mock('vue', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    useSSRContext: () => ({ modules: new Set(), scopeId: null, styles: '' }),
  }
})

interface Deferred { promise: Promise<unknown>; resolve: (v: unknown) => void }
function deferred(): Deferred {
  let resolve!: (v: unknown) => void
  const promise = new Promise((res) => { resolve = res })
  return { promise, resolve }
}
const summaryDeferreds = new Map<string, Deferred>()
const summaryCallSids: string[] = []
const memoryDeferreds: Deferred[] = []
const memoryCallCount = { value: 0 }
const scheduledTasksMock = ref<Array<Record<string, unknown>>>([])
const signalWatchersMock = ref<Array<Record<string, unknown>>>([])

vi.mock('../../api', () => ({
  getSessionCompaction: async (sid: number | string) => {
    summaryCallSids.push(String(sid))
    const d = deferred()
    summaryDeferreds.set(String(sid), d)
    return d.promise
  },
  listMemories: async () => {
    memoryCallCount.value++
    const d = deferred()
    memoryDeferreds.push(d)
    return d.promise
  },
  setSessionMemoryInjectionDisabled: async () => undefined,
  listScheduledTasks: async () => scheduledTasksMock.value,
  listSignalWatchers: async () => signalWatchersMock.value,
}))

vi.mock('../../stores/session', () => {
  const sessions = reactive<Array<Record<string, unknown>>>([])
  return {
    useSessionStore: () => ({
      getSessionDispatch: vi.fn(),
      sessions,
      updateSession: vi.fn((id: string, patch: Record<string, unknown>) => {
        const found = sessions.find(s => String(s.id) === id)
        if (found) Object.assign(found, patch)
      }),
      isSessionCompacting: vi.fn(() => false),
      myDevices: { localDevices: [], onlineClients: [] },
      selectedLocalDevice: vi.fn(() => null),
      getSessionEntity: vi.fn(() => undefined),
      activeSession: null,
    }),
  }
})

vi.mock('../../composables/useStreamWS', () => ({
  useStreamWS: () => ({ compactNow: vi.fn(async () => true) }),
}))
vi.mock('../../utils/clipboard', () => ({ copyText: vi.fn(async () => true) }))
vi.mock('../../composables/useGitStatus', () => ({
  useGitStatus: () => ({
    loading: ref(false), error: ref(null), status: ref(null), files: ref([]),
    refresh: vi.fn(), refreshRemote: vi.fn(),
  }),
}))
vi.mock('../../composables/useGitRepos', () => ({
  useGitRepos: () => ({
    repos: ref([]), multiRepoMode: ref(false), changedRepos: ref([]), unavailableRepos: ref([]),
    selectedRepoPath: ref(null), selectedRepo: ref(null), loading: ref(false), error: ref(null),
    refresh: vi.fn(), selectRepo: vi.fn(),
  }),
}))
vi.mock('vue-router', () => ({ useRouter: () => ({ push: vi.fn() }) }))

vi.mock('element-plus', () => ({
  ElMessage: { error: vi.fn(), info: vi.fn(), success: vi.fn(), warning: vi.fn() },
  ElTooltip: defineComponent({ render() { return h('div', this.$slots.default?.() ?? []) } }),
}))

// 环境变量抽屉替身：真实抽屉把内容挂到 body teleport 且内部要打接口，这里退化成
// 「打开即渲染一段可见标记」的普通组件，用来验证入口点击真的打开了抽屉、且带对了参数。
// 必须 mock 模块：模板编译产物是 $setup["EnvVarsDrawer"]，走 setup 绑定而非 components 解析。
vi.mock('../chat/EnvVarsDrawer.vue', async () => {
  const { defineComponent: def, h: hn } = await import('vue')
  return {
    default: def({
      name: 'EnvVarsDrawerStub',
      props: {
        modelValue: { type: Boolean, default: false },
        sessionId: { type: [Number, String], default: null },
        workspace: { type: String, default: '' },
      },
      render() {
        if (!this.modelValue) return null
        return hn('div', { class: 'env-vars-drawer-stub' }, `ENV-DRAWER-OPEN:${this.sessionId}:${this.workspace}`)
      },
    }),
  }
})

vi.mock('../agent/AgentBadge.vue', async () => {
  const { defineComponent: def, h: hn } = await import('vue')
  return {
    default: def({
      name: 'AgentBadgeStub',
      props: {
        agentId: { type: String, default: '' },
        agentName: { type: String, default: '' },
      },
      render() {
        return hn('span', { class: 'agent-badge-stub' }, `AGENT:${this.agentId}:${this.agentName}`)
      },
    }),
  }
})
vi.mock('../chat/AgentSwitcher.vue', async () => {
  const { defineComponent: def, h: hn } = await import('vue')
  return {
    default: def({
      name: 'AgentSwitcherStub',
      props: { agentId: { type: String, default: '' } },
      render() {
        return hn('div', { class: 'agent-switcher-stub' }, ['SWITCHER', this.$slots.default?.()])
      },
    }),
  }
})

vi.mock('./TodoChecklist.vue', () => ({ default: { render: () => null } }))
vi.mock('./SideTaskList.vue', () => ({ default: { render: () => null } }))
vi.mock('./SubagentList.vue', () => ({ default: { render: () => null } }))
vi.mock('./SessionScheduledTasks.vue', async () => {
  const { defineComponent: def, h: hn } = await import('vue')
  return {
    default: def({
      name: 'SessionScheduledTasksStub',
      props: { tasks: { type: Array, default: () => [] } },
      render() {
        return hn('div', { class: 'scheduled-tasks-stub' }, `SCHED-COUNT:${this.tasks.length}`)
      },
    }),
  }
})
vi.mock('./SessionSignalWatchers.vue', async () => {
  const { defineComponent: def, h: hn } = await import('vue')
  return {
    default: def({
      name: 'SessionSignalWatchersStub',
      props: { watchers: { type: Array, default: () => [] } },
      render() {
        return hn('div', { class: 'signal-watchers-stub' }, `WATCHER-COUNT:${this.watchers.length}`)
      },
    }),
  }
})
vi.mock('./GitChangeList.vue', () => ({ default: { render: () => null } }))
vi.mock('../file-browser/FileTree.vue', () => ({ default: { render: () => null } }))

import TaskInspector from './TaskInspector.vue'
import type { ContextWindowInfo } from '../../types/chat'

const descriptor = parse(readFileSync(new URL('./TaskInspector.vue', import.meta.url), 'utf8')).descriptor
const script = compileScript(descriptor, { id: 'review-inspector' })
const compiled = compile(descriptor.template!.content, {
  mode: 'function',
  prefixIdentifiers: true,
  bindingMetadata: script.bindings,
})
const clientRender = new Function('Vue', compiled.code)(Vue) as (ctx: unknown, cache: unknown) => unknown
// el-drawer 的替身：真实组件会把内容挂到 body 的 teleport 层，这里退化成普通组件，
// 行为对齐「没点开上下文徽标前抽屉内容根本不在 DOM 里」。
// 必须挂在 ClientInspector 自己的 components 上：模板编译产物是 _component_el_drawer，
// 在子组件的渲染作用域里解析，挂 Host 上无效；解析不到组件时 Vue 会退化成原生元素，
// 把抽屉内容直接铺到检查器面板里（v-model 也一起失效）。
const ElDrawerStub = defineComponent({
  name: 'ElDrawerStub',
  props: { modelValue: { type: Boolean, default: false } },
  emits: ['update:modelValue'],
  render() { return this.modelValue ? h('div', this.$slots.default?.() ?? []) : null },
})
const ClientInspector = {
  ...(TaskInspector as object),
  components: { 'el-drawer': ElDrawerStub, ElDrawer: ElDrawerStub },
  render: clientRender,
}

interface StubEl { tag: string; children: StubNode[]; parent: StubEl | null; props: Record<string, unknown>; style: { display?: string } }
type StubNode = StubEl | { text: string; parent: StubEl | null }

const handlers = new WeakMap<StubEl, Array<(e?: unknown) => unknown>>()

function nodeOps() {
  const createElement = (tag: string): StubEl => ({ tag, children: [], parent: null, props: {}, style: {} })
  const createText = (text: string): StubNode => ({ text, parent: null })
  return {
    createElement,
    createText,
    createComment: () => createText(''),
    setText: (n: StubNode, t: string) => { if ('text' in n) n.text = String(t) },
    setElementText: (el: StubEl, t: string) => { el.children = [{ text: String(t), parent: el }] },
    insert: (child: StubNode, parent: StubEl, anchor?: StubNode | null) => {
      child.parent = parent
      const idx = anchor ? parent.children.indexOf(anchor) : -1
      if (idx >= 0) parent.children.splice(idx, 0, child)
      else parent.children.push(child)
    },
    remove: (child: StubNode) => {
      const p = child.parent
      if (p) {
        const i = p.children.indexOf(child)
        if (i >= 0) p.children.splice(i, 1)
      }
      child.parent = null
    },
    parentNode: (n: StubNode) => n.parent ?? null,
    nextSibling: (n: StubNode) => {
      const p = n.parent
      if (!p) return null
      return p.children[p.children.indexOf(n) + 1] ?? null
    },
    querySelector: () => null,
    setScopeId: () => {},
    cloneNode: (el: StubEl) => el,
    insertStaticContent: (_content: string, _before: StubNode | null, _parent: StubEl): [StubEl, StubEl] => [
      createElement('static-start'),
      createElement('static-end'),
    ],
    patchProp: (el: StubEl, key: string, _prev: unknown, next: unknown) => {
      el.props[key] = next
      if (/^onClick/.test(key) && typeof next === 'function') {
        const arr = handlers.get(el) ?? []
        arr.push(next as (e?: unknown) => unknown)
        handlers.set(el, arr)
      }
    },
  }
}

function subtreeText(el: StubEl): string {
  const acc: string[] = []
  const walk = (n: StubNode) => {
    if ('text' in n) { acc.push(n.text); return }
    for (const c of n.children) walk(c)
  }
  for (const c of el.children) walk(c)
  return acc.join('')
}

function mountInspector(
  initialMemoryIds: number[],
  opts: {
    viewType?: 'chat' | 'side_task' | 'subagent'
    phase?: string
    executionMode?: string
    /** 覆盖默认水位；传 null 表示该视图没有自身上下文数据 */
    contextWindow?: ContextWindowInfo | null
    isNewTask?: boolean
    agentId?: string
    agentName?: string
    projectKey?: string
    workspace?: string
    /** 新建态输入区当前选择的工作区（TaskView 在新建态清空 workspace，改用这个） */
    newTaskWorkspace?: string
    workspaceMode?: string
    gitCloneUrl?: string
    sessionId?: string
  } = {},
) {
  const sid = ref('11')
  const memoryIds = ref<number[]>(initialMemoryIds)
  const contextWindow = computed<ContextWindowInfo | null>(() => {
    if (opts.contextWindow !== undefined) return opts.contextWindow
    return {
      estimated: 100, actual: 50,
      manifest: {
        sections: [{ key: 'messages', label: '会话消息', tokens: 1234, count: 2 }],
        memoryIds: memoryIds.value,
        estimatedWindowTokens: 200000,
      },
    }
  })
  const traceOpens = { value: 0, sid: '' as string }
  const fileManagerOpens = { value: 0 }
  const Host = defineComponent({
    render: () => h(ClientInspector as never, {
      title: 'T', phase: opts.phase ?? 'COMPLETED', panelCollapsed: false, fileProvider: null,
      sessionId: opts.sessionId !== undefined ? opts.sessionId : sid.value,
      contextWindow: contextWindow.value,
      executionMode: opts.executionMode ?? 'CLOUD',
      workspace: opts.workspace !== undefined ? opts.workspace : '/ws',
      projectKey: opts.projectKey,
      newTaskWorkspace: opts.newTaskWorkspace,
      workspaceMode: opts.workspaceMode,
      gitCloneUrl: opts.gitCloneUrl,
      isNewTask: opts.isNewTask,
      agentId: opts.agentId,
      agentName: opts.agentName,
      gitProvider: null,
      viewType: opts.viewType,
      onOpenTrace: (emittedSid: string) => { traceOpens.value++; traceOpens.sid = emittedSid },
      onOpenManager: () => { fileManagerOpens.value++ },
    } as never),
  })
  const ops = nodeOps()
  const { createApp } = createRenderer(ops)
  const root = ops.createElement('root')
  const app = createApp(Host)
  const errors: unknown[] = []
  app.config.warnHandler = () => {}
  app.config.errorHandler = (err) => { errors.push(err) }
  app.mount(root as never)
  if (errors.length) throw errors[0]

  const findAll = (pred: (el: StubEl) => boolean): StubEl[] => {
    const out: StubEl[] = []
    const walk = (el: StubEl) => {
      if (pred(el)) out.push(el)
      for (const c of el.children) if (!('text' in c)) walk(c)
    }
    for (const c of root.children) if (!('text' in c)) walk(c)
    return out
  }
  const clickWhere = (pred: (el: StubEl) => boolean, label: string) => {
    const hit = findAll(el => el.tag === 'button' && pred(el))[0]
    if (!hit) {
      const buttons = findAll(el => el.tag === 'button').map(el => subtreeText(el)).join(' | ')
      throw new Error(`button not found: ${label}; buttons=${buttons || '(none)'}`)
    }
    const arr = handlers.get(hit)
    if (!arr || !arr.length) throw new Error(`no click handler on: ${label}`)
    return arr[arr.length - 1]!()
  }
  return {
    sid, memoryIds, traceOpens, fileManagerOpens,
    workspaceRow: () => findAll(el => String(el.props.class ?? '').includes('workspace-info-row'))[0] ?? null,
    clickWorkspaceRow: () => {
      const row = findAll(el => String(el.props.class ?? '').includes('workspace-info-row'))[0]
      if (!row) throw new Error('workspace row not found')
      const arr = handlers.get(row)
      if (!arr || !arr.length) throw new Error('workspace row is not clickable')
      return arr[arr.length - 1]!()
    },
    clickContextBadge: () => clickWhere(el => String(el.props.class ?? '').split(/\s+/).includes('context-badge'), 'context badge'),
    contextBadgeButtons: () => findAll(el => el.tag === 'button' && String(el.props.class ?? '').split(/\s+/).includes('context-badge')),
    contextBadgeEls: () => findAll(el => String(el.props.class ?? '').split(/\s+/).includes('context-badge')),
    disclosureToggle: (title: string) => findAll(el => el.tag === 'button' && String(el.props.class ?? '').includes('disclosure-toggle') && subtreeText(el).includes(title))[0] ?? null,
    clickEnvVars: () => clickWhere(el => subtreeText(el).trim() === '环境变量', 'env vars entry'),
    clickStatusBadge: (label = '已完成') => clickWhere(el => subtreeText(el).includes(label), 'status badge'),
    clickSummaryToggle: () => clickWhere(el => String(el.props.class ?? '').includes('ctx-summary-toggle'), 'summary toggle'),
    buttonTexts: () => findAll(el => el.tag === 'button').map(el => subtreeText(el)),
    pageText: () => subtreeText(root),
  }
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) { await Promise.resolve(); await nextTick() }
}

// 两个 describe 共用同一套 mock 记帐，重置放在文件级 beforeEach，避免用例间串数
beforeEach(() => {
  summaryCallSids.length = 0
  summaryDeferreds.clear()
  memoryDeferreds.length = 0
  memoryCallCount.value = 0
  scheduledTasksMock.value = []
  signalWatchersMock.value = []
})

describe('TaskInspector 上下文详情抽屉：会话切换清理/竞态（round3 复现）', () => {
  it('BUG-A：切会话后旧摘要迟到响应必须被丢弃，新会话重新加载且不得显示旧会话摘要', async () => {
    const m = mountInspector([])
    m.clickContextBadge()
    await flush()

    m.clickSummaryToggle()
    await flush()
    expect(summaryCallSids).toEqual(['11'])

    m.sid.value = '22'
    await flush()

    summaryDeferreds.get('11')!.resolve({
      summaryText: 'SUMMARY-OF-SESSION-11', compactCount: 3, compactModel: 'm', updatedAt: 'x',
    })
    await flush()

    // 抽屉在切会话时已自动收起，需重新点开徽标才会为新会话再读一次摘要
    m.clickContextBadge()
    await flush()
    m.clickSummaryToggle()
    await flush()

    expect({
      requests: [...summaryCallSids],
      showsOldSummary: m.pageText().includes('SUMMARY-OF-SESSION-11'),
    }).toEqual({
      requests: ['11', '22'],
      showsOldSummary: false,
    })
  })

})

describe('TaskInspector 上下文入口：徽标开抽屉，无顶层页签（0.0.244）', () => {
  it('未点击时不渲染抽屉内容；点击后才展示容量，且没有记忆注入开关', async () => {
    const m = mountInspector([1, 2])
    await flush()
    expect(m.pageText()).not.toContain('上下文容量')

    m.clickContextBadge()
    await flush()
    expect(memoryCallCount.value).toBe(0)
    expect(m.pageText()).toContain('上下文容量')
    expect(m.pageText()).toContain('手动整理上下文')
    expect(m.pageText()).not.toContain('本会话注入记忆')
    expect(m.pageText()).not.toContain('本次未注入长期记忆')
    // 容量保持模型水位 max(estimated=100, actual=50)，不改成构成原始估算 1234。
    expect(m.pageText()).toContain('100/200.00k（0%）')
    expect(m.pageText()).not.toContain('1.2k')
  })

  // 回归 0.0.546：徽标百分比与环改用同一后端权威分母（上下文清单 estimatedWindowTokens），
  // 不再另发 GET /models/:id。修复前无模型窗口时这里会退化为 formatTokenCompact(100)="100"。
  it('主会话徽标：有上下文清单时按清单窗口显示百分比，不退化成 token 数', async () => {
    const m = mountInspector([])
    await flush()
    const label = subtreeText(m.contextBadgeEls()[0]!)
    expect(label.trim()).toBe('0%')
  })

  it('切换会话后抽屉自动关闭，必须重新点击徽标才会再展示', async () => {
    const m = mountInspector([])
    m.clickContextBadge()
    await flush()
    expect(m.pageText()).toContain('上下文容量')

    m.sid.value = '22'
    await flush()

    expect(m.pageText()).not.toContain('上下文容量')
    m.clickContextBadge()
    await flush()
    expect(m.pageText()).toContain('上下文容量')
  })
})

describe('TaskInspector 子代理上下文徽标：只读占比（0.0.323）', () => {
  it('子代理视图显示自身占比，徽标不是按钮、不能打开抽屉', async () => {
    const m = mountInspector([], {
      viewType: 'subagent',
      contextWindow: {
        estimated: 20000,
        actual: 18000,
        manifest: { sections: [], memoryIds: [], estimatedWindowTokens: 200000 },
      },
    })
    await flush()

    expect(m.pageText()).toContain('10%')
    expect(m.contextBadgeEls().length).toBe(1)
    // 只读徽标用 span 渲染：按钮列表里没有上下文徽标，也就没有抽屉入口
    expect(m.contextBadgeButtons().length).toBe(0)
    expect(m.pageText()).not.toContain('上下文容量')
  })

  it('子代理没有自身上下文时不显示徽标，避免拿主会话水位冒充', async () => {
    const m = mountInspector([], { viewType: 'subagent', contextWindow: null })
    await flush()
    expect(m.contextBadgeEls().length).toBe(0)
  })

  it('边路任务仍可通过徽标打开上下文详情抽屉', async () => {
    const m = mountInspector([], { viewType: 'side_task' })
    await flush()
    expect(m.contextBadgeButtons().length).toBe(1)

    m.clickContextBadge()
    await flush()
    expect(m.pageText()).toContain('上下文容量')
  })
})

describe('TaskInspector 运行轨迹入口：点任务状态徽标（0.0.252）', () => {
  it('主会话视图：状态徽标即入口，点击 emit open-trace，且不再有独立「轨迹」按钮', async () => {
    const m = mountInspector([], { viewType: 'chat' })
    await flush()

    expect(m.buttonTexts().some(t => t.includes('已完成'))).toBe(true)
    expect(m.buttonTexts().map(t => t.trim())).not.toContain('轨迹')

    m.clickStatusBadge()
    await flush()
    expect(m.traceOpens.value).toBe(1)
    expect(m.traceOpens.sid).toBe('11')
  })

  it('边路任务 / 子代理视图：徽标同样可点，emit 各自的会话 id', async () => {
    for (const viewType of ['side_task', 'subagent'] as const) {
      const m = mountInspector([], { viewType })
      await flush()
      expect(m.buttonTexts().some(t => t.includes('已完成'))).toBe(true)

      m.clickStatusBadge()
      await flush()
      expect(m.traceOpens.value).toBe(1)
      expect(m.traceOpens.sid).toBe('11')
    }
  })

  it('没有会话 id（占位边路 Tab）时不露入口', async () => {
    const m = mountInspector([], { viewType: 'side_task' })
    m.sid.value = ''
    await flush()

    expect(m.pageText()).toContain('已完成')
    expect(m.buttonTexts().some(t => t.includes('已完成'))).toBe(false)
  })

  it('取消 / 恢复等状态也有徽标可点，取消后仍进得去轨迹', async () => {
    for (const [phase, label] of [['CANCELLED', '已取消'], ['RESUMING', '恢复中'], ['CANCELLING', '取消中']] as const) {
      const m = mountInspector([], { viewType: 'chat', phase })
      await flush()
      expect(m.buttonTexts().some(t => t.includes(label))).toBe(true)
      m.clickStatusBadge(label)
      await flush()
      expect(m.traceOpens.value).toBe(1)
    }
  })

  it('IDLE（尚无 run）不渲染徽标，也就没有入口', async () => {
    const m = mountInspector([], { viewType: 'chat', phase: 'IDLE' })
    await flush()
    // .phase-badge.idle 被 CSS 隐藏，label 为空字符串：没有可点的状态文本
    expect(m.pageText()).not.toMatch(/执行中|恢复中|待审批|取消中|已完成|失败|已取消/)
    expect(m.pageText()).not.toContain('空闲')
  })
})

describe('TaskInspector 新建会话占位', () => {
  it('状态为空闲、上下文为 0%，智能体和工作区跟随当前选择，且都不可点进轨迹或抽屉', async () => {
    const m = mountInspector([], {
      viewType: 'chat',
      phase: 'IDLE',
      isNewTask: true,
      sessionId: '',
      workspace: '',
      projectKey: 'mao',
      agentId: '7',
      agentName: '氛围编程',
      contextWindow: null,
    })
    await flush()

    const text = m.pageText()
    expect(text).toContain('空闲')
    expect(text).toContain('0%')
    expect(m.contextBadgeEls().length).toBe(1)
    expect(m.contextBadgeButtons().length).toBe(0)
    expect(text).toContain('AGENT:7:氛围编程')
    expect(text).toContain('智能体')
    expect(text).toContain('工作区')
    expect(text).toContain('mao')
    expect(m.buttonTexts().some(t => t.includes('空闲'))).toBe(false)
    expect(text).not.toContain('环境变量')
    expect(text).not.toContain('SWITCHER')
  })

  it('本地目录与 Git 地址按输入区同一口径显示', async () => {
    const local = mountInspector([], {
      phase: 'IDLE',
      isNewTask: true,
      sessionId: '',
      executionMode: 'LOCAL',
      workspace: '/Users/me/projects/mao',
      contextWindow: null,
    })
    await flush()
    expect(local.pageText()).toContain('mao')
    expect(local.pageText()).not.toContain('/Users/me/projects/mao')

    const git = mountInspector([], {
      phase: 'IDLE',
      isNewTask: true,
      sessionId: '',
      workspace: '',
      workspaceMode: 'git',
      gitCloneUrl: '',
      contextWindow: null,
    })
    await flush()
    expect(git.pageText()).toContain('Git 地址')
  })
})

describe('TaskInspector 环境变量入口：工作区区块的行式按钮（0.0.308）', () => {
  it('CLOUD 会话：工作区区块渲染入口，点击打开抽屉并带上会话 id 与工作区', async () => {
    const m = mountInspector([])
    await flush()
    expect(m.buttonTexts().some(t => t.trim() === '环境变量')).toBe(true)
    // 抽屉内容不在 DOM 里，直到点开
    expect(m.pageText()).not.toContain('ENV-DRAWER-OPEN')

    m.clickEnvVars()
    await flush()
    expect(m.pageText()).toContain('ENV-DRAWER-OPEN:11:/ws')
  })

  it('LOCAL 会话不渲染入口：本机环境不注入，没有可配置的三层变量', async () => {
    const m = mountInspector([], { executionMode: 'LOCAL' })
    await flush()
    expect(m.buttonTexts().some(t => t.trim() === '环境变量')).toBe(false)
  })

  it('没有会话 id（新建任务占位态）不渲染入口：effective-env 按会话归属鉴权', async () => {
    const m = mountInspector([])
    m.sid.value = ''
    await flush()
    expect(m.buttonTexts().some(t => t.trim() === '环境变量')).toBe(false)
  })

  it('切换会话后抽屉自动关闭：避免把变量改到另一个会话的工作区上', async () => {
    const m = mountInspector([])
    m.clickEnvVars()
    await flush()
    expect(m.pageText()).toContain('ENV-DRAWER-OPEN:11:/ws')

    m.sid.value = '22'
    await flush()
    expect(m.pageText()).not.toContain('ENV-DRAWER-OPEN')

    m.clickEnvVars()
    await flush()
    expect(m.pageText()).toContain('ENV-DRAWER-OPEN:22:/ws')
  })
})

describe('TaskInspector 不再在头部展示会话号', () => {
  it('会话号改到对话输入框下方，检查器正文不再出现「会话 #」', async () => {
    const m = mountInspector([])
    await flush()
    expect(m.pageText()).not.toContain('会话 #')

    m.sid.value = ''
    await flush()
    expect(m.pageText()).not.toContain('会话 #')
  })
})

describe('TaskInspector 文件页签：新建态选中工作区即可见（2026-12-09）', () => {
  const channelRoot = '/opt/mao-data/workspace/feishu-chat/2/oc_fb9ef40b6ff5b0c8cae6814f97c59a94'
  const hasFileTab = (m: ReturnType<typeof mountInspector>) => m.buttonTexts().some(t => t.trim() === '文件')

  it('新建态选中通道工作区：显示文件页签（此前被通道路径一律判死）', async () => {
    const m = mountInspector([], {
      isNewTask: true,
      sessionId: '',
      workspace: '',
      newTaskWorkspace: channelRoot,
      contextWindow: null,
    })
    await flush()
    expect(hasFileTab(m)).toBe(true)
  })

  it('新建态选择云端项目：仍显示文件页签（project provider 既有行为）', async () => {
    const m = mountInspector([], {
      isNewTask: true,
      sessionId: '',
      workspace: '',
      projectKey: 'demo',
      contextWindow: null,
    })
    await flush()
    expect(hasFileTab(m)).toBe(true)
  })

  it('新建态没有任何工作区：没有文件页签', async () => {
    const m = mountInspector([], {
      isNewTask: true,
      sessionId: '',
      workspace: '',
      contextWindow: null,
    })
    await flush()
    expect(hasFileTab(m)).toBe(false)
  })

  it('已有会话（含通道会话）：文件页签不受新建态条件影响', async () => {
    const m = mountInspector([], { workspace: channelRoot })
    await flush()
    expect(hasFileTab(m)).toBe(true)
  })
})

describe('TaskInspector 工作区行：点击打开中央「文件管理」Tab（2026-12-11）', () => {
  it('已有会话：工作区行可点，点击向 TaskView 发出 open-manager', async () => {
    const m = mountInspector([])
    await flush()
    const row = m.workspaceRow()
    expect(row?.props.role).toBe('button')
    m.clickWorkspaceRow()
    await flush()
    expect(m.fileManagerOpens.value).toBe(1)
  })

  it('LOCAL 会话同样可点：文件管理按会话归属，不区分执行端', async () => {
    const m = mountInspector([], { executionMode: 'LOCAL' })
    await flush()
    m.clickWorkspaceRow()
    await flush()
    expect(m.fileManagerOpens.value).toBe(1)
  })

  it('新建态没有会话 id：行仍展示当前选择，但不冒充按钮、点击不打开空页签', async () => {
    const m = mountInspector([], {
      isNewTask: true,
      sessionId: '',
      workspace: '',
      projectKey: 'demo',
      contextWindow: null,
    })
    await flush()
    const row = m.workspaceRow()
    expect(row).not.toBeNull()
    expect(row?.props.role).toBeUndefined()
    expect(row?.props.tabindex).toBeUndefined()
    m.clickWorkspaceRow()
    await flush()
    expect(m.fileManagerOpens.value).toBe(0)
  })
})

describe('TaskInspector 关联定时任务与信号哨兵专区', () => {
  it('普通会话有数据时展示卡片、渲染状态汇总胶囊，且默认折叠不自动展开', async () => {
    scheduledTasksMock.value = [
      { id: 1, sessionId: 11, name: '日报', status: 'ACTIVE', finished: 0 },
      { id: 2, sessionId: 11, name: '周报', status: 'PAUSED', finished: 0 },
    ]
    signalWatchersMock.value = [
      { id: 10, name: '仓库监听', status: 'ACTIVE', triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 11 },
    ]
    const m = mountInspector([], { viewType: 'chat' })
    await flush()

    const text = m.pageText()
    expect(text).toContain('定时任务')
    expect(text).toContain('1/2 启用')
    expect(text).toContain('SCHED-COUNT:2')
    expect(text).toContain('信号哨兵')
    expect(text).toContain('1 监控')
    expect(text).toContain('WATCHER-COUNT:1')
    expect(m.disclosureToggle('定时任务')?.props['aria-expanded']).toBe(false)
    expect(m.disclosureToggle('信号哨兵')?.props['aria-expanded']).toBe(false)
  })

  it('定时任务、信号哨兵或进度为 0（或仅含已完结定时任务）时隐藏对应卡片', async () => {
    scheduledTasksMock.value = [
      { id: 9, sessionId: 11, name: '已完成的一次性提醒', status: 'ACTIVE', finished: 1 },
    ]
    signalWatchersMock.value = []
    const m = mountInspector([], { viewType: 'chat' })
    await flush()

    const text = m.pageText()
    expect(text).not.toContain('定时任务')
    expect(text).not.toContain('信号哨兵')
    expect(text).not.toContain('进度')
  })

  it('新建态与子代理视图不展示定时任务和信号哨兵卡片', async () => {
    scheduledTasksMock.value = [
      { id: 1, sessionId: 11, name: '日报', status: 'ACTIVE', finished: 0 },
    ]
    signalWatchersMock.value = [
      { id: 10, name: '仓库监听', status: 'ACTIVE', triggerMode: 'SPECIFIED_SESSION', specifiedSessionId: 11 },
    ]
    const newTask = mountInspector([], { isNewTask: true, sessionId: '', contextWindow: null })
    await flush()
    expect(newTask.pageText()).not.toContain('定时任务')
    expect(newTask.pageText()).not.toContain('信号哨兵')

    const sub = mountInspector([], { viewType: 'subagent' })
    await flush()
    expect(sub.pageText()).not.toContain('定时任务')
    expect(sub.pageText()).not.toContain('信号哨兵')
  })
})

describe('TaskInspector Git 页签', () => {
  it('只显示 Git 文字，不带变更数量徽标', () => {
    const src = readFileSync(new URL('./TaskInspector.vue', import.meta.url), 'utf8')
    expect(src).not.toContain('gitTabBadgeCount')
    expect(src).not.toContain('class="tab-badge"')
  })
})
