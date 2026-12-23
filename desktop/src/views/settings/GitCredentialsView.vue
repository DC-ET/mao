<template>
  <div class="git-credentials-page">
    <!-- 独立访问时的页面级头；嵌入「凭据」页时仅渲染区块头 -->
    <header v-if="!embedded" class="page-header">
      <div class="header-copy">
        <h1 class="page-title">Git 凭证</h1>
        <p class="page-desc">
          按 Git 域名配置个人 Access Token，用于云端模式克隆私有仓库及 Shell 中的 git 远程操作。
          未配置的域名会自动使用管理员配置的系统默认凭证（通常为只读）；需要写权限请添加自己的 Token，
          同域名添加后即以个人 Token 为准。
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="create-btn" @click="openCreateDialog">
          <el-icon :size="14"><Plus /></el-icon>
          <span>新增凭证</span>
        </button>
      </div>
    </header>

    <div v-else class="section-header">
      <div class="section-heading">
        <h2 class="section-title">Git 凭证</h2>
        <span v-if="!loading" class="section-count">{{ credentials.length }} 条</span>
      </div>
      <button type="button" class="create-btn is-compact" @click="openCreateDialog">
        <el-icon :size="13"><Plus /></el-icon>
        <span>新增凭证</span>
      </button>
    </div>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载 Git 凭证">
      <div v-for="n in 2" :key="n" class="skeleton-card">
        <div class="skeleton-line skeleton-line-lg" />
        <div class="skeleton-line skeleton-line-md" />
        <div class="skeleton-pill skeleton-pill-time" />
      </div>
    </div>

    <!-- 空态 -->
    <div v-else-if="credentials.length === 0" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><Key /></el-icon>
      </div>
      <p class="empty-title">暂无个人 Git 凭证</p>
      <p class="empty-desc">未配置的域名会使用系统默认（通常只读），需要写权限时添加自己的 Token</p>
      <button type="button" class="empty-action-btn is-primary" @click="openCreateDialog">
        <el-icon :size="13"><Plus /></el-icon>
        <span>新增凭证</span>
      </button>
    </div>

    <!-- 凭证卡片列表 -->
    <div v-else class="credential-list">
      <article
        v-for="item in credentials"
        :key="item.id"
        class="credential-card"
        :class="{ 'is-deleting': deletingId === item.id }"
      >
        <div class="credential-header">
          <div class="credential-title-row">
            <span class="credential-domain">{{ item.domain }}</span>
            <span class="meta-badge personal-badge">个人 Token</span>
          </div>
          <div class="row-actions">
            <template v-if="deletingId === item.id">
              <button type="button" class="row-action-btn is-danger-solid" @click="confirmDelete(item)">
                <span>确认删除</span>
              </button>
              <button type="button" class="row-action-btn" @click="deletingId = null">
                <span>取消</span>
              </button>
            </template>
            <template v-else>
              <button type="button" class="row-action-btn" @click="openEditDialog(item)">
                <el-icon :size="12"><Edit /></el-icon>
                <span>编辑</span>
              </button>
              <button type="button" class="row-action-btn is-danger" @click="deletingId = item.id">
                <el-icon :size="12"><Delete /></el-icon>
                <span>删除</span>
              </button>
            </template>
          </div>
        </div>

        <div class="credential-meta">
          <div class="credential-meta-left">
            <span class="credential-token">
              <el-icon :size="11" class="token-icon"><Lock /></el-icon>
              <span>{{ item.accessToken }}</span>
            </span>
            <span v-if="item.description" class="credential-desc">{{ item.description }}</span>
          </div>
          <span class="credential-time">
            <el-icon :size="11" class="time-icon"><Clock /></el-icon>
            <span>更新于 {{ formatTime(item.updatedAt) }}</span>
          </span>
        </div>
      </article>
    </div>

    <!-- 系统默认灰行区：仅展示、不可编辑 -->
    <div v-if="!loading && visibleSystemDefaults.length > 0" class="system-defaults">
      <div class="system-defaults-title">
        系统默认
        <span class="system-defaults-hint">未配置个人 Token 的域名使用以下只读凭证</span>
      </div>
      <div v-for="item in visibleSystemDefaults" :key="item.domain" class="system-default-card">
        <div class="system-default-row">
          <span class="system-default-domain">{{ item.domain }}</span>
          <span class="system-badge">系统默认</span>
        </div>
        <p v-if="item.description" class="system-default-desc">{{ item.description }}</p>
      </div>
    </div>

    <!-- 新增 / 编辑弹窗 -->
    <el-dialog
      v-model="dialogVisible"
      :title="isEditing ? '编辑 Git 凭证' : '新增 Git 凭证'"
      width="min(480px, calc(100vw - 32px))"
      class="git-credential-dialog management-dialog"
      append-to-body
      @closed="resetForm"
    >
      <el-form :model="form" label-position="top" @keydown="handleDialogKeydown">
        <el-form-item v-if="!isEditing" label="域名" :error="domainError">
          <el-input
            v-model="form.domain"
            placeholder="如 github.com、gitlab.com、git.example.com"
            @input="validateDomain"
          />
        </el-form-item>
        <el-form-item v-else label="域名">
          <el-input :model-value="form.domain" disabled />
        </el-form-item>
        <el-form-item label="Access Token">
          <el-input
            v-model="form.accessToken"
            :type="showToken ? 'text' : 'password'"
            :placeholder="isEditing ? '留空则不修改 Token' : '粘贴 Personal Access Token'"
          >
            <template #suffix>
              <button
                type="button"
                class="input-icon-btn"
                :aria-label="showToken ? '隐藏 Token' : '显示 Token'"
                @click="showToken = !showToken"
              >
                <el-icon><Hide v-if="showToken" /><View v-else /></el-icon>
              </button>
            </template>
          </el-input>
        </el-form-item>
        <el-form-item label="备注（选填）">
          <el-input v-model="form.description" placeholder="如：个人 GitHub Token" />
        </el-form-item>
      </el-form>
      <template #footer>
        <div class="dialog-footer-bar">
          <span class="dialog-shortcut-hint">⌘ / Ctrl + Enter 快速保存</span>
          <div class="dialog-footer-actions">
            <button type="button" class="dialog-btn dialog-btn-cancel" @click="dialogVisible = false">
              取消
            </button>
            <button
              type="button"
              class="dialog-btn dialog-btn-confirm"
              :disabled="!canSubmit || submitting"
              @click="handleSubmit"
            >
              {{ submitting ? '保存中…' : (isEditing ? '保存' : '创建') }}
            </button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { Plus, Edit, Delete, View, Hide, Clock, Key, Lock } from '@element-plus/icons-vue'

// embedded：作为「凭据」合并页的子区块渲染时，隐藏页面级标题，改用区块头
withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })
import { ElMessage } from 'element-plus'
import { api } from '../../api'

interface GitCredentialItem {
  id: number
  domain: string
  accessToken: string
  description?: string
  createdAt?: string
  updatedAt?: string
}

/** 系统默认凭据灰行（技术方案 2026-11-12 §5.7）：仅域名与备注，不含 Token。 */
interface SystemGitDefaultItem {
  domain: string
  description?: string | null
}

const loading = ref(false)
const credentials = ref<GitCredentialItem[]>([])
const systemDefaults = ref<SystemGitDefaultItem[]>([])
const dialogVisible = ref(false)
const isEditing = ref(false)
const editingId = ref<number | null>(null)
const deletingId = ref<number | null>(null)
const showToken = ref(false)
const domainError = ref('')
const submitting = ref(false)

const form = ref({
  domain: '',
  accessToken: '',
  description: ''
})

const domainPattern = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/

const canSubmit = computed(() => {
  if (isEditing.value) {
    return true
  }
  return form.value.domain.trim().length > 0
    && domainPattern.test(normalizeDomain(form.value.domain))
    && form.value.accessToken.trim().length > 0
})

function normalizeDomain(domain: string): string {
  let d = domain.trim().toLowerCase()
  if (d.startsWith('https://')) d = d.slice(8)
  if (d.startsWith('http://')) d = d.slice(7)
  const slash = d.indexOf('/')
  if (slash >= 0) d = d.slice(0, slash)
  return d
}

function validateDomain() {
  const domain = form.value.domain
  if (!domain.trim()) {
    domainError.value = ''
    return
  }
  domainError.value = domainPattern.test(normalizeDomain(domain))
    ? ''
    : '域名格式无效，示例: github.com'
}

function handleDialogKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    void handleSubmit()
  }
}

function formatTime(value?: string) {
  if (!value) return '-'
  return value.replace('T', ' ').slice(0, 16)
}

async function fetchCredentials() {
  loading.value = true
  try {
    const { data } = await api.get('/user/git-credentials')
    credentials.value = data || []
  } finally {
    loading.value = false
  }
}

async function fetchSystemDefaults() {
  try {
    const { data } = await api.get('/user/git-default-credentials')
    systemDefaults.value = data || []
  } catch {
    // 系统默认域展示失败不影响个人凭证管理（技术方案 §6：降级为无灰行）
    systemDefaults.value = []
  }
}

/** 已配置同域个人 Token 的域不再展示灰行（个人优先，展示口径与注入口径一致） */
const visibleSystemDefaults = computed(() => {
  const owned = new Set(credentials.value.map((item) => item.domain))
  return systemDefaults.value.filter((item) => !owned.has(item.domain))
})

function openCreateDialog() {
  isEditing.value = false
  editingId.value = null
  showToken.value = false
  form.value = { domain: '', accessToken: '', description: '' }
  domainError.value = ''
  dialogVisible.value = true
}

function openEditDialog(item: GitCredentialItem) {
  isEditing.value = true
  editingId.value = item.id
  showToken.value = false
  form.value = {
    domain: item.domain,
    accessToken: '',
    description: item.description || ''
  }
  domainError.value = ''
  dialogVisible.value = true
}

function resetForm() {
  form.value = { domain: '', accessToken: '', description: '' }
  isEditing.value = false
  editingId.value = null
  showToken.value = false
  domainError.value = ''
}

async function handleSubmit() {
  if (!canSubmit.value || submitting.value) return
  submitting.value = true

  try {
    if (isEditing.value && editingId.value != null) {
      const payload: { accessToken?: string; description?: string } = {
        description: form.value.description.trim()
      }
      if (form.value.accessToken.trim()) {
        payload.accessToken = form.value.accessToken.trim()
      }
      await api.put(`/user/git-credentials/${editingId.value}`, payload)
      ElMessage.success('凭证已更新')
    } else {
      await api.post('/user/git-credentials', {
        domain: normalizeDomain(form.value.domain),
        accessToken: form.value.accessToken.trim(),
        description: form.value.description.trim() || undefined
      })
      ElMessage.success('凭证已创建')
    }
    dialogVisible.value = false
    await fetchCredentials()
  } catch {
    // handled by interceptor
  } finally {
    submitting.value = false
  }
}

async function confirmDelete(item: GitCredentialItem) {
  try {
    await api.delete(`/user/git-credentials/${item.id}`)
    ElMessage.success(`已删除 ${item.domain} 的凭证`)
    deletingId.value = null
    await fetchCredentials()
  } catch {
    // handled by interceptor
  }
}

onMounted(() => {
  fetchCredentials()
  fetchSystemDefaults()
})
</script>

<style scoped>
/* ── 页头（独立访问） ── */
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
}

.header-copy {
  min-width: 0;
  flex: 1;
}

.page-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 6px;
  line-height: 1.3;
}

.page-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.6;
  max-width: 580px;
}

.header-actions {
  flex-shrink: 0;
  padding-top: 2px;
}

/* ── 区块头（嵌入「凭据」页） ── */
.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.section-heading {
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--aw-ink);
}

.section-count {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}

/* ── 主按钮 ── */
.create-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  box-shadow: 0 1px 2px rgba(var(--aw-accent-rgb), 0.22);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.create-btn.is-compact {
  height: 28px;
  padding: 0 12px;
  font-size: 12.5px;
}

.create-btn:hover {
  background: var(--aw-primary-focus);
  box-shadow: 0 2px 6px rgba(var(--aw-accent-rgb), 0.28);
}

/* ── 骨架加载态 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.skeleton-card {
  padding: 15px 16px 13px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.skeleton-line,
.skeleton-pill {
  border-radius: 4px;
  background: var(--panel-hover);
  animation: git-credential-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-lg {
  height: 14px;
  width: 42%;
}

.skeleton-line-md {
  height: 14px;
  width: 68%;
}

.skeleton-pill-time {
  height: 16px;
  width: 130px;
  border-radius: var(--aw-radius-pill);
}

@keyframes git-credential-skeleton-pulse {
  0%, 100% {
    opacity: 0.55;
  }
  50% {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line,
  .skeleton-pill {
    animation: none;
  }
}

/* ── 空态卡片 ── */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 44px 20px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface-pearl);
}

.empty-icon-wrap {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  margin-bottom: 12px;
}

.empty-title {
  margin: 0;
  font-size: 13.5px;
  font-weight: 500;
  color: var(--aw-ink);
  line-height: 1.55;
}

.empty-desc {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  max-width: 420px;
  line-height: 1.55;
}

.empty-action-btn {
  margin-top: 14px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 13px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.empty-action-btn.is-primary {
  border-color: transparent;
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.empty-action-btn.is-primary:hover {
  background: var(--aw-primary-focus);
  color: var(--aw-on-primary);
}

/* ── 凭证卡片列表 ── */
.credential-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.credential-card {
  position: relative;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 13px 16px 11px 19px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.credential-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-primary);
  opacity: 0.55;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.credential-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.credential-card:hover::before {
  opacity: 0.95;
}

.credential-card.is-deleting {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.credential-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.credential-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.credential-domain {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
  word-break: break-all;
}

.meta-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.65;
  flex-shrink: 0;
}

.personal-badge {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.row-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.row-action-btn:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.row-action-btn.is-danger:hover {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.row-action-btn.is-danger-solid {
  background: var(--panel-red);
  color: #ffffff;
  font-weight: 500;
}

.row-action-btn.is-danger-solid:hover {
  background: var(--panel-red);
  color: #ffffff;
  filter: brightness(0.94);
}

/* ── 卡片元信息区 ── */
.credential-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--aw-divider-soft);
  flex-wrap: wrap;
}

.credential-meta-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.credential-token {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--aw-ink-muted-64);
  font-family: var(--aw-font-mono, monospace);
}

.token-icon {
  opacity: 0.8;
}

.credential-desc {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
  word-break: break-word;
}

.credential-time {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--panel-muted-light);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.time-icon {
  opacity: 0.8;
}

.input-icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  padding: 0;
  color: var(--aw-ink-muted);
  cursor: pointer;
}

.input-icon-btn:hover {
  color: var(--aw-ink);
}

/* ── 弹窗 footer ── */
.dialog-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.dialog-shortcut-hint {
  font-size: 11.5px;
  color: var(--panel-muted-light);
}

.dialog-footer-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dialog-btn {
  height: 30px;
  padding: 0 14px;
  border: none;
  border-radius: var(--aw-radius-sm);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.dialog-btn-cancel {
  background: transparent;
  color: var(--aw-ink-muted);
  border: 1px solid var(--aw-hairline);
}

.dialog-btn-cancel:hover {
  color: var(--aw-ink);
  border-color: var(--aw-divider-soft);
}

.dialog-btn-confirm {
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.dialog-btn-confirm:hover:not(:disabled) {
  background: var(--aw-primary-focus);
}

.dialog-btn-confirm:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
</style>

<style>
.git-credential-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.git-credential-dialog .el-dialog__body {
  padding-top: 12px;
}

.git-credential-dialog .el-form-item {
  margin-bottom: 14px;
}

.git-credential-dialog .el-form-item__label {
  font-size: 12px;
  line-height: 1.4;
  margin-bottom: 4px !important;
  color: var(--aw-ink-muted);
}

.git-credential-dialog .el-input__wrapper {
  font-size: 13px;
}

.git-credential-dialog .el-input__inner {
  font-size: 13px;
}

.git-credential-dialog .el-input__inner::placeholder {
  font-size: 12px;
  color: var(--aw-ink-muted);
  opacity: 0.75;
}

/* ── 系统默认灰行区（技术方案 2026-11-12 §5.7）：仅展示、不可编辑 ── */
.system-defaults {
  margin-top: 18px;
}

.system-defaults-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink-muted);
  margin-bottom: 8px;
}

.system-defaults-hint {
  font-size: 11.5px;
  font-weight: 400;
  color: var(--panel-muted-light);
}

.system-default-card {
  padding: 9px 14px;
  background: transparent;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  margin-bottom: 6px;
}

.system-default-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.system-default-domain {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--aw-ink-muted);
  word-break: break-all;
}

.system-default-desc {
  margin: 4px 0 0;
  font-size: 11.5px;
  color: var(--panel-muted-light);
}

.system-badge {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.65;
  border: 1px solid var(--aw-divider-soft);
  color: var(--aw-ink-muted);
  background: var(--aw-surface);
}
</style>
