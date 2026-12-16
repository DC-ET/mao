<template>
  <div class="model-preferences-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">模型设置</h1>
        <p class="page-desc">
          为每个 Agent 指定个人默认模型；新建任务或通过飞书、钉钉、微信与定时任务触发时优先使用。
        </p>
      </div>
      <div v-if="!loading && !loadError && preferences.enabled && resettableCount > 0" class="header-actions">
        <el-popconfirm
          :title="`将清除全部 ${resettableCount} 个个人默认模型，恢复为跟随后台默认？`"
          confirm-button-text="恢复默认"
          cancel-button-text="取消"
          width="260"
          @confirm="handleResetAll"
        >
          <template #reference>
            <button
              type="button"
              class="reset-all-btn"
              :disabled="resettingAll"
            >
              <el-icon :size="13"><RefreshLeft /></el-icon>
              <span>{{ resettingAll ? '恢复中…' : '全部恢复默认' }}</span>
            </button>
          </template>
        </el-popconfirm>
      </div>
    </header>

    <!-- 全局只读提示（管理员关闭开关） -->
    <div v-if="!loading && !loadError && !preferences.enabled" class="notice-banner is-warning" role="status">
      <el-icon class="notice-icon" :size="15"><Lock /></el-icon>
      <div class="notice-body">
        <span class="notice-title">个人模型偏好已关闭</span>
        <span class="notice-text">当前由管理员设为只读，以下配置暂不生效。如需调整，请联系管理员。</span>
      </div>
    </div>

    <!-- 存在失效模型时的轻量提醒 -->
    <div
      v-else-if="!loading && !loadError && unavailableModelCount > 0"
      class="notice-banner is-attention"
      role="status"
    >
      <el-icon class="notice-icon" :size="15"><WarningFilled /></el-icon>
      <div class="notice-body">
        <span class="notice-text">
          有 <strong>{{ unavailableModelCount }}</strong> 个 Agent 原本设置的模型已不可用，请重新选择或恢复跟随后台默认。
        </span>
      </div>
    </div>

    <!-- 骨架加载态 -->
    <div v-if="loading" class="skeleton-list" aria-busy="true" aria-label="正在加载模型设置">
      <div v-for="n in 3" :key="n" class="skeleton-card">
        <div class="skeleton-left">
          <div class="skeleton-avatar" />
          <div class="skeleton-lines">
            <div class="skeleton-line skeleton-line-title" />
            <div class="skeleton-line skeleton-line-sub" />
          </div>
        </div>
        <div class="skeleton-control" />
      </div>
    </div>

    <!-- 加载失败态 -->
    <div v-else-if="loadError" class="state-card">
      <el-empty description="模型偏好加载失败，请检查网络后重试" :image-size="60">
        <el-button type="primary" plain @click="load">重试</el-button>
      </el-empty>
    </div>

    <!-- 空态 -->
    <div v-else-if="agents.length === 0" class="state-card">
      <el-empty description="暂无可配置的 Agent" :image-size="60" />
    </div>

    <template v-else>
      <!-- 摘要筛选栏 -->
      <div class="toolbar-row">
        <div class="filter-tabs" role="tablist" aria-label="按配置状态筛选">
          <button
            v-for="tab in filterTabs"
            :key="tab.value"
            type="button"
            role="tab"
            class="filter-tab"
            :class="{ active: activeFilter === tab.value, 'is-attention': tab.value === 'attention' }"
            :aria-selected="activeFilter === tab.value"
            @click="activeFilter = tab.value"
          >
            <span>{{ tab.label }}</span>
            <span class="filter-count">{{ tab.count }}</span>
          </button>
        </div>

        <el-input
          v-if="agents.length > 4"
          v-model="keyword"
          size="small"
          clearable
          placeholder="搜索 Agent"
          :prefix-icon="Search"
          class="agent-search"
        />
      </div>

      <!-- 筛选后无结果 -->
      <div v-if="filteredAgents.length === 0" class="filter-empty">
        <span>没有符合条件的 Agent</span>
        <button type="button" class="inline-link-btn" @click="resetFilters">查看全部</button>
      </div>

      <!-- Agent 偏好卡片列表 -->
      <div v-else class="agent-list">
        <article
          v-for="row in filteredAgents"
          :key="row.agentId"
          class="agent-card"
          :class="{
            'is-customized': isCustomized(row),
            'is-warning': isModelUnavailable(row),
            'is-unavailable': !row.agentAvailable,
          }"
        >
          <div class="agent-identity">
            <AgentAvatar
              :name="row.agentName"
              :avatar-url="agentMeta(row.agentId)?.avatarUrl ?? null"
              :size="36"
              class="agent-card-avatar"
              :class="{ muted: !row.agentAvailable }"
            />
            <div class="agent-info">
              <div class="agent-name-row">
                <span class="agent-name" :title="row.agentName">{{ row.agentName }}</span>
                <span v-if="!row.agentAvailable" class="status-pill pill-muted">
                  已停用 / 隐藏
                </span>
                <span v-else-if="isModelUnavailable(row)" class="status-pill pill-warning">
                  原模型不可用
                </span>
                <span v-else-if="isCustomized(row)" class="status-pill pill-custom">
                  <span class="status-dot" aria-hidden="true" />
                  已自定义
                </span>
              </div>
              <div class="agent-meta-row">
                <span class="meta-fallback" :title="`后台默认：${fallbackModelLabel(row)}`">
                  后台默认：<strong class="meta-fallback-name">{{ fallbackModelLabel(row) }}</strong>
                </span>
                <template v-if="agentMeta(row.agentId)?.description">
                  <span class="meta-sep" aria-hidden="true">·</span>
                  <span class="meta-desc" :title="agentMeta(row.agentId)?.description">
                    {{ agentMeta(row.agentId)?.description }}
                  </span>
                </template>
              </div>
            </div>
          </div>

          <div class="agent-control">
            <!-- 停用 / 隐藏 Agent：只读展示 + 可清除遗留偏好 -->
            <template v-if="!row.agentAvailable">
              <div class="readonly-control">
                <span
                  v-if="row.modelId != null"
                  class="readonly-model-chip"
                  :class="{ 'is-warning': !row.modelAvailable }"
                  :title="preferenceDisplayName(row)"
                >
                  {{ preferenceDisplayName(row) }}
                </span>
                <span v-else class="readonly-default-text">跟随后台默认</span>
                <button
                  v-if="row.modelId != null"
                  type="button"
                  class="clear-pref-btn"
                  :disabled="!preferences.enabled || isSaving(row.agentId) || resettingAll"
                  @click="handleModelChange(row, FOLLOW_DEFAULT)"
                >
                  {{ isSaving(row.agentId) ? '清除中…' : '清除偏好' }}
                </button>
              </div>
            </template>

            <!-- 可用 Agent：快捷恢复默认按钮 + 模型选择器 -->
            <template v-else>
              <el-tooltip
                v-if="row.modelId != null && preferences.enabled"
                content="恢复跟随后台默认"
                placement="top"
                :show-after="250"
              >
                <button
                  type="button"
                  class="reset-icon-btn"
                  aria-label="恢复跟随后台默认"
                  title="恢复跟随后台默认"
                  :disabled="isSaving(row.agentId) || resettingAll"
                  @click="handleModelChange(row, FOLLOW_DEFAULT)"
                >
                  <el-icon :size="14"><RefreshLeft /></el-icon>
                </button>
              </el-tooltip>

              <el-select
                :model-value="row.modelId ?? FOLLOW_DEFAULT"
                :disabled="!preferences.enabled || isSaving(row.agentId) || resettingAll"
                :loading="isSaving(row.agentId)"
                :aria-label="`为 ${row.agentName} 选择个人默认模型`"
                filterable
                popper-class="model-pref-select-popper"
                class="model-select"
                :class="{
                  'is-customized': isCustomized(row),
                  'is-default': row.modelId == null,
                  'is-warning': isModelUnavailable(row),
                }"
                @change="(value: number) => handleModelChange(row, value)"
              >
                <el-option
                  :value="FOLLOW_DEFAULT"
                  label="跟随后台默认"
                  class="model-opt-follow"
                >
                  <div class="option-row">
                    <span class="option-name">跟随后台默认</span>
                    <span class="option-sub">{{ fallbackModelLabel(row) }}</span>
                  </div>
                </el-option>

                <el-option
                  v-if="row.modelId != null && !row.modelAvailable"
                  :value="row.modelId"
                  :label="preferenceDisplayName(row)"
                  disabled
                >
                  <div class="option-row">
                    <span class="option-name">{{ preferenceDisplayName(row) }}</span>
                    <span class="option-badge badge-warn">不可用</span>
                  </div>
                </el-option>

                <el-option
                  v-for="model in models"
                  :key="model.id"
                  :value="model.id"
                  :label="model.name"
                >
                  <div class="option-row">
                    <span class="option-main">
                      <span class="option-name">{{ model.name }}</span>
                      <span
                        v-if="model.provider && !model.name.toLowerCase().includes(model.provider.toLowerCase())"
                        class="option-provider"
                      >
                        {{ model.provider }}
                      </span>
                    </span>
                    <span class="option-badges">
                      <span v-if="model.supportsVision" class="option-badge badge-vision">视觉</span>
                      <span v-if="model.isDefault" class="option-badge badge-default">系统默认</span>
                    </span>
                  </div>
                </el-option>
              </el-select>
            </template>
          </div>
        </article>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue'
import { Lock, RefreshLeft, Search, WarningFilled } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import {
  api,
  clearUserAgentModelPreference,
  getUserAgentModels,
  saveUserAgentModelPreference,
  type UserAgentModelItemVO,
  type UserAgentModelListVO,
} from '../../api'
import AgentAvatar from '../../components/agent/AgentAvatar.vue'
import { useAgentStore } from '../../stores/agent'
import { invalidateAgentModelPreferenceCache } from '../../utils/agent-model-preference'

/** 「跟随后台默认」在下拉里的哨兵值（真实模型 id 均为正整数）。 */
const FOLLOW_DEFAULT = 0

type FilterType = 'all' | 'custom' | 'default' | 'attention'

interface ModelOption {
  id: number
  name: string
  provider?: string
  supportsVision?: boolean
  isDefault?: boolean
}

const agentStore = useAgentStore()

const loading = ref(true)
const loadError = ref(false)
const resettingAll = ref(false)
const agents = ref<UserAgentModelItemVO[]>([])
const models = ref<ModelOption[]>([])
const preferences = reactive<UserAgentModelListVO>({ enabled: false, agents: [] })
const savingAgentIds = ref<Set<number>>(new Set())

const activeFilter = ref<FilterType>('all')
const keyword = ref('')

const systemDefaultModelName = computed(() => models.value.find(m => m.isDefault)?.name ?? null)

function isCustomized(row: UserAgentModelItemVO): boolean {
  return row.agentAvailable && row.modelId != null && row.modelAvailable
}

function isModelUnavailable(row: UserAgentModelItemVO): boolean {
  return row.agentAvailable && row.modelId != null && !row.modelAvailable
}

function needsAttention(row: UserAgentModelItemVO): boolean {
  return !row.agentAvailable || isModelUnavailable(row)
}

const customizedCount = computed(() => agents.value.filter(isCustomized).length)
const followingDefaultCount = computed(() =>
  agents.value.filter(row => row.agentAvailable && row.modelId == null).length,
)
const unavailableModelCount = computed(() => agents.value.filter(isModelUnavailable).length)
const attentionCount = computed(() => agents.value.filter(needsAttention).length)
const resettableCount = computed(() => agents.value.filter(row => row.modelId != null).length)

const filterTabs = computed<Array<{ value: FilterType; label: string; count: number }>>(() => {
  const tabs: Array<{ value: FilterType; label: string; count: number }> = [
    { value: 'all', label: '全部', count: agents.value.length },
    { value: 'custom', label: '已自定义', count: customizedCount.value },
    { value: 'default', label: '跟随默认', count: followingDefaultCount.value },
  ]
  if (attentionCount.value > 0) {
    tabs.push({ value: 'attention', label: '需关注', count: attentionCount.value })
  }
  return tabs
})

const filteredAgents = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  return agents.value.filter(row => {
    if (activeFilter.value === 'custom' && !isCustomized(row)) return false
    if (activeFilter.value === 'default' && !(row.agentAvailable && row.modelId == null)) return false
    if (activeFilter.value === 'attention' && !needsAttention(row)) return false
    if (!q) return true
    const desc = agentMeta(row.agentId)?.description?.toLowerCase() ?? ''
    const modelName = (row.modelName ?? '').toLowerCase()
    const defaultName = (row.agentDefaultModelName ?? '').toLowerCase()
    return (
      row.agentName.toLowerCase().includes(q)
      || desc.includes(q)
      || modelName.includes(q)
      || defaultName.includes(q)
    )
  })
})

function resetFilters(): void {
  activeFilter.value = 'all'
  keyword.value = ''
}

function agentMeta(agentId: number) {
  return agentStore.getAgentById(String(agentId))
}

function fallbackModelLabel(row: UserAgentModelItemVO): string {
  if (row.agentDefaultModelName) return row.agentDefaultModelName
  if (systemDefaultModelName.value) return `系统默认（${systemDefaultModelName.value}）`
  return '系统默认'
}

function isSaving(agentId: number): boolean {
  return savingAgentIds.value.has(agentId)
}

function setSaving(agentId: number, saving: boolean): void {
  const next = new Set(savingAgentIds.value)
  if (saving) next.add(agentId)
  else next.delete(agentId)
  savingAgentIds.value = next
}

function preferenceDisplayName(row: UserAgentModelItemVO): string {
  if (row.modelName) return row.modelName
  return row.modelId != null ? `原模型已不可用（#${row.modelId}）` : '跟随后台默认'
}

async function load(): Promise<void> {
  loading.value = true
  loadError.value = false
  try {
    // 候选模型与 Agent 元信息失败均不阻断偏好列表：仍可查看/清除已有配置
    const [data, modelResp] = await Promise.all([
      getUserAgentModels(),
      api.get('/models/active', { params: { scope: 'client' } }).catch(() => null),
      agentStore.agents.length === 0 ? agentStore.fetchAgents().catch(() => undefined) : Promise.resolve(),
    ])
    preferences.enabled = data?.enabled === true
    preferences.agents = data?.agents || []
    agents.value = preferences.agents
    const rows = (modelResp?.data || []) as Array<{
      id?: number
      name?: string
      provider?: string
      supportsVision?: boolean
      isDefault?: boolean
    }>
    models.value = rows
      .filter(model => typeof model.id === 'number' && !!model.name)
      .map(model => ({
        id: model.id as number,
        name: model.name as string,
        provider: model.provider || undefined,
        supportsVision: model.supportsVision === true,
        isDefault: model.isDefault === true,
      }))
    // 若当前停留在「需关注」且已无异常项，自动回落到「全部」
    if (activeFilter.value === 'attention' && attentionCount.value === 0) {
      activeFilter.value = 'all'
    }
  } catch {
    loadError.value = true
  } finally {
    loading.value = false
  }
}

/**
 * 保存或清除个人偏好。value=FOLLOW_DEFAULT 走 DELETE；其余走 PUT。
 * 成功后才更新行数据，失败保持原值（不制造与服务端不一致的乐观状态）。
 */
async function handleModelChange(row: UserAgentModelItemVO, value: number): Promise<void> {
  if (!preferences.enabled || isSaving(row.agentId) || resettingAll.value) return
  if (value === FOLLOW_DEFAULT) {
    if (row.modelId == null) return
  } else if (value === row.modelId) {
    return
  }
  setSaving(row.agentId, true)
  try {
    if (value === FOLLOW_DEFAULT) {
      await clearUserAgentModelPreference(row.agentId)
      row.modelId = null
      row.modelName = null
      row.modelAvailable = true
      ElMessage.success('已恢复跟随后台默认')
    } else {
      await saveUserAgentModelPreference(row.agentId, value)
      const model = models.value.find(item => item.id === value)
      row.modelId = value
      row.modelName = model?.name ?? null
      row.modelAvailable = true
      ElMessage.success('已保存个人默认模型')
    }
    // 下一次新建任务必须拿到新偏好（缓存按用户维度，直接整体失效）
    invalidateAgentModelPreferenceCache()
  } catch {
    // 拦截器已提示失败
  } finally {
    setSaving(row.agentId, false)
  }
}

/** 一键恢复全部个人偏好为跟随后台默认（仅更新实际清除成功的行）。 */
async function handleResetAll(): Promise<void> {
  if (!preferences.enabled || resettingAll.value) return
  const targets = agents.value.filter(row => row.modelId != null && !isSaving(row.agentId))
  if (targets.length === 0) return

  resettingAll.value = true
  let succeeded = 0
  let failed = 0
  try {
    const results = await Promise.allSettled(
      targets.map(async row => {
        await clearUserAgentModelPreference(row.agentId)
        row.modelId = null
        row.modelName = null
        row.modelAvailable = true
      }),
    )
    for (const res of results) {
      if (res.status === 'fulfilled') succeeded += 1
      else failed += 1
    }
    if (succeeded > 0) {
      invalidateAgentModelPreferenceCache()
    }
    if (failed === 0 && succeeded > 0) {
      ElMessage.success(`已将全部 ${succeeded} 个 Agent 恢复为跟随后台默认`)
    } else if (succeeded > 0 && failed > 0) {
      ElMessage.warning(`已恢复 ${succeeded} 个，${failed} 个恢复失败`)
    }
  } finally {
    resettingAll.value = false
  }
}

onMounted(() => {
  void load()
})
</script>

<style scoped>
.model-preferences-page {
  width: min(760px, 100%);
  padding-bottom: 32px;
}

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  padding-bottom: 20px;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.header-copy {
  min-width: 0;
}

.page-title {
  margin: 0 0 8px;
  color: var(--aw-ink);
  font-size: 20px;
  font-weight: 600;
  letter-spacing: var(--aw-tracking);
}

.page-desc {
  margin: 0;
  color: var(--aw-ink-muted);
  font-size: 13px;
  line-height: 1.55;
}

.header-actions {
  flex-shrink: 0;
  padding-top: 2px;
}

.reset-all-btn {
  gap: 5px;
  height: 28px;
  padding: 0 11px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-surface);
  color: var(--aw-ink-muted-80);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard);
}

.reset-all-btn:hover:not(:disabled) {
  color: var(--aw-ink);
  border-color: var(--aw-border);
  background: var(--aw-surface-hover);
}

.reset-all-btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

/* ── 顶部语义通知条 ── */
.notice-banner {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  margin-top: 16px;
  padding: 11px 14px;
  border-radius: var(--aw-radius-md);
  border: 1px solid color-mix(in srgb, var(--aw-warning) 24%, var(--aw-divider-soft));
  background: color-mix(in srgb, var(--panel-amber-soft) 52%, var(--aw-surface));
  color: var(--panel-ink);
  font-size: 12.5px;
  line-height: 1.55;
}

.notice-icon {
  flex-shrink: 0;
  margin-top: 2px;
  color: var(--panel-amber);
}

.notice-body {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px 8px;
  min-width: 0;
}

.notice-title {
  font-weight: 600;
  color: var(--aw-ink);
}

.notice-text {
  color: var(--panel-ink-2);
}

/* ── 骨架加载态 ── */
.skeleton-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 20px;
}

.skeleton-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
}

.skeleton-left {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}

.skeleton-avatar,
.skeleton-line,
.skeleton-control {
  background: var(--aw-surface-hover);
  animation: pref-skeleton-pulse 1.5s ease-in-out infinite;
}

.skeleton-avatar {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  flex-shrink: 0;
}

.skeleton-lines {
  display: flex;
  flex-direction: column;
  gap: 7px;
  flex: 1;
  min-width: 0;
}

.skeleton-line {
  height: 12px;
  border-radius: 6px;
}

.skeleton-line-title {
  width: 120px;
  height: 14px;
}

.skeleton-line-sub {
  width: 210px;
  max-width: 80%;
}

.skeleton-control {
  width: 240px;
  height: 32px;
  border-radius: var(--aw-radius-sm);
  flex-shrink: 0;
}

@keyframes pref-skeleton-pulse {
  0%, 100% {
    opacity: 0.95;
  }
  50% {
    opacity: 0.45;
  }
}

@media (prefers-reduced-motion: reduce) {
  .skeleton-avatar,
  .skeleton-line,
  .skeleton-control {
    animation: none;
  }
}

/* ── 异常/空状态卡 ── */
.state-card {
  margin-top: 20px;
  padding: 28px 16px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
}

/* ── 筛选工具栏 ── */
.toolbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 18px;
  margin-bottom: 12px;
  flex-wrap: wrap;
}

.filter-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}

.filter-tab {
  gap: 6px;
  height: 28px;
  padding: 0 11px;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 13px;
  font-weight: 400;
  cursor: pointer;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard);
}

.filter-tab:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
}

.filter-tab.active {
  color: var(--aw-accent);
  background: var(--aw-accent-bg);
  font-weight: 500;
}

.filter-tab.is-attention:not(.active) {
  color: var(--panel-amber);
}

.filter-tab.is-attention.active {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.filter-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--aw-ink-muted-64);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  line-height: 1;
}

.filter-tab.active .filter-count {
  background: var(--aw-primary-lighter);
  color: var(--aw-accent);
}

.filter-tab.is-attention .filter-count {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.agent-search {
  width: 210px;
}

.filter-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 40px 16px;
  border: 1px dashed var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  color: var(--aw-ink-muted);
  font-size: 13px;
}

.inline-link-btn {
  border: none;
  background: transparent;
  padding: 0;
  color: var(--aw-accent);
  font-size: 13px;
  cursor: pointer;
}

.inline-link-btn:hover {
  text-decoration: underline;
}

/* ── Agent 偏好卡片列表 ── */
.agent-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.agent-card {
  position: relative;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-md);
  background: var(--aw-surface);
  transition: border-color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard);
}

.agent-card:hover {
  border-color: var(--aw-hairline);
  box-shadow: var(--aw-shadow-card);
}

.agent-card.is-customized {
  border-color: var(--aw-primary-line);
  background: linear-gradient(90deg, var(--aw-primary-soft) 0%, var(--aw-surface) 44%);
}

.agent-card.is-customized:hover {
  border-color: color-mix(in srgb, var(--aw-primary) 34%, var(--aw-divider-soft));
}

.agent-card.is-warning {
  border-color: color-mix(in srgb, var(--aw-warning) 32%, var(--aw-divider-soft));
  background: color-mix(in srgb, var(--panel-amber-soft) 22%, var(--aw-surface));
}

.agent-card.is-unavailable {
  border-style: dashed;
  background: var(--aw-surface-pearl);
  opacity: 0.85;
}

.agent-card.is-unavailable:hover {
  box-shadow: none;
}

.agent-identity {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
  flex: 1;
}

.agent-card-avatar.muted {
  filter: grayscale(0.85);
  opacity: 0.72;
}

.agent-info {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.agent-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
}

.agent-name {
  color: var(--aw-ink);
  font-size: 14px;
  font-weight: 600;
  line-height: 1.35;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 100%;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--aw-radius-pill);
  font-size: 11px;
  font-weight: 500;
  line-height: 1.4;
  flex-shrink: 0;
}

.status-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: var(--aw-accent);
}

.pill-custom {
  background: var(--aw-accent-bg);
  color: var(--aw-accent);
}

.pill-warning {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.pill-muted {
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted);
}

.agent-meta-row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--aw-ink-muted);
}

.meta-fallback {
  flex: 0 0 auto;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.meta-fallback-name {
  font-weight: 500;
  color: var(--aw-ink-muted-64);
}

.meta-sep {
  color: var(--aw-ink-muted-40);
  flex-shrink: 0;
}

.meta-desc {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aw-ink-muted-48);
}

/* ── 右侧选择器与快捷操作 ── */
.agent-control {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-shrink: 0;
}

.reset-icon-btn {
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: color var(--aw-motion-fast) var(--aw-ease-standard),
    background var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard);
}

.reset-icon-btn:hover:not(:disabled) {
  color: var(--aw-ink);
  background: var(--aw-surface-hover);
  border-color: var(--aw-divider-soft);
}

.reset-icon-btn:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.reset-icon-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.model-select {
  width: 248px;
}

.model-select.is-default :deep(.el-select__selected-item) {
  color: var(--aw-ink-muted-64);
}

.model-select.is-customized :deep(.el-select__wrapper) {
  box-shadow: 0 0 0 1px var(--aw-primary-line) inset;
}

.model-select.is-customized :deep(.el-select__selected-item) {
  color: var(--aw-ink);
  font-weight: 500;
}

.model-select.is-warning :deep(.el-select__wrapper) {
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--aw-warning) 50%, var(--aw-hairline)) inset;
}

.readonly-control {
  display: flex;
  align-items: center;
  gap: 10px;
}

.readonly-model-chip {
  display: inline-flex;
  align-items: center;
  max-width: 200px;
  padding: 4px 10px;
  border-radius: var(--aw-radius-xs);
  border: 1px solid var(--aw-divider-soft);
  background: var(--aw-surface);
  color: var(--aw-ink-muted-80);
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.readonly-model-chip.is-warning {
  border-color: color-mix(in srgb, var(--aw-warning) 35%, var(--aw-divider-soft));
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.readonly-default-text {
  color: var(--aw-ink-muted-48);
  font-size: 12.5px;
}

.clear-pref-btn {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-surface);
  color: var(--aw-accent);
  font-size: var(--aw-text-fine);
  font-weight: 500;
  cursor: pointer;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    border-color var(--aw-motion-fast) var(--aw-ease-standard);
}

.clear-pref-btn:hover:not(:disabled) {
  background: var(--aw-primary-soft);
  border-color: var(--aw-primary-line);
}

.clear-pref-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* ── 窄屏 / 移动端适配 ── */
@media (max-width: 640px) {
  .page-header {
    flex-direction: column;
    gap: 12px;
  }

  .toolbar-row {
    align-items: stretch;
  }

  .agent-search {
    width: 100%;
  }

  .agent-card {
    flex-direction: column;
    align-items: stretch;
    gap: 12px;
  }

  .agent-meta-row {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }

  .meta-fallback {
    max-width: 100%;
  }

  .meta-sep {
    display: none;
  }

  .meta-desc {
    max-width: 100%;
  }

  .agent-control {
    justify-content: flex-start;
  }

  .reset-icon-btn {
    order: 2;
    border-color: var(--aw-divider-soft);
    background: var(--aw-surface-pearl);
  }

  .model-select {
    flex: 1;
    width: auto;
    min-width: 0;
  }

  .skeleton-card {
    flex-direction: column;
    align-items: stretch;
  }

  .skeleton-control {
    width: 100%;
  }
}
</style>

<style>
/* 下拉面板挂在 body 上，独立非 scoped 样式仅作用于本页 popper-class */
.model-pref-select-popper.el-popper {
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-menu);
  max-width: min(340px, calc(100vw - 32px));
}

.model-pref-select-popper .el-select-dropdown__list {
  padding: 5px;
}

.model-pref-select-popper .el-select-dropdown__item {
  height: auto;
  min-height: 34px;
  line-height: 1.4;
  padding: 6px 10px;
  border-radius: var(--aw-radius-xs);
}

.model-pref-select-popper .model-opt-follow {
  border-bottom: 1px solid var(--aw-divider-soft);
  margin-bottom: 4px;
  padding-bottom: 8px;
}

.model-pref-select-popper .option-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  width: 100%;
  min-width: 0;
}

.model-pref-select-popper .option-main {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.model-pref-select-popper .option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aw-body);
  font-size: 13px;
}

.model-pref-select-popper .option-provider {
  flex-shrink: 0;
  color: var(--aw-ink-muted-48);
  font-size: 11px;
}

.model-pref-select-popper .option-sub {
  flex-shrink: 0;
  max-width: 130px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aw-ink-muted-48);
  font-size: 11.5px;
}

.model-pref-select-popper .option-badges {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.model-pref-select-popper .option-badge {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  font-size: 10.5px;
  line-height: 1.5;
  font-weight: 500;
}

.model-pref-select-popper .badge-vision {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.model-pref-select-popper .badge-default {
  background: var(--aw-surface-hover);
  color: var(--aw-ink-muted-64);
}

.model-pref-select-popper .badge-warn {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}
</style>
