<template>
  <div class="file-tree-node">
    <div
      class="node-row"
      :class="{ 'is-directory': node.isDirectory, 'is-symlink': node.isSymlink, 'is-expanded': node.expanded, 'is-selected': selected, 'is-drop': dropActive }"
      :style="{ paddingLeft: depth * ROW_INDENT + ROW_PADDING + 'px' }"
      :title="node.path || node.name"
      role="treeitem"
      :aria-expanded="node.isDirectory ? node.expanded : undefined"
      :aria-selected="selected"
      tabindex="0"
      :draggable="canDrag"
      @click="handleClick"
      @keydown="onRowKeydown"
      @contextmenu.prevent.stop="$emit('node-contextmenu', { node, x: $event.clientX, y: $event.clientY })"
      @dragstart="onDragStart"
      @dragover="onDragOver"
      @drop.prevent.stop="onDrop"
    >
      <span
        v-if="depth > 0"
        class="indent-guides"
        :style="{ left: ROW_PADDING + 'px', width: depth * ROW_INDENT + 'px' }"
        aria-hidden="true"
      ></span>

      <el-icon v-if="node.isDirectory" class="node-expand-icon" :class="{ 'is-open': node.expanded }">
        <ArrowRight />
      </el-icon>
      <span v-else class="node-expand-icon-placeholder"></span>

      <el-icon class="node-icon" :class="`cat-${iconCategory}`">
        <FolderOpened v-if="node.isDirectory && node.expanded" />
        <Folder v-else-if="node.isDirectory" />
        <Link v-else-if="node.isSymlink" />
        <Picture v-else-if="isImage" />
        <Document v-else />
      </el-icon>

      <input
        v-if="renaming"
        ref="nameInput"
        class="node-name-input"
        :value="draftName"
        @click.stop
        @keydown.enter.prevent="commit"
        @keydown.esc.prevent="cancel"
        @blur="commit"
        @input="draftName = ($event.target as HTMLInputElement).value"
      />
      <span v-else class="node-name" :class="{ 'large-file': isLargeFile }"
        ><span class="node-name-stem">{{ nameStem }}</span
        ><span v-if="nameExt" class="node-name-ext">{{ nameExt }}</span></span
      >
      <span v-if="isLargeFile" class="large-badge">大文件</span>
    </div>

    <div v-if="node.error" class="node-error">
      <span>{{ node.error }}</span>
      <button class="retry-btn" @click.stop="$emit('retry', node)">重试</button>
    </div>

    <div
      v-if="creating"
      class="node-row"
      :style="{ paddingLeft: (depth + 1) * ROW_INDENT + ROW_PADDING + 'px' }"
    >
      <input
        ref="createInput"
        class="node-name-input"
        :value="draftName"
        placeholder="名称"
        @keydown.enter.prevent="commit"
        @keydown.esc.prevent="cancel"
        @blur="commit"
        @input="draftName = ($event.target as HTMLInputElement).value"
      />
    </div>
    <template v-if="node.expanded && node.children">
      <FileTreeNode
        v-for="child in node.children"
        :key="child.path"
        :node="child"
        :depth="depth + 1"
        @open-file="$emit('open-file', $event)"
        @toggle-dir="$emit('toggle-dir', $event)"
        @retry="$emit('retry', $event)"
        @node-contextmenu="$emit('node-contextmenu', $event)"
        @toggle-select="$emit('toggle-select', $event)"
        @drag-hover="$emit('drag-hover', $event)"
        @node-drop="$emit('node-drop', $event)"
        @external-drop="$emit('external-drop', $event)"
        @commit-name="$emit('commit-name', $event)"
        @cancel-edit="$emit('cancel-edit')"
        :can-write="canWrite"
        :selected-paths="selectedPaths"
        :drop-path="dropPath"
        :rename-path="renamePath"
        :create-path="createPath"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { Folder, FolderOpened, Document, Picture, ArrowRight, Link } from '@element-plus/icons-vue'
import type { FileNode } from '../../types/file-browser'
import { DRAG_PATHS_MIME } from '../../utils/file-manager'
import { setWorkspaceDragPayload } from '../../utils/workspaceDrag'

const props = defineProps<{
  node: FileNode
  depth: number
  canWrite?: boolean
  selectedPaths?: string[]
  dropPath?: string
  renamePath?: string
  createPath?: string | null
}>()

const emit = defineEmits<{
  'open-file': [payload: { path: string; title: string }]
  'toggle-dir': [node: FileNode]
  'retry': [node: FileNode]
  'node-contextmenu': [payload: { node: FileNode; x: number; y: number }]
  'toggle-select': [path: string]
  'drag-hover': [path: string]
  'node-drop': [payload: { target: FileNode; paths: string[] }]
  'external-drop': [payload: { target: FileNode; data: DataTransfer }]
  'commit-name': [name: string]
  'cancel-edit': []
}>()

const selected = computed(() => props.selectedPaths?.includes(props.node.path) ?? false)
const dropActive = computed(() => !!props.canWrite && props.dropPath === props.node.path && !!props.node.isDirectory)
const renaming = computed(() => props.renamePath === props.node.path)
const creating = computed(() => props.createPath === props.node.path)
const canDrag = computed(() => !!props.canWrite && !props.node.isSymlink && !props.node.readOnly && !renaming.value)
const draftName = ref('')
const editClosed = ref(false)
const nameInput = ref<HTMLInputElement>()
const createInput = ref<HTMLInputElement>()

watch([renaming, creating], ([isRename, isCreate]) => {
  if (!isRename && !isCreate) return
  editClosed.value = false
  const base = props.node.path.includes('/')
    ? props.node.path.slice(props.node.path.lastIndexOf('/') + 1)
    : props.node.path
  draftName.value = isRename ? (base || props.node.name) : ''
  void nextTick(() => (isRename ? nameInput.value : createInput.value)?.focus())
}, { immediate: true })

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.bmp', '.ico'])

/** 图标着色分类：只表达「哪一类文件」，不表达状态（状态色走 --panel-*，两者不互相借用）。 */
type IconCategory = 'dir' | 'doc' | 'code' | 'script' | 'image' | 'other'

const EXT_CATEGORY: Record<string, IconCategory> = {
  // 文档
  '.md': 'doc', '.markdown': 'doc', '.txt': 'doc', '.pdf': 'doc', '.doc': 'doc', '.docx': 'doc', '.rst': 'doc',
  // 代码 / 标记
  '.ts': 'code', '.tsx': 'code', '.js': 'code', '.jsx': 'code', '.mjs': 'code', '.cjs': 'code',
  '.vue': 'code', '.java': 'code', '.py': 'code', '.go': 'code', '.rs': 'code', '.rb': 'code',
  '.c': 'code', '.h': 'code', '.cpp': 'code', '.hpp': 'code', '.cs': 'code', '.php': 'code',
  '.kt': 'code', '.swift': 'code', '.html': 'code', '.htm': 'code', '.css': 'code', '.scss': 'code',
  '.less': 'code', '.json': 'code', '.yaml': 'code', '.yml': 'code', '.xml': 'code', '.sql': 'code',
  '.toml': 'code',
  // 脚本 / 配置
  '.sh': 'script', '.bash': 'script', '.zsh': 'script', '.fish': 'script', '.ps1': 'script',
  '.env': 'script', '.ini': 'script', '.conf': 'script', '.cfg': 'script', '.properties': 'script',
}

const isImage = computed(() => {
  const ext = getExtension(props.node.name)
  return IMAGE_EXTENSIONS.has(ext)
})

const iconCategory = computed<IconCategory>(() => {
  if (props.node.isDirectory) return 'dir'
  if (isImage.value) return 'image'
  return EXT_CATEGORY[getExtension(props.node.name)] ?? 'other'
})

/** 文件名拆主干 + 扩展名：扩展名用弱化色，主干突出（目录不拆，隐藏文件如 .env 整体算主干）。 */
const nameParts = computed(() => {
  const name = props.node.name
  if (props.node.isDirectory) return { stem: name, ext: '' }
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return { stem: name, ext: '' }
  return { stem: name.slice(0, dot), ext: name.slice(dot) }
})
const nameStem = computed(() => nameParts.value.stem)
const nameExt = computed(() => nameParts.value.ext)

const isLargeFile = computed(() => {
  return !props.node.isDirectory && (props.node.size ?? 0) > 1024 * 1024
})

function getExtension(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot).toLowerCase() : ''
}

function finishEdit(name: string | null) {
  if (editClosed.value) return
  editClosed.value = true
  if (name == null) emit('cancel-edit')
  else emit('commit-name', name)
}

function commit() {
  finishEdit(draftName.value)
}

function cancel() {
  finishEdit(null)
}

/** 每层缩进与左侧留白：与 Git 变更树共用同一组常量（此前两棵树各写一套）。 */
const ROW_INDENT = 12
const ROW_PADDING = 8

function activate() {
  if (props.node.isSymlink && !props.node.isDirectory) return
  // 列举失败的占位错误节点：点行不当作文件打开（它的 path 其实是目录），只走重试按钮
  if (props.node.error) return
  if (props.node.isDirectory) {
    emit('toggle-dir', props.node)
  } else {
    emit('open-file', { path: props.node.path, title: props.node.name })
  }
}

function handleClick(event: MouseEvent) {
  if (renaming.value) return
  if ((event.metaKey || event.ctrlKey) && props.canWrite && !props.node.isSymlink) {
    emit('toggle-select', props.node.path)
    return
  }
  activate()
}

/** 行键盘可达：Enter / Space 等价单击（行内输入框 / 按钮自带语义，不在此重复处理）。 */
function onRowKeydown(e: KeyboardEvent) {
  if (e.target instanceof HTMLElement && e.target.closest('input, button')) return
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  if (renaming.value) return
  activate()
}

function onDragStart(event: DragEvent) {
  const paths = selected.value && (props.selectedPaths?.length ?? 0) > 1 ? props.selectedPaths! : [props.node.path]
  // 本组件只知道被拖节点自身的 isDirectory，其余选中路径按文件处理（D4 保守方向：误插引用可删，误吞文件则功能失效）
  setWorkspaceDragPayload(event, paths.map((p) => ({ path: p, isDirectory: p === props.node.path && props.node.isDirectory })))
  event.dataTransfer?.setData('text/plain', props.node.path)
}

function onDragOver(event: DragEvent) {
  if (!props.canWrite || !props.node.isDirectory || props.node.isSymlink || props.node.readOnly) return
  event.preventDefault()
  emit('drag-hover', props.node.path)
}

function onDrop(event: DragEvent) {
  if (!props.canWrite || !props.node.isDirectory || props.node.isSymlink || props.node.readOnly) return
  const raw = event.dataTransfer?.getData(DRAG_PATHS_MIME)
  if (raw) {
    try {
      const paths = JSON.parse(raw) as string[]
      if (paths.length > 0) {
        emit('node-drop', { target: props.node, paths })
        return
      }
    } catch {
      // 不是树内拖拽
    }
  }
  if (event.dataTransfer) emit('external-drop', { target: props.node, data: event.dataTransfer })
}
</script>

<style scoped>
.node-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px 3px 0;
  cursor: pointer;
  user-select: none;
  border-radius: var(--panel-row-radius);
  transition: background var(--aw-motion-fast) ease;
  min-height: var(--panel-row-height);
  white-space: nowrap;
}

/* 缩进参考线：每层一条 1px 竖线，落在该层展开箭头的中线上（8px 留白 + 12px 缩进 × 层数）。
   周期 12px 必须与脚本里的 ROW_INDENT 一致，改缩进时两处同改。 */
.indent-guides {
  position: absolute;
  top: 0;
  bottom: 0;
  pointer-events: none;
  --guide-color: var(--panel-line);
  background-image: repeating-linear-gradient(
    to right,
    transparent 0,
    transparent 7px,
    var(--guide-color) 7px,
    var(--guide-color) 8px,
    transparent 8px,
    transparent 12px
  );
}

.node-row:hover .indent-guides {
  --guide-color: var(--panel-line-strong);
}

.node-row:hover {
  background: var(--panel-hover);
}

.node-row:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--aw-primary-ring);
}

/* 选中态与左栏同口径：淡主色底（此前与 Git 树的 hover 同色，切页签像「选中态消失」）。
   左强调条用 background-image 而不是 box-shadow：focus-visible / 拖拽落点态也在用 box-shadow，
   叠在一起会互相覆盖。 */
.node-row.is-selected {
  background-color: var(--panel-selected);
  background-image: linear-gradient(to right, var(--aw-primary) 0, var(--aw-primary) 2px, transparent 2px);
}

.node-row.is-drop {
  background: var(--aw-primary-soft);
  box-shadow: inset 0 0 0 1px var(--aw-primary-line);
}

.node-name-input {
  flex: 1;
  min-width: 80px;
  font-size: var(--aw-text-caption);
  color: var(--aw-ink);
  background: var(--aw-surface, #fff);
  border: 1px solid var(--aw-primary);
  border-radius: var(--aw-radius-xs);
  padding: 0 4px;
}

.node-row.is-symlink:not(.is-directory) {
  opacity: 0.5;
  cursor: default;
}

.node-expand-icon {
  font-size: 14px;
  color: var(--panel-muted);
  flex-shrink: 0;
  width: 14px;
  text-align: center;
  /* 展开态旋转同一枚箭头，而不是在 ArrowRight / ArrowDown 两枚图标间硬切 */
  transition: transform var(--aw-motion-fast) var(--aw-ease-standard);
}

.node-expand-icon.is-open {
  transform: rotate(90deg);
}

@media (prefers-reduced-motion: reduce) {
  .node-expand-icon {
    transition: none;
  }
}

.node-expand-icon-placeholder {
  width: 14px;
  flex-shrink: 0;
}

.node-icon {
  font-size: 14px;
  color: var(--panel-muted);
  flex-shrink: 0;
}

/* 文件夹改中性色：此前一律主色蓝，一列目录互相抢眼，层级只能靠缩进硬看；
   展开态略深一档，与「已展开」呼应。类型感交给文件图标的 --ft-* 着色。 */
.node-row.is-directory .node-icon {
  color: var(--panel-muted);
}

.node-row.is-directory.is-expanded .node-icon {
  color: var(--panel-ink-2);
}

.node-icon.cat-doc {
  color: var(--ft-doc);
}

.node-icon.cat-code {
  color: var(--ft-code);
}

.node-icon.cat-script {
  color: var(--ft-script);
}

.node-icon.cat-image {
  color: var(--ft-image);
}

.node-name {
  font-size: var(--aw-text-caption);
  color: var(--panel-ink);
  white-space: nowrap;
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 目录名加粗一档：与文件拉开层级（此前两者同字重同色，一串同级目录分不出主次）。
   500 而不是 600：目录行往往占满整棵树，600 会让整片都是粗体，反而压掉文件图标的类型色。 */
.node-row.is-directory .node-name {
  font-weight: 500;
}

/* 扩展名弱化：主干名突出，repro.sh / repro2.sh 这种只差后缀的行不再糊成一片 */
.node-name-ext {
  color: var(--panel-muted-light);
}

.node-name.large-file {
  color: var(--panel-muted);
}

.large-badge {
  font-size: var(--aw-text-micro);
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  flex-shrink: 0;
}

.node-error {
  padding: 4px 8px 4px 38px;
  font-size: var(--aw-text-fine);
  color: var(--panel-red);
  display: flex;
  align-items: center;
  gap: 8px;
  white-space: nowrap;
}

.retry-btn {
  font-size: var(--aw-text-fine);
  color: var(--aw-primary);
  background: none;
  border: 1px solid var(--aw-primary);
  border-radius: var(--aw-radius-xs);
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  cursor: pointer;
  flex-shrink: 0;
}

.retry-btn:hover {
  background: var(--aw-primary-hover);
}
</style>
