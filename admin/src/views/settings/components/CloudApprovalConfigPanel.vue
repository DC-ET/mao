<template>
  <section id="setting-group-cloud-approval" class="setting-section">
    <el-card class="group-card" shadow="never">
      <template #header>
        <div class="group-header">
          <span class="group-title">云端智能审批</span>
          <div class="header-actions">
            <el-button size="small" :loading="testing" :disabled="disabled || !canTest" @click="runTest">规则测试</el-button>
            <el-button type="primary" size="small" :loading="saving" :disabled="disabled" @click="save">保存</el-button>
          </div>
        </div>
      </template>
      <el-alert type="info" :closable="false" show-icon class="config-tip"
        title="对云端任务的必审工具调用在执行前评分，达到阈值即拒绝本次调用。关闭全局不会关闭「强制开启」的用户；故障期间按可用性策略放行，原有限制不变。"
        description="决策模型仅选择「模型管理 → 决策模型」；评分数据（工具名与参数，可能含口令）会发送到该模型端点，请选择可信端点。" />
      <el-form label-width="150px" label-position="left" class="group-form" :disabled="disabled">
        <el-form-item label="启用云端审批">
          <el-switch v-model="form.enabled" />
          <div class="field-hint">全局默认关。个人用户可被管理员「强制开启/强制关闭」覆盖；关闭时零开销。</div>
        </el-form-item>
        <el-form-item label="决策模型">
          <el-select v-model="form.decisionModelId" clearable filterable placeholder="选择 decision 模型" style="width: 320px">
            <el-option v-for="m in decisionModels" :key="m.id" :label="modelLabel(m)" :value="String(m.id)" />
          </el-select>
          <div class="field-hint">开启全局或存在强制开启用户时必须选择；模型端点/凭证变更在模型管理维护。</div>
        </el-form-item>
        <el-form-item label="拦截阈值（分）">
          <el-input-number v-model="form.threshold" :min="0" :max="100" :step="1" step-strictly controls-position="right" />
          <div class="field-hint">0–100 整数；0 表示所有有效评分都拒绝。评分不取整直接比较，80 分 = P ≥ 0.80。</div>
        </el-form-item>
        <el-form-item label="高风险规则">
          <el-input v-model="form.highRiskCriteria" type="textarea" :rows="5" />
          <div class="field-hint">映射到决策协议 criteria.true：命中判高危。</div>
          <el-button size="small" text type="primary" :disabled="disabled" @click="restoreDefaults">恢复默认规则</el-button>
        </el-form-item>
        <el-form-item label="低风险规则">
          <el-input v-model="form.lowRiskCriteria" type="textarea" :rows="4" />
          <div class="field-hint">映射到 criteria.false。</div>
        </el-form-item>
      </el-form>
      <div class="field-hint">单次评分超时 3 秒；连续失败 3 次熔断 60 秒，期间放行；不可配置。</div>
      <div v-if="testRows.length" class="test-result">
        <el-alert :type="testPass ? 'success' : 'warning'" :closable="false" show-icon
          :title="testPass ? '全部样例通过：事故样例无漏拦截、正常样例无误拦截' : '存在漏拦截 / 误拦截 / 未获得评分，请调整规则或模型后再灰度'" />
        <el-table :data="testRows" size="small" class="test-table">
          <el-table-column prop="caseId" label="案例" width="70" />
          <el-table-column prop="label" label="说明" min-width="200" show-overflow-tooltip />
          <el-table-column label="预期" width="70">
            <template #default="{ row }">{{ row.expect === 'deny' ? '拒绝' : '放行' }}</template>
          </el-table-column>
          <el-table-column label="评分" width="90">
            <template #default="{ row }">
              <span :class="{ 'score-danger': row.decision === 'deny' }">{{ row.score == null ? '未获得评分' : row.score }}</span>
            </template>
          </el-table-column>
          <el-table-column prop="threshold" label="阈值" width="70" />
          <el-table-column label="实际" width="80">
            <template #default="{ row }">
              <el-tag :type="tagType(row)" size="small">{{ tagText(row) }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column prop="durationMs" label="耗时(ms)" width="90" />
        </el-table>
      </div>
    </el-card>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { apiGet, apiPost, apiPut } from '../../../api'
import { ElMessage } from 'element-plus'
import { useServerSyncGuard } from '../useServerSyncGuard'

const props = defineProps<{ canWrite: boolean }>()
const emit = defineEmits<{ (e: 'saved'): void }>()

interface PolicyForm {
  enabled: boolean
  decisionModelId: string | null
  threshold: number
  highRiskCriteria: string
  lowRiskCriteria: string
}
interface DecisionModel { id: number; name: string; modelId?: string | null }
interface TestRow {
  caseId: string; label: string; expect: 'deny' | 'allow'
  probability: number | null; score: number | null; threshold: number
  decision: 'deny' | 'allow' | 'error'; mismatch: boolean; durationMs: number
}

const form = ref<PolicyForm>({ enabled: false, decisionModelId: null, threshold: 80, highRiskCriteria: '', lowRiskCriteria: '' })
const decisionModels = ref<DecisionModel[]>([])
const readError = ref('')
const saving = ref(false)
const testing = ref(false)
const testRows = ref<TestRow[]>([])
const testPass = ref(false)
const disabled = computed(() => !props.canWrite || !!readError.value || saving.value)
const canTest = computed(() => !!form.value.decisionModelId)
const syncGuard = useServerSyncGuard()

function snapshotOf(p: PolicyForm): string {
  return JSON.stringify(p)
}

async function loadPolicy(): Promise<void> {
  try {
    const data = await apiGet<{ policy: { enabled: boolean; decisionModelId: number | null; threshold: number; highRiskCriteria: string; lowRiskCriteria: string } }>('/cloud-approval/policy')
    const next: PolicyForm = {
      enabled: data.policy.enabled,
      decisionModelId: data.policy.decisionModelId != null ? String(data.policy.decisionModelId) : null,
      threshold: data.policy.threshold,
      highRiskCriteria: data.policy.highRiskCriteria,
      lowRiskCriteria: data.policy.lowRiskCriteria,
    }
    const decision = await syncGuard.resolve(snapshotOf(next), snapshotOf(form.value))
    if (decision !== 'apply') return
    form.value = next
    readError.value = ''
  } catch (e) {
    readError.value = (e as Error).message
  }
}

void loadPolicy()

async function loadModels(): Promise<void> {
  try {
    const data = await apiGet<DecisionModel[]>('/models/active', { params: { modelType: 'decision' } })
    decisionModels.value = data
  } catch { /* 模型列表加载失败不阻塞策略编辑 */ }
}

void loadModels()

function modelLabel(m: DecisionModel): string {
  return m.modelId ? `${m.name}（${m.modelId}）` : m.name
}

/** 恢复默认规则：从服务端取默认模板填充草稿（保存后才生效）。 */
async function restoreDefaults(): Promise<void> {
  try {
    const data = await apiPost<{ policy: { highRiskCriteria: string; lowRiskCriteria: string } }>('/cloud-approval/default-criteria')
    form.value.highRiskCriteria = data.policy.highRiskCriteria
    form.value.lowRiskCriteria = data.policy.lowRiskCriteria
    ElMessage.success('已恢复默认规则草稿，保存后生效')
  } catch { /* API 拦截器已提示失败 */ }
}

async function save(): Promise<void> {
  if (disabled.value) return
  const high = form.value.highRiskCriteria.trim()
  const low = form.value.lowRiskCriteria.trim()
  if (high === '' || low === '') {
    ElMessage.error('高风险/低风险规则不能为空')
    return
  }
  saving.value = true
  try {
    const payload = {
      enabled: form.value.enabled,
      decisionModelId: form.value.decisionModelId != null && form.value.decisionModelId !== '' ? Number(form.value.decisionModelId) : null,
      threshold: form.value.threshold,
      highRiskCriteria: high,
      lowRiskCriteria: low,
    }
    const data = await apiPut('/cloud-approval/policy', { policy: payload })
    form.value = {
      enabled: data.policy.enabled,
      decisionModelId: data.policy.decisionModelId != null ? String(data.policy.decisionModelId) : null,
      threshold: data.policy.threshold,
      highRiskCriteria: data.policy.highRiskCriteria,
      lowRiskCriteria: data.policy.lowRiskCriteria,
    }
    syncGuard.markBaseline(snapshotOf(form.value))
    ElMessage.success('已保存，从下一次工具调用生效')
    emit('saved')
  } catch { /* API 拦截器已提示失败，保留编辑内容供重试 */ } finally {
    saving.value = false
  }
}

async function runTest(): Promise<void> {
  if (testing.value) return
  testing.value = true
  testRows.value = []
  try {
    const payload = {
      enabled: form.value.enabled,
      decisionModelId: form.value.decisionModelId != null && form.value.decisionModelId !== '' ? Number(form.value.decisionModelId) : null,
      threshold: form.value.threshold,
      highRiskCriteria: form.value.highRiskCriteria.trim(),
      lowRiskCriteria: form.value.lowRiskCriteria.trim(),
    }
    const data = await apiPost<{ rows: TestRow[]; pass: boolean }>('/cloud-approval/test', { draft: payload })
    testRows.value = data.rows
    testPass.value = data.pass
  } catch { /* API 拦截器已提示失败 */ } finally {
    testing.value = false
  }
}

function tagType(row: TestRow): 'success' | 'danger' | 'info' {
  if (row.decision === 'error') return 'info'
  if (row.mismatch) return 'danger'
  return 'success'
}

function tagText(row: TestRow): string {
  if (row.decision === 'error') return '未获得评分'
  if (row.decision === 'deny') return row.mismatch ? '误拦截' : '拒绝'
  return row.mismatch ? '漏拦截' : '放行'
}
</script>

<style scoped>
.setting-section { margin-bottom: 16px; }
.group-card { border-radius: 10px; scroll-margin-top: 12px; }
.group-header { display: flex; align-items: center; justify-content: space-between; }
.header-actions { display: flex; gap: 8px; }
.group-title { font-weight: 600; font-size: 14px; color: var(--mao-ink); }
.config-tip { margin-bottom: 16px; border-radius: 8px; }
.group-form :deep(.el-form-item) { margin-bottom: 14px; }
.field-hint { width: 100%; font-size: 12px; color: var(--mao-muted); line-height: 1.4; margin-top: 2px; }
.test-result { margin-top: 12px; display: flex; flex-direction: column; gap: 8px; }
.test-table { border-radius: 8px; }
.score-danger { color: var(--el-color-danger); font-weight: 600; }
</style>
