<template>
  <Teleport to="body">
    <div
      v-if="contextMenu.visible"
      ref="sessionMenuRef"
      class="task-context-menu"
      role="menu"
      aria-label="会话操作菜单"
      :style="sessionMenuStyle"
      @click.stop
      @contextmenu.prevent
    >
      <template v-if="contextMenu.zone === 'archived'">
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuShare">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25v7.25" />
            <path d="M5.25 4.75 8 2l2.75 2.75" />
            <path d="M3.25 8.5v3.75a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V8.5" />
          </svg>
          <span class="context-menu-label">分享…</span>
        </div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuExportJsonl">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25v7.5" />
            <path d="M5.25 7.25 8 10l2.75-2.75" />
            <path d="M3 11.25v1.25a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.5v-1.25" />
          </svg>
          <span class="context-menu-label">导出 JSONL</span>
        </div>
        <div class="context-menu-divider" role="separator"></div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuUnarchive">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.25 6.5a5 5 0 1 1 .9 4.65" />
            <path d="M3.25 3.25v3.25h3.25" />
          </svg>
          <span class="context-menu-label">恢复</span>
        </div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuEditTitle">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M11.35 2.4a1.45 1.45 0 0 1 2.05 2.05L5.7 12.15 2.75 13l.85-2.95 7.75-7.65Z" />
            <path d="M9.9 3.85 11.95 5.9" />
          </svg>
          <span class="context-menu-label">编辑标题</span>
        </div>
        <div
          v-if="menuChangeAvatar"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuChangeAvatar?.()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.75" y="3.25" width="10.5" height="9.5" rx="1.2" />
            <circle cx="5.9" cy="6.4" r="1.1" />
            <path d="M13.25 10.75 9.5 7 3.25 12.75" />
          </svg>
          <span class="context-menu-label">更换头像</span>
        </div>
        <div
          v-if="hasSessionAvatar"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuResetAvatar?.()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.75" />
            <circle cx="8" cy="6.35" r="1.8" />
            <path d="M4.7 12.45a3.7 3.7 0 0 1 6.6 0" />
          </svg>
          <span class="context-menu-label">恢复默认头像</span>
        </div>
        <div class="context-menu-divider" role="separator"></div>
        <div class="context-menu-item danger" role="menuitem" tabindex="-1" @click="menuDelete">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.75 4.5h10.5" />
            <path d="M6 4.5V3.4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.1" />
            <path d="M4.25 4.5l.6 8.1a1.25 1.25 0 0 0 1.25 1.15h3.8a1.25 1.25 0 0 0 1.25-1.15l.6-8.1" />
            <path d="M6.75 7.25v3.75M9.25 7.25v3.75" />
          </svg>
          <span class="context-menu-label">删除</span>
        </div>
      </template>
      <template v-else>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuShare">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25v7.25" />
            <path d="M5.25 4.75 8 2l2.75 2.75" />
            <path d="M3.25 8.5v3.75a1.5 1.5 0 0 0 1.5 1.5h6.5a1.5 1.5 0 0 0 1.5-1.5V8.5" />
          </svg>
          <span class="context-menu-label">分享…</span>
        </div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuExportJsonl">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25v7.5" />
            <path d="M5.25 7.25 8 10l2.75-2.75" />
            <path d="M3 11.25v1.25a1.25 1.25 0 0 0 1.25 1.25h7.5A1.25 1.25 0 0 0 13 12.5v-1.25" />
          </svg>
          <span class="context-menu-label">导出 JSONL</span>
        </div>
        <div class="context-menu-divider" role="separator"></div>
        <div
          v-if="menuToggleFavorite"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          :aria-pressed="contextSessionFavorite ? 'true' : undefined"
          @click="menuToggleFavorite?.()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 2.25l1.77 3.58 3.95.58-2.86 2.79.68 3.93L8 11.27l-3.54 1.86.68-3.93L2.28 6.41l3.95-.58L8 2.25Z" />
          </svg>
          <span class="context-menu-label">{{ contextSessionFavorite ? '取消收藏' : '收藏' }}</span>
        </div>
        <div class="context-menu-item" role="menuitem" tabindex="-1" @click="menuEditTitle">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M11.35 2.4a1.45 1.45 0 0 1 2.05 2.05L5.7 12.15 2.75 13l.85-2.95 7.75-7.65Z" />
            <path d="M9.9 3.85 11.95 5.9" />
          </svg>
          <span class="context-menu-label">编辑标题</span>
        </div>
        <div
          v-if="menuChangeAvatar"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuChangeAvatar?.()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.75" y="3.25" width="10.5" height="9.5" rx="1.2" />
            <circle cx="5.9" cy="6.4" r="1.1" />
            <path d="M13.25 10.75 9.5 7 3.25 12.75" />
          </svg>
          <span class="context-menu-label">更换头像</span>
        </div>
        <div
          v-if="hasSessionAvatar"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuResetAvatar?.()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.75" />
            <circle cx="8" cy="6.35" r="1.8" />
            <path d="M4.7 12.45a3.7 3.7 0 0 1 6.6 0" />
          </svg>
          <span class="context-menu-label">恢复默认头像</span>
        </div>
        <!-- 多选模式下禁用单条归档入口：与底部批量操作条互斥，防两套归档语义混用（C13/C14） -->
        <div
          class="context-menu-item"
          :class="{ disabled: selectMode }"
          role="menuitem"
          :aria-disabled="selectMode ? 'true' : undefined"
          tabindex="-1"
          :title="selectMode ? '多选模式下请使用底部批量归档' : ''"
          @click="!selectMode && menuArchive()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.25" y="2.75" width="11.5" height="3" rx="0.9" />
            <path d="M3.25 5.75v6.5a1.25 1.25 0 0 0 1.25 1.25h7a1.25 1.25 0 0 0 1.25-1.25v-6.5" />
            <path d="M6.5 8.75h3" />
          </svg>
          <span class="context-menu-label">归档</span>
        </div>
        <div
          v-if="menuSelectMultiple && !selectMode"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuSelectMultiple()"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.75" y="2.75" width="10.5" height="10.5" rx="1.5" />
            <path d="M5.15 8.15 7.05 10.05 10.9 5.9" />
          </svg>
          <span class="context-menu-label">多选归档</span>
        </div>
        <div class="context-menu-divider" role="separator"></div>
        <div class="context-menu-item danger" role="menuitem" tabindex="-1" @click="menuDelete">
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.75 4.5h10.5" />
            <path d="M6 4.5V3.4a1 1 0 0 1 1-1h2a1 1 0 0 1 1 1v1.1" />
            <path d="M4.25 4.5l.6 8.1a1.25 1.25 0 0 0 1.25 1.15h3.8a1.25 1.25 0 0 0 1.25-1.15l.6-8.1" />
            <path d="M6.75 7.25v3.75M9.25 7.25v3.75" />
          </svg>
          <span class="context-menu-label">删除</span>
        </div>
      </template>
    </div>

    <!-- 分组头右键菜单（折叠区 zone 首项为「折叠工作区」，折叠页 zone 首项为「移出折叠区」） -->
    <div
      v-if="groupContextMenu.visible"
      ref="groupMenuRef"
      class="task-context-menu task-context-menu--group"
      role="menu"
      aria-label="工作区操作菜单"
      :style="groupMenuStyle"
      @click.stop
      @contextmenu.prevent
    >
      <div
        v-if="groupContextMenu.zone === 'standard'"
        class="context-menu-item"
        role="menuitem"
        tabindex="-1"
        @click="menuFoldGroup"
      >
        <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 9.5v2.75A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25V9.5" />
          <path d="M8 2.75v6" />
          <path d="m5.5 6.25 2.5 2.5 2.5-2.5" />
        </svg>
        <span class="context-menu-label">折叠工作区</span>
      </div>
      <div
        v-else
        class="context-menu-item"
        role="menuitem"
        tabindex="-1"
        @click="menuUnfoldGroup"
      >
        <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3 9.5v2.75A1.25 1.25 0 0 0 4.25 13.5h7.5A1.25 1.25 0 0 0 13 12.25V9.5" />
          <path d="M8 8.75V3" />
          <path d="M5.5 5.5 8 3l2.5 2.5" />
        </svg>
        <span class="context-menu-label">移出折叠区</span>
      </div>
      <!-- 名称 / 头像区：共享工作区只有管理员能改，普通成员整段不显示（折叠 / 移出折叠区不受影响） -->
      <template v-if="canEditGroup">
        <div class="context-menu-divider" role="separator"></div>
        <div
          v-if="isGroupRenameable(groupContextMenu.key)"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuRenameGroup"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M11.35 2.4a1.45 1.45 0 0 1 2.05 2.05L5.7 12.15 2.75 13l.85-2.95 7.75-7.65Z" />
            <path d="M9.9 3.85 11.95 5.9" />
          </svg>
          <span class="context-menu-label">重命名</span>
        </div>
        <div
          v-if="hasGroupAlias(groupContextMenu.key)"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuResetGroup"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3.25 6.5a5 5 0 1 1 .9 4.65" />
            <path d="M3.25 3.25v3.25h3.25" />
          </svg>
          <span class="context-menu-label">重置名称</span>
        </div>
        <div
          v-if="showGroupAvatarDivider"
          class="context-menu-divider"
          role="separator"
        ></div>
        <div
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuChangeGroupAvatar"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="2.75" y="3.25" width="10.5" height="9.5" rx="1.2" />
            <circle cx="5.9" cy="6.4" r="1.1" />
            <path d="M13.25 10.75 9.5 7 3.25 12.75" />
          </svg>
          <span class="context-menu-label">更换头像</span>
        </div>
        <div
          v-if="hasGroupAvatar(groupContextMenu.key)"
          class="context-menu-item"
          role="menuitem"
          tabindex="-1"
          @click="menuResetGroupAvatar"
        >
          <svg class="context-menu-icon" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.75" />
            <circle cx="8" cy="6.35" r="1.8" />
            <path d="M4.7 12.45a3.7 3.7 0 0 1 6.6 0" />
          </svg>
          <span class="context-menu-label">恢复默认头像</span>
        </div>
      </template>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { isGroupRenameable } from '../../utils/cloud-project'
import { computeContextMenuPosition, type ContextMenuPosition } from '../../utils/contextMenuPosition'

const props = defineProps<{
  contextMenu: {
    visible: boolean
    x: number
    y: number
    sessionId: string | null
    zone: 'standard' | 'archived'
  }
  groupContextMenu: {
    visible: boolean
    x: number
    y: number
    key: string
    /** 分组菜单来源：standard 首项「折叠工作区」，folded（折叠页）首项「移出折叠区」 */
    zone: 'standard' | 'folded'
  }
  /** 多选选择模式：单条「归档」入口禁用，避免与批量操作条混用 */
  selectMode?: boolean
  /** 工作区会话列表才传入：进入多选归档。聚焦 / 过滤 / 已在多选中不传 */
  menuSelectMultiple?: () => void
  menuArchive: () => void
  menuUnarchive: () => void
  menuEditTitle: () => void
  menuDelete: () => void
  menuShare: () => void
  menuExportJsonl: () => void
  menuRenameGroup: () => void
  menuResetGroup: () => void
  menuResetGroupAvatar: () => void
  menuChangeGroupAvatar: () => void
  menuFoldGroup: () => void
  menuUnfoldGroup: () => void
  hasGroupAlias: (key: string) => boolean
  hasGroupAvatar: (key: string) => boolean
  /** 能不能改该分组的名称 / 头像（共享工作区仅管理员）；不传视为都能改 */
  canEditGroupIdentity?: (key: string) => boolean
  /** 会话头像动作：仅任务栏会话菜单传入（SideTaskList 等复用方不传则整组隐藏） */
  hasSessionAvatar?: boolean
  menuChangeAvatar?: () => void
  menuResetAvatar?: () => void
  /** 会话收藏切换（技术方案 2026-12-23）：不传则菜单不显示该入口 */
  menuToggleFavorite?: () => void
  /** 当前右键会话是否已收藏：决定菜单文案「收藏 / 取消收藏」 */
  contextSessionFavorite?: boolean
}>()

const sessionMenuRef = ref<HTMLDivElement | null>(null)
const groupMenuRef = ref<HTMLDivElement | null>(null)

const sessionPos = ref<ContextMenuPosition>({ x: 0, y: 0, originX: 'left', originY: 'top' })
const groupPos = ref<ContextMenuPosition>({ x: 0, y: 0, originX: 'left', originY: 'top' })

const canEditGroup = computed(() => props.canEditGroupIdentity?.(props.groupContextMenu.key) ?? true)

const showGroupAvatarDivider = computed(() => {
  const key = props.groupContextMenu.key
  if (!key) return false
  // 分割线隔开「重命名/重置名称」与头像区；头像区现在恒有「更换头像」，只看有没有名称类动作
  return isGroupRenameable(key) || props.hasGroupAlias(key)
})

async function syncMenuPosition(
  elRef: typeof sessionMenuRef,
  targetPos: typeof sessionPos,
  anchorX: number,
  anchorY: number,
) {
  targetPos.value = computeContextMenuPosition(
    anchorX,
    anchorY,
    0,
    0,
    window.innerWidth,
    window.innerHeight,
  )
  await nextTick()
  const el = elRef.value
  if (!el) return
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return
  targetPos.value = computeContextMenuPosition(
    anchorX,
    anchorY,
    rect.width,
    rect.height,
    window.innerWidth,
    window.innerHeight,
  )
}

watch(
  () => [props.contextMenu.visible, props.contextMenu.x, props.contextMenu.y, props.contextMenu.zone] as const,
  ([visible, x, y]) => {
    if (!visible) return
    void syncMenuPosition(sessionMenuRef, sessionPos, x, y)
  },
  { immediate: true },
)

watch(
  () => [props.groupContextMenu.visible, props.groupContextMenu.x, props.groupContextMenu.y, props.groupContextMenu.key] as const,
  ([visible, x, y]) => {
    if (!visible) return
    void syncMenuPosition(groupMenuRef, groupPos, x, y)
  },
  { immediate: true },
)

const sessionMenuStyle = computed(() => ({
  left: `${sessionPos.value.x}px`,
  top: `${sessionPos.value.y}px`,
  transformOrigin: `${sessionPos.value.originY} ${sessionPos.value.originX}`,
}))

const groupMenuStyle = computed(() => ({
  left: `${groupPos.value.x}px`,
  top: `${groupPos.value.y}px`,
  transformOrigin: `${groupPos.value.originY} ${groupPos.value.originX}`,
}))
</script>

<style>
/* 右键菜单（Teleport 到 body，scoped 外；选择器全部限定在 .task-context-menu 下避免串扰） */
.task-context-menu {
  position: fixed;
  z-index: 9999;
  min-width: 164px;
  max-width: 228px;
  padding: 5px;
  background: rgba(252, 252, 254, 0.88);
  backdrop-filter: saturate(190%) blur(24px);
  -webkit-backdrop-filter: saturate(190%) blur(24px);
  border: 1px solid rgba(0, 0, 0, 0.08);
  border-radius: 10px;
  box-shadow:
    0 12px 32px -4px rgba(0, 0, 0, 0.14),
    0 3px 10px -2px rgba(0, 0, 0, 0.06),
    inset 0 0.5px 0 rgba(255, 255, 255, 0.85);
  font-family: var(--aw-font-text);
  user-select: none;
  -webkit-app-region: no-drag;
  animation: task-context-menu-in 110ms cubic-bezier(0.2, 0, 0, 1);
}

.task-context-menu.task-context-menu--group {
  min-width: 128px;
}

@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  .task-context-menu {
    background: var(--aw-surface, #ffffff);
  }
}

@keyframes task-context-menu-in {
  from {
    opacity: 0;
    transform: scale(0.96);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@media (prefers-reduced-motion: reduce) {
  .task-context-menu {
    animation: none;
  }
}

.task-context-menu .context-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 9px;
  border-radius: 6px;
  font-size: 13px;
  font-weight: 450;
  line-height: 1;
  letter-spacing: 0.01em;
  color: var(--aw-ink, #1d1d1f);
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 80ms ease, color 80ms ease;
}

.task-context-menu .context-menu-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.4;
  stroke-linecap: round;
  stroke-linejoin: round;
  color: rgba(29, 29, 31, 0.58);
  transition: color 80ms ease, opacity 80ms ease;
}

.task-context-menu .context-menu-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.task-context-menu .context-menu-item:hover {
  background: var(--aw-primary, #0066cc);
  color: #ffffff;
}

.task-context-menu .context-menu-item:hover .context-menu-icon {
  color: #ffffff;
  opacity: 1;
}

.task-context-menu .context-menu-item:active {
  filter: brightness(0.92);
}

.task-context-menu .context-menu-divider {
  height: 1px;
  margin: 4px 8px;
  background: rgba(0, 0, 0, 0.08);
}

.task-context-menu .context-menu-item.danger {
  color: #d92d20;
}

.task-context-menu .context-menu-item.danger .context-menu-icon {
  color: #d92d20;
  opacity: 0.86;
}

.task-context-menu .context-menu-item.danger:hover {
  background: #e53935;
  color: #ffffff;
}

.task-context-menu .context-menu-item.danger:hover .context-menu-icon {
  color: #ffffff;
  opacity: 1;
}

/* 多选模式下禁用的菜单项：不可点、无 hover 高亮 */
.task-context-menu .context-menu-item.disabled {
  opacity: 0.38;
  cursor: default;
}

.task-context-menu .context-menu-item.disabled:hover,
.task-context-menu .context-menu-item.disabled:active {
  background: transparent;
  color: var(--aw-ink, #1d1d1f);
  filter: none;
}

.task-context-menu .context-menu-item.disabled:hover .context-menu-icon {
  color: rgba(29, 29, 31, 0.58);
}

[data-theme="dark"] .task-context-menu {
  background: rgba(38, 38, 42, 0.88);
  border-color: rgba(255, 255, 255, 0.12);
  box-shadow:
    0 14px 36px -4px rgba(0, 0, 0, 0.56),
    0 4px 12px -2px rgba(0, 0, 0, 0.36),
    inset 0 0.5px 0 rgba(255, 255, 255, 0.09);
}

@supports not ((backdrop-filter: blur(1px)) or (-webkit-backdrop-filter: blur(1px))) {
  [data-theme="dark"] .task-context-menu {
    background: #26262a;
  }
}

[data-theme="dark"] .task-context-menu .context-menu-item {
  color: rgba(245, 245, 247, 0.92);
}

[data-theme="dark"] .task-context-menu .context-menu-icon {
  color: rgba(235, 235, 245, 0.56);
}

[data-theme="dark"] .task-context-menu .context-menu-item:hover {
  background: var(--aw-primary, #0066cc);
  color: #ffffff;
}

[data-theme="dark"] .task-context-menu .context-menu-item:hover .context-menu-icon {
  color: #ffffff;
}

[data-theme="dark"] .task-context-menu .context-menu-divider {
  background: rgba(255, 255, 255, 0.10);
}

[data-theme="dark"] .task-context-menu .context-menu-item.danger {
  color: #ff6961;
}

[data-theme="dark"] .task-context-menu .context-menu-item.danger .context-menu-icon {
  color: #ff6961;
  opacity: 0.88;
}

[data-theme="dark"] .task-context-menu .context-menu-item.danger:hover {
  background: #e53935;
  color: #ffffff;
}

[data-theme="dark"] .task-context-menu .context-menu-item.danger:hover .context-menu-icon {
  color: #ffffff;
}

[data-theme="dark"] .task-context-menu .context-menu-item.disabled:hover {
  background: transparent;
  color: rgba(245, 245, 247, 0.92);
}

[data-theme="dark"] .task-context-menu .context-menu-item.disabled:hover .context-menu-icon {
  color: rgba(235, 235, 245, 0.56);
}
</style>
