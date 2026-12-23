<template>
  <div class="ws-fields" :class="{ 'is-mobile': isMobile }">
    <!-- 云端：项目选择器（技术方案 2026-12-05 §4/§6）——列表 + 固定项 + 并排动作 +
         行内展开 + 底栏结果摘要，与 docked 配置条弹层共用同一组件 -->
    <ProjectPicker
      v-if="executionMode === 'CLOUD'"
      :cloud-projects="cloudProjects"
      :cloud-project-key="cloudProjectKey"
      :workspace-mode="workspaceMode"
      :git-clone-url="gitCloneUrl"
      :git-branch="gitBranch"
      :workspace="workspace"
      :agent-id="agentId"
      :is-mobile="isMobile"
      @update:workspace-mode="m => emit('update:workspaceMode', m)"
      @update:cloud-project-key="v => emit('update:cloudProjectKey', v)"
      @update:git-clone-url="v => emit('update:gitCloneUrl', v)"
      @update:git-branch="v => emit('update:gitBranch', v)"
      @update:git-choice="v => emit('update:gitChoice', v)"
      @update:workspace="w => emit('update:workspace', w)"
    />

    <template v-else>
      <LocalDeviceWorkspacePicker
        :model-value="workspace"
        :is-mobile="isMobile"
        @update:model-value="w => emit('update:workspace', w || '')"
        @pick-local-directory="selectWorkspace"
      />
      <WorkspaceSummary
        class="ws-local-summary"
        :head="workspace ? '将使用本地工作区' : '将使用本地工作区（未选择）'"
        :name="workspace ? workspaceTailLabel(workspace) : ''"
        :path="workspace ? workspace : '—'"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { ElMessage } from 'element-plus'
import type { CloudProject, LocalWorkspaceSummary } from '../../stores/session'
import { workspaceTailLabel } from '../../utils/cloud-project'
import LocalDeviceWorkspacePicker from './LocalDeviceWorkspacePicker.vue'
import ProjectPicker from './ProjectPicker.vue'
import WorkspaceSummary from './WorkspaceSummary.vue'

const props = withDefaults(defineProps<{
  executionMode: string
  workspace?: string
  cloudProjectKey?: string
  workspaceMode?: string
  gitCloneUrl?: string
  gitBranch?: string
  /** cloud-projects 列表；null=尚未就绪（面板显示骨架，技术方案 2026-12-05 §5.6） */
  cloudProjects?: CloudProject[] | null
  /** 已有本地工作区条目（技术方案 2026-11-17）：本地工作区列表数据源 */
  localWorkspaces?: LocalWorkspaceSummary[]
  /** 当前选中 Agent：通道私聊工作区的分组 key 按 Agent 区分，别名据此命中 */
  agentId?: string | null
  /** 移动端底部抽屉：表单控件放大到触屏可用尺寸（输入框 40px，与智能体搜索框一致） */
  isMobile?: boolean
}>(), {
  cloudProjects: null,
  localWorkspaces: () => [],
  agentId: null,
})

const emit = defineEmits<{
  'update:cloudProjectKey': [key: string]
  'update:workspaceMode': [mode: string]
  'update:gitCloneUrl': [url: string]
  'update:gitBranch': [branch: string]
  'update:gitChoice': [value: 'reuse' | 'clone' | null]
  'update:workspace': [workspace: string]
}>()

async function selectWorkspace() {
  const api = window.electronAPI
  if (api?.selectDirectory) {
    const dir = await api.selectDirectory()
    if (dir) emit('update:workspace', dir)
  } else {
    ElMessage.warning('浏览器端不能选择本地目录，请使用桌面客户端')
  }
}
</script>

<style scoped>
.ws-fields {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
  flex: 1 1 auto;
}

.ws-section-title {
  font-size: var(--aw-text-micro);
  color: var(--aw-ink-muted-48);
  font-weight: 500;
}

.ws-local-summary {
  flex: none;
}
</style>
