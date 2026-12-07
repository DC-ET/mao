<template>
  <!-- New task config bar (docked bottom layout only; centered uses chips in toolbar) -->
  <div v-if="isNewTask && layout === 'docked'" class="new-task-config-bar">
    <AgentSelector
      :selected-agent-id="selectedAgentId"
      @update:selected-agent-id="(id: string | null) => emit('update:selectedAgentId', id)"
    />
    <div class="config-row" :class="{ 'is-mobile': isTouchDevice }">
      <div class="mode-selector">
        <el-radio-group :model-value="executionMode" size="small" @change="handleModeChange">
          <el-tooltip content="工具在云端服务器上执行，无需本地环境，随时随地可用" placement="top" :show-after="400">
            <el-radio-button value="CLOUD">
              <el-icon :size="12"><Cloudy /></el-icon> 云端
            </el-radio-button>
          </el-tooltip>
          <!-- 无可用本地工作区时整段隐藏（技术方案 2026-12-05 §4.7），不放死按钮 -->
          <el-tooltip v-if="showLocalOption" :content="localTooltip" placement="top" :show-after="400">
            <el-radio-button value="LOCAL">
              <el-icon :size="12"><Monitor /></el-icon> 本地
            </el-radio-button>
          </el-tooltip>
        </el-radio-group>
      </div>
      <!-- 云端工作区：与居中态 chip 面板共用同一 ProjectPicker（消除两套渲染、chip 版更差） -->
      <el-popover
        v-if="executionMode === 'CLOUD'"
        v-model:visible="pickerVisible"
        trigger="click"
        :width="360"
        placement="top-start"
        popper-class="workspace-chip-popper"
        :show-arrow="false"
      >
        <template #reference>
          <button type="button" class="ws-trigger" :class="{ warn: triggerWarn }">
            <el-icon :size="13">
              <WarningFilled v-if="triggerWarn" />
              <Cloudy v-else />
            </el-icon>
            <span class="ws-trigger-label">{{ triggerLabel }}</span>
            <el-icon class="ws-trigger-caret" :size="11"><ArrowDown /></el-icon>
          </button>
        </template>
        <WorkspacePanel @done="pickerVisible = false">
          <ProjectPicker
            :cloud-projects="cloudProjects"
            :cloud-project-key="cloudProjectKey"
            :workspace-mode="workspaceMode"
            :git-clone-url="gitCloneUrl"
            :git-branch="gitBranch"
            :workspace="workspace"
            :agent-id="selectedAgentId"
            :is-mobile="isTouchDevice"
            @update:workspace-mode="onWorkspaceModeChange"
            @update:cloud-project-key="onCloudProjectKeyChange"
            @update:git-clone-url="onGitCloneUrlChange"
            @update:git-choice="onGitChoiceChange"
            @update:git-branch="b => emit('update:gitBranch', b || '')"
            @update:workspace="w => emit('update:workspace', w || '')"
          />
        </WorkspacePanel>
      </el-popover>
      <!-- 本地工作区：居中态与桌面客户端同一弹层列表观感（2026-12-06），不再按端分叉成
           「浏览器列表 / Electron 单行选目录」。桌面端额外提供「选择其他目录」动作钮。 -->
      <el-popover
        v-if="executionMode === 'LOCAL'"
        v-model:visible="localPickerVisible"
        trigger="click"
        :width="360"
        placement="top-start"
        popper-class="workspace-chip-popper"
        :show-arrow="false"
      >
        <template #reference>
          <button type="button" class="ws-trigger" :class="{ warn: !workspace }">
            <el-icon :size="13">
              <WarningFilled v-if="!workspace" />
              <FolderOpened v-else />
            </el-icon>
            <span class="ws-trigger-label">{{ workspace ? dirName || workspace : '选择工作目录' }}</span>
            <el-icon class="ws-trigger-caret" :size="11"><ArrowDown /></el-icon>
          </button>
        </template>
        <WorkspacePanel @done="localPickerVisible = false">
          <div class="ws-local-panel">
            <div class="ws-section-title">本地工作区</div>
            <LocalWorkspaceList
              :model-value="workspace"
              :local-workspaces="localWorkspaces"
              :is-mobile="isTouchDevice"
              :pin-current="isElectronClient"
              :empty-text="isElectronClient
                ? '还没有本地工作区，用下方按钮选择目录创建一个'
                : '还没有本地工作区，需先在桌面客户端用本地模式创建'"
              @update:model-value="onLocalWorkspaceChange"
            />
            <LocalWorkspacePickButton
              v-if="isElectronClient"
              :is-mobile="isTouchDevice"
              @pick="pickLocalDirectory"
            />
            <WorkspaceSummary
              :head="workspace ? '将使用本地工作区' : '将使用本地工作区（未选择）'"
              :name="workspace ? workspaceTailLabel(workspace) : ''"
              :path="workspace ? workspace : '—'"
            />
          </div>
        </WorkspacePanel>
      </el-popover>
    </div>
    <div class="config-divider"></div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { ArrowDown, Cloudy, FolderOpened, Monitor, WarningFilled } from '@element-plus/icons-vue'
import AgentSelector from '../task/AgentSelector.vue'
import type { CloudProject, LocalWorkspaceSummary } from '../../stores/session'
import { cloudWorkspaceIndicator, isHttpsGitUrl, validateProjectSlug, workspaceTailLabel } from '../../utils/cloud-project'
import LocalWorkspaceList from './LocalWorkspaceList.vue'
import LocalWorkspacePickButton from './LocalWorkspacePickButton.vue'
import ProjectPicker from './ProjectPicker.vue'
import WorkspacePanel from './WorkspacePanel.vue'
import WorkspaceSummary from './WorkspaceSummary.vue'

const props = defineProps<{
  isNewTask: boolean
  layout: 'centered' | 'docked'
  isTouchDevice: boolean
  isElectronClient: boolean
  executionMode: string
  workspaceMode: string
  workspace: string
  dirName: string
  cloudProjectKey: string | undefined
  gitCloneUrl: string | undefined
  gitBranch?: string
  /** cloud-projects 列表；null=尚未就绪（面板显示骨架，技术方案 2026-12-05 §5.6） */
  cloudProjects: CloudProject[] | null
  /** 浏览器/桌面共用的已有本地工作区条目（技术方案 2026-11-17）：列表与 radio 可用性数据源 */
  localWorkspaces: LocalWorkspaceSummary[]
  selectedAgentId: string | null
  handleModeChange: (mode: string) => void
  onWorkspaceModeChange: (mode: string) => void
  onCloudProjectKeyChange: (value: string) => void
  onGitCloneUrlChange: (value: string) => void
  /** Git 重名用户选择上抛（demo ⑦）：交给 ChatInput 做「未选择拦发送」门禁 */
  onGitChoiceChange: (value: 'reuse' | 'clone' | null) => void
  /** 列表选中已有本地工作区 */
  onLocalWorkspaceChange: (workspace: string) => void
  /** 桌面客户端：原生目录对话框选新目录（内部复用 selectWorkspace） */
  selectWorkspace: () => void
}>()

/** LOCAL radio 与居中态面板同一显隐口径：Electron 可挑目录；浏览器需已有本地工作区条目 */
const showLocalOption = computed(() => props.isElectronClient || props.localWorkspaces.length > 0)

/** LOCAL radio 的 tooltip 按端分叉：Electron 本机执行；浏览器复用已有工作区（绑定设备执行） */
const localTooltip = computed(() => {
  if (props.isElectronClient) return '工具在你本地电脑上执行，可直接访问本地文件和开发环境，需要桌面客户端保持连接'
  return '在已有本地工作区新建任务，由其绑定的设备执行，需该设备在线'
})

const pickerVisible = ref(false)
const localPickerVisible = ref(false)

/** 桌面端「选择其他目录」：调原生对话框，选完收起面板（选择即时生效） */
function pickLocalDirectory() {
  props.selectWorkspace()
  localPickerVisible.value = false
}

/** 弹层触发钮的摘要文案：显式/通道工作区用 dirName（别名 > 推导标签 > 尾段），其余走 indicator */
const triggerLabel = computed(() => {
  if (props.workspace) return props.dirName || cloudWorkspaceIndicator('CLOUD', props.workspace, undefined)
  return cloudWorkspaceIndicator('CLOUD', props.workspace, undefined, {
    draftProjectKey: props.cloudProjectKey,
    workspaceMode: props.workspaceMode,
    gitCloneUrl: props.gitCloneUrl,
  }) || '选择工作区'
})

/** 触发钮警示态：与居中态 chip 的 needsAttention 同口径 */
const triggerWarn = computed(() => {
  if (props.workspace) return false
  if (props.workspaceMode === 'git') return !isHttpsGitUrl(props.gitCloneUrl || '')
  if (props.workspaceMode === 'new' && props.cloudProjectKey) return !!validateProjectSlug(props.cloudProjectKey)
  return false
})

const emit = defineEmits<{
  'update:selectedAgentId': [id: string | null]
  /** 显式工作区改选出口（ProjectPicker 内「改选其他项目」）：透传给上层清显式预填 */
  'update:workspace': [workspace: string]
  'update:gitBranch': [branch: string]
}>()
</script>

<style scoped>
.ws-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  max-width: 220px;
  padding: 0 10px;
  border-radius: var(--aw-radius-pill);
  border: 1px solid var(--aw-hairline);
  background: var(--aw-canvas);
  color: var(--aw-ink);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  white-space: nowrap;
}

.ws-trigger:hover {
  border-color: var(--aw-primary);
}

.ws-trigger.warn {
  border-color: var(--aw-warning);
  color: var(--aw-warning);
  background: color-mix(in srgb, var(--aw-warning) 8%, transparent);
}

.ws-trigger-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ws-trigger-caret {
  flex-shrink: 0;
  color: var(--aw-ink-muted-48);
}

/* 本地工作区弹层：标题 + 列表 + 结果摘要的纵向排布 */
.ws-local-panel {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}

.ws-section-title {
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  font-weight: 500;
}
</style>
