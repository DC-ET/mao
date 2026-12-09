<template>
  <div class="center-pane">
    <!-- 单 Pane 保留「多于 1 个 Tab 才显示栏」的既有条件；双 Pane 恒显（§5.3：栏是拖拽 / 移动入口） -->
    <CenterTabBar
      v-if="splitActive || tabs.length > 1"
      :agent-id="agentId"
      :agent-name="agentName"
      :tabs="tabs"
      :active-tab-id="activeTabId"
      :pane-id="paneId"
      :session-key="sessionKey"
      :split-active="splitActive"
      v-bind="tabBarListeners"
    />
    <CenterTabContainer
      :tabs="tabs"
      :active-tab-id="activeTabId"
      :session-id="sessionId"
      :pane-id="paneId"
      :file-provider="fileProvider"
      :git-provider="gitProvider"
      :execution-mode="executionMode"
      :workspace="workspace"
      :agent-running="agentRunning"
      v-bind="containerListeners"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * Pane 薄组合（分屏方案 §5.1）：TabBar + Container 的静态拼装层。
 * 事件不经此转发——宿主事件处理器经 $attrs 按前缀拆分到两个子组件，
 * 避免逐个重发 20+ 个事件。
 */
import { computed, provide, useAttrs } from 'vue'
import CenterTabBar from './CenterTabBar.vue'
import CenterTabContainer from './CenterTabContainer.vue'
import type { Tab, CenterPaneId } from '../../types/file-browser'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'
import type { WorkspaceGitProvider } from '../../composables/workspace-git-provider'

defineOptions({ inheritAttrs: false })

const attrs = useAttrs()

// Pane 上下文（分屏 §8.5）：Pane 内组件（FileViewer / FileDiffViewer / ToolCallCard /
// MessageBubble / FileChangePanel）inject 后传给 useCenterTabs，打开类 API 落到本 Pane；
// TopNav 等全局入口在 Pane 外，inject 到 undefined → 跟随焦点 Pane（不传 paneId）。
const centerPaneProps = defineProps<{
  paneId: CenterPaneId
  tabs: Tab[]
  activeTabId: string
  agentId?: string | null
  agentName?: string | null
  sessionId: string
  fileProvider: WorkspaceFileProvider | null
  gitProvider: WorkspaceGitProvider | null
  executionMode?: string
  workspace?: string
  agentRunning?: boolean
  splitActive?: boolean
  sessionKey?: string
}>()

provide<CenterPaneId>('centerPaneId', centerPaneProps.paneId)

/** onXxx 监听器按目标拆分：open-* / add-* / paths / tree / locate / git-* / use-for / workspace-file-drop → Container；
 *  activate / close / reorder / move-to-* / split → TabBar（open-git-diff 两边都要，双向绑定）。 */
const CONTAINER_PREFIXES = [
  'onOpen', 'onAdd', 'onPathsChanged', 'onTreeRefresh', 'onLocateInTree',
  'onGitChanged', 'onUseForNewTask', 'onWorkspaceFileDrop',
] as const

const containerListeners = computed(() => {
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(attrs)) {
    if (!key.startsWith('on')) continue
    const lower = key.toLowerCase()
    const isContainer = CONTAINER_PREFIXES.some(p => lower.startsWith(p.toLowerCase()))
      || lower === 'onopencommitdiff' || lower === 'onopenbranchdiff'
    if (isContainer) out[key] = val
  }
  return out
})

const tabBarListeners = computed(() => {
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(attrs)) {
    if (!key.startsWith('on')) continue
    const lower = key.toLowerCase()
    const isTabBar = ['onactivate', 'onclose', 'oncloseall', 'oncloseothers', 'oncloseright', 'onreorder', 'onmovetopane', 'onmovetootherpane'].includes(lower)
      || lower === 'onopengitdiff' || lower === 'onworkspacefiledrop'
    if (isTabBar) out[key] = val
  }
  return out
})
</script>

<style scoped>
.center-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
</style>
