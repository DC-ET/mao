<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { api, apiGet, apiPost } from '../../api'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  Box, CaretBottom, CaretTop, Check, Delete, Document, Download, Files, FolderOpened,
  Grid, List, Refresh, Sort, Upload,
} from '@element-plus/icons-vue'
import { useAuthStore } from '../../stores/auth'
import { formatSize, formatTime } from '../session/utils/file-format'

interface ReleaseFile {
  name: string
  size: number
  mtime: number
  url: string
}

interface StageResult {
  token: string
  files: Array<{ name: string; size: number; sha512: string }>
}

const authStore = useAuthStore()
const canWrite = computed(() => authStore.hasPermission('release:write'))

const files = ref<ReleaseFile[]>([])
const selected = ref<string[]>([])
const loading = ref(false)
const loadError = ref('')
const viewMode = ref<'grid' | 'list'>('grid')
const sortBy = ref<'name' | 'size' | 'mtime'>('name')
const sortOrder = ref<'asc' | 'desc'>('asc')
const fileInputRef = ref<HTMLInputElement | null>(null)

// 两阶段上传：stage 成功后保留 token，清单校验失败可补传缺失文件后重试发布
const stagedToken = ref<string | null>(null)
const lastError = ref('')
const busy = ref(false)
const phase = ref<'idle' | 'uploading' | 'committing'>('idle')
const uploadIndex = ref(0)
const uploadTotal = ref(0)
const uploadName = ref('')
const uploadLoadedBytes = ref(0)
const uploadTotalBytes = ref(0)
const progress = ref(0)
// 上传进行中再次选择 / 拖入的文件先排队，沿用同一个 stage token，全部传完后再 commit。
const pendingUploadFiles = ref<File[]>([])
let uploadWorkerRunning = false

// 拖拽上传：dragenter/dragleave 配对计数，避免子元素反复触发
const dragDepth = ref(0)

const sortedFiles = computed(() => {
  const list = [...files.value]
  const dir = sortOrder.value === 'asc' ? 1 : -1
  list.sort((a, b) => {
    if (sortBy.value === 'size') return (a.size - b.size) * dir
    if (sortBy.value === 'mtime') return (a.mtime - b.mtime) * dir
    return a.name.localeCompare(b.name) * dir
  })
  return list
})

const selectedFiles = computed(() => files.value.filter((file) => selected.value.includes(file.name)))
const allSelected = computed(() => files.value.length > 0 && selected.value.length === files.value.length)

const hasStaged = computed(() => stagedToken.value != null)
const stripLabel = computed(() => {
  if (phase.value === 'uploading') {
    const bytes = `${formatSize(uploadLoadedBytes.value)} / ${formatSize(uploadTotalBytes.value || undefined)}`
    const queued = pendingUploadFiles.value.length > 0 ? ` · 还有 ${pendingUploadFiles.value.length} 项排队` : ''
    return `上传中（${uploadIndex.value + 1}/${uploadTotal.value}）：${uploadName.value} · ${bytes}${queued}`
  }
  if (phase.value === 'committing') return '校验清单并发布中…'
  if (pendingUploadFiles.value.length > 0) {
    return `${lastError.value || '部分文件未上传成功'}；还有 ${pendingUploadFiles.value.length} 个文件待继续，重新选择或拖入文件后会接着上传`
  }
  return lastError.value || `已暂存，可继续拖入缺失文件后重试发布`
})

function isSelected(name: string) {
  return selected.value.includes(name)
}

function toggleSelect(file: ReleaseFile) {
  selected.value = isSelected(file.name)
    ? selected.value.filter((item) => item !== file.name)
    : [...selected.value, file.name]
}

function toggleAll() {
  selected.value = allSelected.value ? [] : files.value.map((file) => file.name)
}

function clearSelection() {
  selected.value = []
}

function iconOf(name: string) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (['yml', 'yaml', 'json'].includes(ext)) return Document
  if (ext === 'blockmap') return Files
  return Box
}

function iconClass(name: string) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return ['yml', 'yaml', 'json'].includes(ext) ? 'is-manifest' : 'is-binary'
}

/** 主干名突出、扩展名弱化（对齐桌面文件管理网格） */
function nameParts(name: string) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext: name.slice(dot) }
}

function setSort(field: 'name' | 'size' | 'mtime') {
  if (sortBy.value === field) {
    sortOrder.value = sortOrder.value === 'asc' ? 'desc' : 'asc'
  } else {
    sortBy.value = field
    sortOrder.value = field === 'name' ? 'asc' : 'desc'
  }
}

async function refresh() {
  loading.value = true
  try {
    // 拦截器成功分支直接返回 Result 信封：解构 data 即文件数组
    const data = await apiGet('/admin/releases')
    files.value = (data ?? []) as ReleaseFile[]
    loadError.value = ''
    selected.value = selected.value.filter((name) => files.value.some((file) => file.name === name))
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : '加载发布文件失败'
  } finally {
    loading.value = false
  }
}

function resetStaged() {
  stagedToken.value = null
  lastError.value = ''
  pendingUploadFiles.value = []
}

async function discardStaged(silent = false) {
  const token = stagedToken.value
  resetStaged()
  if (!token) return
  try {
    await api.delete(`/admin/releases/stage/${encodeURIComponent(token)}`)
  } catch {
    // 暂存会由服务端超时自动清理
  }
  if (!silent) ElMessage.info('已放弃本次上传')
}

async function commitStaged() {
  if (!stagedToken.value) return false
  phase.value = 'committing'
  try {
    await api.post('/admin/releases/commit', { token: stagedToken.value }, { timeout: 0, skipErrorToast: true })
    return true
  } catch (err) {
    // 校验失败保留暂存：底部条展示原因，用户可补传后重试
    lastError.value = err instanceof Error ? err.message : '发布失败'
    return false
  } finally {
    phase.value = 'idle'
  }
}

function enqueueUploadFiles(list: FileList | File[]) {
  if (!canWrite.value) return
  const incoming = Array.from(list).filter(Boolean)
  if (incoming.length === 0) return
  // commit 会把暂存目录原子落位并删除；发布校验通常很快，这期间不往旧 token 追加文件。
  if (phase.value === 'committing') {
    ElMessage.warning('正在校验并发布，请稍后再拖入文件')
    return
  }

  pendingUploadFiles.value.push(...incoming)
  if (uploadWorkerRunning) {
    uploadTotal.value += incoming.length
    return
  }

  uploadIndex.value = 0
  uploadTotal.value = pendingUploadFiles.value.length
  progress.value = 0
  void processUploadQueue()
}

async function processUploadQueue() {
  if (uploadWorkerRunning) return
  uploadWorkerRunning = true
  busy.value = true
  phase.value = 'uploading'
  let createdToken = false
  let processedInWorker = 0

  try {
    while (pendingUploadFiles.value.length > 0) {
      const file = pendingUploadFiles.value.shift()!
      const completedBeforeFile = uploadIndex.value
      uploadName.value = file.name
      uploadLoadedBytes.value = 0
      uploadTotalBytes.value = file.size

      const form = new FormData()
      form.append('files', file, file.name)
      const data = await apiPost(
        `/admin/releases/stage${stagedToken.value ? `?token=${encodeURIComponent(stagedToken.value)}` : ''}`,
        form,
        {
          timeout: 0,
          skipErrorToast: true,
          // 实例默认头是 application/json，axios 会把 FormData 序列化成 JSON（实测 files 变 {}）；
          // 显式 multipart 让 axios 自动补 boundary，后端才能收到真正的 multipart。
          headers: { 'Content-Type': 'multipart/form-data' },
          // 单文件可达 160MB+：按字节实时上报，进度条不能等整个文件传完才动
          onUploadProgress: (event) => {
            if (event.total && uploadTotal.value > 0) {
              uploadLoadedBytes.value = event.loaded
              progress.value = Math.round(
                ((completedBeforeFile + event.loaded / event.total) / uploadTotal.value) * 100,
              )
            }
          },
        },
      )

      const stagedData = data as StageResult | null
      if (!stagedData?.token) throw new Error('服务端未返回暂存令牌')
      if (!stagedToken.value) {
        stagedToken.value = stagedData.token
        createdToken = true
      }

      uploadIndex.value += 1
      processedInWorker += 1
      progress.value = uploadTotal.value > 0
        ? Math.round((uploadIndex.value / uploadTotal.value) * 100)
        : 100
    }

    if (stagedToken.value) {
      const ok = await commitStaged()
      if (ok) {
        ElMessage.success(`发布成功：${processedInWorker} 个文件已落位`)
        resetStaged()
        await refresh()
      }
    }
  } catch (err) {
    // stage 阶段失败：令牌是本次新建且还没有内容时直接丢弃；已暂存内容保留，可补传后重试发布。
    if (createdToken && progress.value === 0) {
      await discardStaged(true)
    }
    lastError.value = err instanceof Error ? err.message : '上传失败'
    if (!hasStaged.value) ElMessage.error(lastError.value)
  } finally {
    uploadWorkerRunning = false
    busy.value = false
    phase.value = 'idle'
    progress.value = 0
    uploadIndex.value = 0
    uploadTotal.value = 0
    uploadName.value = ''
    uploadLoadedBytes.value = 0
    uploadTotalBytes.value = 0
  }
}

async function retryCommit() {
  if (!stagedToken.value || busy.value) return
  busy.value = true
  const ok = await commitStaged()
  busy.value = false
  if (ok) {
    ElMessage.success('发布成功')
    resetStaged()
    await refresh()
  }
}

function pickFiles() {
  if (!canWrite.value || phase.value === 'committing') return
  fileInputRef.value?.click()
}

function onPickFiles(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files) enqueueUploadFiles(input.files)
  input.value = ''
}

function onDrop(event: DragEvent) {
  dragDepth.value = 0
  if (event.dataTransfer?.files?.length) enqueueUploadFiles(event.dataTransfer.files)
}

async function downloadSelected() {
  for (const file of selectedFiles.value) {
    const anchor = document.createElement('a')
    anchor.href = file.url
    anchor.download = file.name
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

async function removeSelected() {
  if (!canWrite.value || selectedFiles.value.length === 0) return
  const names = [...selected.value]
  try {
    await ElMessageBox.confirm(
      `确定要删除选中的 ${names.length} 个文件吗？\n${names.join('\n')}`,
      '删除发布文件',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  const failed: string[] = []
  for (const name of names) {
    try {
      await api.delete(`/admin/releases/${encodeURIComponent(name)}`, { skipErrorToast: true })
    } catch {
      failed.push(name)
    }
  }
  if (failed.length) ElMessage.error(`部分文件删除失败：${failed.join('、')}`)
  else ElMessage.success(`已删除 ${names.length} 个文件`)
  clearSelection()
  await refresh()
}

async function openFile(file: ReleaseFile) {
  const anchor = document.createElement('a')
  anchor.href = file.url
  anchor.target = '_blank'
  anchor.rel = 'noopener'
  anchor.click()
}

onMounted(refresh)
</script>

<template>
  <div class="release-publish">
    <div class="fm-header">
      <span class="fm-title">客户端发布</span>
      <div class="fm-header-actions">
        <el-radio-group v-model="viewMode" size="small">
          <el-radio-button value="grid" title="图标视图"><el-icon><Grid /></el-icon></el-radio-button>
          <el-radio-button value="list" title="列表视图"><el-icon><List /></el-icon></el-radio-button>
        </el-radio-group>
        <el-dropdown trigger="click" @command="setSort">
          <button class="fm-icon-btn" title="排序"><el-icon><Sort /></el-icon></button>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="name">
                <span>按名称</span>
                <el-icon v-if="sortBy === 'name'" class="fm-sort-flag">
                  <CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else />
                </el-icon>
              </el-dropdown-item>
              <el-dropdown-item command="size">
                <span>按大小</span>
                <el-icon v-if="sortBy === 'size'" class="fm-sort-flag">
                  <CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else />
                </el-icon>
              </el-dropdown-item>
              <el-dropdown-item command="mtime">
                <span>按修改时间</span>
                <el-icon v-if="sortBy === 'mtime'" class="fm-sort-flag">
                  <CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else />
                </el-icon>
              </el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <button class="fm-icon-btn" title="刷新" :disabled="loading" @click="refresh">
          <el-icon><Refresh /></el-icon>
        </button>
      </div>
    </div>

    <div
      class="fm-body"
      :class="{ 'is-dragover': dragDepth > 0 }"
      v-loading="loading"
      @dragenter.prevent="dragDepth += 1"
      @dragover.prevent
      @dragleave.prevent="dragDepth = Math.max(0, dragDepth - 1)"
      @drop.prevent="onDrop"
    >
      <div v-if="loadError" class="fm-empty">
        <p>加载失败：{{ loadError }}</p>
        <button class="fm-text-btn" @click="refresh">重试</button>
      </div>
      <div v-else-if="sortedFiles.length === 0" class="fm-empty">
        <el-icon :size="40"><FolderOpened /></el-icon>
        <p>空目录</p>
        <p class="fm-empty-hint">
          {{ canWrite ? '拖拽安装包或更新清单到此处即可上传发布' : '还没有已发布的客户端文件' }}
        </p>
      </div>
      <template v-else-if="viewMode === 'grid'">
        <div class="fm-grid">
          <div
            v-for="file in sortedFiles"
            :key="file.name"
            class="fm-grid-cell"
            :class="{ selected: isSelected(file.name) }"
            @click="toggleSelect(file)"
            @dblclick="openFile(file)"
          >
            <span v-if="isSelected(file.name)" class="fm-grid-check"><el-icon><Check /></el-icon></span>
            <el-icon class="fm-grid-icon" :class="iconClass(file.name)" :size="34">
              <component :is="iconOf(file.name)" />
            </el-icon>
            <div class="fm-grid-name" :title="file.name">
              <span>{{ nameParts(file.name).stem }}</span><span class="fm-grid-ext">{{ nameParts(file.name).ext }}</span>
            </div>
            <div class="fm-grid-meta">{{ formatSize(file.size) }} · {{ formatTime(file.mtime) }}</div>
          </div>
        </div>
      </template>
      <el-table
        v-else
        :data="sortedFiles"
        size="small"
        stripe
        style="width: 100%"
        @row-click="(row: ReleaseFile) => toggleSelect(row)"
      >
        <el-table-column width="42">
          <template #default="{ row }">
            <el-checkbox :model-value="isSelected(row.name)" @click.stop @change="toggleSelect(row)" />
          </template>
        </el-table-column>
        <el-table-column prop="name" label="文件名" min-width="280" show-overflow-tooltip />
        <el-table-column label="大小" width="110">
          <template #default="{ row }">{{ formatSize(row.size) }}</template>
        </el-table-column>
        <el-table-column label="更新时间" width="170">
          <template #default="{ row }">{{ formatTime(row.mtime) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="112" fixed="right">
          <template #default="{ row }">
            <div class="fm-row-actions">
              <el-button link type="primary" size="small" tag="a" :href="row.url" target="_blank" @click.stop>下载</el-button>
              <el-button
                v-if="canWrite"
                link
                type="danger"
                size="small"
                @click.stop="selected = [row.name]; removeSelected()"
              >删除</el-button>
            </div>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <div v-if="hasStaged || busy || lastError" class="fm-upload-progress" :class="{ 'is-error': !busy && !!lastError }">
      <div class="fm-upload-progress-head">
        <span :title="stripLabel">{{ stripLabel }}</span>
        <span v-if="!busy && hasStaged" class="fm-strip-actions">
          <button class="fm-text-btn" @click="retryCommit">重试发布</button>
          <button class="fm-text-btn" @click="discardStaged()">放弃</button>
        </span>
      </div>
      <el-progress
        v-if="phase === 'uploading'"
        :percentage="progress"
        :stroke-width="6"
        :show-text="false"
      />
    </div>

    <div class="fm-statusbar">
      <span class="fm-counts">
        共 {{ files.length }} 项
        <template v-if="selected.length > 0"> · 已选 {{ selected.length }} 项</template>
      </span>
      <div class="fm-status-actions">
        <button class="fm-text-btn" :disabled="!files.length" @click="toggleAll">
          {{ allSelected ? '全不选' : '全选' }}
        </button>
        <template v-if="canWrite">
          <button class="fm-text-btn" :disabled="phase === 'committing'" @click="pickFiles">
            <el-icon><Upload /></el-icon>上传文件
          </button>
          <button class="fm-text-btn" :disabled="selected.length === 0 || busy" @click="removeSelected">
            <el-icon><Delete /></el-icon>删除
          </button>
        </template>
        <button class="fm-text-btn" :disabled="selected.length === 0" @click="downloadSelected">
          <el-icon><Download /></el-icon>下载
        </button>
      </div>
    </div>

    <input ref="fileInputRef" class="fm-hidden-input" type="file" multiple @change="onPickFiles" />
  </div>
</template>

<style scoped>
.release-publish {
  display: flex;
  flex-direction: column;
  height: calc(100vh - 140px);
  min-height: 420px;
  background: var(--mao-surface, #fff);
  border: 1px solid var(--mao-border, #e4e7ed);
  border-radius: 10px;
  overflow: hidden;
}

.fm-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 14px 8px;
}

.fm-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--mao-ink, #1f2329);
}

.fm-header-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.fm-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--mao-muted, #666);
  cursor: pointer;
}

.fm-icon-btn:hover:not(:disabled) {
  background: var(--mao-canvas, #f5f5f5);
  color: var(--mao-ink, #1f2329);
}

.fm-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.fm-sort-flag {
  margin-left: 4px;
  font-size: 10px;
}

.fm-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  position: relative;
  transition: box-shadow 0.15s;
}

.fm-body.is-dragover {
  box-shadow: inset 0 0 0 2px var(--mao-accent, #409eff);
}

/* 网格与桌面端文件管理同一套密度（110px 格 + 34px 图标 + 单行 meta） */
.fm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
  gap: 8px;
  padding: 12px;
  align-content: start;
}

.fm-grid-cell {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 14px 8px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: default;
  user-select: none;
}

.fm-grid-cell:hover {
  background: var(--mao-canvas, #f5f5f5);
}

.fm-grid-cell.selected {
  border-color: var(--mao-accent, #409eff);
  background: color-mix(in srgb, var(--mao-accent, #409eff) 8%, transparent);
}

.fm-grid-check {
  position: absolute;
  top: 4px;
  left: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--mao-accent, #409eff);
  color: #fff;
  font-size: 11px;
}

.fm-grid-icon.is-manifest {
  color: var(--mao-accent, #409eff);
}

.fm-grid-icon.is-binary {
  color: var(--mao-muted, #909399);
}

.fm-grid-name {
  max-width: 100%;
  font-size: 12px;
  color: var(--mao-ink, #1f2329);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fm-grid-ext {
  color: var(--mao-muted, #999);
}

.fm-grid-meta {
  max-width: 100%;
  font-size: 11px;
  color: var(--mao-muted, #999);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 列表行内操作：下载 / 删除同一行，字重与字号比默认按钮轻一档 */
.fm-row-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.fm-row-actions :deep(.el-button) {
  margin-left: 0;
  padding: 0;
  height: auto;
  font-size: 12px;
  font-weight: 400;
}

.fm-row-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.fm-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 48px 16px;
  color: var(--mao-muted, #666);
  font-size: 12px;
}

.fm-empty p {
  margin: 0;
}

.fm-empty-hint {
  color: var(--mao-muted, #999);
}

.fm-upload-progress {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 14px;
  border-top: 1px solid var(--mao-border, #e0e0e0);
  font-size: 12px;
  color: var(--mao-ink, #1f2329);
}

.fm-upload-progress.is-error {
  color: var(--el-color-danger, #f56c6c);
}

.fm-upload-progress-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.fm-upload-progress-head > span:first-child {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fm-strip-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.fm-statusbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 14px;
  border-top: 1px solid var(--mao-border, #e0e0e0);
  font-size: 11px;
  color: var(--mao-muted, #666);
}

.fm-counts {
  flex-shrink: 0;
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
  border-radius: 4px;
  background: transparent;
  color: var(--mao-muted, #666);
  font-size: 11px;
  cursor: pointer;
}

.fm-text-btn:hover:not(:disabled) {
  background: var(--mao-canvas, #f5f5f5);
  color: var(--mao-accent, #409eff);
}

.fm-text-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.fm-hidden-input {
  display: none;
}
</style>
