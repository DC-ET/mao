<template>
  <div ref="panelEl" class="task-inspector" :class="{ collapsed: panelCollapsed }" :style="panelStyle">
    <template v-if="!panelCollapsed">
    <div class="resize-handle" @mousedown="onResizeStart" @touchstart.prevent="onResizeStart"></div>

    <!-- 页签栏常驻：此前只有一个页签时整条栏隐藏，切到有文件/Git 的会话时内容区顶部高度
         会跳变。分段控件范式与中央 Git 管理器一致（浅灰轨道 + 选中浮起白卡）。 -->
    <div class="inspector-tabs" role="tablist" aria-label="任务面板">
      <button
        class="inspector-tab"
        :class="{ active: inspectorActiveTab === 'workspace' }"
        role="tab"
        :aria-selected="inspectorActiveTab === 'workspace'"
        @click="inspectorActiveTab = 'workspace'"
        @keydown="onTabKeydown"
      >
        任务
      </button>
      <button
        v-if="showFileTreeTab"
        class="inspector-tab"
        :class="{ active: inspectorActiveTab === 'filetree' }"
        role="tab"
        :aria-selected="inspectorActiveTab === 'filetree'"
        @click="inspectorActiveTab = 'filetree'"
        @keydown="onTabKeydown"
      >
        文件
      </button>
      <button
        v-if="showGitTab"
        class="inspector-tab"
        :class="{ active: inspectorActiveTab === 'git' }"
        role="tab"
        :aria-selected="inspectorActiveTab === 'git'"
        @click="inspectorActiveTab = 'git'"
        @keydown="onTabKeydown"
      >
        Git
        <span v-if="gitFiles.length > 0" class="tab-count">{{ gitFiles.length }}</span>
      </button>
    </div>

    <div v-show="inspectorActiveTab === 'workspace'" class="inspector-tab-content">
      <div class="inspector-section task-info-section">
        <div class="task-info-top">
          <div class="task-title-group">
            <input
              v-if="editing"
              ref="editInput"
              v-model="editingTitle"
              class="task-title-input"
              @keydown.enter="confirmEdit"
              @keydown.escape="cancelEdit"
              @blur="confirmEdit"
            />
            <div v-else class="task-title-row">
              <h3
                class="task-title"
                :class="{ readonly: viewType === 'subagent' }"
                :role="viewType === 'subagent' ? undefined : 'button'"
                :tabindex="viewType === 'subagent' ? undefined : 0"
                :title="viewType === 'subagent' ? undefined : '点击修改标题'"
                @click="startEdit"
                @keydown.enter.prevent="startEdit"
                @keydown.space.prevent="startEdit"
              >{{ displayTitle }}</h3>
            </div>
          </div>
        </div>
        <div class="task-status-row">
          <el-tooltip
            v-if="showTraceEntry"
            content="查看任务运行轨迹"
            placement="top"
            :show-after="300"
          >
            <button
              type="button"
              class="phase-badge phase-badge-action"
              :class="phaseClass"
              @click="openTrace"
            >
              <span v-if="phase === 'RUNNING'" class="phase-breath-dot mao-breath"></span>
              {{ phaseLabel }}
            </button>
          </el-tooltip>
          <span v-else class="phase-badge" :class="[phaseClass, { 'is-placeholder': showIdlePlaceholder }]">
            <span v-if="phase === 'RUNNING'" class="phase-breath-dot mao-breath"></span>
            {{ phaseLabel }}
          </span>
          <el-tooltip
            v-if="showContextDrawer"
            :content="contextDisplay ? contextTooltip : '查看上下文详情'"
            placement="top"
            :show-after="300"
          >
            <button type="button" class="context-badge" @click="openContextDrawer">
              {{ contextDisplay ? `上下文 ${contextDisplay}` : '上下文' }}
            </button>
          </el-tooltip>
          <!-- 子代理：只读占用百分比，不提供上下文详情抽屉 -->
          <el-tooltip
            v-else-if="showSubagentContextBadge"
            :content="contextTooltip"
            placement="top"
            :show-after="300"
          >
            <span class="context-badge is-readonly">{{ `上下文 ${contextDisplay}` }}</span>
          </el-tooltip>
          <!-- 新建会话尚无水位：占位 0%，没有会话可开抽屉 -->
          <el-tooltip
            v-else-if="showNewTaskContextBadge"
            content="尚未开始，上下文占用为 0"
            placement="top"
            :show-after="300"
          >
            <span class="context-badge is-readonly">上下文 0%</span>
          </el-tooltip>
        </div>
      </div>

      <div v-if="agentId || agentName" class="inspector-section agent-section">
        <h4 class="section-title">智能体</h4>
        <AgentSwitcher
          v-if="canSwitchAgent"
          :agent-id="agentId"
          @select="id => emit('select-agent', id)"
        >
          <AgentBadge
            :agent-id="agentId || null"
            :agent-name="agentName"
            size="lg"
            show-description
          />
        </AgentSwitcher>
        <AgentBadge
          v-else
          :agent-id="agentId || null"
          :agent-name="agentName"
          size="lg"
          show-description
        />
      </div>

      <div v-if="showWorkspaceSection" class="inspector-section">
        <h4 class="section-title">工作区</h4>
        <div class="workspace-rows">
          <div
            v-if="workspace || executionMode === 'CLOUD' || isNewTask"
            class="task-workspace-row workspace-info-row"
            :class="{ 'is-clickable': canOpenFileManager }"
            :role="canOpenFileManager ? 'button' : undefined"
            :tabindex="canOpenFileManager ? 0 : undefined"
            :title="canOpenFileManager ? '打开文件管理' : undefined"
            @click="canOpenFileManager && openFileManager()"
            @keydown.enter="canOpenFileManager && openFileManager()"
            @keydown.space.prevent="canOpenFileManager && openFileManager()"
          >
            <el-icon class="workspace-icon"><FolderOpened /></el-icon>
            <span
              class="workspace-path-wrap"
              @mouseenter="workspaceHovered = true"
              @mouseleave="workspaceHovered = false"
            >
              <span class="workspace-path" :class="{ 'is-cloud': executionMode === 'CLOUD' }">{{ workspaceLabel }}</span>
              <button
                v-if="executionMode !== 'CLOUD' && workspace"
                type="button"
                class="workspace-copy-btn"
                :class="{ visible: workspaceHovered }"
                @click.stop="copyWorkspace"
                title="复制路径"
                aria-label="复制路径"
              >
                <el-icon :size="12"><DocumentCopy /></el-icon>
              </button>
            </span>
          </div>
          <button
            v-if="showEnvVarsEntry"
            type="button"
            class="task-workspace-row workspace-action-row env-vars-row env-vars-entry"
            @click="envDrawerVisible = true"
          >
            <el-icon class="workspace-icon"><Setting /></el-icon>
            <span class="workspace-action-label">环境变量</span>
            <svg class="workspace-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
              <path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <div
            v-if="gitSummaryVisible"
            class="task-workspace-row workspace-action-row git-summary-row"
            :class="{ 'is-multi-list': multiRepoMode && changedRepos.length > 0 }"
            role="button"
            tabindex="0"
            title="打开 Git 管理器"
            @click="openGitManager"
            @keydown.enter="openGitManager"
          >
            <el-icon class="workspace-icon"><Share /></el-icon>
            <span class="git-summary">
              <template v-if="multiRepoMode">
                <template v-if="changedRepos.length > 0">
                  <button
                    v-for="repo in changedRepos"
                    :key="repo.path"
                    class="git-repo-item"
                    :title="`在 Git 管理器中查看 ${repo.name} 的变更`"
                    @click.stop="handleRepoClick(repo.path)"
                  >
                    <span class="git-repo-name">{{ repo.name }}</span>
                    <span class="git-repo-meta">
                      <span class="git-repo-branch">{{ repo.branch || 'HEAD' }}</span>
                      <span class="git-stat git-repo-stat">
                        <span class="git-add">+{{ repo.insertions }}</span>
                        <span class="git-del">-{{ repo.deletions }}</span>
                      </span>
                    </span>
                  </button>
                </template>
                <span v-else-if="reposLoading" class="git-muted">检测 Git…</span>
                <span v-else-if="unavailableRepos.length > 0" class="git-muted">{{ repos.length }} 个仓库 · {{ unavailableRepos.length }} 个不可用</span>
                <span v-else class="git-clean">{{ repos.length }} 个仓库 · 全部干净</span>
                <span v-if="unavailableRepos.length > 0 && changedRepos.length > 0" class="git-unavailable-note">{{ unavailableRepos.length }} 个仓库状态不可用</span>
              </template>
              <template v-else>
                <template v-if="gitStatus?.isGit">
                  <span class="git-branch">{{ gitStatus.branch || 'HEAD' }}</span>
                  <span v-if="gitStatus.changedFileCount === 0" class="git-clean">工作区干净</span>
                  <span v-else class="git-stat">
                    <span class="git-add">+{{ gitStatus.insertions }}</span>
                    <span class="git-del">-{{ gitStatus.deletions }}</span>
                  </span>
                </template>
                <span v-else-if="gitLoading" class="git-muted">检测 Git…</span>
                <span v-else-if="gitError || reposError" class="git-muted">Git 状态不可用</span>
              </template>
            </span>
            <svg
              v-if="!(multiRepoMode && changedRepos.length > 0)"
              class="workspace-chevron"
              width="12"
              height="12"
              viewBox="0 0 12 12"
              fill="none"
              aria-hidden="true"
            >
              <path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </div>
        </div>
      </div>

      <div class="inspector-section">
        <div class="section-header">
          <h4 class="section-title">进度</h4>
          <span v-if="todoProgressSummary" class="section-count">{{ todoProgressSummary }}</span>
        </div>
        <!-- 按会话重建，切换任务 / 边路任务 / 子代理时重置列表滚动位置 -->
        <TodoChecklist ref="todoChecklist" :key="sessionId" :todos="todos" />
      </div>

      <div class="inspector-section">
        <div class="section-header">
          <h4 class="section-title">边路任务</h4>
          <span v-if="sideTasks && sideTasks.length > 0" class="section-count">{{ sideTasks.length }}</span>
        </div>
        <SideTaskList
          ref="sideTaskList"
          :tasks="sideTasks"
          :list-mode="listMode"
          :active-id="activeSideTaskId"
          @open-side-task="handleOpenSideTask"
          @edit-title="handleEditSideTaskTitle"
          @delete-side-task="handleDeleteSideTask"
          @promote-side-task="handlePromoteSideTask"
        />
      </div>

      <div class="inspector-section">
        <div class="section-header">
          <h4 class="section-title">子代理</h4>
          <span v-if="dispatch?.activeChildren" class="section-count">{{ dispatch.activeChildren }} 个执行中</span>
          <span v-else-if="subagents && subagents.length > 0" class="section-count">{{ subagents.length }}</span>
        </div>
        <SubagentList
          ref="subagentList"
          :tasks="subagents"
          :active-id="activeSubagentId"
          @open-subagent="handleOpenSubagent"
        />
      </div>
    </div>

    <div v-if="showFileTreeTab && inspectorActiveTab === 'filetree'" class="inspector-tab-content file-tree-tab">
      <FileTree
        ref="fileTree"
        :workspace="workspace || ''"
        :execution-mode="executionMode"
        :provider="fileProvider"
        :session-id="sessionId"
        @open-file="handleOpenFile"
        @add-file-to-chat="$emit('add-file-to-chat', $event)"
        @paths-changed="$emit('paths-changed', $event)"
        @open-manager="$emit('open-manager')"
      />
    </div>

    <div v-if="showGitTab && inspectorActiveTab === 'git'" class="inspector-tab-content git-tab">
      <div v-if="multiRepoMode" class="git-repo-select-row">
        <el-select
          :model-value="selectedRepoPath"
          class="git-repo-select"
          popper-class="git-repo-select-popper"
          placeholder="搜索或选择仓库"
          filterable
          :reserve-keyword="false"
          size="small"
          @update:model-value="handleRepoSelect"
        >
          <el-option
            v-for="repo in repos"
            :key="repo.path"
            :label="`${repo.name} · ${repo.branch || 'HEAD'}`"
            :value="repo.path"
          >
            <span class="git-repo-option-name">{{ repo.name }}</span>
            <span class="git-repo-option-branch">{{ repo.branch || 'HEAD' }}</span>
          </el-option>
        </el-select>
      </div>
      <div v-if="selectedRepo?.unavailable" class="git-state">
        <p>该仓库 Git 状态不可用</p>
        <button class="git-retry" @click="() => refreshAll()">重试</button>
      </div>
      <GitChangeList
        v-else
        :files="gitFiles"
        :loading="gitLoading"
        :error="gitError"
        :has-remote="gitStatus?.hasRemote"
        :has-head="gitStatus?.hasHead"
        :detached-head="gitStatus?.detachedHead"
        :upstream="gitStatus?.upstream"
        :remote-status-available="gitStatus?.remoteStatusAvailable"
        :remote-status-error="gitStatus?.remoteStatusError"
        :ahead-count="gitStatus?.aheadCount"
        :behind-count="gitStatus?.behindCount"
        :has-commits-to-push="gitStatus?.hasCommitsToPush"
        :operation="gitOperationDisplay"
        :execution-mode="executionMode"
        :workspace="workspace"
        :repo-path="multiRepoMode ? selectedRepoPath : undefined"
        :provider="fileProvider"
        :show-expand="true"
        @refresh="refreshAll"
        @commit="confirmSidebarCommit"
        @pull="runGitOperation('pull')"
        @push="runGitOperation('push')"
        @open-diff="handleOpenGitDiff"
        @add-file-to-chat="$emit('add-file-to-chat', $event)"
        @expand="$emit('open-git')"
      />
    </div>

    </template>

    <EnvVarsDrawer v-model="envDrawerVisible" :session-id="envVarsSessionId" :workspace="workspace || ''" />

    <el-drawer
      v-model="contextDrawerOpen"
      class="context-drawer"
      title="上下文详情"
      size="min(420px, calc(100vw - 32px))"
      :with-header="true"
    >
      <div class="context-drawer-body">
        <div class="ctx-block ctx-capacity">
          <div class="ctx-capacity-head">
            <span class="ctx-block-title">上下文容量</span>
            <el-tooltip
              content="本轮实际占用的上下文，优先用模型返回的输入 token。下方构成按这个总数分摊，合计与这里一致。压缩后会重新计算"
              placement="top"
              :show-after="300"
            >
              <span v-if="capacitySummary" class="ctx-capacity-value" :title="`${contextTokens.toLocaleString()} tokens`">{{ capacitySummary }}</span>
            </el-tooltip>
          </div>
          <div v-if="waterLevelPct != null" class="ctx-track">
            <div
              class="ctx-track-fill"
              :class="`is-${waterTone}`"
              :style="{ width: waterLevelPct + '%' }"
            ></div>
          </div>
          <div v-else class="ctx-empty">暂无水位数据</div>
          <div v-if="waterLevelPct != null" class="ctx-capacity-foot">
            估算口径 · 与上方容量同口径合计
          </div>
          <div v-if="requestBytes != null" class="ctx-capacity-foot">
            请求体积 {{ formatPayloadBytes(requestBytes) }}<span v-if="payloadLimitBytes > 0"> · 触发上限 {{ formatPayloadBytes(payloadLimitBytes) }}</span>
          </div>
        </div>

        <div class="ctx-block">
          <div class="ctx-block-title ctx-row">
            <span>上下文构成</span>
            <el-tooltip
              content="各节按字节估算的比例，分摊到上方的实际容量，所以合计相等。压缩摘要已包含在会话消息中，单独列出但不重复计入"
              placement="top"
            >
              <span class="ctx-help">?</span>
            </el-tooltip>
          </div>
          <div v-if="sectionRows.length" class="ctx-sections">
            <div v-for="row in sectionRows" :key="row.key" class="ctx-section-row">
              <span class="ctx-dot" :class="`ctx-dot-${row.rank}`"></span>
              <span class="ctx-section-label">
                {{ row.label }}<span v-if="row.count != null" class="ctx-section-count">· {{ row.count }}</span>
              </span>
              <span class="ctx-section-value">
                <span class="ctx-section-pct">{{ row.pct != null ? `${row.pct}%` : '--' }}</span>
                <span class="ctx-section-tokens" :title="`${row.tokens.toLocaleString()} tokens`">
                  {{ formatTokenCompact(row.tokens) }}
                </span>
              </span>
            </div>
          </div>
          <div v-else class="ctx-empty">本次会话尚无构成数据（发起一次任务后可见）</div>
        </div>

        <div class="ctx-block">
          <div class="ctx-block-title">手动整理上下文</div>
          <div class="ctx-actions">
            <button class="ctx-action ctx-compact-btn" :disabled="isCompacting || compactSubmitting" @click="handleCompactNow">
              {{ isCompacting ? '正在整理…' : '立即整理' }}
            </button>
            <button class="ctx-action ctx-summary-toggle" :class="{ 'is-open': summaryPanelOpen }" @click="toggleSummaryPanel">
              {{ summaryPanelOpen ? '收起摘要' : '上次摘要' }}
            </button>
          </div>
          <div v-if="isRunning" class="ctx-hint">任务运行中，将在本轮工具结束后执行</div>
          <div v-if="summaryPanelOpen" class="ctx-summary-panel">
            <div v-if="summaryLoading" class="ctx-empty">加载中…</div>
            <template v-else-if="compactionSummary">
              <div class="ctx-summary-meta">
                <span v-if="compactionSummary.compactCount != null">已整理 {{ compactionSummary.compactCount }} 次</span>
                <span v-if="compactionSummary.compactModel">{{ compactionSummary.compactModel }}</span>
                <span v-if="compactionSummary.updatedAt">{{ compactionSummary.updatedAt }}</span>
              </div>
              <pre class="ctx-summary-text">{{ compactionSummary.summaryText || '（无摘要正文）' }}</pre>
            </template>
            <div v-else class="ctx-empty">暂无压缩摘要记录</div>
          </div>
        </div>
      </div>
    </el-drawer>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import { FolderOpened, DocumentCopy, Share, Setting } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox, ElTooltip } from 'element-plus'
import TodoChecklist from './TodoChecklist.vue'
import AgentBadge from '../agent/AgentBadge.vue'
import AgentSwitcher from '../chat/AgentSwitcher.vue'
import SideTaskList from './SideTaskList.vue'
import SubagentList from './SubagentList.vue'
import GitChangeList from './GitChangeList.vue'
import EnvVarsDrawer from '../chat/EnvVarsDrawer.vue'
import FileTree from '../file-browser/FileTree.vue'
import type { TodoItem } from '../../types/chat'
import type { SideTaskItem, SubagentItem, TaskPhase } from '../../stores/session'
import type { ContextWindowInfo } from '../../types/chat'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'
import type { WorkspaceGitProvider } from '../../composables/workspace-git-provider'
import { useGitStatus } from '../../composables/useGitStatus'
import { useGitRepos } from '../../composables/useGitRepos'
import { useGitOperations } from '../../composables/useGitOperations'
import { useModelContext } from '../../composables/useModelContext'
import { useStreamWS } from '../../composables/useStreamWS'
import { getSessionCompaction } from '../../api'
import type { SessionCompactionSummary } from '../../api'
import type { GitChangedFile, GitOperationType } from '../../types/git'
import { cloudWorkspaceIndicator, channelWorkspaceLabel, extractGitRepoSlug, isChannelWorkspacePath, workspaceTailLabel } from '../../utils/cloud-project'
import { channelLabelsVersion } from '../../utils/channel-labels'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import type { WorkspacePathChange } from '../../utils/workspace-tab-paths'
import { copyText } from '../../utils/clipboard'
import { dispatchLabel } from '../../utils/sessionDispatch'
import { useSessionStore } from '../../stores/session'
import { scaleSectionsToCapacity } from '../../stores/session/context-window'

const props = defineProps<{
  todos?: TodoItem[]
  sideTasks?: SideTaskItem[]
  subagents?: SubagentItem[]
  title: string
  agentId?: string | null
  agentName?: string
  workspace?: string
  projectKey?: string
  executionMode?: string
  sessionId?: string
  fileProvider: WorkspaceFileProvider | null
  listMode?: 'standard' | 'focus' | 'folded'
  gitProvider?: WorkspaceGitProvider | null
  phase: TaskPhase
  panelCollapsed: boolean
  contextWindow?: ContextWindowInfo | null
  /** 当前展示对象：chat=主会话 / side_task=边路任务 / subagent=子代理 */
  viewType?: 'chat' | 'side_task' | 'subagent'
  /** 当前展示会话的模型 id（上下文占比分母优先使用，缺失回退主会话模型） */
  modelId?: number
  /** 新建会话：尚无会话 id，状态 / 上下文 / 智能体 / 工作区用输入区的当前选择占位 */
  isNewTask?: boolean
  /** 新建态输入区当前选择的工作区（CLOUD 下 workspace prop 为空，通道标签需要它才能解析） */
  newTaskWorkspace?: string
  /** 通道工作区归属的 Agent（边路任务视图的 agentId 是边路自己的，私聊分组 key 需用主会话 Agent） */
  workspaceAgentId?: string | null
  workspaceMode?: string
  gitCloneUrl?: string
}>()

const emit = defineEmits<{
  togglePanel: []
  rename: [title: string]
  'open-file': [payload: { path: string; title: string }]
  'add-file-to-chat': [filePath: string]
  'paths-changed': [change: WorkspacePathChange]
  'open-side-task': [payload: { sideSessionId: number; title: string }]
  'open-subagent': [payload: { childSessionId: number; title: string }]
  'open-trace': [sessionId: string]
  'open-manager': []
  'edit-title': [payload: { sideSessionId: number; title: string }]
  'delete-side-task': [sideSessionId: number]
  'promote-side-task': [sideSessionId: number]
  'open-git-diff': [file: GitChangedFile, repoPath?: string]
  'open-git': [repoPath?: string]
  'select-agent': [agentId: string]
}>()

const sessionStore = useSessionStore()
const dispatch = computed(() => props.sessionId ? sessionStore.getSessionDispatch(props.sessionId) : undefined)

/** 主会话和当前边路任务可以换智能体；子代理只读。新建会话还没有会话，只展示输入区的选择。 */
const canSwitchAgent = computed(() =>
  !props.isNewTask && (props.viewType === 'chat' || props.viewType === 'side_task') && !!props.agentId,
)

// Get current session's modelId — 子会话场景优先使用 TaskView 传入的 modelId
const currentModelId = computed(() => {
  if (props.modelId != null) return props.modelId
  if (!props.sessionId) return undefined
  const session = sessionStore.sessions.find(s => String(s.id) === String(props.sessionId))
  return session?.modelId
})

// Get model's max context window tokens
const { maxTokens } = useModelContext(currentModelId)

const inspectorActiveTab = ref<'workspace' | 'filetree' | 'git'>('workspace')
const contextDrawerOpen = ref(false)
/** 进度列表的自动跟随入口（页签切回任务时重算，见下方 watch）。 */
const todoChecklist = ref<{ revealFocus: () => void } | null>(null)
/** 边路任务列表的溢出渐隐重算入口（页签切回任务时重算）。 */
const sideTaskList = ref<{ updateOverflowHint: () => void } | null>(null)
/** 子代理列表的溢出渐隐重算入口（页签切回任务时重算）。 */
const subagentList = ref<{ updateOverflowHint: () => void } | null>(null)

/** 进度标题旁摘要：与边路任务 / 子代理同款计数风格 */
const todoProgressSummary = computed(() => {
  const list = props.todos
  if (!list || list.length === 0) return ''
  const done = list.filter(t => t.status === 'completed').length
  return done === list.length ? `${done}/${list.length} 已完成` : `${done}/${list.length}`
})

/** 当前中心区正在查看的边路任务会话 ID（仅 side_task 视图有效，供边路任务列表高亮选中态）。 */
const activeSideTaskId = computed<number | null>(() => {
  if (props.viewType !== 'side_task' || !props.sessionId) return null
  const n = Number(props.sessionId)
  return Number.isFinite(n) ? n : null
})

/** 当前中心区正在查看的子代理会话 ID（仅 subagent 视图有效，供子代理列表高亮选中态）。 */
const activeSubagentId = computed<number | null>(() => {
  if (props.viewType !== 'subagent' || !props.sessionId) return null
  const n = Number(props.sessionId)
  return Number.isFinite(n) ? n : null
})

// 环境变量入口：仅 CLOUD 会话（LOCAL 用本机环境，不注入）且有会话 id 时可查看/维护。
// effective-env 按会话归属鉴权，占位态（新建任务 / 占位边路 Tab）拿不到 id，不露入口。
const showEnvVarsEntry = computed(() => props.executionMode === 'CLOUD' && !!props.sessionId)

/** 新建会话没有工作区路径、也没有环境变量入口，仍要展示输入区当前选择。 */
const showWorkspaceSection = computed(() =>
  !!props.isNewTask || !!props.workspace || showEnvVarsEntry.value,
)
const envDrawerVisible = ref(false)
const envVarsSessionId = computed(() => {
  const sid = props.sessionId
  if (sid == null || sid === '') return null
  const n = Number(sid)
  return Number.isFinite(n) ? n : null
})
const showFileTreeTab = computed(() => {
  if (props.executionMode === 'CLOUD') {
    // 有会话走会话 provider。新建态还没有会话：显式工作区（通道群聊/私聊、总览「用于新任务」
    // 复用的目录）走 owned 只读 provider，已选云端项目走 project provider，两者都能出树。
    return !!props.sessionId || !!props.projectKey || !!(props.isNewTask && props.newTaskWorkspace)
  }
  // LOCAL：provider 层已按「本机执行端 → 直连 IPC / 其它端 → 服务端 WS 代理」分流
  // （技术方案 2026-11-17 §4.3），无 electronAPI 环境不再抛 TypeError，保持原判据放行
  return !!props.workspace
})

/** 工作区行 → 中央「文件管理」Tab：文件管理按会话归属，没有会话 id 时不造假页签。 */
const canOpenFileManager = computed(() => !!props.sessionId && showFileTreeTab.value)

function openFileManager() {
  emit('open-manager')
}

const gitProviderRef = computed(() => props.gitProvider ?? null)
const gitEnabled = computed(() => !!props.gitProvider)

// 多仓库模式：发现一级子目录 git 仓库 + 维护选中仓库
const {
  repos,
  multiRepoMode,
  changedRepos,
  unavailableRepos,
  selectedRepoPath,
  selectedRepo,
  requestReady: reposRequestReady,
  loading: reposLoading,
  error: reposError,
  refresh: refreshRepos,
  selectRepo,
} = useGitRepos(gitProviderRef)

// 多仓库模式下按选中仓库包装 provider（单仓库直接透传）。
// 用展开继承保留 WorkspaceGitProvider 全量方法，只覆写与选中仓库相关的几个，
// 避免手写子集随接口扩展漏项（编译期不再报缺方法）。
//
// 仓库身份未就绪时返回 null（= 不发任何请求）：provider 刚换时 useGitRepos 会同步清空
// 仓库列表，此时若照旧发请求就不带 repoPath，落到工作区根目录——多仓库工作区根目录
// 不是 git 仓库，后端直接报「当前工作区不是 Git 仓库」并弹全局错误。
const statusProviderRef = computed<WorkspaceGitProvider | null>(() => {
  const p = gitProviderRef.value
  if (!p) return null
  if (!reposRequestReady.value) return null
  if (multiRepoMode.value && selectedRepoPath.value) {
    const repoPath = selectedRepoPath.value
    return {
      ...p,
      getStatus: () => p.getStatus(repoPath),
      refreshStatus: () => p.refreshStatus(repoPath),
      getFileDiff: (relativePath: string) => p.getFileDiff(relativePath, repoPath),
      commit: () => p.commit(repoPath),
      pull: () => p.pull(repoPath),
      push: () => p.push(repoPath),
    }
  }
  return p
})

const {
  loading: gitLoading,
  error: gitError,
  status: gitStatus,
  files: gitFiles,
  refresh: refreshGit,
  refreshRemote: refreshGitRemote,
} = useGitStatus(statusProviderRef, { enabled: gitEnabled })

// 切换仓库（statusProviderRef 变化）时立即清空旧仓库文件列表：
// 避免窗口期「新 repoPath + 旧文件路径」打开 diff 导致内容错位，并让列表显示加载占位
watch(statusProviderRef, () => {
  gitFiles.value = []
})

const showGitTab = computed(() => {
  if (!props.gitProvider) return false
  if (multiRepoMode.value) return true
  if (gitStatus.value?.isGit) return true
  // Confirmed non-git: never show, even during a refresh
  if (gitStatus.value && !gitStatus.value.isGit) return false
  // 仓库识别中（provider 刚换、仓库列表还在扫）不判负：否则 Tab 会先消失再出现。
  // 此时 statusProviderRef 为 null，gitLoading 不会置位，只能看仓库扫描态。
  if (reposLoading.value) return true
  // Only show while the initial probe is in flight (status still unknown)
  return gitLoading.value
})

// 上下文详情抽屉：任何有会话 id 的可检视对象都能打开（水位/构成/记忆/手动治理随该会话）
const showContextDrawer = computed(() => !!props.sessionId && props.viewType !== 'subagent')

// 轨迹入口：任何有会话 id 的可检视对象都能打开——徽标本身就是「执行中 / 已完成 / 失败」
// 这些 run 状态的照面处。主会话用单例 Tab id 'trace'，边路 / 子代理按 'trace:{sid}' 并存，
// 见 useCenterTabs.openTraceTab。占位边路 Tab（尚无真实会话 id）不露入口。
const showTraceEntry = computed(() => !!props.sessionId)

/** 徽标点击：带上当前展示会话的 id（模板 v-if showTraceEntry 已保证非空，OD-17：不重复防御） */
function openTrace() {
  emit('open-trace', props.sessionId!)
}

const gitSummaryVisible = computed(() => {
  if (!props.gitProvider) return false
  if (multiRepoMode.value) return true
  if (gitStatus.value?.isGit) return true
  // 仓库识别中：status 尚未读取（statusProviderRef 为 null），不能据此判负
  if (reposLoading.value) return true
  if (gitLoading.value && gitStatus.value === null) return true
  // 仓库发现 / 状态读取失败时给出可见提示，避免 Git 信息静默消失
  if (reposError.value || gitError.value) return true
  return false
})

/** 手动刷新 / 任务阶段结束自动刷新：先刷仓库列表与选中项，再刷选中仓库状态。 */
async function refreshAll(remote = true) {
  await refreshRepos()
  if (gitEnabled.value) {
    if (remote) await refreshGitRemote()
    else await refreshGit()
  }
}

// 写操作的运行态与 toast 文案与中央 Git 管理器 Tab 共用同一 composable（文案不漂移）；
// 刷新时机留在本组件：侧边栏刷新仓库列表 + 选中仓库状态
const { operation: gitOperation, run: runGitOperationBase } = useGitOperations(statusProviderRef)

// 侧边栏只有一步提交 / 拉取 / 推送三种在途态；commit-with-message 仅中央 Tab 两步提交使用
const gitOperationDisplay = computed<GitOperationType | null>(() =>
  gitOperation.value === 'commit' || gitOperation.value === 'pull' || gitOperation.value === 'push'
    ? gitOperation.value
    : null,
)

function runGitOperation(operation: 'commit' | 'pull' | 'push') {
  void runGitOperationBase(operation).then(() => refreshAll())
}

/** 侧栏一步提交此前是裸 ✓ 直接提交全部改动（提交信息由后端 LLM 生成），既无确认也无提示；
 *  中央 Git 管理器是两步提交（输入 / 生成提交信息后再提交）。这里补一次确认，避免误触。 */
async function confirmSidebarCommit() {
  const count = gitFiles.value.length
  if (count === 0) return
  try {
    await ElMessageBox.confirm(
      `将提交全部 ${count} 个文件的改动，提交信息由系统自动生成。`,
      '确认提交',
      { confirmButtonText: '提交', cancelButtonText: '取消', type: 'warning' },
    )
  } catch {
    return
  }
  runGitOperation('commit')
}

/** 页签键盘导航：左右方向键在页签间移动焦点（tablist 约定）。 */
function onTabKeydown(e: KeyboardEvent) {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
  const items = Array.from(panelEl.value?.querySelectorAll<HTMLElement>('.inspector-tab') ?? [])
  const idx = items.indexOf(e.currentTarget as HTMLElement)
  if (idx < 0 || items.length === 0) return
  e.preventDefault()
  const next = e.key === 'ArrowRight' ? items[idx + 1] ?? items[0] : items[idx - 1] ?? items[items.length - 1]
  next?.focus()
}

function handleRepoSelect(path: string) {
  selectRepo(path)
}

function handleRepoClick(path: string) {
  // 与摘要行图标同一目的地：中央 Git 管理器，并选中被点的仓库。
  // 不切右侧边栏 Git 页（仓库已删除时由管理器侧 selectRepo 忽略，避免切到对不上的仓库）。
  emit('open-git', path)
}

/** 摘要行 / Git 页签工具栏的「展开」入口：打开会话内的中央 Git 管理器 Tab（单例） */
function openGitManager() {
  emit('open-git')
}

// ===== 上下文透视抽屉（技术方案 5.2 / 5.3 / 5.5） =====
const streamWS = useStreamWS()

function openContextDrawer() {
  contextDrawerOpen.value = true
}

const contextManifest = computed(() => props.contextWindow?.manifest ?? null)
const sectionStats = computed(() => contextManifest.value?.sections ?? [])
/** 请求体体积（技术方案 2026-10-22）：与压缩触发同源，随 manifest 下发。 */
const requestBytes = computed(() => contextManifest.value?.requestBytes ?? null)
const payloadLimitBytes = computed(() => contextManifest.value?.payloadLimitBytes ?? 0)
function formatPayloadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`
}

// 占比分母优先取 manifest 生效窗口，回退模型窗口 / contextWindow.maxTokens
const effectiveWindowTokens = computed<number | null>(() =>
  contextManifest.value?.estimatedWindowTokens
  ?? maxTokens.value
  ?? props.contextWindow?.maxTokens
  ?? null,
)
function tokensPct(tokens: number): number | null {
  const w = effectiveWindowTokens.value
  if (!w || w <= 0) return null
  return Math.min(100, Math.round((tokens / w) * 100))
}
const waterLevelPct = computed(() => tokensPct(contextTokens.value))

// 水位色调：<60% 常规，60–85% 提示，>85% 告警（与截图的三段式语义一致）
const waterTone = computed(() => {
  const pct = waterLevelPct.value
  if (pct == null) return 'calm'
  if (pct >= 85) return 'alert'
  if (pct >= 60) return 'warn'
  return 'calm'
})

// 容量摘要：20.2万/26万（79%）口径，取分段着色时的两种数字的折中：估算/窗口 + 百分比
const capacitySummary = computed(() => {
  const pct = waterLevelPct.value
  const used = contextTokens.value
  const window = effectiveWindowTokens.value
  if (pct == null || window == null) return ''
  return `${formatTokenCompact(used)}/${formatTokenCompact(window)}（${pct}%）`
})

// 构成行：按 token 从大到小。占比是四舍五入后的整数，同为 0% / 1% 时不能用来排序。
type SectionRow = {
  key: string
  label: string
  tokens: number
  count?: number
  pct: number | null
  /** 色阶档位：0/1/2 取主色三档，3 取弱化色 */
  rank: number
}
const sectionRows = computed<SectionRow[]>(() => {
  const scaled = scaleSectionsToCapacity(sectionStats.value, contextTokens.value)
  const rows = scaled.map((sec, i) => ({
    key: sec.key,
    label: sec.label,
    tokens: sec.tokens,
    count: sec.count,
    pct: tokensPct(sec.tokens),
    rank: i,
  }))
  rows.sort((a, b) => b.tokens - a.tokens)
  rows.forEach((row, i) => { row.rank = i })
  return rows
})

// 手动整理上下文
const isRunning = computed(() =>
  ['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'].includes(props.phase),
)
const isCompacting = computed(() => (props.sessionId ? sessionStore.isSessionCompacting(props.sessionId) : false))
const compactSubmitting = ref(false)
async function handleCompactNow() {
  const sid = props.sessionId
  if (!sid || compactSubmitting.value || isCompacting.value) return
  compactSubmitting.value = true
  try {
    await streamWS.compactNow(sid)
  } catch {
    ElMessage.error('发送整理请求失败')
  } finally {
    // 去抖防连点（服务端 signal 幂等，重复点击不叠加）；终态由 compaction_start/end 事件驱动
    setTimeout(() => { compactSubmitting.value = false }, 800)
  }
}

// 上次压缩摘要：折叠面板懒加载
const summaryPanelOpen = ref(false)
const summaryLoaded = ref(false)
const summaryLoading = ref(false)
const compactionSummary = ref<SessionCompactionSummary | null>(null)
async function loadCompactionSummary() {
  const sid = props.sessionId
  if (!sid) return
  summaryLoading.value = true
  try {
    const summary = await getSessionCompaction(sid)
    if (String(props.sessionId) !== String(sid)) return
    compactionSummary.value = summary
  } catch {
    if (String(props.sessionId) !== String(sid)) return
    ElMessage.error('读取压缩摘要失败')
    compactionSummary.value = null
  } finally {
    if (String(props.sessionId) === String(sid)) {
      summaryLoading.value = false
      summaryLoaded.value = true
    }
  }
}
function toggleSummaryPanel() {
  summaryPanelOpen.value = !summaryPanelOpen.value
  if (summaryPanelOpen.value && !summaryLoaded.value && !summaryLoading.value) void loadCompactionSummary()
}

watch(() => props.sessionId, () => {
  summaryPanelOpen.value = false
  summaryLoaded.value = false
  summaryLoading.value = false
  compactionSummary.value = null
})

watch([showFileTreeTab, showGitTab], () => {
  if (inspectorActiveTab.value === 'filetree' && !showFileTreeTab.value) {
    inspectorActiveTab.value = 'workspace'
  }
  if (inspectorActiveTab.value === 'git' && !showGitTab.value) {
    inspectorActiveTab.value = 'workspace'
  }
})

// 切换会话后关闭抽屉：内容属于被切换走的会话，继续开着会让治理动作打到错误会话上
watch(() => props.sessionId, () => {
  contextDrawerOpen.value = false
  envDrawerVisible.value = false
})

watch(inspectorActiveTab, (tab) => {
  if (tab === 'workspace') {
    // 文件 / Git 页签隐藏期间列表尺寸为 0，切回任务页签时重新跟随当前任务并重算渐隐。
    void nextTick(() => {
      todoChecklist.value?.revealFocus()
      sideTaskList.value?.updateOverflowHint()
      subagentList.value?.updateOverflowHint()
    })
  }
  if (tab === 'git') {
    // 方案5：切 Tab 只刷新选中仓库明细，不重复扫描仓库列表（挂载/手动/阶段结束才全量）
    if (gitEnabled.value) void refreshGit()
  }
})

const ACTIVE_GIT_REFRESH_PHASES = new Set(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])
const TERMINAL_GIT_REFRESH_PHASES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'])

watch(() => props.phase, (phase, oldPhase) => {
  if (!oldPhase || !props.gitProvider) return
  if (ACTIVE_GIT_REFRESH_PHASES.has(oldPhase) && TERMINAL_GIT_REFRESH_PHASES.has(phase)) {
    void refreshAll(false)
  }
})

// Side tasks share the main session's workspace — when one of them finishes,
// the git status may have changed even though the main session phase hasn't.
watch(
  () => (props.sideTasks ?? []).map((t) => `${t.id}:${t.phase}`).join('|'),
  (_sig, oldSig) => {
    if (!oldSig || !props.gitProvider) return
    const oldPhases = new Map<number, string>(
      oldSig.split('|').filter(Boolean).map((part) => {
        const sep = part.indexOf(':')
        return [Number(part.slice(0, sep)), part.slice(sep + 1)]
      })
    )
    const finished = (props.sideTasks ?? []).some((t) => {
      const oldPhase = oldPhases.get(t.id)
      if (!oldPhase) return false
      return ACTIVE_GIT_REFRESH_PHASES.has(oldPhase) && TERMINAL_GIT_REFRESH_PHASES.has(t.phase)
    })
    if (finished) void refreshAll(false)
  }
)

function handleOpenFile(payload: { path: string; title: string }) {
  emit('open-file', payload)
}

/** FileTree 经 defineExpose 暴露的能力（文件管理器的定位 / 刷新入口） */
interface FileTreeInstance {
  reveal(relPath: string): Promise<void>
  refresh(): void
}

const fileTree = ref<FileTreeInstance | null>(null)

/**
 * 文件管理器的「在文件树中显示」：文件树 Tab 未激活时它尚未挂载，
 * 先切回文件 Tab 再定位，保证目标可见。
 */
async function revealInFileTree(relPath: string) {
  if (!showFileTreeTab.value) return
  if (inspectorActiveTab.value !== 'filetree') inspectorActiveTab.value = 'filetree'
  await nextTick()
  await fileTree.value?.reveal(relPath)
}

function refreshFileTree() {
  fileTree.value?.refresh()
}

/** Git 管理器写操作后同步摘要。本地状态即可反映新分支与增删行数，不必再 fetch（管理器自己会确认远端）。 */
function refreshGitStatus() {
  void refreshAll(false)
}

defineExpose({ revealInFileTree, refreshFileTree, refreshGitStatus })

function handleOpenGitDiff(file: GitChangedFile) {
  emit('open-git-diff', file, multiRepoMode.value ? selectedRepoPath.value : undefined)
}

function handleOpenSideTask(payload: { sideSessionId: number; title: string }) {
  emit('open-side-task', payload)
}

function handleOpenSubagent(payload: { childSessionId: number; title: string }) {
  emit('open-subagent', payload)
}

function handleEditSideTaskTitle(payload: { sideSessionId: number; title: string }) {
  emit('edit-title', payload)
}

function handleDeleteSideTask(sideSessionId: number) {
  emit('delete-side-task', sideSessionId)
}

function handlePromoteSideTask(sideSessionId: number) {
  emit('promote-side-task', sideSessionId)
}

const editing = ref(false)
const editingTitle = ref('')
const editInput = ref<HTMLInputElement>()

function startEdit() {
  if (props.viewType === 'subagent') return
  editingTitle.value = props.title
  editing.value = true
  nextTick(() => {
    editInput.value?.focus()
    editInput.value?.select()
  })
}

function confirmEdit() {
  if (!editing.value) return
  const title = editingTitle.value.trim()
  if (title && title !== props.title) {
    emit('rename', title)
  }
  editing.value = false
}

function cancelEdit() {
  editing.value = false
}

const phaseLabel = computed(() => {
  const label = dispatchLabel(dispatch.value)
  if (label && props.phase !== 'WAITING_APPROVAL') return label
  switch (props.phase) {
    case 'RUNNING': return '执行中'
    case 'RESUMING': return '恢复中'
    case 'WAITING_APPROVAL': return '待审批'
    case 'CANCELLING': return '取消中'
    case 'COMPLETED': return '已完成'
    case 'FAILED': return '失败'
    case 'CANCELLED': return '已取消'
    default: return props.isNewTask ? '空闲' : ''
  }
})

const phaseClass = computed(() => {
  switch (props.phase) {
    case 'RUNNING': return 'running'
    case 'RESUMING': return 'running'
    case 'WAITING_APPROVAL': return 'waiting'
    case 'CANCELLING': return 'waiting'
    case 'COMPLETED': return 'completed'
    case 'FAILED': return 'failed'
    case 'CANCELLED': return 'cancelled'
    default: return 'idle'
  }
})

/** 已有会话的空闲态继续隐藏徽标（尚无 run，没有轨迹可点）。新建会话要露出「空闲」占位。 */
const showIdlePlaceholder = computed(() => !!props.isNewTask && phaseClass.value === 'idle')

const displayTitle = computed(() => props.title || '新任务')

// 通道工作区展示名与任务面板分组共用 groupAliases：用户在分组上重命名后，
// 右侧边栏 / 输入区芯片 / 新建下拉必须同步显示，避免回落到 chatId 推导名。
const { groupAliases, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()

const workspaceLabel = computed(() => {
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后重新计算。
  void channelLabelsVersion.value
  // 新建态 TaskView 会把 workspace 清空（避免文件 provider 使用未建目录），通道标签改用
  // 输入区当前选择 newTaskWorkspace；LOCAL 路径不参与通道别名，防止本地同名目录误判。
  const labelWorkspace = props.isNewTask ? (props.newTaskWorkspace || props.workspace) : props.workspace
  if (props.executionMode === 'CLOUD') {
    // 边路任务视图的 workspace 属于主会话，私聊分组 key 必须用主会话 Agent；
    // 新建态则用当前选中的 newTaskAgentId（由 inspectorAgentId 传入）。
    const channelAgentId = props.isNewTask ? props.agentId : (props.workspaceAgentId || props.agentId)
    const channelLabel = channelWorkspaceLabel(labelWorkspace, props.projectKey, channelAgentId, groupAliases.value)
    if (channelLabel) return channelLabel
  }
  if (props.isNewTask) {
    // 与输入区工作区芯片同一口径：选中哪个就显示哪个。
    if (props.executionMode === 'LOCAL') {
      if (!props.workspace) return '选择目录'
      const parts = props.workspace.replace(/\\/g, '/').split('/').filter(Boolean)
      return parts[parts.length - 1] || props.workspace
    }
    if (props.workspaceMode === 'git') {
      return extractGitRepoSlug(props.gitCloneUrl || '') || (props.gitCloneUrl ? 'Git 仓库' : 'Git 地址')
    }
    if (props.workspace) {
      if (isChannelWorkspacePath(props.workspace)) {
        return cloudWorkspaceIndicator('CLOUD', props.workspace, undefined) || workspaceTailLabel(props.workspace)
      }
      return workspaceTailLabel(props.workspace)
    }
    return cloudWorkspaceIndicator('CLOUD', props.workspace, undefined, {
      draftProjectKey: props.projectKey,
      workspaceMode: props.workspaceMode,
      gitCloneUrl: props.gitCloneUrl,
    }) || '工作区'
  }
  if (props.executionMode === 'CLOUD') {
    // 话题多会话下 sessionTitle 是话题标题而非群名，工作区标签不读会话标题。
    return cloudWorkspaceIndicator(props.executionMode, props.workspace, props.projectKey)
  }
  return props.workspace || ''
})

const workspaceHovered = ref(false)

function copyWorkspace() {
  if (props.workspace) {
    copyText(props.workspace)
  }
}

function formatTokenCompact(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '--'
  if (value < 1000) return `${Math.round(value)}`
  return `${(value / 1000).toFixed(2)}k`
}

const contextTokens = computed(() => {
  if (!props.contextWindow) return 0
  // estimated = 服务端活跃上下文（锚点 + 模型 prompt token）；actual = 最近一次真实 prompt_tokens。
  // 取较大值，避免增量阶段被偏小的 stale actual 压住占比。构成明细向这个数分摊，不反过来改容量。
  const estimated = props.contextWindow.estimated || 0
  const actual = props.contextWindow.actual || 0
  const tokens = Math.max(estimated, actual)
  return tokens > 0 ? tokens : 0
})

const contextPercentage = computed(() => {
  if (!contextTokens.value || !maxTokens.value) return null
  return (contextTokens.value / maxTokens.value) * 100
})

const contextDisplay = computed(() => {
  if (!contextTokens.value) return ''
  if (contextPercentage.value !== null) {
    return `${Math.round(contextPercentage.value)}%`
  }
  // Fallback: show only tokens if maxTokens is not available
  return formatTokenCompact(contextTokens.value)
})

const contextTooltip = computed(() => {
  if (!contextTokens.value) return ''
  if (maxTokens.value) {
    return `${formatTokenCompact(contextTokens.value)}/${formatTokenCompact(maxTokens.value)}`
  }
  return formatTokenCompact(contextTokens.value)
})

/**
 * 子代理只读徽标：恢复 0.0.244 之前的展示口径——有自身上下文水位才显示，
 * 但不提供抽屉入口（手动整理 / 记忆注入只对主会话与边路任务开放）。
 * 不能复用 showContextDrawer：那个条件专门排除了子代理。
 */
const showSubagentContextBadge = computed(
  () => props.viewType === 'subagent' && !!props.sessionId && !!contextDisplay.value,
)

const showNewTaskContextBadge = computed(() => !!props.isNewTask && props.viewType !== 'subagent')

const panelEl = ref<HTMLElement | null>(null)
const panelWidth = ref<number | null>(null)
const MIN_WIDTH = 200
const MAX_WIDTH = 480

const panelStyle = computed(() => {
  const style: Record<string, string> = { minWidth: `${MIN_WIDTH}px` }
  if (panelWidth.value !== null) {
    style.width = `${panelWidth.value}px`
  }
  return style
})

function getClientX(e: MouseEvent | TouchEvent): number {
  return 'touches' in e ? e.touches[0].clientX : e.clientX
}

function onResizeStart(e: MouseEvent | TouchEvent) {
  e.preventDefault()
  const startX = getClientX(e)
  const startWidth = panelWidth.value ?? (panelEl.value?.offsetWidth ?? 280)

  function onMove(ev: MouseEvent | TouchEvent) {
    const newWidth = startWidth - (getClientX(ev) - startX)
    panelWidth.value = Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, newWidth))
  }

  function onEnd() {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onEnd)
    document.removeEventListener('touchmove', onMove)
    document.removeEventListener('touchend', onEnd)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
  }

  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onEnd)
  document.addEventListener('touchmove', onMove)
  document.addEventListener('touchend', onEnd)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
}
</script>

<style scoped>
.task-inspector {
  position: relative;
  width: var(--aw-inspector-width, 280px);
  flex-shrink: 0;
  border-left: 1px solid var(--aw-divider-soft);
  overflow: hidden;
  background: var(--aw-canvas);
  display: flex;
  flex-direction: column;
}

.task-inspector.collapsed {
  display: none;
}

.inspector-tabs {
  display: flex;
  gap: 2px;
  margin: 8px 12px 4px;
  padding: 3px;
  border-radius: var(--aw-radius-sm);
  background: var(--panel-bg);
  flex-shrink: 0;
}

.inspector-tab {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  font-family: inherit;
  font-size: var(--aw-text-fine);
  font-weight: 500;
  color: var(--panel-muted);
  background: transparent;
  border: none;
  border-radius: var(--panel-row-radius);
  cursor: pointer;
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease;
  white-space: nowrap;
}

.inspector-tab:hover {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.inspector-tab.active {
  color: var(--panel-ink);
  background: var(--panel-surface);
  box-shadow: var(--aw-shadow-card);
}

.inspector-tab:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.tab-count {
  min-width: 16px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover-strong);
  color: var(--panel-muted);
  font-size: var(--aw-text-micro);
  font-weight: 600;
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}

.inspector-tab-content {
  flex: 1;
  overflow-y: auto;
  padding: 16px;
  scrollbar-width: none;
}

.inspector-tab-content.file-tree-tab,
.inspector-tab-content.git-tab {
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.inspector-section {
  margin-bottom: 20px;
}

.section-header {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 8px;
}

.section-header .section-title {
  margin: 0;
}

/* 计数统一为灰底胶囊（此前是裸等宽文字，与左栏 .count-pill、Git 工具条胶囊并存成 4 种） */
.section-count {
  padding: 1px 6.5px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  color: var(--panel-muted);
  font-size: var(--aw-text-micro);
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  line-height: 16px;
}

/* 分区标题与左栏分组标签同口径：12px/600 + muted，做三级信息降级。
   此前是 14px/600 + uppercase + 正字距——uppercase 对中文无效，是从英文设计稿抄来的残留。 */
.section-title {
  margin: 0 0 8px;
  font-size: var(--aw-text-fine);
  font-weight: 600;
  color: var(--panel-muted);
}

/* 右栏宽度有限：描述允许两行，避免被单行省略截得看不出差异 */
.agent-section :deep(.agent-badge-desc) {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: normal;
}

/* 把手左半（-8px）落在父级 overflow:hidden 之外被裁掉，实际可拖区只剩 8px；
   改为整体落在面板内侧，握把贴左缘。 */
.resize-handle {
  position: absolute;
  top: 0;
  left: -8px;
  width: 16px;
  height: 100%;
  cursor: col-resize;
  touch-action: none;
  z-index: var(--aw-z-sticky);
  display: flex;
  align-items: center;
  justify-content: center;
}

.resize-handle::before {
  content: '';
  width: 2px;
  height: 32px;
  border-radius: 1px;
  background: var(--aw-hairline);
  transition: background 0.15s, height 0.15s;
}

.resize-handle:hover::before,
.resize-handle:active::before {
  background: var(--aw-primary);
  height: 48px;
}

/* ===== 窄屏（≤768px）右侧栏紧凑 =====
   手机上面板只有 180px：默认度量下 Git 摘要行会把「工作区干净」在词中间折成两行，
   图标与箭头跟着错位。这里只调窄屏度量，不改结构（不做移动端布局重构）。 */
@media (max-width: 768px) {
  .inspector-tab-content {
    padding: 12px;
  }

  .task-status-row {
    gap: 6px;
  }

  .phase-badge,
  .context-badge {
    padding: 0 8px;
  }

  /* 分支名与状态改为上下两行，不再在词中间折断 */
  .git-summary {
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
  }

  .git-branch,
  .git-clean,
  .git-muted,
  .git-stat {
    white-space: nowrap;
  }

  /* 分支名过长时省略，不撑破面板 */
  .git-branch {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

@media (max-width: 768px), (pointer: coarse) {
  .resize-handle {
    width: 44px;
    left: -22px;
  }

  .resize-handle::before {
    width: 6px;
    height: 56px;
    border-radius: 3px;
  }

  .resize-handle:hover::before,
  .resize-handle:active::before {
    width: 8px;
    height: 72px;
  }
}

.task-info-section {
  border-bottom: 1px solid var(--aw-divider-soft);
  padding-bottom: 12px;
}

.task-info-top {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin-bottom: 8px;
}

.task-title-group {
  min-width: 0;
  flex: 1;
}

.task-title-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}

.task-title {
  margin: 0;
  font-family: var(--aw-font-display);
  font-size: var(--aw-text-body);
  font-weight: 600;
  color: var(--panel-ink);
  letter-spacing: var(--aw-tracking);
  word-break: break-word;
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: background var(--aw-motion-fast) ease;
}

.task-title:not(.readonly):hover {
  background: var(--panel-hover);
}

.task-title:not(.readonly):focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.task-title.readonly {
  cursor: default;
}

.task-title-input {
  width: 100%;
  margin: 0;
  font-family: var(--aw-font-display);
  font-size: var(--aw-text-body);
  font-weight: 600;
  color: var(--aw-ink);
  letter-spacing: var(--aw-tracking);
  background: var(--aw-surface-pearl);
  border: 1px solid var(--aw-primary);
  border-radius: var(--aw-radius-xs);
  padding: 2px 6px;
  outline: none;
  box-sizing: border-box;
}

.task-status-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
  flex-wrap: wrap;
}

.workspace-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.task-workspace-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.workspace-info-row {
  align-items: flex-start;
  padding: 4px 2px;
}

.workspace-info-row .workspace-icon {
  margin-top: 2px;
}

/* 工作区行是中央「文件管理」Tab 的入口：整行可点（键盘 enter / space 同效）。
   负边距与同区块的环境变量 / Git 摘要行对齐，悬停底色范围才一致。 */
.workspace-info-row.is-clickable {
  margin-inline: -6px;
  padding: 4px 8px;
  border-radius: var(--aw-radius-sm);
  cursor: pointer;
  transition: background-color 0.15s;
}

.workspace-info-row.is-clickable:hover {
  background: var(--aw-surface-hover);
}

.workspace-info-row.is-clickable:focus-visible {
  outline: 1px solid var(--aw-accent);
  outline-offset: -1px;
}

.workspace-action-row {
  margin-inline: -6px;
  padding: 5px 8px;
  border-radius: var(--aw-radius-sm);
  cursor: pointer;
  transition: background-color 0.15s;
}

.workspace-action-row:hover {
  background: var(--aw-surface-hover);
}

.workspace-action-row.is-multi-list {
  align-items: flex-start;
}

.workspace-action-row.is-multi-list .workspace-icon {
  margin-top: 2px;
}

.task-workspace-row .workspace-icon {
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

.workspace-action-label {
  flex: 1;
  min-width: 0;
  text-align: left;
  font-size: var(--aw-text-caption);
  line-height: 18px;
  color: var(--aw-ink);
  letter-spacing: var(--aw-tracking);
}

.workspace-chevron {
  flex-shrink: 0;
  color: var(--aw-ink-muted-40);
  transition: color 0.15s, transform 0.15s;
}

.workspace-action-row:hover .workspace-chevron {
  color: var(--aw-ink-muted-64);
  transform: translateX(1px);
}

.workspace-path-wrap {
  position: relative;
  display: inline;
  min-width: 0;
  line-height: 18px;
}

.task-workspace-row .workspace-path {
  color: var(--aw-ink);
  font-family: var(--aw-font-mono);
  font-size: 13px;
  /* 与同区块的 Git 摘要 / 环境变量入口同基准（全局 1.47≈20.6px 会让四行文字两种行高） */
  line-height: 18px;
  word-break: break-all;
}

/* 云端项目 / 通道名称多为中文与标识混排，用正文字体更柔和自然 */
.task-workspace-row .workspace-path.is-cloud {
  font-family: inherit;
  font-size: var(--aw-text-caption);
  letter-spacing: var(--aw-tracking);
}

.git-summary {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  min-width: 0;
  font-size: var(--aw-text-caption);
  line-height: 18px;
}

/* 摘要行是中央 Git 管理器 Tab 的入口：整行可点（键盘 enter 同效） */
.git-summary-row {
  cursor: pointer;
}

.git-summary-row:focus-visible,
.env-vars-entry:focus-visible {
  outline: 1px solid var(--aw-accent);
  outline-offset: -1px;
}

.git-repo-item {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 2px;
  min-width: 0;
  border: none;
  background: transparent;
  padding: 1px 0;
  cursor: pointer;
  font-size: var(--aw-text-caption);
  line-height: 18px;
  width: 100%;
  text-align: left;
}

.git-repo-item:hover .git-repo-name {
  color: var(--aw-primary);
}

.git-repo-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  color: var(--aw-ink);
}

.git-repo-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.git-repo-branch {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  color: var(--aw-ink-muted-48);
}

.git-repo-count,
.git-repo-stat {
  flex-shrink: 0;
  margin-left: auto;
}

.git-repo-count {
  font-family: var(--aw-font-mono);
  color: var(--aw-ink-muted-48);
}

.git-unavailable-note {
  width: 100%;
  color: var(--aw-ink-muted-48);
}

.git-repo-select-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--aw-divider-soft);
  flex-shrink: 0;
}

.git-repo-select {
  width: 100%;
  min-width: 0;
}

.git-repo-select :deep(.el-select__wrapper) {
  min-height: 30px;
  padding: 2px 9px 2px 10px;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl);
  box-shadow: 0 0 0 1px var(--aw-hairline) inset;
  transition: background-color 160ms ease, box-shadow 160ms ease;
}

.git-repo-select :deep(.el-select__wrapper:hover) {
  background: var(--aw-surface);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--aw-primary) 35%, var(--aw-hairline)) inset;
}

.git-repo-select :deep(.el-select__wrapper.is-focused) {
  background: var(--aw-surface);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--aw-primary) 22%, transparent),
              0 0 0 1px var(--aw-primary) inset;
}

.git-repo-select :deep(.el-select__selected-item),
.git-repo-select :deep(.el-select__input) {
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-fine);
}

:global(.git-repo-select-popper.el-select__popper) {
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-md);
  box-shadow: var(--aw-shadow-product);
  overflow: hidden;
}

:global(.git-repo-select-popper .el-select-dropdown__list) {
  padding: 5px;
}

:global(.git-repo-select-popper .el-select-dropdown__item) {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  padding: 0 9px;
  border-radius: 7px;
  font-size: var(--aw-text-fine);
}

:global(.git-repo-select-popper .el-select-dropdown__item.is-hovering) {
  background: var(--aw-surface-hover);
}

:global(.git-repo-select-popper .el-select-dropdown__item.is-selected) {
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
}

:global(.git-repo-option-name) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  color: var(--aw-ink);
}

:global(.git-repo-option-branch) {
  flex-shrink: 0;
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--aw-ink-muted-48);
  font-family: var(--aw-font-mono);
}

:global(.git-repo-select-popper .el-select-dropdown__item.is-selected .git-repo-option-name),
:global(.git-repo-select-popper .el-select-dropdown__item.is-selected .git-repo-option-branch) {
  color: var(--aw-primary);
}

.git-branch {
  font-family: var(--aw-font-mono);
  color: var(--aw-ink);
  word-break: break-all;
}

.git-stat {
  font-family: var(--aw-font-mono);
  display: inline-flex;
  gap: 6px;
}

.git-add { color: var(--aw-diff-add); }
.git-del { color: var(--aw-diff-del); }
.git-clean,
.git-muted {
  color: var(--aw-ink-muted-48);
}

.git-state {
  padding: 24px 16px;
  text-align: center;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-caption);
}

.git-state p {
  margin: 0 0 8px;
}

.git-retry {
  border: none;
  background: transparent;
  color: var(--aw-primary);
  cursor: pointer;
  font-size: var(--aw-text-caption);
}

.workspace-copy-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: var(--aw-radius-xs);
  color: var(--aw-ink-muted-48);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, background 0.15s, color 0.15s;
  vertical-align: middle;
  margin-left: 4px;
}

.workspace-copy-btn.visible {
  opacity: 1;
}

.workspace-copy-btn:hover {
  background: rgba(0, 0, 0, 0.06);
  color: var(--aw-primary);
}

/* 工作区「环境变量」整行入口按钮：重置 button 默认样式，沿用 .workspace-action-row 视觉 */
.env-vars-entry {
  appearance: none;
  border: none;
  background: transparent;
  font-family: inherit;
  width: calc(100% + 12px);
}

/* 状态行两枚徽标（状态 / 上下文）共用同一套盒度量：字号、高度、内边距、圆角、字重、字体。
   两者原本就是同一套（14px + 3px 10px + 11px 圆角），中途只改了状态徽标，导致并排时大小不一，
   所以这里合并成一条规则，避免以后再各改各的。 */
.phase-badge,
.context-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  box-sizing: border-box;
  padding: 0 10px;
  border: none;
  border-radius: var(--aw-radius-pill);
  font-family: inherit;
  font-size: var(--aw-text-caption);
  font-weight: 500;
  line-height: 1;
  letter-spacing: var(--aw-tracking);
  white-space: nowrap;
  flex-shrink: 0;
}

/* 与左栏 .status-pill 同款：胶囊 + 5px 圆点取 currentColor */
.phase-badge::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

/* 运行态由模板里的 .phase-breath-dot 呼吸点承担，不再叠一个 ::before 圆点 */
.phase-badge.running::before {
  display: none;
}

/* 徽标是「运行轨迹」的入口（button）：主会话 / 边路 / 子代理视图均可点 */
.phase-badge-action {
  cursor: pointer;
  transition: filter 0.15s;
}

.phase-badge-action:hover {
  filter: brightness(0.95);
}

.phase-badge.running {
  color: var(--aw-primary);
  background: var(--aw-primary-hover);
}

.phase-badge.waiting {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.phase-badge.completed {
  color: var(--panel-green);
  background: var(--panel-green-soft);
}

.phase-badge.failed {
  color: var(--panel-red);
  background: var(--panel-red-soft);
}

.phase-badge.cancelled {
  color: var(--panel-muted);
  background: var(--panel-hover);
}

/* 空闲态此前 display:none，「空」与「空闲」不可区分；现在显示为灰胶囊 */
.phase-badge.idle,
.phase-badge.idle.is-placeholder {
  display: inline-flex;
  color: var(--panel-muted);
  background: var(--panel-hover);
}

.phase-breath-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: currentColor;
}

.context-badge {
  color: var(--aw-ink-muted-48);
  background: var(--panel-hover);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: color 0.15s, background 0.15s;
}

.context-badge:hover {
  color: var(--aw-primary);
  background: var(--aw-primary-hover);
}

/* 子代理只读徽标：可看占比，不可点开详情 */
.context-badge.is-readonly {
  cursor: default;
}

.context-badge.is-readonly:hover {
  color: var(--aw-ink-muted-48);
  background: var(--panel-hover);
}

.inspector-tab-content::-webkit-scrollbar {
  display: none;
}

/* 文件树、Git 变更列表在子组件里滚动，同样不显示滚动条 */
.file-tree-tab :deep(.file-tree-content),
.git-tab :deep(.git-tree) {
  scrollbar-width: none;
}

.file-tree-tab :deep(.file-tree-content::-webkit-scrollbar),
.git-tab :deep(.git-tree::-webkit-scrollbar) {
  display: none;
}

[data-theme="dark"] .task-inspector {
  background: var(--aw-canvas);
}

[data-theme="dark"] .git-repo-select-row {
  border-bottom-color: var(--aw-hairline);
}

[data-theme="dark"] .inspector-tabs {
  border-bottom-color: var(--aw-hairline);
}

[data-theme="dark"] .task-info-section {
  border-bottom-color: var(--aw-hairline);
}

[data-theme="dark"] .workspace-copy-btn:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--aw-primary);
}

[data-theme="dark"] .phase-badge-action:hover {
  filter: brightness(1.15);
}

/* 徽标底色已全部走 --panel-* 令牌（暗色自动跟随），不再需要暗色覆盖块 */

/* ===== 上下文透视抽屉 ===== */
.context-drawer-body {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.ctx-block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ctx-block-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--aw-ink, #1f2937);
}
.ctx-block-title.ctx-row {
  justify-content: space-between;
}
.ctx-help {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 15px;
  height: 15px;
  border-radius: 50%;
  font-size: 11px;
  line-height: 1;
  color: var(--aw-ink-muted-48, #9ca3af);
  background: color-mix(in srgb, var(--aw-ink-muted-48, #9ca3af) 16%, transparent);
  cursor: help;
}
.ctx-hint {
  font-size: 12px;
  color: var(--aw-ink-muted-48, #6b7280);
}
.ctx-empty {
  font-size: 12px;
  color: var(--aw-ink-muted-48, #9ca3af);
}
/* --- 容量条：上方一行数值 + 一条粗轨道（三段式色调） --- */
.ctx-capacity-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}
.ctx-capacity-value {
  font-family: var(--aw-font-mono);
  font-size: 12px;
  color: var(--aw-ink-muted-64, #5c5c5c);
  cursor: help;
  border-bottom: 1px dashed color-mix(in srgb, var(--aw-ink-muted-48, #86868b) 50%, transparent);
  padding-bottom: 1px;
}
.ctx-track {
  height: 8px;
  border-radius: 4px;
  background: var(--aw-surface-hover, #f5f5f7);
  overflow: hidden;
}
.ctx-track-fill {
  height: 100%;
  border-radius: 4px;
  transition: width 0.25s ease, background 0.25s ease;
}
.ctx-track-fill.is-calm {
  background: var(--aw-primary, #0066cc);
}
.ctx-track-fill.is-warn {
  background: var(--aw-warning, #ff9f0a);
}
.ctx-track-fill.is-alert {
  background: var(--aw-danger, #ff3b30);
}
.ctx-capacity-foot {
  font-size: 11px;
  color: var(--aw-ink-muted-40, #999);
  line-height: 1.5;
}
/* --- 构成：圆点 + 标签 + 占比/token，紧凑行 --- */
.ctx-sections {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ctx-section-row {
  display: grid;
  grid-template-columns: 8px 1fr auto;
  align-items: baseline;
  gap: 8px;
  padding: 3px 0;
  font-size: 13px;
}
.ctx-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  align-self: center;
  background: var(--aw-primary, #0066cc);
}
.ctx-dot-0 { background: var(--aw-primary, #0066cc); }
.ctx-dot-1 { background: color-mix(in srgb, var(--aw-primary, #0066cc) 68%, transparent); }
.ctx-dot-2 { background: color-mix(in srgb, var(--aw-primary, #0066cc) 40%, transparent); }
.ctx-dot-3,
.ctx-dot-4,
.ctx-dot-5 { background: var(--aw-ink-muted-40, #999); }
.ctx-section-label {
  color: var(--aw-ink, #1d1d1f);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ctx-section-count {
  margin-left: 2px;
  font-size: 11px;
  color: var(--aw-ink-muted-48, #86868b);
}
.ctx-section-value {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  white-space: nowrap;
}
.ctx-section-pct {
  min-width: 42px;
  text-align: right;
  font-variant-numeric: tabular-nums;
  color: var(--aw-ink, #1d1d1f);
}
.ctx-section-tokens {
  font-size: 11px;
  color: var(--aw-ink-muted-48, #86868b);
  font-variant-numeric: tabular-nums;
}
.ctx-actions {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 8px;
}
.ctx-action {
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border-radius: 8px;
  border: 1px solid var(--aw-divider-soft, #e6e6e8);
  background: transparent;
  color: var(--aw-ink, #1d1d1f);
  font-size: var(--aw-text-fine);
  line-height: 1;
  cursor: pointer;
  transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
}
.ctx-action:hover:not(:disabled) {
  background: var(--aw-surface-hover, #f5f5f7);
}
.ctx-compact-btn {
  color: var(--aw-primary, #0066cc);
  border-color: color-mix(in srgb, var(--aw-primary, #0066cc) 32%, var(--aw-divider-soft, #e6e6e8));
}
.ctx-compact-btn:hover:not(:disabled) {
  background: color-mix(in srgb, var(--aw-primary, #0066cc) 8%, transparent);
}
.ctx-compact-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.ctx-summary-toggle.is-open {
  background: var(--aw-surface-hover, #f5f5f7);
  border-color: color-mix(in srgb, var(--aw-ink, #1d1d1f) 18%, transparent);
}
.ctx-summary-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--aw-border, #e5e7eb);
  border-radius: 8px;
}
.ctx-summary-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11px;
  color: var(--aw-ink-muted-48, #6b7280);
}
.ctx-summary-text {
  margin: 0;
  max-height: 260px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.5;
  color: var(--aw-ink, #1f2937);
}

[data-theme="dark"] .ctx-block-title {
  color: var(--aw-ink, #e5e7eb);
}
[data-theme="dark"] .ctx-capacity-value {
  color: var(--aw-ink-muted-64, #a1a1a6);
}
[data-theme="dark"] .ctx-section-label {
  color: var(--aw-ink, #e5e7eb);
}
[data-theme="dark"] .ctx-summary-text {
  color: var(--aw-ink, #e5e7eb);
}
</style>
