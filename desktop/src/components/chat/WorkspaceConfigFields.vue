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
      <div class="ws-section-title">本地目录</div>
      <!-- 浏览器新建 LOCAL（技术方案 2026-11-17）：只能复用已有本地工作区，下拉展示绑定设备与在线态 -->
      <el-select
        v-if="!isElectron"
        :model-value="workspace"
        placeholder="选择已有本地工作区"
        :size="fieldSize"
        class="ws-field"
        popper-class="ws-local-field-select-dropdown"
        @update:model-value="(v: string) => emit('update:workspace', v || '')"
      >
        <el-option
          v-for="lw in localWorkspaces"
          :key="lw.workspace"
          :label="lw.name"
          :value="lw.workspace"
        >
          <div class="ws-local-option">
            <span class="ws-local-option-name">{{ lw.name }}</span>
            <span class="ws-local-option-sub">{{ localWorkspaceDeviceLabel(lw) }}</span>
          </div>
        </el-option>
      </el-select>
      <button v-else type="button" class="local-dir-btn" @click="selectWorkspace">
        <el-icon :size="14">
          <WarningFilled v-if="!workspace" />
          <FolderOpened v-else />
        </el-icon>
        <span>{{ workspace || '选择工作目录' }}</span>
      </button>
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
import { computed } from 'vue'
import { FolderOpened, WarningFilled } from '@element-plus/icons-vue'
import { ElMessage } from 'element-plus'
import type { CloudProject, LocalWorkspaceSummary } from '../../stores/session'
import { localWorkspaceDeviceLabel } from '../../utils/local-workspace'
import { workspaceTailLabel } from '../../utils/cloud-project'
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
  /** 已有本地工作区条目（技术方案 2026-11-17）：浏览器新建 LOCAL 的下拉数据源 */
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

/** 触屏抽屉用大号控件（40px / 14px），桌面 popover 保持 small（24px） */
const fieldSize = computed(() => (props.isMobile ? 'large' : 'small'))

// 浏览器新建 LOCAL（技术方案 2026-11-17）：无 electronAPI 时本地目录区渲染「已有工作区」下拉
const isElectron = typeof window !== 'undefined' && !!(window as any).electronAPI

const emit = defineEmits<{
  'update:cloudProjectKey': [key: string]
  'update:workspaceMode': [mode: string]
  'update:gitCloneUrl': [url: string]
  'update:gitBranch': [branch: string]
  'update:gitChoice': [value: 'reuse' | 'clone' | null]
  'update:workspace': [workspace: string]
}>()

async function selectWorkspace() {
  const api = (window as any).electronAPI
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

.ws-field {
  width: 100%;
}

.ws-local-summary {
  flex: none;
}

.ws-fields.is-mobile .local-dir-btn {
  min-height: 40px;
  font-size: var(--aw-text-caption);
}

.local-dir-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 0 12px;
  border-radius: var(--aw-radius-sm);
  border: 1px solid var(--aw-hairline);
  background: var(--aw-canvas);
  color: var(--aw-ink);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  text-align: left;
  /* 全宽目录行按设计左对齐（图标 + 路径从左侧起排），压过全局 button 的居中 */
  justify-content: flex-start;
}

.local-dir-btn span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

<style>
/* 本地工作区下拉：选项文字样式已统一在全局（style.css 的 .el-select-dropdown 规则，
   14px / 深色 / 常规字重 / 选中淡蓝底），这里只补圆角 */
.ws-local-field-select-dropdown.el-select-dropdown {
  border-radius: var(--aw-radius-md);
}
</style>
