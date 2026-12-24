<template>
  <div class="command-manager">
    <div class="filter-bar">
      <div class="scope-tabs" role="tablist" aria-label="指令来源">
        <button
          v-for="tab in tabs"
          :key="tab.value"
          type="button"
          role="tab"
          class="scope-tab"
          :class="{ active: activeTab === tab.value }"
          :aria-selected="activeTab === tab.value"
          @click="activeTab = tab.value"
        >{{ tab.label }}</button>
      </div>
      <div class="filter-tools">
        <label class="search-wrap">
          <el-icon class="search-icon" :size="13"><Search /></el-icon>
          <input
            v-model="commandKeyword"
            class="search-input"
            type="search"
            placeholder="搜索指令"
            aria-label="搜索指令"
          />
        </label>
        <button
          v-if="activeTab === 'personal'"
          type="button"
          class="create-btn"
          @click="editDialogRef?.open()"
        >
          <el-icon :size="14"><Plus /></el-icon>
          <span>新建指令</span>
        </button>
      </div>
    </div>

    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载指令">
      <div v-for="n in 4" :key="n" class="skeleton-card">
        <div class="skeleton-line skeleton-line-title" />
        <div class="skeleton-line skeleton-line-meta" />
      </div>
    </div>

    <div v-else-if="displayedCommands.length === 0 && searching" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="18"><Search /></el-icon>
      </div>
      <p class="empty-title">无匹配指令</p>
      <p class="empty-desc">换个关键词再试，名称和内容都可以搜。</p>
    </div>
    <div v-else-if="displayedCommands.length === 0" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="18"><Document /></el-icon>
      </div>
      <p class="empty-title">{{ activeTab === 'personal' ? '暂无个人指令' : '暂无系统指令' }}</p>
      <p class="empty-desc">
        {{ activeTab === 'personal' ? '创建后可在输入框用 / 触发。' : '系统指令由平台预置，当前还没有配置。' }}
      </p>
      <button
        v-if="activeTab === 'personal'"
        type="button"
        class="empty-action-btn"
        @click="editDialogRef?.open()"
      >
        <el-icon :size="13"><Plus /></el-icon>
        <span>新建第一条指令</span>
      </button>
    </div>

    <div v-else class="command-list">
      <article
        v-for="cmd in displayedCommands"
        :key="cmd.id"
        class="command-card"
        :class="{ 'is-confirming': deletingId === cmd.id }"
      >
        <div class="card-main">
          <div class="card-name">{{ cmd.name }}</div>
          <p class="card-preview">{{ previewText(cmd.content) }}</p>
        </div>
        <div class="item-actions">
          <template v-if="activeTab === 'personal' && deletingId === cmd.id">
            <span class="confirm-label">确认删除？</span>
            <button type="button" class="text-btn is-danger-solid" @click="confirmDelete(cmd)">删除</button>
            <button type="button" class="text-btn" @click="deletingId = null">取消</button>
          </template>
          <template v-else-if="activeTab === 'personal'">
            <el-tooltip content="编辑" :show-after="300">
              <button type="button" class="action-btn" title="编辑" aria-label="编辑指令" @click="editDialogRef?.openEdit(cmd)">
                <el-icon :size="14"><Edit /></el-icon>
              </button>
            </el-tooltip>
            <el-tooltip content="复制内容" :show-after="300">
              <button type="button" class="action-btn" title="复制内容" aria-label="复制指令内容" @click="copyContent(cmd)">
                <el-icon :size="14"><CopyDocument /></el-icon>
              </button>
            </el-tooltip>
            <el-tooltip content="删除" :show-after="300">
              <button type="button" class="action-btn action-btn-danger" title="删除" aria-label="删除指令" @click="deletingId = cmd.id">
                <el-icon :size="14"><Delete /></el-icon>
              </button>
            </el-tooltip>
          </template>
          <el-tooltip v-else content="复制内容" :show-after="300">
            <button type="button" class="action-btn" title="复制内容" aria-label="复制指令内容" @click="copyContent(cmd)">
              <el-icon :size="14"><CopyDocument /></el-icon>
            </button>
          </el-tooltip>
        </div>
      </article>
    </div>

    <CommandEditDialog ref="editDialogRef" @saved="fetchCommands" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Plus, Search, Edit, Delete, CopyDocument, Document } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { api } from '../../api'
import CommandEditDialog from './CommandEditDialog.vue'
import { invalidateCommandContent } from '../../utils/commandContent'
import { copyText as copyToClipboard } from '../../utils/clipboard'

interface CommandItem {
  id: number
  name: string
  content: string
}

const tabs = [
  { value: 'personal', label: '我的指令' },
  { value: 'system', label: '系统指令' },
] as const

const editDialogRef = ref<InstanceType<typeof CommandEditDialog>>()

const loading = ref(false)
const activeTab = ref<'personal' | 'system'>('personal')
const commands = ref<CommandItem[]>([])
const systemCommands = ref<CommandItem[]>([])
const commandKeyword = ref('')
const displayedCommands = computed(() => {
  const source = activeTab.value === 'personal' ? commands.value : systemCommands.value
  const kw = commandKeyword.value.trim().toLowerCase()
  if (kw === '') return source
  return source.filter((cmd) => `${cmd.name} ${cmd.content}`.toLowerCase().includes(kw))
})
const searching = computed(() => commandKeyword.value.trim() !== '')
const deletingId = ref<number | null>(null)

watch(activeTab, () => {
  deletingId.value = null
})

onMounted(() => {
  fetchCommands()
})

function previewText(content: string): string {
  const text = content.replace(/\s+/g, ' ').trim()
  return text || '（无内容）'
}

async function fetchCommands() {
  loading.value = true
  try {
    const [personalResponse, systemResponse] = await Promise.all([
      api.get('/user-commands'),
      api.get('/user-commands/system')
    ])
    commands.value = personalResponse.data || []
    systemCommands.value = systemResponse.data || []
  } catch {
    // 拦截器已统一 toast，避免 unhandledrejection
  } finally {
    loading.value = false
  }
}

async function confirmDelete(cmd: CommandItem) {
  try {
    await api.delete(`/user-commands/${cmd.id}`)
    ElMessage.success(`指令「${cmd.name}」已删除`)
    deletingId.value = null
    invalidateCommandContent()
    await fetchCommands()
  } catch {
    // Error handled by interceptor
  }
}

async function copyContent(cmd: CommandItem) {
  const ok = await copyToClipboard(cmd.content)
  if (ok) ElMessage.success(`指令「${cmd.name}」内容已复制`)
  else ElMessage.error('复制失败')
}
</script>

<style scoped>
.command-manager {
  container-type: inline-size;
  container-name: command-manager;
}

.filter-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
}

.scope-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  height: 32px;
  border-radius: var(--aw-radius-sm);
  background: var(--panel-bg);
  border: 1px solid var(--aw-divider-soft);
  flex-shrink: 0;
}

.scope-tab {
  height: 24px;
  padding: 0 12px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12.5px;
  cursor: pointer;
  white-space: nowrap;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.scope-tab:hover:not(.active) {
  color: var(--aw-ink);
}

.scope-tab.active {
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-weight: 500;
  box-shadow: var(--aw-shadow-card);
}

:global([data-theme="dark"]) .scope-tab.active {
  background: var(--aw-surface-hover);
}

.filter-tools {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex: 0 1 240px;
  min-width: 140px;
}

.search-icon {
  position: absolute;
  left: 10px;
  color: var(--aw-ink-muted);
  pointer-events: none;
}

.search-input {
  width: 100%;
  height: 32px;
  padding: 0 10px 0 30px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-size: 13px;
  outline: none;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard);
}

.search-input::placeholder { color: var(--aw-ink-muted); }
.search-input:focus { border-color: var(--aw-primary); }
.search-input::-webkit-search-cancel-button { appearance: none; }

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
  flex-shrink: 0;
  box-shadow: 0 1px 2px rgba(var(--aw-accent-rgb), 0.22);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.create-btn:hover {
  background: var(--aw-primary-focus);
  box-shadow: 0 2px 6px rgba(var(--aw-accent-rgb), 0.28);
}

.skeleton-list,
.command-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.skeleton-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
}

.skeleton-line {
  height: 12px;
  border-radius: 4px;
  background: var(--panel-hover);
  animation: command-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-title { width: 28%; height: 14px; }
.skeleton-line-meta { width: 72%; }

@keyframes command-skeleton-pulse {
  0%, 100% { opacity: 0.55; }
  50% { opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line { animation: none; }
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 40px 20px;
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
  max-width: 320px;
  line-height: 1.55;
}

.empty-action-btn {
  margin-top: 14px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 13px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
}

.empty-action-btn:hover { background: var(--aw-primary-focus); }

.command-card {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 13px 14px 13px 16px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.command-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.command-card.is-confirming {
  border-color: rgba(198, 40, 40, 0.35);
}

.card-main {
  flex: 1;
  min-width: 0;
}

.card-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.card-preview {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.item-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  margin-top: -2px;
}

.confirm-label {
  font-size: 12px;
  color: var(--aw-danger, #c62828);
  white-space: nowrap;
  margin-right: 4px;
}

.action-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  border: none;
  background: transparent;
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  color: var(--aw-ink-muted);
}

.action-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.action-btn-danger:hover {
  color: var(--aw-danger);
}

.text-btn {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
}

.text-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.text-btn.is-danger-solid {
  color: #fff;
  background: var(--aw-danger, #c62828);
  border-color: var(--aw-danger, #c62828);
}

.text-btn.is-danger-solid:hover { opacity: 0.88; }

.scope-tab:focus-visible,
.create-btn:focus-visible,
.action-btn:focus-visible,
.text-btn:focus-visible,
.empty-action-btn:focus-visible,
.search-input:focus-visible {
  outline: 2px solid var(--aw-primary);
  outline-offset: 1px;
}

@container command-manager (max-width: 560px) {
  .filter-bar {
    flex-direction: column;
    align-items: stretch;
  }

  .filter-tools {
    justify-content: stretch;
  }

  .search-wrap {
    flex: 1 1 auto;
    max-width: none;
  }

  .command-card {
    flex-wrap: wrap;
  }

  .item-actions {
    margin-left: auto;
  }
}
</style>

