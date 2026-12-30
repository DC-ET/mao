<template>
  <div class="workspace-chip-wrap">
    <el-popover
      v-if="!isMobile"
      v-model:visible="configVisible"
      trigger="click"
      :width="360"
      placement="top-start"
      popper-class="workspace-chip-popper"
      :show-arrow="false"
    >
      <template #reference>
        <button
          type="button"
          class="workspace-chip"
          :class="{ warn: needsAttention }"
          :disabled="disabled"
        >
          <el-icon :size="13">
            <WarningFilled v-if="needsAttention" />
            <FolderOpened v-else-if="executionMode === 'LOCAL'" />
            <Cloudy v-else />
          </el-icon>
          <span class="chip-label">{{ displayLabel }}</span>
          <el-icon class="chip-caret" :size="12"><ArrowDown /></el-icon>
        </button>
      </template>
      <WorkspacePanel @done="configVisible = false">
        <div class="ws-config">
          <div v-if="showExecMode" class="ws-exec-section" role="group" aria-label="执行位置">
            <div class="mode-seg">
              <button type="button" class="mode-btn" :class="{ active: executionMode === 'CLOUD' }" @click="switchMode('CLOUD')">
                <el-icon :size="12"><Cloudy /></el-icon> 云端
              </button>
              <button
                v-if="showLocalOption"
                type="button"
                class="mode-btn"
                :class="{ active: executionMode === 'LOCAL' }"
                :title="localButtonTitle"
                @click="switchMode('LOCAL')"
              >
                <el-icon :size="12"><Monitor /></el-icon> 本地
              </button>
            </div>
          </div>
          <WorkspaceConfigFields
            :execution-mode="executionMode"
            :workspace="workspace"
            :cloud-project-key="cloudProjectKey"
            :workspace-mode="workspaceMode"
            :git-clone-url="gitCloneUrl"
            :git-branch="gitBranch"
            :cloud-projects="cloudProjects"
            :local-workspaces="localWorkspaces"
            :agent-id="agentId"
            @update:cloud-project-key="onCloudProjectKeyChange"
            @update:workspace-mode="onWorkspaceModeChange"
            @update:git-clone-url="onGitCloneUrlChange"
            @update:git-branch="b => emit('update:gitBranch', b)"
            @update:git-choice="v => emit('update:gitChoice', v)"
            @update:workspace="w => emit('update:workspace', w)"
            @local-directory-picked="configVisible = false"
          />
        </div>
      </WorkspacePanel>
    </el-popover>

    <template v-else>
      <button
        type="button"
        class="workspace-chip"
        :class="{ warn: needsAttention }"
        :disabled="disabled"
        @click="openConfig"
      >
        <el-icon :size="13">
          <WarningFilled v-if="needsAttention" />
          <FolderOpened v-else-if="executionMode === 'LOCAL'" />
          <Cloudy v-else />
        </el-icon>
        <span class="chip-label">{{ displayLabel }}</span>
        <el-icon class="chip-caret" :size="12"><ArrowDown /></el-icon>
      </button>
      <!-- 底部抽屉自适应高度（技术方案 2026-12-05 §4.7）：size auto + 面板 max-height，
           不再写死 60vh 留半屏空白；「完成」在标题栏收起 -->
      <el-drawer
        v-model="configVisible"
        direction="btt"
        size="auto"
        title="工作区配置"
        :with-header="false"
        :append-to-body="true"
        class="workspace-ws-drawer"
      >
        <WorkspacePanel @done="configVisible = false">
          <div class="ws-config is-mobile">
            <div v-if="showExecMode" class="ws-exec-section" role="group" aria-label="执行位置">
              <div class="mode-seg">
                <button type="button" class="mode-btn" :class="{ active: executionMode === 'CLOUD' }" @click="switchMode('CLOUD')">
                  <el-icon :size="12"><Cloudy /></el-icon> 云端
                </button>
                <button
                  v-if="showLocalOption"
                  type="button"
                  class="mode-btn"
                  :class="{ active: executionMode === 'LOCAL' }"
                  :title="localButtonTitle"
                  @click="switchMode('LOCAL')"
                >
                  <el-icon :size="12"><Monitor /></el-icon> 本地
                </button>
              </div>
            </div>
            <WorkspaceConfigFields
              :execution-mode="executionMode"
              :is-mobile="true"
              :workspace="workspace"
              :cloud-project-key="cloudProjectKey"
              :workspace-mode="workspaceMode"
              :git-clone-url="gitCloneUrl"
              :git-branch="gitBranch"
              :cloud-projects="cloudProjects"
            :local-workspaces="localWorkspaces"
            :agent-id="agentId"
            @update:cloud-project-key="onCloudProjectKeyChange"
            @update:workspace-mode="onWorkspaceModeChange"
            @update:git-clone-url="onGitCloneUrlChange"
            @update:git-branch="b => emit('update:gitBranch', b)"
            @update:git-choice="v => emit('update:gitChoice', v)"
            @update:workspace="w => emit('update:workspace', w)"
            @local-directory-picked="configVisible = false"
            />
          </div>
        </WorkspacePanel>
      </el-drawer>
    </template>
  </div>
</template>

<script setup lang="ts">
import { isElectronClient as isElectronClientApi } from '../../utils/platform'
import { ref, computed } from 'vue'
import { ArrowDown, Cloudy, FolderOpened, Monitor, WarningFilled } from '@element-plus/icons-vue'
import {
  channelWorkspaceLabel,
  cloudWorkspaceIndicator,
  extractGitRepoSlug,
  isChannelWorkspacePath,
  isHttpsGitUrl,
  localWorkspaceLabel,
  sharedWorkspaceIdFromOptionValue,
  validateProjectSlug,
  workspaceTailLabel,
} from '../../utils/cloud-project'
import { channelLabelsVersion } from '../../utils/channel-labels'
import { sharedWorkspaceNamesVersion } from '../../utils/sharedWorkspaceNames'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import { useSessionStore, type CloudProject, type LocalWorkspaceSummary } from '../../stores/session'
import WorkspaceConfigFields from './WorkspaceConfigFields.vue'
import WorkspacePanel from './WorkspacePanel.vue'

const props = withDefaults(defineProps<{
  executionMode: string
  workspace?: string
  cloudProjectKey?: string
  projectKey?: string
  workspaceMode?: string
  gitCloneUrl?: string
  gitBranch?: string
  /** cloud-projects 列表；null=尚未就绪（面板显示骨架，技术方案 2026-12-05 §5.6） */
  cloudProjects?: CloudProject[] | null
  /** 已有本地工作区条目（技术方案 2026-11-17）：浏览器新建 LOCAL 的下拉与守卫数据源 */
  localWorkspaces?: LocalWorkspaceSummary[]
  isNewTask?: boolean
  disabled?: boolean
  isMobile?: boolean
  /** 新建态当前选中 Agent：通道私聊工作区的分组 key 按 Agent 区分，别名据此命中。 */
  agentId?: string | null
}>(), {
  workspace: '',
  cloudProjectKey: '',
  workspaceMode: 'new',
  gitCloneUrl: '',
  gitBranch: '',
  cloudProjects: null,
  localWorkspaces: () => [],
  isNewTask: false,
  disabled: false,
  isMobile: false,
  agentId: null,
})

const emit = defineEmits<{
  'update:executionMode': [mode: string]
  'update:workspace': [workspace: string]
  'update:cloudProjectKey': [key: string]
  'update:workspaceMode': [mode: string]
  'update:gitCloneUrl': [url: string]
  'update:gitBranch': [branch: string]
  /** Git 重名用户选择上抛（未选择时上层拦发送，见 ChatInput canSend） */
  'update:gitChoice': [value: 'reuse' | 'clone' | null]
}>()

const isElectronClientLocal = isElectronClientApi()
const configVisible = ref(false)

// 通道工作区（飞书/钉钉群/私聊）的展示名与任务面板分组别名保持一致：
// 用户在左侧重命名后，输入区芯片同步更新；无别名回落「飞书群2·oc_xxx」推导名。
const sessionStore = useSessionStore()
const { groupAliases, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()

/**
 * 执行位置段整段显隐（技术方案 2026-12-05 §4.7，解 P1-7）：仅 Electron 可挑本地目录、
 * 浏览器/安卓需已有本地工作区条目；两者皆无时隐藏整段，不再放点不动的死按钮。
 */
const showExecMode = computed(() => true)

/** 共享工作区只支持云端执行（技术方案 2026-12-23）：与 docked 配置条 showLocalOption 同一
 * 口径隐藏「本地」，不放点了没反应的死按钮；ChatInput.handleModeChange 的忽略仅兜底。 */
const showLocalOption = computed(() => sharedWorkspaceIdFromOptionValue(props.cloudProjectKey) == null)

/** LOCAL 选项的 hover 说明按端分叉：Electron 本机执行；浏览器复用已有工作区 */
const localButtonTitle = computed(() => {
  if (isElectronClientLocal) return '工具在本地电脑执行'
  return '选择一台在线本地设备后新建本地任务'
})

const displayLabel = computed(() => {
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后重新计算。
  void channelLabelsVersion.value
  void sharedWorkspaceNamesVersion.value
  // 通道工作区优先用任务面板里的重命名别名（新建态 cloudProjectKey 可能还没填 group key，
  // 由 workspace leaf / projectKey 任一命中；agentId 只影响私聊分组）。LOCAL 本地目录不参与。
  if (props.executionMode === 'CLOUD') {
    const channelLabel = channelWorkspaceLabel(
      props.workspace,
      props.isNewTask ? props.cloudProjectKey : props.projectKey,
      props.agentId,
      groupAliases.value,
    )
    if (channelLabel) return channelLabel
  }
  if (props.executionMode === 'LOCAL') {
    if (!props.workspace) return '选择目录'
    return localWorkspaceLabel(props.workspace, sessionStore.selectedLocalDeviceId, groupAliases.value)
  }
  // 新建态带入的显式工作区（总览「用于新任务」/ 通道会话沿用）：展示目录名。cloudWorkspaceIndicator
  // 对非 projects 路径只会给泛称「临时工作区」，区分不出具体目录
  if (props.isNewTask && props.workspace) {
    // 通道工作区例外：目录名是 chatId，裸显示既长又读不出是哪个群/私聊，用通道标签
    if (isChannelWorkspacePath(props.workspace)) {
      return cloudWorkspaceIndicator('CLOUD', props.workspace, undefined) || workspaceTailLabel(props.workspace)
    }
    return workspaceTailLabel(props.workspace)
  }
  if (props.workspaceMode === 'git') {
    return extractGitRepoSlug(props.gitCloneUrl || '') || (props.gitCloneUrl ? 'Git 仓库' : 'Git 地址')
  }
  return cloudWorkspaceIndicator(
    'CLOUD',
    props.workspace,
    props.isNewTask ? undefined : props.projectKey,
    {
      draftProjectKey: props.isNewTask ? props.cloudProjectKey : undefined,
      workspaceMode: props.isNewTask ? props.workspaceMode : undefined,
      gitCloneUrl: props.isNewTask ? props.gitCloneUrl : undefined,
    }
  ) || '工作区'
})

const needsAttention = computed(() => {
  if (props.executionMode === 'LOCAL') return !props.workspace
  if (props.workspaceMode === 'git') return !isHttpsGitUrl(props.gitCloneUrl || '')
  // 新建态手填的非法项目名：面板内已红字提示，chip 同步警示
  if (props.workspaceMode === 'new' && props.cloudProjectKey) return !!validateProjectSlug(props.cloudProjectKey)
  return false
})

function openConfig() {
  if (props.disabled) return
  configVisible.value = true
}

function switchMode(mode: string) {
  if (mode !== props.executionMode) {
    emit('update:executionMode', mode)
  }
}

function onWorkspaceModeChange(mode: string) {
  emit('update:workspaceMode', mode)
}

function onCloudProjectKeyChange(value: string) {
  emit('update:cloudProjectKey', value || '')
}

function onGitCloneUrlChange(value: string) {
  emit('update:gitCloneUrl', value || '')
}
</script>

<style scoped>
.workspace-chip-wrap {
  position: relative;
  display: inline-flex;
}

.workspace-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  max-width: 140px;
  padding: 0 10px;
  border-radius: var(--aw-radius-pill);
  border: 1px solid var(--aw-hairline);
  background: var(--aw-canvas-parchment);
  color: var(--aw-ink);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  transition: border-color 0.15s;
  white-space: nowrap;
}

.workspace-chip:hover:not(:disabled) {
  border-color: var(--aw-primary);
}

.workspace-chip.warn {
  border-color: var(--aw-warning);
  color: var(--aw-warning);
  background: color-mix(in srgb, var(--aw-warning) 8%, transparent);
}

.workspace-chip:disabled {
  opacity: 0.55;
  cursor: default;
}

.chip-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chip-caret {
  flex-shrink: 0;
  color: var(--aw-ink-muted-48);
}

.ws-config {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  flex: 1 1 auto;
}

.ws-exec-section {
  flex: none;
}

.mode-seg {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.mode-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-pill);
  border: 1px solid var(--aw-hairline);
  background: var(--aw-canvas);
  color: var(--aw-ink-muted-80);
  font-size: var(--aw-text-fine);
  cursor: pointer;
}

.mode-btn.active {
  border-color: var(--aw-primary);
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-weight: 500;
}

/* 触屏底部抽屉：执行位置分段按钮高度/字号对齐大号输入框 */
.ws-config.is-mobile .mode-btn {
  height: 40px;
  padding: 0 16px;
  font-size: var(--aw-text-caption);
}

@media (pointer: coarse), (max-width: 768px) {
  .workspace-chip {
    height: 34px;
    max-width: none;
    padding: 0 12px;
    gap: 6px;
  }
}
</style>

<style>
/* 工作区底部抽屉（技术方案 2026-12-05 §4.7）：自适应高度 + 内容区自滚动，圆角对齐 sheet 惯例。
   抽屉 size=auto 由内容撑起，面板自身 max-height 兜底（WorkspacePanel）。 */
.workspace-ws-drawer {
  border-radius: var(--aw-radius-lg) var(--aw-radius-lg) 0 0;
}

.workspace-ws-drawer .el-drawer__body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  padding: 12px 16px 16px;
}
</style>
