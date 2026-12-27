<template>
  <div
    class="session-item"
    :class="{
      active: active,
      'is-selected': active,
      'is-context-target': contextTarget,
      'is-unread': status === 'unread',
      'is-selecting': selecting,
      'confirming-delete': confirmingDelete,
      editing,
    }"
    :data-session-id="session.id"
    role="button"
    tabindex="0"
    @click="onRowClick"
    @contextmenu.prevent="openContextMenu($event, session, rowZone)"
    @keydown.enter.prevent="onRowClick"
  >
    <input
      v-if="selecting"
      type="checkbox"
      class="session-checkbox session-select-checkbox"
      :checked="selected"
      :disabled="!canSelect"
      :title="canSelect ? '' : '运行中或已归档的任务不能批量归档'"
      @click.stop="toggleSelect(session)"
    />
    <span class="row-avatar-wrap">
      <TaskSidebarAvatar
        :mark="mark"
        :tone="tone"
        size="session"
        :running="status === 'running'"
        :image-url="sessionAvatarUrl"
        :agent-mark="agentMark"
        :agent-image-url="imageUrl"
        :agent-title="agent?.name || session.agentName"
      />
      <button
        v-if="canToggleFavorite"
        type="button"
        class="row-favorite-star"
        :class="{ 'is-idle': !session.isFavorite }"
        :title="session.isFavorite ? '取消收藏' : '收藏'"
        :aria-label="session.isFavorite ? '取消收藏' : '收藏'"
        :aria-pressed="session.isFavorite ? 'true' : 'false'"
        :disabled="favoriting"
        @click.stop="onToggleFavorite"
        @keydown.enter.stop
        @keydown.space.stop
      >
        <el-icon :size="10">
          <StarFilled v-if="session.isFavorite" />
          <Star v-else />
        </el-icon>
      </button>
      <span
        v-else-if="session.isFavorite"
        class="row-favorite-star is-readonly"
        title="已收藏"
        aria-label="已收藏"
      >
        <el-icon :size="10"><StarFilled /></el-icon>
      </span>
    </span>
    <span class="row-main">
      <span class="row-top">
        <input
          v-if="editing"
          v-model="editingTitle"
          class="session-title-input"
          @keydown="onEditKeydown"
          @click.stop
          @blur="onEditBlur()"
        />
        <span v-else class="row-title session-title">
          <span v-for="(part, index) in primaryParts" :key="index" :class="{ 'filter-hit': part.hit }">{{ part.text }}</span>
        </span>
        <span class="row-top-right">
          <span class="row-time">{{ timeText }}</span>
          <span v-if="showActions && !selecting" class="row-quick-actions session-item-actions">
            <template v-if="confirmingDelete">
              <button class="mini-action-btn action-btn action-confirm" title="确认删除" aria-label="确认删除" :disabled="isDeleting(session.id)" @click.stop="confirmDelete($event, session.id)">
                <el-icon :size="13"><Check /></el-icon>
              </button>
              <button class="mini-action-btn action-btn action-cancel" title="取消" aria-label="取消" @click.stop="cancelDelete($event)">
                <el-icon :size="13"><Close /></el-icon>
              </button>
            </template>
            <template v-else-if="editing">
              <button class="mini-action-btn action-btn action-confirm" title="确认" aria-label="确认" @click.stop="confirmEdit($event)">
                <el-icon :size="13"><Check /></el-icon>
              </button>
              <button class="mini-action-btn action-btn action-cancel" title="取消" aria-label="取消" @click.stop="cancelEdit($event)">
                <el-icon :size="13"><Close /></el-icon>
              </button>
            </template>
            <template v-else-if="rowZone === 'archived'">
              <button v-if="canManageLifecycle" class="mini-action-btn action-btn action-restore" title="恢复" aria-label="恢复" :disabled="isArchiving(session.id)" @click.stop="doUnarchive(session.id)">
                <el-icon :size="13"><RefreshLeft /></el-icon>
              </button>
              <button v-if="canManageLifecycle" class="mini-action-btn action-btn action-delete danger" title="删除任务" aria-label="删除任务" @click.stop="startDelete($event, session.id)">
                <el-icon :size="13"><Delete /></el-icon>
              </button>
            </template>
            <template v-else-if="confirmingArchive">
              <button class="mini-action-btn action-btn action-confirm" title="确认归档" aria-label="确认归档" :disabled="isArchiving(session.id)" @click.stop="confirmArchive?.($event, session.id)">
                <el-icon :size="13"><Check /></el-icon>
              </button>
              <button class="mini-action-btn action-btn action-cancel" title="取消" aria-label="取消" @click.stop="cancelArchive?.($event)">
                <el-icon :size="13"><Close /></el-icon>
              </button>
            </template>
            <template v-else>
              <button v-if="canManageLifecycle" class="mini-action-btn action-btn action-archive danger" title="归档" aria-label="归档" :disabled="isArchiving(session.id)" @click.stop="startArchive($event, session)">
                <ArchiveIcon class="row-archive-icon" />
              </button>
            </template>
          </span>
        </span>
      </span>
      <span class="row-bottom">
        <span class="row-sub" :class="{ 'is-draft': !!draftText && !filterSnippet, 'is-empty': !draftText && !filterSnippet && !secondary && !groupTag }">
          <template v-if="filterSnippet">
            <span v-if="groupTag" class="focus-workspace-tag">{{ groupTag }}</span>
            <span class="filter-snippet"><span v-for="(part, index) in secondaryParts" :key="index" :class="{ 'filter-hit': part.hit }">{{ part.text }}</span></span>
          </template>
          <template v-else>
            <span v-if="draftText" class="draft-tag">草稿</span>
            <span v-else-if="groupTag" class="focus-workspace-tag">{{ groupTag }}</span>{{ draftText || secondary }}
          </template>
        </span>
        <!-- 混排列表（列表过滤结果）里给已归档行打标签；已归档区内每行都是，调用方不传 -->
        <span v-if="showArchivedTag && session.status === 'ARCHIVED'" class="archived-tag">已归档</span>
        <span v-if="pillLabel" class="status-pill" :class="status">{{ pillLabel }}</span>
        <span v-else-if="status === 'unread'" class="unread-dot" title="未读"></span>
      </span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Check, Close, Delete, RefreshLeft, Star, StarFilled } from '@element-plus/icons-vue'
import type { Session } from '../../stores/session'
import type { ListFilterMatch } from '../../stores/session/listFilter'
import { useAgentStore } from '../../stores/agent'
import { useDraftStore } from '../../stores/draft'
import { useRelativeTime } from '../../composables/useRelativeTime'
import { resolveAvatarUrl } from '../../utils/avatar'
import { listFilterParts } from '../../utils/taskListFilter'
import TaskSidebarAvatar from './TaskSidebarAvatar.vue'
import ArchiveIcon from './ArchiveIcon.vue'
import { dispatchLabel } from '../../utils/sessionDispatch'
import { useSessionStore } from '../../stores/session'
import { useAuthStore } from '../../stores/auth'
import {
  avatarMark,
  avatarTone,
  draftPreviewText,
  filterPrimaryText,
  filterSnippetText,
  formatSidebarTime,
  sessionActivityTime,
  sessionAvatarText,
  sessionPrimaryText,
  sessionSecondaryText,
  sidebarStatusLabel,
  type SidebarStatus,
} from './sidebarVisual'

const props = defineProps<{
  session: Session
  status: SidebarStatus
  active: boolean
  contextTarget?: boolean
  selecting?: boolean
  selected?: boolean
  canSelect?: boolean
  editing?: boolean
  confirmingDelete?: boolean
  /** 行内归档二段确认：true 时归档按钮原位变为确认/取消对 */
  confirmingArchive?: boolean
  showActions?: boolean
  groupTag?: string
  zone?: 'standard' | 'archived'
  /** 列表过滤（技术方案 2026-12-20）：关键词与匹配信息，缺省 = 普通行不高亮 */
  filterKeyword?: string
  filter?: ListFilterMatch
  /** 已归档行与正常行混排时打「已归档」标签（已归档区自身不传） */
  showArchivedTag?: boolean
  toggleSelect: (session: Session) => void
  openContextMenu: (e: MouseEvent, session: Session, zone: 'standard' | 'archived') => void
  onEditKeydown: (e: KeyboardEvent) => void
  onEditBlur: () => void
  confirmDelete: (e: MouseEvent, sessionId: string) => void
  cancelDelete: (e?: MouseEvent) => void
  confirmArchive?: (e: MouseEvent, sessionId: string) => void
  cancelArchive?: (e?: MouseEvent) => void
  isDeleting: (id: string) => boolean
  confirmEdit: (e?: MouseEvent) => void
  cancelEdit: (e?: MouseEvent) => void
  startArchive: (e: MouseEvent, session: Session) => void
  startDelete: (e: MouseEvent, sessionId: string) => void
  doUnarchive: (id: string) => void
  isArchiving: (id: string) => boolean
  selectSession: (session: Session) => void
}>()

const editingTitle = defineModel<string>('editingTitle', { default: '' })
const now = useRelativeTime()
const agentStore = useAgentStore()
const draftStore = useDraftStore()

const rowZone = computed(() => props.zone ?? 'standard')
const primary = computed(() => filterKeyword.value ? filterPrimaryText(props.session, filterKeyword.value) : sessionPrimaryText(props.session))
const secondary = computed(() => sessionSecondaryText(props.session))
const filterKeyword = computed(() => props.filterKeyword ?? '')
/** 正文命中的一行摘要：有值时副标题换成它（清洗后的展示文本），否则沿用原副标题。 */
const filterSnippet = computed(() => filterSnippetText(props.filter?.snippet))
const primaryParts = computed(() => listFilterParts(primary.value, filterKeyword.value))
const secondaryParts = computed(() => listFilterParts(filterSnippet.value || secondary.value, filterKeyword.value))
/** 本机草稿按主会话键隔离；打字即时反映到列表，发送/清空后自动回退 secondary。 */
const draftText = computed(() => {
  // revision 依赖：刷新后草稿只落在非响应式的 metas 里，靠它触发列表刷新
  void draftStore.revision
  const key = `s:${props.session.id}`
  return draftPreviewText(draftStore.getDraft(key) ?? draftStore.getDraftMeta(key))
})
const timeText = computed(() => formatSidebarTime(sessionActivityTime(props.session), now.value))
// 会话列表头像读 agents 缓存：进任务页即预取，免得停在列表/单会话时只有字母兜底
// 要等打开右侧边栏（AgentSwitcher onMounted）才补拉出头像。
const agent = computed(() => {
  const listed = agentStore.getAgentById(props.session.agentId)
  if (listed) return listed
  // agents 还没加载时，当前会话的 activeAgent（loadSession 已拉详情）按 id 兜底
  const active = agentStore.activeAgent
  return active && String(active.id) === String(props.session.agentId) ? active : null
})
const mark = computed(() => sessionAvatarText(props.session))
const tone = computed(() => avatarTone(props.session.title || props.session.titleMark || props.session.id))
const agentMark = computed(() => avatarMark(agent.value?.name || props.session.agentName || ''))
const imageUrl = computed(() => resolveAvatarUrl(agent.value?.avatarUrl))
/** 会话自定义头像优先；共享会话未设置时回落创建人头像，再否则关键词磁贴 */
const sessionAvatarUrl = computed(() =>
  resolveAvatarUrl(props.session.avatarUrl)
  || (props.session.sharedWorkspaceId != null ? resolveAvatarUrl(props.session.creator?.avatarUrl) : undefined),
)
const sessionStore = useSessionStore()
const authStore = useAuthStore()
const canManageLifecycle = computed(() => {
  if (props.session.sharedWorkspaceId == null) return true
  if (authStore.user?.id != null && props.session.userId === authStore.user.id) return true
  return sessionStore.getSharedWorkspaceRole(props.session.sharedWorkspaceId) === 'ADMIN'
})
/** 已归档 / 多选 / 改标题时不提供星标切换，与右键菜单口径一致。 */
const canToggleFavorite = computed(() =>
  rowZone.value !== 'archived'
  && props.session.status !== 'ARCHIVED'
  && !props.selecting
  && !props.editing,
)
const favoriting = ref(false)
const pillLabel = computed(() => {
  const label = sidebarStatusLabel(props.status)
  if (props.status === 'waiting' || props.status === 'question') return label
  const dispatch = sessionStore.getSessionDispatch(props.session.id)
  if (props.status === 'failed' && dispatch?.queuePausedReason !== 'RECOVERY_REQUIRED') return label
  return dispatchLabel(dispatch) || label
})

function onRowClick() {
  if (props.editing) return
  if (props.selecting) {
    props.toggleSelect(props.session)
    return
  }
  props.selectSession(props.session)
}

async function onToggleFavorite() {
  if (!canToggleFavorite.value || favoriting.value) return
  const next = !props.session.isFavorite
  favoriting.value = true
  try {
    const ok = await sessionStore.setSessionFavorite(props.session.id, next)
    if (!ok) ElMessage.error(next ? '收藏失败，请稍后重试' : '取消收藏失败，请稍后重试')
  } finally {
    favoriting.value = false
  }
}
</script>
