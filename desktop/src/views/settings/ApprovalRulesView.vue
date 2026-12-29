<template>
  <div class="approval-rules-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">审批规则</h1>
        <p class="page-desc">
          管理工具调用的「总是允许」规则，减少重复审批。
          <button type="button" class="desc-toggle" @click="showDesc = !showDesc" :aria-expanded="showDesc">
            {{ showDesc ? '收起' : '了解更多' }}
          </button>
        </p>
        <div v-if="showDesc" class="desc-detail">
          在审批卡片上选择「总是允许」后，同会话内命中该模式的后续调用将自动放行。
          用户级规则跨会话生效；会话内点过的「总是允许」可在「会话级规则」中查看、提升为用户级或删除（恢复审批）。
          规则按命中次数排序，命中次数即实际省掉的审批次数。含受保护命令（如 rm、sudo）的命令永远不会被规则放行。
        </div>
        <button v-if="scopeFilter === 'USER'" type="button" class="create-btn" style="margin-top:14px;" @click="openCreateDialog">
          <el-icon :size="14"><Plus /></el-icon>
          <span>新增规则</span>
        </button>
      </div>
    </header>

    <div class="rules-filters">
      <div class="scope-tabs" role="tablist" aria-label="按规则级别筛选">
        <button
          v-for="tab in scopeTabs"
          :key="tab.value"
          type="button"
          role="tab"
          class="scope-tab"
          :class="{ active: scopeFilter === tab.value }"
          :aria-selected="scopeFilter === tab.value"
          @click="changeScope(tab.value)"
        >
          {{ tab.label }}
        </button>
      </div>
      <div class="filter-controls">
        <el-input
          v-model="keyword"
          class="rules-search"
          placeholder="搜索规则值"
          clearable
          :prefix-icon="Search"
        />
      </div>
    </div>

    <div class="type-tabs-row">
      <button
        v-for="tab in typeTabs"
        :key="tab.value"
        type="button"
        class="type-tab"
        :class="{ active: typeFilter === tab.value }"
        @click="changeType(tab.value)"
      >
        {{ tab.label }}
      </button>
      <span v-if="hasActiveFilters && !loading" class="reset-filter-hint" @click="resetFilters">重置筛选</span>
    </div>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载审批规则">
      <div v-for="n in 3" :key="n" class="skeleton-card">
        <div class="skeleton-line skeleton-line-lg" />
        <div class="skeleton-footer">
          <div class="skeleton-pill" />
          <div class="skeleton-pill skeleton-pill-sm" />
          <div class="skeleton-pill skeleton-pill-time" />
        </div>
      </div>
    </div>

    <!-- 空态：搜索无结果 -->
    <div v-else-if="visibleItems.length === 0 && searching" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><Search /></el-icon>
      </div>
      <p class="empty-title">无匹配规则</p>
      <p class="empty-desc">尝试换一个关键词，或调整类型筛选</p>
      <button type="button" class="empty-action-btn" @click="resetFilters">
        <span>重置筛选</span>
      </button>
    </div>

    <!-- 空态：会话级无数据 -->
    <div v-else-if="visibleItems.length === 0 && scopeFilter === 'SESSION'" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><Document /></el-icon>
      </div>
      <p class="empty-title">暂无会话级规则</p>
      <p class="empty-desc">在审批卡片点击「总是允许」后，规则会出现在这里，可提升为用户级长期生效</p>
    </div>

    <!-- 空态：用户级无数据 -->
    <div v-else-if="visibleItems.length === 0" class="empty-state">
      <div class="empty-icon-wrap" aria-hidden="true">
        <el-icon :size="20"><Document /></el-icon>
      </div>
      <p class="empty-title">暂无用户级规则</p>
      <p class="empty-desc">可在审批卡片点击「总是允许」创建会话级规则，或在此手动添加</p>
      <button type="button" class="empty-action-btn is-primary" @click="openCreateDialog">
        <el-icon :size="13"><Plus /></el-icon>
        <span>手动添加一条</span>
      </button>
    </div>

    <!-- 规则卡片列表 -->
    <div v-else class="rules-list">
      <template v-for="item in visibleItems" :key="item.id">
        <!-- 会话级规则卡片：来自会话可点击跳转，支持提升 / 删除（无编辑与启停） -->
        <article v-if="item.scope === 'SESSION'" class="rule-card is-session">
          <div class="rule-main">
            <span class="rule-type-badge" :class="`type-${item.ruleType.toLowerCase()}`">{{ typeLabel(item.ruleType) }}</span>
            <code class="rule-value">{{ item.ruleValue }}</code>
            <span class="meta-badge session-badge">会话级</span>
          </div>
          <div class="rule-meta">
            <div class="rule-meta-left">
              <span class="meta-item">
                <span>来自会话：</span><a class="session-link" title="跳回该会话" @click="openSession(item.sessionId)">{{ item.sessionTitle || `#${item.sessionId}` }}</a>
              </span>
              <span class="meta-badge hit-badge">放行 {{ item.hitCount }} 次</span>
              <span class="meta-time">
                <el-icon :size="11" class="time-icon"><Clock /></el-icon>
                <span>最近命中 {{ formatTime(item.lastHitAt) }}</span>
              </span>
            </div>
            <div class="rule-actions">
              <template v-if="deletingId === item.id">
                <button type="button" class="row-action-btn is-danger-solid" @click="confirmDelete(item)">确认删除</button>
                <button type="button" class="row-action-btn" @click="deletingId = null">取消</button>
              </template>
              <template v-else>
                <button type="button" class="row-action-btn" :disabled="promotingId === item.id" @click="promote(item)">
                  <el-icon :size="12"><Top /></el-icon>
                  <span>{{ promotingId === item.id ? '提升中…' : '提升为用户级' }}</span>
                </button>
                <button type="button" class="row-action-btn is-danger" @click="deletingId = item.id">
                  <el-icon :size="12"><Delete /></el-icon>
                  <span>删除</span>
                </button>
              </template>
            </div>
          </div>
        </article>
        <!-- 用户级规则卡片 -->
        <article v-else class="rule-card" :class="{ 'is-disabled': !item.enabled, 'is-deleting': deletingId === item.id }">
          <div class="rule-main">
            <span class="rule-type-badge" :class="`type-${item.ruleType.toLowerCase()}`">{{ typeLabel(item.ruleType) }}</span>
            <code class="rule-value">{{ item.ruleValue }}</code>
            <span v-if="!item.enabled" class="meta-badge paused-badge">已停用</span>
          </div>
          <div class="rule-meta">
            <div class="rule-meta-left">
              <span class="meta-badge hit-badge">放行 {{ item.hitCount }} 次</span>
              <span class="meta-time">
                <el-icon :size="11" class="time-icon"><Clock /></el-icon>
                <span>最近命中 {{ formatTime(item.lastHitAt) }}</span>
              </span>
            </div>
            <div class="rule-actions">
              <el-switch
                :model-value="item.enabled"
                size="small"
                :aria-label="item.enabled ? '停用规则' : '启用规则'"
                @change="(v: string | number | boolean) => toggleEnabled(item, v === true)"
              />
              <span class="control-divider" aria-hidden="true" />
              <template v-if="deletingId === item.id">
                <button type="button" class="row-action-btn is-danger-solid" @click="confirmDelete(item)">确认删除</button>
                <button type="button" class="row-action-btn" @click="deletingId = null">取消</button>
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
        </article>
      </template>
    </div>

    <div v-if="!searching && total > pageSize" class="pagination-bar">
      <span class="pagination-summary">
        第 {{ page }} / {{ Math.ceil(total / pageSize) }} 页 · 共 {{ total }} 条
      </span>
      <el-pagination
        v-model:current-page="page"
        class="rules-pagination"
        layout="prev, pager, next"
        :total="total"
        :page-size="pageSize"
        @current-change="fetchList"
      />
    </div>

    <el-dialog
      v-model="dialogVisible"
      :title="isEditing ? '编辑规则' : '新增规则'"
      width="min(500px, calc(100vw - 32px))"
      class="rules-dialog"
      append-to-body
      @closed="resetForm"
    >
      <el-form label-position="top" @keydown="handleDialogKeydown">
        <el-form-item v-if="!isEditing" label="类型">
          <el-radio-group v-model="form.ruleType">
            <el-radio value="SHELL_PREFIX">命令前缀（前两个词）</el-radio>
            <el-radio value="SHELL_EXACT">完整命令</el-radio>
            <el-radio value="MCP_TOOL">MCP 工具全名</el-radio>
          </el-radio-group>
        </el-form-item>
        <el-form-item :label="isEditing ? '规则值（重新归一化）' : '规则值'">
          <el-input
            v-model="form.ruleValue"
            :placeholder="valuePlaceholder"
            maxlength="512"
            show-word-limit
          />
          <div v-if="normalizedPreview" class="normalized-preview">
            将保存为：<code>{{ normalizedPreview }}</code>
          </div>
          <div class="form-tip">
            前缀规则按「词边界」匹配：保存为 npm run 时放行 npm run build，不会放行 npm runx；
            含受保护命令（rm、sudo 等）的值会被拒绝。
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <div class="dialog-footer-bar">
          <span class="dialog-shortcut-hint">⌘ / Ctrl + Enter 快速保存</span>
          <div class="dialog-footer-actions">
            <button type="button" class="dialog-btn dialog-btn-cancel" @click="dialogVisible = false">取消</button>
            <button type="button" class="dialog-btn dialog-btn-confirm" :disabled="!canSubmit || submitting" @click="handleSubmit">
              {{ submitting ? '保存中…' : (isEditing ? '保存' : '创建') }}
            </button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { Plus, Search, Edit, Delete, Document, Clock, Top } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import { useRouter } from 'vue-router'
import { navigateToSession } from '../../utils/navigateToSession'
import {
  listApprovalRules,
  createApprovalRule,
  updateApprovalRule,
  deleteApprovalRule,
  promoteApprovalRule,
  type ApprovalRule,
  type ApprovalRuleScope,
  type ApprovalRuleType
} from '../../api'
import { previewRuleValue } from '../../utils/approvalRulePreview'

const router = useRouter()

const loading = ref(false)
const items = ref<ApprovalRule[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(20)

/** 顶层级别 Tab：USER（跨会话）/ SESSION（本会话 always-allow 落的规则）。 */
const scopeFilter = ref<ApprovalRuleScope>('USER')
/** 展开/收起页头详细说明。 */
const showDesc = ref(false)
/** 关键词：纯前端过滤（非空时单次拉取前 100 条再按 ruleValue 包含匹配）。 */
const keyword = ref('')
const promotingId = ref<number | null>(null)

const typeFilter = ref<ApprovalRuleType | ''>('')

const TYPE_LABELS: Record<ApprovalRuleType, string> = {
  SHELL_PREFIX: '命令前缀',
  SHELL_EXACT: '完整命令',
  MCP_TOOL: 'MCP 工具'
}

const scopeTabs: Array<{ value: ApprovalRuleScope; label: string }> = [
  { value: 'USER', label: '用户级规则' },
  { value: 'SESSION', label: '会话级规则' }
]

const typeTabs: Array<{ value: ApprovalRuleType | ''; label: string }> = [
  { value: '', label: '全部' },
  { value: 'SHELL_PREFIX', label: TYPE_LABELS.SHELL_PREFIX },
  { value: 'SHELL_EXACT', label: TYPE_LABELS.SHELL_EXACT },
  { value: 'MCP_TOOL', label: TYPE_LABELS.MCP_TOOL }
]

const hasActiveFilters = computed(() => typeFilter.value !== '' || keyword.value.trim() !== '')

const dialogVisible = ref(false)
const isEditing = ref(false)
const editingId = ref<number | null>(null)
const deletingId = ref<number | null>(null)
const submitting = ref(false)
const form = ref<{ ruleType: ApprovalRuleType; ruleValue: string }>({
  ruleType: 'SHELL_PREFIX',
  ruleValue: ''
})

const valuePlaceholder = computed(() => {
  if (form.value.ruleType === 'MCP_TOOL') return 'mcp__server__tool'
  if (form.value.ruleType === 'SHELL_EXACT') return '例如：npm run build'
  return '例如：git push origin main（保存为 git push）'
})

const normalizedPreview = computed(() => previewRuleValue(form.value.ruleType, form.value.ruleValue))

const canSubmit = computed(() => form.value.ruleValue.trim().length > 0 && normalizedPreview.value !== '')

/** 卡片徽标用短标签（与筛选 tab 的完整称谓刻意不同：徽标空间窄）。 */
const TYPE_BADGE_LABELS: Record<ApprovalRuleType, string> = {
  SHELL_PREFIX: '前缀',
  SHELL_EXACT: '全等',
  MCP_TOOL: 'MCP'
}

function typeLabel(t: ApprovalRuleType): string {
  return TYPE_BADGE_LABELS[t] ?? t
}

function formatTime(value?: string | null) {
  if (!value) return '—'
  return String(value).replace('T', ' ').slice(0, 16)
}

const searchKeyword = computed(() => keyword.value.trim().toLowerCase())
/** 搜索态：非空时按前 100 条拉取 + 前端包含匹配（规则量级小；超过 100 条用类型 Tab 收窄）。 */
const searching = computed(() => searchKeyword.value !== '')
const visibleItems = computed(() => {
  if (!searching.value) return items.value
  return items.value.filter((item) => item.ruleValue.toLowerCase().includes(searchKeyword.value))
})

let listSeq = 0
async function fetchList() {
  const seq = ++listSeq
  loading.value = true
  try {
    // 类型 Tab 走服务端过滤：分页/total/空态都以当前类型为准，不受「只看了当前一页」影响；
    // 搜索态一次拉取前 100 条（后端 pageSize 上限），交给 visibleItems 前端过滤并隐藏分页
    const result = await listApprovalRules({
      page: searching.value ? 1 : page.value,
      pageSize: searching.value ? 100 : pageSize.value,
      scope: scopeFilter.value,
      ruleType: typeFilter.value === '' ? null : typeFilter.value
    })
    if (seq !== listSeq) return
    items.value = result.records ?? []
    total.value = result.total ?? 0
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    if (seq === listSeq) loading.value = false
  }
}

// 进入 / 退出搜索态时切换拉取策略（页码恢复第 1 页）；搜索中输入只触发前端过滤，不重复请求
let lastSearchActive = false
watch(keyword, (value) => {
  const active = value.trim() !== ''
  if (active === lastSearchActive) return
  lastSearchActive = active
  page.value = 1
  void fetchList()
})

function reload() {
  page.value = 1
  void fetchList()
}

function resetFilters() {
  keyword.value = ''
  typeFilter.value = ''
  reload()
}

function changeScope(value: ApprovalRuleScope) {
  if (scopeFilter.value === value) return
  scopeFilter.value = value
  page.value = 1
  deletingId.value = null
  void fetchList()
}

function changeType(value: ApprovalRuleType | '') {
  typeFilter.value = value
  reload()
}

function openCreateDialog() {
  isEditing.value = false
  editingId.value = null
  form.value = { ruleType: 'SHELL_PREFIX', ruleValue: '' }
  dialogVisible.value = true
}

function openEditDialog(item: ApprovalRule) {
  isEditing.value = true
  editingId.value = item.id
  form.value = { ruleType: item.ruleType, ruleValue: item.ruleValue }
  dialogVisible.value = true
}

function resetForm() {
  isEditing.value = false
  editingId.value = null
  form.value = { ruleType: 'SHELL_PREFIX', ruleValue: '' }
}

function handleDialogKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    void handleSubmit()
  }
}

async function handleSubmit() {
  if (!canSubmit.value || submitting.value) return
  submitting.value = true
  try {
    if (isEditing.value && editingId.value != null) {
      await updateApprovalRule(editingId.value, { ruleValue: form.value.ruleValue.trim() })
      ElMessage.success('规则已更新')
    } else {
      // 重复值提示去重（表无唯一键，服务端允许同值多行）；跨页拉取同类型规则，不受当前 tab/页码影响
      const raw = normalizedPreview.value
      const existing = await listApprovalRules({ page: 1, pageSize: 100, ruleType: form.value.ruleType })
      if ((existing.records ?? []).some(r => r.ruleValue === raw)) {
        ElMessage.warning('已存在相同模式的规则')
        submitting.value = false
        return
      }
      const created = await createApprovalRule({ ruleType: form.value.ruleType, ruleValue: form.value.ruleValue.trim() })
      ElMessage.success(`规则已创建：${created.ruleValue}`)
    }
    dialogVisible.value = false
    await fetchList()
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    submitting.value = false
  }
}

async function toggleEnabled(item: ApprovalRule, enabled: boolean) {
  try {
    await updateApprovalRule(item.id, { enabled })
    item.enabled = enabled
    ElMessage.success(enabled ? '规则已启用' : '规则已停用，命中命令将恢复审批')
  } catch {
    // 错误提示由拦截器统一处理
  }
}

/** 会话级规则提升为用户级（复制语义：原会话级规则保留，同值幂等）。 */
async function promote(item: ApprovalRule) {
  if (promotingId.value != null) return
  promotingId.value = item.id
  try {
    await promoteApprovalRule(item.id)
    ElMessage.success('已提升为用户级规则')
  } catch {
    // 错误提示由拦截器统一处理（denylist 拒绝等）
  } finally {
    promotingId.value = null
  }
}

/** 来源会话跳转：先探测存在（已删/非本人 toast），再跳回会话。 */
async function openSession(sessionId: number | null) {
  if (sessionId == null) return
  await navigateToSession(router, sessionId, { missingMessage: '来源会话已删除' })
}

async function confirmDelete(item: ApprovalRule) {
  try {
    await deleteApprovalRule(item.id)
    ElMessage.success(item.scope === 'SESSION' ? '已删除，该命令将恢复审批' : '已删除')
    deletingId.value = null
    if (!searching.value && items.value.length === 1 && page.value > 1) {
      page.value -= 1
    }
    await fetchList()
  } catch {
    // 错误提示由拦截器统一处理
  }
}

onMounted(() => {
  void fetchList()
})
</script>

<style scoped>
.approval-rules-page {
  max-width: 820px;
  padding-bottom: 32px;
}

/* ── 页头 ── */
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

.desc-toggle {
  display: inline;
  margin-left: 4px;
  padding: 0;
  border: none;
  background: none;
  color: var(--aw-primary);
  font-size: inherit;
  cursor: pointer;
  line-height: inherit;
}
.desc-toggle:hover { text-decoration: underline; }

.desc-detail {
  margin-top: 8px;
  padding: 10px 12px;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.65;
  max-width: 580px;
}

.header-actions {
  flex-shrink: 0;
  padding-top: 2px;
}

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

.create-btn:hover {
  background: var(--aw-primary-focus);
  box-shadow: 0 2px 6px rgba(var(--aw-accent-rgb), 0.28);
}

/* ── 筛选栏 ── */
.rules-filters {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 12px;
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

.filter-controls {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex: 1;
  min-width: 0;
}

.rules-search {
  flex: 0 1 250px;
  min-width: 160px;
}

.type-tabs-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 14px;
}

.type-tab {
  height: 26px;
  padding: 0 11px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-pill);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12px;
  cursor: pointer;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard);
}

.type-tab:hover:not(.active) {
  color: var(--aw-ink);
  border-color: var(--aw-hairline);
}

.type-tab.active {
  color: var(--panel-primary);
  border-color: var(--panel-primary-line);
  background: var(--panel-primary-soft);
  font-weight: 500;
}

.reset-filter-hint {
  margin-left: auto;
  font-size: 12px;
  color: var(--aw-accent);
  cursor: pointer;
}

.reset-filter-hint:hover {
  text-decoration: underline;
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
  animation: approval-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-lg {
  height: 14px;
  width: 62%;
}

.skeleton-footer {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--aw-divider-soft);
}

.skeleton-pill {
  height: 18px;
  width: 72px;
  border-radius: var(--aw-radius-pill);
}

.skeleton-pill-sm { width: 44px; }
.skeleton-pill-time { width: 120px; }

@keyframes approval-skeleton-pulse {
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
  max-width: 440px;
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

.empty-action-btn:hover {
  border-color: var(--panel-primary-line);
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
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

/* ── 规则卡片列表 ── */
.rules-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.rule-card {
  position: relative;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 13px 16px 11px 19px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.rule-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-primary);
  opacity: 0.5;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.rule-card.is-session::before {
  background: var(--panel-violet);
}

.rule-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.rule-card:hover::before {
  opacity: 0.95;
}

.rule-card.is-disabled {
  background: var(--aw-surface-pearl);
}

.rule-card.is-disabled::before {
  background: var(--panel-muted-light);
  opacity: 0.45;
}

.rule-card.is-deleting {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.rule-main {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.rule-type-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.65;
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  flex-shrink: 0;
}

.rule-type-badge.type-shell_prefix {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.rule-type-badge.type-shell_exact {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.rule-type-badge.type-mcp_tool {
  background: var(--panel-violet-soft);
  color: var(--panel-violet);
}

.rule-value {
  font-family: var(--aw-font-mono);
  font-size: 13px;
  color: var(--aw-ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1;
}

.rule-card.is-disabled .rule-value {
  color: var(--aw-ink-muted);
  text-decoration: line-through;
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

.session-badge {
  background: var(--panel-violet-soft);
  color: var(--panel-violet);
}

.hit-badge {
  background: var(--panel-hover);
  color: var(--panel-muted);
  font-weight: 400;
}

.paused-badge {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.session-link {
  color: var(--aw-accent);
  cursor: pointer;
  text-decoration: none;
}

.session-link:hover {
  text-decoration: underline;
}

.rule-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 10px;
  padding-top: 8px;
  border-top: 1px solid var(--aw-divider-soft);
  flex-wrap: wrap;
}

.rule-meta-left {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}

.meta-item {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
}

.meta-time {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  color: var(--panel-muted-light);
  font-variant-numeric: tabular-nums;
}

.time-icon {
  opacity: 0.8;
}

.rule-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
}

.control-divider {
  width: 1px;
  height: 12px;
  background: var(--aw-divider-soft);
  margin: 0 4px;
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

.row-action-btn:hover:not(:disabled) {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.row-action-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.row-action-btn.is-danger:hover:not(:disabled) {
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

/* ── 分页 ── */
.pagination-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 16px;
}

.pagination-summary {
  font-size: 12px;
  color: var(--aw-ink-muted);
  font-variant-numeric: tabular-nums;
}

.rules-pagination {
  justify-content: flex-end;
}

.normalized-preview {
  margin-top: 6px;
  font-size: 12px;
  color: var(--aw-ink-muted);
}

.normalized-preview code {
  font-family: var(--aw-font-mono);
  color: var(--aw-ink);
}

.form-tip {
  margin-top: 6px;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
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

@media (max-width: 640px) {
  .rules-filters {
    flex-direction: column;
    align-items: stretch;
  }

  .rules-search {
    max-width: none;
    flex: 1;
  }

  .rule-actions {
    margin-left: 0;
  }
}
</style>

<style>
.rules-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.rules-dialog .el-form-item__label {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-bottom: 4px !important;
}
</style>
