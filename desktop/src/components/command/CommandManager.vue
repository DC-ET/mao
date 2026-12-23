<template>
  <div class="command-manager">
    <!-- pill tab + 搜索 -->
    <div class="filter-bar">
      <div class="scope-tabs" role="tablist" aria-label="指令来源">
        <button
          v-for="tab in tabs"
          :key="tab.value"
          type="button"
          role="tab"
          class="scope-tab"
          :class="{ 'is-active': activeTab === tab.value }"
          :aria-selected="activeTab === tab.value"
          @click="activeTab = tab.value"
        >{{ tab.label }}</button>
      </div>
      <div class="search-wrap">
        <el-icon class="search-icon" :size="13"><Search /></el-icon>
        <input
          v-model="commandKeyword"
          class="search-input"
          type="text"
          placeholder="搜索指令"
          aria-label="搜索指令"
        />
      </div>
    </div>

    <!-- 新建按钮（个人 tab） -->
    <button v-if="activeTab === 'personal'" type="button" class="create-btn" @click="editDialogRef?.open()">
      <el-icon :size="14"><Plus /></el-icon>
      <span>新建指令</span>
    </button>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载指令">
      <div v-for="n in 4" :key="n" class="skeleton-row">
        <div class="skeleton-left">
          <div class="skeleton-line skeleton-line-title" />
          <div class="skeleton-line skeleton-line-meta" />
        </div>
        <div class="skeleton-actions">
          <div class="skeleton-btn" />
          <div class="skeleton-btn" />
          <div class="skeleton-btn" />
        </div>
      </div>
    </div>

    <!-- 空态 -->
    <div v-else-if="displayedCommands.length === 0 && searching" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="18"><Search /></el-icon>
      </div>
      <div class="empty-title">无匹配指令</div>
      <div class="empty-desc">尝试更换关键词</div>
    </div>
    <div v-else-if="displayedCommands.length === 0" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="18"><Document /></el-icon>
      </div>
      <div class="empty-title">{{ activeTab === 'personal' ? '暂无个人指令' : '暂无系统指令' }}</div>
      <div class="empty-desc">{{ activeTab === 'personal' ? '创建个人快捷指令，在输入框中用 / 触发' : '系统指令为平台预置，暂未配置' }}</div>
      <button v-if="activeTab === 'personal'" type="button" class="create-btn" style="margin-top:16px;" @click="editDialogRef?.open()">
        <el-icon :size="14"><Plus /></el-icon>
        <span>新建第一条指令</span>
      </button>
    </div>

    <!-- 指令卡片列表 -->
    <div v-else class="command-list">
      <div
        v-for="cmd in displayedCommands"
        :key="cmd.id"
        class="command-card"
        :class="{ 'is-confirming': deletingId === cmd.id }"
      >
        <div class="card-main">
          <div class="card-name">{{ cmd.name }}</div>
          <div class="card-preview">{{ cmd.content }}</div>
        </div>
        <div class="item-actions">
          <!-- 个人指令：删除二次确认 -->
          <template v-if="activeTab === 'personal'">
            <template v-if="deletingId === cmd.id">
              <span class="confirm-label">确认删除？</span>
              <button type="button" class="row-action-btn is-danger-solid" @click="confirmDelete(cmd)">
                <el-icon :size="12"><Check /></el-icon>
                <span>删除</span>
              </button>
              <button type="button" class="row-action-btn" @click="deletingId = null">
                <el-icon :size="12"><Close /></el-icon>
                <span>取消</span>
              </button>
            </template>
            <template v-else>
              <button type="button" class="row-action-btn" title="编辑" aria-label="编辑指令" @click="editDialogRef?.openEdit(cmd)">
                <el-icon :size="12"><Edit /></el-icon>
                <span>编辑</span>
              </button>
              <button type="button" class="row-action-btn" title="复制内容" aria-label="复制指令内容" @click="copyContent(cmd)">
                <el-icon :size="12"><CopyDocument /></el-icon>
                <span>复制</span>
              </button>
              <button type="button" class="row-action-btn is-danger" title="删除" aria-label="删除指令" @click="deletingId = cmd.id">
                <el-icon :size="12"><Delete /></el-icon>
                <span>删除</span>
              </button>
            </template>
          </template>
          <!-- 系统指令：只有复制 -->
          <template v-else>
            <button type="button" class="row-action-btn" title="复制内容" aria-label="复制指令内容" @click="copyContent(cmd)">
              <el-icon :size="12"><CopyDocument /></el-icon>
              <span>复制</span>
            </button>
          </template>
        </div>
      </div>
    </div>

    <CommandEditDialog ref="editDialogRef" @saved="fetchCommands" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Plus, Check, Close, Search, Edit, Delete, CopyDocument, Document } from '@element-plus/icons-vue'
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

/* ── 筛选栏 ── */
.filter-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 16px;
  flex-wrap: wrap;
}

.scope-tabs {
  display: inline-flex;
  gap: 2px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: 999px;
  padding: 3px;
}

.scope-tab {
  padding: 4px 14px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
  white-space: nowrap;
}

.scope-tab.is-active {
  background: var(--aw-primary);
  color: #fff;
}

.scope-tab:not(.is-active):hover {
  background: var(--aw-surface-hover);
  color: var(--aw-ink);
}

.search-wrap {
  flex: 1;
  min-width: 140px;
  position: relative;
  display: flex;
  align-items: center;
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
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-size: 13px;
  outline: none;
  transition: border-color 0.15s;
}

.search-input::placeholder { color: var(--aw-ink-muted); }
.search-input:focus { border-color: var(--aw-primary); }

/* ── 新建按钮 ── */
.create-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: none;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-primary);
  color: #fff;
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
  transition: opacity 0.15s;
  margin-bottom: 16px;
}
.create-btn:hover { opacity: 0.85; }

/* ── 骨架屏 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.skeleton-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
}

.skeleton-left {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.skeleton-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.skeleton-line,
.skeleton-btn {
  background: var(--aw-divider-soft);
  border-radius: 4px;
  animation: skeleton-shimmer 1.4s ease-in-out infinite;
}

.skeleton-line-title { height: 14px; width: 38%; }
.skeleton-line-meta  { height: 11px; width: 65%; }
.skeleton-btn        { width: 56px; height: 26px; border-radius: var(--aw-radius-xs); }

@keyframes skeleton-shimmer {
  0%, 100% { opacity: 1; }
  50%       { opacity: 0.45; }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-line, .skeleton-btn { animation: none; }
}

/* ── 空态 ── */
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 48px 16px 36px;
  text-align: center;
}

.empty-icon-wrap {
  width: 44px;
  height: 44px;
  border-radius: 50%;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--aw-ink-muted);
  margin-bottom: 14px;
}

.empty-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--aw-ink);
  margin-bottom: 6px;
}

.empty-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
  max-width: 260px;
}

/* ── 指令卡片 ── */
.command-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.command-card {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 11px 12px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-card, 0 1px 3px rgba(0,0,0,.06));
  transition: border-color 0.15s, box-shadow 0.15s;
  overflow: hidden;
}

.command-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 0;
  bottom: 0;
  width: 3px;
  background: var(--aw-primary);
  border-radius: var(--aw-radius-md) 0 0 var(--aw-radius-md);
  opacity: 0.7;
}

.command-card:hover {
  border-color: var(--aw-divider);
  box-shadow: var(--aw-shadow-card-hover, 0 2px 8px rgba(0,0,0,.1));
}

.command-card.is-confirming {
  border-color: var(--aw-danger, #c62828);
}

.card-main {
  flex: 1;
  min-width: 0;
  padding-left: 4px;
}

.card-name {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  margin-bottom: 4px;
  line-height: 1.4;
}

.card-preview {
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.4;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 操作按钮 ── */
.item-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.confirm-label {
  font-size: 12px;
  color: var(--aw-danger, #c62828);
  white-space: nowrap;
  margin-right: 2px;
}

.row-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 8px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  transition: color 0.15s, background 0.15s, border-color 0.15s;
  white-space: nowrap;
}

.row-action-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
  border-color: var(--aw-divider);
}

.row-action-btn.is-danger:hover {
  color: var(--aw-danger, #c62828);
  border-color: rgba(198, 40, 40, 0.3);
  background: rgba(198, 40, 40, 0.06);
}

.row-action-btn.is-danger-solid {
  color: #fff;
  background: var(--aw-danger, #c62828);
  border-color: var(--aw-danger, #c62828);
}

.row-action-btn.is-danger-solid:hover {
  opacity: 0.85;
}
</style>
