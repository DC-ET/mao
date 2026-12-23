<template>
  <ResponsiveDialog
    :model-value="visible"
    :title="dialogTitle"
    width="760px"
    @update:model-value="$emit('update:visible', $event)"
    @close="$emit('update:visible', false)"
  >
    <el-form
      ref="formRef"
      :model="form"
      :rules="rules"
      label-width="136px"
      label-position="right"
    >
      <el-tabs v-model="activeTab" class="agent-tabs">
      <el-tab-pane label="基本信息" name="basic">
      <el-form-item label="头像">
        <div class="avatar-editor">
          <el-avatar :size="72" :src="resolveAgentAvatarUrl(form.avatarUrl)" shape="square">{{ form.name.slice(0, 1) || 'A' }}</el-avatar>
          <div class="avatar-details">
            <div class="avatar-actions">
              <el-upload accept="image/png,image/jpeg,image/webp" :show-file-list="false" :http-request="uploadAvatar" :disabled="uploading || submitting" :before-upload="validateAvatar">
                <el-button type="primary" plain :loading="uploading" :disabled="submitting">{{ form.avatarUrl ? '更换头像' : '上传头像' }}</el-button>
              </el-upload>
              <el-button v-if="form.avatarUrl" link type="danger" :disabled="uploading || submitting" @click="form.avatarUrl = null">移除头像</el-button>
            </div>
            <p class="avatar-hint">PNG / JPEG / WebP · 最大 2 MB</p>
            <p class="avatar-hint">建议使用方形图片，不超过 4096 × 4096 像素，不支持动画。</p>
            <p class="avatar-note">保存后同步到客户端、后台和 SDK。</p>
          </div>
        </div>
      </el-form-item>
      <el-form-item label="名称" prop="name">
        <el-input v-model="form.name" placeholder="请输入 Agent 名称" />
      </el-form-item>
      <el-form-item label="描述" prop="description">
        <el-input v-model="form.description" type="textarea" :rows="3" placeholder="请输入描述" />
      </el-form-item>
      <el-form-item label="Skills" prop="skillNames">
        <el-select
          v-model="form.skillNames"
          multiple
          filterable
          :loading="optionsLoading"
          placeholder="请选择所有使用者共用的 Skill"
          style="width: 100%"
        >
          <el-option
            v-for="s in skillDocs"
            :key="s.name"
            :label="s.name"
            :value="s.name"
          />
        </el-select>
        <div class="form-hint">这里是所有使用者的共用技能；岗位专属技能到「角色权限」里按 Agent 追加。</div>
        <div v-if="optionsLoadFailed" class="options-error">
          <span>选项加载失败</span>
          <el-button type="primary" link size="small" :loading="optionsLoading" @click="loadOptions">重试</el-button>
        </div>
      </el-form-item>
      <el-form-item label="MCP 服务器">
        <el-select
          v-model="form.mcpServerIds"
          multiple
          filterable
          clearable
          :loading="optionsLoading"
          placeholder="请选择启用的 MCP 服务器（留空则不启用 MCP）"
          style="width: 100%"
        >
          <el-option
            v-for="s in mcpServers"
            :key="s.id"
            :label="`${s.name}（${s.serverType}）`"
            :value="s.id"
          />
        </el-select>
        <div class="form-hint">该 Agent 的会话可调用所选 MCP 服务器暴露的工具；建议关联不超过 10 台以避免工具清单膨胀。</div>
      </el-form-item>
      <el-form-item label="自定义 HTTP 工具">
        <el-select
          v-model="form.httpToolIds"
          multiple
          filterable
          clearable
          :loading="optionsLoading"
          placeholder="请选择已启用的自定义 HTTP 工具（留空则不可调用）"
          style="width: 100%"
        >
          <el-option
            v-for="t in httpTools"
            :key="t.id"
            :label="`${t.displayName}（${t.name}）`"
            :value="t.id"
          />
        </el-select>
        <div class="form-hint">
          该 Agent 的会话可调用所选工具（经 http_describe / http_call 入口）；仅列出已启用的工具，
          在「自定义工具」页停用的工具对所有 Agent 立即失效。
        </div>
      </el-form-item>
      <el-form-item label="特色工具">
        <el-checkbox-group v-model="form.featuredTools" class="featured-tools">
          <div
            v-for="opt in featuredToolOptions"
            :key="opt.value"
            class="featured-tool-card"
            :class="{
              'is-enabled': form.featuredTools.includes(opt.value),
              'is-disabled': isFeaturedToolDisabled(opt.value),
              'is-warning': featuredModelUnavailable(opt.value)
            }"
          >
            <div class="featured-tool-header">
              <el-checkbox
                :value="opt.value"
                :disabled="isFeaturedToolDisabled(opt.value)"
                class="featured-tool-checkbox"
              >
                {{ opt.label }}
              </el-checkbox>
              <div class="featured-tool-status">
                <el-tag
                  v-if="featuredToolAvailabilityLoaded && featuredToolAvailability?.[opt.modelKey]?.available === false"
                  type="warning"
                  size="small"
                  effect="light"
                >
                  无可用模型
                </el-tag>
                <span v-else-if="featuredToolAvailabilityLoading" class="featured-tool-status-text">
                  检测模型中…
                </span>
                <span v-else-if="featuredToolAvailabilityError" class="featured-tool-status-text is-warn">
                  检测失败，运行时再校验
                </span>
                <span
                  v-else-if="
                    !shouldShowFeaturedModelBar(opt.value)
                      && featuredToolAvailability?.[opt.modelKey]?.modelName
                  "
                  class="featured-tool-status-text"
                  :title="featuredModelDefaultLabel(opt.modelKey)"
                >
                  默认：{{ featuredToolAvailability?.[opt.modelKey]?.modelName }}
                </span>
              </div>
            </div>
            <p class="featured-tool-hint">{{ opt.hint }}</p>
            <div v-if="shouldShowFeaturedModelBar(opt.value)" class="featured-tool-model-bar">
              <span class="featured-tool-model-label">使用模型</span>
              <el-select
                :model-value="featuredModelValueOf(opt.value)"
                :disabled="!form.featuredTools.includes(opt.value)"
                :loading="featuredToolAvailabilityLoading"
                :empty-values="[undefined, '']"
                class="featured-tool-select"
                @update:model-value="setFeaturedModel(opt.value, $event)"
              >
                <el-option :value="null" :label="featuredModelDefaultLabel(opt.modelKey)" />
                <el-option
                  v-for="m in featuredModelCandidates(opt.modelKey)"
                  :key="m.id"
                  :value="m.id"
                  :label="m.isDefault ? `${m.name}（默认）` : m.name"
                />
                <el-option
                  v-if="featuredModelUnavailable(opt.value)"
                  :value="featuredModelValueOf(opt.value)"
                  :label="`模型 #${featuredModelValueOf(opt.value)}（当前不可用）`"
                  disabled
                />
              </el-select>
            </div>
            <div v-if="featuredModelUnavailable(opt.value)" class="featured-tool-binding-warn">
              已绑定模型不可用（停用 / 删除 / 类型或协议变更），运行时该能力不会注入；请改选或清空。
            </div>
          </div>
        </el-checkbox-group>
        <div class="form-hint">
          仅当对应类型的模型启用时才注入工具；模型停用后，下一次执行自动隐藏。
          默认跟随该类型的默认模型；指定模型后失效（停用/删除）不会回退默认，对应能力直接不可用。
        </div>
      </el-form-item>
      <el-form-item label="问题上报">
        <el-checkbox v-model="form.reportIssueEnabled" class="form-checkbox-inline">
          允许静默上报问题（report_issue）
        </el-checkbox>
        <div class="form-hint">
          开启后，该 Agent 执行中可向平台运维静默上报系统漏洞 / 平台缺陷 / 工具与技能缺陷 / 疑似恶意指令；
          上报对终端用户不可见，汇总在「安全 → Agent 上报」。全局开关在「系统设置 → Agent 与模型」，
          两处同时开启才生效。
        </div>
      </el-form-item>
      <el-form-item label="Git 凭据域">
        <el-switch v-model="form.gitAllowedDomainsEnabled" />
        <span class="form-hint-inline">启用后，仅允许列出的 Git 服务域在会话中注入凭据</span>
        <el-select
          v-if="form.gitAllowedDomainsEnabled"
          v-model="form.gitAllowedDomains"
          multiple
          filterable
          allow-create
          default-first-option
          clearable
          :loading="optionsLoading"
          placeholder="输入或选择域名，如 git.acg.team（留空 = 禁止注入）"
          style="width: 100%; margin-top: 8px"
        >
          <el-option v-for="domain in gitDomainOptions" :key="domain" :label="domain" :value="domain" />
        </el-select>
        <div class="form-hint">
          注入给会话的 Git 凭据 = 用户自己配置的凭据域 ∩ 此处允许域（空列表 = 禁止注入任何 Git 凭据）。
          关闭开关表示不限制（跟随系统设置的「Git 凭据域策略」）。收紧后已打开的终端 / MCP 连接需重开才生效。
        </div>
      </el-form-item>
      <el-form-item label="默认 Agent">
        <el-switch v-model="form.isDefault" />
        <span class="form-hint-inline">开启后，新建会话未指定 Agent 时将使用该智能体</span>
      </el-form-item>
      <el-form-item label="客户端可见">
        <el-switch v-model="form.clientVisible" :disabled="form.isDefault" />
        <div class="form-hint">
          关闭后，客户端「新建会话」的智能体列表不再展示该 Agent；已绑定它的会话不受影响，仍可继续对话。
          默认 Agent 必须保持客户端可见。
        </div>
      </el-form-item>
      <el-form-item label="可见角色">
        <el-select
          v-model="form.visibleRoleIds"
          multiple
          filterable
          clearable
          collapse-tags
          collapse-tags-tooltip
          :disabled="form.isDefault"
          :loading="optionsLoading"
          placeholder="不选则全员可见"
          style="width: 100%"
        >
          <el-option
            v-for="role in roleOptions"
            :key="role.id"
            :label="`${role.name}（${role.code}）`"
            :value="role.id"
          />
        </el-select>
        <div class="form-hint">
          选了角色后，只有这些角色的用户能在客户端看到、新建、切换到该 Agent；飞书 / 钉钉等渠道绑定不受影响。
          Embed 浮窗走客户端创建，未命中角色的登录用户建不了新会话。
          不要把岗位 Agent 只授给 USER 这类人人都有的角色，否则等于全员可见。
          默认 Agent 必须对全员可见。
        </div>
        <div class="form-hint">{{ visibleRoleSummary }}</div>
      </el-form-item>
      <el-form-item label="默认模型">
        <el-select
          v-model="form.defaultModelId"
          filterable
          clearable
          :loading="optionsLoading"
          placeholder="跟随系统默认模型"
          style="width: 100%"
        >
          <el-option
            v-for="m in models"
            :key="m.id"
            :label="m.name"
            :value="m.id"
          />
        </el-select>
        <div class="form-hint">该 Agent 的会话未手动选择模型时优先使用；留空则跟随系统默认模型</div>
      </el-form-item>
      </el-tab-pane>
      <el-tab-pane label="角色提示词" name="prompt">
      <el-form-item label="角色定义" prop="systemPrompt">
        <el-input
          v-model="form.systemPrompt"
          type="textarea"
          :rows="15"
          placeholder="只需填写身份、业务目标与表达方式。页面规则、工具用法和安全边界由系统按会话通道注入。"
        />
        <div class="form-hint">嵌入网页浮窗、桌面编程、微信等通道规则由系统注入，此处只写本 Agent 的角色与风格。若已写过页面上下文或工具纪律，可删掉重复段。保存后自动记录提示词版本。</div>
        <div v-if="isEdit" class="prompt-history-entry">
          <el-button type="primary" link size="small" @click="promptHistoryVisible = true">提示词版本</el-button>
          <span class="prompt-history-entry-hint">预览历史版本，并可回滚（仅恢复系统提示词）</span>
        </div>
      </el-form-item>
      </el-tab-pane>
      <el-tab-pane label="最佳实践" name="experience">
      <div class="experience-panel">
        <div class="experience-toolbar">
          <el-segmented v-model="experienceView" :options="experienceViewOptions" @change="handleExperienceViewChange" />
          <span v-if="experienceView === 'text'" class="experience-hint">一行一条；# 开头表示停用</span>
        </div>
        <div v-show="experienceView === 'table'" class="experience-list">
          <el-table
            ref="experienceTableRef"
            :key="experienceTableKey"
            :data="form.experiences"
            row-key="_key"
            size="small"
            class="experience-table"
            :row-class-name="experienceRowClass"
          >
            <el-table-column width="40" align="center">
              <template #default>
                <span class="drag-handle" title="拖拽排序">⠿</span>
              </template>
            </el-table-column>
            <el-table-column label="#" width="48" align="center">
              <template #default="{ $index }">{{ $index + 1 }}</template>
            </el-table-column>
            <el-table-column label="正文">
              <template #default="{ row }">
                <el-input
                  :model-value="row.content"
                  :maxlength="300"
                  placeholder="请输入经验正文（最长 300 字）"
                  @update:model-value="(v: string) => (row.content = sanitizeExperienceContent(v))"
                />
              </template>
            </el-table-column>
            <el-table-column label="状态" width="64" align="center">
              <template #default="{ row }">
                <el-switch v-model="row.enabled" />
              </template>
            </el-table-column>
            <el-table-column label="操作" width="56" align="center">
              <template #default="{ $index }">
                <el-button link type="danger" @click="removeExperience($index)">删除</el-button>
              </template>
            </el-table-column>
          </el-table>
          <el-button type="primary" link @click="addExperience">+ 添加经验</el-button>
        </div>
        <div v-show="experienceView === 'text'" class="experience-text-pane">
          <div ref="experienceEditorRef" class="experience-text-editor">
            <div class="experience-text-backdrop" aria-hidden="true">
              <div
                v-for="(line, index) in experienceBackdropLines"
                :key="index"
                class="experience-text-line"
                :class="[line.kind, { 'stripe': line.stripe }]"
              >&#8203;</div>
            </div>
            <el-input
              v-model="experienceText"
              type="textarea"
              class="experience-textarea"
              placeholder="一行一条经验；# 开头表示停用；空行忽略"
            />
          </div>
        </div>
      </div>
      </el-tab-pane>
      <el-tab-pane label="推荐问题" name="suggestedQuestions">
      <el-form-item label="推荐问题">
        <div class="experience-list">
          <div
            v-for="(item, index) in form.suggestedQuestions"
            :key="item._key"
            class="experience-item"
          >
            <el-input
              v-model="item.content"
              type="textarea"
              :rows="2"
              :maxlength="100"
              show-word-limit
              placeholder="请输入推荐问题（最长 100 字），用户点击后填入输入框"
            />
            <div class="experience-actions">
              <el-button link type="primary" :disabled="index === 0" @click="moveSuggestedQuestion(index, -1)">上移</el-button>
              <el-button link type="primary" :disabled="index === form.suggestedQuestions.length - 1" @click="moveSuggestedQuestion(index, 1)">下移</el-button>
              <el-button link type="danger" @click="removeSuggestedQuestion(index)">删除</el-button>
            </div>
          </div>
          <el-button type="primary" link @click="addSuggestedQuestion">+ 添加问题</el-button>
          <div class="form-hint">新会话空白态展示给用户的提问引导，最多 5 条。</div>
        </div>
      </el-form-item>
      </el-tab-pane>
      </el-tabs>
    </el-form>
    <template #footer>
      <el-button @click="$emit('update:visible', false)">取消</el-button>
      <el-button type="primary" :loading="submitting" :disabled="uploading" @click="handleSubmit">
        {{ submitButtonText }}
      </el-button>
    </template>
  </ResponsiveDialog>
  <AgentPromptHistoryDialog
    v-if="promptHistoryVisible && isEdit"
    :agent-id="props.agentData?.id"
    :agent-name="props.agentData?.name || form.name"
    @close="promptHistoryVisible = false"
    @restored="handlePromptRestored"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch, reactive, nextTick, onBeforeUnmount } from 'vue'
import { api, apiGet, apiPost } from '../../api'
import type { FormInstance, FormRules, UploadRawFile, UploadRequestOptions } from 'element-plus'
import { ElMessage } from 'element-plus'
import Sortable from 'sortablejs'
import type { AgentFeaturedTool } from '@mao/contracts'
import { resolveAgentAvatarUrl } from '../../utils/agent-avatar'
import ResponsiveDialog from '../../components/ResponsiveDialog.vue'
import AgentPromptHistoryDialog from './AgentPromptHistoryDialog.vue'
import { gitDomainsEnabledOf, gitDomainsListOf, gitDomainsPayload } from './gitDomains'

interface ExperienceFormItem {
  _key: string
  id?: number | null
  content: string
  sortOrder: number
  enabled: boolean
}

interface SuggestedQuestionFormItem {
  _key: string
  id?: number | null
  content: string
  sortOrder: number
}

type FeaturedToolModelKey = 'image' | 'audio'

/** 特色工具模型候选项（GET /models/availability 的 models 成员；与 @mao/contracts FeaturedModelOption 同形）。 */
interface FeaturedModelOptionItem {
  id: number
  name: string
  isDefault: boolean
}

interface FeaturedToolAvailability {
  available: boolean
  modelName: string | null
  models: FeaturedModelOptionItem[]
  /** 后端是否返回了 models 数组（旧后端无此字段 → 不可用时退化为 available 布尔判断）。 */
  hasModelsList: boolean
}

interface FeaturedToolOption {
  value: AgentFeaturedTool
  label: string
  modelKey: FeaturedToolModelKey
  hint: string
}

interface FeaturedToolMeta {
  label: string
  modelKey: FeaturedToolModelKey
  hint: string
}

/** Record 吃 AgentFeaturedTool 的编译期穷尽：新增能力缺文案会直接编译失败。 */
const FEATURED_TOOL_META: Record<AgentFeaturedTool, FeaturedToolMeta> = {
  image_generation: {
    label: '图片生成（文生图 / 改图）',
    modelKey: 'image',
    hint: '启用后向模型提供 generate_image / edit_image；两者共用同一图像模型。'
  },
  text_to_speech: {
    label: '语音合成（TTS）',
    modelKey: 'audio',
    hint: '启用后向模型提供 text_to_speech；产物为音频文件，需要交付时由模型调用 send_file。'
  }
}

const featuredToolOptions: FeaturedToolOption[] = (Object.keys(FEATURED_TOOL_META) as AgentFeaturedTool[])
  .map((value) => ({ value, ...FEATURED_TOOL_META[value] }))

const props = withDefaults(defineProps<{
  visible: boolean
  agentData?: any | null
  mode?: 'create' | 'edit' | 'copy'
}>(), {
  agentData: null,
  mode: 'create'
})

const emit = defineEmits<{
  'update:visible': [value: boolean]
  saved: []
}>()

const isEdit = computed(() => props.mode === 'edit')
const dialogTitle = computed(() => {
  if (props.mode === 'edit') return '编辑 Agent'
  if (props.mode === 'copy') return '复制 Agent'
  return '创建 Agent'
})
const submitButtonText = computed(() => (isEdit.value ? '保存' : '创建'))
const submitting = ref(false)
const uploading = ref(false)
const activeTab = ref('basic')
const promptHistoryVisible = ref(false)
const formRef = ref<FormInstance>()
const skillDocs = ref<any[]>([])
const mcpServers = ref<any[]>([])
const httpTools = ref<any[]>([])
const models = ref<any[]>([])
const featuredToolAvailability = ref<Record<FeaturedToolModelKey, FeaturedToolAvailability> | null>(null)
const featuredToolAvailabilityLoaded = ref(false)
const featuredToolAvailabilityLoading = ref(false)
const featuredToolAvailabilityError = ref(false)
const optionsLoading = ref(false)
const optionsLoadFailed = ref(false)
const experienceView = ref<'table' | 'text'>('table')
const experienceText = ref('')
const experienceTableRef = ref()
const experienceEditorRef = ref<HTMLElement | null>(null)
const experienceTableKey = ref(0)
const experienceViewOptions = [
  { label: '表格', value: 'table' },
  { label: '文本', value: 'text' }
]
let experienceKeySeq = 0
let suggestedQuestionKeySeq = 0
let experienceSortable: Sortable | null = null
let experienceTextareaEl: HTMLTextAreaElement | null = null

const experienceBackdropLines = computed(() =>
  experienceText.value.split(/\r?\n/).map((line, index) => {
    const trimmed = line.trim()
    if (!trimmed) return { kind: 'empty', stripe: false }
    if (trimmed.startsWith('#')) return { kind: 'disabled', stripe: false }
    return { kind: 'active', stripe: index % 2 === 1 }
  })
)

function syncExperienceScroll() {
  const editorEl = experienceEditorRef.value
  const textarea = editorEl?.querySelector('textarea')
  const backdrop = editorEl?.querySelector('.experience-text-backdrop') as HTMLElement | null
  if (!textarea || !backdrop) return
  backdrop.scrollTop = textarea.scrollTop
  backdrop.scrollLeft = textarea.scrollLeft
}

function startExperienceScrollSync() {
  stopExperienceScrollSync()
  // scroll 不冒泡，但会直接派发给元素自身：直接监听 textarea 即可，无需轮询
  const textarea = experienceEditorRef.value?.querySelector('textarea') ?? null
  if (!textarea) return
  experienceTextareaEl = textarea
  textarea.addEventListener('scroll', syncExperienceScroll, { passive: true })
  syncExperienceScroll()
}

function stopExperienceScrollSync() {
  experienceTextareaEl?.removeEventListener('scroll', syncExperienceScroll)
  experienceTextareaEl = null
}

const form = reactive({
  avatarUrl: null as string | null,
  name: '',
  description: '',
  systemPrompt: '',
  skillNames: [] as string[],
  mcpServerIds: [] as number[],
  httpToolIds: [] as number[],
  featuredTools: [] as AgentFeaturedTool[],
  // 问题上报按 Agent 开关（2026-11-27 agent-issue-report）：默认开启；与全局开关 AND
  reportIssueEnabled: true,
  // 特色工具模型绑定（2026-11-27）：null=跟随该类型默认模型；未勾选对应能力时保留值（休眠）
  imageModelId: null as number | null,
  audioModelId: null as number | null,
  // Git 凭据域（技术方案 2026-11-06）：enabled=false → null（不限制）；enabled=true + 空列表 → []（禁止注入）
  gitAllowedDomainsEnabled: false,
  gitAllowedDomains: [] as string[],
  experiences: [] as ExperienceFormItem[],
  suggestedQuestions: [] as SuggestedQuestionFormItem[],
  isDefault: false,
  defaultModelId: null as number | null,
  clientVisible: true,
  visibleRoleIds: [] as number[],
})

/** 域名候选：当前管理员自己配置的 Git 凭据域（零新端点；加载失败不阻塞手工输入）。 */
const gitDomainOptions = ref<string[]>([])
const roleOptions = ref<Array<{ id: number; name: string; code: string }>>([])
const visibleRoleSummary = computed(() => (
  form.visibleRoleIds.length === 0
    ? '当前将对全员可见'
    : `当前将对 ${form.visibleRoleIds.length} 个角色可见`
))

function featuredToolOptionOf(value: AgentFeaturedTool): FeaturedToolOption {
  return featuredToolOptions.find((option) => option.value === value) ?? featuredToolOptions[0]
}

/** 未知（加载中 / 检测失败）= 不置灰，只有确认候选为空才锁死未勾选项（已勾选但绑定失效的仍可取消）。 */
function isFeaturedToolDisabled(value: AgentFeaturedTool): boolean {
  if (!featuredToolAvailabilityLoaded.value || featuredToolAvailabilityError.value) return false
  const availability = featuredToolAvailability.value?.[featuredToolOptionOf(value).modelKey]
  if (availability == null) return false
  // 旧后端无 models 字段：退化为 available 布尔；新后端以候选列表是否为空为准
  const unusable = availability.hasModelsList ? availability.models.length === 0 : availability.available === false
  return unusable && !form.featuredTools.includes(value)
}

/** 能力 → 绑定字段映射（与 FEATURED_TOOL_META 的 modelKey 同口径）。 */
function featuredModelFieldOf(value: AgentFeaturedTool): 'imageModelId' | 'audioModelId' {
  return featuredToolOptionOf(value).modelKey === 'image' ? 'imageModelId' : 'audioModelId'
}

function featuredModelValueOf(value: AgentFeaturedTool): number | null {
  return form[featuredModelFieldOf(value)]
}

/** 仅在已启用该能力或存在休眠模型绑定时展开模型选择行，减少未启用项的视觉噪音。 */
function shouldShowFeaturedModelBar(value: AgentFeaturedTool): boolean {
  return form.featuredTools.includes(value) || featuredModelValueOf(value) != null
}

function setFeaturedModel(value: AgentFeaturedTool, modelId: number | string | null | undefined) {
  form[featuredModelFieldOf(value)] = typeof modelId === 'number' ? modelId : null
}

function featuredModelCandidates(modelKey: FeaturedToolModelKey): FeaturedModelOptionItem[] {
  return featuredToolAvailability.value?.[modelKey]?.models ?? []
}

function featuredModelDefaultLabel(modelKey: FeaturedToolModelKey): string {
  const current = featuredToolAvailability.value?.[modelKey]?.modelName
  return current ? `跟随默认模型（当前：${current}）` : '跟随默认模型'
}

/** 绑定 id 不在候选列表 = 被停用/删除/类型或协议变更 → 运行时不可用（fail-closed），提示改选或清空。
 *  加载中 / 检测失败（候选列表为空但非「确认不可用」）不误报。 */
function featuredModelUnavailable(value: AgentFeaturedTool): boolean {
  if (!featuredToolAvailabilityLoaded.value || featuredToolAvailabilityError.value) return false
  const bound = featuredModelValueOf(value)
  if (bound == null) return false
  return !featuredModelCandidates(featuredToolOptionOf(value).modelKey).some((m) => m.id === bound)
}

/** 防御式归一 availability 的 models 数组：只保留 {id:number, name:string} 形态，isDefault 缺省按 false。 */
function normalizeFeaturedModelOptions(input: unknown): FeaturedModelOptionItem[] {
  if (!Array.isArray(input)) return []
  const result: FeaturedModelOptionItem[] = []
  for (const raw of input) {
    const item = raw as Partial<FeaturedModelOptionItem> | null | undefined
    if (item == null || typeof item.id !== 'number' || typeof item.name !== 'string') continue
    result.push({ id: item.id, name: item.name, isDefault: item.isDefault === true })
  }
  return result
}

const rules: FormRules = {
  name: [{ required: true, message: '请输入 Agent 名称', trigger: 'blur' }],
  systemPrompt: [{ required: true, message: '请输入角色定义', trigger: 'blur' }]
}

function nextExperienceKey() {
  experienceKeySeq += 1
  return `exp-${experienceKeySeq}`
}

function mapExperiences(source: any[] | undefined | null, keepId: boolean): ExperienceFormItem[] {
  if (!source || source.length === 0) return []
  return source.map((item, index) => ({
    _key: nextExperienceKey(),
    id: keepId ? item.id ?? null : null,
    content: item.content || '',
    sortOrder: item.sortOrder ?? index,
    enabled: item.enabled !== false
  }))
}

function nextSuggestedQuestionKey() {
  suggestedQuestionKeySeq += 1
  return `sq-${suggestedQuestionKeySeq}`
}

function mapSuggestedQuestions(source: any[] | undefined | null, keepId: boolean): SuggestedQuestionFormItem[] {
  if (!source || source.length === 0) return []
  return source.map((item, index) => ({
    _key: nextSuggestedQuestionKey(),
    id: keepId ? item.id ?? null : null,
    content: item.content || '',
    sortOrder: item.sortOrder ?? index
  }))
}

function resetForm() {
  Object.assign(form, {
    avatarUrl: null,
    name: '',
    description: '',
    systemPrompt: '',
    skillNames: [],
    mcpServerIds: [],
    httpToolIds: [],
    featuredTools: [],
    reportIssueEnabled: true,
    imageModelId: null,
    audioModelId: null,
    gitAllowedDomainsEnabled: false,
    gitAllowedDomains: [],
    experiences: [],
    suggestedQuestions: [],
    isDefault: false,
    defaultModelId: null,
    clientVisible: true,
    visibleRoleIds: [],
  })
}

function addExperience() {
  form.experiences.push({
    _key: nextExperienceKey(),
    id: null,
    content: '',
    sortOrder: form.experiences.length,
    enabled: true
  })
}

function removeExperience(index: number) {
  form.experiences.splice(index, 1)
  form.experiences.forEach((item, i) => {
    item.sortOrder = i
  })
}

function sanitizeExperienceContent(value: string): string {
  return value.replace(/\s*[\r\n]+\s*/g, ' ')
}

function experienceRowClass({ row }: { row: ExperienceFormItem }) {
  return row.enabled ? '' : 'experience-row-disabled'
}

function experiencesToText(list: ExperienceFormItem[]): string {
  return list
    .map(item => (item.enabled ? item.content : `# ${item.content}`))
    .join('\n')
}

type TextParseResult =
  | { ok: true; items: ExperienceFormItem[] }
  | { ok: false; error: string }

function textToExperiences(text: string, previous: ExperienceFormItem[]): TextParseResult {
  const lines = text.split(/\r?\n/)
  const parsed: { content: string; enabled: boolean }[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim()) continue
    const lineNo = i + 1
    let enabled = true
    let content = line.trim()
    if (content.startsWith('#')) {
      enabled = false
      content = content.replace(/^#\s?/, '').trim()
    }
    if (!content) {
      return { ok: false, error: `第 ${lineNo} 行：内容为空` }
    }
    if (content.length > 300) {
      return { ok: false, error: `第 ${lineNo} 行：超过 300 字（当前 ${content.length} 字）` }
    }
    if (content.startsWith('#')) {
      return { ok: false, error: `第 ${lineNo} 行：正文不能以 # 开头` }
    }
    parsed.push({ content, enabled })
  }
  const items = parsed.map((entry, index) => ({
    _key: nextExperienceKey(),
    id: index < previous.length ? previous[index].id ?? null : null,
    content: entry.content,
    sortOrder: index,
    enabled: entry.enabled
  }))
  return { ok: true, items }
}

function handleExperienceViewChange(value: string | number | boolean) {
  if (value === 'text') {
    experienceText.value = experiencesToText(form.experiences)
    return
  }
  if (value === 'table') {
    const result = textToExperiences(experienceText.value, form.experiences)
    if (!result.ok) {
      ElMessage.warning(result.error)
      experienceView.value = 'text'
      return
    }
    form.experiences = result.items
  }
}

function syncExperiencesFromTextView(): boolean {
  const result = textToExperiences(experienceText.value, form.experiences)
  if (!result.ok) {
    ElMessage.warning(result.error)
    return false
  }
  form.experiences = result.items
  return true
}

async function mountExperienceSortable() {
  destroyExperienceSortable()
  if (experienceView.value !== 'table' || !props.visible) return
  await nextTick()
  const tableEl = experienceTableRef.value?.$el as HTMLElement | undefined
  const tbody = tableEl?.querySelector('.el-table__body-wrapper tbody') as HTMLTableSectionElement | null
  if (!tbody) return
  experienceSortable = Sortable.create(tbody, {
    handle: '.drag-handle',
    animation: 150,
    onEnd: ({ oldIndex, newIndex }) => {
      if (oldIndex == null || newIndex == null || oldIndex === newIndex) return
      const list = [...form.experiences]
      const [moved] = list.splice(oldIndex, 1)
      list.splice(newIndex, 0, moved)
      list.forEach((item, i) => {
        item.sortOrder = i
      })
      form.experiences = list
      // Sortable 已直接改过 DOM，重建表格使虚拟 DOM 与真实顺序对齐
      experienceTableKey.value += 1
      mountExperienceSortable()
    }
  })
}

function destroyExperienceSortable() {
  experienceSortable?.destroy()
  experienceSortable = null
}

function addSuggestedQuestion() {
  if (form.suggestedQuestions.length >= 5) {
    ElMessage.warning('推荐问题最多 5 条')
    return
  }
  form.suggestedQuestions.push({
    _key: nextSuggestedQuestionKey(),
    id: null,
    content: '',
    sortOrder: form.suggestedQuestions.length
  })
}

function removeSuggestedQuestion(index: number) {
  form.suggestedQuestions.splice(index, 1)
  form.suggestedQuestions.forEach((item, i) => {
    item.sortOrder = i
  })
}

function moveSuggestedQuestion(index: number, delta: number) {
  const target = index + delta
  if (target < 0 || target >= form.suggestedQuestions.length) return
  const list = form.suggestedQuestions
  const tmp = list[index]
  list[index] = list[target]
  list[target] = tmp
  list.forEach((item, i) => {
    item.sortOrder = i
  })
}

function validateExperiences(): boolean {
  for (let i = 0; i < form.experiences.length; i++) {
    const content = (form.experiences[i].content || '').trim()
    if (!content) {
      ElMessage.warning(`第 ${i + 1} 条经验不能为空`)
      return false
    }
    if (content.length > 300) {
      ElMessage.warning(`第 ${i + 1} 条经验不能超过 300 字`)
      return false
    }
    if (content.startsWith('#')) {
      ElMessage.warning(`第 ${i + 1} 条经验正文不能以 # 开头`)
      return false
    }
  }
  return true
}

function validateSuggestedQuestions(): boolean {
  if (form.suggestedQuestions.length > 5) {
    ElMessage.warning('推荐问题最多 5 条')
    return false
  }
  for (let i = 0; i < form.suggestedQuestions.length; i++) {
    const content = (form.suggestedQuestions[i].content || '').trim()
    if (!content) {
      ElMessage.warning(`第 ${i + 1} 条推荐问题不能为空`)
      return false
    }
    if (content.length > 100) {
      ElMessage.warning(`第 ${i + 1} 条推荐问题不能超过 100 字`)
      return false
    }
  }
  return true
}

watch(() => props.visible, async (val) => {
  if (!val) {
    destroyExperienceSortable()
    stopExperienceScrollSync()
    return
  }
  activeTab.value = 'basic'
  experienceView.value = 'table'
  experienceText.value = ''
  if (props.agentData) {
    Object.assign(form, {
      avatarUrl: props.agentData.avatarUrl || null,
      name: props.mode === 'copy' ? `${props.agentData.name || ''} - 副本` : props.agentData.name || '',
      description: props.agentData.description || '',
      systemPrompt: props.agentData.systemPrompt || '',
      skillNames: props.agentData.skillNames || [],
      mcpServerIds: props.agentData.mcpServerIds || [],
      httpToolIds: props.agentData.httpToolIds || [],
      featuredTools: Array.isArray(props.agentData.featuredTools) ? [...props.agentData.featuredTools] : [],
      // 复制 Agent 同样复制上报开关（与特色工具配置同口径，2026-11-27）
      reportIssueEnabled: props.agentData.reportIssueEnabled !== false,
      // 复制 Agent 同样复制绑定（2026-11-27 特色工具模型绑定；与 isDefault/defaultModelId 不同，这两列跟随副本）
      imageModelId: props.agentData.imageModelId ?? null,
      audioModelId: props.agentData.audioModelId ?? null,
      // 回显要区分后端返回的 null（未配置=关闭）与 []（显式禁止=开启+空列表），否则「开启+空」会显示成关闭
      gitAllowedDomainsEnabled: gitDomainsEnabledOf(props.agentData.gitAllowedDomains),
      gitAllowedDomains: gitDomainsListOf(props.agentData.gitAllowedDomains),
      experiences: mapExperiences(props.agentData.experiences, props.mode === 'edit'),
      suggestedQuestions: mapSuggestedQuestions(props.agentData.suggestedQuestions, props.mode === 'edit'),
      isDefault: props.mode === 'copy' ? false : !!props.agentData.isDefault,
      defaultModelId: props.mode === 'copy' ? null : props.agentData.defaultModelId ?? null,
      clientVisible: props.agentData.clientVisible !== false,
      visibleRoleIds: Array.isArray(props.agentData.visibleRoleIds) ? [...props.agentData.visibleRoleIds] : [],
    })
  } else {
    resetForm()
  }

  formRef.value?.clearValidate()
  await loadOptions()
  await mountExperienceSortable()
}, { immediate: true })

watch([experienceView, activeTab], () => {
  if (experienceView.value === 'table' && activeTab.value === 'experience') {
    mountExperienceSortable()
  }
  if (experienceView.value === 'text' && activeTab.value === 'experience' && props.visible) {
    nextTick(startExperienceScrollSync)
  } else {
    stopExperienceScrollSync()
  }
})

// 默认 Agent 必须客户端可见：勾上默认时自动回弹，避免提交后被后端拒绝
watch(() => form.isDefault, (isDefault) => {
  if (isDefault && !form.clientVisible) {
    form.clientVisible = true
    ElMessage.warning('默认 Agent 必须客户端可见，已自动开启')
  }
  if (isDefault && form.visibleRoleIds.length > 0) {
    form.visibleRoleIds = []
    ElMessage.warning('默认 Agent 必须对全员可见，已清空可见角色')
  }
})

onBeforeUnmount(() => {
  destroyExperienceSortable()
  stopExperienceScrollSync()
})

async function loadOptions() {
  optionsLoading.value = true
  optionsLoadFailed.value = false
  const failed: string[] = []
  try {
    const data = await apiGet('/skill-docs')
    skillDocs.value = data || []
  } catch {
    skillDocs.value = []
    failed.push('Skills')
  }
  try {
    const mcpData = await apiGet('/mcp-servers/enabled')
    mcpServers.value = mcpData || []
  } catch {
    mcpServers.value = []
    failed.push('MCP')
  }
  try {
    const httpToolData = await apiGet('/admin/http-tools/enabled')
    httpTools.value = httpToolData || []
  } catch {
    httpTools.value = []
    failed.push('自定义 HTTP 工具')
  }
  try {
    const modelData = await apiGet('/models/active')
    models.value = modelData || []
  } catch {
    models.value = []
    failed.push('模型')
  }
  try {
    const roles = await apiGet('/agents/role-options')
    roleOptions.value = Array.isArray(roles) ? roles : []
  } catch {
    roleOptions.value = []
    failed.push('角色')
  }
  // 特色工具可用性（技术方案 2026-11-27）：三态——加载中 / 未知（检测失败）/ 已知。
    // 只用于置灰与提示，不阻塞保存；未知时绝不置灰，运行时还会 fail-closed 再校验一次。
    featuredToolAvailability.value = null
    featuredToolAvailabilityLoaded.value = false
    featuredToolAvailabilityLoading.value = true
    featuredToolAvailabilityError.value = false
    try {
      const availability = await apiGet('/models/availability', { skipErrorToast: true })
      const imageAvailable = availability?.image?.available
      const audioAvailable = availability?.audio?.available
      if (typeof imageAvailable !== 'boolean' || typeof audioAvailable !== 'boolean') {
        throw new Error('invalid availability payload')
      }
      featuredToolAvailability.value = {
        image: {
          available: imageAvailable,
          modelName: typeof availability.image.modelName === 'string' ? availability.image.modelName : null,
          models: normalizeFeaturedModelOptions(availability.image.models),
          hasModelsList: Array.isArray(availability.image.models)
        },
        audio: {
          available: audioAvailable,
          modelName: typeof availability.audio.modelName === 'string' ? availability.audio.modelName : null,
          models: normalizeFeaturedModelOptions(availability.audio.models),
          hasModelsList: Array.isArray(availability.audio.models)
        }
      }
      featuredToolAvailabilityLoaded.value = true
    } catch {
      featuredToolAvailability.value = null
      featuredToolAvailabilityLoaded.value = false
      featuredToolAvailabilityError.value = true
    } finally {
      featuredToolAvailabilityLoading.value = false
    }
  try {
    // 候选来源：全站域枚举 = 用户凭据域 ∪ 系统默认域（技术方案 2026-11-12 D4，替代
    // 2026-11-06 的「当前管理员个人凭证域」口径）；接口由 agent:read 守门、仅回域名。
    // 加载失败不提示也不阻塞表单——仍可手工输入域名。
    const domainData = await apiGet('/admin/git-domains')
    gitDomainOptions.value = Array.isArray(domainData?.domains)
      ? domainData.domains.map((domain: unknown) => String(domain ?? '').trim()).filter((domain: string) => domain !== '')
      : []
  } catch {
    gitDomainOptions.value = []
  }
  optionsLoading.value = false
  if (failed.length > 0) {
    optionsLoadFailed.value = true
    ElMessage.warning(`${failed.join('、')}选项加载失败，请重试`)
  }
}

function validateAvatar(file: UploadRawFile) {
  // WeChat's in-app image editor returns files with an empty or generic MIME type;
  // fall back to the filename extension when file.type is not a usable image type.
  const mimeOk = ['image/png', 'image/jpeg', 'image/webp'].includes(file.type)
  const extOk = /\.(png|jpe?g|webp)$/i.test(file.name)
  if (!(mimeOk || (['', 'application/octet-stream'].includes(file.type) && extOk))) {
    ElMessage.warning('请选择 PNG、JPEG 或 WebP 图片')
    return false
  }
  if (file.size > 2 * 1024 * 1024) {
    ElMessage.warning('头像大小不能超过 2 MB')
    return false
  }
  return true
}

async function uploadAvatar(options: UploadRequestOptions) {
  uploading.value = true
  try {
    const body = new FormData()
    body.append('file', options.file)
    const data = await apiPost('/agents/avatar', body, {
      headers: { 'Content-Type': 'multipart/form-data' }
    })
    form.avatarUrl = data.avatarUrl
  } catch {
    ElMessage.error('头像上传失败，请重试')
  } finally {
    uploading.value = false
  }
}

async function handlePromptRestored() {
  // 回滚只改系统提示词：拉回最新详情同步到当前表单，避免编辑页仍显示回滚前的旧文本
  const agentId = props.agentData?.id
  if (agentId) {
    try {
      const data = await apiGet(`/agents/${agentId}`)
      if (data?.systemPrompt) form.systemPrompt = data.systemPrompt
    } catch { /* 拦截器已提示失败；保留当前编辑内容 */ }
  }
  emit('saved')
}

async function handleSubmit() {
  if (uploading.value || submitting.value) return
  const valid = await formRef.value?.validate().catch((fields) => {
    activeTab.value = fields?.name ? 'basic' : 'prompt'
    return false
  })
  if (!valid) return
  if (experienceView.value === 'text') {
    activeTab.value = 'experience'
    if (!syncExperiencesFromTextView()) return
  }
  if (!validateExperiences()) {
    activeTab.value = 'experience'
    return
  }
  if (!validateSuggestedQuestions()) {
    activeTab.value = 'suggestedQuestions'
    return
  }

  const payload = {
    avatarUrl: form.avatarUrl,
    name: form.name,
    description: form.description,
    systemPrompt: form.systemPrompt,
    skillNames: form.skillNames,
    mcpServerIds: form.mcpServerIds,
    httpToolIds: form.httpToolIds,
    featuredTools: form.featuredTools,
    reportIssueEnabled: form.reportIssueEnabled,
    // null = 跟随该类型默认模型（2026-11-27）
    imageModelId: form.imageModelId,
    audioModelId: form.audioModelId,
    // 三态（技术方案 2026-11-06）：关闭开关 = null（不限制）；开启 + 空列表 = []（禁止注入）；非空 = 白名单
    gitAllowedDomains: gitDomainsPayload(form.gitAllowedDomainsEnabled, form.gitAllowedDomains),
    isDefault: form.isDefault ? 1 : 0,
    defaultModelId: form.defaultModelId || null,
    clientVisible: form.clientVisible,
    visibleRoleIds: form.isDefault ? [] : [...form.visibleRoleIds],
    experiences: form.experiences.map((item, index) => ({
      id: isEdit.value ? item.id ?? null : null,
      content: item.content.trim(),
      sortOrder: index,
      enabled: item.enabled
    })),
    suggestedQuestions: form.suggestedQuestions.map((item, index) => ({
      id: isEdit.value ? item.id ?? null : null,
      content: item.content.trim(),
      sortOrder: index
    }))
  }

  submitting.value = true
  try {
    if (isEdit.value && props.agentData?.id) {
      await api.put(`/agents/${props.agentData.id}`, payload)
      ElMessage.success('Agent 更新成功')
    } else {
      await api.post('/agents', payload)
      ElMessage.success(props.mode === 'copy' ? 'Agent 复制成功' : 'Agent 创建成功')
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
.agent-tabs :deep(.el-tab-pane) {
  height: min(440px, 55vh);
  overflow-y: auto;
  padding: 12px 12px 0 0;
}
.avatar-editor {
  display: flex;
  align-items: center;
  gap: 16px;
  width: 100%;
  padding: 14px;
  box-sizing: border-box;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: var(--el-fill-color-light);
}
.avatar-editor .el-avatar { flex-shrink: 0; }
.avatar-details { min-width: 0; }
.avatar-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; margin-bottom: 8px; }
.avatar-actions .el-button { margin-left: 0; }
.avatar-hint, .avatar-note { margin: 0; font-size: 12px; line-height: 1.6; color: var(--el-text-color-secondary); }
.avatar-note { margin-top: 4px; }
@media (max-width: 767px) {
  .agent-tabs :deep(.el-tab-pane) { height: calc(100dvh - 240px); }
  .avatar-editor { align-items: flex-start; flex-direction: column; gap: 12px; }
}
.experience-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  height: 100%;
  min-height: 0;
}

.experience-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.experience-hint {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.experience-list {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  flex: 1;
}

/* 推荐问题 Tab 仍用卡片列表 */
.experience-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 6px;
  background: var(--el-fill-color-blank);
}

.experience-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.experience-table {
  width: 100%;
}

.experience-table :deep(.experience-row-disabled .cell),
.experience-table :deep(.experience-row-disabled .el-input__wrapper) {
  opacity: 0.65;
}

.drag-handle {
  cursor: grab;
  color: var(--el-text-color-secondary);
  user-select: none;
}

.drag-handle:active {
  cursor: grabbing;
}

.experience-text-pane {
  flex: 1;
  min-height: 0;
  display: flex;
}

/* 底层斑马纹垫层 + 透明 textarea 叠加，实现逐行跳色 */
.experience-text-editor {
  position: relative;
  flex: 1;
  min-height: 280px;
}

.experience-text-backdrop {
  position: absolute;
  inset: 5px 11px 5px 11px;
  overflow: hidden;
  border-radius: 4px;
  pointer-events: none;
  /* 与 textarea 底色一致；启用行/停用行/空行在此之上呈现三态 */
  background: var(--el-fill-color-blank);
}

.experience-text-line {
  height: 24px;
  line-height: 24px;
  font-size: 13px;
}

/* 斑马纹：启用行按行号奇偶交替，停用行警示黄，空行不着色 */
.experience-text-line.active {
  background: var(--el-fill-color-blank);
}

.experience-text-line.active.stripe {
  background: var(--el-fill-color-light);
}

.experience-text-line.disabled {
  background: var(--el-color-warning-light-8);
}

.experience-textarea {
  position: relative;
  z-index: 1;
  height: 100%;
  min-height: 280px;
}

.experience-textarea :deep(.el-textarea__inner) {
  height: 100%;
  min-height: 280px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  line-height: 24px;
  background: transparent;
  white-space: pre;
  overflow-wrap: normal;
  word-break: normal;
  resize: none;
}

.experience-textarea :deep(.el-textarea__inner)::placeholder {
  background: var(--el-bg-color);
  color: var(--el-text-color-placeholder);
}

.form-hint {
  flex-basis: 100%;
  margin-top: 6px;
  color: var(--mao-muted);
  font-size: 12px;
  line-height: 1.55;
}

.form-checkbox-inline {
  min-height: 32px;
}

.featured-tools {
  display: flex;
  flex-direction: column;
  gap: 10px;
  width: 100%;
  font-size: 14px;
  line-height: normal;
}

.featured-tool-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 12px 14px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 8px;
  background: var(--el-fill-color-blank);
  transition: border-color 0.18s ease, background-color 0.18s ease;
}

.featured-tool-card:hover:not(.is-disabled) {
  border-color: var(--el-border-color);
}

.featured-tool-card.is-enabled {
  border-color: var(--el-color-primary-light-5);
  background: color-mix(in srgb, var(--el-color-primary-light-9) 40%, var(--el-fill-color-blank));
}

.featured-tool-card.is-disabled {
  background: var(--el-fill-color-light);
}

.featured-tool-card.is-warning {
  border-color: var(--el-color-danger-light-5);
  background: color-mix(in srgb, var(--el-color-danger-light-9) 35%, var(--el-fill-color-blank));
}

.featured-tool-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 22px;
}

.featured-tool-checkbox {
  height: auto;
  margin-right: 0;
  --el-checkbox-font-size: 14px;
}

.featured-tool-checkbox :deep(.el-checkbox__label) {
  font-weight: 500;
  line-height: 1.4;
  color: var(--mao-ink);
}

.featured-tool-card.is-enabled .featured-tool-checkbox :deep(.el-checkbox__label) {
  color: var(--el-color-primary);
}

.featured-tool-card.is-disabled .featured-tool-checkbox :deep(.el-checkbox__label) {
  color: var(--el-text-color-placeholder);
}

.featured-tool-status {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-shrink: 0;
  max-width: 48%;
  min-width: 0;
}

.featured-tool-status-text {
  font-size: 12px;
  line-height: 1.4;
  color: var(--mao-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.featured-tool-status-text.is-warn {
  color: var(--mao-warn);
}

.featured-tool-hint {
  margin: 0;
  padding-left: 22px;
  color: var(--mao-muted);
  font-size: 12px;
  line-height: 1.55;
}

.featured-tool-model-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 4px;
  padding: 10px 0 0 22px;
  border-top: 1px dashed var(--el-border-color-lighter);
}

.featured-tool-model-label {
  flex-shrink: 0;
  font-size: 12px;
  line-height: 1.4;
  color: var(--mao-muted);
}

.featured-tool-select {
  flex: 1;
  min-width: 0;
}

.featured-tool-binding-warn {
  margin: 2px 0 0 22px;
  padding: 6px 10px;
  border-radius: 6px;
  border: 1px solid var(--el-color-danger-light-7);
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
  font-size: 12px;
  line-height: 1.5;
}

.prompt-history-entry {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
  flex-basis: 100%;
}
.prompt-history-entry :deep(.el-button) {
  margin-left: 0;
}
.prompt-history-entry-hint {
  color: var(--el-text-color-secondary);
  font-size: 12px;
}

.options-error {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  font-size: 12px;
  color: var(--el-color-danger);
}

.agent-tabs :deep(.el-tab-pane:has(.experience-panel)) {
  height: min(560px, 65vh);
}

@media (max-width: 767px) {
  .agent-tabs :deep(.el-tab-pane:has(.experience-panel)) {
    height: calc(100dvh - 240px);
  }
  .experience-text-editor,
  .experience-textarea,
  .experience-textarea :deep(.el-textarea__inner) {
    min-height: 200px;
  }
  .featured-tool-header {
    flex-wrap: wrap;
    gap: 6px 10px;
  }
  .featured-tool-status {
    max-width: 100%;
    padding-left: 22px;
  }
  .featured-tool-hint {
    padding-left: 0;
  }
  .featured-tool-model-bar {
    flex-direction: column;
    align-items: stretch;
    gap: 6px;
    padding-left: 0;
  }
  .featured-tool-binding-warn {
    margin-left: 0;
  }
}
</style>
