<template>
  <div class="user-agent-models">
    <el-alert
      v-if="!loading && !loadError && !enabled"
      type="warning"
      :closable="false"
      show-icon
      title="个人模型偏好功能已关闭：用户配置保留但不生效，管理员也不可修改。"
      class="readonly-tip"
    />

    <p class="tab-desc">
      未设置个人偏好时，飞书/钉钉/微信通道配置的模型优先于这里的 Agent 默认模型。
    </p>

    <div v-if="loading" class="loading-state">加载中...</div>

    <el-empty v-else-if="loadError" description="模型偏好加载失败" :image-size="48">
      <el-button type="primary" plain @click="load">重试</el-button>
    </el-empty>

    <el-empty v-else-if="agents.length === 0" description="暂无可配置的 Agent" :image-size="48" />

    <el-table v-else :data="agents" size="small" stripe>
      <el-table-column prop="agentName" label="Agent" min-width="140" show-overflow-tooltip />

      <el-table-column label="个人默认模型" min-width="230">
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
            :disabled="!enabled || !canWrite || isSaving(row.agentId)"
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

      <el-table-column label="Agent 默认模型" min-width="170" show-overflow-tooltip>
        <template #default="{ row }">
          <span v-if="row.agentDefaultModelName">{{ row.agentDefaultModelName }}</span>
          <span v-else class="text-muted">系统默认</span>
        </template>
      </el-table-column>

      <el-table-column label="状态 / 操作" min-width="220">
        <template #default="{ row }">
          <div class="status-cell">
            <el-tag v-if="!row.agentAvailable" type="info" size="small">Agent 已停用/隐藏</el-tag>
            <el-tag v-else-if="row.modelId != null && !row.modelAvailable" type="warning" size="small">
              原模型已不可用
            </el-tag>
            <el-tag v-else-if="row.modelId != null" type="success" size="small">已设置个人偏好</el-tag>
            <span v-else class="text-muted">跟随后台默认</span>
            <el-button
              v-if="row.modelId != null"
              type="danger"
              link
              size="small"
              :disabled="!enabled || !canWrite || isSaving(row.agentId)"
              @click="handleClear(row)"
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
import { computed, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useAuthStore } from '../../../stores/auth'
import { apiDelete, apiGet, apiPut } from '../../../api'
import type { UserAgentModelItemVO, UserAgentModelListVO } from '@mao/contracts'

/** 「跟随后台默认」在下拉里的哨兵值（真实模型 id 均为正整数）。 */
const FOLLOW_DEFAULT = 0

interface ModelOption {
  id: number
  name: string
}

const props = defineProps<{
  userId: number
}>()

const authStore = useAuthStore()
const canWrite = computed(() => authStore.hasPermission('user:write'))

const loading = ref(true)
const loadError = ref(false)
const enabled = ref(false)
const agents = ref<UserAgentModelItemVO[]>([])
const models = ref<ModelOption[]>([])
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
    // 候选模型失败不阻断已保存偏好的查看/清除（拦截器已提示候选加载失败）
    const [data, modelResp] = await Promise.all([
      apiGet<UserAgentModelListVO>(`/users/${props.userId}/agent-models`),
      apiGet<Array<{ id?: number; name?: string }>>('/models/active', { params: { scope: 'client' } }).catch(() => []),
    ])
    enabled.value = data?.enabled === true
    agents.value = data?.agents || []
    models.value = (modelResp || [])
      .filter(model => typeof model.id === 'number' && !!model.name)
      .map(model => ({ id: model.id as number, name: model.name as string }))
  } catch {
    loadError.value = true
  } finally {
    loading.value = false
  }
}

/** 保存：value 为 FOLLOW_DEFAULT 时改为清除（与桌面端语义一致）。 */
async function handleModelChange(row: UserAgentModelItemVO, value: number): Promise<void> {
  if (!enabled.value || !canWrite.value || isSaving(row.agentId)) return
  if (value === FOLLOW_DEFAULT) {
    if (row.modelId == null) return
    await clearPreference(row, false)
    return
  }
  if (value === row.modelId) return
  setSaving(row.agentId, true)
  try {
    await apiPut(`/users/${props.userId}/agent-models/${row.agentId}`, { modelId: value })
    const model = models.value.find(item => item.id === value)
    row.modelId = value
    row.modelName = model?.name ?? null
    row.modelAvailable = true
    ElMessage.success('已保存个人默认模型')
  } catch {
    // 拦截器已提示失败
  } finally {
    setSaving(row.agentId, false)
  }
}

async function handleClear(row: UserAgentModelItemVO): Promise<void> {
  await clearPreference(row, true)
}

async function clearPreference(row: UserAgentModelItemVO, confirm: boolean): Promise<void> {
  if (!enabled.value || !canWrite.value || isSaving(row.agentId)) return
  if (confirm) {
    try {
      await ElMessageBox.confirm(
        `确定清除该用户在 Agent「${row.agentName}」下的个人默认模型吗？清除后将回落到后台默认。`,
        '清除模型偏好',
        { confirmButtonText: '确认清除', cancelButtonText: '取消', type: 'warning' },
      )
    } catch {
      return
    }
  }
  setSaving(row.agentId, true)
  try {
    await apiDelete(`/users/${props.userId}/agent-models/${row.agentId}`)
    row.modelId = null
    row.modelName = null
    row.modelAvailable = true
    ElMessage.success('已清除个人模型偏好')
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
.user-agent-models {
  padding-top: 4px;
}

.readonly-tip {
  margin-bottom: 12px;
}

.tab-desc {
  margin: 0 0 12px;
  color: var(--mao-muted);
  font-size: 12px;
  line-height: 1.5;
}

.loading-state {
  padding: 32px 0;
  color: var(--mao-muted);
  font-size: 13px;
  text-align: center;
}

.model-select {
  width: 100%;
  max-width: 280px;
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

.text-muted {
  color: var(--mao-muted);
}
</style>
