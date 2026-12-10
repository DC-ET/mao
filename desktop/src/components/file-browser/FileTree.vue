<template>
  <div class="file-tree">
    <div v-if="!isReady" class="file-tree-empty">
      <p>{{ emptyMessage }}</p>
    </div>
    <template v-else>
      <div class="file-tree-toolbar">
        <el-input
          v-model="filterText"
          placeholder="筛选文件..."
          clearable
          :prefix-icon="Search"
        />
        <button
          v-if="canWrite"
          type="button"
          class="toolbar-btn"
          aria-label="管理"
          title="管理"
          @click="emit('open-manager')"
        ><el-icon :size="16"><Files /></el-icon></button>
        <button
          type="button"
          class="toolbar-btn"
          aria-label="刷新文件树"
          title="刷新文件树"
          :disabled="loading"
          @click="handleRefresh"
        ><el-icon :size="16"><Refresh /></el-icon></button>
        <input ref="fileInput" class="hidden-input" type="file" multiple @change="onPickFiles" />
      </div>
      <div v-if="activeUploadBatch || uploadQueuedCount" class="upload-progress">
        <div class="upload-progress-head">
          <span>{{ uploadQueueLabel }}</span>
          <button
            v-if="activeUploadBatch"
            type="button"
            class="upload-cancel"
            @click="cancelUploadBatch(activeUploadBatch.id)"
          >取消</button>
        </div>
        <el-progress v-if="activeUploadBatch" :percentage="activeUploadBatch.percent" />
      </div>
      <div class="file-tree-content" v-loading="loading || searching">
        <template v-if="isSearchMode">
          <div v-if="searchError" class="file-tree-empty">
            <p>{{ searchError }}</p>
          </div>
          <div v-else-if="searchResults != null && searchResults.length === 0" class="file-tree-empty">
            <p>无匹配文件</p>
          </div>
          <div v-else class="file-tree-inner" role="tree" aria-label="工作区文件" @contextmenu.prevent="openBlankMenu">
            <div v-if="searchTruncated && searchResults?.length" class="search-truncated-hint">
              匹配较多，仅显示前 {{ searchResults.length }} 条
            </div>
            <FileTreeNode
              v-for="node in searchResults ?? []"
              :key="node.path"
              :node="node"
              :depth="0"
              :can-write="canWrite"
              :selected-paths="selectedPaths"
              :drop-path="dropPath"
              :rename-path="renamePath"
              @open-file="handleOpenFile"
              @node-contextmenu="handleNodeContextmenu"
              @toggle-select="toggleSelect"
              @commit-name="commitDraft"
              @cancel-edit="cancelDraft"
            />
          </div>
        </template>
        <template v-else>
          <div
            v-if="treeData.length === 0 && !loading"
            class="file-tree-empty"
            @contextmenu.prevent="openBlankMenu"
            @dragover.prevent="onBlankDragOver"
            @drop.prevent="onBlankDrop"
          >
            <p v-if="!canWrite || createPath !== ''">空目录</p>
            <input
              v-else
              ref="rootCreateInput"
              class="node-name-input"
              placeholder="名称"
              @keydown.enter.prevent="commitDraft(($event.target as HTMLInputElement).value)"
              @keydown.esc.prevent="cancelDraft"
              @blur="commitDraft(($event.target as HTMLInputElement).value)"
            />
          </div>
          <div
            v-else
            class="file-tree-inner" role="tree" aria-label="工作区文件"
            @contextmenu.prevent="openBlankMenu"
            @dragover.prevent="onBlankDragOver"
            @drop.prevent="onBlankDrop"
          >
            <div v-if="createPath === '' && canWrite" class="node-row root-create">
              <input
                ref="rootCreateInput"
                class="node-name-input"
                placeholder="名称"
                @keydown.enter.prevent="commitDraft(($event.target as HTMLInputElement).value)"
                @keydown.esc.prevent="cancelDraft"
                @blur="commitDraft(($event.target as HTMLInputElement).value)"
              />
            </div>
            <FileTreeNode
              v-for="node in treeData"
              :key="node.path"
              :node="node"
              :depth="0"
              :can-write="canWrite"
              :selected-paths="selectedPaths"
              :drop-path="dropPath"
              :rename-path="renamePath"
              :create-path="createPath"
              @open-file="handleOpenFile"
              @toggle-dir="handleToggleDir"
              @retry="handleRetry"
              @node-contextmenu="handleNodeContextmenu"
              @toggle-select="toggleSelect"
              @drag-hover="dropPath = $event"
              @node-drop="handleInternalDrop"
              @external-drop="handleExternalDrop"
              @commit-name="commitDraft"
              @cancel-edit="cancelDraft"
            />
          </div>
        </template>
      </div>
    </template>

    <FileTreeContextMenu
      :visible="ctxMenu.visible"
      :x="ctxMenu.x"
      :y="ctxMenu.y"
      :show-local-actions="executionMode !== 'CLOUD'"
      :show-download-actions="canDownload"
      :show-copy-absolute="canCopyAbsolute"
      :is-directory="ctxMenu.node?.isDirectory ?? false"
      :show-open-in-finder="executionMode !== 'CLOUD' && canOpenInFinder"
      :show-open-in-browser="canOpenInBrowser && ctxIsHtmlFile"
      :can-write="ctxCanWrite"
      :can-paste="clipboard.matches(numericSessionId)"
      :has-node="!!ctxMenu.node"
      @hide="ctxMenu.visible = false"
      @create-file="beginCreate('file')"
      @create-dir="beginCreate('dir')"
      @rename="beginRename"
      @remove="confirmDelete"
      @cut="rememberClipboard('cut')"
      @copy="rememberClipboard('copy')"
      @paste="pasteClipboard"
      @upload="beginUpload"
      @copy-absolute="handleCopyAbsolute"
      @copy-relative="handleCopyRelative"
      @open-in-finder="handleOpenInFinder"
      @open-in-browser="handleOpenInBrowser"
      @add-to-chat="handleAddToChat"
      @download-file="handleDownloadFile"
      @download-directory="handleDownloadDirectory"
    />

    <DownloadLinkDialog
      :visible="downloadDialog.visible"
      :url="downloadDialog.url"
      :file-name="downloadDialog.fileName"
      @close="downloadDialog.visible = false"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, toRef, watch, onUnmounted, nextTick } from 'vue'
import { Refresh, Search, Files } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useFileBrowser } from '../../composables/useFileBrowser'
import { isHtmlPath } from '../../composables/useOpenInBrowser'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'
import FileTreeNode from './FileTreeNode.vue'
import FileTreeContextMenu from './FileTreeContextMenu.vue'
import type { FileNode } from '../../types/file-browser'
import { resolveWorkspaceFilePath } from '../../utils/workspace-path'
import { copyText } from '../../utils/clipboard'
import DownloadLinkDialog from '../common/DownloadLinkDialog.vue'
import { isWechatBrowser } from '../../utils/user-agent'
import { isAndroidCapacitor } from '../../utils/capacitor'
import { useFileClipboard } from '../../composables/useFileClipboard'
import {
  copyWorkspacePath,
  deleteWorkspacePath,
  filesFromDataTransfer,
  filesFromInput,
  mkdirWorkspace,
  moveWorkspacePath,
  renameWorkspacePath,
  writeWorkspaceFile,
  type UploadItem,
} from '../../composables/workspace-file-write'
import {
  enqueueWorkspaceUpload,
  useWorkspaceUploadQueue,
  validateWorkspaceUploadItems,
  workspaceUploadScope,
  type WorkspaceUploadEvent,
} from '../../composables/workspace-upload-queue'
import type { WorkspacePathChange } from '../../utils/workspace-tab-paths'

const props = defineProps<{
  workspace?: string
  executionMode?: string
  provider: WorkspaceFileProvider | null
  sessionId?: string
}>()

const emit = defineEmits<{
  'open-file': [payload: { path: string; title: string }]
  'add-file-to-chat': [filePath: string]
  'paths-changed': [change: WorkspacePathChange]
  'open-manager': []
}>()

const numericSessionId = computed(() => {
  const n = Number(props.sessionId)
  return Number.isFinite(n) ? n : 0
})
const canWrite = computed(() => props.executionMode === 'CLOUD' && numericSessionId.value > 0)
/** 下载依赖 provider 的 download 能力：新建态 project provider 不实现，隐藏菜单项而非点完才 warning */
const canDownload = computed(() => props.executionMode === 'CLOUD' && !!props.provider?.downloadFile)
/** 复制绝对路径需要能拼出绝对路径（provider.getAbsolutePath 或本地 workspace）；都没有时复制出来必然是相对路径，隐藏免混 */
const canCopyAbsolute = computed(() => !!props.provider?.getAbsolutePath || !!props.workspace)
const clipboard = useFileClipboard()
const selectedPaths = ref<string[]>([])
const dropPath = ref('')
const renamePath = ref('')
const createPath = ref<string | null>(null)
const createKind = ref<'file' | 'dir'>('file')
const uploadDir = ref('.')
const fileInput = ref<HTMLInputElement>()
const rootCreateInput = ref<HTMLInputElement>()
let draftBusy = false

const canOpenInFinder = computed(() => typeof window !== 'undefined' && !!window.electronAPI?.showItemInFolder)
/**
 * 在浏览器中打开只在 LOCAL 工作区可用：文件在本机，主进程 shell.openPath 交给系统浏览器。
 * CLOUD / 本机代理他端 LOCAL 会话的 provider 没有 localFileSystem 标记，菜单项隐藏。
 */
const canOpenInBrowser = computed(
  () =>
    typeof window !== 'undefined' &&
    typeof window.electronAPI?.openInBrowser === 'function' &&
    props.provider?.localFileSystem === true,
)
const ctxIsHtmlFile = computed(() => {
  const node = ctxMenu.node
  return !!node && !node.isDirectory && isHtmlPath(node.path)
})

const providerRef = toRef(props, 'provider')
const { treeData, loading, expandDir, refresh, restoreExpandedPath, findNodeByPath } = useFileBrowser(providerRef)

const uploadScope = computed(() => workspaceUploadScope({
  sessionId: numericSessionId.value,
  physicalRoot: props.workspace || undefined,
}))

let uploadTreeRefreshInFlight = false
let uploadTreeRefreshPending = false
async function runUploadTreeRefresh() {
  if (uploadTreeRefreshInFlight) {
    uploadTreeRefreshPending = true
    return
  }
  uploadTreeRefreshInFlight = true
  try {
    await refresh()
  } catch {
    // 列表错误已由 useFileBrowser 落到树占位状态，不影响上传队列。
  } finally {
    uploadTreeRefreshInFlight = false
    if (uploadTreeRefreshPending) {
      uploadTreeRefreshPending = false
      void runUploadTreeRefresh()
    }
  }
}

function handleUploadQueueEvent(event: WorkspaceUploadEvent) {
  if (event.type === 'success' || event.type === 'cancelled-settled') {
    void runUploadTreeRefresh()
  }
}

const {
  activeBatch: activeUploadBatch,
  queuedCount: uploadQueuedCount,
  cancelBatch: cancelUploadBatch,
} = useWorkspaceUploadQueue(uploadScope, { onEvent: handleUploadQueueEvent })

const uploadQueueLabel = computed(() => {
  if (activeUploadBatch.value) {
    const queuedSuffix = uploadQueuedCount.value > 0 ? ` · 还有 ${uploadQueuedCount.value} 项` : ''
    return `${activeUploadBatch.value.label}${queuedSuffix}`
  }
  return uploadQueuedCount.value > 0 ? `还有 ${uploadQueuedCount.value} 项排队` : ''
})

const isReady = computed(() => {
  if (props.executionMode === 'CLOUD') {
    return !!props.provider
  }
  return !!props.workspace
})

const emptyMessage = computed(() => {
  if (props.executionMode === 'CLOUD') {
    return '请先开始对话'
  }
  return '请先选择工作区目录'
})

const ctxMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  node: null as FileNode | null,
})

const ctxCanWrite = computed(() => {
  if (!canWrite.value) return false
  const node = ctxMenu.node
  if (!node) return true
  return !(node.readOnly || (node.isSymlink && node.isDirectory))
})

function handleNodeContextmenu(payload: { node: FileNode; x: number; y: number }) {
  ctxMenu.x = payload.x
  ctxMenu.y = payload.y
  ctxMenu.node = payload.node
  ctxMenu.visible = true
}

function getAbsolutePath(nodePath: string): string {
  if (props.provider?.getAbsolutePath) {
    return props.provider.getAbsolutePath(nodePath)
  }
  if (!props.workspace) return nodePath
  return resolveWorkspaceFilePath(props.workspace, nodePath)
}

function handleCopyAbsolute() {
  if (!ctxMenu.node) return
  copyText(getAbsolutePath(ctxMenu.node.path))
}

function handleCopyRelative() {
  if (!ctxMenu.node) return
  copyText(ctxMenu.node.path)
}

function handleOpenInFinder() {
  if (!ctxMenu.node) return
  if (!canOpenInFinder.value) {
    ElMessage.info('当前环境不支持在文件管理器中打开')
    return
  }
  const absPath = getAbsolutePath(ctxMenu.node.path)
  window.electronAPI?.showItemInFolder?.(absPath)
}

async function handleOpenInBrowser() {
  if (!ctxMenu.node) return
  if (!canOpenInBrowser.value) {
    ElMessage.info('当前环境不支持在浏览器中打开')
    return
  }
  const result = await window.electronAPI?.openInBrowser?.(getAbsolutePath(ctxMenu.node.path))
  if (result && !result.ok) ElMessage.error(result.error || '无法在浏览器中打开')
}

function handleAddToChat() {
  const paths = actionPaths()
  if (paths.length === 0 && ctxMenu.node) paths.push(ctxMenu.node.path)
  for (const path of paths) emit('add-file-to-chat', path)
}

function actionPaths(): string[] {
  const node = ctxMenu.node
  if (!node) return []
  if (selectedPaths.value.includes(node.path) && selectedPaths.value.length > 1) return [...selectedPaths.value]
  return [node.path]
}

function parentOf(path: string): string {
  const index = path.lastIndexOf('/')
  return index < 0 ? '' : path.slice(0, index)
}

/**
 * 文件管理器的「在文件树中显示」：展开到目标所在目录并选中它。
 * 目标是目录时连它自身一起展开，文件则只展开父目录。
 */
async function reveal(relPath: string) {
  if (treeData.value.length === 0) await refresh()
  const dir = parentOf(relPath)
  if (dir) await restoreExpandedPath(dir)
  selectedPaths.value = [relPath]
}

defineExpose({
  reveal,
  refresh: () => {
    handleRefresh()
  },
})

function joinRel(dir: string, name: string): string {
  return dir ? `${dir}/${name}` : name
}

function topLevel(paths: string[]): string[] {
  return paths.filter((path) => !paths.some((other) => other !== path && (path === other || path.startsWith(`${other}/`))))
}

function touchesGit(path: string): boolean {
  return path === '.git' || path.startsWith('.git/') || path.endsWith('/.git') || path.includes('/.git/')
}

function findNode(nodes: FileNode[], path: string): FileNode | null {
  for (const node of nodes) {
    if (node.path === path) return node
    if (node.children) {
      const found = findNode(node.children, path)
      if (found) return found
    }
  }
  return null
}

function pathIsDir(path: string): boolean {
  if (ctxMenu.node?.path === path) return !!ctxMenu.node.isDirectory
  return !!findNode(treeData.value, path)?.isDirectory
}

function openBlankMenu(event: MouseEvent) {
  if (!canWrite.value) return
  ctxMenu.x = event.clientX
  ctxMenu.y = event.clientY
  ctxMenu.node = null
  ctxMenu.visible = true
}

function toggleSelect(path: string) {
  const index = selectedPaths.value.indexOf(path)
  if (index >= 0) selectedPaths.value.splice(index, 1)
  else selectedPaths.value.push(path)
}

function beginCreate(kind: 'file' | 'dir') {
  const node = ctxMenu.node
  const dir = !node ? '' : node.isDirectory ? node.path : parentOf(node.path)
  createKind.value = kind
  renamePath.value = ''
  createPath.value = dir
  if (dir) {
    const found = findNode(treeData.value, dir)
    if (found) expandDir(found)
  } else {
    void nextTick(() => rootCreateInput.value?.focus())
  }
}

function beginRename() {
  if (!ctxMenu.node) return
  createPath.value = null
  renamePath.value = ctxMenu.node.path
}

function cancelDraft() {
  createPath.value = null
  renamePath.value = ''
}

async function commitDraft(name: string) {
  if (draftBusy) return
  const renaming = renamePath.value
  const creating = createPath.value
  if (!renaming && creating == null) return
  const trimmed = name.trim()
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\0') || trimmed === '.' || trimmed === '..') {
    if (trimmed) ElMessage.warning('名称不合法')
    cancelDraft()
    return
  }
  draftBusy = true
  const sessionId = numericSessionId.value
  try {
    if (renaming) {
      const result = await renameWorkspacePath(sessionId, renaming, trimmed)
      emit('paths-changed', { kind: 'move', from: renaming, to: result.path })
    } else if (createKind.value === 'dir') {
      await mkdirWorkspace(sessionId, joinRel(creating ?? '', trimmed))
    } else {
      const result = await writeWorkspaceFile(sessionId, joinRel(creating ?? '', trimmed), '')
      emit('open-file', { path: result.path, title: trimmed })
    }
    await refresh()
  } catch {
    // 冲突面板和全局 toast 已经提示过
  } finally {
    draftBusy = false
    cancelDraft()
  }
}

async function confirmDelete() {
  const paths = topLevel(actionPaths())
  if (paths.length === 0 || numericSessionId.value <= 0) return
  const lines = paths.map((path) => pathIsDir(path) ? `${path}（目录，将删除其下所有内容）` : path)
  const git = paths.some(touchesGit) ? '\n将删除 Git 版本库。' : ''
  try {
    await ElMessageBox.confirm(`${lines.join('\n')}\n\n删除不可恢复。${git}`, '删除文件', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
  try {
    for (const path of paths) await deleteWorkspacePath(numericSessionId.value, path)
    emit('paths-changed', { kind: 'delete', paths })
    selectedPaths.value = selectedPaths.value.filter((path) => !paths.some((root) => path === root || path.startsWith(`${root}/`)))
    await refresh()
  } catch {
    await refresh()
  }
}

function rememberClipboard(op: 'cut' | 'copy') {
  const paths = actionPaths()
  if (paths.length === 0 || numericSessionId.value <= 0) return
  clipboard.set(op, numericSessionId.value, paths)
}

async function pasteClipboard() {
  const clip = clipboard.current
  if (!clip || clip.sessionId !== numericSessionId.value) {
    ElMessage.warning('不能跨会话粘贴')
    return
  }
  const node = ctxMenu.node
  const dest = !node ? '.' : node.isDirectory ? node.path : (parentOf(node.path) || '.')
  try {
    for (const from of clip.paths) {
      if (clip.op === 'cut') {
        const result = await moveWorkspacePath(numericSessionId.value, from, dest)
        emit('paths-changed', { kind: 'move', from, to: result.path })
      } else {
        await copyWorkspacePath(numericSessionId.value, from, dest)
      }
    }
    if (clip.op === 'cut') clipboard.clear()
    await refresh()
  } catch {
    await refresh()
  }
}

function beginUpload() {
  const node = ctxMenu.node
  uploadDir.value = !node ? '.' : node.isDirectory ? (node.path || '.') : (parentOf(node.path) || '.')
  fileInput.value?.click()
}

async function onPickFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const items = filesFromInput(input.files)
  input.value = ''
  await doUpload(uploadDir.value || '.', items)
}

async function doUpload(dir: string, items: UploadItem[]) {
  if (items.length === 0 || numericSessionId.value <= 0) return
  const validationError = await validateWorkspaceUploadItems(items)
  if (validationError) {
    ElMessage.warning(validationError)
    return
  }
  enqueueWorkspaceUpload({
    sessionId: numericSessionId.value,
    dir,
    items,
    physicalRoot: props.workspace || undefined,
  })
}

async function handleInternalDrop(payload: { target: FileNode; paths: string[] }) {
  dropPath.value = ''
  if (numericSessionId.value <= 0) return
  try {
    for (const from of payload.paths) {
      if (from === payload.target.path || payload.target.path.startsWith(`${from}/`)) continue
      const result = await moveWorkspacePath(numericSessionId.value, from, payload.target.path)
      emit('paths-changed', { kind: 'move', from, to: result.path })
    }
    selectedPaths.value = []
    await refresh()
  } catch {
    await refresh()
  }
}

async function handleExternalDrop(payload: { target: FileNode; data: DataTransfer }) {
  dropPath.value = ''
  const items = await filesFromDataTransfer(payload.data)
  await doUpload(payload.target.path || '.', items)
}

function onBlankDragOver() {
  dropPath.value = ''
}

async function onBlankDrop(event: DragEvent) {
  dropPath.value = ''
  const raw = event.dataTransfer?.getData('application/x-mao-paths')
  if (raw) {
    try {
      const paths = JSON.parse(raw) as string[]
      for (const from of paths) {
        const result = await moveWorkspacePath(numericSessionId.value, from, '.')
        emit('paths-changed', { kind: 'move', from, to: result.path })
      }
      selectedPaths.value = []
      await refresh()
      return
    } catch {
      await refresh()
      return
    }
  }
  if (!event.dataTransfer) return
  const items = await filesFromDataTransfer(event.dataTransfer)
  await doUpload('.', items)
}

const downloading = ref(false)
const downloadDialog = reactive({
  visible: false,
  url: '',
  fileName: '',
})

async function handleDownloadFile() {
  const node = ctxMenu.node
  if (!node || downloading.value) return
  if (!props.provider?.downloadFile) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  downloading.value = true
  try {
    // 搜索结果节点 name 为完整相对路径，下载文件名回退为最后一段
    const suggestedName = node.name.includes('/')
      ? node.name.slice(node.name.lastIndexOf('/') + 1)
      : node.name
    const result = await props.provider.downloadFile(node.path, suggestedName)
    if (result.ok) {
      if ((isWechatBrowser() || isAndroidCapacitor()) && result.url) {
        // 微信浏览器和安卓 WebView 可能阻止 Blob 自动下载，显示可鉴权的下载链接
        downloadDialog.url = result.url
        downloadDialog.fileName = suggestedName
        downloadDialog.visible = true
      } else {
        ElMessage.success(`已触发下载：${node.name}`)
      }
    } else {
      ElMessage.error(result.error || '下载失败')
      // 如果有URL，显示下载链接对话框
      if (result.url) {
        downloadDialog.url = result.url
        downloadDialog.fileName = suggestedName
        downloadDialog.visible = true
      }
    }
  } finally {
    downloading.value = false
  }
}

async function handleDownloadDirectory() {
  const node = ctxMenu.node
  if (!node || downloading.value) return
  if (!props.provider?.downloadDirectory) {
    ElMessage.warning('当前模式不支持下载')
    return
  }
  downloading.value = true
  ElMessage.info(`正在打包 ${node.name}…`)
  try {
    // 合并压缩后的目录节点 name 可能含斜杠，弹窗展示的文件名回退为最后一段
    const baseName = node.name.includes('/')
      ? node.name.slice(node.name.lastIndexOf('/') + 1)
      : node.name
    const result = await props.provider.downloadDirectory(node.path, `${baseName}.zip`)
    if (result.ok) {
      if ((isWechatBrowser() || isAndroidCapacitor()) && result.url) {
        // 微信浏览器和安卓 WebView 可能阻止 Blob 自动下载，显示可鉴权的下载链接
        downloadDialog.url = result.url
        downloadDialog.fileName = `${baseName}.zip`
        downloadDialog.visible = true
      } else {
        ElMessage.success(`已触发下载：${baseName}.zip`)
      }
    } else {
      ElMessage.error(result.error || '下载失败')
      // 如果有URL，显示下载链接对话框
      if (result.url) {
        downloadDialog.url = result.url
        downloadDialog.fileName = `${baseName}.zip`
        downloadDialog.visible = true
      }
    }
  } finally {
    downloading.value = false
  }
}

const SEARCH_DEBOUNCE_MS = 300
const SEARCH_RESULT_LIMIT = 100

const filterText = ref('')
const searchResults = ref<FileNode[] | null>(null)
const searching = ref(false)
const searchError = ref('')
const searchTruncated = ref(false)
let searchSeq = 0
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null

const isSearchMode = computed(() => filterText.value.trim().length > 0)

function resetSearchState() {
  searchSeq++
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
  }
  searchResults.value = null
  searching.value = false
  searchError.value = ''
  searchTruncated.value = false
}

watch(filterText, (val) => {
  const keyword = val.trim()
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
  }
  if (!keyword) {
    resetSearchState()
    return
  }
  // 防抖后经 provider.searchFiles 一次拿全部匹配。
  // 勿改回全树逐层加载：多仓库工作区会产生数千并发目录请求，
  // 耗尽浏览器资源（ERR_INSUFFICIENT_RESOURCES）导致满屏网络错误。
  searchDebounceTimer = setTimeout(async () => {
    searchDebounceTimer = null
    const provider = props.provider
    if (!provider) return
    const seq = ++searchSeq
    searching.value = true
    searchError.value = ''
    try {
      const result = await provider.searchFiles(keyword, SEARCH_RESULT_LIMIT)
      if (seq !== searchSeq) return
      if (result.error) {
        searchError.value = result.error
        searchResults.value = []
        searchTruncated.value = false
        return
      }
      searchResults.value = (result.entries ?? []).map((entry) => ({
        // 行内展示完整相对路径，便于区分不同目录下的同名文件
        name: entry.path,
        path: entry.path,
        isDirectory: false,
        isSymlink: false,
        size: entry.size,
      }))
      searchTruncated.value = !!result.truncated
    } finally {
      if (seq === searchSeq) searching.value = false
    }
  }, SEARCH_DEBOUNCE_MS)
})

watch(providerRef, () => {
  // 切换会话/工作区：清空筛选，避免上一会话的搜索结果串台
  filterText.value = ''
  resetSearchState()
})

function handleOpenFile(payload: { path: string; title: string }) {
  // 搜索结果行展示的是完整相对路径，打开页签标题回退为文件名
  const title = payload.title.includes('/')
    ? payload.title.slice(payload.title.lastIndexOf('/') + 1)
    : payload.title
  emit('open-file', { path: payload.path, title })
}

function handleToggleDir(node: FileNode) {
  expandDir(node)
}

function handleRetry(node: FileNode) {
  // loadChildren 失败时造的是 { isDirectory: false, path: <失败目录> } 的占位错误节点，
  // 直接 expandDir 会被首行的 !node.isDirectory 守卫挡掉，变成只抹掉错误文案的空操作。
  // 先按 path 找回真正的目录节点再展开。占位节点自身也会被 findNodeByPath 命中（它的 path
  // 就是失败目录），找回的还不是目录时——典型是根列举失败，错误节点就挂在树顶——只能整树刷新。
  const target = node.isDirectory ? node : findNodeByPath(treeData.value, node.path)
  if (target == null || !target.isDirectory) {
    refresh()
    return
  }
  target.error = undefined
  target.children = undefined
  // expanded 还是 true，不清掉的话 expandDir 会把它当收起，仍然不发列举请求
  target.expanded = false
  expandDir(target)
}

function handleRefresh() {
  if (loading.value) return
  refresh()
}

onUnmounted(() => {
  resetSearchState()
})
</script>

<style scoped>
.file-tree {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.file-tree-toolbar {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 8px 8px;
  /* 工具栏与列表之间补分割线：此前内容会从工具栏下方「漏」上来 */
  border-bottom: 1px solid var(--panel-line);
}

.file-tree-toolbar :deep(.el-input) {
  flex: 1;
  font-size: var(--aw-text-caption);
}

/* 三个控件统一 28px：此前 el-input 默认 32px 配两个 28px 按钮，基线错位 */
.file-tree-toolbar :deep(.el-input__wrapper) {
  min-height: 28px;
  padding: 0 8px;
  /* 轻量输入：去掉 EP 默认的 1px 内描边，改用面板 hover 底色，与右侧两个扁平图标按钮同一套语言 */
  background: var(--panel-hover);
  border-radius: var(--panel-row-radius);
  box-shadow: none;
  transition: background var(--aw-motion-fast) ease;
}

.file-tree-toolbar :deep(.el-input__wrapper:hover) {
  background: var(--panel-hover-strong);
}

.file-tree-toolbar :deep(.el-input__wrapper.is-focus) {
  background: var(--panel-surface);
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

/* 「管理」与「刷新」统一成 28px 图标按钮（此前一个是文字按钮、一个是图标按钮，两种体量） */
.toolbar-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  font-size: 14px;
  color: var(--panel-muted);
  cursor: pointer;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: var(--panel-row-radius);
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease;
}

.toolbar-btn:hover:not(:disabled) {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.toolbar-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.toolbar-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.file-tree-content {
  flex: 1;
  overflow: auto;
  min-height: 0;
  scrollbar-width: none;
}

.file-tree-inner {
  width: 100%;
  padding: 2px 4px;
}

.file-tree-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 100%;
  padding: 24px 16px;
  color: var(--panel-muted);
  font-size: var(--aw-text-caption);
  text-align: center;
}

.hidden-input {
  display: none;
}

.upload-progress {
  padding: 4px 10px 0;
  font-size: var(--aw-text-fine);
  color: var(--aw-ink-muted-64);
}

.upload-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.upload-progress-head span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.upload-cancel {
  flex-shrink: 0;
  padding: 0 4px;
  border: none;
  background: transparent;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  cursor: pointer;
}

.root-create,
.node-name-input {
  margin: 4px 8px;
}

.node-name-input {
  width: calc(100% - 16px);
  font-size: var(--aw-text-caption);
  color: var(--aw-ink);
  background: var(--aw-surface, #fff);
  border: 1px solid var(--aw-primary);
  border-radius: var(--aw-radius-xs);
  padding: 2px 4px;
}

.search-truncated-hint {
  padding: 4px 10px;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  white-space: nowrap;
}

.file-tree-empty p {
  margin: 0;
}

.file-tree-content::-webkit-scrollbar {
  display: none;
}

[data-theme="dark"] .toolbar-refresh:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.06);
}
</style>
