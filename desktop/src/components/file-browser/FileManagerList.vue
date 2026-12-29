<template>
  <div class="fm-list">
    <div class="fm-list-head">
      <div
        class="fm-col fm-col-name"
        role="columnheader"
        tabindex="0"
        :aria-sort="sortBy === 'name' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'"
        @click="$emit('sort', 'name')"
        @keydown.enter.prevent="$emit('sort', 'name')"
        @keydown.space.prevent="$emit('sort', 'name')"
      >
        <span>名称</span>
        <el-icon v-if="sortBy === 'name'" class="fm-sort-flag"><CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else /></el-icon>
      </div>
      <div
        class="fm-col fm-col-size"
        role="columnheader"
        tabindex="0"
        :aria-sort="sortBy === 'size' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'"
        @click="$emit('sort', 'size')"
        @keydown.enter.prevent="$emit('sort', 'size')"
        @keydown.space.prevent="$emit('sort', 'size')"
      >
        <span>大小</span>
        <el-icon v-if="sortBy === 'size'" class="fm-sort-flag"><CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else /></el-icon>
      </div>
      <div
        class="fm-col fm-col-mtime"
        role="columnheader"
        tabindex="0"
        :aria-sort="sortBy === 'mtime' ? (sortOrder === 'asc' ? 'ascending' : 'descending') : 'none'"
        @click="$emit('sort', 'mtime')"
        @keydown.enter.prevent="$emit('sort', 'mtime')"
        @keydown.space.prevent="$emit('sort', 'mtime')"
      >
        <span>修改时间</span>
        <el-icon v-if="sortBy === 'mtime'" class="fm-sort-flag"><CaretTop v-if="sortOrder === 'asc'" /><CaretBottom v-else /></el-icon>
      </div>
    </div>
    <div
      v-for="entry in entries"
      :key="entry.path"
      class="fm-list-row"
      :class="{
        selected: isSelected(entry.path),
        'is-drop-target': dropTargetPath === entry.path,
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
      <div class="fm-col fm-col-name">
        <el-icon class="fm-row-icon" :class="`cat-${iconCategory(entry)}`">
          <FolderOpened v-if="iconKind(entry) === 'folder'" />
          <Link v-else-if="iconKind(entry) === 'link'" />
          <Picture v-else-if="iconKind(entry) === 'image'" />
          <Document v-else />
        </el-icon>
        <input
          v-if="renamingPath === entry.path"
          :ref="setRenameInput"
          class="fm-row-rename"
          :value="entry.name"
          @click.stop
          @input="renameDone = false"
          @keydown.enter.stop="commitRename(($event.target as HTMLInputElement).value)"
          @keydown.esc.stop="$emit('cancel-edit')"
          @blur="commitRename(($event.target as HTMLInputElement).value)"
        />
        <span v-else class="fm-row-name" :title="entry.name"
          ><span>{{ nameParts(entry).stem }}</span
          ><span class="fm-row-ext">{{ nameParts(entry).ext }}</span></span
        >
      </div>
      <div class="fm-col fm-col-size">{{ entry.isDirectory ? '—' : formatSize(entry.size) }}</div>
      <div class="fm-col fm-col-mtime">{{ formatTime(entry.mtime) }}</div>
    </div>
    <div v-if="creating" class="fm-list-row is-creating">
      <div class="fm-col fm-col-name">
        <el-icon class="fm-row-icon">
          <Document v-if="creating.kind === 'file'" />
          <FolderAdd v-else />
        </el-icon>
        <input
          ref="createInput"
          class="fm-row-rename"
          placeholder="名称"
          @click.stop
          @input="createDone = false"
          @keydown.enter.stop="commitCreate(($event.target as HTMLInputElement).value)"
          @keydown.esc.stop="$emit('cancel-edit')"
          @blur="commitCreate(($event.target as HTMLInputElement).value)"
        />
      </div>
      <div class="fm-col fm-col-size">—</div>
      <div class="fm-col fm-col-mtime">新建{{ creating.kind === 'dir' ? '文件夹' : '文件' }}</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { CaretBottom, CaretTop, Document, FolderAdd, FolderOpened, Link, Picture } from '@element-plus/icons-vue'
import type { FileNode } from '../../types/file-browser'
import { effectiveDragSources, fileCategoryOf, formatSize, formatTime, iconKindOf, splitFileName } from '../../utils/file-manager'
import { setWorkspaceDragPayload } from '../../utils/workspaceDrag'

const props = defineProps<{
  entries: FileNode[]
  selectedPaths: string[]
  renamingPath: string
  creating: { dir: string; kind: 'file' | 'dir' } | null
  dropTargetPath: string
  sortBy: 'name' | 'size' | 'mtime'
  sortOrder: 'asc' | 'desc'
  readOnly?: boolean
  /** 跨面板拖拽载荷携带的源工作区根（工作区总览打开的文件管理页签有值），供 Tab 栏落点路由 */
  workspaceRoot?: string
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
  sort: [field: 'name' | 'size' | 'mtime']
}>()

const renameInput = ref<HTMLInputElement | null>(null)
const createInput = ref<HTMLInputElement>()
const renameDone = ref(false)
const createDone = ref(false)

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
.fm-list {
  display: flex;
  flex-direction: column;
  padding: 4px 0 12px;
}

.fm-list-head,
.fm-list-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 16px;
}

.fm-list-head {
  position: sticky;
  top: 0;
  z-index: 1;
  height: 30px;
  font-size: var(--aw-text-fine, 11px);
  color: var(--aw-ink-muted-48, #999);
  background: var(--aw-surface, #fff);
  border-bottom: 1px solid var(--aw-divider-soft, #e0e0e0);
}

.fm-list-head .fm-col {
  cursor: pointer;
  user-select: none;
}

.fm-list-head .fm-col:hover {
  color: var(--aw-ink, #1a1a1a);
}

.fm-list-row {
  height: 32px;
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink, #1a1a1a);
  cursor: default;
  user-select: none;
}

.fm-list-row:hover {
  background: var(--aw-canvas-parchment, #f5f5f5);
}

.fm-list-row.selected {
  background: color-mix(in srgb, var(--aw-primary, #0066cc) 10%, transparent);
}

.fm-list-row.is-drop-target {
  outline: 1px dashed var(--aw-primary, #0066cc);
  outline-offset: -1px;
}

.fm-col {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.fm-col-name {
  flex: 1;
}

.fm-col-size {
  width: 88px;
  justify-content: flex-end;
  color: var(--aw-ink-muted, #666);
}

.fm-col-mtime {
  width: 136px;
  justify-content: flex-end;
  color: var(--aw-ink-muted, #666);
}

.fm-sort-flag {
  font-size: 10px;
}

.fm-row-icon {
  flex-shrink: 0;
  font-size: 15px;
  color: var(--panel-muted);
}

/* 类型着色与侧栏文件树同源（--ft-*）：此前文件夹一律主色蓝、图片硬编码 #7c5cbf、其余全灰 */
.fm-row-icon.cat-dir {
  color: var(--panel-ink-2);
}

.fm-row-icon.cat-doc {
  color: var(--ft-doc);
}

.fm-row-icon.cat-code {
  color: var(--ft-code);
}

.fm-row-icon.cat-script {
  color: var(--ft-script);
}

.fm-row-icon.cat-image {
  color: var(--ft-image);
}

.fm-row-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 扩展名弱化：主干名突出，与侧栏文件树一致 */
.fm-row-ext {
  color: var(--panel-muted-light);
}

.fm-row-rename {
  flex: 1;
  min-width: 0;
  padding: 2px 4px;
  font-size: var(--aw-text-caption, 12px);
  color: var(--aw-ink, #1a1a1a);
  background: var(--aw-surface, #fff);
  border: 1px solid var(--aw-primary, #0066cc);
  border-radius: var(--aw-radius-xs, 4px);
}

[data-theme="dark"] .fm-list-row:hover {
  background: rgba(255, 255, 255, 0.06);
}

[data-theme="dark"] .fm-list-head {
  background: var(--aw-surface, #2a2a2a);
}
</style>
