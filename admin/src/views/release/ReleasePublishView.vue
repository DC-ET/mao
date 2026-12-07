<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import {
  UploadFilled, Download, Delete, Refresh, Document, Files, Box, FolderOpened, Grid, Menu, Sort,
} from '@element-plus/icons-vue'
import { api } from '../../api'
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
const isDragover = ref(false)
const busy = ref(false)
const phase = ref<'idle' | 'uploading' | 'committing'>('idle')
const progress = ref(0)
const uploadingNames = ref<string[]>([])
const fileInputRef = ref<HTMLInputElement | null>(null)
const viewMode = ref<'grid' | 'list'>('grid')
const sortMode = ref<'name' | 'time'>('name')
const loadError = ref('')

// 两阶段上传：stage 成功后保留 token，清单校验失败可补传缺失文件后重试发布
const stagedToken = ref<string | null>(null)
const stagedNames = ref<string[]>([])
const lastError = ref('')

const allSelected = computed(() => files.value.length > 0 && selected.value.length === files.value.length)
const someSelected = computed(() => selected.value.length > 0 && !allSelected.value)

const sortedFiles = computed(() => {
  const list = [...files.value]
  if (sortMode.value === 'time') {
    list.sort((a, b) => b.mtime - a.mtime)
  } else {
    list.sort((a, b) => a.name.localeCompare(b.name))
  }
  return list
})

const hasStaged = computed(() => stagedToken.value != null && stagedNames.value.length > 0)

function iconOf(name: string) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (['zip', 'dmg', 'exe', 'apk'].includes(ext)) return Box
  if (['yml', 'yaml', 'json'].includes(ext)) return Document
  if (ext === 'blockmap') return Files
  return FolderOpened
}

function iconClass(name: string) {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return ['yml', 'yaml', 'json'].includes(ext) ? 'is-manifest' : 'is-binary'
}

async function refresh() {
  try {
    // 拦截器成功分支直接返回 Result 信封：解构 data 即文件数组
    const { data } = await api.get('/admin/releases')
    files.value = (data ?? []) as ReleaseFile[]
    loadError.value = ''
    selected.value = selected.value.filter((name) => files.value.some((file) => file.name === name))
  } catch (err) {
    // 加载失败必须可见，不能伪装成「目录为空」
    loadError.value = err instanceof Error ? err.message : '加载发布文件失败'
  }
}

function toggle(name: string) {
  selected.value = selected.value.includes(name)
    ? selected.value.filter((item) => item !== name)
    : [...selected.value, name]
}

function toggleAll() {
  selected.value = allSelected.value ? [] : files.value.map((file) => file.name)
}

function clearSelection() {
  selected.value = []
}

function resetStaged() {
  stagedToken.value = null
  stagedNames.value = []
  lastError.value = ''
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
    // 校验失败保留暂存：横幅展示原因，用户可补传后重试
    lastError.value = err instanceof Error ? err.message : '发布失败'
    return false
  } finally {
    phase.value = 'idle'
  }
}

async function uploadFiles(list: FileList | File[]) {
  if (!canWrite.value || busy.value) return
  const incoming = Array.from(list)
  if (incoming.length === 0) return

  busy.value = true
  phase.value = 'uploading'
  progress.value = 0
  uploadingNames.value = incoming.map((file) => file.name)
  let createdToken = false
  try {
    for (let i = 0; i < incoming.length; i++) {
      const file = incoming[i]!
      const form = new FormData()
      form.append('files', file, file.name)
      const { data } = await api.post(
        `/admin/releases/stage${stagedToken.value ? `?token=${encodeURIComponent(stagedToken.value)}` : ''}`,
        form,
        { timeout: 0, skipErrorToast: true },
      )
      const stagedData = data as StageResult | null
      if (!stagedData?.token) throw new Error('服务端未返回暂存令牌')
      if (!stagedToken.value) {
        stagedToken.value = stagedData.token
        createdToken = true
      }
      stagedNames.value = stagedData.files.map((item) => item.name)
      progress.value = Math.round(((i + 1) / incoming.length) * 100)
    }

    const ok = await commitStaged()
    if (ok) {
      ElMessage.success(`发布成功：${incoming.length} 个文件已落位`)
      resetStaged()
      await refresh()
    }
  } catch (err) {
    // stage 阶段失败：若令牌是本次新建且还没有内容则直接丢弃
    if (createdToken && stagedNames.value.length === 0) {
      await discardStaged(true)
    }
    lastError.value = err instanceof Error ? err.message : '上传失败'
    if (!hasStaged.value) ElMessage.error(lastError.value)
  } finally {
    busy.value = false
    phase.value = 'idle'
    progress.value = 0
    uploadingNames.value = []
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

function onDrop(event: DragEvent) {
  isDragover.value = false
  if (event.dataTransfer?.files) uploadFiles(event.dataTransfer.files)
}

function onFileInputChange(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files) uploadFiles(input.files)
  input.value = ''
}

async function deleteSelected() {
  if (!canWrite.value || selected.value.length === 0) return
  const names = [...selected.value]
  try {
    await ElMessageBox.confirm(
      `确定要删除选中的 ${names.length} 个文件吗？\n${names.join('\n')}`,
      '删除发布文件',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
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
  } catch {
    // 取消
  }
}

async function downloadSelected() {
  for (const file of files.value) {
    if (!selected.value.includes(file.name)) continue
    const anchor = document.createElement('a')
    anchor.href = file.url
    anchor.download = file.name
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
}

function switchView(mode: 'grid' | 'list') {
  viewMode.value = mode
}

function toggleSort() {
  sortMode.value = sortMode.value === 'name' ? 'time' : 'name'
}

onMounted(refresh)
</script>

<template>
  <div class="file-manager">
    <div class="toolbar">
      <div class="toolbar-left">
        <el-icon class="path-icon"><FolderOpened /></el-icon>
        <span class="path">releases /</span>
        <span class="count">{{ files.length }} 个文件</span>
        <span v-if="selected.length" class="selected-count">已选 {{ selected.length }} 个</span>
      </div>
      <div class="toolbar-right">
        <el-button
          v-if="canWrite"
          :icon="Download"
          :disabled="!selected.length || busy"
          title="下载选中的文件"
          @click="downloadSelected"
        >下载{{ selected.length ? `(${selected.length})` : '' }}</el-button>
        <el-button
          v-if="canWrite"
          type="primary"
          :icon="UploadFilled"
          :loading="busy"
          @click="fileInputRef?.click()"
        >上传文件</el-button>
        <el-button
          v-if="canWrite"
          type="danger"
          plain
          :icon="Delete"
          :disabled="!selected.length || busy"
          @click="deleteSelected"
        >删除选中</el-button>
        <el-divider direction="vertical" />
        <el-button-group>
          <el-button
            :icon="Grid"
            :type="viewMode === 'grid' ? 'primary' : ''"
            title="网格视图"
            @click="switchView('grid')"
          />
          <el-button
            :icon="Menu"
            :type="viewMode === 'list' ? 'primary' : ''"
            title="列表视图"
            @click="switchView('list')"
          />
        </el-button-group>
        <el-button
          :icon="Sort"
          :title="sortMode === 'name' ? '当前按名称排序，点击改为按时间' : '当前按时间排序，点击改为按名称'"
          @click="toggleSort"
        />
        <el-button :icon="Refresh" title="刷新" @click="refresh" />
      </div>
      <input
        ref="fileInputRef"
        type="file"
        multiple
        style="display: none"
        @change="onFileInputChange"
      />
    </div>

    <div class="subbar">
      <el-checkbox
        :model-value="allSelected"
        :indeterminate="someSelected"
        :disabled="!files.length"
        @change="toggleAll"
      >全选</el-checkbox>
      <el-button v-if="selected.length" link type="primary" @click="clearSelection">取消选择</el-button>
      <span class="hint">拖放文件到下方区域即可上传发布；点选文件后可批量下载 / 删除</span>
      <span v-if="busy" class="upload-status">
        {{ phase === 'uploading' ? '上传中' : '校验发布中' }} {{ progress ? `${progress}%` : '' }}
      </span>
    </div>

    <el-alert
      v-if="loadError"
      type="error"
      :closable="false"
      show-icon
      :title="`加载发布文件失败：${loadError}`"
      style="margin: 12px 16px 0"
    />

    <el-alert
      v-if="!canWrite"
      type="info"
      :closable="false"
      show-icon
      title="当前账号没有发布客户端的权限（release:write），只能查看与下载文件"
      style="margin: 12px 16px 0"
    />

    <el-alert
      v-if="hasStaged"
      class="staged-alert"
      :type="lastError ? 'error' : 'info'"
      :closable="false"
      show-icon
    >
      <template #title>
        <span v-if="lastError">{{ lastError }}</span>
        <span v-else>已暂存 {{ stagedNames.length }} 个文件</span>
      </template>
      <div class="staged-body">
        <div class="staged-chips">
          <el-tag v-for="name in stagedNames" :key="name" size="small" type="info" class="staged-chip">{{ name }}</el-tag>
        </div>
        <div class="staged-actions">
          <el-button size="small" type="primary" :disabled="busy" @click="retryCommit">重试发布</el-button>
          <el-button size="small" :disabled="busy" @click="discardStaged()">放弃</el-button>
        </div>
      </div>
    </el-alert>

    <div
      class="file-area"
      :class="{ 'is-dragover': isDragover, 'is-busy': busy }"
      @dragover.prevent="isDragover = true"
      @dragleave.prevent="isDragover = false"
      @drop.prevent="onDrop"
    >
      <div v-if="files.length === 0 && !busy" class="empty-area">
        <el-icon class="empty-icon"><FolderOpened /></el-icon>
        <div class="empty-text">当前目录为空</div>
        <div class="empty-hint">把安装包或更新清单拖到这里即可上传发布</div>
      </div>

      <div v-else-if="viewMode === 'grid'" class="file-grid">
        <div
          v-for="file in sortedFiles"
          :key="file.name"
          class="file-card"
          :class="{ 'is-selected': selected.includes(file.name) }"
          @click="canWrite && toggle(file.name)"
        >
          <div class="card-top">
            <el-checkbox
              v-if="canWrite"
              :model-value="selected.includes(file.name)"
              @click.stop
              @change="toggle(file.name)"
            />
            <a
              class="download-link"
              :href="file.url"
              target="_blank"
              title="下载文件"
              @click.stop
            >
              <el-icon><Download /></el-icon>
            </a>
          </div>
          <el-icon class="file-icon" :class="iconClass(file.name)" :size="38"><component :is="iconOf(file.name)" /></el-icon>
          <div class="file-name" :title="file.name">{{ file.name }}</div>
          <div class="file-meta">{{ formatSize(file.size) }} · {{ formatTime(file.mtime) }}</div>
        </div>
      </div>

      <el-table
        v-else
        :data="sortedFiles"
        stripe
        style="width: 100%"
        @row-click="(row: ReleaseFile) => canWrite && toggle(row.name)"
      >
        <el-table-column width="46">
          <template #default="{ row }">
            <el-checkbox
              :model-value="selected.includes(row.name)"
              @click.stop
              @change="toggle(row.name)"
            />
          </template>
        </el-table-column>
        <el-table-column prop="name" label="文件名" min-width="280" show-overflow-tooltip />
        <el-table-column label="大小" width="120">
          <template #default="{ row }">{{ formatSize(row.size) }}</template>
        </el-table-column>
        <el-table-column label="更新时间" width="180">
          <template #default="{ row }">{{ formatTime(row.mtime) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="120" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" tag="a" :href="row.url" target="_blank" @click.stop>下载</el-button>
            <el-button
              v-if="canWrite"
              link
              type="danger"
              @click.stop="selected = [row.name]; deleteSelected()"
            >删除</el-button>
          </template>
        </el-table-column>
      </el-table>

      <div v-if="isDragover && canWrite" class="drop-overlay">
        <el-icon class="overlay-icon"><UploadFilled /></el-icon>
        <div class="overlay-text">松开鼠标即可上传到 releases 目录</div>
        <div class="overlay-hint">清单引用的安装包须在同一批文件中，服务端会按 sha512 校验；校验失败可补传后重试</div>
      </div>

      <div v-if="busy" class="busy-overlay">
        <div class="busy-box">
          <div class="busy-title">{{ phase === 'uploading' ? '正在上传…' : '正在校验并发布…' }}</div>
          <div class="busy-names">{{ uploadingNames.join('、') }}</div>
          <el-progress v-if="phase === 'uploading'" :percentage="progress" :stroke-width="6" />
        </div>
      </div>
    </div>

    <div class="footer-note">
      安装包先落位、更新清单最后写入；旧版本不会自动清理。删除仍被更新清单引用的文件会被服务端拒绝。
    </div>
  </div>
</template>

<style scoped>
.file-manager {
  display: flex;
  flex-direction: column;
  min-height: calc(100vh - 160px);
  padding: 0 4px;
}
.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  padding: 12px 16px;
  background: var(--mao-surface, #fff);
  border: 1px solid var(--mao-border, #e4e7ed);
  border-radius: 10px 10px 0 0;
}
.toolbar-left,
.toolbar-right {
  display: flex;
  align-items: center;
  gap: 10px;
}
.path-icon {
  font-size: 18px;
  color: var(--mao-accent, #409eff);
}
.path {
  font-size: 15px;
  font-weight: 600;
  color: var(--mao-ink, #1f2329);
}
.count,
.selected-count {
  font-size: 12px;
  color: var(--mao-muted, #8a9099);
}
.selected-count {
  color: var(--mao-accent, #409eff);
}
.subbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 16px;
  background: var(--mao-surface, #fff);
  border: 1px solid var(--mao-border, #e4e7ed);
  border-top: 0;
  font-size: 12px;
}
.hint {
  color: var(--mao-muted, #8a9099);
}
.upload-status {
  margin-left: auto;
  color: var(--mao-accent, #409eff);
}
.staged-alert {
  margin: 12px 16px 0;
}
.staged-body {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.staged-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 4px;
}
.staged-chip {
  max-width: 320px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.staged-actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}
.file-area {
  position: relative;
  flex: 1;
  min-height: 320px;
  padding: 16px;
  overflow: auto;
  background: var(--mao-canvas, #f7f8fa);
  border: 1px solid var(--mao-border, #e4e7ed);
  border-top: 0;
  border-radius: 0 0 10px 10px;
  transition: background 0.2s, box-shadow 0.2s;
}
.file-area.is-dragover {
  box-shadow: inset 0 0 0 2px var(--mao-accent, #409eff);
}
.file-area.is-busy {
  pointer-events: none;
  opacity: 0.75;
}
.file-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(148px, 1fr));
  gap: 8px;
}
.file-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 20px 10px 14px;
  border: 1px solid transparent;
  border-radius: 10px;
  cursor: pointer;
  transition: background 0.15s, border-color 0.15s;
}
.file-card:hover {
  background: var(--mao-surface, #fff);
}
.file-card.is-selected {
  background: var(--mao-accent-bg, #ecf5ff);
  border-color: var(--mao-accent, #409eff);
}
.card-top {
  position: absolute;
  top: 8px;
  left: 8px;
  right: 8px;
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.download-link {
  color: var(--mao-muted, #8a9099);
}
.download-link:hover {
  color: var(--mao-accent, #409eff);
}
.file-icon {
  margin-top: 10px;
}
.file-icon.is-manifest {
  color: var(--mao-accent, #409eff);
}
.file-icon.is-binary {
  color: var(--mao-muted, #8a9099);
}
.file-name {
  max-width: 100%;
  overflow: hidden;
  font-size: 13px;
  font-weight: 500;
  color: var(--mao-ink, #1f2329);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.file-meta {
  font-size: 11px;
  color: var(--mao-muted, #8a9099);
}
.empty-area,
.drop-overlay,
.busy-overlay {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 280px;
  color: var(--mao-muted, #8a9099);
}
.empty-icon,
.overlay-icon {
  font-size: 44px;
  color: var(--mao-accent, #409eff);
}
.empty-text,
.overlay-text,
.busy-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--mao-ink, #1f2329);
}
.empty-hint,
.overlay-hint {
  font-size: 12px;
}
.drop-overlay,
.busy-overlay {
  position: absolute;
  inset: 0;
  background: color-mix(in srgb, var(--mao-surface, #fff) 92%, transparent);
  z-index: 2;
}
.drop-overlay {
  border: 2px dashed var(--mao-accent, #409eff);
  border-radius: 10px;
}
.busy-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  width: min(520px, 90%);
}
.busy-names {
  max-width: 100%;
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
}
.footer-note {
  margin-top: 10px;
  font-size: 12px;
  line-height: 1.6;
  color: var(--mao-muted, #8a9099);
}
</style>
