<template>
  <ResponsiveDialog
    :model-value="visible"
    :title="dialogTitle"
    width="720px"
    @update:model-value="$emit('update:visible', $event)"
    @close="$emit('update:visible', false)"
  >
    <el-form
      ref="formRef"
      :model="form"
      :rules="rules"
      label-width="100px"
      label-position="right"
    >
      <el-tabs v-model="activeTab" class="model-form-tabs">
        <el-tab-pane label="基本信息" name="basic">
          <el-form-item label="模型类型" prop="modelType">
            <el-radio-group v-model="form.modelType" :disabled="isEdit">
              <el-radio value="text">文本模型</el-radio>
              <el-radio value="audio">语音模型</el-radio>
              <el-radio value="image">文生图</el-radio>
              <el-radio value="decision">决策模型</el-radio>
            </el-radio-group>
            <span v-if="!isEdit" class="form-hint-inline">语音模型用于 TTS 等音频合成，文生图用于图片生成；决策模型用于前置审批的快速风险预判，不参与会话选择</span>
            <span v-else class="form-hint-inline">编辑时不可切换模型类型</span>
          </el-form-item>
          <el-form-item label="名称" prop="name">
            <el-input v-model="form.name" placeholder="例如: GPT-4o, Claude Opus" />
          </el-form-item>
          <el-form-item label="供应商" prop="provider">
            <el-select
              v-model="form.provider"
              filterable
              allow-create
              default-first-option
              placeholder="选择或输入供应商，例如: OpenAI, Anthropic"
              style="width: 100%"
            >
              <el-option v-for="provider in providerOptions" :key="provider" :label="provider" :value="provider" />
            </el-select>
          </el-form-item>
          <el-form-item label="模型标识" prop="modelId">
            <div class="model-id-row">
              <el-input v-model="form.modelId" placeholder="例如: gpt-4o, mimo-v2.5-tts" />
              <el-button
                v-if="!isDecisionType"
                :loading="remoteListLoading"
                @click="handleFetchRemoteModels"
              >
                拉取模型列表
              </el-button>
            </div>
          </el-form-item>
          <el-form-item v-if="isTextType" label="上下文窗口">
            <el-input-number
              v-model="form.contextWindowTokens"
              :min="1024"
              :max="2000000"
              :step="1024"
              style="width: 220px"
            />
            <span class="form-hint-inline">用于上下文压缩水位展示</span>
          </el-form-item>
          <el-form-item v-if="isTextType" label="请求体上限 (MB)">
            <el-input-number
              v-model="form.maxRequestBodyMb"
              :min="0"
              :max="2048"
              :step="1"
              :precision="2"
              style="width: 220px"
            />
            <span class="form-hint-inline">
              供应商允许的单次请求体上限，按十进制 MB 计（1 MB = 1,000,000 字节），用于推导压缩阈值（上限×0.8）；留空=未知
            </span>
          </el-form-item>
          <el-form-item v-if="isTextType" label="支持视觉">
            <el-switch v-model="form.supportsVision" />
            <span class="form-hint-inline">开启后可在任务中发送图片</span>
          </el-form-item>
          <el-form-item v-if="!isDecisionType" label="默认模型">
            <el-switch v-model="form.isDefault" :disabled="audioDefaultDisabled" />
            <span class="form-hint-inline">{{ defaultModelHint }}</span>
          </el-form-item>
          <el-form-item v-if="isTextType" label="客户端可选">
            <el-switch v-model="form.clientVisible" :disabled="form.isDefault" />
            <span class="form-hint-inline">
              关闭后，客户端「新建会话」与「切换模型」不再展示该模型；Agent 默认模型、机器人、浮窗与已绑定会话不受影响。默认模型必须保持客户端可选。
            </span>
          </el-form-item>
        </el-tab-pane>
        <el-tab-pane label="接入配置" name="access">
          <el-form-item v-if="!isDecisionType" label="客户端标识">
            <el-radio-group v-model="form.clientImpersonation">
              <el-radio value="none">None</el-radio>
              <el-radio value="codex">Codex</el-radio>
              <el-radio value="claude_code">Claude Code</el-radio>
            </el-radio-group>
            <span class="form-hint-inline">调用该模型时模拟的客户端请求头</span>
          </el-form-item>
          <el-form-item v-if="!isImageType && !isDecisionType" label="API 协议">
            <el-select v-model="form.apiProtocol" style="width: 100%">
              <el-option
                v-for="option in protocolOptions"
                :key="option.value"
                :label="option.label"
                :value="option.value"
              />
            </el-select>
          </el-form-item>
          <el-form-item v-if="showsTtsVoice(form.modelType, form.apiProtocol)" label="语音音色">
            <el-input v-model="form.ttsVoice" maxlength="64" placeholder="alloy（默认）" />
            <span class="form-hint-inline">OpenAI 专用 TTS 的音色名，如 alloy / nova / shimmer 或网关自定义音色；留空使用 alloy</span>
          </el-form-item>
          <el-form-item v-if="supportsEffort" label="推理力度">
            <el-select v-model="form.effort" style="width: 100%">
              <el-option label="默认（high）" value="" />
              <el-option label="None" value="none" />
              <el-option label="Low" value="low" />
              <el-option label="Medium" value="medium" />
              <el-option label="High" value="high" />
              <el-option label="X-High" value="xhigh" />
              <el-option label="Max" value="max" />
            </el-select>
            <span class="form-hint-inline">控制模型 reasoning token 预算，留空使用协议默认值</span>
          </el-form-item>
          <el-form-item v-if="isDecisionType" label="通道预设">
            <el-select
              :model-value="decisionChannelPreset"
              style="width: 100%"
              @change="applyDecisionChannelPreset"
            >
              <el-option
                v-for="(preset, key) in DECISION_CHANNEL_PRESETS"
                :key="key"
                :label="preset.label"
                :value="key"
              />
              <el-option label="自定义" value="custom" />
            </el-select>
            <span class="form-hint-inline">TypeSafe Jev 与 OpenRouter Decisions 使用同一套 Jev Decisions 协议，预设只回填端点与模型名</span>
          </el-form-item>
          <el-form-item label="API 地址" prop="baseUrl">
            <el-input
              v-if="isDecisionType"
              v-model="form.baseUrl"
              placeholder="例如: https://api.typesafe.ai/v1/systemone"
            />
            <el-input v-else v-model="form.baseUrl" placeholder="例如: https://api.openai.com/v1">
              <template #append><span class="api-suffix">{{ apiProtocolSuffix }}</span></template>
            </el-input>
            <span v-if="isImageType" class="form-hint-inline">改图走同一基址下的 /images/edits。协议固定为 OpenAI Images，不使用聊天补全</span>
            <span v-else-if="isDecisionType" class="form-hint-inline">完整端点，不追加路径；决策请求会把工具名与参数发往该第三方服务</span>
          </el-form-item>
          <el-form-item v-if="!isDecisionType" label="凭证方式">
            <el-radio-group v-model="form.authType">
              <el-radio value="api_key">API Key</el-radio>
              <el-radio value="ecp" :disabled="!ecpEnabled">ECP Token</el-radio>
            </el-radio-group>
            <span v-if="!ecpEnabled" class="form-hint-inline">
              {{ form.authType === 'ecp'
                ? 'ECP 飞书登录已关闭：该模型仍是 ECP 模式，可直接改回「API Key」；如需继续使用 ECP 请先在系统配置中启用'
                : '需先在系统配置中启用 ECP 飞书登录' }}
            </span>
            <span v-else-if="form.authType === 'ecp'" class="form-hint-inline">
              调用时使用触发本次任务的实际用户（会话归属/发言者）的 ECP 登录凭证；用户未完成 ECP 飞书登录将无法调用该模型
            </span>
            <span v-else class="form-hint-inline">使用模型配置里固定的 API Key</span>
          </el-form-item>
          <el-form-item v-if="form.authType === 'api_key' || isDecisionType" label="API Key" prop="apiKey">
            <el-input v-model="form.apiKey" type="password" show-password :placeholder="isEdit ? '已回填当前 Key，可查看或修改；留空则不修改' : '请输入 API Key'" />
          </el-form-item>
          <el-form-item v-else label="API Key">
            <span class="form-hint-inline">ECP 模式不使用固定 Key；原 Key 保留在库中，切回「API Key」即可继续使用</span>
          </el-form-item>
        </el-tab-pane>
        <el-tab-pane v-if="isTextType" label="价格" name="price">
          <el-form-item label="输入价格">
            <el-input-number
              v-model="form.priceInput"
              :min="0"
              :max="PRICE_MAX"
              :step="0.01"
              :precision="6"
              :controls="false"
              placeholder="留空则不计成本"
              style="width: 220px"
            />
            <span class="form-hint-inline">每百万非缓存输入 Token 价格（成本单位；仅影响后续调用，不追溯历史）</span>
          </el-form-item>
          <el-form-item label="缓存读价格">
            <el-input-number
              v-model="form.priceCacheRead"
              :min="0"
              :max="PRICE_MAX"
              :step="0.01"
              :precision="6"
              :controls="false"
              placeholder="留空则不计成本"
              style="width: 220px"
            />
            <span class="form-hint-inline">每百万缓存命中输入 Token 价格（Anthropic cache_read / OpenAI cached_tokens）</span>
          </el-form-item>
          <el-form-item label="缓存写价格">
            <el-input-number
              v-model="form.priceCacheWrite"
              :min="0"
              :max="PRICE_MAX"
              :step="0.01"
              :precision="6"
              :controls="false"
              placeholder="留空则不计成本"
              style="width: 220px"
            />
            <span class="form-hint-inline">每百万缓存写入 Token 价格（Anthropic cache_creation；OpenAI 系无此概念可留空）</span>
          </el-form-item>
          <el-form-item label="输出价格">
            <el-input-number
              v-model="form.priceOutput"
              :min="0"
              :max="PRICE_MAX"
              :step="0.01"
              :precision="6"
              :controls="false"
              placeholder="留空则不计成本"
              style="width: 220px"
            />
            <span class="form-hint-inline">每百万输出 Token 价格（成本单位；缓存读写按上方单价分别计价）</span>
          </el-form-item>
        </el-tab-pane>
      </el-tabs>
    </el-form>
    <template #footer>
      <el-button @click="$emit('update:visible', false)">取消</el-button>
      <el-button type="primary" :loading="submitting" @click="handleSubmit">
        {{ submitButtonText }}
      </el-button>
    </template>
  </ResponsiveDialog>

  <el-dialog
    v-model="remoteListDialogVisible"
    title="选择模型"
    width="480px"
    append-to-body
    :close-on-click-modal="false"
  >
    <div class="remote-list-toolbar">
      <el-input
        v-model="remoteListKeyword"
        clearable
        placeholder="搜索模型标识"
      />
      <el-button :loading="remoteListLoading" @click="handleFetchRemoteModels">刷新</el-button>
    </div>
    <div v-if="remoteListError" class="remote-list-tip remote-list-error">{{ remoteListError }}</div>
    <div v-else-if="remoteListLoading" class="remote-list-tip">正在拉取模型列表…</div>
    <div v-else-if="filteredRemoteModels.length === 0" class="remote-list-tip">
      {{ remoteListModels.length === 0 ? '供应商未返回模型' : '没有匹配的模型' }}
    </div>
    <div v-else class="remote-list-items">
      <div
        v-for="item in filteredRemoteModels"
        :key="item.id"
        class="remote-list-item"
        role="button"
        tabindex="0"
        :aria-pressed="item.id === form.modelId"
        :class="{ selected: item.id === form.modelId }"
        @click="selectRemoteModel(item.id)"
        @keydown.enter.prevent="selectRemoteModel(item.id)"
        @keydown.space.prevent="selectRemoteModel(item.id)"
      >
        <span class="remote-list-id">{{ item.id }}</span>
        <el-tag v-if="item.existing" size="small" type="info">已存在</el-tag>
      </div>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch, reactive } from 'vue'
import { api, apiGet, apiPost } from '../../api'
import type { FormInstance, FormRules } from 'element-plus'
import { ElMessage } from 'element-plus'
import type { RemoteModelListResult } from '@mao/contracts'
import ResponsiveDialog from '../../components/ResponsiveDialog.vue'
import {
  audioDefaultDisabled as resolveAudioDefaultDisabled,
  apiProtocolSuffix as resolveApiProtocolSuffix,
  protocolOptionsFor,
  showsTtsVoice,
} from './modelProtocol'
import {
  DECISION_CHANNEL_PRESETS,
  detectDecisionChannelPreset,
  presetEndpointAndModel,
  type DecisionChannelPreset,
} from './decisionChannelPresets'

/** 价格上限与后端 price_input / price_output 的 DECIMAL(12,6) 值域对齐：el-input-number 的 max
 *  会把超范围输入钳到该值本身，若取 1000000 恰好钳到唯一一个不可存的值而使保存失败。 */
const PRICE_MAX = 999999.999999

const props = withDefaults(defineProps<{
  visible: boolean
  modelData?: any | null
  mode?: 'create' | 'edit' | 'copy'
  defaultType?: 'text' | 'audio' | 'image' | 'decision'
}>(), {
  modelData: null,
  mode: 'create',
  defaultType: 'text'
})

const emit = defineEmits<{
  'update:visible': [value: boolean]
  saved: []
}>()

onMounted(loadProviderOptions)

const isEdit = computed(() => props.mode === 'edit')
const dialogTitle = computed(() => {
  if (props.mode === 'edit') return '编辑模型'
  if (props.mode === 'copy') return '复制模型'
  return '添加模型'
})
const submitButtonText = computed(() => (isEdit.value ? '保存' : '添加'))
const isTextType = computed(() => form.modelType === 'text')
const isImageType = computed(() => form.modelType === 'image')
const isAudioType = computed(() => form.modelType === 'audio')
const isDecisionType = computed(() => form.modelType === 'decision')

/**
 * 决策模型通道预设：TypeSafe Jev / OpenRouter Decisions 使用同一套 Jev Decisions 协议，
 * 预设只回填端点与模型名，不改变请求结构；手改端点后自动回落「自定义」。
 */
const decisionChannelPreset = ref<DecisionChannelPreset>('custom')

function applyDecisionChannelPreset(value: string | number | boolean): void {
  const preset: DecisionChannelPreset = value === 'typesafe' || value === 'openrouter' ? value : 'custom'
  decisionChannelPreset.value = preset
  const fill = presetEndpointAndModel(preset)
  if (fill == null) return
  form.baseUrl = fill.endpoint
  form.modelId = fill.model
}
// 语音默认模型必须 OpenAI 兼容或 OpenAI 专用 TTS（2026-11-27 特色工具模型绑定 / 2026-12-22 语音生成双协议）：
// anthropic / openai-responses 适配器不序列化 audio 字段，默认指向这类模型会让 TTS / 微信语音「成功但无音频」。后端有二次校验。
const audioDefaultDisabled = computed(() => resolveAudioDefaultDisabled(form.modelType, form.apiProtocol))
const defaultModelHint = computed(() => {
  if (isImageType.value) return '未指定图片模型的 Agent 使用此模型生成 / 编辑图片'
  if (isAudioType.value) {
    return audioDefaultDisabled.value
      ? '语音默认模型必须使用 OpenAI 兼容或 OpenAI 专用 TTS 协议（当前协议不可设为默认）'
      : '未指定语音模型的 Agent 与微信语音回复使用此模型'
  }
  return '新会话默认使用此模型'
})
// 推理力度仅对 OpenAI 兼容 / Responses 协议的文本模型有意义，Anthropic 协议不支持该参数
const supportsEffort = computed(() => isTextType.value && form.apiProtocol !== 'anthropic')
// 协议选项：audio 仅 OpenAI 兼容（Chat 音频输出）/ OpenAI 专用 TTS，text 保持原三项。
const protocolOptions = computed(() => protocolOptionsFor(form.modelType))
// 文本/语音后缀与各 LLM 适配器拼接一致；文生图固定走 Images API，不看 apiProtocol；
// decision 的 API 地址本身就是完整端点，不追加任何路径。
const apiProtocolSuffix = computed(() => resolveApiProtocolSuffix(form.modelType, form.apiProtocol))
const submitting = ref(false)
const formRef = ref<FormInstance>()
const providerOptions = ref<string[]>([])
const activeTab = ref<'basic' | 'access' | 'price'>('basic')

// 拉取模型列表：候选来自供应商 GET {baseUrl}/models，单选回填「模型标识」。
const remoteListDialogVisible = ref(false)
const remoteListLoading = ref(false)
const remoteListError = ref('')
const remoteListKeyword = ref('')
const remoteListModels = ref<RemoteModelListResult['models']>([])

const filteredRemoteModels = computed(() => {
  const keyword = remoteListKeyword.value.trim().toLowerCase()
  if (!keyword) return remoteListModels.value
  return remoteListModels.value.filter((item) => item.id.toLowerCase().includes(keyword))
})

async function handleFetchRemoteModels() {
  const baseUrl = form.baseUrl.trim()
  if (!baseUrl) {
    activeTab.value = 'access'
    ElMessage.warning('请先在「接入配置」填写 API 地址')
    return
  }
  const effectiveAuthType = isDecisionType.value ? 'api_key' : form.authType
  const existingModelId = isEdit.value ? props.modelData?.id : undefined
  if (effectiveAuthType !== 'ecp' && !form.apiKey.trim() && existingModelId == null) {
    activeTab.value = 'access'
    ElMessage.warning('请先在「接入配置」填写 API Key')
    return
  }
  if (!remoteListDialogVisible.value) {
    remoteListKeyword.value = ''
    remoteListModels.value = []
  }
  remoteListDialogVisible.value = true
  remoteListLoading.value = true
  remoteListError.value = ''
  try {
    const result = await apiPost<RemoteModelListResult>('/models/remote-list', {
      baseUrl,
      apiProtocol: isImageType.value ? '' : form.apiProtocol,
      modelType: form.modelType,
      apiKey: effectiveAuthType === 'ecp' ? '' : form.apiKey,
      authType: effectiveAuthType,
      clientImpersonation: form.clientImpersonation,
      existingModelId
    }, { skipErrorToast: true })
    remoteListModels.value = result?.models ?? []
  } catch (e) {
    const responseMessage = (e as { response?: { data?: { message?: string } } })?.response?.data?.message
    remoteListError.value = responseMessage || (e as Error)?.message || '拉取模型列表失败'
    remoteListModels.value = []
  } finally {
    remoteListLoading.value = false
  }
}

function selectRemoteModel(modelId: string) {
  form.modelId = modelId
  remoteListDialogVisible.value = false
  formRef.value?.clearValidate('modelId')
}

const FIELD_TAB: Record<string, 'basic' | 'access' | 'price'> = {
  modelType: 'basic',
  name: 'basic',
  modelId: 'basic',
  baseUrl: 'access',
  apiKey: 'access',
  authType: 'access'
}

// ECP 选项可用性（系统配置「启用 ECP 飞书登录」）；每次打开弹窗刷新一次。
const ecpEnabled = ref(false)

async function loadEcpAvailability() {
  try {
    const data = await apiGet('/models/ecp-availability')
    ecpEnabled.value = !!data?.enabled
  } catch {
    // 读取失败按不可用处理（fail-closed）；拦截器已提示失败
    ecpEnabled.value = false
  }
}

async function loadProviderOptions() {
  try {
    const data = await apiGet('/models/providers')
    providerOptions.value = data || []
  } catch { /* 拦截器已提示失败，仍可手动输入供应商 */ }
}

// 后端掩码格式固定为 ****xxxx（或 ****），以此区分明文 Key 与掩码串
function isMaskedApiKey(apiKey?: string | null): boolean {
  return !!apiKey && apiKey.startsWith('****')
}

const form = reactive({
  modelType: 'text',
  name: '',
  provider: '',
  apiProtocol: 'openai-compatible',
  effort: '',
  ttsVoice: '',
  modelId: '',
  clientImpersonation: 'none',
  baseUrl: '',
  apiKey: '',
  authType: 'api_key',
  contextWindowTokens: 256000,
  maxRequestBodyMb: null as number | null,
  priceInput: undefined as number | undefined | null,
  priceCacheRead: undefined as number | undefined | null,
  priceCacheWrite: undefined as number | undefined | null,
  priceOutput: undefined as number | undefined | null,
  supportsVision: false,
  isDefault: false,
  clientVisible: true
})

const rules = computed<FormRules>(() => ({
  name: [{ required: true, message: '请输入模型名称', trigger: 'blur' }],
  modelId: [{ required: true, message: '请输入模型标识', trigger: 'blur' }],
  baseUrl: [
    { required: true, message: '请输入 API 地址', trigger: 'blur' },
    { pattern: /^https?:\/\//, message: '需以 http:// 或 https:// 开头', trigger: 'blur' }
  ],
  apiKey: isEdit.value || (!isDecisionType.value && form.authType === 'ecp')
    ? []
    : [{ required: true, message: '请输入 API Key', trigger: 'blur' }]
}))

function resetForm() {
  Object.assign(form, {
    modelType: props.defaultType,
    name: '',
    provider: '',
    apiProtocol: 'openai-compatible',
    effort: '',
    ttsVoice: '',
    modelId: '',
    clientImpersonation: 'none',
    baseUrl: '',
    apiKey: '',
    authType: 'api_key',
    contextWindowTokens: 256000,
    maxRequestBodyMb: null,
    priceInput: null,
    priceCacheRead: null,
    priceCacheWrite: null,
    priceOutput: null,
    supportsVision: false,
    isDefault: false,
    clientVisible: true
  })
  decisionChannelPreset.value = 'custom'
}

// decision 通道预设跟随端点变化：手填非预设端点时自动回落「自定义」。
watch(
  () => [form.modelType, form.baseUrl] as const,
  ([type, baseUrl]) => {
    decisionChannelPreset.value = type === 'decision' ? detectDecisionChannelPreset(baseUrl) : 'custom'
  },
)

watch(() => form.modelType, (type) => {
  if (type !== 'text' && activeTab.value === 'price') activeTab.value = 'basic'
  // 新建时切换类型：当前协议不在新类型可选范围内时回到默认 OpenAI 兼容（编辑时类型不可切换）。
  if (!isEdit.value) {
    const options = protocolOptionsFor(type)
    if (options.length > 0 && !options.some((option) => option.value === form.apiProtocol)) {
      form.apiProtocol = 'openai-compatible'
    }
  }
})

// 默认模型必须对客户端可见（后端 §6.3 D4，仅文本模型；image/audio 不参与客户端选择器）：
// 勾上默认时自动打开可见性，与 Agent 表单「默认 Agent 必须客户端可见」的同款回弹。
watch(() => form.isDefault, (isDefault) => {
  if (isDefault && isTextType.value && !form.clientVisible) {
    form.clientVisible = true
    ElMessage.warning('默认模型必须对客户端可见，已自动打开「客户端可选」')
  }
})

// 语音默认模型协议劣化（改成 anthropic / openai-responses）时自动取消默认勾选，
// 避免「开关勾选但被禁用、提交才被后端拒绝」的死胡同（后端仍有 PARAM_INVALID 兜底）。
watch(audioDefaultDisabled, (disabled) => {
  if (disabled && form.isDefault) {
    form.isDefault = false
    ElMessage.warning('语音默认模型必须使用 OpenAI 兼容或 OpenAI 专用 TTS 协议，已自动取消默认')
  }
})

watch(() => props.visible, (val) => {
  if (!val) return
  activeTab.value = 'basic'
  remoteListDialogVisible.value = false
  remoteListModels.value = []
  remoteListError.value = ''
  remoteListKeyword.value = ''
  void loadEcpAvailability()
  if (props.modelData) {
    Object.assign(form, {
      modelType: props.modelData.modelType || 'text',
      name: props.mode === 'copy' ? `${props.modelData.name || ''} - 副本` : props.modelData.name || '',
      provider: props.modelData.provider || '',
      apiProtocol: props.modelData.apiProtocol || 'openai-compatible',
      effort: props.modelData.effort || '',
      ttsVoice: props.modelData.ttsVoice || '',
      modelId: props.modelData.modelId || '',
      clientImpersonation: props.modelData.clientImpersonation || 'none',
      baseUrl: props.modelData.baseUrl || '',
      // 编辑/复制按钮仅对 model:write 可见，该权限下后端返回明文 Key，直接回填
      // 供查看与复制；掩码串（****xxxx，无权限/旧数据）不回填，以免原样提交把
      // 掩码写成新密钥导致模型调用全部鉴权失败。编辑时留空 = 不修改，由后端保留原值。
      apiKey: isMaskedApiKey(props.modelData.apiKey) ? '' : props.modelData.apiKey || '',
      authType: props.modelData.modelType === 'decision' ? 'api_key' : props.modelData.authType || 'api_key',
      contextWindowTokens: props.modelData.contextWindowTokens || 256000,
      maxRequestBodyMb: props.modelData.maxRequestBodyBytes != null
        ? Math.round((props.modelData.maxRequestBodyBytes / 1_000_000) * 100) / 100
        : null,
      priceInput: props.modelData.priceInput ?? null,
      priceCacheRead: props.modelData.priceCacheRead ?? null,
      priceCacheWrite: props.modelData.priceCacheWrite ?? null,
      priceOutput: props.modelData.priceOutput ?? null,
      supportsVision: !!props.modelData.supportsVision,
      isDefault: !!props.modelData.isDefault,
      // 缺省/null 一律按可见（与后端 toVO 的 !== 0 归一一致）
      clientVisible: props.modelData.clientVisible !== false
    })
  } else {
    resetForm()
  }

  decisionChannelPreset.value = form.modelType === 'decision'
    ? detectDecisionChannelPreset(form.baseUrl)
    : 'custom'
  formRef.value?.clearValidate()
}, { immediate: true })

async function handleSubmit() {
  const valid = await formRef.value?.validate().catch((fields: Record<string, unknown>) => {
    const first = Object.keys(fields ?? {})[0]
    if (first && FIELD_TAB[first]) activeTab.value = FIELD_TAB[first]
    return false
  })
  if (!valid) return

  // 防御：掩码串不应被当作新密钥提交（仅 api_key 模式需要；decision 固定 api_key）
  const effectiveAuthType = form.modelType === 'decision' ? 'api_key' : form.authType
  if (effectiveAuthType !== 'ecp' && isMaskedApiKey(form.apiKey)) {
    activeTab.value = 'access'
    ElMessage.error('API Key 含掩码字符，请重新填写完整密钥')
    return
  }

  submitting.value = true
  try {
    const { maxRequestBodyMb, ...rest } = form
    const payload: any = {
      ...rest,
      maxRequestBodyBytes: maxRequestBodyMb != null && maxRequestBodyMb > 0
        ? Math.round(maxRequestBodyMb * 1_000_000)
        : null,
      supportsVision: form.supportsVision ? 1 : 0,
      isDefault: form.isDefault ? 1 : 0
    }
    // 语音音色仅 audio + openai-speech 提交；协议切回 OpenAI 兼容后落空串（后端同口径清空）。
    payload.ttsVoice = isAudioType.value && form.apiProtocol === 'openai-speech' ? form.ttsVoice.trim() : ''
    // 语音/文生图/决策模型不参与上下文压缩与成本核算，相关字段强制归零；
    // isDefault 自 2026-11-27 起按类型作用域（语音/图片各有默认），不再强制清零；
    // 「客户端可选」仅对文本模型有意义，非文本不提交（创建缺省可见，更新保持原值）。
    if (form.modelType !== 'text') {
      payload.supportsVision = 0
      payload.maxRequestBodyBytes = null
      payload.priceInput = null
      payload.priceCacheRead = null
      payload.priceCacheWrite = null
      payload.priceOutput = null
      delete payload.clientVisible
    }
    // 决策模型固定 API Key、不参与默认/客户端选择，也不使用聊天协议与推理力度：
    // 提交前统一归一（后端 create/update 两条路径会再次强制）。
    if (form.modelType === 'decision') {
      payload.clientImpersonation = 'none'
      payload.contextWindowTokens = null
      payload.supportsVision = 0
      payload.maxRequestBodyBytes = null
      payload.priceInput = null
      payload.priceCacheRead = null
      payload.priceCacheWrite = null
      payload.priceOutput = null
      payload.isDefault = 0
      payload.authType = 'api_key'
      delete payload.apiProtocol
      delete payload.effort
      delete payload.clientVisible
    }
    // 文生图不使用聊天协议与推理力度，不提交这两项（后端也会强制清空）
    if (form.modelType === 'image') {
      delete payload.apiProtocol
      delete payload.effort
    }
    // ECP 模式不使用固定 Key：编辑时不提交（保留原值）；创建时提交空串占位（api_key 列 NOT NULL）。
    if (effectiveAuthType === 'ecp') {
      if (isEdit.value) {
        delete payload.apiKey
      } else {
        payload.apiKey = ''
      }
    } else if (isEdit.value && !form.apiKey) {
      // In edit mode, omit apiKey when left blank so the existing key is preserved.
      delete payload.apiKey
    }
    if (isEdit.value && props.modelData?.id) {
      await api.put(`/models/${props.modelData.id}`, payload)
      ElMessage.success('模型更新成功')
    } else {
      await api.post('/models', payload)
      ElMessage.success(props.mode === 'copy' ? '模型复制成功' : '模型添加成功')
    }
    emit('update:visible', false)
    emit('saved')
  } catch {
    // Error handled by interceptor
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped>
.model-form-tabs :deep(.el-tabs__header) {
  margin-bottom: 18px;
}
.api-suffix {
  font-family: monospace;
}
.model-id-row {
  display: flex;
  gap: 8px;
  width: 100%;
}
.model-id-row .el-input {
  flex: 1;
}
.remote-list-toolbar {
  display: flex;
  gap: 8px;
  margin-bottom: 12px;
}
.remote-list-toolbar .el-input {
  flex: 1;
}
.remote-list-tip {
  padding: 28px 0;
  text-align: center;
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.remote-list-error {
  color: var(--el-color-danger);
  word-break: break-word;
}
.remote-list-items {
  max-height: 360px;
  overflow-y: auto;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 4px;
}
.remote-list-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
  font-family: monospace;
  font-size: 13px;
}
.remote-list-item:hover {
  background: var(--el-fill-color-light);
}
.remote-list-item.selected {
  color: var(--el-color-primary);
  background: var(--el-color-primary-light-9);
}
.remote-list-id {
  word-break: break-all;
}
</style>
