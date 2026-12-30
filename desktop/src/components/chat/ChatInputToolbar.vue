<template>
  <!-- Bottom toolbar -->
  <div class="toolbar">
    <div class="toolbar-left">
      <!-- 上传按钮：label 包隐藏 input 的写法鼠标可用但键盘完全不可达（label 不可聚焦、
           input 被 display:none）。补 role/tabindex + Enter/Space 触发 input.click()。 -->
      <label
        class="add-btn"
        :class="{ disabled: disabled }"
        role="button"
        tabindex="0"
        title="上传图片或文件"
        aria-label="上传图片或文件"
        @keydown.enter.prevent="triggerFilePick"
        @keydown.space.prevent="triggerFilePick"
      >
        <!-- 图片与文件均可选：CLOUD 发送时上传服务端；LOCAL+Electron 发送时拷贝到本机 ~/.mao/attachments；浏览器端 LOCAL 附件由 addPendingFile 提示改用桌面客户端 -->
        <input ref="fileInputRef" type="file" multiple :disabled="disabled" @change="handleFileSelect" style="display: none" />
        <el-icon :size="16"><Plus /></el-icon>
      </label>

      <!-- Centered new-task chips（桌面：占工具条；移动：见下方 meta 行） -->
      <template v-if="isNewTask && layout === 'centered' && !isMobileViewport">
        <AgentChip
          :selected-agent-id="selectedAgentId"
          :disabled="disabled"
          :is-mobile="false"
          @update:selected-agent-id="id => emit('update:selectedAgentId', id)"
        />
        <WorkspaceChip
          :execution-mode="executionMode"
          :workspace="workspace"
          :cloud-project-key="cloudProjectKey"
          :project-key="projectKey"
          :workspace-mode="workspaceMode"
          :git-clone-url="gitCloneUrl"
          :git-branch="gitBranch"
          :cloud-projects="cloudProjects"
          :local-workspaces="localWorkspaces"
          :is-new-task="isNewTask"
          :disabled="disabled"
          :is-mobile="false"
          :agent-id="selectedAgentId"
          @update:execution-mode="handleModeChange"
          @update:workspace="w => emit('update:workspace', w)"
          @update:cloud-project-key="onCloudProjectKeyChange"
          @update:workspace-mode="onWorkspaceModeChange"
          @update:git-clone-url="onGitCloneUrlChange"
          @update:git-branch="b => emit('update:gitBranch', b)"
          @update:git-choice="v => emit('update:gitChoice', v)"
        />
      </template>

      <!-- Docked / session workspace indicator -->
      <div
        v-if="!(isNewTask && layout === 'centered')"
        class="workspace-indicator"
        :class="{ 'has-workspace': !!workspace || executionMode === 'CLOUD', 'cloud-mode': executionMode === 'CLOUD' }"
        :role="executionMode !== 'CLOUD' ? 'button' : undefined"
        :tabindex="executionMode !== 'CLOUD' ? 0 : undefined"
        :aria-label="executionMode !== 'CLOUD' ? `工作区：${dirName || '未选择'}，点击更换` : undefined"
        @click="executionMode !== 'CLOUD' && openWorkspace()"
        @keydown.enter.prevent="executionMode !== 'CLOUD' && openWorkspace()"
        @keydown.space.prevent="executionMode !== 'CLOUD' && openWorkspace()"
      >
        <template v-if="executionMode === 'CLOUD'">
          <el-icon :size="14"><Cloudy /></el-icon>
          <span>{{ cloudIndicatorLabel }}</span>
        </template>
        <template v-else>
          <el-icon :size="14">
            <WarningFilled v-if="!workspace" />
            <FolderOpened v-else />
          </el-icon>
          <span>{{ dirName || 'No workspace' }}</span>
        </template>
      </div>
      <PermissionLevelSwitcher
        v-if="executionMode === 'LOCAL'"
        :current-level="permissionLevel"
        :auto-approve="executorAutoApprove === true"
        :compact="isMobileViewport"
        @update:permission-level="$event => emit('update:permissionLevel', $event)"
      />
    </div>
    <div class="toolbar-right">
      <ModelSelector
        :model-id="modelId"
        :compact="isMobileViewport && layout === 'centered'"
        @update:model-id="id => emit('update:modelId', id)"
        @select="(id, modelIdStr) => emit('select:model', id, modelIdStr)"
      />
      <button
        v-if="waitingForSave"
        class="send-btn saving"
        title="正在保存..."
        aria-label="正在保存"
        disabled
      >
        <el-icon :size="16" class="is-loading"><Loading /></el-icon>
      </button>
      <button
        v-else-if="loading && !queueOnly && !canSend && !initializingWorkspace"
        class="send-btn stop"
        title="停止"
        aria-label="停止"
        @click="handleStop()"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
          <rect x="2" y="2" width="12" height="12" rx="2"/>
        </svg>
      </button>
      <button
        v-else-if="canContinue && !canSend && !initializingWorkspace"
        class="send-btn continue"
        title="继续"
        aria-label="继续"
        @click="handleContinue()"
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
          <path d="M5 3.3v9.4c0 .65.72 1.04 1.27.69l7.32-4.7a.82.82 0 0 0 0-1.38L6.27 2.61A.82.82 0 0 0 5 3.3z"/>
        </svg>
      </button>
      <!-- 禁用按钮本身收不到悬停，标题放在外层，非法地址时才能看到原因 -->
      <span v-else class="send-btn-hit" :title="sendButtonTitle">
        <button
          class="send-btn"
          :class="{ active: canSend }"
          :disabled="!canSend"
          :title="sendButtonTitle"
          :aria-label="sendButtonTitle"
          @click="handleSend()"
        >
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <path d="M12 19V5M12 5L5 12M12 5L19 12" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        </button>
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { Plus, WarningFilled, FolderOpened, Cloudy, Loading } from '@element-plus/icons-vue'
import PermissionLevelSwitcher from './PermissionLevelSwitcher.vue'
import AgentChip from './AgentChip.vue'
import WorkspaceChip from './WorkspaceChip.vue'
import ModelSelector from './ModelSelector.vue'
import type { CloudProject, LocalWorkspaceSummary } from '../../stores/session'
import { validateHttpsGitUrl } from '../../utils/cloud-project'

const fileInputRef = ref<HTMLInputElement>()

/** 键盘触发上传：label 本身不可聚焦，Enter / Space 时代为点开隐藏的 file input。 */
function triggerFilePick() {
  if (props.disabled) return
  fileInputRef.value?.click()
}

const props = defineProps<{
  disabled: boolean
  executionMode: string
  isNewTask: boolean
  layout: 'centered' | 'docked'
  isMobileViewport: boolean
  selectedAgentId: string | null
  workspace: string
  cloudProjectKey: string | undefined
  projectKey: string | undefined
  workspaceMode: string
  gitCloneUrl: string | undefined
  gitBranch: string | undefined
  /** cloud-projects 列表；null=尚未就绪（面板显示骨架，技术方案 2026-12-05 §5.6） */
  cloudProjects: CloudProject[] | null
  /** 已有本地工作区条目（技术方案 2026-11-17）：浏览器新建 LOCAL 的下拉与守卫数据源 */
  localWorkspaces: LocalWorkspaceSummary[]
  cloudIndicatorLabel: string
  dirName: string
  permissionLevel: string
  executorAutoApprove?: boolean
  modelId?: number
  waitingForSave: boolean
  loading: boolean
  queueOnly?: boolean
  canSend: boolean
  initializingWorkspace: boolean
  canContinue: boolean
  handleFileSelect: (event: Event) => void
  handleModeChange: (mode: string) => void
  onCloudProjectKeyChange: (value: string) => void
  onWorkspaceModeChange: (mode: string) => void
  onGitCloneUrlChange: (value: string) => void
  openWorkspace: () => void
  handleStop: () => void
  handleContinue: () => void
  handleSend: () => void
}>()

/** Git 地址不合法时，悬停发送按钮直接说明原因（按钮禁用时「发送」没有解释）。 */
const sendButtonTitle = computed(() => {
  if (props.isNewTask && props.executionMode === 'CLOUD' && props.workspaceMode === 'git') {
    const reason = validateHttpsGitUrl(props.gitCloneUrl || '')
    if (reason) return reason
  }
  return props.loading ? '加入队列 (Enter)' : '发送 (Enter)'
})

const emit = defineEmits<{
  'update:selectedAgentId': [id: string | null]
  'update:workspace': [workspace: string]
  'update:gitBranch': [branch: string]
  'update:gitChoice': [value: 'reuse' | 'clone' | null]
  'update:permissionLevel': [level: string]
  'update:modelId': [modelId: number]
  'select:model': [modelId: number, modelIdStr: string]
}>()

</script>
