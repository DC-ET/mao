<template>
  <div class="model-preferences-page">
    <header class="page-header">
      <div>
        <h1 class="page-title">模型设置</h1>
        <p class="page-desc">
          为每个 Agent 设置你个人的默认模型；通过飞书、钉钉、微信或定时任务触发时优先使用。
        </p>
      </div>
    </header>

    <el-alert
      v-if="!loading && !loadError && !preferences.enabled"
      type="warning"
      :closable="false"
      show-icon
      title="个人模型偏好已由管理员关闭，当前配置暂不生效。如需调整，请联系管理员。"
      class="readonly-tip"
    />

    <div v-if="loading" class="loading-state">加载中...</div>

    <div v-else-if="loadError" class="load-error">
      <el-empty description="模型偏好加载失败" :image-size="64">
        <el-button type="primary" plain @click="load">重试</el-button>
      </el-empty>
    </div>

    <el-empty v-else-if="agents.length === 0" description="暂无可配置的 Agent" :image-size="64" />

    <el-table v-else :data="agents" size="small" stripe class="preference-table">
      <el-table-column prop="agentName" label="Agent 名称" min-width="140" show-overflow-tooltip />

      <el-table-column label="个人默认模型" min-width="240">
        <template #default="{ row }">
          <div v-if="!row.agentAvailable" class="readonly-model">
            <el-tag v-if="row.modelId != null" :type="row.modelAvailable ? 'info' : 'warning'" size="small">
              {{ preferenceDisplayName(row) }}
            </el-tag>
            <span v-else class="text-muted">跟随后台默认</span>
          </div>
          <el-select
            v-else
            :model-value="row.modelId ?? FOLLOW_DEFAULT"
            :disabled="!preferences.enabled || isSaving(row.agentId)"
            :loading="isSaving(row.agentId)"
            class="model-select"
            @change="(value: number) => handleModelChange(row, value)"
          >
            <el-option :value="FOLLOW_DEFAULT" label="跟随后台默认" />
            <el-option
              v-if="row.modelId != null && !row.modelAvailable"
              :value="row.modelId"
              :label="preferenceDisplayName(row)"
              disabled
            />
            <el-option v-for="model in models" :key="model.id" :value="model.id" :label="model.name" />
          </el-select>
        </template>
      </el-table-column>

      <el-table-column label="后台默认" min-width="170" show-overflow-tooltip>
        <template #header>
          <el-tooltip
            content="未设置个人偏好时，飞书/钉钉/微信通道配置的模型优先于这里的 Agent 默认模型。"
            placement="top"
          >
            <span class="header-with-hint">后台默认</span>
          </el-tooltip>
        </template>
        <template #default="{ row }">
          <span v-if="row.agentDefaultModelName">{{ row.agentDefaultModelName }}</span>
          <span v-else class="text-muted">系统默认</span>
        </template>
      </el-table-column>

      <el-table-column label="状态" min-width="220">
        <template #default="{ row }">
          <div class="status-cell">
            <el-tag v-if="!row.agentAvailable" type="info" size="small">Agent 已停用/隐藏</el-tag>
            <el-tag v-else-if="row.modelId != null && !row.modelAvailable" type="warning" size="small">
              原模型已不可用
            </el-tag>
            <el-tag v-else-if="row.modelId != null" type="success" size="small">已设置个人偏好</el-tag>
            <span v-else class="text-muted">跟随后台默认</span>
            <el-button
              v-if="!row.agentAvailable && row.modelId != null"
              type="primary"
              link
              size="small"
              :disabled="!preferences.enabled || isSaving(row.agentId)"
              @click="handleModelChange(row, FOLLOW_DEFAULT)"
            >
              清除偏好
            </el-button>
          </div>
        </template>
      </el-table-column>
    </el-table>
  </div>
</template>

<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import {
  api,
  clearUserAgentModelPreference,
  getUserAgentModels,
  saveUserAgentModelPreference,
  type UserAgentModelItemVO,
  type UserAgentModelListVO,
} from '../../api'
import { invalidateAgentModelPreferenceCache } from '../../utils/agent-model-preference'

/** 「跟随后台默认」在下拉里的哨兵值（真实模型 id 均为正整数）。 */
const FOLLOW_DEFAULT = 0

interface ModelOption {
  id: number
  name: string
}

const loading = ref(true)
const loadError = ref(false)
const agents = ref<UserAgentModelItemVO[]>([])
const models = ref<ModelOption[]>([])
const preferences = reactive<UserAgentModelListVO>({ enabled: false, agents: [] })
const savingAgentIds = ref<Set<number>>(new Set())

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
    // 候选模型失败不阻断偏好列表：仍可查看/清除已有配置（拦截器已提示候选加载失败）
    const [data, modelResp] = await Promise.all([
      getUserAgentModels(),
      api.get('/models/active', { params: { scope: 'client' } }).catch(() => null),
    ])
    preferences.enabled = data?.enabled === true
    preferences.agents = data?.agents || []
    agents.value = preferences.agents
    const rows = (modelResp?.data || []) as Array<{ id?: number; name?: string }>
    models.value = rows
      .filter(model => typeof model.id === 'number' && !!model.name)
      .map(model => ({ id: model.id as number, name: model.name as string }))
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
  if (!preferences.enabled || isSaving(row.agentId)) return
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

onMounted(() => {
  void load()
})
</script>

<style scoped>
.model-preferences-page {
  width: min(920px, 100%);
}

.page-header {
  padding-bottom: 24px;
  border-bottom: 1px solid var(--aw-divider-soft);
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
  color: var(--aw-ink-muted-48);
  font-size: 13px;
  line-height: 1.5;
}

.readonly-tip {
  margin-top: 20px;
}

.loading-state {
  padding: 48px 0;
  color: var(--aw-ink-muted-48);
  font-size: 13px;
}

.load-error {
  padding: 40px 0 56px;
}

.preference-table {
  margin-top: 20px;
}

.model-select {
  width: 100%;
  max-width: 300px;
}

.readonly-model {
  display: flex;
  align-items: center;
  gap: 6px;
}

.status-cell {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.header-with-hint {
  text-decoration: underline dotted;
  text-underline-offset: 3px;
}

.text-muted {
  color: var(--aw-ink-muted-48);
}
</style>
