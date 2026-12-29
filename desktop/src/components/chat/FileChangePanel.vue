<template>
  <div class="file-change-panel" v-if="changes.length > 0">
    <div
      class="file-change-header"
      role="button"
      tabindex="0"
      :aria-expanded="isExpanded"
      @click="toggleExpanded"
      @keydown.enter.prevent="toggleExpanded"
      @keydown.space.prevent="toggleExpanded"
    >
      <div class="file-change-info">
        <el-icon class="file-change-icon" :size="14"><Document /></el-icon>
        <span class="file-change-label">文件变更 ({{ mergedChanges.length }})</span>
      </div>
      <el-icon
        class="expand-icon"
        :class="{ expanded: isExpanded }"
      ><ArrowDown /></el-icon>
    </div>
    <div v-if="isExpanded" class="file-change-body">
      <div
        v-for="change in displayChanges"
        :key="change.path"
        class="file-change-item"
        @click="handleFileClick(change)"
        @contextmenu.prevent="handleContextmenu($event, change)"
      >
        <div class="file-path-row">
          <span class="file-type-badge" :class="changeTypeClass(change.type)">
            {{ changeTypeLabel(change.type) }}
          </span>
          <span class="file-path" :title="change.path">{{ change.displayPath }}</span>
        </div>
        <div class="file-stats">
          <span v-if="isLoading(change)" class="stat-loading" role="status" aria-label="加载文件变更详情">
            <el-icon class="is-loading" :size="12"><Loading /></el-icon>
          </span>
          <span v-if="change.linesAdded > 0" class="stat-added">+{{ change.linesAdded }}</span>
          <span v-if="change.linesDeleted > 0" class="stat-deleted">-{{ change.linesDeleted }}</span>
        </div>
      </div>
    </div>
  </div>

  <GitContextMenu
    :visible="ctxMenu.visible"
    :x="ctxMenu.x"
    :y="ctxMenu.y"
    :show-open-in-finder="executionMode !== 'CLOUD' && canOpenInFinder"
    :show-download-actions="executionMode === 'CLOUD'"
    :show-add-to-side-chat="true"
    @hide="ctxMenu.visible = false"
    @copy-absolute="handleCopyAbsolute"
    @copy-relative="handleCopyRelative"
    @open-in-finder="handleOpenInFinder"
    @add-to-chat="handleAddToChat"
    @add-to-side-chat="handleAddToSideChat"
    @download-file="handleDownloadFile"
  />

  <DownloadLinkDialog
    :visible="downloadDialog.visible"
    :url="downloadDialog.url"
    :file-name="downloadDialog.fileName"
    @close="downloadDialog.visible = false"
  />
</template>

<script setup lang="ts">
import { ref, computed, reactive, watch, inject, onBeforeUnmount, type Ref } from 'vue'
import { Document, ArrowDown, Loading } from '@element-plus/icons-vue'
import type { FileChange } from '../../types/chat'
import type { CenterPaneId } from '../../types/file-browser'
import { useSessionStore } from '../../stores/session'
import { useCenterTabs } from '../../composables/useCenterTabs'
import { toRelativeWorkspacePath, resolveWorkspaceFilePath } from '../../utils/workspace-path'
import { mapFileChange } from '../../utils/chatMessage'
import { fetchFileChangeDetails } from '../../api/session-messages'
import GitContextMenu from '../task/GitContextMenu.vue'
import DownloadLinkDialog from '../common/DownloadLinkDialog.vue'
import { copyText } from '../../utils/clipboard'
import { ElMessage } from 'element-plus'
import { isWechatBrowser } from '../../utils/user-agent'
import { isAndroidCapacitor } from '../../utils/capacitor'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'

const props = defineProps<{
  changes: FileChange[]
  mode?: 'realtime' | 'history'
  /**
   * 变更数据所属会话（历史摘要模式按 id 懒加载详情用）。
   * 不能用 sessionStore.activeSessionId 代替：Fork 预览时真实会话尚未创建，
   * 预览的变更属于来源会话，传错会拿到空数组。
   */
  sessionId?: string
}>()

const sessionStore = useSessionStore()
const activeSessionIdRef = computed(() => sessionStore.activeSessionId)
// 分屏 §8.5：Pane 内打开类 API 落到本 Pane；非 Pane 上下文跟随焦点 Pane
const centerPaneId = inject<CenterPaneId | undefined>('centerPaneId', undefined)
const { openDiffTab, setActivePane } = useCenterTabs(activeSessionIdRef, centerPaneId)

const executionMode = inject<string>('executionMode', 'CLOUD')
const canOpenInFinder = typeof window !== 'undefined' && !!window.electronAPI?.showItemInFolder
// TaskView provide 的是 ComputedRef，inject 拿到的是 Ref 本身，需取 .value
const fileProviderRef = inject<Ref<WorkspaceFileProvider | null>>('fileProvider', ref(null))
const addFileToChat = inject<(filePath: string) => void>('addFileToChat', () => {})
const addFileToSideChat = inject<(filePath: string) => void>('addFileToSideChat', () => {})

type MergedChange = FileChange & {
  displayPath: string
  /** 组内原始变更记录 id（消息顺序 + id 升序），懒加载详情按此顺序重放合并 */
  changeIds: number[]
  /** 整组都是 UNSUPPORTED：没有文本内容可加载，点击直接打开 */
  allUnsupported: boolean
}

const mergedChanges = computed((): MergedChange[] => {
  const byPath: Record<string, MergedChange> = {}
  for (const c of props.changes) {
    const existing = byPath[c.path]
    if (existing) {
      existing.linesAdded += c.linesAdded
      existing.linesDeleted += c.linesDeleted
      if (c.type === 'CREATED') existing.type = 'CREATED'
      if (c.id != null) existing.changeIds.push(c.id)
      existing.allUnsupported = existing.allUnsupported && c.diffMode === 'UNSUPPORTED'
      // 摘要行内容字段刻意缺失：整组不参与 mergeDiff（会把内容覆盖成 undefined）。
      // 混合通道（实时/旧接口）仍沿用原合并逻辑。
      if (existing.contentOmitted === true || c.contentOmitted === true) {
        existing.contentOmitted = true
        // 整组 UNSUPPORTED 点击时不走 mergeDiff：原因文案按最后一条 UNSUPPORTED 对齐 full 模式
        if (c.diffMode === 'UNSUPPORTED') existing.diffUnavailableReason = c.diffUnavailableReason
      } else {
        mergeDiff(existing, c)
      }
    } else {
      byPath[c.path] = {
        ...c,
        displayPath: c.path,
        changeIds: c.id != null ? [c.id] : [],
        allUnsupported: c.diffMode === 'UNSUPPORTED',
      }
    }
  }
  return Object.values(byPath)
})

/**
 * ≤4 个文件默认展开，超过则默认折叠。
 * 必须 watch 数量变化：面板常在变更较少时挂载，后续追加文件时需重新套用默认策略；
 * 用户手动切换后不再覆盖。
 */
const userToggled = ref(false)
const isExpanded = ref(true)

watch(
  () => mergedChanges.value.length,
  (count) => {
    if (!userToggled.value) {
      isExpanded.value = count <= 4
    }
  },
  { immediate: true }
)

function toggleExpanded() {
  userToggled.value = true
  isExpanded.value = !isExpanded.value
}

const workspace = computed(() => sessionStore.activeSession?.workspace)

const displayChanges = computed((): MergedChange[] => {
  const ws = workspace.value
  return mergedChanges.value.map(c => ({
    ...c,
    displayPath: ws ? toRelativeWorkspacePath(ws, c.path) : c.path
  }))
})

// ===== 摘要变更按需加载完整 diff（2026-12-23 message_file_change 慢查询优化） =====

/** 已加载的完整 diff：key = 组内变更 id（排序拼接）。只活在本面板实例内，会话切换即失效。 */
const detailCache = new Map<string, FileChange>()
/** path → 当前在途请求 token（用于 loading 展示与防重复点击） */
const loadingTokens = reactive<Record<string, number>>({})
/** 点击序号：晚到响应不得覆盖后一次点击 */
let clickSeq = 0
/** 会话代次：props.sessionId 变化（切换会话 / 预览来源变化）后旧响应作废 */
let detailGeneration = 0
const DETAIL_BATCH_SIZE = 20

function isLoading(change: MergedChange): boolean {
  return loadingTokens[change.path] != null
}

function groupCacheKey(changeIds: number[]): string {
  return [...changeIds].sort((a, b) => a - b).join(',')
}

function displayPathOf(path: string): string {
  const ws = workspace.value
  return ws ? toRelativeWorkspacePath(ws, path) : path
}

function openChangeTab(change: FileChange) {
  const displayPath = displayPathOf(change.path)
  const title = displayPath.split(/[/\\]/).pop() || displayPath
  openDiffTab({ ...change, path: displayPath }, `${title} (变更)`)
}

/** 详情接口按 id 分批读取（接口上限 50，单条最坏约 1MB，这里每批 20 控制响应体）。 */
async function fetchChangeDetailBatches(sessionId: string, changeIds: number[]): Promise<FileChange[]> {
  const fetched: FileChange[] = []
  for (let start = 0; start < changeIds.length; start += DETAIL_BATCH_SIZE) {
    const batch = changeIds.slice(start, start + DETAIL_BATCH_SIZE)
    const { data } = await fetchFileChangeDetails(sessionId, batch)
    if (!Array.isArray(data)) continue
    for (const row of data) {
      if (row != null && typeof row === 'object') fetched.push(mapFileChange(row as Record<string, unknown>))
    }
  }
  return fetched
}

/**
 * 按组内原始 id 顺序重放合并，结果与全量模式（后端一次返回完整 diff）等价；
 * 统计值 / 变更类型沿用摘要分组的聚合结果，避免与面板展示不一致。
 */
function mergeGroupDetail(group: MergedChange, fetched: FileChange[]): FileChange | null {
  const byId = new Map<number, FileChange>()
  for (const item of fetched) {
    if (item.id != null) byId.set(item.id, item)
  }
  let merged: FileChange | null = null
  for (const id of group.changeIds) {
    const item = byId.get(id)
    if (item == null) continue
    if (merged == null) merged = { ...item }
    else mergeDiff(merged, item)
  }
  if (merged == null) return null
  return {
    ...merged,
    path: group.path,
    type: group.type,
    linesAdded: group.linesAdded,
    linesDeleted: group.linesDeleted,
  }
}

function withGroupStats(group: MergedChange, detail: FileChange): FileChange {
  return {
    ...detail,
    path: group.path,
    type: group.type,
    linesAdded: group.linesAdded,
    linesDeleted: group.linesDeleted,
  }
}

watch(
  () => props.sessionId,
  () => {
    detailGeneration++
    detailCache.clear()
    for (const key of Object.keys(loadingTokens)) delete loadingTokens[key]
  },
)

onBeforeUnmount(() => { detailGeneration++ })

// ===== 右键菜单（与文件 Tab / Git 变更列表一致） =====
const ctxMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  change: null as MergedChange | null,
})

const downloadDialog = reactive({
  visible: false,
  url: '',
  fileName: '',
})

function handleContextmenu(e: MouseEvent, change: MergedChange) {
  ctxMenu.x = e.clientX
  ctxMenu.y = e.clientY
  ctxMenu.change = change
  ctxMenu.visible = true
}

function handleCopyAbsolute() {
  if (!ctxMenu.change) return
  copyText(resolveWorkspaceFilePath(workspace.value || '', ctxMenu.change.path))
}

function handleCopyRelative() {
  if (!ctxMenu.change) return
  copyText(ctxMenu.change.displayPath)
}

function handleOpenInFinder() {
  if (!ctxMenu.change) return
  if (!canOpenInFinder) {
    ElMessage.info('当前环境不支持在文件管理器中打开')
    return
  }
  window.electronAPI?.showItemInFolder?.(resolveWorkspaceFilePath(workspace.value || '', ctxMenu.change.path))
}

function handleAddToChat() {
  if (!ctxMenu.change) return
  addFileToChat(ctxMenu.change.path)
}

function handleAddToSideChat() {
  if (!ctxMenu.change) return
  // 分屏时边路任务开在文件变更所在 Pane，避免焦点还在另一屏
  if (centerPaneId) setActivePane(centerPaneId)
  addFileToSideChat(ctxMenu.change.path)
}

async function handleDownloadFile() {
  const change = ctxMenu.change
  if (!change) return
  const fileProvider = fileProviderRef.value
  if (!fileProvider?.downloadFile) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  const fileName = change.path.split(/[/\\]/).pop() || change.path
  try {
    const result = await fileProvider.downloadFile(change.path, fileName)
    if (result.ok) {
      if ((isWechatBrowser() || isAndroidCapacitor()) && result.url) {
        // 微信浏览器和安卓 WebView 可能阻止 Blob 自动下载，显示可鉴权的下载链接
        downloadDialog.url = result.url
        downloadDialog.fileName = fileName
        downloadDialog.visible = true
      } else {
        ElMessage.success(`已触发下载：${fileName}`)
      }
    } else {
      ElMessage.error(result.error || '下载失败')
      if (result.url) {
        downloadDialog.url = result.url
        downloadDialog.fileName = fileName
        downloadDialog.visible = true
      }
    }
  } catch (e: any) {
    ElMessage.error(e?.message || '下载失败')
  }
}

function changeTypeLabel(type: string): string {
  switch ((type || '').toUpperCase()) {
    case 'CREATED': return '新建'
    case 'MODIFIED': return '修改'
    case 'DELETED': return '删除'
    case 'RENAMED': return '重命名'
    case 'COPIED': return '复制'
    default: return type || '变更'
  }
}

function changeTypeClass(type: string): string {
  switch ((type || '').toUpperCase()) {
    case 'CREATED': return 'created'
    case 'DELETED': return 'deleted'
    case 'RENAMED':
    case 'COPIED': return 'renamed'
    default: return 'modified'
  }
}

function mergeDiff(target: FileChange, incoming: FileChange) {
  if (!incoming.diffMode) return
  if (!target.diffMode) {
    target.diffMode = incoming.diffMode
    target.beforeContent = incoming.beforeContent
    target.afterContent = incoming.afterContent
    target.patchContent = incoming.patchContent
    target.patchTruncated = incoming.patchTruncated
    target.diffUnavailableReason = incoming.diffUnavailableReason
    return
  }

  if (target.diffMode === 'SNAPSHOT' && incoming.diffMode === 'SNAPSHOT') {
    target.afterContent = incoming.afterContent
    target.patchTruncated = Boolean(target.patchTruncated || incoming.patchTruncated)
    return
  }

  if (target.diffMode === 'PATCH' || incoming.diffMode === 'PATCH') {
    target.diffMode = 'PATCH'
    target.patchContent = [target.patchContent, incoming.patchContent].filter(Boolean).join('\n')
    target.beforeContent = undefined
    target.afterContent = undefined
    target.patchTruncated = Boolean(target.patchTruncated || incoming.patchTruncated)
    return
  }

  if (incoming.diffMode === 'UNSUPPORTED') {
    target.diffMode = 'UNSUPPORTED'
    target.diffUnavailableReason = incoming.diffUnavailableReason
  }
}

async function handleFileClick(change: MergedChange) {
  const session = sessionStore.activeSession
  if (!session) return

  const canOpen = session.executionMode === 'CLOUD'
    ? !!sessionStore.activeSessionId
    : !!session.workspace
  if (!canOpen) return

  // 历史摘要项：按 id 懒加载完整 diff；实时 / 旧接口 / 整组 UNSUPPORTED 仍直接打开
  if (change.contentOmitted === true && !change.allUnsupported) {
    const sessionId = props.sessionId ?? ''
    if (sessionId !== '' && change.changeIds.length > 0) {
      // 同一路径已在加载：防重复点击直接忽略（loading 已展示）
      if (loadingTokens[change.path] != null) return
      const cacheKey = groupCacheKey(change.changeIds)
      const cached = detailCache.get(cacheKey)
      if (cached != null) {
        openChangeTab(withGroupStats(change, cached))
        return
      }
      const token = ++clickSeq
      const generation = detailGeneration
      loadingTokens[change.path] = token
      try {
        const fetched = await fetchChangeDetailBatches(sessionId, change.changeIds)
        // 切会话 / 后一次点击：晚到响应直接丢弃，不得覆盖后打开的 tab
        if (generation !== detailGeneration || token !== clickSeq) return
        const merged = mergeGroupDetail(change, fetched)
        if (merged == null) {
          ElMessage.error('文件变更详情已失效，请刷新会话后重试')
          return
        }
        detailCache.set(cacheKey, merged)
        openChangeTab(merged)
        return
      } catch {
        if (generation === detailGeneration && token === clickSeq) {
          ElMessage.error('文件变更加载失败，请重试')
        }
      } finally {
        if (loadingTokens[change.path] === token) delete loadingTokens[change.path]
      }
      // 懒加载异常已提示，不再直接打开空 diff
      return
    }
  }

  const title = change.displayPath.split(/[/\\]/).pop() || change.displayPath
  openDiffTab({ ...change, path: change.displayPath }, `${title} (变更)`)
}
</script>

<style scoped>
.file-change-panel {
  margin: 8px 0;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  overflow: hidden;
}

.file-change-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  cursor: pointer;
  user-select: none;
  background: var(--aw-canvas-parchment);
  transition: background 0.15s;
}

.file-change-header:hover {
  background: var(--aw-divider-soft);
}

.file-change-info {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.file-change-icon {
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

.file-change-label {
  font-size: var(--aw-text-caption);
  color: var(--aw-ink-muted-48);
  font-weight: 500;
}

.expand-icon {
  color: var(--aw-ink-muted-48);
  transition: transform 0.2s;
  font-size: 12px;
  flex-shrink: 0;
  transform: rotate(-90deg);
}

.expand-icon.expanded {
  transform: rotate(0deg);
}

.file-change-body {
  border-top: 1px solid var(--aw-divider-soft);
}

.file-change-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  gap: 12px;
  cursor: pointer;
  transition: background 0.15s;
}

.file-change-item:hover {
  background: var(--aw-canvas-parchment);
}

.file-change-item:not(:last-child) {
  border-bottom: 1px solid var(--aw-divider-soft);
}

.file-path-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
}

.file-type-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 3px;
  font-weight: 500;
  flex-shrink: 0;
  line-height: 1.4;
}

.file-type-badge.created {
  color: var(--aw-success);
}

.file-type-badge.modified {
  color: var(--aw-warning);
}

.file-type-badge.deleted {
  color: var(--aw-danger);
}

.file-type-badge.renamed {
  color: var(--aw-primary);
}

.file-path {
  font-size: 12px;
  color: var(--aw-ink);
  font-family: var(--aw-font-mono, 'SF Mono', Monaco, Consolas, monospace);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-stats {
  display: flex;
  gap: 8px;
  flex-shrink: 0;
  font-size: 12px;
  font-family: var(--aw-font-mono, 'SF Mono', Monaco, Consolas, monospace);
  font-weight: 500;
}

.stat-added {
  color: var(--aw-success);
}

.stat-loading {
  display: inline-flex;
  align-items: center;
  color: var(--aw-ink-muted-48);
}

.stat-deleted {
  color: var(--aw-danger);
}
</style>
