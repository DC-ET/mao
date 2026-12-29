<template>
  <div class="env-variables-page">
    <!-- 独立访问时的页面级头；嵌入「凭据」页时仅渲染区块头 -->
    <header v-if="!embedded" class="page-header">
      <div class="header-copy">
        <h1 class="page-title">环境变量</h1>
        <p class="page-desc">
          配置后注入你的 Agent Shell 与终端，云端（CLOUD）与桌面 / 终端 CLI 本机执行（LOCAL）都生效。
          优先级：工作区 &gt; 用户全局 &gt; 系统全局。保存后数秒内（最多 5 秒）对新执行的命令生效。
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="create-btn" @click="openCreateDialog">
          <el-icon :size="14"><Plus /></el-icon>
          <span>新增变量</span>
        </button>
      </div>
    </header>

    <div v-else class="section-header">
      <span v-if="!loading" class="section-count">{{ variables.length }} 条</span>
      <button type="button" class="create-btn is-compact" @click="openCreateDialog">
        <el-icon :size="13"><Plus /></el-icon>
        <span>新增变量</span>
      </button>
    </div>

    <!-- 提示 banner -->
    <div class="info-banner">
      <el-icon :size="13" class="info-banner-icon"><InfoFilled /></el-icon>
      <span>
        变量值加密存储，保存后不再回显；<code>PATH</code> / <code>HOME</code> / <code>MAO_TOKEN</code>
        等平台保留变量不可配置。工作区变量请在右侧「任务」面板的工作区区块中维护。
      </span>
    </div>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载环境变量">
      <div v-for="n in 2" :key="n" class="skeleton-card">
        <div class="skeleton-line skeleton-line-lg" />
        <div class="skeleton-line skeleton-line-md" />
        <div class="skeleton-pill skeleton-pill-time" />
      </div>
    </div>

    <!-- 加载失败 -->
    <div v-else-if="loadError" class="empty-state" role="alert">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><WarningFilled /></el-icon>
      </div>
      <p class="empty-title">加载环境变量失败</p>
      <p class="empty-desc">请检查网络或稍后重试</p>
      <button type="button" class="empty-action-btn" @click="fetchVariables">
        <span>重试</span>
      </button>
    </div>

    <!-- 空态 -->
    <div v-else-if="variables.length === 0" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><Paperclip /></el-icon>
      </div>
      <p class="empty-title">暂无环境变量</p>
      <p class="empty-desc">添加后会注入 Agent Shell，优先级：工作区 &gt; 用户全局 &gt; 系统全局</p>
      <button type="button" class="empty-action-btn is-primary" @click="openCreateDialog">
        <el-icon :size="13"><Plus /></el-icon>
        <span>新增变量</span>
      </button>
    </div>

    <!-- 变量卡片列表 -->
    <div v-else class="variable-list">
      <article
        v-for="item in variables"
        :key="item.id"
        class="variable-card"
        :class="{ 'is-deleting': deletingId === item.id }"
      >
        <div class="variable-header">
          <div class="variable-key">{{ item.envKey }}</div>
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

        <div class="variable-meta">
          <div class="variable-meta-left">
            <span class="variable-value">
              <el-icon :size="11" class="value-icon"><Lock /></el-icon>
              <span>值已加密，不回显</span>
            </span>
            <span v-if="item.note" class="variable-note">{{ item.note }}</span>
          </div>
          <span class="variable-time">
            <el-icon :size="11" class="time-icon"><Clock /></el-icon>
            <span>更新于 {{ formatTime(item.updatedAt) }}</span>
          </span>
        </div>
      </article>
    </div>

    <!-- 新增 / 编辑弹窗 -->
    <el-dialog
      v-model="dialogVisible"
      :title="isEditing ? '编辑环境变量' : '新增环境变量'"
      width="min(480px, calc(100vw - 32px))"
      class="env-variable-dialog management-dialog"
      append-to-body
      @closed="resetForm"
    >
      <el-form :model="form" label-position="top" @keydown="handleDialogKeydown">
        <el-form-item label="变量名" :error="keyError">
          <el-input
            v-model="form.envKey"
            placeholder="如 GITEA_TOKEN、NPM_REGISTRY"
            :disabled="isEditing"
            @input="validateKey"
          />
        </el-form-item>
        <el-form-item label="变量值">
          <el-input
            v-model="form.envValue"
            type="password"
            show-password
            :placeholder="isEditing ? '留空则保留原值；输入新值则覆盖' : '变量值'"
          />
        </el-form-item>
        <el-form-item label="备注（选填）">
          <el-input v-model="form.note" placeholder="如：私有 Gitea Token" maxlength="256" />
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
import { computed, onMounted, ref } from 'vue'
import { Plus, Edit, Delete, InfoFilled, Clock, Lock, Paperclip, WarningFilled } from '@element-plus/icons-vue'

// embedded：作为「凭据」合并页的子区块渲染时，隐藏页面级标题
withDefaults(defineProps<{ embedded?: boolean }>(), { embedded: false })
import { ElMessage } from 'element-plus'
import { api } from '../../api'

interface EnvVariableItem {
  id: number
  envKey: string
  note?: string | null
  createdAt?: string | null
  updatedAt?: string | null
}

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
/** 与后端 common/sensitive-env.ts 的保留键清单保持一致（前端只做提示，真正拒绝在服务端）。 */
const RESERVED_PREFIXES = ['GIT_TOKEN_', 'GIT_CONFIG_', 'MYSQL_', 'APP_', 'MAO_']
const RESERVED_KEYS = new Set([
  'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'JWT_SECRET', 'MAO_TOKEN', 'ECP_TOKEN', 'COMPANY_SSO_TOKEN',
  'LARKSUITE_CLI_USER_ACCESS_TOKEN', 'LARKSUITE_CLI_APP_ID', 'HOME', 'PATH', 'PWD', 'OLDPWD',
  'SHELL', 'USER', 'LOGNAME', 'TERM', 'COLORTERM', 'LANG', 'LC_ALL', 'TMPDIR', 'IFS',
  'PS1', 'PS2', 'PS4', 'BASH', 'BASHOPTS', 'BASH_ENV', 'ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'PYTHONSTARTUP',
  'PYTHONPATH', 'MAO_TASK_NAME', 'MAO_DEPS_BIN', 'NPM_CONFIG_PREFIX', 'PIP_TARGET',
  'PIP_BREAK_SYSTEM_PACKAGES',
])

const loading = ref(false)
const loadError = ref(false)
const variables = ref<EnvVariableItem[]>([])
const dialogVisible = ref(false)
const isEditing = ref(false)
const editingId = ref<number | null>(null)
const deletingId = ref<number | null>(null)
const submitting = ref(false)
const keyError = ref('')
const form = ref({ envKey: '', envValue: '', note: '' })

function isReservedKey(key: string): boolean {
  const upper = key.toUpperCase()
  return RESERVED_KEYS.has(upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix))
}

function formatTime(value?: string | null) {
  if (!value) return '-'
  return value.replace('T', ' ').slice(0, 16)
}

const canSubmit = computed(() => {
  if (submitting.value) return false
  if (!form.value.envKey.trim() || !KEY_PATTERN.test(form.value.envKey.trim())) return false
  if (isReservedKey(form.value.envKey.trim())) return false
  if (!isEditing.value && !form.value.envValue) return false
  return true
})

function validateKey() {
  const key = form.value.envKey.trim()
  if (!key) {
    keyError.value = ''
    return
  }
  if (!KEY_PATTERN.test(key)) {
    keyError.value = '变量名须以字母或下划线开头，仅含字母/数字/下划线，最长 128 字符'
    return
  }
  keyError.value = isReservedKey(key) ? `${key} 为平台保留变量，不允许配置` : ''
}

function handleDialogKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    void handleSubmit()
  }
}

async function fetchVariables() {
  loading.value = true
  loadError.value = false
  try {
    const { data } = await api.get('/user/env-variables')
    variables.value = data || []
  } catch {
    loadError.value = true
  } finally {
    loading.value = false
  }
}

function openCreateDialog() {
  isEditing.value = false
  editingId.value = null
  form.value = { envKey: '', envValue: '', note: '' }
  keyError.value = ''
  dialogVisible.value = true
}

function openEditDialog(item: EnvVariableItem) {
  isEditing.value = true
  editingId.value = item.id
  form.value = { envKey: item.envKey, envValue: '', note: item.note || '' }
  keyError.value = ''
  dialogVisible.value = true
}

function resetForm() {
  form.value = { envKey: '', envValue: '', note: '' }
  isEditing.value = false
  editingId.value = null
  keyError.value = ''
}

async function handleSubmit() {
  if (!canSubmit.value) return
  submitting.value = true
  try {
    if (isEditing.value && editingId.value != null) {
      await api.put(`/user/env-variables/${editingId.value}`, {
        envValue: form.value.envValue === '' ? undefined : form.value.envValue,
        note: form.value.note.trim()
      })
      ElMessage.success('变量已更新')
    } else {
      await api.post('/user/env-variables', {
        envKey: form.value.envKey.trim(),
        envValue: form.value.envValue,
        note: form.value.note.trim() || undefined
      })
      ElMessage.success('变量已创建')
    }
    dialogVisible.value = false
    await fetchVariables()
  } catch {
    // handled by interceptor
  } finally {
    submitting.value = false
  }
}

async function confirmDelete(item: EnvVariableItem) {
  try {
    await api.delete(`/user/env-variables/${item.id}`)
    ElMessage.success(`已删除 ${item.envKey}`)
    deletingId.value = null
    await fetchVariables()
  } catch {
    // handled by interceptor
  }
}

onMounted(() => {
  fetchVariables()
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

/* ── 提示 banner ── */
.info-banner {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 16px;
  padding: 10px 13px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  color: var(--aw-ink-muted);
  font-size: 12px;
  line-height: 1.6;
}

.info-banner-icon {
  flex-shrink: 0;
  margin-top: 1px;
  color: var(--panel-muted-light);
}

.info-banner code {
  padding: 1px 4px;
  border-radius: 3px;
  background: var(--panel-hover);
  font-family: var(--aw-font-mono, monospace);
  font-size: 11px;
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
  animation: env-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-lg { height: 14px; width: 38%; }
.skeleton-line-md { height: 14px; width: 60%; }
.skeleton-pill-time { height: 16px; width: 130px; border-radius: var(--aw-radius-pill); }

@keyframes env-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line, .skeleton-pill { animation: none; }
}

/* ── 空态 ── */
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

/* ── 变量卡片列表 ── */
.variable-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.variable-card {
  position: relative;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 13px 16px 11px 19px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.variable-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-amber);
  opacity: 0.55;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.variable-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.variable-card:hover::before {
  opacity: 0.95;
}

.variable-card.is-deleting {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.variable-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.variable-key {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
  font-family: var(--aw-font-mono, monospace);
  word-break: break-all;
  min-width: 0;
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

/* ── 变量 meta 区 ── */
.variable-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--aw-divider-soft);
  flex-wrap: wrap;
}

.variable-meta-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.variable-value {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--aw-ink-muted-64);
}

.value-icon {
  opacity: 0.8;
}

.variable-note {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
  word-break: break-word;
}

.variable-time {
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
.env-variable-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.env-variable-dialog .el-dialog__body {
  padding-top: 12px;
}

.env-variable-dialog .el-form-item {
  margin-bottom: 14px;
}

.env-variable-dialog .el-form-item__label {
  font-size: 12px;
  line-height: 1.4;
  margin-bottom: 4px !important;
  color: var(--aw-ink-muted);
}

.env-variable-dialog .el-input__wrapper {
  font-size: 13px;
}
</style>
