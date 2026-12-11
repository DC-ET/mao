<template>
  <div class="fm-grid">
    <div
      v-for="entry in entries"
      :key="entry.path"
      class="fm-grid-cell"
      :class="{
        selected: isSelected(entry.path),
        'is-drop-target': dropTargetPath === entry.path,
        'is-symlink': entry.isSymlink,
      }"
      :draggable="canDragEntry(entry)"
      @dragstart="onDragstart(entry, $event)"
      @dragover="onDragOver(entry, $event)"
      @dragleave="$emit('folder-dragleave')"
      @drop="onDrop(entry, $event)"
      @click="onClick(entry, $event)"
      @dblclick="$emit('open', entry)"
      @contextmenu.prevent.stop="$emit('contextmenu', { entry, x: $event.clientX, y: $event.clientY })"
    >
      <span v-if="isSelected(entry.path)" class="fm-grid-check"><el-icon><Check /></el-icon></span>
      <!-- 图片：格子进入视口才拉缩略图；未加载/失败回落类型图标，容器定高避免列表跳动 -->
      <span
        v-if="iconKind(entry) === 'image'"
        class="fm-grid-thumb-wrap"
        :ref="(el) => bindThumb(el as Element | null, entry)"
      >
        <img v-if="thumbUrl(entry)" class="fm-grid-thumb" :src="thumbUrl(entry)" :alt="entry.name" draggable="false" />
        <el-icon v-else class="fm-grid-icon" :class="`cat-${iconCategory(entry)}`"><Picture /></el-icon>
      </span>
      <el-icon v-else class="fm-grid-icon" :class="`cat-${iconCategory(entry)}`">
        <FolderOpened v-if="iconKind(entry) === 'folder'" />
        <Link v-else-if="iconKind(entry) === 'link'" />
        <Document v-else />
      </el-icon>
      <input
        v-if="renamingPath === entry.path"
        :ref="setRenameInput"
        class="fm-grid-rename"
        :value="entry.name"
        @click.stop
        @input="renameDone = false"
        @keydown.enter.stop="commitRename(($event.target as HTMLInputElement).value)"
        @keydown.esc.stop="commitRename(($event.target as HTMLInputElement).value)"
        @blur="commitRename(($event.target as HTMLInputElement).value)"
      />
      <div v-else class="fm-grid-name" :title="`${entry.name}${metaSuffix(entry)}`"
        ><span>{{ nameParts(entry).stem }}</span
        ><span class="fm-grid-ext">{{ nameParts(entry).ext }}</span></div
      >
      <div class="fm-grid-meta">{{ metaText(entry) }}</div>
    </div>
    <div v-if="creating" class="fm-grid-cell is-creating">
      <el-icon class="fm-grid-icon">
        <Document v-if="creating.kind === 'file'" />
        <FolderAdd v-else />
      </el-icon>
      <input
        ref="createInput"
        class="fm-grid-rename"
        placeholder="名称"
        @click.stop
        @input="createDone = false"
        @keydown.enter.stop="commitCreate(($event.target as HTMLInputElement).value)"
        @keydown.esc.stop="$emit('cancel-edit')"
        @blur="commitCreate(($event.target as HTMLInputElement).value)"
      />
      <div class="fm-grid-meta">新建{{ creating.kind === 'dir' ? '文件夹' : '文件' }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { Check, Document, FolderAdd, FolderOpened, Link, Picture } from '@element-plus/icons-vue'
import type { FileNode } from '../../types/file-browser'
import { effectiveDragSources, fileCategoryOf, formatSize, formatTime, iconKindOf, splitFileName } from '../../utils/file-manager'
import { setWorkspaceDragPayload } from '../../utils/workspaceDrag'
import { useFileThumbnails } from '../../composables/useFileThumbnails'
import type { WorkspaceFileProvider } from '../../composables/workspace-file-provider'

const props = defineProps<{
  entries: FileNode[]
  selectedPaths: string[]
  renamingPath: string
  creating: { dir: string; kind: 'file' | 'dir' } | null
  dropTargetPath: string
  readOnly?: boolean
  /** 跨面板拖拽载荷携带的源工作区根（工作区总览打开的文件管理页签有值），供 Tab 栏落点路由 */
  workspaceRoot?: string
  /** 缩略图取数：provider 未实现 readThumbnail 时保持类型图标 */
  provider?: WorkspaceFileProvider | null
}>()

const emit = defineEmits<{
  open: [entry: FileNode]
  contextmenu: [payload: { entry: FileNode | null; x: number; y: number }]
  'toggle-select': [entry: FileNode, mods: { meta: boolean; shift: boolean }]
  'commit-rename': [path: string, name: string]
  'commit-create': [name: string]
  'cancel-edit': []
  'item-dragstart': [entry: FileNode, event: DragEvent]
  'folder-dragover': [path: string]
  'folder-dragleave': []
  'folder-drop': [entry: FileNode, event: DragEvent]
}>()

const renameInput = ref<HTMLInputElement | null>(null)
const createInput = ref<HTMLInputElement>()
const renameDone = ref(false)
const createDone = ref(false)

// 缩略图由 composable 统一管懒加载与 object URL 生命周期：
// 目录切换（entries 换批）回收旧 URL，provider 换会话时整体失效
const { thumbUrl, bindThumb, retain, reset } = useFileThumbnails(() => props.provider)
watch(() => props.entries, (list) => retain(list))
watch(() => props.provider, () => reset())
onBeforeUnmount(() => reset())

function setRenameInput(el: unknown) {
  renameInput.value = el as HTMLInputElement | null
}

watch(() => props.renamingPath, async (path) => {
  if (!path) return
  renameDone.value = false
  await nextTick()
  renameInput.value?.focus()
  renameInput.value?.select()
})

watch(() => props.creating, async (draft) => {
  if (!draft) return
  createDone.value = false
  await nextTick()
  createInput.value?.focus()
})

function iconKind(entry: FileNode): string {
  return iconKindOf(entry.name, entry.isDirectory, entry.isSymlink)
}

/** 图标着色与名称拆分与侧栏文件树共用同一套（utils/file-manager） */
function iconCategory(entry: FileNode): string {
  return fileCategoryOf(entry.name, entry.isDirectory)
}

function nameParts(entry: FileNode): { stem: string; ext: string } {
  return splitFileName(entry.name, entry.isDirectory)
}

function metaText(entry: FileNode): string {
  if (entry.isDirectory) return formatTime(entry.mtime)
  return `${formatSize(entry.size)} · ${formatTime(entry.mtime)}`
}

function metaSuffix(entry: FileNode): string {
  return `\n${metaText(entry)}`
}

function isSelected(path: string): boolean {
  return props.selectedPaths.includes(path)
}

function onClick(entry: FileNode, e: MouseEvent) {
  emit('toggle-select', entry, { meta: e.metaKey || e.ctrlKey, shift: e.shiftKey })
}

function canDragEntry(entry: FileNode): boolean {
  if (props.readOnly || (entry.isSymlink && entry.isDirectory)) return false
  return true
}

function onDragstart(entry: FileNode, e: DragEvent) {
  if (!canDragEntry(entry) || !e.dataTransfer) return
  const sources = effectiveDragSources(entry.path, props.selectedPaths)
  // 起点可见列表查不到的路径按文件处理（保守方向：误插引用可删，误吞文件则功能失效）
  const dirFlags = new Map(props.entries.map((it) => [it.path, it.isDirectory]))
  setWorkspaceDragPayload(e, sources.map((p) => ({ path: p, isDirectory: dirFlags.get(p) ?? false, workspaceRoot: props.workspaceRoot })))
  emit('item-dragstart', entry, e)
}

function onDragOver(entry: FileNode, e: DragEvent) {
  if (props.readOnly || !entry.isDirectory || entry.isSymlink) return
  e.preventDefault()
  e.dataTransfer!.dropEffect = 'move'
  emit('folder-dragover', entry.path)
}

function onDrop(entry: FileNode, e: DragEvent) {
  if (props.readOnly || !entry.isDirectory || entry.isSymlink) return
  emit('folder-drop', entry, e)
}

function commitRename(value: string) {
  if (renameDone.value) return
  renameDone.value = true
  emit('commit-rename', props.renamingPath, value.trim())
}

function commitCreate(value: string) {
  if (createDone.value) return
  createDone.value = true
  emit('commit-create', value.trim())
}
</script>

<style scoped>
.fm-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(110px, 1fr));
  gap: 8px;
  padding: 12px;
  align-content: start;
}

.fm-grid-cell {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 14px 8px 10px;
  border: 1px solid transparent;
  border-radius: var(--aw-radius-sm, 8px);
  cursor: default;
  user-select: none;
}

.fm-grid-cell:hover {
  background: var(--aw-canvas-parchment, #f5f5f5);
}

.fm-grid-cell.selected {
  border-color: var(--aw-primary, #0066cc);
  background: color-mix(in srgb, var(--aw-primary, #0066cc) 8%, transparent);
}

.fm-grid-cell.is-drop-target {
  border-color: var(--aw-primary, #0066cc);
  border-style: dashed;
  background: color-mix(in srgb, var(--aw-primary, #0066cc) 14%, transparent);
}

.fm-grid-cell.is-symlink .fm-grid-icon {
  opacity: 0.75;
}

.fm-grid-check {
  position: absolute;
  top: 4px;
  left: 4px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: var(--aw-primary, #0066cc);
  color: #fff;
  font-size: 11px;
}

.fm-grid-icon {
  font-size: 34px;
  color: var(--panel-muted);
}

/* 缩略图与图标同高：容器定高，图片 object-fit: contain 避免竖图/宽图撑破网格 */
.fm-grid-thumb-wrap {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  height: 44px;
}

.fm-grid-thumb {
  max-width: 100%;
  max-height: 44px;
  object-fit: contain;
  border-radius: 4px;
  /* 透明 PNG / SVG 在深色底上也要能看清边界 */
  background: var(--aw-surface, #fff);
}

/* 类型着色与侧栏文件树同源（--ft-*）：此前文件夹一律主色蓝、图片硬编码 #7c5cbf、其余全灰，
   整屏蓝文件夹互相抢眼。34px 的大图标用同一套色会偏跳，这里按 62% 与中性灰混色压一档饱和度。 */
.fm-grid-icon.cat-dir {
  color: var(--panel-ink-2);
}

.fm-grid-icon.cat-doc {
  color: color-mix(in srgb, var(--ft-doc) 62%, var(--panel-muted));
}

.fm-grid-icon.cat-code {
  color: color-mix(in srgb, var(--ft-code) 62%, var(--panel-muted));
}

.fm-grid-icon.cat-script {
  color: color-mix(in srgb, var(--ft-script) 62%, var(--panel-muted));
}

.fm-grid-icon.cat-image {
  color: color-mix(in srgb, var(--ft-image) 62%, var(--panel-muted));
}

.fm-grid-name {
  max-width: 100%;
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink, #1a1a1a);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 扩展名弱化：主干名突出，与侧栏文件树一致 */
.fm-grid-ext {
  color: var(--panel-muted-light);
}

.fm-grid-meta {
  max-width: 100%;
  font-size: var(--aw-text-fine, 11px);
  color: var(--aw-ink-muted-48, #999);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.fm-grid-rename {
  width: 100%;
  padding: 2px 4px;
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink, #1a1a1a);
  background: var(--aw-surface, #fff);
  border: 1px solid var(--aw-primary, #0066cc);
  border-radius: var(--aw-radius-xs, 4px);
  text-align: center;
}

[data-theme="dark"] .fm-grid-cell:hover {
  background: rgba(255, 255, 255, 0.06);
}

[data-theme="dark"] .fm-grid-name {
  color: var(--aw-ink, #e0e0e0);
}

/* 移动端（窄视口 / 安卓 Capacitor 壳）：桌面密度的 110px 格子 + 34px 图标在手机上
   既占屏又空，改成 3 列紧凑网格：小图标、小字号、单元格贴边省左右留白，
   图标与文字的间距也一并收紧。 */
@media (max-width: 768px) {
  .fm-grid {
    grid-template-columns: repeat(auto-fill, minmax(84px, 1fr));
    gap: 4px;
    padding: 8px;
  }

  .fm-grid-cell {
    gap: 4px;
    padding: 8px 4px 6px;
    border-radius: var(--aw-radius-xs, 4px);
  }

  .fm-grid-icon {
    font-size: 22px;
  }

  /* 手机端缩略图同步收到图标高度，避免格子被图片撑高 */
  .fm-grid-thumb-wrap {
    height: 30px;
  }

  .fm-grid-thumb {
    max-height: 30px;
  }

  .fm-grid-check {
    top: 2px;
    left: 2px;
    width: 14px;
    height: 14px;
    font-size: 9px;
  }

  .fm-grid-name {
    font-size: var(--aw-text-fine, 11px);
  }

  .fm-grid-meta {
    font-size: var(--aw-text-micro, 10px);
  }
}
</style>
