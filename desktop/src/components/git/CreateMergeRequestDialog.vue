<template>
  <el-dialog
    :model-value="visible"
    title="新建合并请求"
    width="min(520px, calc(100vw - 32px))"
    :close-on-click-modal="false"
    @close="$emit('close')"
  >
    <div class="mr-dialog-content">
      <!-- 未推送提示：ahead > 0 时差异可能不完整，可走既有推送流程 -->
      <div v-if="(aheadCount ?? 0) > 0" class="mr-unpushed">
        <span class="mr-unpushed-text">当前分支有 {{ aheadCount }} 个提交尚未推送，页面上的差异可能不完整</span>
        <el-tooltip :content="pushDisabledReason || '推送当前分支'" placement="top" :show-after="300">
          <span>
            <button
              class="mr-push-btn"
              :disabled="!!pushDisabledReason"
              aria-label="先推送当前分支"
              @click="$emit('push')"
            >先推送</button>
          </span>
        </el-tooltip>
      </div>

      <!-- 远端（只读）：upstream 的远端名；加载中 / 失败不下结论 -->
      <div class="mr-field">
        <span class="mr-label">远端</span>
        <span v-if="remotesLoading" class="mr-meta">读取远端列表中…</span>
        <template v-else-if="remotesError">
          <span class="mr-meta mr-error-text">{{ remotesError }}</span>
          <button class="mr-retry" aria-label="重试读取远端列表" @click="$emit('retry-remotes')">重试</button>
        </template>
        <span v-else-if="remoteName" class="mr-value">{{ remoteName }}</span>        <span v-else class="mr-meta">未找到远端 {{ upstreamRemote || 'origin' }} 的地址</span>
      </div>

      <!-- 源分支（只读）：upstream 去掉远端前缀；与本地名不同时附注 -->
      <div class="mr-field">
        <span class="mr-label">源分支</span>
        <span class="mr-value">{{ sourceBranch }}</span>
        <span v-if="sourceBranch !== localBranch" class="mr-meta">本地：{{ localBranch }}</span>
        <button class="mr-copy-btn" aria-label="复制分支名" @click="copyBranchName">复制分支名</button>
      </div>

      <!-- 目标分支：下拉（该远端的远端分支）或手动输入 -->
      <div class="mr-field">
        <span class="mr-label">目标分支</span>
        <template v-if="branchesLoading">
          <span class="mr-meta">读取分支列表中…</span>
        </template>
        <template v-else-if="branchesError">
          <span class="mr-meta mr-error-text">{{ branchesError }}</span>
          <button class="mr-retry" aria-label="重试读取分支列表" @click="$emit('retry-branches')">重试</button>
        </template>
        <template v-else-if="manualTarget">
          <input
            v-model="manualTargetName"
            type="text"
            class="mr-target-input"
            placeholder="输入目标分支名"
            aria-label="手动输入目标分支名"
          />
          <span v-if="manualTargetError" class="mr-meta mr-error-text">{{ manualTargetError }}</span>
          <button class="mr-retry" @click="switchToDropdown">改用列表选择</button>
        </template>
        <template v-else>
          <select v-model="targetBranch" class="mr-target-select" aria-label="选择目标分支">
            <option value="" disabled>请选择目标分支</option>
            <option v-for="name in targetCandidates" :key="name" :value="name">{{ name }}</option>
          </select>
          <button class="mr-retry" @click="switchToManual">手动输入</button>
        </template>
      </div>

      <!-- 地址预览 / 原因 -->
      <div class="mr-field">
        <span class="mr-label">地址</span>
        <input
          v-if="url"
          ref="urlInputRef"
          type="text"
          :value="url"
          readonly
          class="mr-url-input"
          aria-label="将打开的地址"
          @click="selectUrl"
        />
        <span v-else class="mr-meta">{{ urlUnavailableReason }}</span>
      </div>

      <!-- 托管平台（仅未识别时展开） -->
      <div v-if="showHostSettings" class="mr-host-settings">
        <div class="mr-field">
          <span class="mr-label">托管平台</span>
          <label v-for="option in kindOptions" :key="option.value" class="mr-radio">
            <input v-model="selectedKind" type="radio" :value="option.value" :name="`mr-kind-${uid}`" />
            {{ option.label }}
          </label>
          <label class="mr-radio">
            <input v-model="selectedKind" type="radio" value="" :name="`mr-kind-${uid}`" />
            自定义模板
          </label>
        </div>
        <div v-if="selectedKind === ''" class="mr-template-block">
          <input
            v-model="templateInput"
            type="text"
            class="mr-target-input mr-template-input"
            placeholder="https://git.corp.local/{path}/-/merge_requests/new?merge_request[source_branch]={source}&merge_request[target_branch]={target}"
            aria-label="自定义链接模板"
          />
          <span class="mr-meta">占位符：{host} {path} {source} {target}</span>
          <span v-if="templateError" class="mr-meta mr-error-text">{{ templateError }}</span>
        </div>
        <label class="mr-remember">
          <input v-model="rememberHost" type="checkbox" />
          记住此主机的设置
        </label>
      </div>
      <div v-else-if="hostOverrideApplied" class="mr-field">
        <span class="mr-meta">已按本机设置识别为 {{ hostOverrideLabel }}</span>
        <button class="mr-retry" aria-label="清除记住的平台设置" @click="clearHostOverride">清除</button>
      </div>
    </div>

    <template #footer>
      <div class="mr-dialog-footer">
        <el-button size="small" @click="$emit('close')">关闭</el-button>
        <el-tooltip :content="openDisabledReason || '在系统浏览器打开创建页'" placement="top" :show-after="300">
          <span>
            <el-button size="small" type="primary" :disabled="!!openDisabledReason" @click="openInBrowser">在浏览器中打开</el-button>
          </span>
        </el-tooltip>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElButton, ElDialog, ElMessage, ElTooltip } from 'element-plus'
import type { GitBranchInfo, GitRemoteInfo } from '../../types/git'
import { inferDefaultTargetBranch, splitUpstream } from '../../utils/git-manager'
import {
  buildMergeRequestUrl,
  clearMergeRequestOverride,
  detectMergeRequestKind,
  isUrlSafeRefName,
  loadMergeRequestOverrides,
  parseGitRemoteUrl,
  saveMergeRequestOverride,
  validateMergeRequestTemplate,
  type MergeRequestHostKind,
} from '../../utils/mergeRequestUrl'
import { copyText } from '../../utils/clipboard'
import { openExternalUrl } from '../../utils/capacitor'

const props = defineProps<{
  visible: boolean
  /** 当前本地分支名（源分支与它不同名时展示「本地：xxx」） */
  currentBranch?: string
  /** 当前分支的 upstream，如 origin/feature/login */
  upstream?: string
  /** 本地领先远端的提交数 */
  aheadCount?: number
  /** 状态条推送按钮的禁用原因（「先推送」同口径复用） */
  pushDisabledReason?: string
  branches: GitBranchInfo[]
  branchesLoading: boolean
  branchesError: string
  remotes: GitRemoteInfo[]
  remotesLoading: boolean
  remotesError: string
}>()

const emit = defineEmits<{
  close: []
  push: []
  'retry-branches': []
  'retry-remotes': []
}>()

const uid = Math.random().toString(36).slice(2, 8)

// ===== 由 upstream 派生的源分支与远端名（只读，不提供切换） =====
const upstreamInfo = computed(() => splitUpstream(props.upstream))
const upstreamRemote = computed(() => upstreamInfo.value?.remote ?? '')
const sourceBranch = computed(() => upstreamInfo.value?.branch ?? props.currentBranch ?? '')
const localBranch = computed(() => props.currentBranch ?? '')

/** upstream 指向的远端在已加载远端列表里的条目名（列表就绪且包含时才非空）。 */
const remoteName = computed(() => {
  if (props.remotesLoading || props.remotesError) return ''
  const name = upstreamRemote.value || 'origin'
  return props.remotes.some((r) => r.name === name) ? name : ''
})

// ===== 远端地址：固定取 upstream 远端的 fetchUrl（为空再用 pushUrl） =====
const remoteUrl = computed(() => {
  if (props.remotesLoading || props.remotesError) return ''
  const name = upstreamRemote.value || 'origin'
  const remote = props.remotes.find((r) => r.name === name)
  if (!remote) return ''
  return remote.fetchUrl || remote.pushUrl || ''
})

const parsedRemote = computed(() => parseGitRemoteUrl(remoteUrl.value))

// ===== 目标分支候选：同一远端的远端分支去掉前缀 =====
const targetCandidates = computed(() =>
  props.branches
    .filter((b) => b.isRemote && b.name.startsWith(`${upstreamRemote.value || 'origin'}/`))
    .map((b) => b.name.slice((upstreamRemote.value || 'origin').length + 1))
    .filter((name) => name && name !== 'HEAD'),
)

const manualTarget = ref(false)
const manualTargetName = ref('')
const targetBranch = ref('')
const manualTargetError = computed(() => {
  if (!manualTarget.value) return ''
  const name = manualTargetName.value.trim()
  if (!name) return '目标分支不能为空'
  if (!isUrlSafeRefName(name)) return '分支名含空白或非法字符'
  return ''
})

/** 生效的目标分支：手动模式取输入，列表模式取选择。 */
const effectiveTarget = computed(() => {
  if (manualTarget.value) return manualTargetName.value.trim()
  return targetBranch.value
})

function switchToManual() {
  manualTargetName.value = targetBranch.value
  manualTarget.value = true
}

function switchToDropdown() {
  manualTarget.value = false
  if (targetCandidates.value.includes(manualTargetName.value.trim())) {
    targetBranch.value = manualTargetName.value.trim()
  }
}

// ===== 主机识别与覆盖 =====
const rememberedOverride = ref<{ kind?: MergeRequestHostKind; template?: string } | null>(null)
const selectedKind = ref<string>('')
const templateInput = ref('')
const rememberHost = ref(true)

const hostKey = computed(() => parsedRemote.value?.host ?? '')
const builtinKind = computed(() => (hostKey.value ? detectMergeRequestKind(hostKey.value) : null))
const showHostSettings = computed(() => !!parsedRemote.value && !builtinKind.value && !rememberedOverride.value)
const hostOverrideApplied = computed(() => !!parsedRemote.value && !builtinKind.value && !!rememberedOverride.value)
const hostOverrideLabel = computed(() => {
  const override = rememberedOverride.value
  if (!override) return ''
  const labels: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', gitea: 'Gitea', bitbucket: 'Bitbucket' }
  if (override.kind) return labels[override.kind] ?? override.kind
  return '自定义模板'
})

const templateError = computed(() => validateMergeRequestTemplate(templateInput.value))

const effectiveOverride = computed(() => {
  if (builtinKind.value) return { kind: builtinKind.value }
  if (rememberedOverride.value) {
    if (rememberedOverride.value.kind) return { kind: rememberedOverride.value.kind }
    if (rememberedOverride.value.template) return { template: rememberedOverride.value.template }
  }
  if (selectedKind.value) return { kind: selectedKind.value as MergeRequestHostKind }
  if (templateInput.value && !templateError.value) return { template: templateInput.value }
  return null
})

// ===== 地址 =====
const url = computed(() => {
  if (!parsedRemote.value) return null
  const target = effectiveTarget.value
  if (!target) return null
  return buildMergeRequestUrl({
    remoteUrl: remoteUrl.value,
    source: sourceBranch.value,
    target,
    override: effectiveOverride.value,
  })
})

const urlUnavailableReason = computed(() => {
  if (props.remotesLoading || props.remotesError) return ''
  if (!remoteUrl.value) return '当前仓库没有可识别的远端地址'
  if (!parsedRemote.value) return '当前仓库没有可识别的远端地址'
  if (!effectiveTarget.value) return '请先选择目标分支'
  if (effectiveTarget.value === sourceBranch.value) return '目标分支不能与源分支相同'
  // 远端已识别但分支名过不了 URL 安全口径（含空格等）：与「未识别平台」区分，避免误导性死胡同
  if (!isUrlSafeRefName(sourceBranch.value)) return '源分支名含空白或非法字符，无法构造地址'
  if (!isUrlSafeRefName(effectiveTarget.value)) return '目标分支名含空白或非法字符，无法构造地址'
  return '未识别该托管平台，请指定平台类型或填写模板'
})

const openDisabledReason = computed(() => {
  if (!url.value) return urlUnavailableReason.value || '地址尚未就绪'
  return ''
})

function selectUrl() {
  urlInputRef.value?.select()
}

// ===== 打开与复制 =====
const urlInputRef = ref<HTMLInputElement>()

async function openInBrowser() {
  // Web 端 window.open 必须在点击调用栈内第一时间执行（openExternalUrl 内部如此），
  // 这里之前不得插入任何 await
  const target = url.value
  if (!target) return
  let ok = false
  try {
    ok = await openExternalUrl(target)
  } catch {
    ok = false
  }
  if (!ok) {
    ElMessage.warning('无法自动打开浏览器，请复制地址后手动打开')
    selectUrl()
  }
}

async function copyBranchName() {
  const ok = await copyText(sourceBranch.value)
  if (ok) {
    ElMessage.success('分支名已复制')
  } else {
    ElMessage.error('复制失败，请手动选择复制')
  }
}

function clearHostOverride() {
  if (hostKey.value) clearMergeRequestOverride(hostKey.value)
  rememberedOverride.value = null
  selectedKind.value = ''
  templateInput.value = ''
}

// ===== 弹窗打开时按当前 props 重算默认值 =====
watch(
  () => props.visible,
  (visible) => {
    if (!visible) return
    targetBranch.value = ''
    manualTarget.value = false
    manualTargetName.value = ''
    selectedKind.value = ''
    templateInput.value = ''
    rememberHost.value = true
    rememberedOverride.value = hostKey.value ? loadMergeRequestOverrides()[hostKey.value] ?? null : null
    // 目标分支默认值：候选到位后由下面的 watch 补（分支列表懒加载）
  },
  { immediate: true },
)

// 远端切换 / 候选变化 / 手动模式切换时重算默认目标
watch(
  [targetCandidates, manualTarget, () => props.visible],
  ([candidates, manual, visible]) => {
    if (!visible || manual) return
    if (targetBranch.value && candidates.includes(targetBranch.value)) return
    targetBranch.value = inferDefaultTargetBranch(candidates, sourceBranch.value)
  },
  { immediate: true },
)

// 记住主机设置：平台类型或模板变化时写覆盖表；取消勾选时撤销本会话写入的覆盖
const sessionSavedHost = ref('')
watch(
  [rememberHost, selectedKind, templateInput],
  ([remember, kind, tpl]) => {
    if (!remember || !hostKey.value || rememberedOverride.value) return
    if (kind) {
      saveMergeRequestOverride(hostKey.value, { kind: kind as MergeRequestHostKind })
      sessionSavedHost.value = hostKey.value
    } else if (tpl && !templateError.value) {
      saveMergeRequestOverride(hostKey.value, { template: tpl })
      sessionSavedHost.value = hostKey.value
    }
  },
)

// 本来就有历史记忆的覆盖走「清除」入口，取消勾选只撤销本会话写入的
watch(rememberHost, (remember) => {
  if (remember || !sessionSavedHost.value) return
  clearMergeRequestOverride(sessionSavedHost.value)
  sessionSavedHost.value = ''
})

const kindOptions: Array<{ value: MergeRequestHostKind; label: string }> = [
  { value: 'github', label: 'GitHub' },
  { value: 'gitlab', label: 'GitLab' },
  { value: 'gitea', label: 'Gitea' },
  { value: 'bitbucket', label: 'Bitbucket' },
]
</script>

<style scoped>
.mr-dialog-content {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.mr-unpushed {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-status-waiting-bg);
  color: var(--aw-status-waiting);
  font-size: var(--aw-text-fine);
}

.mr-unpushed-text {
  flex: 1;
  min-width: 0;
}

.mr-push-btn {
  flex-shrink: 0;
  border: 1px solid color-mix(in srgb, var(--aw-warning) 40%, transparent);
  border-radius: var(--aw-radius-sm);
  background: transparent;
  color: var(--aw-status-waiting);
  font-size: var(--aw-text-fine);
  padding: 2px 10px;
  cursor: pointer;
}

.mr-push-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.mr-field {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex-wrap: wrap;
  font-size: var(--aw-text-fine);
}

.mr-label {
  flex-shrink: 0;
  width: 60px;
  color: var(--aw-ink-muted-64);
}

.mr-value {
  color: var(--aw-ink);
  font-weight: 500;
  word-break: break-all;
}

.mr-meta {
  color: var(--aw-ink-muted-48);
  word-break: break-all;
}

.mr-error-text {
  color: var(--aw-danger);
}

.mr-retry {
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--aw-primary);
  cursor: pointer;
  font-size: var(--aw-text-fine);
}

.mr-copy-btn {
  flex-shrink: 0;
  margin-left: auto;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: transparent;
  color: var(--aw-ink-muted-64);
  font-size: var(--aw-text-fine);
  padding: 2px 10px;
  cursor: pointer;
}

.mr-copy-btn:hover {
  color: var(--aw-primary);
  border-color: var(--aw-primary);
}

.mr-target-select,
.mr-target-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  color: var(--aw-ink);
  font-size: var(--aw-text-fine);
}

.mr-target-input:focus,
.mr-url-input:focus {
  outline: none;
  border-color: var(--aw-primary);
}

.mr-url-input {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border: 1px solid var(--aw-divider-soft);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink);
  font-size: 12px;
  font-family: var(--aw-font-mono);
  cursor: text;
}

.mr-host-settings {
  padding: 10px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.mr-radio {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--aw-ink);
  cursor: pointer;
}

.mr-template-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-left: 68px;
}

.mr-template-input {
  width: 100%;
}

.mr-remember {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--aw-ink-muted-64);
  font-size: var(--aw-text-fine);
  cursor: pointer;
}

.mr-dialog-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
