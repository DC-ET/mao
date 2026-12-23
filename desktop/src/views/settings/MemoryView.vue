<template>
  <div class="memory-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">长期记忆</h1>
        <p class="page-desc">
          Agent 在后续会话中会自动参考这些跨会话信息。项目级记忆仅在对应项目的会话中生效，用户级记忆跨项目生效。
        </p>
      </div>
      <div class="header-actions">
        <button type="button" class="create-btn" @click="openCreateDialog">
          <el-icon :size="14"><Plus /></el-icon>
          <span>新增记忆</span>
        </button>
      </div>
    </header>

    <!-- 自动收集与采集规则：父子配置收拢为一张分组卡片 -->
    <section class="capture-panel" aria-label="自动收集与采集规则">
      <div class="memory-toolbar">
        <div class="capture-heading">
          <div class="capture-icon-box" :class="{ active: autoCapture }" aria-hidden="true">
            <el-icon :size="16"><MagicStick /></el-icon>
          </div>
          <div class="capture-copy">
            <div class="capture-title-row">
              <span class="switch-label">任务完成后自动收集记忆</span>
              <span class="capture-status-pill" :class="{ active: autoCapture }">
                <span class="status-dot" />
                {{ autoCapture ? '已开启' : '未开启' }}
              </span>
            </div>
            <p class="capture-sub">
              {{
                autoCapture
                  ? '任务结束时自动提炼可复用的事实与偏好，写入长期记忆库'
                  : '关闭后不再从对话自动提取，已有记忆仍会正常生效，也可随时手动新增'
              }}
            </p>
          </div>
        </div>
        <el-switch
          v-model="autoCapture"
          :disabled="switchSaving"
          aria-label="任务完成后自动收集记忆"
          @change="handleSwitchChange"
        />
      </div>

      <div class="rule-section">
        <button
          class="rule-section-toggle"
          type="button"
          :aria-expanded="rulesExpanded"
          @click="rulesExpanded = !rulesExpanded"
        >
          <span class="rule-toggle-left">
            <el-icon :size="14" class="rule-section-icon"><Filter /></el-icon>
            <span class="rule-section-title">采集规则</span>
            <span class="rule-count">{{ rules.length }} 条</span>
            <span v-if="rulesLoadFailed" class="rule-meta-pill is-danger">加载失败</span>
            <span
              v-else-if="rules.length > 0 && enabledRuleCount < rules.length"
              class="rule-meta-pill"
            >
              {{ enabledRuleCount }} 条生效中
            </span>
            <span v-if="!autoCapture && !rulesLoadFailed" class="rule-paused-hint">
              自动收集关闭时暂不触发，仍可维护
            </span>
          </span>
          <span class="rule-toggle-right">
            <span class="rule-chevron">{{ rulesExpanded ? '收起' : '展开' }}</span>
            <el-icon :size="12" class="rule-chevron-icon" :class="{ expanded: rulesExpanded }">
              <ArrowRight />
            </el-icon>
          </span>
        </button>

        <div v-if="rulesExpanded" class="rule-body">
          <div class="rule-hint">
            <el-icon :size="13" class="rule-hint-icon"><InfoFilled /></el-icon>
            <span>规则只影响以后的自动收集，且只能让 Agent 记得更少</span>
          </div>

          <div class="rule-input-row">
            <el-input
              ref="ruleInputRef"
              v-model="ruleDraft"
              class="rule-input"
              maxlength="500"
              show-word-limit
              placeholder="例如：别记分支名、别记测试账号"
              @keydown.enter="handleRuleKeydown"
            />
            <button
              type="button"
              class="rule-add-btn"
              :disabled="!canAddRule || ruleSaving"
              @click="handleAddRule"
            >
              {{ ruleSaving ? '添加中…' : '添加' }}
            </button>
          </div>

          <div v-if="rulesLoadFailed" class="rule-empty is-error">
            <span>规则加载失败，请刷新重试</span>
            <button type="button" class="inline-link-btn" @click="loadRules">重试</button>
          </div>

          <div v-else-if="rules.length === 0" class="rule-empty">
            <p class="rule-empty-text">还没有采集规则。例如：别记分支名、别记测试账号</p>
            <div class="rule-suggestions" aria-label="快捷示例规则">
              <button
                v-for="example in RULE_EXAMPLES"
                :key="example"
                type="button"
                class="rule-example-chip"
                @click="fillRuleExample(example)"
              >
                <el-icon :size="11"><Plus /></el-icon>
                <span>{{ example }}</span>
              </button>
            </div>
          </div>

          <div v-else class="rule-list">
            <div
              v-for="rule in rules"
              :key="rule.id"
              class="rule-row"
              :class="{ 'is-disabled': !rule.enabled }"
            >
              <span class="rule-status-dot" :class="{ active: rule.enabled }" aria-hidden="true" />
              <span class="rule-text" :class="{ disabled: !rule.enabled }">{{ rule.content }}</span>
              <div class="rule-row-controls">
                <el-switch
                  size="small"
                  :model-value="rule.enabled"
                  :disabled="ruleBusyId === rule.id"
                  :aria-label="rule.enabled ? '停用采集规则' : '启用采集规则'"
                  @change="handleRuleSwitch(rule, $event)"
                />
                <span class="control-divider" aria-hidden="true" />
                <template v-if="ruleDeletingId === rule.id">
                  <button
                    type="button"
                    class="row-action-btn is-danger-solid"
                    @click="confirmDeleteRule(rule)"
                  >
                    <span>确认删除</span>
                  </button>
                  <button
                    type="button"
                    class="row-action-btn"
                    @click="ruleDeletingId = null"
                  >
                    <span>取消</span>
                  </button>
                </template>
                <template v-else>
                  <button
                    type="button"
                    class="row-action-btn"
                    :disabled="ruleBusyId === rule.id"
                    @click="openRuleEditDialog(rule)"
                  >
                    <span>编辑</span>
                  </button>
                  <button
                    type="button"
                    class="row-action-btn is-danger"
                    :disabled="ruleBusyId === rule.id"
                    @click="ruleDeletingId = rule.id"
                  >
                    <span>删除</span>
                  </button>
                </template>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 记忆库：筛选与列表 -->
    <section class="memory-library" aria-label="记忆库">
      <div class="library-header">
        <div class="library-heading">
          <h2 class="section-title">记忆库</h2>
          <span v-if="!loading" class="section-count">{{ total }} 条</span>
        </div>
        <button
          v-if="hasActiveFilters"
          type="button"
          class="reset-filter-btn"
          @click="resetFilters"
        >
          <el-icon :size="12"><RefreshLeft /></el-icon>
          <span>重置筛选</span>
        </button>
      </div>

      <div class="memory-filters">
        <div class="scope-tabs" role="tablist" aria-label="按作用范围筛选">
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
            class="memory-search"
            placeholder="搜索记忆内容或项目"
            clearable
            :prefix-icon="Search"
            @input="handleKeywordInput"
          />
          <el-select
            v-model="statusFilter"
            class="status-select"
            aria-label="按记忆状态筛选"
            @change="reload"
          >
            <el-option label="生效中" value="ACTIVE">
              <span class="status-option">
                <span class="option-dot is-active" />
                <span>生效中</span>
              </span>
            </el-option>
            <el-option label="已忽略" value="DISMISSED">
              <span class="status-option">
                <span class="option-dot is-dismissed" />
                <span>已忽略</span>
              </span>
            </el-option>
            <el-option label="全部" value="">
              <span class="status-option">
                <span class="option-dot is-all" />
                <span>全部</span>
              </span>
            </el-option>
          </el-select>
        </div>
      </div>

      <!-- 骨架加载态 -->
      <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载长期记忆">
        <div v-for="n in 3" :key="n" class="skeleton-card">
          <div class="skeleton-line skeleton-line-lg" />
          <div class="skeleton-line skeleton-line-md" />
          <div class="skeleton-footer">
            <div class="skeleton-pill" />
            <div class="skeleton-pill skeleton-pill-sm" />
            <div class="skeleton-pill skeleton-pill-time" />
          </div>
        </div>
      </div>

      <!-- 空态：搜索/筛选无结果 -->
      <div v-else-if="items.length === 0 && keyword.trim() !== ''" class="empty-state">
        <div class="empty-icon-wrap" aria-hidden="true">
          <el-icon :size="20"><Search /></el-icon>
        </div>
        <p class="empty-title">无匹配记忆</p>
        <p class="empty-desc">尝试换一个关键词，或调整作用范围与状态筛选</p>
        <button type="button" class="empty-action-btn" @click="resetFilters">
          <el-icon :size="13"><RefreshLeft /></el-icon>
          <span>重置筛选</span>
        </button>
      </div>

      <!-- 空态：当前列表无数据 -->
      <div v-else-if="items.length === 0" class="empty-state">
        <div class="empty-icon-wrap" aria-hidden="true">
          <el-icon :size="20"><Document /></el-icon>
        </div>
        <p class="empty-title">
          {{
            statusFilter === 'DISMISSED'
              ? '暂无已忽略的记忆'
              : '暂无记忆，可通过任务对话自动沉淀，或点击上方按钮手动添加'
          }}
        </p>
        <button
          v-if="hasActiveFilters"
          type="button"
          class="empty-action-btn"
          @click="resetFilters"
        >
          <el-icon :size="13"><RefreshLeft /></el-icon>
          <span>查看全部生效记忆</span>
        </button>
        <button
          v-else
          type="button"
          class="empty-action-btn is-primary"
          @click="openCreateDialog"
        >
          <el-icon :size="13"><Plus /></el-icon>
          <span>手动添加一条</span>
        </button>
      </div>

      <!-- 记忆卡片列表 -->
      <div v-else class="memory-list">
        <article
          v-for="item in items"
          :key="item.id"
          class="memory-card"
          :class="[
            item.scope === 'PROJECT' ? 'is-project' : 'is-user',
            { dismissed: item.status === 'DISMISSED', 'is-deleting': deletingId === item.id }
          ]"
        >
          <div class="memory-content">{{ item.content }}</div>

          <div class="memory-meta">
            <div class="memory-meta-left">
              <span
                class="meta-badge scope-badge"
                :class="item.scope === 'PROJECT' ? 'scope-project' : 'scope-user'"
              >
                <el-icon :size="11">
                  <Folder v-if="item.scope === 'PROJECT'" />
                  <User v-else />
                </el-icon>
                <span>{{ item.scope === 'PROJECT' ? `项目:${item.projectKey}` : '用户' }}</span>
              </span>

              <span class="meta-badge source-badge">
                {{ item.source === 'AUTO' ? '自动' : '手动' }}
              </span>

              <span v-if="item.status === 'DISMISSED'" class="meta-badge dismissed-badge">
                已忽略
              </span>

              <a
                v-if="item.originSessionId != null"
                class="origin-link"
                title="跳回来源会话"
                @click="openOrigin(item.originSessionId)"
              >
                <span>来源 #{{ item.originSessionId }}</span>
                <el-icon :size="11"><TopRight /></el-icon>
              </a>

              <span class="memory-time">
                <el-icon :size="11" class="time-icon"><Clock /></el-icon>
                <span>更新于 {{ formatTime(item.updatedAt) }}</span>
              </span>
            </div>

            <div class="memory-actions">
              <template v-if="deletingId === item.id">
                <button
                  type="button"
                  class="action-btn action-btn-danger-solid"
                  @click="confirmDelete(item)"
                >
                  <span>确认删除</span>
                </button>
                <button
                  type="button"
                  class="action-btn"
                  @click="deletingId = null"
                >
                  <span>取消</span>
                </button>
              </template>
              <template v-else>
                <button
                  type="button"
                  class="action-btn"
                  @click="openEditDialog(item)"
                >
                  <el-icon :size="12"><Edit /></el-icon>
                  <span>编辑</span>
                </button>
                <button
                  v-if="item.status === 'ACTIVE'"
                  type="button"
                  class="action-btn"
                  title="忽略后不再注入后续会话"
                  @click="toggleStatus(item)"
                >
                  <el-icon :size="12"><Hide /></el-icon>
                  <span>忽略</span>
                </button>
                <button
                  v-else
                  type="button"
                  class="action-btn action-btn-restore"
                  @click="toggleStatus(item)"
                >
                  <el-icon :size="12"><RefreshLeft /></el-icon>
                  <span>恢复</span>
                </button>
                <button
                  type="button"
                  class="action-btn action-btn-danger"
                  @click="deletingId = item.id"
                >
                  <el-icon :size="12"><Delete /></el-icon>
                  <span>删除</span>
                </button>
              </template>
            </div>
          </div>
        </article>
      </div>

      <div v-if="total > pageSize" class="pagination-bar">
        <span class="pagination-summary">
          第 {{ page }} / {{ Math.ceil(total / pageSize) }} 页 · 共 {{ total }} 条
        </span>
        <el-pagination
          v-model:current-page="page"
          class="memory-pagination"
          layout="prev, pager, next"
          :total="total"
          :page-size="pageSize"
          @current-change="handlePageChange"
        />
      </div>
    </section>

    <!-- 新增 / 编辑记忆弹窗 -->
    <el-dialog
      v-model="dialogVisible"
      :title="isEditing ? '编辑记忆' : '新增记忆'"
      width="min(520px, calc(100vw - 32px))"
      class="memory-dialog"
      append-to-body
      @closed="resetForm"
    >
      <div v-if="isEditing" class="edit-context-bar">
        <span
          class="meta-badge scope-badge"
          :class="form.scope === 'PROJECT' ? 'scope-project' : 'scope-user'"
        >
          <el-icon :size="11">
            <Folder v-if="form.scope === 'PROJECT'" />
            <User v-else />
          </el-icon>
          <span>{{ form.scope === 'PROJECT' ? `项目:${form.projectKey}` : '用户级' }}</span>
        </span>
        <span v-if="editingSource" class="meta-badge source-badge">
          {{ editingSource === 'AUTO' ? '自动收集' : '手动添加' }}
        </span>
      </div>

      <el-form label-position="top">
        <el-form-item v-if="!isEditing" label="作用范围">
          <div class="scope-picker" role="radiogroup" aria-label="作用范围">
            <button
              type="button"
              role="radio"
              class="scope-option-card"
              :class="{ active: form.scope === 'USER' }"
              :aria-checked="form.scope === 'USER'"
              @click="form.scope = 'USER'"
            >
              <span class="scope-option-icon is-user">
                <el-icon :size="15"><User /></el-icon>
              </span>
              <span class="scope-option-copy">
                <span class="scope-option-title">用户级</span>
                <span class="scope-option-desc">跨项目生效，适合个人偏好与通用要求</span>
              </span>
            </button>
            <button
              type="button"
              role="radio"
              class="scope-option-card"
              :class="{ active: form.scope === 'PROJECT' }"
              :aria-checked="form.scope === 'PROJECT'"
              @click="form.scope = 'PROJECT'"
            >
              <span class="scope-option-icon is-project">
                <el-icon :size="15"><Folder /></el-icon>
              </span>
              <span class="scope-option-copy">
                <span class="scope-option-title">项目级</span>
                <span class="scope-option-desc">仅在对应项目的会话中自动注入</span>
              </span>
            </button>
          </div>
        </el-form-item>

        <el-form-item v-if="!isEditing && form.scope === 'PROJECT'" label="所属项目">
          <el-select
            v-model="form.projectKey"
            filterable
            placeholder="选择历史会话中出现过的项目"
            class="project-select"
          >
            <el-option v-for="key in projects" :key="key" :label="key" :value="key" />
          </el-select>
          <div v-if="projects.length === 0" class="project-empty">
            暂无历史项目，可先在会话中使用项目后添加
          </div>
        </el-form-item>

        <el-form-item label="记忆内容">
          <el-input
            v-model="form.content"
            type="textarea"
            :rows="5"
            maxlength="500"
            show-word-limit
            placeholder="例如：输出报告用中文；该仓库测试用 Vitest"
            @keydown="handleMemoryDialogKeydown"
          />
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

    <!-- 编辑采集规则弹窗 -->
    <el-dialog
      v-model="ruleEditVisible"
      title="编辑采集规则"
      width="min(500px, calc(100vw - 32px))"
      class="memory-dialog"
      append-to-body
    >
      <div class="dialog-tip-banner">
        <el-icon :size="13"><InfoFilled /></el-icon>
        <span>规则只影响以后的自动收集，且只能让 Agent 记得更少</span>
      </div>
      <el-form label-position="top">
        <el-form-item label="规则内容">
          <el-input
            v-model="ruleEditContent"
            type="textarea"
            :rows="4"
            maxlength="500"
            show-word-limit
            placeholder="例如：别记分支名、别记测试账号"
            @keydown="handleRuleDialogKeydown"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <div class="dialog-footer-bar">
          <span class="dialog-shortcut-hint">⌘ / Ctrl + Enter 快速保存</span>
          <div class="dialog-footer-actions">
            <button type="button" class="dialog-btn dialog-btn-cancel" @click="ruleEditVisible = false">
              取消
            </button>
            <button
              type="button"
              class="dialog-btn dialog-btn-confirm"
              :disabled="!canSubmitRuleEdit || ruleEditSaving"
              @click="handleSaveRuleEdit"
            >
              {{ ruleEditSaving ? '保存中…' : '保存' }}
            </button>
          </div>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onBeforeUnmount } from 'vue'
import {
  ArrowRight,
  Clock,
  Delete,
  Document,
  Edit,
  Filter,
  Folder,
  Hide,
  InfoFilled,
  MagicStick,
  Plus,
  RefreshLeft,
  Search,
  TopRight,
  User
} from '@element-plus/icons-vue'
import { ElMessage, type InputInstance } from 'element-plus'
import { useRouter } from 'vue-router'
import {
  listMemories,
  createMemory,
  updateMemory,
  deleteMemory,
  getMemorySettings,
  saveMemorySettings,
  listMemoryProjects,
  listMemoryRules,
  createMemoryRule,
  updateMemoryRule,
  deleteMemoryRule,
  getSession,
  type MemoryItem,
  type MemoryRule,
  type MemoryScope,
  type MemorySource,
  type MemoryStatus
} from '../../api'

const router = useRouter()

const MEMORY_CONTENT_MAX = 500
const RULE_EXAMPLES = ['别记分支名', '别记测试账号', '别记例行同步流水']

const loading = ref(false)
const items = ref<MemoryItem[]>([])
const total = ref(0)
const page = ref(1)
const pageSize = ref(20)

const autoCapture = ref(false)
const switchSaving = ref(false)

const scopeFilter = ref<MemoryScope | ''>('')
const statusFilter = ref<MemoryStatus | ''>('ACTIVE')
/** 关键词：服务端过滤（content / project_key LIKE），300ms 防抖。 */
const keyword = ref('')
let keywordTimer: ReturnType<typeof setTimeout> | null = null

const scopeTabs: Array<{ value: MemoryScope | ''; label: string }> = [
  { value: '', label: '全部' },
  { value: 'USER', label: '用户' },
  { value: 'PROJECT', label: '项目' }
]

const hasActiveFilters = computed(
  () => scopeFilter.value !== '' || statusFilter.value !== 'ACTIVE' || keyword.value.trim() !== ''
)

const dialogVisible = ref(false)
const isEditing = ref(false)
const editingId = ref<number | null>(null)
const editingSource = ref<MemorySource | null>(null)
const deletingId = ref<number | null>(null)
const submitting = ref(false)
const projects = ref<string[]>([])
const form = ref<{ scope: MemoryScope; projectKey: string; content: string }>({
  scope: 'USER',
  projectKey: '',
  content: ''
})

const contentLength = computed(() => Array.from(form.value.content.trim()).length)
const canSubmit = computed(() => {
  if (contentLength.value === 0 || contentLength.value > MEMORY_CONTENT_MAX) return false
  if (!isEditing.value && form.value.scope === 'PROJECT' && !form.value.projectKey) return false
  return true
})

// ── 采集规则（2026-12-23 技术方案 §4.8）：只影响以后的自动收集，且只能收窄 ──
const rulesExpanded = ref(false)
const rules = ref<MemoryRule[]>([])
const ruleDraft = ref('')
const ruleInputRef = ref<InputInstance | null>(null)
const ruleSaving = ref(false)
const ruleBusyId = ref<number | null>(null)
const ruleDeletingId = ref<number | null>(null)
const rulesLoadFailed = ref(false)
const ruleEditVisible = ref(false)
const ruleEditId = ref<number | null>(null)
const ruleEditContent = ref('')
const ruleEditSaving = ref(false)

const enabledRuleCount = computed(() => rules.value.filter((rule) => rule.enabled).length)
const ruleDraftLength = computed(() => Array.from(ruleDraft.value.trim()).length)
const canAddRule = computed(() => ruleDraftLength.value > 0 && ruleDraftLength.value <= MEMORY_CONTENT_MAX)
const ruleEditLength = computed(() => Array.from(ruleEditContent.value.trim()).length)
const canSubmitRuleEdit = computed(() => ruleEditLength.value > 0 && ruleEditLength.value <= MEMORY_CONTENT_MAX)

async function loadRules() {
  rulesLoadFailed.value = false
  try {
    rules.value = await listMemoryRules()
  } catch {
    // 失败保留原列表并提示加载失败，不伪装成「0 条 / 还没有规则」
    rulesLoadFailed.value = true
  }
}

function fillRuleExample(example: string) {
  ruleDraft.value = example
  void nextTick(() => {
    ruleInputRef.value?.focus()
  })
}

function handleRuleKeydown(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return
  void handleAddRule()
}

function handleMemoryDialogKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    void handleSubmit()
  }
}

function handleRuleDialogKeydown(event: KeyboardEvent) {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault()
    void handleSaveRuleEdit()
  }
}

async function handleAddRule() {
  if (!canAddRule.value || ruleSaving.value) return
  ruleSaving.value = true
  try {
    const created = await createMemoryRule({ content: ruleDraft.value.trim() })
    rules.value = [...rules.value, created]
    ruleDraft.value = ''
    ElMessage.success('规则已添加')
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    ruleSaving.value = false
  }
}

function handleRuleSwitch(rule: MemoryRule, value: unknown) {
  void handleToggleRule(rule, Boolean(value))
}

async function handleToggleRule(rule: MemoryRule, enabled: boolean) {
  if (ruleBusyId.value === rule.id) return
  ruleBusyId.value = rule.id
  try {
    const updated = await updateMemoryRule(rule.id, { enabled })
    rules.value = rules.value.map((item) => (item.id === rule.id ? updated : item))
  } catch {
    // 失败保持原状态（受控 model-value，无需回滚）
  } finally {
    ruleBusyId.value = null
  }
}

function openRuleEditDialog(rule: MemoryRule) {
  ruleEditId.value = rule.id
  ruleEditContent.value = rule.content
  ruleEditVisible.value = true
}

async function handleSaveRuleEdit() {
  if (!canSubmitRuleEdit.value || ruleEditSaving.value || ruleEditId.value == null) return
  ruleEditSaving.value = true
  try {
    const updated = await updateMemoryRule(ruleEditId.value, { content: ruleEditContent.value.trim() })
    rules.value = rules.value.map((item) => (item.id === updated.id ? updated : item))
    ruleEditVisible.value = false
    ElMessage.success('规则已更新')
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    ruleEditSaving.value = false
  }
}

async function confirmDeleteRule(rule: MemoryRule) {
  if (ruleBusyId.value === rule.id) return
  ruleBusyId.value = rule.id
  try {
    await deleteMemoryRule(rule.id)
    rules.value = rules.value.filter((item) => item.id !== rule.id)
    ruleDeletingId.value = null
    ElMessage.success('规则已删除')
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    ruleBusyId.value = null
  }
}

function formatTime(value?: string | null) {
  if (!value) return '-'
  return String(value).replace('T', ' ').slice(0, 16)
}

async function fetchList() {
  loading.value = true
  try {
    const result = await listMemories({
      page: page.value,
      pageSize: pageSize.value,
      scope: scopeFilter.value === '' ? null : scopeFilter.value,
      status: statusFilter.value === '' ? null : statusFilter.value,
      keyword: keyword.value.trim() === '' ? null : keyword.value.trim()
    })
    items.value = result.records ?? []
    total.value = result.total ?? 0
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    loading.value = false
  }
}

/** 搜索框输入：300ms 防抖后回到第 1 页重新拉取（服务端过滤）。 */
function handleKeywordInput() {
  if (keywordTimer != null) clearTimeout(keywordTimer)
  keywordTimer = setTimeout(() => {
    keywordTimer = null
    reload()
  }, 300)
}

function resetFilters() {
  if (keywordTimer != null) {
    clearTimeout(keywordTimer)
    keywordTimer = null
  }
  scopeFilter.value = ''
  statusFilter.value = 'ACTIVE'
  keyword.value = ''
  reload()
}

function handlePageChange() {
  deletingId.value = null
  void fetchList()
}

/** 来源会话跳转：先探测存在（已删/非本人 toast），再跳回会话。 */
async function openOrigin(sessionId: number) {
  try {
    await getSession(sessionId)
    void router.push(`/tasks/${sessionId}`)
  } catch {
    ElMessage.warning('来源会话已删除')
  }
}

function reload() {
  page.value = 1
  deletingId.value = null
  void fetchList()
}

function changeScope(value: MemoryScope | '') {
  if (scopeFilter.value === value) return
  scopeFilter.value = value
  reload()
}

async function loadSettings() {
  try {
    const settings = await getMemorySettings()
    autoCapture.value = settings.autoCaptureEnabled
  } catch {
    // 保持默认关闭：读取失败时开关维持默认关闭态
  }
}

async function handleSwitchChange() {
  if (switchSaving.value) return
  switchSaving.value = true
  const target = autoCapture.value
  try {
    await saveMemorySettings(target)
    ElMessage.success(target ? '已开启自动收集' : '已关闭自动收集')
  } catch {
    autoCapture.value = !target
  } finally {
    switchSaving.value = false
  }
}

async function loadProjects() {
  try {
    projects.value = await listMemoryProjects()
  } catch {
    projects.value = []
  }
}

function openCreateDialog() {
  isEditing.value = false
  editingId.value = null
  editingSource.value = null
  form.value = { scope: 'USER', projectKey: '', content: '' }
  if (projects.value.length === 0) void loadProjects()
  dialogVisible.value = true
}

function openEditDialog(item: MemoryItem) {
  isEditing.value = true
  editingId.value = item.id
  editingSource.value = item.source
  form.value = { scope: item.scope, projectKey: item.projectKey ?? '', content: item.content }
  dialogVisible.value = true
}

function resetForm() {
  isEditing.value = false
  editingId.value = null
  editingSource.value = null
  form.value = { scope: 'USER', projectKey: '', content: '' }
}

async function handleSubmit() {
  if (!canSubmit.value || submitting.value) return
  submitting.value = true
  try {
    if (isEditing.value && editingId.value != null) {
      await updateMemory(editingId.value, { content: form.value.content.trim() })
      ElMessage.success('记忆已更新')
    } else {
      await createMemory({
        scope: form.value.scope,
        content: form.value.content.trim(),
        projectKey: form.value.scope === 'PROJECT' ? form.value.projectKey : null
      })
      ElMessage.success('记忆已创建')
    }
    dialogVisible.value = false
    await fetchList()
  } catch {
    // 错误提示由拦截器统一处理
  } finally {
    submitting.value = false
  }
}

async function toggleStatus(item: MemoryItem) {
  const target: MemoryStatus = item.status === 'ACTIVE' ? 'DISMISSED' : 'ACTIVE'
  try {
    await updateMemory(item.id, { status: target })
    ElMessage.success(target === 'DISMISSED' ? '已忽略，不再注入' : '已恢复')
    await fetchList()
  } catch {
    // 错误提示由拦截器统一处理
  }
}

async function confirmDelete(item: MemoryItem) {
  try {
    await deleteMemory(item.id)
    ElMessage.success('已删除')
    deletingId.value = null
    if (items.value.length === 1 && page.value > 1) {
      page.value -= 1
    }
    await fetchList()
  } catch {
    // 错误提示由拦截器统一处理
  }
}

onMounted(() => {
  void loadSettings()
  void fetchList()
  void loadRules()
})

onBeforeUnmount(() => {
  if (keywordTimer != null) {
    clearTimeout(keywordTimer)
    keywordTimer = null
  }
})
</script>

<style scoped>
.memory-page {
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
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard),
    transform 0.1s;
}

.create-btn:hover {
  background: var(--aw-primary-focus);
  box-shadow: 0 2px 6px rgba(var(--aw-accent-rgb), 0.28);
}

/* ── 分组设置卡：自动收集 + 采集规则 ── */
.capture-panel {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-card);
  overflow: hidden;
  margin-bottom: 24px;
}

.memory-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 15px 16px;
}

.capture-heading {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.capture-icon-box {
  width: 34px;
  height: 34px;
  border-radius: 9px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.capture-icon-box.active {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.capture-copy {
  min-width: 0;
  flex: 1;
}

.capture-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.switch-label {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--aw-ink);
  line-height: 1.4;
}

.capture-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.6;
}

.capture-status-pill .status-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--panel-muted-light);
}

.capture-status-pill.active {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.capture-status-pill.active .status-dot {
  background: var(--panel-green);
}

.capture-sub {
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
  line-height: 1.5;
}

/* ── 采集规则折叠区 ── */
.rule-section {
  border-top: 1px solid var(--aw-divider-soft);
}

.rule-section-toggle {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  padding: 11px 16px;
  border: none;
  background: transparent;
  color: var(--aw-ink);
  font-size: 13px;
  cursor: pointer;
  text-align: left;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.rule-section-toggle:hover {
  background: var(--panel-hover);
}

.rule-section-toggle:active {
  transform: none;
}

.rule-toggle-left {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.rule-section-icon {
  color: var(--aw-ink-muted);
  flex-shrink: 0;
}

.rule-section-title {
  font-weight: 500;
  color: var(--aw-ink);
}

.rule-count {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted-64);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  line-height: 1.5;
}

.rule-meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 1px 8px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
  font-size: 11px;
  line-height: 1.5;
}

.rule-meta-pill.is-danger {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.rule-paused-hint {
  font-size: 11.5px;
  color: var(--panel-muted-light);
}

.rule-toggle-right {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  color: var(--aw-ink-muted);
  font-size: 12px;
}

.rule-chevron-icon {
  transition: transform var(--aw-motion-fast) var(--aw-ease-standard);
}

.rule-chevron-icon.expanded {
  transform: rotate(90deg);
}

.rule-body {
  padding: 14px 16px 16px;
  border-top: 1px solid var(--aw-divider-soft);
  background: var(--aw-surface-pearl);
}

.rule-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  color: var(--aw-ink-muted);
  font-size: 12px;
  line-height: 1.5;
}

.rule-hint-icon {
  color: var(--panel-muted-light);
  flex-shrink: 0;
}

.rule-input-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 12px;
}

.rule-input {
  flex: 1;
}

.rule-add-btn {
  height: 32px;
  padding: 0 16px;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-primary);
  color: var(--aw-on-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard), opacity 0.15s;
}

.rule-add-btn:hover:not(:disabled) {
  background: var(--aw-primary-focus);
}

.rule-add-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.rule-empty {
  padding: 12px 14px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface);
  color: var(--aw-ink-muted);
  font-size: 12px;
  line-height: 1.6;
}

.rule-empty.is-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  border-color: color-mix(in srgb, var(--panel-red) 35%, var(--aw-hairline));
  color: var(--panel-red);
}

.rule-empty-text {
  margin: 0;
}

.rule-suggestions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 8px;
}

.rule-example-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 9px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-pill);
  background: var(--aw-surface-pearl);
  color: var(--aw-ink-muted-64);
  font-size: 11.5px;
  cursor: pointer;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard);
}

.rule-example-chip:hover {
  border-color: var(--panel-primary-line);
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.inline-link-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--aw-accent);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}

.inline-link-btn:hover {
  text-decoration: underline;
}

.rule-list {
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  overflow: hidden;
}

.rule-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--aw-divider-soft);
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.rule-row:last-child {
  border-bottom: none;
}

.rule-row:hover {
  background: var(--panel-hover);
}

.rule-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--panel-muted-light);
}

.rule-status-dot.active {
  background: var(--panel-green);
}

.rule-text {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--aw-ink);
  line-height: 1.5;
  word-break: break-word;
}

.rule-text.disabled {
  color: var(--aw-ink-muted);
  text-decoration: line-through;
}

.rule-row-controls {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.control-divider {
  width: 1px;
  height: 12px;
  background: var(--aw-divider-soft);
  margin: 0 2px;
}

.row-action-btn {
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
  opacity: 0.45;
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
  filter: brightness(0.94);
  background: var(--panel-red);
  color: #ffffff;
}

/* ── 记忆库头部与筛选栏 ── */
.memory-library {
  display: flex;
  flex-direction: column;
}

.library-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.library-heading {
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

.reset-filter-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-accent);
  font-size: 12px;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard);
}

.reset-filter-btn:hover {
  background: var(--aw-accent-bg);
}

.memory-filters {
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

.memory-search {
  flex: 0 1 250px;
  min-width: 160px;
}

.status-select {
  width: 112px;
  flex-shrink: 0;
}

.status-option {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.option-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.option-dot.is-active {
  background: var(--panel-green);
}

.option-dot.is-dismissed {
  background: var(--panel-amber);
}

.option-dot.is-all {
  background: var(--panel-muted-light);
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
  animation: memory-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-line-lg {
  height: 14px;
  width: 86%;
}

.skeleton-line-md {
  height: 14px;
  width: 58%;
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
  width: 64px;
  border-radius: var(--aw-radius-pill);
}

.skeleton-pill-sm {
  width: 40px;
}

.skeleton-pill-time {
  width: 110px;
}

@keyframes memory-skeleton-pulse {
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
  max-width: 420px;
  line-height: 1.55;
}

.empty-desc {
  margin: 5px 0 0;
  font-size: 12px;
  color: var(--aw-ink-muted);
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

/* ── 记忆卡片列表 ── */
.memory-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.memory-card {
  position: relative;
  background: var(--aw-surface);
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  padding: 14px 16px 11px 19px;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard);
}

.memory-card::before {
  content: '';
  position: absolute;
  left: 0;
  top: 12px;
  bottom: 12px;
  width: 3px;
  border-radius: 0 3px 3px 0;
  background: var(--panel-violet);
  opacity: 0.55;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.memory-card.is-project::before {
  background: var(--panel-primary);
}

.memory-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.memory-card:hover::before {
  opacity: 0.95;
}

.memory-card.dismissed {
  border-style: dashed;
  background: var(--aw-surface-pearl);
}

.memory-card.dismissed::before {
  background: var(--panel-muted-light);
  opacity: 0.45;
}

.memory-card.dismissed .memory-content {
  color: var(--aw-ink-muted);
}

.memory-card.is-deleting {
  border-color: color-mix(in srgb, var(--panel-red) 40%, var(--aw-divider-soft));
}

.memory-content {
  font-size: 13.5px;
  color: var(--aw-ink);
  line-height: 1.65;
  white-space: pre-wrap;
  word-break: break-word;
}

.memory-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-top: 11px;
  padding-top: 9px;
  border-top: 1px solid var(--aw-divider-soft);
  flex-wrap: wrap;
}

.memory-meta-left {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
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

.scope-badge.scope-user {
  background: var(--panel-violet-soft);
  color: var(--panel-violet);
}

.scope-badge.scope-project {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.source-badge {
  background: var(--panel-hover);
  color: var(--panel-muted);
  font-weight: 400;
}

.dismissed-badge {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.origin-link {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 7px;
  border-radius: var(--aw-radius-pill);
  background: transparent;
  font-size: 11.5px;
  color: var(--aw-ink-muted-64);
  cursor: pointer;
  text-decoration: none;
  flex-shrink: 0;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.origin-link:hover {
  background: var(--aw-accent-bg);
  color: var(--aw-accent);
  text-decoration: none;
}

.memory-time {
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

.memory-actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 4px;
  opacity: 0.78;
  transition: opacity var(--aw-motion-fast) var(--aw-ease-standard);
}

.memory-card:hover .memory-actions,
.memory-card:focus-within .memory-actions,
.memory-card.is-deleting .memory-actions {
  opacity: 1;
}

@media (hover: none) {
  .memory-actions {
    opacity: 1;
  }
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  font-size: 12px;
  color: var(--aw-ink-muted);
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard);
}

.action-btn:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.action-btn-restore:hover {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.action-btn-danger:hover {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.action-btn-danger-solid {
  background: var(--panel-red);
  color: #ffffff;
  font-weight: 500;
}

.action-btn-danger-solid:hover {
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
  padding-top: 4px;
}

.pagination-summary {
  font-size: 12px;
  color: var(--aw-ink-muted);
  font-variant-numeric: tabular-nums;
}

.memory-pagination {
  justify-content: flex-end;
}

/* ── 弹窗内容 ── */
.edit-context-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 14px;
}

.scope-picker {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
  width: 100%;
}

.scope-option-card {
  display: flex;
  align-items: flex-start;
  justify-content: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  text-align: left;
  cursor: pointer;
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.scope-option-card:hover {
  border-color: var(--aw-hairline);
  background: var(--aw-surface);
}

.scope-option-card:active {
  transform: scale(0.99);
}

.scope-option-card.active {
  border-color: var(--aw-accent);
  background: var(--aw-primary-soft);
  box-shadow: 0 0 0 1px var(--aw-primary-line);
}

.scope-option-icon {
  width: 28px;
  height: 28px;
  border-radius: 7px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  margin-top: 1px;
}

.scope-option-icon.is-user {
  background: var(--panel-violet-soft);
  color: var(--panel-violet);
}

.scope-option-icon.is-project {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.scope-option-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.scope-option-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink);
  line-height: 1.3;
}

.scope-option-desc {
  font-size: 11.5px;
  color: var(--aw-ink-muted);
  line-height: 1.45;
}

.project-select {
  width: 100%;
}

.project-empty {
  font-size: 12px;
  color: var(--aw-ink-muted);
  margin-top: 5px;
}

.dialog-tip-banner {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 11px;
  margin-bottom: 14px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  border: 1px solid var(--aw-divider-soft);
  color: var(--aw-ink-muted);
  font-size: 12px;
  line-height: 1.5;
}

.dialog-footer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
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
  height: 32px;
  padding: 0 15px;
  border: none;
  border-radius: var(--aw-radius-sm);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard),
    opacity 0.15s;
}

.dialog-btn-cancel {
  background: transparent;
  color: var(--aw-ink-muted-64);
  border: 1px solid var(--aw-hairline);
}

.dialog-btn-cancel:hover {
  background: var(--panel-hover);
  color: var(--aw-ink);
}

.dialog-btn-confirm {
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.dialog-btn-confirm:hover:not(:disabled) {
  background: var(--aw-primary-focus);
}

.dialog-btn-confirm:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ── 响应式适配 ── */
@media (max-width: 640px) {
  .page-header {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
  }

  .header-actions {
    padding-top: 0;
  }

  .create-btn {
    width: 100%;
  }

  .memory-toolbar {
    align-items: flex-start;
  }

  .rule-paused-hint {
    display: none;
  }

  .memory-filters {
    flex-direction: column;
    align-items: stretch;
    gap: 10px;
  }

  .scope-tabs {
    width: 100%;
  }

  .scope-tab {
    flex: 1;
  }

  .filter-controls {
    width: 100%;
  }

  .memory-search {
    flex: 1;
    min-width: 0;
  }

  .memory-meta {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .memory-actions {
    margin-left: 0;
    justify-content: flex-end;
  }

  .scope-picker {
    grid-template-columns: 1fr;
  }

  .pagination-bar {
    flex-direction: column;
    align-items: center;
  }

  .dialog-shortcut-hint {
    display: none;
  }

  .dialog-footer-bar {
    justify-content: flex-end;
  }
}
</style>

<style>
.memory-dialog .el-dialog__header {
  padding-bottom: 12px;
}

.memory-dialog .el-dialog__title {
  font-size: 15px;
  font-weight: 600;
}

.memory-dialog .el-form-item__label {
  font-size: 12px;
  font-weight: 500;
  color: var(--aw-ink-muted);
  margin-bottom: 6px !important;
}
</style>
