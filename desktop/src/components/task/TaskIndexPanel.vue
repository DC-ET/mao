<template>
  <div
    ref="panelEl"
    class="task-index-panel"
    :class="{ collapsed, 'actions-hidden': !showItemActions, 'header-condensed': !showHeaderTitle, 'is-detail': isDetail }"
    :style="panelStyle"
  >
    <template v-if="!collapsed">
      <div class="sidebar-track" :class="{ 'is-detail': isDetail }">
        <section class="pane pane-groups" aria-label="会话分组">
          <div class="pane-header" :class="{ 'is-scrolled': l1Scrolled }">
            <div class="l1-top panel-header">
              <div v-if="showHeaderTitle" class="l1-title-group">
                <h1 class="pane-title panel-title">{{ listMode === 'focus' ? '聚焦' : listMode === 'folded' ? '折叠区' : listMode === 'favorite' ? '收藏' : '工作区' }}</h1>
                <span class="count-pill">{{ l1Count }}</span>
              </div>
              <div class="header-actions">
                <button
                  class="icon-btn refresh-btn mode-toggle-btn"
                  :class="{ active: listMode === 'focus' }"
                  type="button"
                  :aria-pressed="listMode === 'focus'"
                  :title="listMode === 'focus' ? '返回工作区' : '聚焦模式：查看所有待处理与运行中任务'"
                  :aria-label="listMode === 'focus' ? '返回工作区' : '聚焦模式：查看所有待处理与运行中任务'"
                  @click="toggleListMode"
                >
                  <el-icon :size="16">
                    <BellFilled v-if="listMode === 'focus'" />
                    <Bell v-else />
                  </el-icon>
                  <i v-if="showFocusDot" class="btn-dot"></i>
                </button>
                <button
                  class="icon-btn refresh-btn favorite-toggle-btn"
                  :class="{ active: listMode === 'favorite' }"
                  type="button"
                  :aria-pressed="listMode === 'favorite'"
                  :title="listMode === 'favorite' ? '返回工作区' : '收藏：查看已收藏的会话'"
                  :aria-label="listMode === 'favorite' ? '返回工作区' : '收藏：查看已收藏的会话'"
                  @click="toggleFavoriteMode"
                >
                  <el-icon :size="16">
                    <StarFilled v-if="listMode === 'favorite'" />
                    <Star v-else />
                  </el-icon>
                </button>
                <button
                  class="icon-btn refresh-btn"
                  type="button"
                  title="刷新"
                  aria-label="刷新分组列表"
                  :disabled="loading || focusLoading || favoriteLoading"
                  @click="refreshSessions"
                >
                  <el-icon :size="15" :class="{ 'is-loading': loading || focusLoading || favoriteLoading }"><Refresh /></el-icon>
                </button>
                <button
                  v-if="activeSessionId"
                  class="icon-btn refresh-btn"
                  type="button"
                  title="定位当前会话"
                  aria-label="定位当前会话"
                  @click="locateActiveSession"
                >
                  <el-icon :size="15"><Aim /></el-icon>
                </button>
              </div>
            </div>

            <div class="cta-wrap" :class="{ 'cta-wrap--l2': listMode !== 'standard' }">
              <button
                v-if="listMode === 'favorite'"
                class="back-pill-btn"
                type="button"
                title="返回工作区"
                aria-label="返回工作区"
                @click="exitFavorite"
              >
                <el-icon :size="15"><ArrowLeft /></el-icon>
                <span class="back-pill-label">返回</span>
              </button>
              <button
                v-if="listMode === 'focus'"
                class="back-pill-btn"
                type="button"
                title="返回工作区"
                aria-label="返回工作区"
                @click="exitFocus"
              >
                <el-icon :size="15"><ArrowLeft /></el-icon>
                <span class="back-pill-label">返回</span>
              </button>
              <button
                v-if="listMode === 'folded'"
                class="back-pill-btn"
                type="button"
                title="返回工作区"
                aria-label="返回工作区"
                @click="leaveFolded"
              >
                <el-icon :size="15"><ArrowLeft /></el-icon>
                <span class="back-pill-label">返回</span>
              </button>
              <button v-if="listMode !== 'folded'" class="new-session-btn new-chat-btn" type="button" @click="$emit('newTask')">
                <el-icon :size="14"><ChatLineRound /></el-icon>
                <span class="new-session-label">新会话</span>
              </button>
            </div>

            <!-- 列表过滤搜索框：只在聚焦第一层出现（工作区总览 / 折叠页第一层不放） -->
            <TaskListSearchBox
              v-if="showL1ListSearch"
              :model-value="listFilterInput"
              :placeholder="listFilterPlaceholderText"
              :loading="listFilterStatus === 'loading'"
              @update:model-value="onListFilterInput"
              @submit="onListFilterSubmit"
              @clear="onListFilterClear"
              @escape="onListFilterEscape"
            />
          </div>

          <div ref="l1ListEl" class="pane-list panel-content" @scroll="onL1Scroll">
            <div v-if="loadError && indexListEmpty" class="index-error-strip" role="alert">
              <span class="index-error-text">任务列表加载失败</span>
              <button type="button" class="index-error-retry" @click="emit('retry')">重试</button>
            </div>
            <template v-if="listMode === 'favorite'">
              <div v-if="favoriteError && favoriteSessions.length === 0" class="panel-error">
                <span>收藏列表加载失败</span>
                <button class="retry-btn" type="button" @click="loadFavorites">重试</button>
              </div>
              <div v-else-if="favoriteLoading && favoriteSessions.length === 0" class="panel-loading">加载中</div>
              <div v-else-if="favoriteFilteredSessions.length === 0" class="panel-empty">{{ favoriteEmptyText }}</div>
              <template v-else>
                <TaskSidebarSessionRow
                  v-for="session in favoriteFilteredSessions"
                  :key="session.id"
                  :session="session"
                  :status="statusOf(session)"
                  :active="String(session.id) === String(activeSessionId)"
                  :context-target="contextMenu.visible && contextMenu.sessionId === String(session.id)"
                  :editing="editingSessionId === session.id"
                  :confirming-delete="confirmingDeleteId === session.id"
                  :confirming-archive="confirmingArchiveId === session.id"
                  :show-actions="showItemActions"
                  :group-tag="workspaceLabel(session)"
                  :filter-keyword="listFilterInput.trim()"
                  v-model:editing-title="editingTitle"
                  :toggle-select="noopToggle"
                  :open-context-menu="openContextMenu"
                  :on-edit-keydown="onEditKeydown"
                  :on-edit-blur="onEditBlur"
                  :confirm-delete="confirmDelete"
                  :cancel-delete="cancelDelete"
                  :confirm-archive="confirmArchive"
                  :cancel-archive="cancelArchive"
                  :is-deleting="isDeleting"
                  :confirm-edit="confirmEdit"
                  :cancel-edit="cancelEdit"
                  :start-archive="startArchive"
                  :start-delete="startDelete"
                  :do-unarchive="doUnarchive"
                  :is-archiving="isArchiving"
                  :select-session="selectSession"
                />
              </template>
            </template>
            <template v-else-if="listMode !== 'focus'">
              <TaskSessionGroupList
                :loading="loading"
                :grouped-sessions="listMode === 'folded' ? foldedGroupList : standardVisible.visible"
                :fold-entry="listMode === 'folded' ? null : standardVisible.foldEntry"
                :archive-entry="showArchiveEntry ? { loaded: archivedLoaded, count: archivedCount } : null"
                :renaming-group-key="renamingGroupKey"
                v-model:renaming-value="renamingValue"
                :active-session-id="activeSessionId"
                :context-menu-group-key="groupContextMenu.visible ? groupContextMenu.key : null"
                :open-group="enterGroup"
                :open-group-context-menu="openGroupContextMenu"
                :set-group-rename-input="setGroupRenameInput"
                :on-group-rename-keydown="onGroupRenameKeydown"
                :on-group-rename-blur="onGroupRenameBlur"
                :group-alias-tooltip="groupAliasTooltip"
                :group-avatar-url="groupAvatarUrl"
                :status-of="statusOf"
                @open-fold="enterFolded"
                @open-archive="enterArchive"
              />
            </template>
            <template v-else>
              <TaskFilterResultList
                v-if="listFilterActive"
                :sessions="listFilterSessions"
                :keyword="sessionStore.listFilterKeyword"
                :matches="sessionStore.listFilterMatches"
                :status="listFilterStatus"
                :partial="sessionStore.listFilterPartial"
                :scanned-sessions="sessionStore.listFilterScannedSessions"
                :scope-note="listFilterScopeNoteText"
                :empty-tip="listFilterEmptyTip"
                group-tag
                :active-session-id="activeSessionId"
                :context-menu-session-id="contextMenu.visible ? contextMenu.sessionId : null"
                :context-menu-zone="contextMenu.visible ? contextMenu.zone : null"
                :confirming-delete-id="confirmingDeleteId"
                :confirming-archive-id="confirmingArchiveId"
                :editing-session-id="editingSessionId"
                v-model:editing-title="editingTitle"
                :show-item-actions="showItemActions"
                :workspace-label="workspaceLabel"
                :status-of="statusOf"
                :select-session="selectSession"
                :open-context-menu="openContextMenu"
                :on-edit-keydown="onEditKeydown"
                :on-edit-blur="onEditBlur"
                :confirm-delete="confirmDelete"
                :cancel-delete="cancelDelete"
                :confirm-archive="confirmArchive"
                :cancel-archive="cancelArchive"
                :is-deleting="isDeleting"
                :confirm-edit="confirmEdit"
                :cancel-edit="cancelEdit"
                :start-archive="startArchive"
                :start-delete="startDelete"
                :do-unarchive="doUnarchive"
                :is-archiving="isArchiving"
                :retry="onListFilterSubmit"
              />
              <TaskFocusList
                v-else
                :focus-loading="focusLoading"
                :focus-error="focusError"
                :attention-sessions="focusBuckets.attention"
                :running-sessions="focusBuckets.running"
                :unread-sessions="focusBuckets.unread"
                :done-sessions="focusBuckets.done"
                :done-total="focusDoneTotalView"
                :active-session-id="activeSessionId"
                :context-menu-session-id="contextMenu.visible && contextMenu.zone === 'standard' ? contextMenu.sessionId : null"
                :confirming-delete-id="confirmingDeleteId"
                :editing-session-id="editingSessionId"
                v-model:editing-title="editingTitle"
                :show-item-actions="showItemActions"
                :load-focus="loadFocus"
                :marking-all-read="markingAllRead"
                :mark-all-unread-read="markAllUnreadRead"
                :select-session="selectSession"
                :open-context-menu="openContextMenu"
                :on-edit-keydown="onEditKeydown"
                :on-edit-blur="onEditBlur"
                :workspace-label="workspaceLabel"
                :status-of="statusOf"
                :confirm-delete="confirmDelete"
                :cancel-delete="cancelDelete"
                :confirming-archive-id="confirmingArchiveId"
                :confirm-archive="confirmArchive"
                :cancel-archive="cancelArchive"
                :is-deleting="isDeleting"
                :confirm-edit="confirmEdit"
                :cancel-edit="cancelEdit"
                :start-archive="startArchive"
                :start-delete="startDelete"
              />
            </template>
          </div>
        </section>

        <section class="pane pane-detail" aria-label="分组会话列表">
          <div class="pane-header pane-header--detail" :class="{ 'is-scrolled': l2Scrolled }">
            <div class="l2-nav">
              <div class="l2-identity">
                <button
                  v-if="viewingGroup"
                  type="button"
                  class="l2-avatar-btn"
                  :title="groupAvatarActionTitle(viewingGroup.key)"
                  :aria-label="groupAvatarActionTitle(viewingGroup.key)"
                  :disabled="uploadingGroupAvatar"
                  :aria-disabled="canEditGroupIdentity(viewingGroup.key) ? undefined : 'true'"
                  @click="pickGroupAvatar"
                  @contextmenu.prevent="resetViewingGroupAvatar"
                >
                  <TaskSidebarAvatar
                    :mark="avatarMark(viewingGroup.label)"
                    :tone="groupAvatarTone(viewingGroup.key, viewingGroup.sessions)"
                    :kind="groupIconKind(viewingGroup.key, viewingGroup.sessions)"
                    :image-url="groupAvatarUrl(viewingGroup.key)"
                  />
                </button>
                <span v-else-if="viewingArchived" class="l2-avatar-static">
                  <TaskSidebarAvatar mark="" tone="slate" kind="archive" />
                </span>
                <div class="l2-title-stack">
                  <h2 class="l2-title" :title="detailTitle">{{ detailTitle }}</h2>
                  <div class="l2-meta">{{ detailMeta }}</div>
                </div>
              </div>
              <div class="header-actions">
                <button
                  class="icon-btn refresh-btn l2-focus-btn"
                  type="button"
                  title="聚焦模式：查看所有待处理与运行中任务"
                  aria-label="聚焦模式：查看所有待处理与运行中任务"
                  @click="enterFocus"
                >
                  <el-icon :size="16"><Bell /></el-icon>
                  <i v-if="showFocusDot" class="btn-dot"></i>
                </button>
                <button
                  v-if="viewingGroup"
                  class="icon-btn refresh-btn favorite-toggle-btn l2-favorite-btn"
                  :class="{ active: groupFavoritesOnly }"
                  type="button"
                  :aria-pressed="groupFavoritesOnly"
                  :title="groupFavoritesOnly ? '显示全部会话' : '只看本工作区的收藏'"
                  :aria-label="groupFavoritesOnly ? '显示全部会话' : '只看本工作区的收藏'"
                  @click="toggleGroupFavorites"
                >
                  <el-icon :size="16">
                    <StarFilled v-if="groupFavoritesOnly" />
                    <Star v-else />
                  </el-icon>
                </button>
                <button
                  v-if="showLocalTools"
                  class="icon-btn refresh-btn"
                  type="button"
                  title="在文件管理器中打开"
                  aria-label="在文件管理器中打开"
                  @click="viewingGroup && openGroupFolder(viewingGroup)"
                >
                  <el-icon :size="15"><FolderOpened /></el-icon>
                </button>
                <button
                  class="icon-btn refresh-btn"
                  type="button"
                  title="刷新当前分组"
                  aria-label="刷新当前分组"
                  :disabled="loading || focusLoading || favoriteLoading"
                  @click="refreshSessions"
                >
                  <el-icon :size="15" :class="{ 'is-loading': loading || focusLoading || favoriteLoading }"><Refresh /></el-icon>
                </button>
                <button
                  v-if="activeSessionId"
                  class="icon-btn refresh-btn"
                  type="button"
                  title="定位当前会话"
                  aria-label="定位当前会话"
                  @click="locateActiveSession"
                >
                  <el-icon :size="15"><Aim /></el-icon>
                </button>
              </div>
            </div>

            <div class="cta-wrap cta-wrap--l2">
              <button class="back-pill-btn" type="button" :title="viewingArchived ? '返回工作区列表 (Esc)' : '返回分组列表 (Esc)'" :aria-label="viewingArchived ? '返回工作区列表' : '返回分组列表'" @click="leaveGroup">
                <el-icon :size="15"><ArrowLeft /></el-icon>
                <span class="back-pill-label">返回</span>
              </button>
              <TaskListSearchBox
                v-if="viewingArchived"
                class="list-search--inline"
                :model-value="listFilterInput"
                :placeholder="listFilterPlaceholderText"
                :loading="listFilterStatus === 'loading'"
                @update:model-value="onListFilterInput"
                @submit="onListFilterSubmit"
                @clear="onListFilterClear"
                @escape="onListFilterEscape"
              />
              <button
                v-if="viewingGroup"
                class="new-session-btn new-chat-btn group-add-btn"
                type="button"
                title="在该分组新建任务"
                @click="viewingGroup && onGroupNewTask(viewingGroup)"
              >
                <el-icon :size="14"><ChatLineRound /></el-icon>
                <span class="new-session-label">{{ viewingGroup && viewingGroup.sessions.length === 0 ? '发起第一个会话' : '新会话' }}</span>
              </button>
            </div>

            <!-- 列表过滤搜索框：工作区第二层（本工作区内）；折叠页第一层不放，其第二层照常可搜 -->
            <TaskListSearchBox
              v-if="showL2ListSearch && !viewingArchived"
              :model-value="listFilterInput"
              :placeholder="listFilterPlaceholderText"
              :loading="listFilterStatus === 'loading'"
              @update:model-value="onListFilterInput"
              @submit="onListFilterSubmit"
              @clear="onListFilterClear"
              @escape="onListFilterEscape"
            />

            <div v-if="selecting" class="select-action-bar select-bar">
              <span class="select-count select-bar-count">已选 {{ selectedCount }} 项</span>
              <button
                class="select-archive-btn"
                type="button"
                :disabled="selectedCount === 0 || batchArchiving"
                @click="confirmBatchArchive"
              >归档</button>
              <button class="select-cancel-btn" type="button" :disabled="batchArchiving" @click="exitSelectMode">取消</button>
            </div>
          </div>

          <div ref="l2ListEl" class="pane-list panel-content" @scroll="onL2Scroll">
            <TaskFilterResultList
              v-if="listFilterActive && !groupFavoritesOnly"
              :sessions="listFilterSessions"
              :keyword="sessionStore.listFilterKeyword"
              :matches="sessionStore.listFilterMatches"
              :status="listFilterStatus"
              :partial="sessionStore.listFilterPartial"
              :scanned-sessions="sessionStore.listFilterScannedSessions"
              :scope-note="listFilterScopeNoteText"
              :empty-tip="listFilterEmptyTip"
              :group-tag="viewingArchived"
              :show-archived-tag="!viewingArchived"
              :workspace-label="workspaceLabel"
              :active-session-id="activeSessionId"
              :context-menu-session-id="contextMenu.visible ? contextMenu.sessionId : null"
              :context-menu-zone="contextMenu.visible ? contextMenu.zone : null"
              :confirming-delete-id="confirmingDeleteId"
              :confirming-archive-id="confirmingArchiveId"
              :editing-session-id="editingSessionId"
              v-model:editing-title="editingTitle"
              :show-item-actions="showItemActions"
              :status-of="statusOf"
              :select-session="selectSession"
              :open-context-menu="openContextMenu"
              :on-edit-keydown="onEditKeydown"
              :on-edit-blur="onEditBlur"
              :confirm-delete="confirmDelete"
              :cancel-delete="cancelDelete"
              :confirm-archive="confirmArchive"
              :cancel-archive="cancelArchive"
              :is-deleting="isDeleting"
              :confirm-edit="confirmEdit"
              :cancel-edit="cancelEdit"
              :start-archive="startArchive"
              :start-delete="startDelete"
              :do-unarchive="doUnarchive"
              :is-archiving="isArchiving"
              :retry="onListFilterSubmit"
            />
            <template v-else-if="viewingArchived">
              <div v-if="archivedLoading && archivedSessions.length === 0" class="panel-loading">
                <el-icon class="is-loading"><Loading /></el-icon>
              </div>
              <div v-else-if="archivedSessions.length === 0" class="panel-empty">
                暂无已归档任务
              </div>
              <TaskSidebarSessionRow
                v-for="session in archivedSessions"
                :key="session.id"
                :session="session"
                status="idle"
                zone="archived"
                :active="String(session.id) === String(activeSessionId)"
                :context-target="contextMenu.visible && contextMenu.zone === 'archived' && contextMenu.sessionId === String(session.id)"
                :editing="editingSessionId === session.id"
                :confirming-delete="confirmingDeleteId === session.id"
                :show-actions="showItemActions"
                :group-tag="workspaceLabel(session)"
                v-model:editing-title="editingTitle"
                :toggle-select="noopToggle"
                :open-context-menu="openContextMenu"
                :on-edit-keydown="onEditKeydown"
                :on-edit-blur="onEditBlur"
                :confirm-delete="confirmDelete"
                :cancel-delete="cancelDelete"
                :is-deleting="isDeleting"
                :confirm-edit="confirmEdit"
                :cancel-edit="cancelEdit"
                :start-archive="noopArchive"
                :start-delete="startDelete"
                :do-unarchive="doUnarchive"
                :is-archiving="isArchiving"
                :select-session="selectSession"
              />
            </template>
            <div v-else-if="viewingGroup && groupFavoritesOnly && favoriteError && groupFavoriteSessions.length === 0" class="panel-error">
              <span>收藏列表加载失败</span>
              <button class="retry-btn" type="button" @click="loadFavorites">重试</button>
            </div>
            <div v-else-if="viewingGroup && groupFavoritesOnly && favoriteLoading && groupFavoriteSessions.length === 0" class="panel-loading">加载中</div>
            <div v-else-if="viewingGroup && groupFavoritesOnly && visibleGroupSessions.length === 0" class="panel-empty">{{ groupFavoriteEmptyText }}</div>
            <div v-else-if="viewingGroup && visibleGroupSessions.length === 0" class="empty-state">
              <div class="empty-icon">
                <el-icon :size="20"><ChatLineRound /></el-icon>
              </div>
              <strong>「{{ viewingGroup.label }}」暂无会话</strong>
              <p>该分组下还没有任务记录，点击上方按钮开始一段新对话。</p>
              <button class="empty-cta" type="button" @click="onGroupNewTask(viewingGroup)">发起第一个会话</button>
            </div>
            <template v-else-if="viewingGroup">
              <TaskSidebarSessionRow
                v-for="session in visibleGroupSessions"
                :key="session.id"
                :session="session"
                :status="statusOf(session)"
                :active="String(session.id) === String(activeSessionId)"
                :context-target="contextMenu.visible && contextMenu.zone === 'standard' && contextMenu.sessionId === String(session.id)"
                :selecting="selecting"
                :selected="selectedIds.has(String(session.id))"
                :can-select="canSelect(session)"
                :editing="editingSessionId === session.id"
                :confirming-delete="confirmingDeleteId === session.id"
                :confirming-archive="confirmingArchiveId === session.id"
                :show-actions="showItemActions"
                v-model:editing-title="editingTitle"
                :toggle-select="toggleSelect"
                :open-context-menu="openContextMenu"
                :on-edit-keydown="onEditKeydown"
                :on-edit-blur="onEditBlur"
                :confirm-delete="confirmDelete"
                :cancel-delete="cancelDelete"
                :confirm-archive="confirmArchive"
                :cancel-archive="cancelArchive"
                :is-deleting="isDeleting"
                :confirm-edit="confirmEdit"
                :cancel-edit="cancelEdit"
                :start-archive="startArchive"
                :start-delete="startDelete"
                :do-unarchive="doUnarchive"
                :is-archiving="isArchiving"
                :select-session="selectSession"
              />
            </template>
          </div>
        </section>
      </div>
    </template>
    <div
      v-if="!collapsed && !isMobileViewport"
      class="resize-handle"
      @mousedown="onResizeStart"
      @touchstart.prevent="onResizeStart"
    ></div>

    <!-- 右键菜单（Teleport 到 body，桌面右键 / 移动端长按） -->
    <TaskContextMenu
      :context-menu="contextMenu"
      :group-context-menu="groupContextMenu"
      :select-mode="selecting"
      :menu-select-multiple="showSelectMultipleMenu ? menuSelectMultiple : undefined"
      :menu-archive="menuArchive"
      :menu-unarchive="menuUnarchive"
      :menu-edit-title="menuEditTitle"
      :menu-delete="menuDelete"
      :menu-share="menuShare"
      :menu-export-jsonl="menuExportJsonl"
      :menu-change-avatar="menuChangeAvatar"
      :menu-reset-avatar="menuResetAvatar"
      :has-session-avatar="contextSessionHasAvatar"
      :menu-toggle-favorite="menuToggleFavorite"
      :context-session-favorite="contextSessionFavorite"
      :menu-rename-group="menuRenameGroup"
      :menu-reset-group="menuResetGroup"
      :menu-reset-group-avatar="menuResetGroupAvatar"
      :menu-change-group-avatar="menuChangeGroupAvatar"
      :menu-fold-group="menuFoldGroup"
      :menu-unfold-group="menuUnfoldGroup"
      :has-group-alias="hasGroupAlias"
      :has-group-avatar="hasGroupAvatar"
      :can-edit-group-identity="canEditGroupIdentity"
    />

    <!-- 头像上传入口：工作区（第二层头像按钮 / 分组菜单「更换头像」）与会话（右键「更换头像」）共用同一校验口径。
         目标由 pendingGroupAvatarKey 在触发时锚定，input 提升到面板级使未进入第二层的分组也能从菜单上传 -->
    <input
      ref="groupAvatarInput"
      class="l2-avatar-input group-avatar-input"
      type="file"
      accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
      tabindex="-1"
      aria-hidden="true"
      @change="onGroupAvatarPicked"
    />

    <!-- 会话头像上传入口（右键「更换头像」）：菜单关闭后由 menuChangeAvatar 触发 -->
    <input
      ref="sessionAvatarInput"
      class="l2-avatar-input session-avatar-input"
      type="file"
      accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
      tabindex="-1"
      aria-hidden="true"
      @change="onSessionAvatarPicked"
    />

    <ShareDialog v-model="shareVisible" :session-id="shareSessionId" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, reactive, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { Refresh, Bell, BellFilled, ChatLineRound, ArrowLeft, FolderOpened, Aim, Star, StarFilled, Loading } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useRouter } from 'vue-router'
import { useSessionStore, ACTIVE_PHASES, type Session, type TaskPhase } from '../../stores/session'
import { api } from '../../api'
import { removeSessionTabsFor } from '../../composables/useCenterTabs'
import { useTaskPanelPrefs } from '../../composables/useTaskPanelPrefs'
import { usePanelLayout } from '../../composables/usePanelLayout'
import { useRelativeTime } from '../../composables/useRelativeTime'
import { cloudGroupKey, cloudProjectKeyForNewTask, groupIconKind, isGroupRenameable, isLocalGroupKey, isSharedGroupKey, localGroupWorkspace, newTaskWorkspaceFromSession, resolveGroupLabel, sharedWorkspaceIdFromGroupKey } from '../../utils/cloud-project'
import { rememberSharedWorkspaceName, sharedWorkspaceNamesVersion } from '../../utils/sharedWorkspaceNames'
import { rememberSharedWorkspaceAvatar, sharedWorkspaceAvatarsVersion, sharedWorkspaceAvatarUrl } from '../../utils/sharedWorkspaceAvatars'
import { channelLabelsVersion, channelWorkspaceAvatarUrl } from '../../utils/channel-labels'
import { planGroupReveal } from '../../utils/taskSidebarReveal'
import { composeStandardGroups } from '../../utils/taskSidebarFold'
import { sortSessionsInGroup } from '../../utils/taskGroupSort'
import { sessionToFocusCandidate, sortByFocusPriority, isHistoryEligible, retainFocusUnreadOrder } from '../../utils/focusSort'
import TaskSessionGroupList from './TaskSessionGroupList.vue'
import TaskFocusList from './TaskFocusList.vue'
import TaskFilterResultList from './TaskFilterResultList.vue'
import TaskListSearchBox from './TaskListSearchBox.vue'
import TaskSidebarSessionRow from './TaskSidebarSessionRow.vue'
import TaskSidebarAvatar from './TaskSidebarAvatar.vue'
import TaskContextMenu from './TaskContextMenu.vue'
import ShareDialog from './ShareDialog.vue'
import { avatarMark, groupAvatarTone, compareGroupsByRecentActivity, compareSessionsByRecentActivity, isActionableStatus, localGroupDeviceName, resolveSidebarStatus, type SidebarStatus } from './sidebarVisual'
import { downloadSessionJsonl } from '../../utils/sessionShare'
import { resolveAvatarUrl } from '../../utils/avatar'
import { uploadImages } from '../../utils/imageUpload'
import { shouldDismissContextMenuForScroll } from '../../utils/contextMenuDismiss'
import { isAndroidCapacitor } from '../../utils/capacitor'
import { DEFAULT_SESSION_SEARCH_LIMITS, getSessionSearchLimits } from '../../utils/sessionSearchLimits'
import { isListFilterVisible, listFilterPlaceholder, listFilterScopeNote } from '../../utils/taskListFilter'
import { hasTreePendingApproval, hasTreePendingQuestion } from '../../utils/sessionPendingSignals'
import type { ListFilterScope } from '../../stores/session/listFilter'

const props = defineProps<{
  collapsed: boolean
  listMode?: 'standard' | 'focus' | 'folded' | 'favorite'
  /** 任务索引初始加载失败（TaskView 传入）：列表区顶部渲染错误条（静默失败可见化） */
  loadError?: boolean
}>()

const emit = defineEmits<{
  toggle: []
  newTask: []
  retry: []
  'update:listMode': [mode: 'standard' | 'focus' | 'folded' | 'favorite']
  newTaskFromGroup: [payload: { agentId: string; executionMode: string; workspace?: string; reuseWorkspace?: boolean; cloudProjectKey?: string; permissionLevel?: string; modelId?: number; targetDeviceId?: string }]
}>()

const router = useRouter()
const sessionStore = useSessionStore()
const { loadPrefs, groupAliases, groupAvatars, foldedGroups, isGroupFolded, foldGroup, unfoldGroup, renameGroup, resetGroupAlias, setGroupAvatar } = useTaskPanelPrefs()
useRelativeTime()

const HISTORY_DAYS = 3
const SIDE_ACTIVE_PHASES = new Set<TaskPhase>(['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'])

const loading = computed(() => sessionStore.loading)
const focusLoading = computed(() => sessionStore.focusLoading)
/** 输入框的值；关键词被别处清空（返回 / 定位 / 多选）时回写。声明提前到模式 watch 之前，watch 立即执行时可用。 */
const listFilterInput = ref('')
/** 两种模式下的任务列表是否整体为空（错误条只在空列表时展示，避免盖住已有数据） */
const indexListEmpty = computed(() =>
  groupedSessions.value.length === 0
  && focusedSessions.value.length === 0
  && archivedSessions.value.length === 0
)
const archivedLoading = computed(() => sessionStore.archivedLoading)
const activeSessionId = computed(() => sessionStore.activeSessionId)
const confirmingDeleteId = ref<string | null>(null)
/** 行内归档二段确认：点归档按钮先原位确认，与删除确认互斥（同排按钮只显示一对） */
const confirmingArchiveId = ref<string | null>(null)
const editingSessionId = ref<string | null>(null)
const editingTitle = ref('')
/** 标准模式第二层正在查看的分组；null 停在分组列表。 */
const viewingGroupKey = ref<string | null>(null)
/** 标准模式第二层正在查看已归档会话列表；与 viewingGroupKey 互斥。 */
const viewingArchived = ref(false)
/** 工作区会话列表内的收藏筛选：留在当前分组，只展示本工作区已收藏会话。 */
const groupFavoritesOnly = ref(false)
const l1Scrolled = ref(false)
const l2Scrolled = ref(false)
const l1ListEl = ref<HTMLElement | null>(null)
const l2ListEl = ref<HTMLElement | null>(null)

// 聚焦模式状态
const focusError = ref(false)
/** 本次聚焦里点开过的未读会话。已读后仍留在「待查看」原位置，直到刷新或离开聚焦。 */
const pinnedFocusUnreadIds = ref(new Set<string>())
const markingAllRead = ref(false)
/** 「待查看」上次的展示顺序。点开未读时用来把那一行钉在原地。 */
const stickyUnreadIds = ref<string[]>([])

function resetFocusUnreadPins() {
  pinnedFocusUnreadIds.value = new Set()
  stickyUnreadIds.value = []
}

// --- 多选批量归档（P2，仅标准模式，决策 4）---
const selecting = ref(false)
const selectedIds = ref<Set<string>>(new Set())
const batchArchiving = ref(false)
const selectedCount = computed(() => selectedIds.value.size)

function enterSelectMode() {
  // 与列表过滤互斥：过滤结果是跨页的命中集合，不是「当前列表」，不能拿来做批量归档
  sessionStore.clearListFilter()
  selecting.value = true
  selectedIds.value = new Set()
}

function exitSelectMode() {
  selecting.value = false
  selectedIds.value = new Set()
}

function canSelect(session: Session): boolean {
  // 与 archiveSessions 的 targets 过滤同口径：运行中（含 WAITING_APPROVAL / CANCELLING /
  // RESUMING）与已归档不可批量归档。注意与单条归档的语义差异：单条对同集合是「确认后可归档」，
  // 批量静默跳过（C14，确认弹窗文案已明示）。
  return session.status !== 'ARCHIVED' && !ACTIVE_PHASES.has(session.phase)
}

function toggleSelect(session: Session) {
  const sid = String(session.id)
  if (!canSelect(session)) return
  const next = new Set(selectedIds.value)
  if (next.has(sid)) next.delete(sid)
  else next.add(sid)
  selectedIds.value = next
}

async function confirmBatchArchive() {
  const ids = [...selectedIds.value]
  if (ids.length === 0) return
  try {
    await ElMessageBox.confirm(
      `确定归档选中的 ${ids.length} 个任务吗？运行中的任务将自动跳过。`,
      '批量归档',
      { confirmButtonText: '归档', cancelButtonText: '取消', type: 'warning' }
    )
  } catch {
    return // 用户取消
  }
  batchArchiving.value = true
  try {
    const { archived, skipped } = await sessionStore.archiveSessions(ids)
    if (archived > 0 && skipped > 0) ElMessage.success(`已归档 ${archived} 个，${skipped} 个跳过`)
    else if (archived > 0) ElMessage.success(`已归档 ${archived} 个`)
    else if (skipped > 0) ElMessage.warning(`已跳过 ${skipped} 个（运行中或已归档）`)
    else ElMessage.info('没有可归档的任务')
  } finally {
    batchArchiving.value = false
  }
  exitSelectMode()
}

// 模式切换 / 面板收起时退出选择态：聚焦模式不开多选（决策 4），收起后面板不可见
watch(() => props.listMode, () => { if (selecting.value) exitSelectMode() })

// 右键菜单状态
const contextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  sessionId: null as string | null,
  zone: 'standard' as 'standard' | 'archived',
})

// 分组头右键菜单状态
const groupContextMenu = reactive({
  visible: false,
  x: 0,
  y: 0,
  key: '',
  /** 菜单来源列表：standard 标准列表（首项折叠工作区）/ folded 折叠页（首项移出折叠区） */
  zone: 'standard' as 'standard' | 'folded',
})

// 分组行内重命名状态（与既有会话重命名交互一致：Enter 提交 / Esc 取消 / 失焦提交 / 空值重置）
const renamingGroupKey = ref<string | null>(null)
const renamingValue = ref('')
let groupRenameInputEl: HTMLInputElement | null = null

function setGroupRenameInput(_key: string, el: unknown) {
  // 只记引用：Vue3 function ref 在每次重渲染都会执行，这里若 focus/select 会吞掉用户输入
  // （运行中会话的 WS 推送会触发列表重渲染）。
  groupRenameInputEl = (el as HTMLInputElement | null) ?? null
}

/** 聚焦模式：全量 ACTIVE 主会话按优先级排序（服务端 tree* 信号 + 实时信号）。 */
const focusedSessions = computed<Session[]>(() => {
  const all = sessionStore.focusedSessions
  const byId = new Map(all.map((s) => [String(s.id), s]))
  return sortByFocusPriority(all.map(sessionToFocusCandidate))
    .map((c) => byId.get(String(c.id)))
    .filter((s): s is Session => !!s)
})

/** 历史折叠：已完成且超过 3 天无更新的任务 */
const historySessions = computed(() => focusedSessions.value.filter(s => isHistoryEligible(s, HISTORY_DAYS)))

const archivedSessions = computed(() => sessionStore.archivedSessions)
const archivedLoaded = computed(() => sessionStore.archivedLoaded)
const archivedCount = computed(() => {
  let total = 0
  for (const meta of sessionStore.archivedGroupMeta.values()) total += meta.total
  return total > 0 ? total : archivedSessions.value.length
})

/** 聚焦模式使用全量数据，平铺列表不应包含已折叠进历史的已完成任务 */
const focusMainSessions = computed(() => {
  const historyIds = new Set(historySessions.value.map(s => String(s.id)))
  return focusedSessions.value.filter(s => !historyIds.has(String(s.id)))
})

/** 收藏视图（技术方案 2026-12-23）：顶部星标进入，跨工作区平铺全部收藏会话。 */
function enterFavorite() {
  if (props.listMode === 'favorite') return
  // 从工作区会话列表直接进收藏：先离开当前分组，轨道滑回第一层收藏列表。
  viewingGroupKey.value = null
  viewingArchived.value = false
  emit('update:listMode', 'favorite')
}

function exitFavorite() {
  skipGroupRevealForSession = activeSessionId.value ? String(activeSessionId.value) : null
  revealToken += 1
  viewingGroupKey.value = null
  viewingArchived.value = false
  emit('update:listMode', 'standard')
}

function toggleFavoriteMode() {
  if (props.listMode === 'favorite') {
    exitFavorite()
    return
  }
  enterFavorite()
}

/** 工作区会话列表：星标只筛本工作区收藏，不跳到跨工作区收藏页。 */
function toggleGroupFavorites() {
  if (groupFavoritesOnly.value) {
    groupFavoritesOnly.value = false
    listFilterInput.value = ''
    return
  }
  if (selecting.value) exitSelectMode()
  if (listFilterActive.value) sessionStore.clearListFilter()
  listFilterInput.value = ''
  groupFavoritesOnly.value = true
  void loadFavorites()
}

const favoriteError = ref(false)

async function loadFavorites() {
  favoriteError.value = false
  try {
    await sessionStore.fetchFavoriteSessions(sessionStore.favoritesLoaded)
  } catch {
    favoriteError.value = true
  }
}

const noopToggle = () => {}
const noopArchive = () => {}

function enterFocus() {
  if (props.listMode === 'focus') return
  // 从工作区会话列表直接进聚焦：先离开当前分组，轨道滑回第一层聚焦列表。
  viewingGroupKey.value = null
  viewingArchived.value = false
  emit('update:listMode', 'focus')
}

function toggleListMode() {
  if (props.listMode === 'focus') {
    exitFocus()
    return
  }
  enterFocus()
}

function exitFocus() {
  // 退出会改变定位键，随后的自动定位会把当前会话推进分组。这里先拦住，停在工作区列表。
  skipGroupRevealForSession = activeSessionId.value ? String(activeSessionId.value) : null
  revealToken += 1
  viewingGroupKey.value = null
  viewingArchived.value = false
  emit('update:listMode', 'standard')
}

/** 进入折叠工作区列表页（点击折叠区入口行）。与 Bell 切换模式同类：抽屉保持展开，不关闭。 */
function enterFolded() {
  viewingGroupKey.value = null
  viewingArchived.value = false
  emit('update:listMode', 'folded')
}

/** 返回标准列表（折叠页返回 pill / Esc / 空折叠页自动返回共用）。 */
function leaveFolded() {
  viewingGroupKey.value = null
  viewingArchived.value = false
  emit('update:listMode', 'standard')
}

async function loadFocus() {
  focusError.value = false
  resetFocusUnreadPins()
  try {
    // 还没有聚焦数据时要露出加载态；已有列表则静默刷新，避免整表闪一下。
    await sessionStore.fetchFocusSessions(sessionStore.focusLoaded)
  } catch {
    focusError.value = true
  }
}

async function loadArchive(silent = false) {
  try {
    await sessionStore.fetchArchivedSessions(silent)
  } catch {
    // 静默失败，下次进入重试
  }
}

/** 点击工作区列表末尾「已归档」伪工作区：进入第二层归档会话列表。 */
function enterArchive() {
  if (selecting.value) exitSelectMode()
  if (listFilterActive.value) sessionStore.clearListFilter()
  groupFavoritesOnly.value = false
  viewingGroupKey.value = null
  viewingArchived.value = true
  l2Scrolled.value = false
  void loadArchive(sessionStore.archivedLoaded)
  nextTick(() => {
    if (l2ListEl.value) l2ListEl.value.scrollTop = 0
  })
}

function openContextMenu(e: MouseEvent, session: Session, zone: 'standard' | 'archived') {
  // 互斥：会话菜单打开时关闭分组菜单，避免两个浮层叠加
  closeGroupContextMenu()
  contextMenu.sessionId = String(session.id)
  contextMenu.zone = zone
  contextMenu.x = e.clientX
  contextMenu.y = e.clientY
  contextMenu.visible = true
}

function closeContextMenu() {
  contextMenu.visible = false
}

function menuSelectMultiple() {
  closeContextMenu()
  enterSelectMode()
}

function menuArchive() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (id) void doArchive(id)
}

function menuUnarchive() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (id) void sessionStore.unarchiveSession(id)
}

function menuEditTitle() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  const session = menuSessionEntity(id)
  if (session) startEdit(new MouseEvent('click'), session)
}

function menuDelete() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  // 窄面板（<200px）与多选态都没有行内确认按钮宿主（选择态下 .session-item-actions
  // 整块隐藏）：改走确认弹窗完成删除。否则 confirmingDeleteId 写入后无可见承接，
  // 右键删除静默失效，只能退出选择态后才「延迟出现」确认按钮
  if (!showItemActions.value || selecting.value) {
    void deleteSessionViaDialog(id)
    return
  }
  confirmingDeleteId.value = id
}

const shareVisible = ref(false)
const shareSessionId = ref('')

function menuShare() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  shareSessionId.value = id
  shareVisible.value = true
}

function menuExportJsonl() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (id) void downloadSessionJsonl(id)
}

/** 右键菜单读会话实体：主表优先，过滤旁路表兜底（搜索命中但不在当前列表投影的会话只在旁路表）。 */
function menuSessionEntity(id: string) {
  return sessionStore.getSessionEntity(id) ?? sessionStore.findFilterEntity(id)
}

/** 当前右键会话是否已收藏：决定菜单文案「收藏 / 取消收藏」 */
const contextSessionFavorite = computed(() => {
  const id = contextMenu.sessionId
  if (!id) return false
  return !!menuSessionEntity(id)?.isFavorite
})

async function menuToggleFavorite() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  const next = !(menuSessionEntity(id)?.isFavorite ?? false)
  const ok = await sessionStore.setSessionFavorite(id, next)
  if (!ok) ElMessage.error(next ? '收藏失败，请稍后重试' : '取消收藏失败，请稍后重试')
}

/** 当前右键会话是否已设置自定义头像：决定「恢复默认头像」入口显隐 */
const contextSessionHasAvatar = computed(() => {
  const id = contextMenu.sessionId
  if (!id) return false
  return !!menuSessionEntity(id)?.avatarUrl
})

function menuChangeAvatar() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  sessionAvatarInput.value?.click()
}

function menuResetAvatar() {
  const id = contextMenu.sessionId
  closeContextMenu()
  if (!id) return
  void sessionStore.updateSessionAvatar(id, null)
}

/** 会话头像上传入口（右键「更换头像」弹出文件选择） */
const sessionAvatarInput = ref<HTMLInputElement | null>(null)

/** 沿用分组头像的格式/大小校验与上传链路；上传成功后经 store 回显到列表 */
async function onSessionAvatarPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const id = contextMenu.sessionId
  if (!file || !id) return
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) {
    ElMessage.warning('请选择 jpg、png 或 webp 图片')
    return
  }
  if (file.size > GROUP_AVATAR_MAX_BYTES) {
    ElMessage.warning('图片不能超过 5MB')
    return
  }
  try {
    const urls = await uploadImages([file], id)
    const url = urls[0]
    if (!url || !resolveAvatarUrl(url)) {
      if (url) ElMessage.warning('头像地址无效，请重新上传')
      return
    }
    await sessionStore.updateSessionAvatar(id, url)
    ElMessage.success('头像已更新')
  } catch {
    ElMessage.error('头像上传失败')
  }
}

function hasGroupAlias(key: string): boolean {
  // 共享工作区的名称归工作区所有，个人别名不生效
  if (isSharedGroupKey(key)) return false
  return !!groupAliases.value[key]?.trim()
}

/**
 * 能不能改这个分组的名称 / 头像：普通分组人人可改自己的视图；
 * 共享工作区归工作区所有，只有管理员能改（后端同样拦截，角色未知时按不可改处理）。
 */
function canEditGroupIdentity(key: string): boolean {
  const sharedId = sharedWorkspaceIdFromGroupKey(key)
  if (sharedId == null) return true
  return sessionStore.getSharedWorkspaceRole(sharedId) === 'ADMIN'
}

/**
 * 共享工作区改名 / 换头像：写工作区本身，服务端随后推给全部成员。
 * 这里先按返回值更新本地的名称 / 头像表，不必等事件；失败提示由 api 拦截器统一弹出。
 */
async function updateSharedWorkspace(sharedId: number, patch: { name?: string; avatarUrl?: string | null }): Promise<void> {
  try {
    const { data } = await api.patch(`/shared-workspaces/${sharedId}`, patch)
    rememberSharedWorkspaceName(sharedId, data?.name)
    rememberSharedWorkspaceAvatar(sharedId, data?.avatarUrl)
    sessionStore.invalidateCloudProjectsCache?.()
  } catch {
    // 失败提示由 api 拦截器统一弹出
  }
}

function hasGroupAvatar(key: string): boolean {
  return !!groupAvatarUrl(key)
}

function groupAvatarUrl(key: string): string | undefined {
  // 接口头像异步到达：读版本号建立依赖，名称表更新后头像重算。
  void channelLabelsVersion.value
  const sharedId = sharedWorkspaceIdFromGroupKey(key)
  if (sharedId != null) {
    // 共享工作区：头像归工作区所有，成员共用一份（个人上传的头像不再覆盖）
    void sharedWorkspaceAvatarsVersion.value
    return resolveAvatarUrl(sharedWorkspaceAvatarUrl(sharedId))
  }
  // 用户上传的头像优先；未上传时用飞书接口头像（机器人头像 / 群头像），再回退默认图标。
  const uploaded = resolveAvatarUrl(groupAvatars.value[key])
  if (uploaded) return uploaded
  return resolveAvatarUrl(channelWorkspaceAvatarUrl(groupWorkspacePathOf(key)))
}

/** 分组 key → 代表工作区路径（群 key 直接取路径，私聊 key 取组内首个会话的 workspace）。 */
function groupWorkspacePathOf(key: string): string | null {
  if (key.startsWith('FEISHU_GROUP:')) return key.substring('FEISHU_GROUP:'.length)
  const group = groupedSessions.value.find((item) => item.key === key)
  return group?.sessions[0]?.workspace ?? null
}

function groupAvatarActionTitle(key: string): string {
  if (!canEditGroupIdentity(key)) return '仅管理员可修改工作区头像'
  return hasGroupAvatar(key) ? '点击更换头像，右键恢复默认' : '点击上传头像'
}

const groupAvatarInput = ref<HTMLInputElement | null>(null)
const uploadingGroupAvatar = ref(false)
const GROUP_AVATAR_MAX_BYTES = 5 * 1024 * 1024
/** 本次上传的目标分组 key：第二层头像按钮与分组菜单「更换头像」两个入口在触发时锚定 */
const pendingGroupAvatarKey = ref('')

function pickGroupAvatar() {
  const key = viewingGroupKey.value || ''
  // 非管理员不置 disabled：按钮保持可悬停，点了给一句原因，比一个没反应的灰按钮好懂
  if (!canEditGroupIdentity(key)) {
    ElMessage.warning('仅管理员可修改工作区头像')
    return
  }
  pendingGroupAvatarKey.value = key
  groupAvatarInput.value?.click()
}

/** 分组菜单「更换头像」：菜单关闭后弹文件选择，目标分组以右键时的 key 为准 */
function menuChangeGroupAvatar() {
  const key = groupContextMenu.key
  closeGroupContextMenu()
  if (!key || !canEditGroupIdentity(key)) return
  pendingGroupAvatarKey.value = key
  groupAvatarInput.value?.click()
}

async function resetViewingGroupAvatar() {
  const key = viewingGroupKey.value
  if (!key || !hasGroupAvatar(key)) return
  if (!canEditGroupIdentity(key)) {
    ElMessage.warning('仅管理员可修改工作区头像')
    return
  }
  const sharedId = sharedWorkspaceIdFromGroupKey(key)
  if (sharedId != null) {
    await updateSharedWorkspace(sharedId, { avatarUrl: null })
    return
  }
  setGroupAvatar(key, null)
  ElMessage.success('已恢复默认头像')
}

async function onGroupAvatarPicked(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  const key = pendingGroupAvatarKey.value
  if (!file || !key || !canEditGroupIdentity(key)) return
  const allowed = /^image\/(jpeg|png|webp)$/.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name)
  if (!allowed) {
    ElMessage.warning('请选择 jpg、png 或 webp 图片')
    return
  }
  if (file.size > GROUP_AVATAR_MAX_BYTES) {
    ElMessage.warning('图片不能超过 5MB')
    return
  }
  uploadingGroupAvatar.value = true
  try {
    const urls = await uploadImages([file])
    const url = urls[0]
    if (!url || !resolveAvatarUrl(url)) {
      if (url) ElMessage.warning('头像地址无效，请重新上传')
      return
    }
    const sharedId = sharedWorkspaceIdFromGroupKey(key)
    if (sharedId != null) {
      await updateSharedWorkspace(sharedId, { avatarUrl: url })
    } else {
      setGroupAvatar(key, url)
    }
  } finally {
    uploadingGroupAvatar.value = false
  }
}

/** 存在别名时 tooltip 提示真实推导名，避免用户忘记别名对应的目录/渠道身份。 */
function groupAliasTooltip(key: string): string {
  const alias = isSharedGroupKey(key) ? '' : groupAliases.value[key]?.trim()
  if (!alias) return ''
  // 推导名需带 group 内 session：飞书/钉钉标签依赖 agentName，缺省会显示「未知 Agent」
  const group = groupedSessions.value.find((g) => g.key === key)
  return `${alias}（${resolveGroupLabel(key, {}, group?.sessions?.[0])}）`
}

function openGroupContextMenu(e: MouseEvent, key: string) {
  if (!isGroupRenameable(key) && !hasGroupAlias(key) && !hasGroupAvatar(key)) return
  // 互斥：分组菜单打开时关闭会话菜单，避免两个浮层叠加
  closeContextMenu()
  groupContextMenu.key = key
  groupContextMenu.zone = props.listMode === 'folded' ? 'folded' : 'standard'
  groupContextMenu.x = e.clientX
  groupContextMenu.y = e.clientY
  groupContextMenu.visible = true
}

function menuRenameGroup() {
  const key = groupContextMenu.key
  closeGroupContextMenu()
  if (!key) return
  startGroupRename(key)
}

function menuResetGroup() {
  const key = groupContextMenu.key
  closeGroupContextMenu()
  // 共享工作区没有个人别名可重置（菜单项也不显示）
  if (!key || isSharedGroupKey(key)) return
  resetGroupAlias(key)
  ElMessage.success('已恢复默认名称')
}

async function menuResetGroupAvatar() {
  const key = groupContextMenu.key
  closeGroupContextMenu()
  if (!key || !canEditGroupIdentity(key)) return
  const sharedId = sharedWorkspaceIdFromGroupKey(key)
  if (sharedId != null) {
    await updateSharedWorkspace(sharedId, { avatarUrl: null })
    return
  }
  setGroupAvatar(key, null)
  ElMessage.success('已恢复默认头像')
}

/** 折叠工作区（标准列表右键首项）：只改折叠偏好，不动会话数据；活跃会话所在组允许折叠。 */
function menuFoldGroup() {
  const key = groupContextMenu.key
  closeGroupContextMenu()
  if (!key) return
  foldGroup(key)
  ElMessage.success('已折叠')
}

/** 移出折叠区（折叠页右键首项）：组回标准列表按活跃排序位置。 */
function menuUnfoldGroup() {
  const key = groupContextMenu.key
  closeGroupContextMenu()
  if (!key) return
  unfoldGroup(key)
  ElMessage.success('已移出折叠区')
}

function closeGroupContextMenu() {
  groupContextMenu.visible = false
}

function startGroupRename(key: string) {
  if (!canEditGroupIdentity(key)) return
  // 顺手关掉可能打开的会话右键菜单，避免两个浮层叠加
  closeContextMenu()
  renamingGroupKey.value = key
  // 预填当前展示名（别名优先，无别名则推导名），与会话重命名预填标题的交互一致。
  // 优先取 groupedSessions 的 label：与分组头同源，且飞书/钉钉推导名带 agentName。
  const group = groupedSessions.value.find((g) => g.key === key)
  renamingValue.value = group?.label ?? resolveGroupLabel(key, groupAliases.value)
  nextTick(() => {
    if (groupRenameInputEl) {
      groupRenameInputEl.focus()
      groupRenameInputEl.select()
    }
  })
}

function onGroupRenameBlur() {
  nextTick(() => {
    if (!renamingGroupKey.value) return
    void confirmGroupRename()
  })
}

async function confirmGroupRename() {
  const key = renamingGroupKey.value
  const value = renamingValue.value.trim()
  if (!key) return
  const sharedId = sharedWorkspaceIdFromGroupKey(key)
  if (sharedId != null) {
    // 共享工作区：改名写工作区本身，全部成员一起变。空值不是「重置」（工作区名不能为空），直接收起；
    // 没变化就不发请求。
    renamingGroupKey.value = null
    renamingValue.value = ''
    if (!value || value === resolveGroupLabel(key, groupAliases.value)) return
    await updateSharedWorkspace(sharedId, { name: value })
    return
  }
  // 别名保存在本地偏好（renamedGroup 走 300ms 防抖 PUT），无异步失败路径；空值等价于重置。
  if (value) {
    renameGroup(key, value)
  } else if (hasGroupAlias(key)) {
    resetGroupAlias(key)
  }
  renamingGroupKey.value = null
  renamingValue.value = ''
}

function cancelGroupRename() {
  renamingGroupKey.value = null
  renamingValue.value = ''
}

function onGroupRenameKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    void confirmGroupRename()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation() // 重命名输入的 Esc 不冒泡成全局回退（与 onEditKeydown 同口径）
    cancelGroupRename()
  }
}

/** 窄面板删除兜底：确认弹窗 + 与行内确认相同的删除/跳转逻辑。 */
async function deleteSessionViaDialog(sessionId: string) {
  try {
    await ElMessageBox.confirm('确定删除该任务吗？删除后无法恢复。', '确认删除', {
      confirmButtonText: '删除',
      cancelButtonText: '取消',
      type: 'warning',
    })
  } catch {
    return // 用户取消
  }
  const wasActive = sessionStore.activeSessionId === sessionId
  const deleted = await sessionStore.deleteSession(sessionId)
  if (!deleted) {
    ElMessage.error('删除失败，请稍后重试')
    return
  }
  // 选择态下删掉的正是已勾选的行：同步剔除勾选集。否则计数虚高，再点批量归档会把
  // 已删除会话传给 store，被 targets 过滤计成「跳过」，toast 口径莫名
  if (selecting.value) {
    const next = new Set(selectedIds.value)
    next.delete(String(sessionId))
    selectedIds.value = next
  }
  // 删除成功后清理该会话的 Tab 状态，避免模块级 Map 无界增长 / 恢复归档时串出旧 Tab
  removeSessionTabsFor(sessionId)
  if (wasActive && sessionStore.sessions.length > 0) {
    const next = sessionStore.sessions[0]
    sessionStore.setActiveSession(next.id)
    router.push(`/tasks/${next.id}`)
  } else if (wasActive) {
    router.push({ name: 'Home', query: { newTask: '1' } })
  }
}

function startArchive(e: MouseEvent, session: Session) {
  e.stopPropagation()
  // 行内归档改二段确认（与删除确认同款、互斥）：先原位变确认/取消对，confirmArchive 才真正归档
  confirmingDeleteId.value = null
  confirmingArchiveId.value = String(session.id)
}

/** 归档：运行中 / 待审批任务弹确认提示；其余直接归档。 */
async function doArchive(id: string) {
  const entity = menuSessionEntity(String(id))
  if (!entity) return
  const busy = ['RUNNING', 'RESUMING', 'WAITING_APPROVAL', 'CANCELLING'].includes(entity.phase)
  if (busy) {
    try {
      await ElMessageBox.confirm(
        '任务仍在运行中，归档后完成 / 待审批将不再在主列表提醒，确定归档？',
        '归档确认',
        { confirmButtonText: '归档', cancelButtonText: '取消', type: 'warning' }
      )
    } catch {
      return // 用户取消
    }
  }
  await sessionStore.archiveSession(id)
}

function doUnarchive(id: string) {
  void sessionStore.unarchiveSession(id)
}

function isArchiving(id: string): boolean {
  return sessionStore.isArchiving(String(id))
}

function isDeleting(id: string): boolean {
  return sessionStore.isDeleting(String(id))
}

function workspaceLabel(session: Session): string {
  const key = cloudGroupKey(session)
  return resolveGroupLabel(key, groupAliases.value, session)
}

// 进入聚焦模式时加载全量数据；已加载则静默刷新
watch(
  () => props.listMode,
  (mode, prev) => {
    if (mode === 'focus') {
      void loadFocus()
    }
    if (mode === 'favorite') {
      void loadFavorites()
    }
    // 收藏视图的本地搜索词只在当前视图生效，离开即清空
    if (mode === 'favorite' || prev === 'favorite') {
      listFilterInput.value = ''
    }
    // 已归档第二层只在标准工作区列表里存在；切到其它模式先收起，防状态残留
    if (mode !== 'standard' && viewingArchived.value) {
      viewingArchived.value = false
    }
  },
  { immediate: true }
)

// 点击菜单外关闭右键菜单。首击必须只关菜单不穿透（原生菜单语义）：
// capture 阶段吞掉该 click，否则会先冒泡触发菜单下方元素（如误进其他分组/会话）再关菜单
function onGlobalClick(e: MouseEvent) {
  if (!contextMenu.visible && !groupContextMenu.visible) return
  const target = e.target instanceof Element ? e.target : null
  if (target && target.closest('.task-context-menu')) return
  e.preventDefault()
  e.stopPropagation()
  closeContextMenu()
  closeGroupContextMenu()
}
/**
 * 面板内逐层回退（Esc / 安卓返回手势共用）：多选 → 右键菜单 → 行内编辑 → 分组详情 → 折叠区 → 聚焦。
 * 消费一层返回 true；已停在工作区列表返回 false（安卓返回手势据此收起抽屉）。
 */
function stepBackWithinPanel(): boolean {
  // 选择模式下优先退出多选（输入行的 Esc 已在输入处理器内处理并 return）
  if (selecting.value) {
    exitSelectMode()
    return true
  }
  if (contextMenu.visible || groupContextMenu.visible) {
    closeContextMenu()
    closeGroupContextMenu()
    return true
  }
  // 列表过滤态：先清空关键词（停在当前范围），再按一次才离开这一层
  if (listFilterActive.value) {
    sessionStore.clearListFilter()
    return true
  }
  if (props.listMode === 'favorite' && listFilterInput.value.trim()) {
    listFilterInput.value = ''
    return true
  }
  if (groupFavoritesOnly.value && listFilterInput.value.trim()) {
    listFilterInput.value = ''
    return true
  }
  if (groupFavoritesOnly.value) {
    groupFavoritesOnly.value = false
    return true
  }
  // 行内编辑态：Esc 不做面板动作，返回手势同样吞掉，等编辑自己收尾
  if (editingSessionId.value || renamingGroupKey.value) return true
  if (isDetail.value) {
    leaveGroup()
    return true
  }
  if (props.listMode === 'folded') {
    leaveFolded()
    return true
  }
  if (props.listMode === 'focus') {
    exitFocus()
    return true
  }
  if (props.listMode === 'favorite') {
    exitFavorite()
    return true
  }
  return false
}

function onGlobalKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  // 弹窗（ElMessageBox / ElDialog 等）在场时这次 Esc 由弹窗消费，面板不再回退一层
  if (document.querySelector('.el-message-box, .el-overlay')) return
  stepBackWithinPanel()
}
/**
 * 任务栏滚动或窗口尺寸变化时关闭右键菜单：菜单是 fixed 定位，残留在旧位置会误点中无关会话。
 * 对话区随 Agent 执行贴底滚动也会经 window capture 冒上来，锚点没动，不能关掉菜单。
 */
function onGlobalScroll(e: Event) {
  if (e.type === 'scroll' && !shouldDismissContextMenuForScroll(e.target, panelEl.value)) return
  if (contextMenu.visible) closeContextMenu()
  if (groupContextMenu.visible) closeGroupContextMenu()
}
onMounted(() => {
  void sessionStore.refreshSharedWorkspaceRoles?.()
  document.addEventListener('click', onGlobalClick, true)
  document.addEventListener('keydown', onGlobalKeydown)
  // capture 捕获面板内部滚动；window resize 同样会使 fixed 坐标失效
  window.addEventListener('scroll', onGlobalScroll, true)
  window.addEventListener('resize', onGlobalScroll)
})
onUnmounted(() => {
  document.removeEventListener('click', onGlobalClick, true)
  document.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('scroll', onGlobalScroll, true)
  window.removeEventListener('resize', onGlobalScroll)
})

// Panel resize
const panelEl = ref<HTMLElement | null>(null)
const panelWidth = ref<number | null>(null)
const effectivePanelWidth = ref(280)
const MIN_WIDTH = 120
const MAX_WIDTH = 500
const ACTION_BUTTONS_MIN_WIDTH = 200
/** 头部标题阈值：≥148px 显示「工作区」，拖得更窄时把宽度让给图标 */
const HEADER_TITLE_MIN_WIDTH = 148

const showItemActions = computed(() => effectivePanelWidth.value >= ACTION_BUTTONS_MIN_WIDTH)
const showHeaderTitle = computed(() => effectivePanelWidth.value >= HEADER_TITLE_MIN_WIDTH)

let resizeObserver: ResizeObserver | null = null

function updateEffectivePanelWidth() {
  if (panelEl.value) {
    effectivePanelWidth.value = panelEl.value.offsetWidth
  }
}

const { leftCollapsed, rightCollapsed, isMobileViewport, closeLeftOnMobile } = usePanelLayout()

// --- 安卓返回手势接管（BackNavPlugin，仅安卓壳生效；Web / Electron 全链路 no-op）---
// 面板挂载于会话页期间置位启用：原生把系统返回转成 backButton 事件交给前端决策——
// 抽屉展开 → 面板内逐层回退（与 Esc 链共用 stepBackWithinPanel），到工作区列表底层则收起抽屉；
// 抽屉收起 → 不动浏览器历史（对话不切换），经 minimize() 退到后台保活当前会话。
// 非会话页（设置页等）面板未挂载、未置位，原生走默认返回（历史回退 / 退后台）。
type BackNavListenerHandle = { remove: () => Promise<void> | void }
type BackNavPluginLike = {
  /**
   * 壳内原生 bridge 由 JSExport 生成，addListener **同步返回 { remove } 对象**（非 Promise，
   * 见 JSExport.java + native-bridge.js 的 cap.addListener）；npm 版 @capacitor/core 返回 Promise。
   * 调用侧统一用 Promise.resolve 兼容两种形态，勿直接 .then/.await 假设其一。
   */
  addListener?: (eventName: string, cb: () => void) => BackNavListenerHandle | Promise<BackNavListenerHandle | undefined> | undefined
  setEnabled?: (data: { enabled: boolean }) => Promise<void> | void
  minimize?: (data?: Record<string, never>) => Promise<void> | void
  defaultBack?: (data?: Record<string, never>) => Promise<void> | void
}
let backNavListener: BackNavListenerHandle | null = null

function getBackNavPlugin(): BackNavPluginLike | null {
  if (!isAndroidCapacitor()) return null
  // @ts-ignore Capacitor 7 运行时注入
  return (window as any).Capacitor?.Plugins?.BackNav ?? null
}

function onAndroidBackButton() {
  const plugin = getBackNavPlugin()
  // 兜底：接管回调异常也不能卡死返回键，落回原生默认返回
  const fallbackToNative = () => {
    if (!plugin?.defaultBack) return
    try {
      void Promise.resolve(plugin.defaultBack()).catch(() => {})
    } catch {
      // 插件不可用时忽略
    }
  }
  try {
    // 抽屉展开：面板内逐层回退，已在工作区列表（面板底层）则收起抽屉——对话页不动
    if (isMobileViewport.value && !leftCollapsed.value) {
      if (!stepBackWithinPanel()) leftCollapsed.value = true
      return
    }
    // 移动断点下右侧抽屉同为覆盖层，返回先收起
    if (isMobileViewport.value && !rightCollapsed.value) {
      rightCollapsed.value = true
      return
    }
    // 停在会话页（抽屉已收起）：不动浏览器历史，退到后台保活当前会话
    if (plugin?.minimize) {
      void Promise.resolve(plugin.minimize()).catch(() => {})
      return
    }
    fallbackToNative()
  } catch {
    fallbackToNative()
  }
}

onMounted(() => {
  const plugin = getBackNavPlugin()
  if (!plugin?.addListener || !plugin?.setEnabled) return
  try {
    // 见 BackNavPluginLike.addListener 注释：壳内同步返回 { remove }，Promise.resolve 兼容两形态
    void Promise.resolve(plugin.addListener('backButton', onAndroidBackButton))
      .then((handle) => {
        backNavListener = (handle as BackNavListenerHandle | undefined) ?? null
        // 监听就绪后置位启用，避免事件先于监听到达
        return plugin.setEnabled?.({ enabled: true })
      })
      .catch(() => {})
  } catch {
    // 插件不可用时忽略，返回走原生默认行为
  }
})

onUnmounted(() => {
  const listener = backNavListener
  backNavListener = null
  try {
    void Promise.resolve(listener?.remove()).catch(() => {})
  } catch {
    // 监听可能已被移除
  }
  const plugin = getBackNavPlugin()
  if (!plugin?.setEnabled) return
  try {
    void Promise.resolve(plugin.setEnabled({ enabled: false })).catch(() => {})
  } catch {
    // 插件不可用时忽略
  }
})

const panelStyle = computed(() => {
  // 移动端是固定宽度的抽屉，桌面端拖出来的宽度不带过去
  if (panelWidth.value !== null && !isMobileViewport.value) {
    return { width: `${panelWidth.value}px` }
  }
  return {}
})

function getClientX(e: MouseEvent | TouchEvent): number {
  return 'touches' in e ? e.touches[0].clientX : e.clientX
}

function onResizeStart(e: MouseEvent | TouchEvent) {
  e.preventDefault()
  const startX = getClientX(e)
  const startWidth = panelWidth.value ?? (panelEl.value?.offsetWidth ?? 320)

  function onMove(ev: MouseEvent | TouchEvent) {
    const newWidth = startWidth + (getClientX(ev) - startX)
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

watch(showItemActions, (show) => {
  if (!show) {
    confirmingDeleteId.value = null
    confirmingArchiveId.value = null
    editingSessionId.value = null
    editingTitle.value = ''
  }
})

onMounted(() => {
  void loadPrefs()
  updateEffectivePanelWidth()
  if (panelEl.value) {
    resizeObserver = new ResizeObserver(() => updateEffectivePanelWidth())
    resizeObserver.observe(panelEl.value)
  }
})

onUnmounted(() => {
  resizeObserver?.disconnect()
})

/**
 * 从地址进入会话（飞书卡片「会话详情」、搜索、刷新）时，
 * 展开所在分组、露出默认只显示前几条之外的那一行，并滚到可见区域。
 * 会话还没进列表时先不滚，等它出现再定位一次。
 * 用户随后手动收起分组不会被立刻再展开。
 */
let revealToken = 0
/** 用户刚离开聚焦时，不要把当前会话再推进它所在的分组。换到别的会话后恢复自动定位。 */
let skipGroupRevealForSession: string | null = null

/** 头部「定位」按钮：显式定位当前打开的会话，绕过退出聚焦后的自动定位抑制。 */
function locateActiveSession() {
  const id = activeSessionId.value
  if (!id) return
  // 边路任务在列表里没有自己的行：定位到根主会话所在分组的那一行
  const rootKey = sessionStore.findSideTaskRootKey(Number(id))
  const entity = sessionStore.getSessionEntity(id)
  const targetId = rootKey
    ?? (entity?.sessionType === 'SIDE_TASK' && entity.parentSessionId != null
      ? String(entity.parentSessionId)
      : id)
  // 折叠页手动定位：目标组不在折叠集合（或已归档，折叠页无归档区）时只提示不跳转。
  // 共享 reveal 路径不加此守卫——深链 / 搜索激活必须始终可导航（见 revealActiveSession）。
  if (props.listMode === 'folded') {
    const target = targetId ? sessionStore.getSessionEntity(targetId) : null
    const key = target ? cloudGroupKey(target) : ''
    if (!target || target.status === 'ARCHIVED' || !key || !isGroupFolded(key)) {
      ElMessage.info('当前会话不在折叠区')
      return
    }
  }
  skipGroupRevealForSession = null
  void revealActiveSession(targetId, true)
}

/**
 * 聚焦「已完成任务」是服务端分页的：深链 / 定位 / 搜索想要的目标可能还没加载到。
 * 逐页拉到目标出现为止；单次最多 10 页（200 条），避免深链远古任务把请求打满。
 * 之后滚动继续加载或手动刷新都会自然补上。
 */
async function ensureFocusDoneLoaded(id: string, token: number): Promise<boolean> {
  const target = String(id)
  for (let page = 0; page < 10; page++) {
    if (focusBuckets.value.done.some((s) => String(s.id) === target)) return true
    if (!sessionStore.focusDoneHasMore || sessionStore.focusDoneLoading || token !== revealToken) return false
    const before = sessionStore.focusDoneIds.length
    await sessionStore.loadMoreFocusDone()
    if (sessionStore.focusDoneIds.length === before) return false
  }
  return focusBuckets.value.done.some((s) => String(s.id) === target)
}

async function revealActiveSession(id: string | null, navigation = false) {
  const token = ++revealToken
  if (!id || props.collapsed) return
  await nextTick()
  if (token !== revealToken) return

  // 列表过滤态：目标行就在结果里（含已归档命中项）→ 留在当前范围只滚动定位；
  // 不在结果里（深链 / 顶部搜索跳转 / 新建会话）→ 先清空关键词再走原定位流程（定位即查看）。
  // 清词只对明确导航生效：watcher 还会被收合 / inGroup / 归档翻转触发（sidebarRevealKey），
  // 那些不是导航，目标不在结果里时应保持关键词不动，否则侧栏抽屉一开合关键词就没了。
  if (listFilterActive.value && !groupFavoritesOnly.value) {
    const rowId = listFilterRowId(id)
    if (rowId != null && sessionStore.listFilterIds.includes(rowId)) {
      scrollSessionIntoView(rowId)
      return
    }
    if (!navigation) return
    sessionStore.clearListFilter()
  }

  if (groupFavoritesOnly.value) {
    const target = String(id)
    if (visibleGroupSessions.value.some((s) => String(s.id) === target)) {
      await nextTick()
      if (token !== revealToken) return
      scrollSessionIntoView(target)
      return
    }
    if (!navigation) return
    groupFavoritesOnly.value = false
    listFilterInput.value = ''
    await nextTick()
    if (token !== revealToken) return
    await revealActiveSession(id, true)
    return
  }

  if (props.listMode === 'favorite') {
    const target = String(id)
    if (favoriteSessions.value.some((s) => String(s.id) === target)) {
      // 被收藏视图本地关键词遮住时：仅明确导航才清词（抽屉开合 / 首屏加载等非导航不清，
      // 与标准/聚焦过滤态口径一致，避免抽屉一开合关键词就没了）
      if (!favoriteFilteredSessions.value.some((s) => String(s.id) === target)) {
        if (!navigation) return
        listFilterInput.value = ''
      }
      await nextTick()
      if (token !== revealToken) return
      scrollSessionIntoView(target)
      return
    }
    // 目标不在收藏里（深链 / 通知 / 顶部搜索跳转）：切回工作区列表，模式生效后继续标准定位
    if (!navigation) return
    viewingGroupKey.value = null
    emit('update:listMode', 'standard')
    await nextTick()
    if (token !== revealToken) return
    if (props.listMode !== 'favorite') await revealActiveSession(id, true)
    return
  }

  if (props.listMode === 'focus') {
    if (focusBuckets.value.unread.some((s) => String(s.id) === String(id))) {
      return
    }
    const loadedInBuckets = focusBuckets.value.attention.some((s) => String(s.id) === String(id))
      || focusBuckets.value.running.some((s) => String(s.id) === String(id))
      || focusBuckets.value.done.some((s) => String(s.id) === String(id))
    if (!loadedInBuckets) {
      if (sessionStore.getSessionEntity(id)?.status === 'ARCHIVED') {
        await revealArchivedSession(id, token)
        return
      }
      // 已完成区是服务端分页的：目标可能是还没加载到的旧任务，逐页拉到出现为止
      const revealed = await ensureFocusDoneLoaded(id, token)
      if (!revealed) {
        if (sessionStore.getSessionEntity(id)?.status === 'ARCHIVED') {
          await revealArchivedSession(id, token)
        }
        return
      }
    }
  } else {
    if (skipGroupRevealForSession != null && String(id) === skipGroupRevealForSession) return
    skipGroupRevealForSession = null
    const plan = planGroupReveal(
      id,
      groupedSessions.value.map((g) => ({ key: g.key, sessionIds: g.sessions.map((s) => String(s.id)) })),
      (key) => groupedSessions.value.find((group) => group.key === key)?.sessions.length ?? 0,
    )
    if (!plan) {
      if (sessionStore.getSessionEntity(id)?.status === 'ARCHIVED') {
        await revealArchivedSession(id, token)
        return
      }
      // 预览外的主会话：补拉详情并插回列表后再定位。手动点定位时找不到要提示，不能静默无反应。
      if (navigation) {
        await sessionStore.fetchSession(id)
        if (token !== revealToken) return
        sessionStore.ensureSessionInStandardProjection(id)
        await nextTick()
        if (token !== revealToken) return
        const retry = planGroupReveal(
          id,
          groupedSessions.value.map((g) => ({ key: g.key, sessionIds: g.sessions.map((s) => String(s.id)) })),
          (key) => groupedSessions.value.find((group) => group.key === key)?.sessions.length ?? 0,
        )
        if (retry) {
          viewingArchived.value = false
          viewingGroupKey.value = retry.groupKey
          if (props.listMode === 'folded' && !foldedGroups.value.has(retry.groupKey)) {
            emit('update:listMode', 'standard')
          }
          await nextTick()
          if (token !== revealToken) return
          scrollSessionIntoView(id)
          return
        }
        ElMessage.info('无法在列表中定位当前会话')
      }
      return
    }
    viewingArchived.value = false
    viewingGroupKey.value = plan.groupKey
    // 折叠态程序化定位（深链 / 搜索 / 会话激活）：目标组不在折叠集合时先回标准列表再定位，
    // 保证「定位即查看」；目标组已折叠则留在折叠态直接开其二级页。手动 Aim 的提示守卫在 locateActiveSession。
    if (props.listMode === 'folded' && !foldedGroups.value.has(plan.groupKey)) {
      emit('update:listMode', 'standard')
    }
  }

  await nextTick()
  if (token !== revealToken) return
  scrollSessionIntoView(id)
}

/** 定位已归档会话：切到标准工作区列表的第二层「已归档」视图并滚到该行。 */
async function revealArchivedSession(id: string, token: number) {
  viewingGroupKey.value = null
  viewingArchived.value = true
  if (props.listMode !== 'standard') {
    emit('update:listMode', 'standard')
    await nextTick()
    if (token !== revealToken) return
  }
  if (!archivedLoaded.value || !archivedSessions.value.some((s) => String(s.id) === String(id))) {
    await loadArchive(archivedLoaded.value)
  }
  await nextTick()
  if (token !== revealToken) return
  scrollSessionIntoView(id)
}

/** 过滤结果里一行对应主会话：边路任务 id 先反查根，查不到就用传入的 id。 */
function listFilterRowId(id: string): string | null {
  const rootKey = sessionStore.findSideTaskRootKey(Number(id))
  if (rootKey) return rootKey
  const entity = sessionStore.getSessionEntity(id)
  return entity?.sessionType === 'SIDE_TASK' && entity.parentSessionId != null
    ? String(entity.parentSessionId)
    : id
}

function scrollSessionIntoView(sessionId: string) {
  const root = panelEl.value
  if (!root) return
  const el = root.querySelector(`[data-session-id="${CSS.escape(String(sessionId))}"]`) as HTMLElement | null
  const scroller = el?.closest('.panel-content') as HTMLElement | null
  if (!el || !scroller) return
  const rootRect = scroller.getBoundingClientRect()
  const elRect = el.getBoundingClientRect()
  if (elRect.top >= rootRect.top && elRect.bottom <= rootRect.bottom) return
  scroller.scrollTop += elRect.top - rootRect.top - (scroller.clientHeight - el.offsetHeight) / 2
}

async function onGroupNewTask(group: { key?: string; sessions: Session[] }) {
  const sharedId = group.key ? sharedWorkspaceIdFromGroupKey(group.key) : null
  // 组内首行不再保证是「最近更新」（任务树活跃优先，见 groupedSessions 排序）：
  // 显式取 updatedAt 最大者做兜底，避免新建任务继承到陈旧会话的模型 / 工作区。
  const last = group.sessions.reduce<Session | undefined>((m, s) => {
    if (!m) return s
    return new Date(s.updatedAt || s.createdAt || 0).getTime() > new Date(m.updatedAt || m.createdAt || 0).getTime() ? s : m
  }, undefined)
  if (!last) {
    if (sharedId != null) {
      emit('newTaskFromGroup', {
        agentId: '',
        executionMode: 'CLOUD',
        cloudProjectKey: `shared:${sharedId}`,
      })
    }
    return
  }
  // Prefer the currently open session in this group (user may have just switched model mid-chat;
  // model switch does not bump updatedAt, so the newest session can be a different one).
  const activeId = activeSessionId.value
  const activeInGroup = activeId
    ? group.sessions.find(s => String(s.id) === String(activeId))
    : undefined
  const source = activeInGroup || last
  // 与「新会话」宽按钮同口径：共享云项目沿用项目，通道会话（飞书群/私聊、钉钉）沿用
  // 该群/私聊工作区，临时与其他目录不沿用。通道那一支以前漏了，点分组「+」会掉到临时工作区。
  const carriedWorkspace = newTaskWorkspaceFromSession(source)
  emit('newTaskFromGroup', {
    agentId: String(source.agentId),
    executionMode: sharedId != null ? 'CLOUD' : source.executionMode,
    cloudProjectKey: sharedId != null ? `shared:${sharedId}` : cloudProjectKeyForNewTask(source),
    workspace: sharedId != null ? undefined : (carriedWorkspace || undefined),
    reuseWorkspace: sharedId == null && carriedWorkspace ? true : undefined,
    permissionLevel: source.permissionLevel,
    modelId: source.modelId,
    targetDeviceId: source.executionMode === 'LOCAL' && source.targetDeviceId
      ? source.targetDeviceId
      : undefined,
  })
}

function openGroupFolder(group: { key: string }) {
  // Web / 安卓没有本机文件管理器：给出提示，避免点击毫无反应
  if (typeof window === 'undefined' || !window.electronAPI?.openFolder) {
    ElMessage.info('在文件浏览器中打开仅在桌面客户端可用')
    return
  }
  const workspace = localGroupWorkspace(group.key) ?? ''
  if (!workspace) return
  window.electronAPI.openFolder(workspace)
}

/**
 * 任务树活跃：主任务自身或边路任务处于活跃相位，或整树有待审批 / 待回答。
 * 与行内展示同源（圆点 / 转圈用的就是这批函数）：服务端 tree* 聚合 + 实时 Map +
 * 边路缓存三源并集，保证「排序说空闲、圆点说在跑」的分裂不会出现。
 * 用于标准模式组内排序第一档（聚焦模式另有 sortByFocusPriority）。
 */
function isTreeActive(session: Session): boolean {
  if (dispatchStatus(session)) return true
  if (session.running) return true // 主任务自身活跃（原第一档，严格扩容为其子集）
  if (session.treeRunning === true) return true // 服务端聚合：树内有活跃相位
  // treeRunning === false 时服务端已判定整树无活跃相位，不信边路缓存里的残留活跃态
  // （WAITING_APPROVAL 本身属活跃相位，treeRunning=false 与待审批自相矛盾，不会误抑制）
  if (session.treeRunning !== false && hasActiveSideTask(session.id)) return true
  return hasPendingApproval(session.id) || hasPendingQuestion(session.id)
}

const groupedSessions = computed(() => {
  // 通道工作区展示名异步到达：读版本号建立依赖，名称表更新后分组标签重算。
  void channelLabelsVersion.value
  void sharedWorkspaceNamesVersion.value
  const sessions = sessionStore.sessions
  const groups = new Map<string, Session[]>()

  // 组内排序第一档「任务树活跃」一次预计算：comparator 内只做 Set 查询
  const treeActiveIds = new Set<string>()
  for (const s of sessions) {
    if (isTreeActive(s)) treeActiveIds.add(String(s.id))
  }

  for (const s of sessions) {
    const key = cloudGroupKey(s)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key)!.push(s)
  }
  const groupMetaEntries = sessionStore.groupMeta
  if (groupMetaEntries != null && typeof groupMetaEntries[Symbol.iterator] === 'function') {
    for (const [key] of groupMetaEntries) {
      if (isSharedGroupKey(key) && !groups.has(key)) groups.set(key, [])
    }
  }

  const entries = Array.from(groups.entries())

  const result = entries.map(([key, sessions]) => ({
    key,
    label: resolveGroupLabel(
      key,
      groupAliases.value,
      isSharedGroupKey(key)
        ? { title: sessionStore.getGroupMeta(key)?.label ?? '', agentName: null }
        : sessions[0],
    ),
    deviceName: localGroupDeviceName(key, sessions, sessionStore.myDevices?.localDevices),
    // 任务树活跃（自身 / 边路在跑、待审批、待回答）优先 → 树活跃时间 DESC（与展示同源）→ id DESC
    sessions: sortSessionsInGroup(sessions, treeActiveIds)
  }))

  result.sort(compareGroupsByRecentActivity)
  return result
})

const viewingGroup = computed(() => groupedSessions.value.find((group) => group.key === viewingGroupKey.value) ?? null)
const isDetail = computed(() =>
  props.listMode !== 'focus'
  && props.listMode !== 'favorite'
  && (viewingGroup.value != null || viewingArchived.value),
)

/** 标准模式可见组 + 折叠区入口行（过滤显示，groupedSessions 本体保持全量供二级页 / 定位使用）。 */
const standardVisible = computed(() => composeStandardGroups(
  groupedSessions.value,
  foldedGroups.value,
  (group) => group.sessions.filter((session) => isActionableStatus(statusOf(session))).length,
))

/** 折叠页第一层：现存折叠组（死 key 天然不在其中，展示与计数只看存在的组）。 */
const foldedGroupList = computed(() => groupedSessions.value.filter((group) => foldedGroups.value.has(group.key)))

// 空折叠页自动返回：折叠页内移出最后一个折叠组（n=0）时回标准列表，与「空折叠区不显示入口」原则一致。
// 二级页停留时不强退（组本身仍在，只是不再折叠）。
watch(
  () => [props.listMode, foldedGroupList.value.length, viewingGroupKey.value] as const,
  ([mode, count, viewingKey]) => {
    if (mode === 'folded' && count === 0 && viewingKey == null) leaveFolded()
  },
)

/** 当前工作区的收藏会话：用收藏全量投影按分组键过滤，避免只筛到已加载的那一页。 */
const groupFavoriteSessions = computed(() => {
  const key = viewingGroupKey.value
  if (!key) return []
  return favoriteSessions.value.filter((session) => cloudGroupKey(session) === key)
})

const visibleGroupSessions = computed(() => {
  if (!groupFavoritesOnly.value) return viewingGroup.value?.sessions ?? []
  const q = listFilterInput.value.trim().toLowerCase()
  if (!q) return groupFavoriteSessions.value
  return groupFavoriteSessions.value.filter((session) => {
    const title = (session.title ?? '').toLowerCase()
    const sub = (session.lastUserText ?? session.summary ?? '').toLowerCase()
    return title.includes(q) || sub.includes(q)
  })
})

const groupFavoriteEmptyText = computed(() =>
  listFilterInput.value.trim() ? '没有匹配的收藏会话' : '这个工作区还没有收藏的会话'
)

const l2Meta = computed(() => {
  const group = viewingGroup.value
  if (!group) return ''
  if (groupFavoritesOnly.value) return `${groupFavoriteSessions.value.length} 个收藏`
  const total = sessionStore.getGroupMeta(group.key)?.total || group.sessions.length
  return `${total} 个会话`
})

const detailTitle = computed(() => (viewingArchived.value ? '已归档' : (viewingGroup.value?.label || '分组')))
const detailMeta = computed(() => {
  if (viewingArchived.value) {
    return archivedLoaded.value ? `${archivedCount.value} 个会话` : '已归档会话'
  }
  return l2Meta.value
})

const showLocalTools = computed(() =>
  showItemActions.value && !!viewingGroup.value && isLocalGroupKey(viewingGroup.value.key),
)

watch(groupedSessions, (groups) => {
  if (viewingGroupKey.value && !groups.some((group) => group.key === viewingGroupKey.value)) {
    viewingGroupKey.value = null
  }
})

watch([() => props.listMode, viewingGroupKey], () => {
  groupFavoritesOnly.value = false
})

// --- 列表过滤（技术方案 2026-12-20 §5.6）：聚焦第一层搜全部工作区，标准第二层只搜本工作区 ---
const listFilterActive = computed(() => sessionStore.listFilterActive)
const listFilterStatus = computed(() => sessionStore.listFilterStatus)
/** 聚焦第一层的搜索框（标准模式第一层 / 折叠页不放搜索） */
const showL1ListSearch = computed(() => props.listMode === 'focus' || props.listMode === 'favorite')
/** 工作区第二层的搜索框（标准模式与折叠页进入的第二层、已归档视图都可搜） */
const showL2ListSearch = computed(() => isListFilterVisible(props.listMode ?? 'standard', isDetail.value))
/** true = 限定在本工作区（标题与正文都不限时间）；false = 全部工作区（正文限最近 N 天）或已归档范围 */
const listFilterScoped = computed(() => props.listMode !== 'focus' && props.listMode !== 'favorite' && isDetail.value && !viewingArchived.value)
/** 多选归档只在工作区会话列表提供：聚焦、过滤结果、已在多选中都不出入口。 */
const showSelectMultipleMenu = computed(() =>
  props.listMode !== 'focus' && viewingGroup.value != null && !viewingArchived.value && !listFilterActive.value && !selecting.value,
)
/** 工作区列表末尾的「已归档」伪工作区入口：只在标准列表第一层、且不在列表过滤态时显示 */
const showArchiveEntry = computed(() => props.listMode === 'standard' && !listFilterActive.value)
const listFilterScope = computed<ListFilterScope>(() => ({
  groupKey: listFilterScoped.value ? viewingGroupKey.value : null,
  status: viewingArchived.value ? 'ARCHIVED' : null,
}))
const listFilterMaxDays = ref(DEFAULT_SESSION_SEARCH_LIMITS.maxDays)
const listFilterPlaceholderText = computed(() => {
  if (props.listMode === 'favorite') return '在收藏中搜索'
  if (viewingArchived.value) return '在已归档中搜索'
  if (groupFavoritesOnly.value) return '搜索本工作区的收藏'
  return listFilterPlaceholder(listFilterScoped.value)
})
const listFilterScopeNoteText = computed(() =>
  viewingArchived.value ? '' : listFilterScopeNote(listFilterScoped.value, listFilterMaxDays.value))
const listFilterEmptyTip = computed(() => {
  if (viewingArchived.value) return ''
  return listFilterScoped.value ? '' : `消息正文只搜最近 ${listFilterMaxDays.value} 天；更早的任务请进入工作区搜索`
})
/** 收藏视图：跨工作区平铺的收藏会话（服务端顺序 = updated_at 倒序） */
const favoriteSessions = computed(() => sessionStore.favoriteSessions)
const favoriteLoading = computed(() => sessionStore.favoritesLoading)
/** 收藏视图的搜索只在本视图的收藏范围内做本地过滤，不走服务端扫描 */
const favoriteFilteredSessions = computed<Session[]>(() => {
  const q = props.listMode === 'favorite' ? listFilterInput.value.trim().toLowerCase() : ''
  if (!q) return favoriteSessions.value
  return favoriteSessions.value.filter((s) => {
    const title = (s.title ?? '').toLowerCase()
    const sub = (s.lastUserText ?? s.summary ?? '').toLowerCase()
    return title.includes(q) || sub.includes(q)
  })
})
const favoriteEmptyText = computed(() =>
  props.listMode === 'favorite' && listFilterInput.value.trim()
    ? '没有匹配的收藏会话'
    : '还没有收藏的会话'
)
/** 过滤结果行：按命中 id 取实体（主实体表优先，过滤旁路表兜底）。工作区内沿用组内排序，聚焦按最近活跃倒序。 */
const listFilterSessions = computed<Session[]>(() => {
  const sessions = sessionStore.listFilterIds
    .map((id) => sessionStore.getSessionEntity(id) ?? sessionStore.findFilterEntity(id))
    .filter((s): s is Session => !!s)
  if (!listFilterScoped.value) return [...sessions].sort(compareSessionsByRecentActivity)
  const treeActiveIds = new Set<string>()
  for (const s of sessions) {
    if (isTreeActive(s)) treeActiveIds.add(String(s.id))
  }
  return sortSessionsInGroup(sessions, treeActiveIds)
})

async function loadListFilterLimits() {
  listFilterMaxDays.value = (await getSessionSearchLimits()).maxDays
}

watch([showL1ListSearch, showL2ListSearch], ([l1, l2]) => {
  if (l1 || l2) void loadListFilterLimits()
}, { immediate: true })

watch(() => sessionStore.listFilterKeyword, (value) => {
  if (value !== listFilterInput.value) listFilterInput.value = value
})

// 搜索范围由「模式 + 所在工作区 / 已归档视图」决定；离开当前范围即清空关键词
// （返回总览、进入别的工作区、从会话列表切到聚焦、进出已归档都算离开当前范围）
watch([() => props.listMode, viewingGroupKey, viewingArchived], ([mode, key, archived], prev) => {
  if (!listFilterActive.value || prev == null) return
  if (mode !== prev[0] || key !== prev[1] || archived !== prev[2]) sessionStore.clearListFilter()
})

// 结果区替换列表后回到顶部：上一次结果滚过的位置对新结果没有意义
watch(() => sessionStore.listFilterIds, () => {
  void nextTick(() => {
    const el = listFilterScoped.value ? l2ListEl.value : l1ListEl.value
    if (el) el.scrollTop = 0
  })
})

function onListFilterInput(value: string) {
  listFilterInput.value = value
  if (props.listMode === 'favorite' || groupFavoritesOnly.value) return
  sessionStore.setListFilterKeyword(value, listFilterScope.value)
}

function onListFilterSubmit() {
  if (props.listMode === 'favorite' || groupFavoritesOnly.value) return
  sessionStore.runListFilterNow(listFilterScope.value)
}

function onListFilterClear() {
  listFilterInput.value = ''
  if (props.listMode === 'favorite' || groupFavoritesOnly.value) return
  sessionStore.clearListFilter()
}

function onListFilterEscape(e: KeyboardEvent) {
  // 有关键词时这一下 Esc 只清空关键词、停在当前范围；不再向上冒泡触发「返回」
  if (props.listMode === 'favorite' || groupFavoritesOnly.value) {
    if (listFilterInput.value.trim()) {
      e.stopPropagation()
      listFilterInput.value = ''
    }
    return
  }
  if (!listFilterActive.value) return
  e.stopPropagation()
  sessionStore.clearListFilter()
}

function dispatchStatus(session: Session): SidebarStatus | undefined {
  const snapshot = sessionStore.getSessionDispatch(session.id)
  if (!snapshot) return
  if (snapshot.queuePausedReason === 'RECOVERY_REQUIRED') return 'failed'
  if (snapshot.mainState !== 'IDLE' || snapshot.activeChildren || snapshot.unhandledResults || snapshot.queuePausedReason === 'WAKE_RESERVED') return 'running'
}

function statusOf(session: Session): SidebarStatus {
  const phaseClass = effectivePhaseClass(session)
  const unread = (!!session.unread || !!session.treeUnread || hasUnreadSideTask(session.id))
    && String(session.id) !== String(activeSessionId.value)
  return resolveSidebarStatus({
    phase: session.phase,
    pendingApproval: hasPendingApproval(session.id) || phaseClass === 'waiting',
    pendingQuestion: hasPendingQuestion(session.id),
    failed: dispatchStatus(session) === 'failed' || phaseClass === 'failed' || session.phase === 'FAILED' || !!session.treeFailed,
    running: dispatchStatus(session) === 'running' || phaseClass === 'running' || !!session.running || !!session.treeRunning || hasActiveSideTask(session.id),
    unread,
  })
}

/** 分桶用的状态：不因「当前正在看」把未读抹掉，否则一点击就离开待查看。 */
function dataSectionStatus(session: Session): SidebarStatus {
  const phaseClass = effectivePhaseClass(session)
  return resolveSidebarStatus({
    phase: session.phase,
    pendingApproval: hasPendingApproval(session.id) || phaseClass === 'waiting',
    pendingQuestion: hasPendingQuestion(session.id),
    failed: dispatchStatus(session) === 'failed' || phaseClass === 'failed' || session.phase === 'FAILED' || !!session.treeFailed,
    running: dispatchStatus(session) === 'running' || phaseClass === 'running' || !!session.running || !!session.treeRunning || hasActiveSideTask(session.id),
    unread: !!session.unread || !!session.treeUnread || hasUnreadSideTask(session.id),
  })
}

const focusBuckets = computed(() => {
  const attention: Session[] = []
  const running: Session[] = []
  const unread: Session[] = []
  const done: Session[] = []
  const byId = new Map<string, Session>()
  const liveUnreadIds: string[] = []
  const seen = new Set<string>()
  const consider = (session: Session) => {
    const id = String(session.id)
    if (seen.has(id)) return
    seen.add(id)
    byId.set(id, session)
    if (dataSectionStatus(session) === 'unread') liveUnreadIds.push(id)
  }
  for (const session of focusMainSessions.value) consider(session)
  for (const session of historySessions.value) consider(session)

  const placed = new Set<string>()
  for (const id of retainFocusUnreadOrder(stickyUnreadIds.value, liveUnreadIds, pinnedFocusUnreadIds.value)) {
    const session = byId.get(id)
    if (!session) continue
    const dataStatus = dataSectionStatus(session)
    if (dataStatus === 'waiting' || dataStatus === 'question' || dataStatus === 'failed' || dataStatus === 'running') continue
    unread.push(session)
    placed.add(id)
  }
  for (const session of byId.values()) {
    const id = String(session.id)
    if (placed.has(id)) continue
    const status = statusOf(session)
    if (status === 'waiting' || status === 'question' || status === 'failed') attention.push(session)
    else if (status === 'running') running.push(session)
    else if (status === 'unread') unread.push(session)
    else done.push(session)
  }
  done.sort(compareSessionsByRecentActivity)
  return { attention, running, unread, done }
})

watch(focusBuckets, (buckets) => {
  const ids = buckets.unread.map((session) => String(session.id))
  const prev = stickyUnreadIds.value
  if (ids.length === prev.length && ids.every((id, index) => id === prev[index])) return
  stickyUnreadIds.value = ids
})

/**
 * 「已完成任务」标题计数：以服务端总数为基准。
 * 服务端分页窗口外的本地增减就地修正：刚跑完的任务（还在非已完成投影里）计 +1，
 * 分页里已恢复执行 / 本地归档删除的任务计 -1，避免滚到底之前计数和列表对不上。
 */
const focusDoneTotalView = computed(() => {
  const paged = new Set(sessionStore.focusDoneIds)
  let present = 0
  let extras = 0
  for (const session of focusBuckets.value.done) {
    if (paged.has(String(session.id))) present++
    else extras++
  }
  const missing = Math.max(0, paged.size - present)
  return Math.max(focusBuckets.value.done.length, sessionStore.focusDoneTotal - missing + extras)
})

/** 滚近底部或首屏没装满时，向服务端要下一页已完成任务。 */
async function fillVisibleDone() {
  if (props.listMode !== 'focus' || listFilterActive.value) return
  const el = l1ListEl.value
  if (!el || props.collapsed || el.clientHeight <= 0) return
  if (!sessionStore.focusDoneHasMore || sessionStore.focusDoneLoading) return
  if (el.scrollHeight - el.scrollTop - el.clientHeight > 160) return
  try {
    await sessionStore.loadMoreFocusDone()
  } catch {
    // 失败不在滚动回调里重试，避免把请求打成循环；下次滚动再试
  }
}

const standardActionableCount = computed(() => {
  let count = 0
  for (const group of groupedSessions.value) {
    for (const session of group.sessions) {
      if (isActionableStatus(statusOf(session))) count++
    }
  }
  return count
})

const l1Count = computed(() => {
  if (props.listMode === 'favorite') {
    return favoriteSessions.value.length
  }
  if (props.listMode === 'focus') {
    const buckets = focusBuckets.value
    return buckets.attention.length + buckets.running.length + buckets.unread.length
  }
  if (props.listMode === 'folded') {
    return foldedGroupList.value.length
  }
  // 标准模式计数 = 实际渲染行数：可见组 + 折叠区入口行 + 已归档入口行
  return standardVisible.value.visible.length
    + (standardVisible.value.foldEntry ? 1 : 0)
    + (showArchiveEntry.value ? 1 : 0)
})

const showFocusDot = computed(() =>
  props.listMode !== 'focus' && props.listMode !== 'favorite' && standardActionableCount.value > 0
)

function hasActiveSideTask(sessionId: string): boolean {
  const session = sessionStore.getSessionEntity(String(sessionId))
  if (session?.treeRunning === false) return false
  return sessionStore.getSideTasks(String(sessionId)).some(t => SIDE_ACTIVE_PHASES.has(t.phase))
}

function hasUnreadSideTask(sessionId: string): boolean {
  return sessionStore.getSideTasks(String(sessionId)).some(t => t.unread)
}

function phaseClass(phase: TaskPhase) {
  switch (phase) {
    case 'RUNNING': return 'running'
    case 'WAITING_APPROVAL': return 'waiting'
    case 'COMPLETED': return 'completed'
    case 'FAILED': return 'failed'
    default: return 'idle'
  }
}

function effectivePhaseClass(session: Session): string {
  if (session.running) return phaseClass(session.phase)
  const sides = sessionStore.getSideTasks(String(session.id))
  if (sides.some(t => t.phase === 'WAITING_APPROVAL')) return 'waiting'
  if (session.treeFailed || sides.some(t => t.phase === 'FAILED')) return 'failed'
  const hasRunningSide = session.treeRunning === false
    ? false
    : sides.some(t => SIDE_ACTIVE_PHASES.has(t.phase))
  if (session.treeRunning || hasRunningSide) return 'running'
  return phaseClass(session.phase)
}

async function markAllUnreadRead() {
  if (markingAllRead.value) return
  const ids = focusBuckets.value.unread.map((session) => String(session.id))
  if (ids.length === 0) return
  markingAllRead.value = true
  try {
    const ok = await sessionStore.markTreesRead(ids)
    if (!ok) return
    const drop = new Set(ids)
    pinnedFocusUnreadIds.value = new Set([...pinnedFocusUnreadIds.value].filter((id) => !drop.has(id)))
  } finally {
    markingAllRead.value = false
  }
}

async function selectSession(session: Session) {
  if (editingSessionId.value === session.id) return
  confirmingDeleteId.value = null
  confirmingArchiveId.value = null
  editingSessionId.value = null
  if (props.listMode === 'focus') {
    const id = String(session.id)
    if (focusBuckets.value.unread.some((item) => String(item.id) === id)) {
      stickyUnreadIds.value = focusBuckets.value.unread.map((item) => String(item.id))
      const next = new Set(pinnedFocusUnreadIds.value)
      next.add(id)
      pinnedFocusUnreadIds.value = next
    }
  }
  if (session.unread) {
    await sessionStore.markAsRead(session.id)
  }
  // 活跃会话由 TaskView 在详情及 workspace/executionMode 同步完成后切换，
  // 避免新 sessionId 短暂搭配旧会话的工作区 provider。
  router.push(`/tasks/${session.id}`)
  closeLeftOnMobile()
}

function startDelete(e: MouseEvent, sessionId: string) {
  e.stopPropagation()
  confirmingArchiveId.value = null
  confirmingDeleteId.value = sessionId
}

function cancelDelete(e?: MouseEvent) {
  e?.stopPropagation()
  confirmingDeleteId.value = null
}

function cancelArchive(e?: MouseEvent) {
  e?.stopPropagation()
  confirmingArchiveId.value = null
}

async function confirmArchive(e: MouseEvent, sessionId: string) {
  e.stopPropagation()
  if (confirmingArchiveId.value !== sessionId) return
  confirmingArchiveId.value = null
  void doArchive(sessionId)
}

async function confirmDelete(e: MouseEvent, sessionId: string) {
  e.stopPropagation()
  if (confirmingDeleteId.value !== sessionId) return
  const wasActive = sessionStore.activeSessionId === sessionId
  confirmingDeleteId.value = null
  const deleted = await sessionStore.deleteSession(sessionId)
  if (!deleted) {
    ElMessage.error('删除失败，请稍后重试')
    return
  }
  // 删除成功后清理该会话的 Tab 状态，避免模块级 Map 无界增长 / 恢复归档时串出旧 Tab
  removeSessionTabsFor(sessionId)
  if (wasActive && sessionStore.sessions.length > 0) {
    const next = sessionStore.sessions[0]
    sessionStore.setActiveSession(next.id)
    router.push(`/tasks/${next.id}`)
  } else if (wasActive) {
    router.push({ name: 'Home', query: { newTask: '1' } })
  }
}

function startEdit(e: MouseEvent, session: Session) {
  e.stopPropagation()
  editingSessionId.value = session.id
  editingTitle.value = session.summary || session.title || ''
  nextTick(() => {
    const input = document.querySelector('.session-title-input') as HTMLInputElement
    if (input) {
      input.focus()
      input.select()
    }
  })
}

function onEditBlur() {
  nextTick(() => {
    if (!editingSessionId.value) return
    const active = document.activeElement
    if (active?.closest('.session-item-actions')) return
    void confirmEdit()
  })
}

async function confirmEdit(e?: MouseEvent) {
  e?.stopPropagation()
  const id = editingSessionId.value
  const title = editingTitle.value.trim()
  if (!id || !title) {
    cancelEdit()
    return
  }
  try {
    await sessionStore.renameSession(id, title)
    editingSessionId.value = null
    editingTitle.value = ''
  } catch {
    // 失败保持编辑态让用户重试；store/拦截器已提示
    ElMessage.error('重命名失败')
  }
}

function cancelEdit(e?: MouseEvent) {
  e?.stopPropagation()
  editingSessionId.value = null
  editingTitle.value = ''
}

function onEditKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') {
    e.preventDefault()
    confirmEdit()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    // 重命名输入的 Esc 不冒泡成全局回退：全局链里过滤态清词优先于行内编辑（stepBackWithinPanel）
    e.stopPropagation()
    cancelEdit()
  }
}

/** 当前会话是否已出现在对应列表里。列表晚于路由到位时（深链补进行）会再定位一次。 */
function sidebarRevealKey(): string {
  const id = activeSessionId.value
  if (!id || props.collapsed) return ''
  if (props.listMode === 'favorite') {
    const inFav = sessionStore.favoriteSessionIds.includes(String(id))
    return `favorite:${id}:${inFav}:${sessionStore.favoritesLoaded}`
  }
  if (props.listMode === 'focus') {
    const inBuckets = focusBuckets.value.attention.some((s) => String(s.id) === String(id))
      || focusBuckets.value.running.some((s) => String(s.id) === String(id))
      || focusBuckets.value.unread.some((s) => String(s.id) === String(id))
      || focusBuckets.value.done.some((s) => String(s.id) === String(id))
    return `focus:${id}:${inBuckets}:${sessionStore.focusLoaded}`
  }
  const inGroup = groupedSessions.value.some((g) => g.sessions.some((s) => String(s.id) === String(id)))
  const archived = sessionStore.getSessionEntity(id)?.status === 'ARCHIVED'
  // 本工作区收藏筛选只改当前页展示的行，不是导航。写进这个 key 会在关掉筛选时触发定位，
  // 把列表推到当前打开会话所在的另一个工作区；筛选中点「返回」也会被同样拽走。
  return `std:${id}:${inGroup}:${archived}`
}

watch(sidebarRevealKey, () => {
  void revealActiveSession(activeSessionId.value)
})

// 开关本工作区收藏筛选后，只在当前工作区里把已打开的那一行滚进视野，不改正在看的分组。
watch(groupFavoritesOnly, async () => {
  if (!viewingGroupKey.value || props.collapsed) return
  const id = activeSessionId.value
  if (!id) return
  await nextTick()
  if (!viewingGroupKey.value) return
  const target = String(id)
  const visible = groupFavoritesOnly.value
    ? visibleGroupSessions.value.some((session) => String(session.id) === target)
    : (viewingGroup.value?.sessions.some((session) => String(session.id) === target) ?? false)
  if (visible) scrollSessionIntoView(target)
})

// 会话切换是明确导航（深链 / 通知 / 搜索跳转 / 点行）：过滤态下目标不在结果里时清词再定位。
// sidebarRevealKey 同样含会话 id，会再触发一次非导航 reveal——revealToken 令后到者生效，滚动幂等。
watch(activeSessionId, (id, prev) => {
  if (id && id !== prev) void revealActiveSession(id, true)
})

async function refreshSessions() {
  resetFocusUnreadPins()
  // 三个刷新相互独立：任一失败不应中断其余刷新；allSettled 永不 reject，无需 try/catch
  const results = await Promise.allSettled([
    sessionStore.fetchSessions(),
    sessionStore.focusLoaded ? sessionStore.fetchFocusSessions(true) : Promise.resolve(),
    sessionStore.archivedLoaded ? sessionStore.fetchArchivedSessions(true) : Promise.resolve(),
    sessionStore.favoritesLoaded ? sessionStore.fetchFavoriteSessions(true) : Promise.resolve(),
  ])
  if (results.some((r) => r.status === 'rejected')) {
    ElMessage.error('刷新任务列表失败，请稍后重试')
  }
  // 过滤态下结果也要跟着刷新（期间可能新建 / 归档 / 改名）；用刷新后的当前范围
  if (listFilterActive.value) sessionStore.runListFilterNow(listFilterScope.value)
}

function onL1Scroll(e: Event) {
  l1Scrolled.value = (e.target as HTMLElement).scrollTop > 4
  void fillVisibleDone()
}

watch(
  // 只在「已完成条数 / 还有下一页」变化时补一页，不用 focusDoneLoading：失败后 loading
  // 落回 false 也会触发监听，网络异常时会变成滚动回调之外的自动重试循环。
  () => props.listMode === 'focus'
    ? `${focusBuckets.value.done.length}:${sessionStore.focusDoneHasMore}`
    : '',
  () => { void nextTick(() => { void fillVisibleDone() }) },
)

function onL2Scroll(e: Event) {
  const el = e.target as HTMLElement
  l2Scrolled.value = el.scrollTop > 4
  if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
    void fillVisibleGroup()
  }
}

/** 第二层接近底部，或首屏装不满时，继续拉取该分组的下一页。 */
async function fillVisibleGroup() {
  const el = l2ListEl.value
  const group = viewingGroup.value
  if (!el || !group || props.collapsed || el.clientHeight <= 0) return
  // 过滤态下这一屏渲染的是过滤结果，量它的高度会把整个底层分组串行拉完还看不见（对齐 fillVisibleDone）
  if (listFilterActive.value || groupFavoritesOnly.value) return
  const meta = sessionStore.getGroupMeta(group.key)
  if (!meta?.hasMore || sessionStore.isGroupLoadingMore(group.key)) return
  if (el.scrollHeight - el.scrollTop - el.clientHeight > 160) return
  try {
    await sessionStore.loadMoreInGroup(group.key)
  } catch {
    // 失败不在这里重试，避免空列表把请求打成循环；下次滚动再试
  }
}

watch(
  () => {
    const group = viewingGroup.value
    if (!group) return ''
    const meta = sessionStore.getGroupMeta(group.key)
    return `${group.key}:${group.sessions.length}:${meta?.hasMore ?? false}:${meta?.loadedCount ?? 0}`
  },
  () => { void nextTick(() => { void fillVisibleGroup() }) },
)

function enterGroup(key: string) {
  if (selecting.value) exitSelectMode()
  viewingArchived.value = false
  viewingGroupKey.value = key
  l2Scrolled.value = false
  nextTick(() => {
    if (l2ListEl.value) l2ListEl.value.scrollTop = 0
  })
}

function leaveGroup() {
  if (selecting.value) exitSelectMode()
  groupFavoritesOnly.value = false
  viewingGroupKey.value = null
  viewingArchived.value = false
  l2Scrolled.value = false
}

function hasPendingApproval(sessionId: string): boolean {
  return hasTreePendingApproval(sessionStore, sessionId)
}

function hasPendingQuestion(sessionId: string): boolean {
  return hasTreePendingQuestion(sessionStore, sessionId)
}
</script>

<!-- 拆分子组件后样式须为非 scoped，否则无法作用到子组件 DOM（见 6b76ac8c 误删样式修复） -->
<style src="./task-index-panel.css"></style>
