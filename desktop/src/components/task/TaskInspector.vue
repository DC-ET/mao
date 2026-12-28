<template>
  <div ref="panelEl" class="task-inspector" :class="{ collapsed: panelCollapsed }" :style="panelStyle">
    <template v-if="!panelCollapsed">
      <div class="resize-handle" @mousedown="onResizeStart" @touchstart.prevent="onResizeStart"></div>

      <!-- 顶部吸顶分段页签栏：带图标，滚动时透出轻阴影 -->
      <div class="inspector-header" :class="{ 'is-scrolled': isWorkspaceScrolled && inspectorActiveTab === 'workspace' }">
        <div class="inspector-tabs" role="tablist" aria-label="任务面板">
          <button
            class="inspector-tab"
            :class="{ active: inspectorActiveTab === 'workspace' }"
            role="tab"
            :aria-selected="inspectorActiveTab === 'workspace'"
            @click="inspectorActiveTab = 'workspace'"
            @keydown="onTabKeydown"
          >
            <svg class="tab-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <rect x="2.25" y="2.25" width="4.75" height="4.75" rx="1.2" stroke="currentColor" stroke-width="1.35" />
              <rect x="9" y="2.25" width="4.75" height="4.75" rx="1.2" stroke="currentColor" stroke-width="1.35" />
              <rect x="2.25" y="9" width="4.75" height="4.75" rx="1.2" stroke="currentColor" stroke-width="1.35" />
              <rect x="9" y="9" width="4.75" height="4.75" rx="1.2" stroke="currentColor" stroke-width="1.35" />
            </svg>
            <span>任务</span>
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
            <svg class="tab-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path d="M2.25 4.5A1.5 1.5 0 0 1 3.75 3h2.6l1.3 1.4h4.6a1.5 1.5 0 0 1 1.5 1.5v5.6a1.5 1.5 0 0 1-1.5 1.5h-8.5a1.5 1.5 0 0 1-1.5-1.5V4.5Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
            </svg>
            <span>文件</span>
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
            <svg class="tab-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="4.5" cy="3.75" r="1.5" stroke="currentColor" stroke-width="1.35" />
              <circle cx="4.5" cy="12.25" r="1.5" stroke="currentColor" stroke-width="1.35" />
              <circle cx="11.5" cy="6.25" r="1.5" stroke="currentColor" stroke-width="1.35" />
              <path d="M4.5 5.25v5.5M11.5 7.75c0 2-1.2 2.75-3.2 2.75H4.5" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" />
            </svg>
            <span>Git</span>
          </button>
        </div>
      </div>

      <!-- 主任务视图：柔和灰底 + 清晰浮起白卡 + 智能折叠分区 -->
      <div
        v-show="inspectorActiveTab === 'workspace'"
        ref="workspaceScrollEl"
        class="inspector-tab-content workspace-scroll"
        @scroll.passive="onWorkspaceScroll"
      >
        <!-- 1. 任务概览卡（标题 + 运行状态 / 上下文水位） -->
        <section class="inspector-card hero-card">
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
                >
                  <span class="task-title-text">{{ displayTitle }}</span>
                  <svg
                    v-if="viewType !== 'subagent'"
                    class="task-title-edit-cue"
                    width="12"
                    height="12"
                    viewBox="0 0 16 16"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path d="M11.35 2.4a1.45 1.45 0 0 1 2.05 2.05L5.7 12.15 2.75 13l.85-2.95 7.75-7.65Z" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" />
                  </svg>
                </h3>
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
                <span>{{ phaseLabel }}</span>
                <svg class="badge-cue" width="10" height="10" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </el-tooltip>
            <span v-else class="phase-badge" :class="[phaseClass, { 'is-placeholder': showIdlePlaceholder }]">
              <span v-if="phase === 'RUNNING'" class="phase-breath-dot mao-breath"></span>
              {{ phaseLabel }}
            </span>

            <el-tooltip
              v-if="showContextDrawer"
              :content="contextDisplay ? `上下文占用 ${contextTooltip}，点击查看详情` : '查看上下文详情'"
              placement="top"
              :show-after="300"
            >
              <button
                type="button"
                class="context-badge"
                :class="contextBadgeToneClass"
                :aria-label="contextDisplay ? `上下文占用 ${contextDisplay}，查看详情` : '查看上下文详情'"
                @click="openContextDrawer"
              >
                <svg class="ctx-ring" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle class="ctx-ring-track" cx="8" cy="8" r="5.5" stroke-width="2" />
                  <circle
                    v-if="waterLevelPct && waterLevelPct > 0"
                    class="ctx-ring-fill"
                    :class="`is-${waterTone}`"
                    cx="8"
                    cy="8"
                    r="5.5"
                    stroke-width="2"
                    stroke-linecap="round"
                    :stroke-dasharray="CONTEXT_RING_CIRCUMFERENCE"
                    :stroke-dashoffset="contextRingDashOffset"
                    transform="rotate(-90 8 8)"
                  />
                </svg>
                <span class="context-badge-label">{{ contextDisplay || '0%' }}</span>
              </button>
            </el-tooltip>
            <!-- 子代理：只读占用百分比，不提供上下文详情抽屉 -->
            <el-tooltip
              v-else-if="showSubagentContextBadge"
              :content="`上下文占用 ${contextTooltip}`"
              placement="top"
              :show-after="300"
            >
              <span
                class="context-badge is-readonly"
                :class="contextBadgeToneClass"
                :aria-label="`上下文占用 ${contextDisplay}`"
              >
                <svg class="ctx-ring" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle class="ctx-ring-track" cx="8" cy="8" r="5.5" stroke-width="2" />
                  <circle
                    v-if="waterLevelPct && waterLevelPct > 0"
                    class="ctx-ring-fill"
                    :class="`is-${waterTone}`"
                    cx="8"
                    cy="8"
                    r="5.5"
                    stroke-width="2"
                    stroke-linecap="round"
                    :stroke-dasharray="CONTEXT_RING_CIRCUMFERENCE"
                    :stroke-dashoffset="contextRingDashOffset"
                    transform="rotate(-90 8 8)"
                  />
                </svg>
                <span class="context-badge-label">{{ contextDisplay }}</span>
              </span>
            </el-tooltip>
            <!-- 新建会话尚无水位：占位 0%，没有会话可开抽屉 -->
            <el-tooltip
              v-else-if="showNewTaskContextBadge"
              content="尚未开始，上下文占用为 0"
              placement="top"
              :show-after="300"
            >
              <span class="context-badge is-readonly" aria-label="上下文占用 0%">
                <svg class="ctx-ring" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle class="ctx-ring-track" cx="8" cy="8" r="5.5" stroke-width="2" />
                </svg>
                <span class="context-badge-label">0%</span>
              </span>
            </el-tooltip>
          </div>
        </section>

        <!-- 2. 环境配置卡（智能体 + 工作区一体化分组） -->
        <section v-if="agentId || agentName || showWorkspaceSection" class="inspector-card env-card">
          <div v-if="agentId || agentName" class="env-block agent-section">
            <div class="card-eyebrow-row">
              <h4 class="card-eyebrow">智能体</h4>
              <span v-if="canSwitchAgent" class="eyebrow-hint">点击切换</span>
            </div>
            <AgentSwitcher
              v-if="canSwitchAgent"
              :agent-id="agentId"
              @select="id => emit('select-agent', id)"
            >
              <div class="agent-switch-content">
                <AgentBadge
                  :agent-id="agentId || null"
                  :agent-name="agentName"
                  size="lg"
                  show-description
                />
                <svg class="workspace-chevron agent-switch-chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                  <path d="M4.5 3L7.5 6L4.5 9" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </div>
            </AgentSwitcher>
            <AgentBadge
              v-else
              :agent-id="agentId || null"
              :agent-name="agentName"
              size="lg"
              show-description
            />
          </div>

          <div v-if="(agentId || agentName) && showWorkspaceSection" class="env-divider" aria-hidden="true"></div>

          <div v-if="showWorkspaceSection" class="env-block">
            <div class="card-eyebrow-row">
              <h4 class="card-eyebrow">工作区</h4>
              <button
                v-if="sharedWorkspaceId"
                type="button"
                class="workspace-members-btn"
                title="管理共享工作区成员"
                aria-label="管理共享工作区成员"
                @click="sharedMembersVisible = true"
              >管理</button>
            </div>
            <div class="workspace-rows">
              <div
                v-if="localDeviceDisplay"
                class="task-workspace-row workspace-device-row"
                :title="localDeviceTitle"
              >
                <DevicePlatformIcon :platform="localDeviceDisplay.platform" class="workspace-device-icon" />
                <span class="workspace-device-name">{{ localDeviceDisplay.name }}</span>
                <span v-if="localDeviceDisplay.online === false" class="workspace-device-offline">离线</span>
              </div>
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
                <svg
                  v-if="canOpenFileManager"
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
        </section>

        <!-- 3. 进度卡（为 0 时隐藏；全部完成时自动折叠为紧凑进度条，1 键展开看明细） -->
        <section v-if="todos && todos.length > 0" class="inspector-card disclosure-card" :class="{ 'is-open': isSectionOpen('todos') }">
          <div class="disclosure-section" :class="{ 'is-open': isSectionOpen('todos') }">
            <div class="disclosure-head">
              <button
                type="button"
                class="disclosure-toggle"
                :aria-expanded="isSectionOpen('todos')"
                @click="toggleSection('todos')"
              >
                <svg class="section-icon" :class="{ 'is-accent': hasActiveTodos, 'is-success': isAllTodosDone }" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle cx="8" cy="8" r="5.75" stroke="currentColor" stroke-width="1.35" />
                  <path d="M5.5 8.15L7.25 9.9L10.7 6.3" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <span class="section-title">进度</span>
                <span class="section-count" :class="isAllTodosDone ? 'tone-green' : 'tone-primary'">
                  {{ todoProgressSummary }}
                </span>
              </button>
              <button
                type="button"
                class="disclosure-chevron-btn"
                aria-hidden="true"
                tabindex="-1"
                @click="toggleSection('todos')"
              >
                <svg class="disclosure-chevron" :class="{ rotated: isSectionOpen('todos') }" width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
            <div class="card-progress-track" aria-hidden="true">
              <div class="card-progress-fill" :class="{ 'is-done': isAllTodosDone }" :style="{ width: todoProgressPercent + '%' }"></div>
            </div>
            <div v-show="isSectionOpen('todos')" class="disclosure-body">
              <!-- 按会话重建，切换任务 / 边路任务 / 子代理时重置列表滚动位置 -->
              <TodoChecklist ref="todoChecklist" :key="sessionId" :todos="todos" hide-progress-bar />
            </div>
          </div>
        </section>

        <!-- 4. 自动化组合卡（当前会话关联的定时任务 + 信号哨兵；均为 0 时隐藏，非 0 时默认折叠） -->
        <section v-if="showAutomationCard" class="inspector-card disclosure-card disclosure-group-card">
          <!-- 4a. 定时任务 -->
          <div v-if="showScheduledSection" class="disclosure-section" :class="{ 'is-open': isSectionOpen('scheduled') }">
            <div class="disclosure-head">
              <button
                type="button"
                class="disclosure-toggle"
                :aria-expanded="isSectionOpen('scheduled')"
                @click="toggleSection('scheduled')"
              >
                <svg class="section-icon" :class="scheduledSummary.active > 0 ? 'is-success' : ''" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle cx="8" cy="8.5" r="5.25" stroke="currentColor" stroke-width="1.35" />
                  <path d="M8 5.75V8.75L10.1 9.95M6 2h4" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
                <span class="section-title">定时任务</span>
                <span v-if="scheduledSummary.pillText" class="section-count" :class="`tone-${scheduledSummary.pillTone}`">
                  {{ scheduledSummary.pillText }}
                </span>
              </button>
              <div class="disclosure-head-actions">
                <button
                  type="button"
                  class="head-micro-icon"
                  :disabled="scheduledLoading"
                  aria-label="刷新关联定时任务"
                  title="刷新定时任务"
                  @click.stop="refreshScheduledTasks"
                >
                  <el-icon :size="12" :class="{ 'is-spinning': scheduledLoading }"><Refresh /></el-icon>
                </button>
                <button
                  type="button"
                  class="head-micro-icon"
                  aria-label="前往定时任务管理"
                  title="前往定时任务管理"
                  @click.stop="openScheduledTasksSettings"
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path d="M4 8L8 4M8 4H4.75M8 4V7.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>
              </div>
              <button
                type="button"
                class="disclosure-chevron-btn"
                aria-hidden="true"
                tabindex="-1"
                @click="toggleSection('scheduled')"
              >
                <svg class="disclosure-chevron" :class="{ rotated: isSectionOpen('scheduled') }" width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
            <div v-show="isSectionOpen('scheduled')" class="disclosure-body">
              <SessionScheduledTasks
                :tasks="scheduledTasks"
                :loading="scheduledLoading"
                :error="scheduledError"
                @refresh="refreshScheduledTasks"
                @task-updated="applyScheduledTaskUpdate"
                @manage="openScheduledTasksSettings"
              />
            </div>
          </div>

          <div v-if="showScheduledSection && showWatchersSection" class="group-divider" aria-hidden="true"></div>

          <!-- 4b. 信号哨兵 -->
          <div v-if="showWatchersSection" class="disclosure-section" :class="{ 'is-open': isSectionOpen('watchers') }">
            <div class="disclosure-head">
              <button
                type="button"
                class="disclosure-toggle"
                :aria-expanded="isSectionOpen('watchers')"
                @click="toggleSection('watchers')"
              >
                <svg
                  class="section-icon"
                  :class="watchersSummary.disabled > 0 ? 'is-danger' : (watchersSummary.active > 0 ? 'is-success' : '')"
                  width="14"
                  height="14"
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                >
                  <circle cx="8" cy="8" r="1.5" fill="currentColor" />
                  <path d="M5.2 10.8a4 4 0 0 1 0-5.6M10.8 5.2a4 4 0 0 1 0 5.6M3.1 12.9a7 7 0 0 1 0-9.8M12.9 3.1a7 7 0 0 1 0 9.8" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                </svg>
                <span class="section-title">信号哨兵</span>
                <span v-if="watchersSummary.pillText" class="section-count" :class="`tone-${watchersSummary.pillTone}`">
                  {{ watchersSummary.pillText }}
                </span>
              </button>
              <div class="disclosure-head-actions">
                <button
                  type="button"
                  class="head-micro-icon"
                  :disabled="watchersLoading"
                  aria-label="刷新关联信号哨兵"
                  title="刷新信号哨兵"
                  @click.stop="refreshSignalWatchers"
                >
                  <el-icon :size="12" :class="{ 'is-spinning': watchersLoading }"><Refresh /></el-icon>
                </button>
                <button
                  type="button"
                  class="head-micro-icon"
                  aria-label="前往信号哨兵管理"
                  title="前往信号哨兵管理"
                  @click.stop="openSignalWatchersSettings"
                >
                  <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                    <path d="M4 8L8 4M8 4H4.75M8 4V7.25" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                </button>
              </div>
              <button
                type="button"
                class="disclosure-chevron-btn"
                aria-hidden="true"
                tabindex="-1"
                @click="toggleSection('watchers')"
              >
                <svg class="disclosure-chevron" :class="{ rotated: isSectionOpen('watchers') }" width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
            <div v-show="isSectionOpen('watchers')" class="disclosure-body">
              <SessionSignalWatchers
                :watchers="signalWatchers"
                :session-id="numericSessionId"
                :loading="watchersLoading"
                :error="watchersError"
                @refresh="refreshSignalWatchers"
                @watcher-updated="applySignalWatcherUpdate"
                @manage="openSignalWatchersSettings"
                @open-session="openSessionById"
              />
            </div>
          </div>
        </section>

        <!-- 5. 衍生任务组合卡（边路任务 + 子代理） -->
        <section class="inspector-card disclosure-card disclosure-group-card">
          <!-- 5a. 边路任务 -->
          <div class="disclosure-section" :class="{ 'is-open': isSectionOpen('sideTasks') }">
            <div class="disclosure-head">
              <button
                type="button"
                class="disclosure-toggle"
                :aria-expanded="isSectionOpen('sideTasks')"
                @click="toggleSection('sideTasks')"
              >
                <svg class="section-icon" :class="{ 'is-teal': hasRunningSideTask }" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <circle cx="4.25" cy="3.5" r="1.4" stroke="currentColor" stroke-width="1.3" />
                  <circle cx="4.25" cy="12.5" r="1.4" stroke="currentColor" stroke-width="1.3" />
                  <circle cx="11.75" cy="6.5" r="1.4" stroke="currentColor" stroke-width="1.3" />
                  <path d="M4.25 4.9v6.2M4.25 6.5h6.1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                </svg>
                <span class="section-title">边路任务</span>
                <span v-if="sideTasks && sideTasks.length > 0" class="section-count" :class="hasRunningSideTask ? 'tone-primary' : 'tone-muted'">
                  {{ sideTasks.length }}
                </span>
                <span v-else class="section-count tone-muted">0</span>
              </button>
              <button
                type="button"
                class="disclosure-chevron-btn"
                aria-hidden="true"
                tabindex="-1"
                @click="toggleSection('sideTasks')"
              >
                <svg class="disclosure-chevron" :class="{ rotated: isSectionOpen('sideTasks') }" width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
            <div v-show="isSectionOpen('sideTasks')" class="disclosure-body">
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
          </div>

          <div class="group-divider" aria-hidden="true"></div>

          <!-- 5b. 子代理 -->
          <div class="disclosure-section" :class="{ 'is-open': isSectionOpen('subagents') }">
            <div class="disclosure-head">
              <button
                type="button"
                class="disclosure-toggle"
                :aria-expanded="isSectionOpen('subagents')"
                @click="toggleSection('subagents')"
              >
                <svg class="section-icon" :class="{ 'is-violet': Boolean(dispatch?.activeChildren) }" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                  <path d="M8 2.25 9.6 6.4 13.75 8 9.6 9.6 8 13.75 6.4 9.6 2.25 8 6.4 6.4 8 2.25Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" />
                </svg>
                <span class="section-title">子代理</span>
                <span v-if="dispatch?.activeChildren" class="section-count tone-violet">{{ dispatch.activeChildren }} 个执行中</span>
                <span v-else-if="subagents && subagents.length > 0" class="section-count tone-muted">{{ subagents.length }}</span>
                <span v-else class="section-count tone-muted">0</span>
              </button>
              <button
                type="button"
                class="disclosure-chevron-btn"
                aria-hidden="true"
                tabindex="-1"
                @click="toggleSection('subagents')"
              >
                <svg class="disclosure-chevron" :class="{ rotated: isSectionOpen('subagents') }" width="12" height="12" viewBox="0 0 12 12" fill="none">
                  <path d="M3 4.5L6 7.5L9 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
                </svg>
              </button>
            </div>
            <div v-show="isSectionOpen('subagents')" class="disclosure-body">
              <SubagentList
                ref="subagentList"
                :tasks="subagents"
                :active-id="activeSubagentId"
                @open-subagent="handleOpenSubagent"
              />
            </div>
          </div>
        </section>
      </div>

      <!-- 文件树页签 -->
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

      <!-- Git 变更页签 -->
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
          :files="unstagedFiles"
          :staged-files="stagedFiles"
          :staging-supported="stagingSupported"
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
    <SharedWorkspaceMembersDrawer
      v-model:visible="sharedMembersVisible"
      :workspace-id="sharedWorkspaceId"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { navigateToSession } from '../../utils/navigateToSession'
import { FolderOpened, DocumentCopy, Share, Setting, Refresh } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox, ElTooltip } from 'element-plus'
import TodoChecklist from './TodoChecklist.vue'
import SharedWorkspaceMembersDrawer from './SharedWorkspaceMembersDrawer.vue'
import AgentBadge from '../agent/AgentBadge.vue'
import AgentSwitcher from '../chat/AgentSwitcher.vue'
import SideTaskList from './SideTaskList.vue'
import SubagentList from './SubagentList.vue'
import SessionScheduledTasks from './SessionScheduledTasks.vue'
import SessionSignalWatchers from './SessionSignalWatchers.vue'
import GitChangeList from './GitChangeList.vue'
import EnvVarsDrawer from '../chat/EnvVarsDrawer.vue'
import FileTree from '../file-browser/FileTree.vue'
import DevicePlatformIcon from '../common/DevicePlatformIcon.vue'
import type { TodoItem } from '../../types/chat'
import type { SideTaskItem, SubagentItem, TaskPhase } from '../../stores/session'
import type { ContextWindowInfo } from '../../types/chat'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'
import type { WorkspaceGitProvider } from '../../composables/workspace-git-provider'
import { useGitStatus } from '../../composables/useGitStatus'
import { useGitRepos } from '../../composables/useGitRepos'
import { useGitOperations } from '../../composables/useGitOperations'
import { useStreamWS } from '../../composables/useStreamWS'
import { useSessionAutomation } from '../../composables/useSessionAutomation'
import { getSessionCompaction } from '../../api'
import type { SessionCompactionSummary } from '../../api'
import type { GitChangedFile, GitCommitScope, GitDiffScope, GitOperationType } from '../../types/git'
import { cloudWorkspaceIndicator, channelWorkspaceLabel, extractGitRepoSlug, isChannelWorkspacePath, workspaceTailLabel } from '../../utils/cloud-project'
import { channelLabelsVersion } from '../../utils/channel-labels'
import { sharedWorkspaceNamesVersion } from '../../utils/sharedWorkspaceNames'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import type { WorkspacePathChange } from '../../utils/workspace-tab-paths'
import { copyText } from '../../utils/clipboard'
import { dispatchLabel } from '../../utils/sessionDispatch'
import { useSessionStore } from '../../stores/session'
import { scaleSectionsToCapacity } from '../../stores/session/context-window'
import { summarizeScheduledTasks, summarizeSignalWatchers } from '../../utils/sessionAutomation'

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
  listMode?: 'standard' | 'focus' | 'folded' | 'favorite'
  gitProvider?: WorkspaceGitProvider | null
  phase: TaskPhase
  panelCollapsed: boolean
  contextWindow?: ContextWindowInfo | null
  /** 当前展示对象：chat=主会话 / side_task=边路任务 / subagent=子代理 */
  viewType?: 'chat' | 'side_task' | 'subagent'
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

const router = useRouter()
const sessionStore = useSessionStore()
const sharedMembersVisible = ref(false)
const sharedWorkspaceId = computed(() => {
  const sid = props.sessionId
  if (!sid) return null
  return sessionStore.getSessionEntity?.(String(sid))?.sharedWorkspaceId ?? sessionStore.activeSession?.sharedWorkspaceId ?? null
})
const dispatch = computed(() => props.sessionId ? sessionStore.getSessionDispatch(props.sessionId) : undefined)

/** 主会话和当前边路任务可以换智能体；子代理只读。新建会话还没有会话，只展示输入区的选择。 */
const canSwitchAgent = computed(() =>
  !props.isNewTask && (props.viewType === 'chat' || props.viewType === 'side_task') && !!props.agentId,
)

const inspectorActiveTab = ref<'workspace' | 'filetree' | 'git'>('workspace')
const contextDrawerOpen = ref(false)
const workspaceScrollEl = ref<HTMLElement | null>(null)
const isWorkspaceScrolled = ref(false)

function onWorkspaceScroll() {
  isWorkspaceScrolled.value = (workspaceScrollEl.value?.scrollTop ?? 0) > 4
}

/** 进度列表的自动跟随入口（页签切回任务或展开时重算）。 */
const todoChecklist = ref<{ revealFocus: () => void } | null>(null)
/** 边路任务列表的溢出渐隐重算入口。 */
const sideTaskList = ref<{ updateOverflowHint: () => void } | null>(null)
/** 子代理列表的溢出渐隐重算入口。 */
const subagentList = ref<{ updateOverflowHint: () => void } | null>(null)

// ===== 当前会话关联的定时任务与信号哨兵 =====
const numericSessionId = computed<number | null>(() => {
  const sid = props.sessionId
  if (sid == null || sid === '') return null
  const n = Number(sid)
  return Number.isInteger(n) && n > 0 ? n : null
})

/** 新建态无会话 id，子代理无自身定时任务/哨兵绑定，均不展示自动化卡片。 */
const showAutomationSections = computed(() =>
  !props.isNewTask && numericSessionId.value != null && props.viewType !== 'subagent',
)

const {
  scheduledTasks,
  signalWatchers,
  scheduledLoading,
  watchersLoading,
  scheduledError,
  watchersError,
  refreshAll: refreshAutomation,
  refreshScheduledTasks,
  refreshSignalWatchers,
  applyScheduledTaskUpdate,
  applySignalWatcherUpdate,
} = useSessionAutomation(numericSessionId, showAutomationSections)

const scheduledSummary = computed(() => summarizeScheduledTasks(scheduledTasks.value))
const watchersSummary = computed(() => summarizeSignalWatchers(signalWatchers.value))

/** 为 0 时隐藏对应自动化分区，保持检查器精炼；两个都为 0 时整卡不渲染。 */
const showScheduledSection = computed(() =>
  showAutomationSections.value && scheduledTasks.value.length > 0,
)
const showWatchersSection = computed(() =>
  showAutomationSections.value && signalWatchers.value.length > 0,
)
const showAutomationCard = computed(() =>
  showScheduledSection.value || showWatchersSection.value,
)

function openScheduledTasksSettings() {
  void router.push('/settings/automation')
}

function openSignalWatchersSettings() {
  void router.push({ path: '/settings/automation', query: { tab: 'signal' } })
}

function openSessionById(sid: number) {
  void navigateToSession(router, sid)
}

// ===== 进度摘要与状态 =====
const todoProgressSummary = computed(() => {
  const list = props.todos
  if (!list || list.length === 0) return ''
  const done = list.filter(t => t.status === 'completed').length
  return done === list.length ? `${done}/${list.length} 已完成` : `${done}/${list.length}`
})

const todoProgressPercent = computed(() => {
  const list = props.todos
  if (!list || list.length === 0) return 0
  const done = list.filter(t => t.status === 'completed').length
  return Math.round((done / list.length) * 100)
})

const hasActiveTodos = computed(() =>
  (props.todos ?? []).some(t => t.status === 'in_progress' || t.status === 'pending'),
)

const isAllTodosDone = computed(() =>
  (props.todos?.length ?? 0) > 0 && !hasActiveTodos.value,
)

const hasRunningSideTask = computed(() =>
  (props.sideTasks ?? []).some(t => ['RUNNING', 'RESUMING', 'WAITING_APPROVAL'].includes(t.phase)),
)

// ===== 智能折叠状态管理 =====
type SectionKey = 'todos' | 'scheduled' | 'watchers' | 'sideTasks' | 'subagents'
/** 用户在本会话中手动点过的折展覆写；切换会话时重置，让每个会话回到最合理的默认视图。 */
const manualSectionOverrides = reactive<Partial<Record<SectionKey, boolean>>>({})

function defaultSectionOpen(key: SectionKey): boolean {
  switch (key) {
    case 'todos':
      // 有进行中/待办项时默认展开；全完成（如 66/66）时折叠为紧凑进度条，把首屏空间留给边路任务与子代理
      return hasActiveTodos.value
    case 'scheduled':
    case 'watchers':
      // 定时任务 / 信号哨兵非 0 时默认折叠，避免撑长侧栏，头部胶囊已直观展示运行态摘要
      return false
    case 'sideTasks':
      return (props.sideTasks?.length ?? 0) > 0
    case 'subagents':
      return (props.subagents?.length ?? 0) > 0
  }
}

function isSectionOpen(key: SectionKey): boolean {
  const manual = manualSectionOverrides[key]
  if (manual !== undefined) return manual
  return defaultSectionOpen(key)
}

function toggleSection(key: SectionKey) {
  const next = !isSectionOpen(key)
  manualSectionOverrides[key] = next
  if (next) {
    void nextTick(() => {
      if (key === 'todos') todoChecklist.value?.revealFocus()
      if (key === 'sideTasks') sideTaskList.value?.updateOverflowHint()
      if (key === 'subagents') subagentList.value?.updateOverflowHint()
    })
  }
}

watch(() => props.sessionId, () => {
  for (const key of Object.keys(manualSectionOverrides) as SectionKey[]) {
    delete manualSectionOverrides[key]
  }
  isWorkspaceScrolled.value = false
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
    return !!props.sessionId || !!props.projectKey || !!(props.isNewTask && props.newTaskWorkspace)
  }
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
      getFileDiff: (relativePath: string, _repoPath?: string, scope?: GitDiffScope) =>
        p.getFileDiff(relativePath, repoPath, scope),
      commit: (_repoPath?: string, scope?: GitCommitScope) => p.commit(repoPath, scope),
      pull: () => p.pull(repoPath),
      push: () => p.push(repoPath),
      // 侧边栏不展示暂存动作（只读两分区），但包装仍要绑 repoPath：展开的 raw 版本会写错仓库
      stage: (paths: string[] | null) => p.stage(paths, repoPath),
      unstage: (paths: string[] | null) => p.unstage(paths, repoPath),
    }
  }
  return p
})

const {
  loading: gitLoading,
  error: gitError,
  status: gitStatus,
  files: gitFiles,
  stagedFiles,
  unstagedFiles,
  stagingSupported,
  refresh: refreshGit,
  refreshRemote: refreshGitRemote,
} = useGitStatus(statusProviderRef, { enabled: gitEnabled })

// 切仓库 / 换 provider 时清空三份清单，避免闪出上一仓库的暂存 / 未暂存内容
watch(statusProviderRef, () => {
  gitFiles.value = []
  stagedFiles.value = []
  unstagedFiles.value = []
})

const showGitTab = computed(() => {
  if (!props.gitProvider) return false
  if (multiRepoMode.value) return true
  if (gitStatus.value?.isGit) return true
  if (gitStatus.value && !gitStatus.value.isGit) return false
  if (reposLoading.value) return true
  return gitLoading.value
})

// 上下文详情抽屉：任何有会话 id 的可检视对象都能打开（子代理除外）
const showContextDrawer = computed(() => !!props.sessionId && props.viewType !== 'subagent')

// 轨迹入口：任何有会话 id 的可检视对象都能打开
const showTraceEntry = computed(() => !!props.sessionId)

function openTrace() {
  emit('open-trace', props.sessionId!)
}

const gitSummaryVisible = computed(() => {
  if (!props.gitProvider) return false
  if (multiRepoMode.value) return true
  if (gitStatus.value?.isGit) return true
  if (reposLoading.value) return true
  if (gitLoading.value && gitStatus.value === null) return true
  if (reposError.value || gitError.value) return true
  return false
})

async function refreshAll(remote = true) {
  await refreshRepos()
  if (gitEnabled.value) {
    if (remote) await refreshGitRemote()
    else await refreshGit()
  }
}

const { operation: gitOperation, run: runGitOperationBase } = useGitOperations(statusProviderRef)

const gitOperationDisplay = computed<GitOperationType | null>(() =>
  gitOperation.value === 'commit' || gitOperation.value === 'pull' || gitOperation.value === 'push'
    ? gitOperation.value
    : null,
)

function runGitOperation(operation: 'commit' | 'pull' | 'push', scope?: GitCommitScope) {
  // 按 operation 分支调用：GitWriteOperationArgs 各操作的元组长度不同（pull/push 只收 1 参），
  // 不能把 scope 当第三个参数透传给 union 类型的 run。
  const task = operation === 'commit'
    ? runGitOperationBase('commit', undefined, scope)
    : operation === 'pull'
      ? runGitOperationBase('pull')
      : runGitOperationBase('push')
  void task.then(() => refreshAll())
}

/**
 * 侧边栏一步提交（提交信息由系统自动生成）：
 * - 有暂存：只提交暂存区（有未暂存时在确认文案里说明不会被提交），不追加二次确认；
 * - 无暂存：沿用「全部」文案与 scope（新端显式 all，降级不传）。
 */
async function confirmSidebarCommit() {
  const stagedCount = stagedFiles.value.length
  const unstagedCount = unstagedFiles.value.length
  const pendingPaths = new Set<string>()
  for (const file of stagedFiles.value) pendingPaths.add(file.path)
  for (const file of unstagedFiles.value) pendingPaths.add(file.path)
  const totalCount = pendingPaths.size
  if (totalCount === 0) return
  let message: string
  if (stagedCount > 0) {
    message = `将提交已暂存的 ${stagedCount} 个文件的改动，提交信息由系统自动生成。`
    if (unstagedCount > 0) message += `未暂存的 ${unstagedCount} 个文件不会被提交。`
  } else {
    message = `将提交全部 ${totalCount} 个文件的改动，提交信息由系统自动生成。`
  }
  try {
    await ElMessageBox.confirm(message, '确认提交', {
      confirmButtonText: '提交',
      cancelButtonText: '取消',
      type: 'warning',
    })
  } catch {
    return
  }
  const scope: GitCommitScope | undefined = stagingSupported.value
    ? (stagedCount > 0 ? 'staged' : 'all')
    : undefined
  runGitOperation('commit', scope)
}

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
  emit('open-git', path)
}

function openGitManager() {
  emit('open-git')
}

// ===== 上下文透视抽屉 =====
const streamWS = useStreamWS()

function openContextDrawer() {
  contextDrawerOpen.value = true
}

const contextManifest = computed(() => props.contextWindow?.manifest ?? null)
const sectionStats = computed(() => contextManifest.value?.sections ?? [])
const requestBytes = computed(() => contextManifest.value?.requestBytes ?? null)
const payloadLimitBytes = computed(() => contextManifest.value?.payloadLimitBytes ?? 0)
function formatPayloadBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  const mb = bytes / (1024 * 1024)
  return mb >= 10 ? `${mb.toFixed(1)} MB` : `${mb.toFixed(2)} MB`
}

// 上下文窗口分母的唯一来源：后端每轮按「生效窗口」算好、随上下文清单下发的 estimatedWindowTokens。
// 环和百分比都只读这一个值，避免另起 GET /models/:id 读取带来的竞态、modelId 解析失败与口径不一致。
const effectiveWindowTokens = computed<number | null>(() =>
  contextManifest.value?.estimatedWindowTokens ?? null,
)
function tokensPct(tokens: number): number | null {
  const w = effectiveWindowTokens.value
  if (!w || w <= 0) return null
  return Math.min(100, Math.round((tokens / w) * 100))
}
const waterLevelPct = computed(() => tokensPct(contextTokens.value))

/** 上下文环形图周长（r = 5.5 -> 2πr ≈ 34.5575） */
const CONTEXT_RING_CIRCUMFERENCE = +(2 * Math.PI * 5.5).toFixed(2)
const contextRingDashOffset = computed(() => {
  const pct = waterLevelPct.value
  if (pct == null || pct <= 0) return CONTEXT_RING_CIRCUMFERENCE
  const clamped = Math.max(4, Math.min(100, pct))
  return +(CONTEXT_RING_CIRCUMFERENCE * (1 - clamped / 100)).toFixed(2)
})

const waterTone = computed(() => {
  const pct = waterLevelPct.value
  if (pct == null) return 'calm'
  if (pct >= 85) return 'alert'
  if (pct >= 60) return 'warn'
  return 'calm'
})

const contextBadgeToneClass = computed(() => {
  if (waterLevelPct.value == null) return ''
  if (waterTone.value === 'alert') return 'tone-alert'
  if (waterTone.value === 'warn') return 'tone-warn'
  return ''
})

const capacitySummary = computed(() => {
  const pct = waterLevelPct.value
  const used = contextTokens.value
  const window = effectiveWindowTokens.value
  if (pct == null || window == null) return ''
  return `${formatTokenCompact(used)}/${formatTokenCompact(window)}（${pct}%）`
})

type SectionRow = {
  key: string
  label: string
  tokens: number
  count?: number
  pct: number | null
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
    setTimeout(() => { compactSubmitting.value = false }, 800)
  }
}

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
  contextDrawerOpen.value = false
  envDrawerVisible.value = false
})

watch([showFileTreeTab, showGitTab], () => {
  if (inspectorActiveTab.value === 'filetree' && !showFileTreeTab.value) {
    inspectorActiveTab.value = 'workspace'
  }
  if (inspectorActiveTab.value === 'git' && !showGitTab.value) {
    inspectorActiveTab.value = 'workspace'
  }
})

watch(inspectorActiveTab, (tab) => {
  if (tab === 'workspace') {
    void nextTick(() => {
      todoChecklist.value?.revealFocus()
      sideTaskList.value?.updateOverflowHint()
      subagentList.value?.updateOverflowHint()
    })
  }
  if (tab === 'git') {
    if (gitEnabled.value) void refreshGit()
  }
})

const ACTIVE_GIT_REFRESH_PHASES = new Set(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])
const TERMINAL_GIT_REFRESH_PHASES = new Set(['COMPLETED', 'FAILED', 'CANCELLED', 'IDLE'])

watch(() => props.phase, (phase, oldPhase) => {
  if (!oldPhase) return
  if (ACTIVE_GIT_REFRESH_PHASES.has(oldPhase) && TERMINAL_GIT_REFRESH_PHASES.has(phase)) {
    if (props.gitProvider) void refreshAll(false)
    // 本轮运行可能经工具创建/修改了定时任务或信号哨兵，回合收敛后同步刷新
    if (showAutomationSections.value) void refreshAutomation()
  }
})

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

interface FileTreeInstance {
  reveal(relPath: string): Promise<void>
  refresh(): void
}

const fileTree = ref<FileTreeInstance | null>(null)

async function revealInFileTree(relPath: string) {
  if (!showFileTreeTab.value) return
  if (inspectorActiveTab.value !== 'filetree') inspectorActiveTab.value = 'filetree'
  await nextTick()
  await fileTree.value?.reveal(relPath)
}

function refreshFileTree() {
  fileTree.value?.refresh()
}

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

const showIdlePlaceholder = computed(() => !!props.isNewTask && phaseClass.value === 'idle')

const displayTitle = computed(() => props.title || '新任务')

const { groupAliases, loadPrefs } = useTaskPanelPrefs()
void loadPrefs()

const workspaceLabel = computed(() => {
  void channelLabelsVersion.value
  void sharedWorkspaceNamesVersion.value
  const labelWorkspace = props.isNewTask ? (props.newTaskWorkspace || props.workspace) : props.workspace
  if (props.executionMode === 'CLOUD') {
    const channelAgentId = props.isNewTask ? props.agentId : (props.workspaceAgentId || props.agentId)
    const channelLabel = channelWorkspaceLabel(labelWorkspace, props.projectKey, channelAgentId, groupAliases.value)
    if (channelLabel) return channelLabel
  }
  if (props.isNewTask) {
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
    return cloudWorkspaceIndicator(props.executionMode, props.workspace, props.projectKey)
  }
  return props.workspace || ''
})

interface LocalDeviceDisplay {
  name: string
  platform: string | null
  online: boolean | null
}

/**
 * LOCAL 会话绑定的执行端设备（右侧工作区板块展示平台图标 + 设备名）。
 * 已有会话优先取展示对象自身的绑定，子会话实体未带绑定信息时回落当前主会话；
 * 新建态取输入区选中的本地设备。未绑定设备的遗留会话不展示。
 */
const localDeviceDisplay = computed<LocalDeviceDisplay | null>(() => {
  if (props.executionMode !== 'LOCAL') return null
  const devices = sessionStore.myDevices.localDevices
  if (props.isNewTask) {
    const device = sessionStore.selectedLocalDevice()
    if (!device) return null
    return { name: device.deviceName, platform: device.platform, online: device.online }
  }
  const entity = props.sessionId ? sessionStore.getSessionEntity(String(props.sessionId)) : undefined
  const session = entity && (entity.targetDeviceId || entity.targetDeviceName)
    ? entity
    : sessionStore.activeSession
  if (!session) return null
  const bound = session.targetDeviceId
    ? devices.find((item) => item.deviceId === session.targetDeviceId)
    : undefined
  const name = (bound?.deviceName || session.targetDeviceName || '').trim()
  if (!name && !session.targetDeviceId) return null
  return {
    name: name || '本地设备',
    platform: bound?.platform ?? session.platform ?? null,
    online: session.targetDeviceOnline ?? bound?.online ?? null,
  }
})

const localDeviceTitle = computed(() => {
  const device = localDeviceDisplay.value
  if (!device) return undefined
  if (device.online === false) return `${device.name} · 离线`
  if (device.online === true) return `${device.name} · 在线`
  return device.name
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
  const estimated = props.contextWindow.estimated || 0
  const actual = props.contextWindow.actual || 0
  const tokens = Math.max(estimated, actual)
  return tokens > 0 ? tokens : 0
})

const contextPercentage = computed(() => {
  const window = effectiveWindowTokens.value
  if (!contextTokens.value || !window) return null
  return (contextTokens.value / window) * 100
})

const contextDisplay = computed(() => {
  if (!contextTokens.value) return ''
  if (contextPercentage.value !== null) {
    return `${Math.round(contextPercentage.value)}%`
  }
  return formatTokenCompact(contextTokens.value)
})

const contextTooltip = computed(() => {
  if (!contextTokens.value) return ''
  const window = effectiveWindowTokens.value
  if (window) {
    return `${formatTokenCompact(contextTokens.value)}/${formatTokenCompact(window)}`
  }
  return formatTokenCompact(contextTokens.value)
})

const showSubagentContextBadge = computed(
  () => props.viewType === 'subagent' && !!props.sessionId && !!contextDisplay.value,
)

const showNewTaskContextBadge = computed(() => !!props.isNewTask && props.viewType !== 'subagent')

const panelEl = ref<HTMLElement | null>(null)
const panelWidth = ref<number | null>(null)
const MIN_WIDTH = 200
const MAX_WIDTH = 520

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
  const startWidth = panelWidth.value ?? (panelEl.value?.offsetWidth ?? 292)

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
/* ============================================
   右侧检查器：与左栏（--panel-bg）对称收框，
   内容区用轻浮白卡（--panel-surface）+ 智能折展分区。
   ============================================ */
.task-inspector {
  position: relative;
  width: var(--aw-inspector-width, 292px);
  flex-shrink: 0;
  border-left: 1px solid var(--panel-line);
  overflow: hidden;
  background: var(--panel-bg);
  display: flex;
  flex-direction: column;
}

.task-inspector.collapsed {
  display: none;
}

/* 拖拽把手完全落在面板内侧，不再被 overflow:hidden 裁掉一半 */
.resize-handle {
  position: absolute;
  top: 0;
  left: 0;
  width: 10px;
  height: 100%;
  cursor: col-resize;
  touch-action: none;
  z-index: var(--aw-z-sticky);
  display: flex;
  align-items: center;
  justify-content: flex-start;
  padding-left: 1px;
}

.resize-handle::before {
  content: '';
  width: 2px;
  height: 36px;
  border-radius: 1px;
  background: transparent;
  transition: background 0.15s ease, height 0.15s ease;
}

.resize-handle:hover::before,
.resize-handle:active::before {
  background: var(--panel-primary);
  height: 56px;
}

/* ===== 顶部吸顶分段页签栏 ===== */
.inspector-header {
  flex-shrink: 0;
  padding: 8px 10px;
  background: var(--panel-bg);
  border-bottom: 1px solid transparent;
  transition: border-color 180ms ease, box-shadow 180ms ease;
  z-index: 2;
}

.inspector-header.is-scrolled {
  border-bottom-color: var(--panel-line);
  box-shadow: var(--aw-shadow-scroll);
}

.inspector-tabs {
  display: flex;
  gap: 2px;
  padding: 3px;
  border-radius: 9px;
  background: var(--panel-hover);
}

.inspector-tab {
  flex: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 26px;
  padding: 0 7px;
  font-family: inherit;
  font-size: var(--panel-text-sub);
  font-weight: 500;
  color: var(--panel-muted);
  background: transparent;
  border: none;
  border-radius: 6.5px;
  cursor: pointer;
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease, box-shadow var(--aw-motion-fast) ease;
  white-space: nowrap;
}

.inspector-tab:hover {
  color: var(--panel-ink);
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

.tab-icon {
  flex-shrink: 0;
  opacity: 0.78;
}

.inspector-tab.active .tab-icon {
  opacity: 1;
  color: var(--panel-primary);
}

/* ===== 内容滚动区 ===== */
/* 与左栏任务列表、本面板的文件 / Git 页签同口径：完全隐藏滚动条，不占位
   （侧栏本来就窄，常驻滑块会吃掉内容宽度），滚动位置由 .inspector-header.is-scrolled
   的头部阴影表达。此前这里是 thin + hover 显形 4px 滑块，与其余三处相反。 */
.inspector-tab-content {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: none;
}

.inspector-tab-content::-webkit-scrollbar {
  display: none;
}

.workspace-scroll {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 2px 10px 18px;
}

.inspector-tab-content.file-tree-tab,
.inspector-tab-content.git-tab {
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  background: var(--panel-surface);
}

/* ===== 统一浮起卡片基础层 ===== */
.inspector-card {
  flex-shrink: 0;
  background: var(--panel-surface);
  border: 1px solid var(--panel-line);
  border-radius: 10px;
  box-shadow: var(--aw-shadow-card);
}

/* ===== 1. Hero 概览卡 ===== */
.hero-card {
  padding: 12px 12px 11px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}

.task-info-top {
  display: flex;
  align-items: flex-start;
}

.task-title-group {
  min-width: 0;
  flex: 1;
}

.task-title-row {
  display: flex;
  align-items: flex-start;
  min-width: 0;
}

.task-title {
  margin: -2px -4px;
  padding: 2px 4px;
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  max-width: calc(100% + 8px);
  font-family: var(--aw-font-display);
  font-size: 15px;
  font-weight: 600;
  line-height: 1.38;
  color: var(--panel-ink);
  letter-spacing: var(--aw-tracking);
  word-break: break-word;
  cursor: pointer;
  border-radius: 6px;
  transition: background var(--aw-motion-fast) ease;
}

.task-title-text {
  min-width: 0;
}

.task-title-edit-cue {
  flex-shrink: 0;
  color: var(--panel-muted-light);
  opacity: 0;
  transition: opacity var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
}

.task-title:not(.readonly):hover {
  background: var(--panel-hover);
}

.task-title:not(.readonly):hover .task-title-edit-cue {
  opacity: 0.9;
  color: var(--panel-muted);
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
  font-size: 15px;
  font-weight: 600;
  line-height: 1.38;
  color: var(--panel-ink);
  letter-spacing: var(--aw-tracking);
  background: var(--panel-surface-subtle);
  border: 1px solid var(--panel-primary);
  border-radius: 6px;
  padding: 2px 6px;
  outline: none;
  box-sizing: border-box;
}

.task-status-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

/* 状态 / 上下文双徽标 */
.phase-badge,
.context-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  box-sizing: border-box;
  padding: 0 9px;
  border: none;
  border-radius: var(--aw-radius-pill);
  font-family: inherit;
  font-size: var(--panel-text-micro);
  font-weight: 500;
  line-height: 1;
  letter-spacing: var(--aw-tracking);
  white-space: nowrap;
  flex-shrink: 0;
}

.phase-badge::before {
  content: '';
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.phase-badge.running::before {
  display: none;
}

.phase-badge-action {
  cursor: pointer;
  transition: filter var(--aw-motion-fast) ease;
}

.phase-badge-action:hover {
  filter: brightness(0.95);
}

.badge-cue {
  opacity: 0.55;
  margin-left: -1px;
  transition: transform var(--aw-motion-fast) ease, opacity var(--aw-motion-fast) ease;
}

.phase-badge-action:hover .badge-cue {
  opacity: 1;
  transform: translateX(1px);
}

.phase-badge.running {
  color: var(--panel-primary);
  background: var(--panel-primary-soft);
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

.phase-badge.idle {
  display: none;
}

.phase-badge.idle.is-placeholder {
  display: inline-flex;
  color: var(--panel-muted);
  background: var(--panel-hover);
}

.phase-breath-dot {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: currentColor;
}

.context-badge {
  color: var(--panel-muted);
  background: var(--panel-hover);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease;
}

.context-badge:hover {
  color: var(--panel-primary);
  background: var(--panel-primary-soft);
}

.context-badge.tone-warn {
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
}

.context-badge.tone-alert {
  color: var(--panel-red);
  background: var(--panel-red-soft);
}

.context-badge.is-readonly {
  cursor: default;
}

.context-badge.is-readonly:hover {
  color: var(--panel-muted);
  background: var(--panel-hover);
}

.ctx-ring {
  flex-shrink: 0;
  display: block;
}

.ctx-ring-track {
  stroke: color-mix(in srgb, currentColor 20%, transparent);
}

.ctx-ring-fill {
  transition: stroke-dashoffset 0.25s ease, stroke 0.2s ease;
}

.ctx-ring-fill.is-calm { stroke: var(--panel-primary); }
.ctx-ring-fill.is-warn { stroke: var(--panel-amber); }
.ctx-ring-fill.is-alert { stroke: var(--panel-red); }

/* ===== 2. 环境配置卡（智能体 + 工作区） ===== */
.env-card {
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.env-block {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.env-divider {
  height: 1px;
  background: var(--panel-line);
  margin-inline: -12px;
}

.card-eyebrow-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.card-eyebrow {
  margin: 0;
  font-size: var(--panel-text-meta);
  font-weight: 600;
  color: var(--panel-muted);
  line-height: 1.3;
}

.eyebrow-hint {
  font-size: var(--panel-text-micro);
  color: var(--panel-muted-light);
  opacity: 0;
  transition: opacity var(--aw-motion-fast) ease;
}

.agent-section:hover .eyebrow-hint {
  opacity: 1;
}

.agent-switch-content {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
}

.agent-switch-content :deep(.agent-badge) {
  flex: 1;
  min-width: 0;
}

.agent-switch-chevron {
  opacity: 0.45;
  transition: opacity var(--aw-motion-fast) ease, transform var(--aw-motion-fast) ease;
}

.agent-section:hover .agent-switch-chevron {
  opacity: 0.9;
  transform: translateX(1px);
}

.agent-section :deep(.agent-switch-trigger) {
  margin-inline: -6px;
  width: calc(100% + 12px);
  padding: 4px 6px;
  border-radius: 7px;
}

.agent-section :deep(.agent-switch-trigger:hover) {
  background: var(--panel-hover);
}

.agent-section :deep(.agent-badge-desc) {
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: normal;
}

/* 工作区行 */
.workspace-rows {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

/* 本地会话的设备行：平台图标 + 设备名，离线时补状态提示 */
.workspace-device-row {
  padding: 4px 2px 0;
  gap: 6px;
}

.workspace-device-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--panel-muted);
}

.workspace-device-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 18px;
  color: var(--panel-ink);
  letter-spacing: var(--aw-tracking);
}

.workspace-device-offline {
  flex-shrink: 0;
  font-size: var(--panel-text-micro);
  line-height: 18px;
  color: var(--panel-amber);
}

.task-workspace-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.workspace-info-row {
  align-items: flex-start;
  padding: 5px 2px;
}

.workspace-info-row .workspace-icon {
  margin-top: 2px;
}

/* 行是顶对齐（路径可换行）。箭头 12px、首行行高 18px，下移半差才落在文字正中 */
.workspace-info-row .workspace-chevron {
  margin-top: 3px;
}

.workspace-info-row.is-clickable {
  margin-inline: -6px;
  padding: 5px 8px;
  border-radius: 7px;
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease;
}

.workspace-info-row.is-clickable:hover {
  background: var(--panel-hover);
}

.workspace-info-row.is-clickable:focus-visible {
  outline: 1px solid var(--panel-primary);
  outline-offset: -1px;
}

.workspace-action-row {
  margin-inline: -6px;
  padding: 5px 8px;
  border-radius: 7px;
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease;
}

.workspace-action-row:hover {
  background: var(--panel-hover);
}

.workspace-action-row.is-multi-list {
  align-items: flex-start;
}

.workspace-action-row.is-multi-list .workspace-icon {
  margin-top: 2px;
}

.task-workspace-row .workspace-icon {
  color: var(--panel-muted);
  flex-shrink: 0;
}

.workspace-action-label {
  flex: 1;
  min-width: 0;
  text-align: left;
  font-size: 13px;
  line-height: 18px;
  color: var(--panel-ink);
  letter-spacing: var(--aw-tracking);
}

.workspace-chevron {
  flex-shrink: 0;
  color: var(--panel-muted-light);
  transition: color var(--aw-motion-fast) ease, transform var(--aw-motion-fast) ease;
}

.workspace-action-row:hover .workspace-chevron,
.workspace-info-row.is-clickable:hover .workspace-chevron {
  color: var(--panel-muted);
  transform: translateX(1px);
}

.workspace-path-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
  line-height: 18px;
}

.task-workspace-row .workspace-path {
  color: var(--panel-ink);
  font-family: var(--aw-font-mono);
  font-size: 12.5px;
  line-height: 18px;
  word-break: break-all;
}

.task-workspace-row .workspace-path.is-cloud {
  font-family: inherit;
  font-size: 13px;
  letter-spacing: var(--aw-tracking);
}

.env-vars-entry {
  appearance: none;
  border: none;
  background: transparent;
  font-family: inherit;
  font-size: inherit;
  width: calc(100% + 12px);
}

.git-summary {
  display: flex;
  flex: 1;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-size: 13px;
  line-height: 18px;
}

.git-summary-row {
  cursor: pointer;
}

.git-summary-row:focus-visible,
.env-vars-entry:focus-visible {
  outline: 1px solid var(--panel-primary);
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
  font-size: 12.5px;
  line-height: 18px;
  width: 100%;
  text-align: left;
}

.git-repo-item:hover .git-repo-name {
  color: var(--panel-primary);
}

.git-repo-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  color: var(--panel-ink);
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
  color: var(--panel-muted);
}

.git-repo-stat {
  flex-shrink: 0;
  margin-left: auto;
}

.git-unavailable-note {
  width: 100%;
  color: var(--panel-muted);
  font-size: var(--panel-text-sub);
}

/* ===== 3~5. 可折展活动卡片（进度 / 自动化组合 / 衍生任务组合） ===== */
.disclosure-card {
  overflow: hidden;
}

.disclosure-section {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}

.group-divider {
  height: 1px;
  background: var(--panel-line);
  flex-shrink: 0;
}

.disclosure-head {
  display: flex;
  align-items: center;
  min-height: 36px;
  flex-shrink: 0;
  transition: background-color var(--aw-motion-fast) ease;
}

.disclosure-head:hover {
  background: var(--panel-hover);
}

.disclosure-toggle {
  appearance: none;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 6px;
  min-height: 36px;
  padding: 7px 4px 7px 11px;
  border: none;
  background: transparent;
  color: var(--panel-ink);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
}

.disclosure-toggle:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--aw-primary-ring);
}

.section-icon {
  flex-shrink: 0;
  color: var(--panel-muted);
}

.section-icon.is-accent { color: var(--panel-primary); }
.section-icon.is-success { color: var(--panel-green); }
.section-icon.is-danger { color: var(--panel-red); }
.section-icon.is-teal { color: var(--tab-side-task); }
.section-icon.is-violet { color: var(--tab-subagent); }

.section-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--panel-ink);
  white-space: nowrap;
}

.section-count {
  padding: 1px 6.5px;
  border-radius: var(--aw-radius-pill);
  font-size: var(--panel-text-micro);
  font-weight: 550;
  font-variant-numeric: tabular-nums;
  line-height: 15px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.section-count.tone-muted {
  background: var(--panel-hover);
  color: var(--panel-muted);
}

.section-count.tone-primary {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

.section-count.tone-green {
  background: var(--panel-green-soft);
  color: var(--panel-green);
}

.section-count.tone-amber {
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
}

.section-count.tone-red {
  background: var(--panel-red-soft);
  color: var(--panel-red);
}

.section-count.tone-violet {
  background: var(--panel-violet-soft);
  color: var(--panel-violet);
}

.disclosure-chevron-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  min-height: 36px;
  padding: 0 8px 0 2px;
  border: none;
  background: transparent;
  color: var(--panel-muted-light);
  cursor: pointer;
  flex-shrink: 0;
}

.disclosure-head:hover .disclosure-chevron-btn {
  color: var(--panel-muted);
}

.disclosure-chevron {
  flex-shrink: 0;
  transition: transform 0.16s ease, color var(--aw-motion-fast) ease;
}

.disclosure-chevron.rotated {
  transform: rotate(180deg);
}

.disclosure-head-actions {
  display: flex;
  align-items: center;
  gap: 1px;
  flex-shrink: 0;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--aw-motion-fast) ease;
}

.disclosure-section.is-open .disclosure-head-actions,
.disclosure-head:hover .disclosure-head-actions,
.disclosure-head:focus-within .disclosure-head-actions {
  opacity: 1;
  pointer-events: auto;
}

.head-micro-icon {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
  transition: background-color var(--aw-motion-fast) ease, color var(--aw-motion-fast) ease;
}

.head-micro-icon:hover:not(:disabled) {
  background: color-mix(in srgb, var(--panel-ink) 8%, transparent);
  color: var(--panel-ink);
}

.head-micro-icon:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.card-progress-track {
  height: 3px;
  margin: 0 11px 9px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-hover);
  overflow: hidden;
  flex-shrink: 0;
}

.card-progress-fill {
  height: 100%;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-primary);
  transition: width 0.3s ease;
}

.card-progress-fill.is-done {
  background: var(--panel-green);
}

.disclosure-body {
  padding: 2px 10px 10px;
  flex-shrink: 0;
}

.is-spinning {
  animation: inspector-spin 0.9s linear infinite;
}

@keyframes inspector-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* ===== Git 页签与工作区辅助样式 ===== */
.git-repo-select-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--panel-line);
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
  background: var(--panel-surface-subtle);
  box-shadow: 0 0 0 1px var(--panel-line-strong) inset;
  transition: background-color 160ms ease, box-shadow 160ms ease;
}

.git-repo-select :deep(.el-select__wrapper:hover) {
  background: var(--panel-surface);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--panel-primary) 35%, var(--panel-line-strong)) inset;
}

.git-repo-select :deep(.el-select__wrapper.is-focused) {
  background: var(--panel-surface);
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--panel-primary) 22%, transparent),
              0 0 0 1px var(--panel-primary) inset;
}

.git-repo-select :deep(.el-select__selected-item),
.git-repo-select :deep(.el-select__input) {
  font-family: var(--aw-font-mono);
  font-size: var(--panel-text-sub);
}

:global(.git-repo-select-popper.el-select__popper) {
  border: 1px solid var(--panel-line-strong);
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
  font-size: var(--panel-text-sub);
}

:global(.git-repo-select-popper .el-select-dropdown__item.is-hovering) {
  background: var(--panel-hover);
}

:global(.git-repo-select-popper .el-select-dropdown__item.is-selected) {
  background: var(--panel-primary-soft);
  color: var(--panel-primary);
}

:global(.git-repo-option-name) {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  color: var(--panel-ink);
}

:global(.git-repo-option-branch) {
  flex-shrink: 0;
  margin-left: auto;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--panel-muted);
  font-family: var(--aw-font-mono);
}

:global(.git-repo-select-popper .el-select-dropdown__item.is-selected .git-repo-option-name),
:global(.git-repo-select-popper .el-select-dropdown__item.is-selected .git-repo-option-branch) {
  color: var(--panel-primary);
}

.git-branch {
  font-family: var(--aw-font-mono);
  color: var(--panel-ink);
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
  color: var(--panel-muted);
}

.git-state {
  padding: 24px 16px;
  text-align: center;
  color: var(--panel-muted);
  font-size: var(--aw-text-caption);
}

.git-state p {
  margin: 0 0 8px;
}

.git-retry {
  border: none;
  background: transparent;
  color: var(--panel-primary);
  cursor: pointer;
  font-size: var(--aw-text-caption);
}

.workspace-copy-btn {
  width: 22px;
  height: 22px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: var(--aw-radius-xs);
  color: var(--panel-muted);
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
  background: var(--panel-hover);
  color: var(--panel-primary);
}

.workspace-members-btn {
  flex-shrink: 0;
  height: 22px;
  padding: 0 6px;
  border: none;
  background: transparent;
  border-radius: var(--aw-radius-xs);
  color: var(--panel-muted);
  cursor: pointer;
  font-size: var(--panel-text-meta);
  line-height: 22px;
  white-space: nowrap;
}

.workspace-members-btn:hover {
  background: var(--panel-hover);
  color: var(--panel-primary);
}

/* 文件树、Git 变更列表在子组件里滚动，隐藏滚动条 */
.file-tree-tab :deep(.file-tree-content),
.git-tab :deep(.git-tree) {
  scrollbar-width: none;
}

.file-tree-tab :deep(.file-tree-content::-webkit-scrollbar),
.git-tab :deep(.git-tree::-webkit-scrollbar) {
  display: none;
}

[data-theme="dark"] .phase-badge-action:hover {
  filter: brightness(1.15);
}

/* ===== 窄屏（≤768px）右侧栏紧凑 ===== */
@media (max-width: 768px) {
  .workspace-scroll {
    padding: 2px 8px 14px;
    gap: 6px;
  }

  .hero-card,
  .env-card {
    padding: 9px 10px;
  }

  .task-status-row {
    gap: 5px;
  }

  .phase-badge,
  .context-badge {
    padding: 0 7px;
  }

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

  .git-branch {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
  }
}

@media (max-width: 768px), (pointer: coarse) {
  .resize-handle {
    width: 24px;
  }

  .resize-handle::before {
    width: 4px;
    height: 48px;
    border-radius: 2px;
  }
}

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
.ctx-track-fill.is-calm { background: var(--aw-primary, #0066cc); }
.ctx-track-fill.is-warn { background: var(--aw-warning, #ff9f0a); }
.ctx-track-fill.is-alert { background: var(--aw-danger, #ff3b30); }
.ctx-capacity-foot {
  font-size: 11px;
  color: var(--aw-ink-muted-40, #999);
  line-height: 1.5;
}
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

[data-theme="dark"] .ctx-block-title { color: var(--aw-ink, #e5e7eb); }
[data-theme="dark"] .ctx-capacity-value { color: var(--aw-ink-muted-64, #a1a1a6); }
[data-theme="dark"] .ctx-section-label { color: var(--aw-ink, #e5e7eb); }
[data-theme="dark"] .ctx-summary-text { color: var(--aw-ink, #e5e7eb); }
</style>
