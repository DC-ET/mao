<template>
  <div
    ref="barEl"
    class="center-tab-bar"
    :class="{ 'is-drag-over': barDragOver }"
    role="tablist"
    aria-label="已打开的面板"
    @dragover="onBarDragOver($event), onBarReorderDragover($event)"
    @dragleave="onBarDragLeave"
    @drop.prevent="onBarDrop($event), onBarReorderDrop($event)"
  >
    <div
      v-for="tab in tabs"
      :key="tab.id"
      class="tab-item"
      :class="{
        active: tab.id === activeTabId,
        'drop-before': reorderHint?.tabId === tab.id && reorderHint?.place === 'before',
        'drop-after': reorderHint?.tabId === tab.id && reorderHint?.place === 'after',
      }"
      role="tab"
      :aria-selected="tab.id === activeTabId"
      :aria-label="tabAriaLabel(tab)"
      tabindex="0"
      :draggable="Boolean(sessionKey)"
      @click="$emit('activate', tab.id)"
      @keydown="onTabKeydown($event, tab)"
      @contextmenu.prevent="onContextMenu($event, tab)"
      @mousedown="onTabMousedown($event)"
      @auxclick="onTabAuxclick($event, tab.id)"
      @dragstart="onTabDragstart($event, tab)"
      @dragover="onTabDragover($event, tab)"
      @dragleave="onTabDragleave($event)"
      @dragend="onTabDragend"
      @drop="onTabDrop($event, tab)"
    >
      <span
        class="tab-icon-wrap"
        :title="pendingKindTitle(tab)"
        :aria-label="pendingKindTitle(tab)"
      >
        <AgentAvatar
          v-if="tab.type === 'chat' && agentIdentity.id"
          :name="agentIdentity.name"
          :avatar-url="agentIdentity.avatarUrl"
          :size="18"
          class="tab-icon tab-agent-avatar"
        />
        <el-icon v-else-if="tab.type === 'chat'" class="tab-icon"><ChatDotRound /></el-icon>
        <SideTaskIcon v-else-if="tab.type === 'side_task'" class="tab-icon tab-icon-side-task" />
        <SubagentIcon v-else-if="tab.type === 'subagent'" class="tab-icon tab-icon-subagent" />
        <el-icon v-else-if="tab.type === 'diff'" class="tab-icon"><DocumentCopy /></el-icon>
        <el-icon v-else-if="tab.type === 'trace'" class="tab-icon"><TrendCharts /></el-icon>
        <svg v-else-if="tab.type === 'browser_live'" class="tab-icon chrome-mark" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#EA4335" d="M12 12 2.47 6.5A11 11 0 0 1 21.53 6.5Z" />
          <path fill="#FBBC05" d="M12 12 21.53 6.5A11 11 0 0 1 12 23Z" />
          <path fill="#34A853" d="M12 12 12 23A11 11 0 0 1 2.47 6.5Z" />
          <circle cx="12" cy="12" r="6" fill="#fff" />
          <circle cx="12" cy="12" r="3.8" fill="#4285F4" />
        </svg>
        <el-icon v-else-if="tab.type === 'git'" class="tab-icon"><Share /></el-icon>
        <el-icon v-else-if="tab.type === 'workspace_overview'" class="tab-icon"><FolderOpened /></el-icon>
        <el-icon v-else class="tab-icon"><Document /></el-icon>
        <!-- 待审批（橙）/ 待回答（紫）角标：与左侧任务栏 status-pill 同色板，审批优先 -->
        <span
          v-if="pendingKindOf(tab)"
          class="tab-pending-dot"
          :class="pendingKindOf(tab)"
          aria-hidden="true"
        ></span>
      </span>
      <el-tooltip v-if="tab.filePath" :content="tab.filePath" placement="bottom" :show-after="300">
        <span class="tab-title">{{ tabLabel(tab) }}</span>
      </el-tooltip>
      <el-tooltip v-else-if="tab.forkFrom?.label" :content="`分叉自主会话 · ${tab.forkFrom.label}`" placement="bottom" :show-after="300">
        <span class="tab-title">{{ tabLabel(tab) }}</span>
      </el-tooltip>
      <span v-else class="tab-title">{{ tabLabel(tab) }}</span>
      <button
        v-if="tab.type !== 'chat'"
        class="tab-close"
        title="关闭"
        aria-label="关闭"
        @click.stop="$emit('close', tab.id)"
      >
        <el-icon :size="12"><Close /></el-icon>
      </button>
    </div>

    <!-- Context menu -->
    <Teleport to="body">
      <div
        v-if="contextMenu.visible"
        ref="menuRef"
        class="tab-context-menu mao-context-menu"
        role="menu"
        aria-label="页签操作"
        :style="{ left: adjustedX + 'px', top: adjustedY + 'px' }"
        @click="contextMenu.visible = false"
        @keydown="onMenuKeydown"
      >
        <button type="button" class="context-menu-item" role="menuitem" tabindex="0" @click="$emit('close', contextMenu.tabId!)">
          关闭当前
        </button>
        <button type="button" class="context-menu-item" role="menuitem" tabindex="0" @click="$emit('close-all')">
          关闭所有文件
        </button>
        <button type="button" class="context-menu-item" role="menuitem" tabindex="0" @click="$emit('close-others', contextMenu.tabId!)">
          关闭其他文件
        </button>
        <button type="button" class="context-menu-item" role="menuitem" tabindex="0" @click="$emit('close-right', contextMenu.tabId!)">
          关闭右侧文件
        </button>
        <button
          v-if="splitActive"
          type="button"
          class="context-menu-item"
          role="menuitem"
          tabindex="0"
          @click="$emit('move-to-other-pane', contextMenu.tabId!)"
        >
          移到另一屏
        </button>
      </div>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { ChatDotRound, Document, DocumentCopy, Close, Share, TrendCharts, FolderOpened } from '@element-plus/icons-vue'
import type { Tab, CenterPaneId } from '../../types/file-browser'
import { shouldDismissContextMenuForScroll } from '../../utils/contextMenuDismiss'
// 私有 reorder MIME：'application/x-mao-tab-reorder'（F9 分层，定义在 utils/center-tab-drag.ts，
// dragover 判型查 types、drop 不读 getData；跨 Pane 载荷走模块级拖拽状态）
import {
  TAB_REORDER_MIME,
  beginCenterTabDrag,
  clearCenterTabDrag,
  isValidCenterTabDrag,
  readCenterTabDrag,
} from '../../utils/center-tab-drag'
import { fileEntriesOf, hasWorkspaceDragPayload, parseWorkspaceDrag, type WorkspaceDragEntry } from '../../utils/workspaceDrag'
import { useAgentStore } from '../../stores/agent'
import { useSessionStore } from '../../stores/session'
import { tabPendingKind } from '../../utils/sessionPendingSignals'
import { resolveAgentIdentity } from '../../utils/agent-identity'
import AgentAvatar from '../agent/AgentAvatar.vue'
import SideTaskIcon from '../common/SideTaskIcon.vue'
import SubagentIcon from '../common/SubagentIcon.vue'

const props = defineProps<{
  tabs: Tab[]
  activeTabId: string
  /** 主会话 Tab 的 Agent 头像：有归属 Agent 时替代默认会话图标 */
  agentId?: string | null
  agentName?: string | null
  /** 本栏所属 Pane（分屏方案 §6）：跨 Pane drop 与「移到另一屏」据此判定 */
  paneId?: CenterPaneId
  /** 父会话 id（新建态为空）：空时不生成跨 Pane 拖拽载荷（新建态禁用分屏，D5） */
  sessionKey?: string
  /** 是否处于双 Pane：右键菜单「移到另一屏」的显示条件 */
  splitActive?: boolean
}>()

const agentStore = useAgentStore()
const sessionStore = useSessionStore()

/** 浏览器直播页签固定展示「浏览器」；已打开的旧页签内存里仍是「浏览器直播」，这里直接盖掉。 */
function tabLabel(tab: Tab): string {
  return tab.type === 'browser_live' ? '浏览器' : tab.title
}

// ===== 待处理角标（待审批橙 / 待回答紫）：判定与左侧任务栏同源（sessionPendingSignals）=====

/** 该页签的待处理信号种类；无会话归属或无信号返回 null（模板 v-if 与 class 双用）。 */
function pendingKindOf(tab: Tab): 'approval' | 'question' | null {
  return tabPendingKind(sessionStore, tab, props.sessionKey)
}

/** 角标的悬停提示与读屏文案（图标无可见文本，规范要求 aria 与行为一致）。 */
function pendingKindTitle(tab: Tab): string | undefined {
  const kind = pendingKindOf(tab)
  return kind === 'approval' ? '有待审批' : kind === 'question' ? '有待回答' : undefined
}

/** tabLabel 供 :aria-label 使用：有角标时把状态词拼进页签名（见 aria-label 绑定）。 */
function tabAriaLabel(tab: Tab): string {
  const kind = pendingKindOf(tab)
  const suffix = kind === 'approval' ? '（有待审批）' : kind === 'question' ? '（有待回答）' : ''
  return tabLabel(tab) + suffix
}

const agentIdentity = computed(() =>
  resolveAgentIdentity({
    agentId: props.agentId,
    fallbackName: props.agentName,
    activeAgent: agentStore.activeAgent,
    agents: agentStore.agents,
  }),
)

const emit = defineEmits<{
  activate: [tabId: string]
  close: [tabId: string]
  'close-all': []
  'close-others': [tabId: string]
  'close-right': [tabId: string]
  reorder: [dragId: string, targetId: string, place: 'before' | 'after']
  /** 跨 Pane 移动（分屏 §6.3）：宿主 TaskView 据载荷调 moveTabToPane；
   *  targetTabId/place 为页签级 drop 的中点锚点（与 dragover 指示线一致），栏根/内容区落点缺省=无锚点追加 */
  'move-to-pane': [payload: { tabId: string; fromPaneId: CenterPaneId; toPaneId: CenterPaneId; targetTabId?: string; place?: 'before' | 'after' }]
  /** 右键「移到另一屏」（双 Pane 菜单项，与拖拽等价） */
  'move-to-other-pane': [tabId: string]
  'workspace-file-drop': [entries: WorkspaceDragEntry[]]
}>()

const contextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  tabId: null as string | null,
})
let contextTriggerEl: HTMLElement | null = null

const barEl = ref<HTMLElement | null>(null)
const menuRef = ref<HTMLDivElement>()
const adjustedX = ref(0)
const adjustedY = ref(0)

// ===== 工作区文件拖入落点（目录已被 fileEntriesOf 过滤；entries 携带源工作区根，宿主据此路由）=====

const barDragOver = ref(false)

function droppableEntries(e: DragEvent): WorkspaceDragEntry[] {
  return fileEntriesOf(parseWorkspaceDrag(e.dataTransfer))
}

function onBarDragOver(e: DragEvent) {
  // dragover 处于 protected mode 读不到载荷数据，只能查 types；非 mao 载荷不成为落点（保持默认禁止光标）
  if (!hasWorkspaceDragPayload(e.dataTransfer)) {
    barDragOver.value = false
    return
  }
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  barDragOver.value = true
}

function onBarDragLeave(e: DragEvent) {
  // tab-item 覆盖整栏，进出子元素时 dragleave 也会冒泡触发，仅在真正离开栏时才取消高亮
  const next = e.relatedTarget as Node | null
  if (!next || !barEl.value?.contains(next)) {
    barDragOver.value = false
    // 真离开栏根时一并清排序指示线（对工作区拖拽无副作用：hint 本就为空）
    reorderHint.value = null
  }
}

function onBarDrop(e: DragEvent) {
  barDragOver.value = false
  const entries = droppableEntries(e)
  if (entries.length > 0) emit('workspace-file-drop', entries)
}

// ===== 页签中键关闭与拖拽排序（私有 MIME，与工作区文件拖拽靠判型互斥）=====

/**
 * 拖拽中的页签 id（组件级镜像，兼容既有指示线/同 Pane 排序链路）：
 * 跨 Pane 载荷本体在 center-tab-drag.ts 的模块级状态（分屏方案 §6.1，F9 契约不变）。
 */
const draggingTabId = ref<string | null>(null)

/** 插入指示线位置：命中页签 + before/after（dragover 中点判定）。 */
const reorderHint = ref<{ tabId: string; place: 'before' | 'after' } | null>(null)

/** 跨 Pane 拖拽悬停栏根空白的高亮（目标 Pane 只有 chat 时 lastNonChatTabId 为 null 也接受，§6.3） */
const crossPaneBarHover = ref(false)

function onTabMousedown(e: MouseEvent) {
  // 中键按下即抑制浏览器默认的自动滚动指示器：默认行为在 mousedown 阶段触发，auxclick 拦不住（D1）
  if (e.button === 1) e.preventDefault()
}

/** 页签键盘操作：Enter / Space 激活，左右方向键在页签间移动焦点（tablist 约定）。
 *  关闭按钮等内部控件自带 Enter / Space 语义，这里不重复处理，避免点关闭时顺带切页签。 */
function onTabKeydown(e: KeyboardEvent, tab: Tab) {
  if (e.target instanceof HTMLElement && e.target.closest('button')) return
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault()
    emit('activate', tab.id)
    return
  }
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
  const items = Array.from(barEl.value?.querySelectorAll<HTMLElement>('.tab-item') ?? [])
  const idx = items.indexOf(e.currentTarget as HTMLElement)
  if (idx < 0 || items.length === 0) return
  e.preventDefault()
  const next = e.key === 'ArrowRight' ? items[idx + 1] ?? items[0] : items[idx - 1] ?? items[items.length - 1]
  next?.focus()
}

function onTabAuxclick(e: MouseEvent, tabId: string) {
  // 中键关闭（chat 主 Tab 不可关）；× 按钮上的中键经冒泡走到这里，结果一致
  if (e.button === 1 && tabId !== 'chat') emit('close', tabId)
}

function onTabDragstart(e: DragEvent, tab: Tab) {
  // 分屏方案 §6.3：chat 的 dragstart 早退放开——chat 可拖（跨 Pane 移动，D4），
  // 但仍不可关闭、不可作排序落点（下方 onTabDragover / onTabDrop 的 chat 早退保持，F2）。
  // 新建态（sessionKey 为空）禁用分屏，也不生成跨 Pane 拖拽载荷（D5）。
  if (!props.sessionKey) return
  const dt = e.dataTransfer
  if (!dt) return
  // F9 契约分层：dataTransfer 只写私有 MIME（dragover 判型用，drop 不读 getData），
  // 跨 Pane 载荷本体进 center-tab-drag.ts 的模块级状态（§6.1）
  dt.setData(TAB_REORDER_MIME, tab.id)
  dt.effectAllowed = 'move'
  beginCenterTabDrag({
    tabId: tab.id,
    sourcePaneId: props.paneId ?? 'main',
    sessionKey: props.sessionKey,
  })
  draggingTabId.value = tab.id
}

function onTabDragover(e: DragEvent, tab: Tab) {
  // chat 页签不是重排落点：不 preventDefault，事件冒泡到栏根后同样不接——禁止光标、无插入线（F2）
  if (tab.type === 'chat') return
  // dragover 处于 protected mode 读不到数据只能查 types；非本方案 MIME（工作区文件拖拽）不拦截，照常冒泡
  const dt = e.dataTransfer
  if (!dt || !dt.types.includes(TAB_REORDER_MIME)) return
  e.preventDefault()
  dt.dropEffect = 'move'
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  const place: 'before' | 'after' = e.clientX < rect.left + rect.width / 2 ? 'before' : 'after'
  reorderHint.value = { tabId: tab.id, place }
}

function onTabDragleave(e: DragEvent) {
  // 同一页签内部子元素间移动不算离开；真离开当前页签才清指示线（目标页签的 dragover 会立即重设）
  const next = e.relatedTarget as Node | null
  const item = e.currentTarget as HTMLElement | null
  if (next && item?.contains(next)) return
  reorderHint.value = null
}

function onTabDragend() {
  // 拖拽取消 / 在无效落点松手的兜底复位（与 dragleave 双路，D5）；模块级载荷一并清空
  draggingTabId.value = null
  reorderHint.value = null
  clearCenterTabDrag()
}

function onTabDrop(e: DragEvent, tab: Tab) {
  if (tab.type === 'chat') return
  // 非 reorder MIME（工作区文件拖入）：不拦截、不 preventDefault，事件照常冒泡到栏根走 0.0.476 既有链路。
  // 裸绑定（无 .stop/.prevent 修饰符）的意义所在：修饰符在 handler 体之前无条件执行，会切断冒泡（F1）。
  const dt = e.dataTransfer
  if (!dt || !dt.types.includes(TAB_REORDER_MIME)) return
  // 判型通过才命令式拦截：页签上的 drop 不再冒泡，避免栏根第二落点重复 emit
  e.preventDefault()
  e.stopPropagation()
  const drag = readCenterTabDrag()
  if (isValidCenterTabDrag(drag, props.sessionKey || '')) {
    const dragId: string = drag.tabId
    if (drag.sourcePaneId !== (props.paneId ?? 'main')) {
      // 跨 Pane：页签级 drop 按 dragover 中点指示线插到该页签旁（§6.3 落点 1）——
      // 锚点与指示线一致，不得退化为无锚点追加到末尾（BUG-3）
      const place = reorderHint.value?.tabId === tab.id ? reorderHint.value.place : 'after'
      emit('move-to-pane', {
        tabId: dragId,
        fromPaneId: drag.sourcePaneId,
        toPaneId: props.paneId ?? 'main',
        targetTabId: tab.id,
        place,
      })
    } else {
      // 同 Pane：现有中点排序语义不变
      const place = reorderHint.value?.tabId === tab.id ? reorderHint.value.place : 'after'
      emit('reorder', dragId, tab.id, place)
    }
  }
  draggingTabId.value = null
  reorderHint.value = null
  clearCenterTabDrag()
}

/** 末位非 chat 页签 id（栏根「移到最后」落点的插入锚点）；只剩 chat 时返回 null。 */
function lastNonChatTabId(): string | null {
  for (let i = props.tabs.length - 1; i >= 0; i--) {
    if (props.tabs[i].type !== 'chat') return props.tabs[i].id
  }
  return null
}

function onBarReorderDragover(e: DragEvent) {
  // 栏根第二落点（F8「移到最后」）：只认 reorder MIME，工作区文件拖拽由 onBarDragOver 处理
  const dt = e.dataTransfer
  if (!dt || !dt.types.includes(TAB_REORDER_MIME)) return
  // 指针在某页签上时由 tab-item 级 handler 负责（chat 在其内早退、保持禁止光标），栏根不接管——
  // 否则冒泡上来的 dragover 会把页签级指示线覆盖成「末位 after」
  if ((e.target as HTMLElement | null)?.closest?.('.tab-item')) return
  // 跨 Pane 拖拽：目标 Pane 只有 chat 时 lastNonChatTabId() 为 null 也要接受（§6.3），
  // 栏根空白 = 追加到末尾（moveTabToPane 无锚点分支）
  const drag = readCenterTabDrag()
  if (drag && drag.sourcePaneId !== (props.paneId ?? 'main') && isValidCenterTabDrag(drag, props.sessionKey || '')) {
    e.preventDefault()
    if (dt) dt.dropEffect = 'move'
    crossPaneBarHover.value = true
    return
  }
  const lastId = lastNonChatTabId()
  if (!lastId) return
  e.preventDefault()
  if (dt) dt.dropEffect = 'move'
  reorderHint.value = { tabId: lastId, place: 'after' }
}

function onBarReorderDrop(e: DragEvent) {
  const dt = e.dataTransfer
  if (!dt || !dt.types.includes(TAB_REORDER_MIME)) return
  // 页签上的 drop 由 onTabDrop 处理（chat 早退后不在此兜底，保持「chat 不可落」口径）
  if ((e.target as HTMLElement | null)?.closest?.('.tab-item')) return
  const drag = readCenterTabDrag()
  if (isValidCenterTabDrag(drag, props.sessionKey || '') && drag.sourcePaneId !== (props.paneId ?? 'main')) {
    // 跨 Pane 追加（§6.3 落点 2：目标 Pane 只有 chat 时也接受）
    emit('move-to-pane', { tabId: drag.tabId, fromPaneId: drag.sourcePaneId, toPaneId: props.paneId ?? 'main' })
  } else {
    const lastId = lastNonChatTabId()
    if (lastId && draggingTabId.value) emit('reorder', draggingTabId.value, lastId, 'after')
  }
  draggingTabId.value = null
  reorderHint.value = null
  crossPaneBarHover.value = false
  clearCenterTabDrag()
  // preventDefault 已由相邻的 @drop.prevent="onBarDrop" 覆盖
}

/** 拖拽在别处松手 / Esc 取消时栏上不再收到任何事件，全局 dragend 兜底清高亮（防 is-drag-over 卡死） */
function onWindowDragEnd() {
  barDragOver.value = false
}

function onContextMenu(e: MouseEvent, tab: Tab) {
  if (tab.type === 'chat') return
  const trigger = e.currentTarget instanceof HTMLElement ? e.currentTarget : null
  contextTriggerEl = trigger
  if (trigger && e.clientX === 0 && e.clientY === 0) {
    // 键盘唤起（Shift+F10 / 菜单键）坐标通常为 0,0：定位到触发页签下方
    const rect = trigger.getBoundingClientRect()
    contextMenu.x = rect.left + 4
    contextMenu.y = rect.bottom + 4
  } else {
    contextMenu.x = e.clientX
    contextMenu.y = e.clientY
  }
  contextMenu.tabId = tab.id
  contextMenu.visible = true
}

watch(() => [contextMenu.visible, contextMenu.x, contextMenu.y] as const, async ([vis, px, py]) => {
  if (!vis) return
  adjustedX.value = px
  adjustedY.value = py
  await nextTick()
  const el = menuRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  const margin = 4
  let nx = px
  let ny = py
  if (px + rect.width > window.innerWidth - margin) {
    nx = Math.max(margin, window.innerWidth - rect.width - margin)
  }
  if (py + rect.height > window.innerHeight - margin) {
    ny = Math.max(margin, window.innerHeight - rect.height - margin)
  }
  adjustedX.value = nx
  adjustedY.value = ny
  // 打开后聚焦首个菜单项，支持 ↑↓ / Enter / Space 操作
  el.querySelector<HTMLElement>('.context-menu-item')?.focus()
})

function hideContextMenu(restoreFocus = false) {
  contextMenu.visible = false
  if (restoreFocus) contextTriggerEl?.focus()
}

function onMenuKeydown(e: KeyboardEvent) {
  if (e.key === 'Tab') {
    e.preventDefault()
    hideContextMenu(true)
    return
  }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  const items = Array.from(menuRef.value?.querySelectorAll<HTMLElement>('.context-menu-item') ?? [])
  if (items.length === 0) return
  e.preventDefault()
  const current = items.indexOf(document.activeElement as HTMLElement)
  const next = e.key === 'ArrowDown'
    ? (current + 1) % items.length
    : (current - 1 + items.length) % items.length
  items[next]?.focus()
}

/** 点击菜单外关闭右键菜单。首击只关菜单不穿透（原生菜单语义）：capture 吞掉该 click，
 *  避免先冒泡触发菜单下方元素（如误切 tab）再关菜单。 */
function onGlobalClick(e: MouseEvent) {
  if (!contextMenu.visible) return
  const target = e.target instanceof Element ? e.target : null
  if (target && target.closest('.tab-context-menu')) return
  e.preventDefault()
  e.stopPropagation()
  hideContextMenu()
}

/** Tab 栏自身滚动时关闭。对话区随 Agent 执行贴底滚动不关。 */
function onWindowScroll(e: Event) {
  if (!shouldDismissContextMenuForScroll(e.target, barEl.value)) return
  hideContextMenu()
}

/** Esc 关闭右键菜单并回焦触发页签。 */
function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && contextMenu.visible) hideContextMenu(true)
}

onMounted(() => {
  document.addEventListener('click', onGlobalClick, true)
  window.addEventListener('scroll', onWindowScroll, true)
  document.addEventListener('dragend', onWindowDragEnd)
  document.addEventListener('keydown', onGlobalKeydown)
})
onUnmounted(() => {
  document.removeEventListener('click', onGlobalClick, true)
  window.removeEventListener('scroll', onWindowScroll, true)
  document.removeEventListener('dragend', onWindowDragEnd)
  document.removeEventListener('keydown', onGlobalKeydown)
})
</script>

<style scoped>
.center-tab-bar {
  display: flex;
  align-items: stretch;
  height: 36px;
  min-height: 36px;
  border-bottom: 1px solid var(--panel-line);
  /* 栏底用面板底色（暖灰），激活页签用 --panel-surface（白）浮起：
     此前栏底与激活页签都是 #ffffff，亮色下激活态等于没有、且 hover 比 active 更重。 */
  background: var(--panel-bg);
  overflow-x: auto;
  scrollbar-width: none;
}

.center-tab-bar::-webkit-scrollbar {
  display: none;
}

.center-tab-bar.is-drag-over {
  background: var(--aw-primary-soft);
  box-shadow: inset 0 0 0 2px var(--aw-primary-line);
}

.tab-item {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 0 14px;
  font-size: var(--aw-text-caption);
  color: var(--panel-muted);
  cursor: pointer;
  white-space: nowrap;
  border-right: 1px solid var(--panel-line);
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease;
  user-select: none;
  position: relative;
}

.tab-item:hover {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.tab-item.active {
  color: var(--panel-ink);
  background: var(--panel-surface);
}

.tab-item:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--aw-primary-ring);
}

.tab-item.active::after {
  content: '';
  position: absolute;
  bottom: 0;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--aw-primary);
}

/* 页签重排插入指示线（仅 reorder MIME 拖拽期间渲染；drop-after 与 active 下划线同用 ::after，
   需显式复位 left/height，否则激活页签上的插入线被 under-constrain 到左上角） */
.tab-item.drop-before::before,
.tab-item.drop-after::after {
  content: '';
  position: absolute;
  top: 4px;
  bottom: 4px;
  width: 2px;
  border-radius: 1px;
  background: var(--aw-primary);
}

.tab-item.drop-before::before {
  left: -1px;
}

.tab-item.drop-after::after {
  left: auto;
  height: auto;
  right: -1px;
}

.tab-icon-wrap {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

/* 待审批（橙）/ 待回答（紫）角标：色板与左侧任务栏 status-pill.waiting/.question 一致；
   底色描边保证激活（白底）与非激活（暖灰底）页签上均可辨。 */
.tab-pending-dot {
  position: absolute;
  top: -3px;
  right: -4px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  pointer-events: none;
  box-shadow: 0 0 0 2px var(--panel-bg);
}

.tab-pending-dot.approval {
  background: var(--panel-amber);
}

.tab-pending-dot.question {
  background: var(--panel-violet);
}

.tab-item.active .tab-pending-dot {
  box-shadow: 0 0 0 2px var(--panel-surface);
}

@media (prefers-reduced-motion: no-preference) {
  .tab-pending-dot {
    animation: tab-pending-breath 1.6s ease-in-out infinite;
  }
}

@keyframes tab-pending-breath {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.45; }
}

.tab-icon {
  font-size: 14px;
  flex-shrink: 0;
}

.tab-icon-side-task,
.tab-icon-subagent {
  font-size: 15px;
  opacity: 0.78;
  transition: opacity var(--aw-motion-fast) ease;
}

.tab-icon-side-task {
  color: var(--tab-side-task);
}

.tab-icon-subagent {
  color: var(--tab-subagent);
}

.tab-item:hover .tab-icon-side-task,
.tab-item.active .tab-icon-side-task,
.tab-item:hover .tab-icon-subagent,
.tab-item.active .tab-icon-subagent {
  opacity: 1;
}

.chrome-mark {
  width: 14px;
  height: 14px;
  display: block;
}

.tab-title {
  max-width: clamp(96px, 14vw, 200px);
  overflow: hidden;
  text-overflow: ellipsis;
}

.tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border: none;
  background: transparent;
  border-radius: var(--aw-radius-xs);
  color: var(--panel-muted);
  cursor: pointer;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
}

.tab-item:hover .tab-close,
.tab-item:focus-within .tab-close,
.tab-close:focus-visible {
  opacity: 1;
}

.tab-close:hover {
  background: var(--panel-hover-strong);
  color: var(--panel-ink);
}

.tab-close:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

/* Mobile / touch: no reliable hover — keep close button visible */
@media (max-width: 768px), (hover: none) {
  .tab-close {
    opacity: 1;
  }
}
</style>
