<template>
  <div
    ref="rootEl"
    class="file-manager-panel"
    tabindex="0"
    @keydown="onKeydown"
  >
    <div class="fm-header">
      <el-input
        v-model="searchQuery"
        class="fm-search"
        size="small"
        placeholder="搜索整个工作区"
        clearable
        :prefix-icon="Search"
        @keydown.esc="searchQuery = ''"
      />
      <div class="fm-header-actions">
        <el-radio-group :model-value="viewMode" size="small" @update:model-value="setViewMode">
          <el-radio-button value="grid" title="图标视图"><el-icon><Grid /></el-icon></el-radio-button>
          <el-radio-button value="list" title="列表视图"><el-icon><List /></el-icon></el-radio-button>
        </el-radio-group>
        <el-dropdown size="small" trigger="click" @command="onSortCommand">
          <button class="fm-icon-btn" title="排序">
            <el-icon><Sort /></el-icon>
          </button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item :command="{ field: 'name' }">
                <span>按名称</span>
                <el-icon v-if="sortBy === 'name'" class="fm-sort-flag"><CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else /></el-icon>
              </el-dropdown-item>
              <el-dropdown-item :command="{ field: 'size' }">
                <span>按大小</span>
                <el-icon v-if="sortBy === 'size'" class="fm-sort-flag"><CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else /></el-icon>
              </el-dropdown-item>
              <el-dropdown-item :command="{ field: 'mtime' }">
                <span>按修改时间</span>
                <el-icon v-if="sortBy === 'mtime'" class="fm-sort-flag"><CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else /></el-icon>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <button class="fm-icon-btn" title="刷新" :disabled="loading" @click="handleRefresh">
          <el-icon><Refresh /></el-icon>
        </button>
      </div>
    </div>

    <div class="fm-nav-row">
      <button class="fm-icon-btn" title="后退" :disabled="!canGoBack" @click="goBack">
        <el-icon><ArrowLeft /></el-icon>
      </button>
      <button class="fm-icon-btn" title="前进" :disabled="!canGoForward" @click="goForward">
        <el-icon><ArrowRight /></el-icon>
      </button>
      <div class="fm-breadcrumb">
        <span class="fm-crumb" :class="{ active: currentDir === '' }" role="button" tabindex="0" @click="navigateTo('')" @keydown.enter.prevent="navigateTo('')" @keydown.space.prevent="navigateTo('')">工作区</span>
        <template v-for="seg in breadcrumbs" :key="seg.path">
          <span class="fm-crumb-sep">/</span>
          <span class="fm-crumb" :class="{ active: seg.path === currentDir }" role="button" tabindex="0" @click="navigateTo(seg.path)" @keydown.enter.prevent="navigateTo(seg.path)" @keydown.space.prevent="navigateTo(seg.path)">{{ seg.name }}</span>
        </template>
      </div>
    </div>

    <div
      class="fm-body"
      v-loading="loading || searching"
      @dragover.prevent="onBodyDragOver"
      @drop.prevent="onBodyDrop"
      @contextmenu.prevent="onBlankContextMenu"
    >
      <template v-if="searchResults">
        <div v-if="searchError" class="fm-empty"><p>{{ searchError }}</p></div>
        <div v-else-if="searchResults.length === 0" class="fm-empty"><p>无匹配文件</p></div>
        <template v-else>
          <div v-if="searchTruncated" class="fm-hint">匹配较多，仅显示前 {{ searchResults.length }} 条</div>
          <div class="fm-search-list">
            <div
              v-for="entry in searchResults"
              :key="entry.path"
              class="fm-search-row"
              role="button"
              tabindex="0"
              @click="jumpToSearchResult(entry)"
              @keydown.enter.prevent="jumpToSearchResult(entry)"
              @keydown.space.prevent="jumpToSearchResult(entry)"
            >
              <el-icon class="fm-row-icon"><Document /></el-icon>
              <span class="fm-search-name">{{ entry.name }}</span>
              <span class="fm-search-path">{{ entry.path }}</span>
            </div>
          </div>
        </template>
      </template>
      <template v-else-if="error">
        <div class="fm-empty">
          <p>{{ error }}</p>
          <button class="fm-text-btn" @click="handleRefresh">重试</button>
        </div>
      </template>
      <template v-else-if="!loading && sortedEntries.length === 0 && !creating">
        <div class="fm-empty">
          <el-icon :size="40"><FolderOpened /></el-icon>
          <p>空目录</p>
          <p v-if="directoryReadOnly" class="fm-empty-hint">这个库还没有经验文档</p>
          <p v-else class="fm-empty-hint">拖拽文件到此处上传，或右键新建</p>
        </div>
      </template>
      <template v-else>
        <FileManagerGrid
          v-if="viewMode === 'grid'"
          :entries="sortedEntries"
          :selected-paths="selectedList"
          :renaming-path="renamingPath"
          :creating="creating"
          :drop-target-path="dropTargetPath"
          :read-only="directoryReadOnly"
          :workspace-root="workspaceRoot"
          :provider="provider"
          @open="handleOpen"
          @contextmenu="openContextMenu"
          @toggle-select="onToggleSelect"
          @commit-rename="commitRename"
          @commit-create="commitCreate"
          @cancel-edit="cancelDraft"
          @item-dragstart="onItemDragstart"
          @folder-dragover="dropTargetPath = $event"
          @folder-dragleave="dropTargetPath = ''"
          @folder-drop="onFolderDrop"
        />
        <FileManagerList
          v-else
          :entries="sortedEntries"
          :selected-paths="selectedList"
          :renaming-path="renamingPath"
          :creating="creating"
          :drop-target-path="dropTargetPath"
          :sort-by="sortBy"
          :sort-order="sortOrder"
          :read-only="directoryReadOnly"
          :workspace-root="workspaceRoot"
          @open="handleOpen"
          @contextmenu="openContextMenu"
          @toggle-select="onToggleSelect"
          @commit-rename="commitRename"
          @commit-create="commitCreate"
          @cancel-edit="cancelDraft"
          @item-dragstart="onItemDragstart"
          @folder-dragover="dropTargetPath = $event"
          @folder-dragleave="dropTargetPath = ''"
          @folder-drop="onFolderDrop"
          @sort="setSort"
        />
      </template>
    </div>

    <div v-if="directoryReadOnly" class="fm-hint">团队经验库只读。内容由 Agent 写入，修改请到管理后台的 Agent 经验库。</div>

    <div v-if="uploadBatches.length" class="fm-upload-progress">
      <div class="fm-upload-progress-head">
        <span>{{ uploadQueueHeadLabel }}</span>
        <div class="fm-upload-queue-actions">
          <button
            v-if="activeUploadBatch"
            type="button"
            class="fm-text-btn"
            @click="cancelUploadBatch(activeUploadBatch.id)"
          >取消</button>
          <button
            v-if="activeUploadBatch || uploadQueuedCount"
            type="button"
            class="fm-text-btn"
            @click="cancelAllUploads()"
          >全部取消</button>
          <button
            type="button"
            class="fm-text-btn"
            @click="uploadQueueExpanded = !uploadQueueExpanded"
          >{{ uploadQueueExpanded ? '收起' : '列表' }}</button>
        </div>
      </div>
      <el-progress v-if="activeUploadBatch" :percentage="activeUploadBatch.percent" />
      <div v-if="uploadQueueExpanded" class="fm-upload-queue-list">
        <div v-for="batch in uploadBatches" :key="batch.id" class="fm-upload-queue-row">
          <span class="fm-upload-queue-name">
            {{ batch.label }}
            <span class="fm-upload-queue-dir">{{ batch.dir }}</span>
          </span>
          <span class="fm-upload-queue-status">
            {{ uploadStatusText(batch) }}<template v-if="batch.error">：{{ batch.error }}</template>
          </span>
          <span class="fm-upload-queue-row-actions">
            <button
              v-if="batch.status === 'queued' || batch.status === 'uploading'"
              type="button"
              class="fm-text-btn"
              @click="cancelUploadBatch(batch.id)"
            >取消</button>
            <button
              v-if="batch.status === 'failed'"
              type="button"
              class="fm-text-btn"
              @click="retryUploadBatch(batch.id)"
            >重试</button>
            <button
              v-if="isTerminalUpload(batch.status)"
              type="button"
              class="fm-text-btn"
              @click="dismissUploadBatch(batch.id)"
            >关闭</button>
          </span>
        </div>
      </div>
    </div>

    <div class="fm-statusbar">
      <span class="fm-counts">
        共 {{ sortedEntries.length }} 项
        <template v-if="selectedCount > 0"> · 已选 {{ selectedCount }} 项</template>
        <template v-if="clipboardCount > 0"> · 剪贴板 {{ clipboardCount }} 项</template>
      </span>
      <div class="fm-status-actions">
        <button v-if="!directoryReadOnly" class="fm-text-btn" @click="pickUpload(false)"><el-icon><Upload /></el-icon>上传文件</button>
        <button v-if="!directoryReadOnly" class="fm-text-btn" @click="pickUpload(true)"><el-icon><FolderAdd /></el-icon>上传文件夹</button>
        <button v-if="!directoryReadOnly" class="fm-text-btn" @click="beginCreate('file')"><el-icon><DocumentAdd /></el-icon>新建文件</button>
        <button v-if="!directoryReadOnly" class="fm-text-btn" @click="beginCreate('dir')"><el-icon><FolderAdd /></el-icon>新建文件夹</button>
        <button class="fm-text-btn" :disabled="selectedCount === 0 || experienceSelectionLocked" @click="handleDelete"><el-icon><Delete /></el-icon>删除</button>
        <button class="fm-text-btn" :disabled="selectedCount === 0" @click="handleDownload"><el-icon><Download /></el-icon>下载</button>
        <el-dropdown trigger="click" :disabled="selectedCount === 0" @command="onCopyPathCommand">
          <button class="fm-text-btn" :disabled="selectedCount === 0">
            <el-icon><DocumentCopy /></el-icon>复制路径<el-icon><ArrowDown /></el-icon>
          </button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="absolute">复制绝对路径</el-dropdown-item>
              <el-dropdown-item command="relative">复制相对路径</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </div>
    </div>

    <input ref="fileInput" class="fm-hidden-input" type="file" multiple @change="onPickFiles" />
    <input ref="dirInput" class="fm-hidden-input" type="file" multiple webkitdirectory @change="onPickFiles" />

    <FileManagerContextMenu
      :visible="ctxMenu.visible"
      :x="ctxMenu.x"
      :y="ctxMenu.y"
      :entry="ctxMenu.entry"
      :selected-count="selectedCount"
      :can-paste="canPaste && !ctxWritesLocked"
      :writes-locked="ctxWritesLocked"
      @hide="ctxMenu.visible = false"
      @open="handleCtxOpen"
      @create-file="beginCreate('file', ctxTargetDir())"
      @create-dir="beginCreate('dir', ctxTargetDir())"
      @upload-here="pickUpload(false, ctxTargetDir())"
      @rename="handleCtxRename"
      @remove="handleDelete"
      @cut="handleClipboard('cut')"
      @copy="handleClipboard('copy')"
      @paste="handlePaste"
      @download="handleDownload"
      @download-zip="handleDownloadZip"
      @copy-absolute="handleCopyAbsolutePath"
      @copy-relative="handleCopyRelativePath"
      @add-to-chat="handleAddToChat"
      @locate="handleLocate"
      @select-all="selectAll"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, onMounted, reactive, ref, toRef } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  ArrowLeft, ArrowRight, ArrowDown, CaretBottom, CaretTop, Delete, Document, DocumentAdd, DocumentCopy,
  Download, FolderAdd, FolderOpened, Grid, List, Refresh, Search, Sort, Upload,
} from '@element-plus/icons-vue'
import type { FileNode } from '../../types/file-browser'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'
import type { WorkspacePathChange } from '../../utils/workspace-tab-paths'
import { useFileManager } from '../../composables/useFileManager'
import { useFileClipboard } from '../../composables/useFileClipboard'
import { copyText } from '../../utils/clipboard'
import {
  DRAG_PATHS_MIME, canDropTarget, canDropTargetDir, dedupeMoveSources, isValidEntryName, joinRel, parentDirOf, parseDragPaths,
} from '../../utils/file-manager'
import {
  copyWorkspacePath, deleteWorkspacePath, filesFromDataTransfer, filesFromInput, mkdirWorkspace,
  moveWorkspacePath, renameWorkspacePath, writeWorkspaceFile,
  type UploadItem,
} from '../../composables/workspace-file-write'
import {
  enqueueWorkspaceUpload,
  isSameUploadDir,
  useWorkspaceUploadQueue,
  validateWorkspaceUploadItems,
  workspaceUploadScope,
  type WorkspaceUploadBatch,
  type WorkspaceUploadEvent,
} from '../../composables/workspace-upload-queue'
import FileManagerGrid from './FileManagerGrid.vue'
import FileManagerList from './FileManagerList.vue'
import FileManagerContextMenu from './FileManagerContextMenu.vue'

const props = defineProps<{
  sessionId: string
  provider: WorkspaceFileProvider | null
  /** 工作区总览打开时的目录绝对路径。有值时读写都落在这个目录，而不是当前会话。 */
  workspaceRoot?: string
  /** 会话文件管理对应的物理工作区根；只用于把上传队列与左侧文件树归一，不改变请求目标。 */
  queueWorkspaceRoot?: string
}>()

const emit = defineEmits<{
  'open-file': [payload: { path: string; title: string }]
  'add-file-to-chat': [filePath: string]
  'paths-changed': [change: WorkspacePathChange]
  'tree-refresh': []
  'locate-in-tree': [relPath: string]
}>()

const providerRef = toRef(props, 'provider')
const sessionIdRef = toRef(props, 'sessionId')
const fm = useFileManager(providerRef, sessionIdRef)
const {
  numericSessionId, currentDir, entries, loading, error, selectedCount, selectedList,
  viewMode, sortBy, sortOrder, sortedEntries, breadcrumbs, canGoBack, canGoForward,
  searchQuery, searchResults, searching, searchError, searchTruncated,
  renamingPath, creating, dropTargetPath, directoryReadOnly,
  navigateTo, goBack, goForward, refresh, toggleSelect, selectAll, selectOnly,
  beginCreate, beginRename, cancelDraft, setSort, setViewMode, jumpToSearchResult,
} = fm

const clipboard = useFileClipboard()
const clipScope = computed(() => (props.workspaceRoot ? `ws:${props.workspaceRoot}` : ''))
const canPaste = computed(() => clipboard.matches(numericSessionId.value, clipScope.value || undefined))
function ownedRoot(): string | undefined {
  return props.workspaceRoot
}
const clipboardCount = computed(() => (canPaste.value ? clipboard.current?.paths.length ?? 0 : 0))

const physicalUploadRoot = computed(() => props.workspaceRoot || props.queueWorkspaceRoot || undefined)
const uploadScope = computed(() => workspaceUploadScope({
  sessionId: numericSessionId.value,
  workspacePath: ownedRoot(),
  physicalRoot: physicalUploadRoot.value,
}))

let managerRefreshInFlight = false
let managerRefreshPending = false
async function runManagerUploadRefresh() {
  if (managerRefreshInFlight) {
    managerRefreshPending = true
    return
  }
  managerRefreshInFlight = true
  try {
    await refresh()
  } catch {
    // 列表错误已由 useFileManager 落到错误态，不影响上传队列。
  } finally {
    managerRefreshInFlight = false
    if (managerRefreshPending) {
      managerRefreshPending = false
      void runManagerUploadRefresh()
    }
  }
}

function handleUploadQueueEvent(event: WorkspaceUploadEvent) {
  if (event.type !== 'success' && event.type !== 'cancelled-settled') return
  if (!isSameUploadDir(event.batch.dir, currentDir.value)) return
  void runManagerUploadRefresh()
}

const {
  batches: uploadBatches,
  activeBatch: activeUploadBatch,
  queuedCount: uploadQueuedCount,
  cancelBatch: cancelUploadBatch,
  cancelAll: cancelAllUploads,
  retryBatch: retryUploadBatch,
  dismissBatch: dismissUploadBatch,
} = useWorkspaceUploadQueue(uploadScope, { onEvent: handleUploadQueueEvent })
const uploadQueueExpanded = ref(false)

function uploadStatusText(batch: WorkspaceUploadBatch): string {
  switch (batch.status) {
    case 'queued': return '排队中'
    case 'uploading': return '上传中'
    case 'succeeded': return '已完成'
    case 'failed': return '失败'
    case 'skipped': return '已跳过'
    case 'cancelled': return '已取消'
  }
}

function isTerminalUpload(status: WorkspaceUploadBatch['status']): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'skipped' || status === 'cancelled'
}

const activeUploadLabel = computed(() => {
  const active = activeUploadBatch.value
  if (!active) return ''
  const targetSuffix = !isSameUploadDir(active.dir, currentDir.value) ? `（到 ${active.dir}）` : ''
  return `${active.label}${targetSuffix}`
})

const uploadQueueHeadLabel = computed(() => {
  if (activeUploadBatch.value) {
    const queuedSuffix = uploadQueuedCount.value > 0 ? ` · 还有 ${uploadQueuedCount.value} 项排队` : ''
    return `${activeUploadLabel.value}${queuedSuffix}`
  }
  const failed = uploadBatches.value.find((batch) => batch.status === 'failed')
  if (failed) return `${failed.label}：${failed.error || '上传失败'}`
  if (uploadQueuedCount.value > 0) return `还有 ${uploadQueuedCount.value} 项排队`
  const last = uploadBatches.value[uploadBatches.value.length - 1]
  return last ? `${last.label} · ${uploadStatusText(last)}` : ''
})

/** 团队经验挂载点，或已经进入该库：文件管理不能改。 */
function experienceLocked(entry: FileNode | null | undefined): boolean {
  if (directoryReadOnly.value) return true
  return !!(entry?.isSymlink && entry.isDirectory)
}

const experienceSelectionLocked = computed(() =>
  directoryReadOnly.value || selectedEntries().some((entry) => experienceLocked(entry)),
)

const rootEl = ref<HTMLDivElement>()
const fileInput = ref<HTMLInputElement>()
const dirInput = ref<HTMLInputElement>()
const uploadDir = ref('')
const ctxMenu = reactive<{ visible: boolean; x: number; y: number; entry: FileNode | null }>({
  visible: false, x: 0, y: 0, entry: null,
})
const ctxWritesLocked = computed(() => {
  if (directoryReadOnly.value) return true
  if (ctxMenu.entry && experienceLocked(ctxMenu.entry)) return true
  return selectedEntries().some((entry) => experienceLocked(entry)) && selectedCount.value > 1
})

onMounted(() => rootEl.value?.focus())
onActivated(() => rootEl.value?.focus())

function selectedEntries(): FileNode[] {
  return entries.value.filter((e) => selectedList.value.includes(e.path))
}

/** 右键菜单的「在此新建 / 上传到此处」落点：目录取其自身，文件取其父目录，空白处取当前目录 */
function ctxTargetDir(): string {
  const entry = ctxMenu.entry
  if (!entry) return currentDir.value
  return entry.isDirectory ? entry.path : parentDirOf(entry.path)
}

function ensureWritable(): boolean {
  if (props.workspaceRoot || numericSessionId.value > 0) return true
  ElMessage.warning('会话未就绪，暂不能操作文件')
  return false
}

/* ---------- 打开 / 导航 ---------- */

function onToggleSelect(entry: FileNode, mods: { meta: boolean; shift: boolean }) {
  toggleSelect(entry.path, mods)
}

function handleOpen(entry: FileNode) {
  if (entry.isDirectory) {
    navigateTo(entry.path)
    return
  }
  emit('open-file', { path: entry.path, title: entry.name })
}

function handleRefresh() {
  void refresh()
}

/* ---------- 新建 / 重命名 ---------- */

async function commitCreate(name: string) {
  const draft = creating.value
  if (!draft) return
  if (!isValidEntryName(name)) {
    ElMessage.warning('名称不合法')
    return
  }
  if (!ensureWritable()) return
  const path = joinRel(draft.dir, name)
  cancelDraft()
  try {
    if (draft.kind === 'dir') {
      await mkdirWorkspace(numericSessionId.value, path, ownedRoot())
    } else {
      const result = await writeWorkspaceFile(numericSessionId.value, path, '', ownedRoot())
      emit('open-file', { path: result.path, title: name })
    }
  } catch {
    return // 冲突面板与全局 toast 已提示
  }
  emit('tree-refresh')
  await refresh()
}

async function commitRename(path: string, name: string) {
  if (!renamingPath.value) return
  if (!isValidEntryName(name)) {
    ElMessage.warning('名称不合法')
    return
  }
  if (!ensureWritable()) return
  cancelDraft()
  try {
    const result = await renameWorkspacePath(numericSessionId.value, path, name, ownedRoot())
    emit('paths-changed', { kind: 'move', from: path, to: result.path })
  } catch {
    return
  }
  emit('tree-refresh')
  await refresh()
}

/* ---------- 删除 ---------- */

function refuseExperienceWrite(targets: FileNode[] = []): boolean {
  if (!directoryReadOnly.value && !targets.some((entry) => experienceLocked(entry))) return false
  ElMessage.warning('团队经验库只读，不能在文件管理中修改')
  return true
}

async function handleDelete() {
  const targets = selectedEntries()
  if (targets.length === 0) return
  if (refuseExperienceWrite(targets)) return
  if (!ensureWritable()) return
  const lines = targets.map((e) => (e.isDirectory ? `${e.path}（目录，将删除其下所有内容）` : e.path))
  // 与侧边栏 touchesGit 同口径：任意层级的 .git 都算版本库，不止根目录那个
  const gitHint = targets.some((e) => {
    const p = e.path
    return p === '.git' || p.startsWith('.git/') || p.endsWith('/.git') || p.includes('/.git/')
  })
    ? '\n\n其中包含 Git 版本库，删除后版本历史将无法通过本地恢复。'
    : ''
  try {
    await ElMessageBox.confirm(
      `确定删除以下 ${targets.length} 项？\n\n${lines.join('\n')}${gitHint}\n\n删除不可恢复。`,
      '删除确认',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const deleted: string[] = []
  for (const entry of targets) {
    try {
      await deleteWorkspacePath(numericSessionId.value, entry.path, ownedRoot())
      deleted.push(entry.path)
    } catch {
      break // 用户取消强制或出错：中止剩余项，已删的照实校正
    }
  }
  if (deleted.length > 0) {
    emit('paths-changed', { kind: 'delete', paths: deleted })
    emit('tree-refresh')
  }
  await refresh()
}

/* ---------- 剪贴板 ---------- */

function handleClipboard(op: 'cut' | 'copy') {
  const targets = selectedEntries()
  if (targets.length === 0) return
  if (refuseExperienceWrite(targets)) return
  clipboard.set(op, numericSessionId.value, targets.map((entry) => entry.path), clipScope.value || undefined)
}

async function handlePaste() {
  const clip = clipboard.current
  const scope = clipScope.value
  const sameScope = scope
    ? clip?.scope === scope
    : clip != null && clip.scope == null && clip.sessionId === numericSessionId.value
  if (!clip || !sameScope || clip.paths.length === 0) {
    ElMessage.warning(scope ? '剪贴板为空或不能跨工作区粘贴' : '剪贴板为空或不能跨会话粘贴')
    return
  }
  if (refuseExperienceWrite()) return
  if (!ensureWritable()) return
  const sources = dedupeMoveSources(clip.paths)
  // 后端 path-sandbox 拒收空串，根目录落点必须传 '.'（与 uploadWorkspace、侧边栏 pasteClipboard 同口径）
  const destDir = currentDir.value
  const dest = destDir || '.'
  // cut 到源所在目录是无操作，后端会以「不能移动到自身」拒绝：先滤掉，避免无谓错误 toast；
  // copy 不过滤：同目录复制由后端以「不能复制到自身」直接拒绝，跨目录遇同名才走 3045 覆盖询问。
  const targets = clip.op === 'cut' ? sources.filter((src) => parentDirOf(src) !== destDir) : sources
  if (targets.length === 0) {
    if (clip.op === 'cut') clipboard.clear()
    return
  }
  try {
    for (const src of targets) {
      if (clip.op === 'cut') {
        const result = await moveWorkspacePath(numericSessionId.value, src, dest, ownedRoot())
        emit('paths-changed', { kind: 'move', from: src, to: result.path })
      } else {
        await copyWorkspacePath(numericSessionId.value, src, dest, ownedRoot())
      }
    }
    // 全部完成后才清剪切板：中途失败（用户取消强制/覆盖）时保留剩余项，与侧边栏 pasteClipboard 一致
    if (clip.op === 'cut') clipboard.clear()
  } catch {
    // 冲突面板与全局 toast 已提示
  }
  emit('tree-refresh')
  await refresh()
}

/* ---------- 拖拽移动 ---------- */

function onItemDragstart(entry: FileNode, e: DragEvent) {
  if (experienceLocked(entry)) {
    e.preventDefault()
    return
  }
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
}

async function moveSourcesTo(sources: string[], dir: string, dirIsCurrent = false) {
  if (sources.length === 0) return
  if (directoryReadOnly.value || experienceLocked(entries.value.find((entry) => entry.path === dir))) return
  if (!ensureWritable()) return
  // 落到当前目录时它不在自己的子列表里，只能做关系校验；落到可见文件夹才查表确认是目录
  const movable = sources.filter((src) =>
    dirIsCurrent ? canDropTargetDir([src], dir) : canDropTarget([src], dir, entries.value),
  )
  if (movable.length === 0) return
  // 后端 path-sandbox 拒收空串，根目录落点必须传 '.'（与 uploadWorkspace、侧边栏同口径）
  const dest = dir || '.'
  for (const src of movable) {
    try {
      const result = await moveWorkspacePath(numericSessionId.value, src, dest, ownedRoot())
      emit('paths-changed', { kind: 'move', from: src, to: result.path })
    } catch {
      break
    }
  }
  emit('tree-refresh')
  await refresh()
}

function onFolderDrop(entry: FileNode, e: DragEvent) {
  dropTargetPath.value = ''
  if (experienceLocked(entry)) return
  const paths = parseDragPaths(e.dataTransfer?.getData(DRAG_PATHS_MIME) ?? null)
  if (paths.length > 0) {
    void moveSourcesTo(paths, entry.path)
    return
  }
  if (e.dataTransfer?.files.length) {
    void (async () => {
      const items = await filesFromDataTransfer(e.dataTransfer as DataTransfer)
      await handleFiles(items, entry.path)
    })()
  }
}

function onBodyDragOver(e: DragEvent) {
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
}

function onBodyDrop(e: DragEvent) {
  dropTargetPath.value = ''
  if (directoryReadOnly.value) return
  const paths = parseDragPaths(e.dataTransfer?.getData(DRAG_PATHS_MIME) ?? null)
  if (paths.length > 0) {
    void moveSourcesTo(paths, currentDir.value, true)
    return
  }
  if (e.dataTransfer?.files.length) {
    void (async () => {
      const items = await filesFromDataTransfer(e.dataTransfer as DataTransfer)
      await handleFiles(items, currentDir.value)
    })()
  }
}

/* ---------- 上传 ---------- */

function pickUpload(folder: boolean, dir: string = currentDir.value) {
  if (directoryReadOnly.value || experienceLocked(entries.value.find((entry) => entry.path === dir))) {
    ElMessage.warning('团队经验库只读，不能在文件管理中修改')
    return
  }
  uploadDir.value = dir
  if (folder) dirInput.value?.click()
  else fileInput.value?.click()
}

function onPickFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const items = filesFromInput(input.files)
  input.value = ''
  void handleFiles(items, uploadDir.value)
}

async function handleFiles(items: UploadItem[], dir: string) {
  if (items.length === 0) return
  if (!ensureWritable()) return
  const validationError = await validateWorkspaceUploadItems(items)
  if (validationError) {
    ElMessage.warning(validationError)
    return
  }
  enqueueWorkspaceUpload({
    sessionId: numericSessionId.value,
    ...(ownedRoot() ? { workspacePath: ownedRoot() } : {}),
    physicalRoot: props.workspaceRoot || props.queueWorkspaceRoot || undefined,
    dir,
    items,
  })
}

/* ---------- 下载 / 复制路径 / 聊天 / 定位 ---------- */

async function handleDownload() {
  const targets = selectedEntries()
  if (targets.length === 0) return
  if (!props.provider) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  if (targets.length === 1) {
    const t = targets[0]!
    // LOCAL / 新建态 provider 无下载方法：明确提示而非静默无反应
    const unsupported = t.isDirectory ? !props.provider.downloadDirectory : !props.provider.downloadFile
    if (unsupported) {
      ElMessage.warning('当前模式不支持下载')
      return
    }
    const res = t.isDirectory
      ? await props.provider.downloadDirectory?.(t.path, t.name)
      : await props.provider.downloadFile?.(t.path, t.name)
    if (res && !res.ok) ElMessage.error(res.error || '下载失败')
    return
  }
  // 多选：合并 zip 一次下载（一次保存框 + 一次 anchor click，绕开 Chromium 多下载限流）
  if (!props.provider.downloadEntriesZip) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  const res = await props.provider.downloadEntriesZip(targets.map((t) => t.path), 'selected.zip')
  if (res && !res.ok) ElMessage.error(res.error || '下载失败')
}

async function handleDownloadZip() {
  const entry = ctxMenu.entry
  if (!entry || !props.provider) return
  if (!props.provider.downloadDirectory) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  const res = await props.provider.downloadDirectory(entry.path, entry.name)
  if (res && !res.ok) ElMessage.error(res.error || '下载失败')
}

function handleCopyAbsolutePath() {
  const paths = selectedList.value
  if (paths.length === 0) return
  const abs = paths.map((p) => props.provider?.getAbsolutePath?.(p) ?? p)
  copyText(abs.join('\n'))
}

function handleCopyRelativePath() {
  const paths = selectedList.value
  if (paths.length === 0) return
  copyText(paths.join('\n'))
}

/** 底栏「复制路径」下拉：绝对 / 相对两条命令共用同一选区口径 */
function onCopyPathCommand(command: 'absolute' | 'relative') {
  if (command === 'absolute') handleCopyAbsolutePath()
  else handleCopyRelativePath()
}

function handleAddToChat() {
  const paths = selectedList.value
  if (paths.length === 0) return
  for (const p of paths) {
    emit('add-file-to-chat', props.provider?.getAbsolutePath?.(p) ?? p)
  }
}

function handleLocate() {
  const entry = ctxMenu.entry
  if (!entry) return
  emit('locate-in-tree', entry.path)
}

/* ---------- 右键菜单 ---------- */

function openContextMenu(payload: { entry: FileNode | null; x: number; y: number }) {
  const entry = payload.entry
  // 右键未选中条目时把选区校正为该项：菜单的删除/剪切/复制/下载作用于 selectedList，
  // 不校正就会打到陈旧多选上，甚至删错文件（与侧边栏 actionPaths 同一范式）。
  // 右键已选中条目时保留整个选区，批量操作语义不变。
  if (entry && !selectedList.value.includes(entry.path)) selectOnly(entry.path)
  ctxMenu.entry = entry
  ctxMenu.x = payload.x
  ctxMenu.y = payload.y
  ctxMenu.visible = true
}

function onBlankContextMenu(e: MouseEvent) {
  if (searchResults.value) return
  openContextMenu({ entry: null, x: e.clientX, y: e.clientY })
}

function handleCtxOpen() {
  const entry = ctxMenu.entry
  if (entry) handleOpen(entry)
}

function handleCtxRename() {
  const entry = ctxMenu.entry
  if (entry) beginRename(entry.path)
}

/* ---------- 快捷键 ---------- */

function onKeydown(e: KeyboardEvent) {
  const el = e.target as HTMLElement | null
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) return
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
    e.preventDefault()
    selectAll()
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
    handleClipboard('copy')
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
    handleClipboard('cut')
    return
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
    void handlePaste()
    return
  }
  if (e.key === 'Escape') {
    if (creating.value || renamingPath.value) cancelDraft()
    else if (searchQuery.value) searchQuery.value = ''
    return
  }
  if (e.key === 'Enter') {
    const first = selectedEntries()[0]
    if (first) handleOpen(first)
    return
  }
  if (e.key === 'F2') {
    const first = selectedEntries()[0]
    if (first && !refuseExperienceWrite([first])) beginRename(first.path)
    return
  }
  if (e.key === 'Delete') {
    void handleDelete()
  }
}

function onSortCommand(command: { field: 'name' | 'size' | 'mtime' }) {
  setSort(command.field)
}

</script>

<style scoped>
.file-manager-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  outline: none;
  background: var(--aw-surface, #fff);
}

.file-manager-panel:focus-visible {
  box-shadow: inset 0 0 0 1px var(--aw-primary, #0066cc);
}

.fm-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 14px 6px;
}

.fm-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  flex-shrink: 0;
}

.fm-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--aw-radius-xs, 4px);
  background: transparent;
  color: var(--aw-ink-muted, #666);
  cursor: pointer;
}

.fm-icon-btn:hover:not(:disabled) {
  background: var(--aw-canvas-parchment, #f5f5f5);
  color: var(--aw-ink, #1a1a1a);
}

.fm-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.fm-sort-flag {
  margin-left: 4px;
  font-size: 10px;
}

.fm-nav-row {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 14px 8px;
  border-bottom: 1px solid var(--aw-divider-soft, #e0e0e0);
}

.fm-breadcrumb {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  white-space: nowrap;
  overflow: hidden;
}

.fm-crumb {
  padding: 2px 4px;
  border-radius: var(--aw-radius-xs, 4px);
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink-muted, #666);
  cursor: pointer;
}

.fm-crumb:hover {
  color: var(--aw-primary, #0066cc);
}

.fm-crumb.active {
  color: var(--aw-ink, #1a1a1a);
  font-weight: 600;
}

.fm-crumb-sep {
  color: var(--aw-ink-muted-48, #999);
}

.fm-search {
  flex: 1;
  min-width: 0;
  max-width: 280px;
}

.fm-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  position: relative;
}

.fm-hint {
  padding: 6px 16px 0;
  font-size: var(--aw-text-fine, 11px);
  color: var(--aw-ink-muted-48, #999);
}

.fm-search-list {
  display: flex;
  flex-direction: column;
  padding: 4px 0 12px;
}

.fm-search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 16px;
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink, #1a1a1a);
  cursor: pointer;
}

.fm-search-row:hover {
  background: var(--aw-canvas-parchment, #f5f5f5);
}

.fm-search-name {
  flex-shrink: 0;
}

.fm-search-path {
  min-width: 0;
  color: var(--aw-ink-muted-48, #999);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fm-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 48px 16px;
  color: var(--aw-ink-muted, #666);
  font-size: var(--aw-text-caption, 12px);
}

.fm-empty p {
  margin: 0;
}

.fm-empty-hint {
  color: var(--aw-ink-muted-48, #999);
}

.fm-upload-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 14px;
  border-top: 1px solid var(--aw-divider-soft, #e0e0e0);
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink, #1a1a1a);
}

.fm-upload-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.fm-upload-progress-head span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fm-upload-queue-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.fm-upload-queue-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 168px;
  overflow: auto;
}

.fm-upload-queue-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: var(--aw-text-fine, 11px);
}

.fm-upload-queue-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fm-upload-queue-dir {
  margin-left: 4px;
  color: var(--aw-ink-muted, #666);
}

.fm-upload-queue-status {
  flex-shrink: 0;
  color: var(--aw-ink-muted, #666);
}

.fm-upload-queue-row-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.fm-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 14px;
  border-top: 1px solid var(--aw-divider-soft, #e0e0e0);
  font-size: var(--aw-text-fine, 11px);
  color: var(--aw-ink-muted, #666);
}

.fm-status-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.fm-text-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 8px;
  border: none;
  border-radius: var(--aw-radius-xs, 4px);
  background: transparent;
  color: var(--aw-ink-muted, #666);
  font-size: var(--aw-text-fine, 11px);
  cursor: pointer;
}

.fm-text-btn:hover:not(:disabled) {
  background: var(--aw-canvas-parchment, #f5f5f5);
  color: var(--aw-primary, #0066cc);
}

.fm-text-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.fm-hidden-input {
  display: none;
}

[data-theme="dark"] .file-manager-panel {
  background: var(--aw-surface, #2a2a2a);
}

[data-theme="dark"] .fm-icon-btn:hover:not(:disabled),
[data-theme="dark"] .fm-text-btn:hover:not(:disabled),
[data-theme="dark"] .fm-search-row:hover {
  background: rgba(255, 255, 255, 0.06);
}

[data-theme="dark"] .fm-crumb.active {
  color: var(--aw-ink, #e0e0e0);
}

/* 移动端适配：底部 8 个操作按钮在窄屏换行会占掉两三行高度，改为
   「计数一行 + 按钮单行横向滚动」，省下的竖向空间还给文件列表。 */
@media (max-width: 768px) {
  .fm-statusbar {
    flex-direction: column;
    align-items: stretch;
    gap: 4px;
  }

  .fm-status-actions {
    flex-wrap: nowrap;
    overflow-x: auto;
    scrollbar-width: none;
    -webkit-overflow-scrolling: touch;
  }

  .fm-status-actions::-webkit-scrollbar {
    display: none;
  }

  .fm-text-btn {
    flex-shrink: 0;
  }
}
</style>
