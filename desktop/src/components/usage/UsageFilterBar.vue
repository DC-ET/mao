<template>
  <el-form :inline="true" size="small" class="usage-filter-bar">
    <el-form-item label="场景">
      <el-select v-model="sceneModel" clearable placeholder="全部" style="width: 120px">
        <el-option v-for="opt in LLM_CALL_SCENE_OPTIONS" :key="opt.value" :label="opt.label" :value="opt.value" />
      </el-select>
    </el-form-item>
    <el-form-item label="模型">
      <el-select
        v-model="modelModel"
        clearable
        filterable
        placeholder="全部"
        :loading="loadingModels"
        style="width: 160px"
      >
        <el-option v-for="m in models" :key="m.id" :label="m.name" :value="m.id" />
      </el-select>
    </el-form-item>
    <el-form-item label="结果">
      <el-select v-model="resultModel" clearable placeholder="全部" style="width: 100px">
        <el-option label="成功" value="success" />
        <el-option label="失败" value="failed" />
        <el-option label="取消" value="cancelled" />
      </el-select>
    </el-form-item>
    <el-form-item label="会话">
      <el-input
        v-model="sessionText"
        clearable
        placeholder="会话 ID"
        style="width: 120px"
        @change="handleSessionChange"
        @keyup.enter="handleSessionChange"
        @clear="handleSessionClear"
      />
    </el-form-item>
    <el-form-item>
      <!--
        mousedown.prevent：点按钮时不把焦点从输入框拿走。否则浏览器顺序是
        mousedown → 输入框 blur → 原生 change（@change 先提交并查一次）→ click
        （handleQuery/handleReset 再查一次），一次点击会发两次请求；重置还会先用
        「旧筛选 + 刚提交的会话」查一次。阻止失焦后由按钮统一提交，只查一次。
      -->
      <el-button type="primary" size="small" @mousedown.prevent @click="handleQuery">查询</el-button>
      <el-button size="small" @mousedown.prevent @click="handleReset">重置</el-button>
    </el-form-item>
  </el-form>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { api } from '../../api'
import { LLM_CALL_SCENE_OPTIONS } from '../../utils/llmCallLabels'
import { EMPTY_USAGE_FILTERS, type UsageFilters } from './types'
import { parseSessionIdInput } from './session-id'

const props = defineProps<{
  modelValue: UsageFilters
  /**
   * 会话文本同步令牌：父组件在任何「需要把输入框拉回当前生效值」的时刻自增它。
   * 典型场景是深链覆盖筛选且 sessionId 数值未变 —— 光靠 sessionId 的 watch 不会触发，
   * 用户未提交的输入会与实际筛选不一致。
   */
  sessionSyncKey?: number
}>()

const emit = defineEmits<{
  'update:modelValue': [value: UsageFilters]
  search: []
}>()

interface ModelOption {
  id: number
  name: string
}

const models = ref<ModelOption[]>([])
const loadingModels = ref(false)

// 模型选项与聊天区 ModelSelector 同源（/models/active，仅启用中的模型）。
// 历史调用里已停用/删除的模型不在列表中，对应明细行仍按记录快照的模型名展示。
onMounted(async () => {
  loadingModels.value = true
  try {
    const { data } = await api.get('/models/active')
    models.value = (data ?? []).map((m: ModelOption) => ({ id: m.id, name: m.name }))
  } catch {
    models.value = []
  } finally {
    loadingModels.value = false
  }
})

/**
 * 会话输入框的受控文本态。
 *
 * 初值必须从 props 取：深链首次打开时明细以「仅该会话」挂载、筛选栏同时挂载，
 * 下面的 watch 不带 immediate 不会因挂载触发，写成 ref('') 会让输入框空着却已在按会话过滤。
 */
const sessionText = ref(props.modelValue.sessionId != null ? String(props.modelValue.sessionId) : '')

// 外部改值（深链覆盖 / 重置 / 父组件清筛选）回显到输入框。
watch(() => props.modelValue.sessionId, (id) => {
  sessionText.value = id != null ? String(id) : ''
})

// 深链覆盖筛选但 sessionId 数值没变时（例如同一会话再次深链），上一条 watch 不触发，
// 这里靠父组件的同步令牌把未提交的输入拉回当前生效值。
watch(() => props.sessionSyncKey, () => {
  syncSessionText()
})

/** 任一筛选项变化即合并出新 filters 并触发查询（沿用设置页既有交互：改条件即查）。 */
function patch(next: Partial<UsageFilters>) {
  emit('update:modelValue', { ...props.modelValue, ...next })
  emit('search')
}

const sceneModel = computed({
  get: () => props.modelValue.scene,
  set: (v: string) => patch({ scene: v ?? '' }),
})

const modelModel = computed({
  get: () => props.modelValue.modelId,
  set: (v: number | undefined) => patch({ modelId: v ?? undefined }),
})

/**
 * 结果四态下拉（全部 / 成功 / 失败 / 取消）↔ (success, cancelled) 的映射：
 * 「失败」是纯失败，用户点停止的取消单列一档，与调用流水同口径。
 */
const resultModel = computed<'success' | 'failed' | 'cancelled' | undefined>({
  get: () => {
    if (props.modelValue.cancelled) return 'cancelled'
    if (props.modelValue.success === true) return 'success'
    if (props.modelValue.success === false) return 'failed'
    return undefined
  },
  set: (v) => patch({
    success: v === 'success' ? true : v === 'failed' ? false : undefined,
    cancelled: v === 'cancelled' ? true : undefined,
  }),
})

/** 把输入框回显成当前已生效的会话筛选（非法输入与清除后归一化都用它）。 */
function syncSessionText() {
  sessionText.value = props.modelValue.sessionId != null ? String(props.modelValue.sessionId) : ''
}

/**
 * 提交输入框内容到 UsageFilters。
 *
 * - 空串（含纯空格）= 清空会话筛选，不提示；
 * - 归一化后不是正整数 = 提示并回显当前生效值，绝不写进 filters、绝不发给后端；
 * - 值与已生效筛选相同 = 只把文本归一化（如 `' 42 '` → `'42'`），不重复查询。
 *
 * @returns 是否真的改动了 UsageFilters
 */
function applySessionInput(triggerSearch: boolean): boolean {
  const raw = sessionText.value.trim()
  const parsed = raw === '' ? undefined : parseSessionIdInput(raw)

  // null = 归一化后不是正整数（0 / 负数 / 小数 / 字母…）：提示并回显生效值，绝不写进筛选
  if (parsed === null) {
    ElMessage.warning('请输入正整数会话 ID')
    syncSessionText()
    return false
  }

  if (parsed === props.modelValue.sessionId) {
    syncSessionText()
    return false
  }

  emit('update:modelValue', { ...props.modelValue, sessionId: parsed })
  if (triggerSearch) emit('search')
  return true
}

/** 失焦 / 回车提交：@change 与 @keyup.enter 可能同时触发，第二次靠「值未变」拦截，最多一次查询。 */
function handleSessionChange() {
  applySessionInput(true)
}

/** 清除图标：已生效才需要清筛选并查询；原本为空只保持文本为空，不产生多余请求。 */
function handleSessionClear() {
  sessionText.value = ''
  if (props.modelValue.sessionId == null) return
  patch({ sessionId: undefined })
}

/** 查询按钮：先把合法的未提交输入写进筛选，再统一发一次查询。 */
function handleQuery() {
  applySessionInput(false)
  emit('search')
}

function handleReset() {
  emit('update:modelValue', { ...EMPTY_USAGE_FILTERS })
  sessionText.value = ''
  emit('search')
}
</script>
<style scoped>
.usage-filter-bar {
  margin-bottom: 16px;
}
</style>
