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
      <div class="ws-section-title">本地工作区</div>
      <!-- 与云端选择器同款列表（2026-12-06）：文件夹头像 + 名称 + 会话数，替代旧下拉。
           pin-current：桌面端刚选的目录可能还没有历史会话（或会话已清），把它作为首行
           高亮展示，避免「选了但列表里找不到自己刚选的那条」。 -->
      <LocalWorkspaceList
        :model-value="workspace"
        :local-workspaces="localWorkspaces"
        :is-mobile="isMobile"
        :pin-current="isElectron"
        :empty-text="isElectron ? '还没有本地工作区，用下方按钮选择目录创建一个' : '还没有本地工作区，需先在桌面客户端用本地模式创建'"
        @update:model-value="w => emit('update:workspace', w || '')"
      />
      <!-- 仅桌面客户端可挑选任意目录（原生对话框）；浏览器只能复用已有工作区条目 -->
      <LocalWorkspacePickButton v-if="isElectron" :is-mobile="isMobile" @pick="selectWorkspace" />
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
import { isElectronClient } from '../../utils/platform'
import type { CloudProject, LocalWorkspaceSummary } from '../../stores/session'
import { workspaceTailLabel } from '../../utils/cloud-project'
import LocalWorkspaceList from './LocalWorkspaceList.vue'
import LocalWorkspacePickButton from './LocalWorkspacePickButton.vue'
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

// 浏览器新建 LOCAL（技术方案 2026-11-17）：无 electronAPI 时只能复用已有本地工作区条目
const isElectron = isElectronClient()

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
