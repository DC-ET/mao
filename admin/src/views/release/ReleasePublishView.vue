<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { UploadFilled } from '@element-plus/icons-vue'
import { api } from '../../api'
import { useAuthStore } from '../../stores/auth'
import ResponsivePagination from '../../components/ResponsivePagination.vue'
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
const pending = ref<File[]>([])
const isDragover = ref(false)
const busy = ref(false)
const phase = ref<'idle' | 'uploading' | 'committing'>('idle')
const progress = ref(0)
const fileInputRef = ref<HTMLInputElement | null>(null)
const currentPage = ref(1)
const pageSize = ref(20)

const pagedFiles = computed(() => files.value.slice((currentPage.value - 1) * pageSize.value, currentPage.value * pageSize.value))

async function refresh() {
  try {
    const res = await api.get<{ code: number; data: ReleaseFile[] }>('/admin/releases')
    files.value = res.data.data ?? []
    currentPage.value = 1
  } catch {
    // 拦截器已提示
  }
}

function addFiles(list: FileList | File[]) {
  if (!canWrite.value) return
  for (const file of Array.from(list)) {
    if (!pending.value.some((item) => item.name === file.name)) pending.value.push(file)
  }
}

function onFileInputChange(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files) addFiles(input.files)
  input.value = ''
}

function handleDrop(event: DragEvent) {
  isDragover.value = false
  if (event.dataTransfer?.files) addFiles(event.dataTransfer.files)
}

function triggerFileInput() {
  if (canWrite.value && !busy.value) fileInputRef.value?.click()
}

function removePending(name: string) {
  pending.value = pending.value.filter((file) => file.name !== name)
}

async function publish() {
  if (!canWrite.value || busy.value || pending.value.length === 0) return
  busy.value = true
  progress.value = 0
  let stageToken: string | null = null
  try {
    phase.value = 'uploading'
    const form = new FormData()
    for (const file of pending.value) form.append('files', file, file.name)
    const staged = await api.post<{ code: number; data: StageResult }>('/admin/releases/stage', form, {
      timeout: 0,
      onUploadProgress: (event) => {
        if (event.total) progress.value = Math.round((event.loaded * 100) / event.total)
      },
    })
    stageToken = staged.data.data?.token ?? null
    if (!stageToken) throw new Error('服务端未返回暂存令牌')

    phase.value = 'committing'
    await api.post('/admin/releases/commit', { token: stageToken }, { timeout: 0 })
    ElMessage.success(`发布成功：${pending.value.length} 个文件已落位`)
    pending.value = []
    await refresh()
  } catch (err) {
    if (stageToken) {
      try {
        await api.delete(`/admin/releases/stage/${encodeURIComponent(stageToken)}`)
      } catch {
        // 暂存会由服务端超时自动清理
      }
    }
    const message = err instanceof Error ? err.message : '发布失败'
    if (message !== '服务端未返回暂存令牌') ElMessage.error(message)
  } finally {
    busy.value = false
    phase.value = 'idle'
    progress.value = 0
  }
}

async function removeFile(row: ReleaseFile) {
  if (!canWrite.value) return
  try {
    await ElMessageBox.confirm(`确定要删除发布文件「${row.name}」吗？`, '确认', { type: 'warning' })
    await api.delete(`/admin/releases/${encodeURIComponent(row.name)}`)
    ElMessage.success('已删除')
    await refresh()
  } catch {
    // 取消或拦截器已提示
  }
}

onMounted(refresh)
</script>

<template>
  <div class="release-publish">
    <el-card class="page-card" shadow="never">
      <template #header>
        <div class="card-header">
          <div>
            <div class="card-title">客户端发布</div>
            <div class="card-subtitle">上传桌面端 / 安卓更新包到 releases 目录，客户端自动更新从此读取</div>
          </div>
          <el-button :loading="busy" @click="refresh">刷新列表</el-button>
        </div>
      </template>

      <el-alert
        type="info"
        :closable="false"
        show-icon
        title="发布规则"
        description="系统按清单校验 sha512 与文件大小，先落位安装包、最后写更新清单，避免客户端下载到半截文件。旧版本不会自动清理，删除文件需二次确认。"
        style="margin-bottom: 16px"
      />

      <div
        v-if="!canWrite"
        class="upload-zone is-disabled"
      >
        <div class="upload-text">当前账号没有发布客户端的权限（release:write）</div>
      </div>
      <template v-else>
        <div
          class="upload-zone"
          :class="{ 'is-dragover': isDragover }"
          @dragover.prevent="isDragover = true"
          @dragleave.prevent="isDragover = false"
          @drop.prevent="handleDrop"
          @click="triggerFileInput"
        >
          <input
            ref="fileInputRef"
            type="file"
            multiple
            style="display: none"
            @change="onFileInputChange"
          />
          <el-icon class="upload-icon"><UploadFilled /></el-icon>
          <div class="upload-text">拖动或点击选择本次要发布的文件</div>
          <div class="upload-hint">
            可一次选择安装包、.blockmap 与更新清单（latest.yml / latest-mac.yml / android-latest.json）。
            清单引用的安装包必须同时在本次选择中，且 sha512 一致。
          </div>
        </div>

        <div v-if="pending.length" class="pending-list">
          <div class="pending-title">待发布（{{ pending.length }}）</div>
          <div class="pending-chips">
            <el-tag
              v-for="file in pending"
              :key="file.name"
              class="pending-chip"
              type="info"
              closable
              :disable-transitions="false"
              @close="removePending(file.name)"
            >
              {{ file.name }} · {{ formatSize(file.size) }}
            </el-tag>
          </div>
          <div class="pending-actions">
            <el-button type="primary" :loading="busy" :disabled="!pending.length" @click="publish">
              {{ phase === 'uploading' ? '上传中…' : phase === 'committing' ? '校验发布中…' : '开始发布' }}
            </el-button>
            <span v-if="phase === 'uploading'" class="progress-text">上传 {{ progress }}%</span>
          </div>
        </div>
      </template>
    </el-card>

    <el-card class="page-card" shadow="never" style="margin-top: 16px">
      <template #header>
        <div class="card-header">
          <div class="card-title">当前发布文件（{{ files.length }}）</div>
        </div>
      </template>
      <el-table :data="pagedFiles" stripe style="width: 100%">
        <el-table-column prop="name" label="文件名" min-width="280" show-overflow-tooltip />
        <el-table-column label="大小" width="120">
          <template #default="{ row }">{{ formatSize(row.size) }}</template>
        </el-table-column>
        <el-table-column label="更新时间" width="180">
          <template #default="{ row }">{{ formatTime(row.mtime) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="160" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" tag="a" :href="row.url" target="_blank">下载</el-button>
            <el-button v-if="canWrite" link type="danger" @click="removeFile(row)">删除</el-button>
          </template>
        </el-table-column>
        <template #empty><el-empty description="暂无发布文件" /></template>
      </el-table>
      <ResponsivePagination
        v-model:current-page="currentPage"
        v-model:page-size="pageSize"
        :total="files.length"
      />
    </el-card>
  </div>
</template>

<style scoped>
.release-publish {
  max-width: 1200px;
}
.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.card-title {
  font-weight: 600;
  color: var(--mao-ink, #1f2329);
}
.card-subtitle {
  margin-top: 4px;
  font-size: 12px;
  color: var(--mao-muted, #8a9099);
}
.upload-zone {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 150px;
  padding: 20px;
  border: 1px dashed var(--mao-border, #dcdfe6);
  border-radius: 10px;
  background: var(--mao-canvas, #f7f8fa);
  cursor: pointer;
  transition: border-color 0.2s, background 0.2s;
}
.upload-zone:hover,
.upload-zone.is-dragover {
  border-color: var(--mao-accent, #409eff);
  background: var(--mao-accent-bg, #ecf5ff);
}
.upload-zone.is-disabled {
  cursor: default;
  opacity: 0.7;
}
.upload-icon {
  font-size: 34px;
  color: var(--mao-accent, #409eff);
  margin-bottom: 10px;
}
.upload-text {
  font-size: 14px;
  color: var(--mao-ink, #1f2329);
}
.upload-hint {
  margin-top: 8px;
  font-size: 12px;
  color: var(--mao-muted, #8a9099);
  text-align: center;
  line-height: 1.6;
}
.pending-list {
  margin-top: 16px;
}
.pending-title {
  font-size: 13px;
  font-weight: 600;
  margin-bottom: 8px;
}
.pending-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.pending-chip {
  max-width: 100%;
}
.pending-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 14px;
}
.progress-text {
  font-size: 12px;
  color: var(--mao-muted, #8a9099);
}
</style>
