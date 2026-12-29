<template>
  <div class="git-tree-node">
    <div
      class="git-node-row"
      :class="{ 'is-dir': node.kind === 'dir' }"
      :style="{ paddingLeft: `${ROW_PADDING + depth * ROW_INDENT}px` }"
      :title="rowTitle"
      role="treeitem"
      :aria-expanded="node.kind === 'dir' ? expanded : undefined"
      tabindex="0"
      @click="handleClick"
      @keydown="onRowKeydown"
      @contextmenu.prevent="handleContextMenu"
    >
      <el-icon v-if="node.kind === 'dir'" class="git-expand">
        <ArrowDown v-if="expanded" />
        <ArrowRight v-else />
      </el-icon>
      <span v-else class="git-expand-placeholder" />

      <el-icon class="git-icon">
        <FolderOpened v-if="node.kind === 'dir' && expanded" />
        <Folder v-else-if="node.kind === 'dir'" />
        <Document v-else />
      </el-icon>

      <span
        v-if="node.kind === 'file'"
        class="git-type"
        :class="typeClass(node.file.changeType)"
        role="img"
        :aria-label="typeDesc(node.file.changeType)"
        :title="typeDesc(node.file.changeType)"
      >
        {{ typeLabel(node.file.changeType) }}
      </span>

      <span class="git-node-name">{{ node.name }}</span>
      <span
        v-if="node.kind === 'file' && node.file.changeType === 'DELETED' && deletedTag"
        class="git-file-tag"
      >{{ deletedTag }}</span>
      <span v-if="node.kind === 'file' && node.file.oldPath" class="git-file-old">
        {{ node.file.oldPath }}
      </span>

      <span v-if="node.kind === 'file'" class="git-lines">
        <template v-if="node.file.binary">binary</template>
        <template v-else>
          <span class="add">+{{ node.file.insertions }}</span>
          <span class="del">-{{ node.file.deletions }}</span>
        </template>
      </span>
      <!-- 行内暂存 / 取消暂存：文件与目录行均可（目录提交子树全部文件） -->
      <button
        v-if="stageAction"
        class="git-stage-btn"
        :class="`is-${stageAction}`"
        :disabled="!!stageDisabledReason"
        :aria-label="stageActionLabel"
        :title="stageDisabledReason || stageActionLabel"
        @click.stop="handleStageClick"
      >
        <el-icon :size="12">
          <Plus v-if="stageAction === 'stage'" />
          <Minus v-else />
        </el-icon>
      </button>
      <button
        v-if="showDiscard && node.kind === 'file'"
        class="git-discard-btn"
        :disabled="!!discardDisabledReason"
        :aria-label="`撤销 ${node.name} 的改动`"
        :title="discardDisabledReason || `撤销 ${node.name} 的改动`"
        @click.stop="$emit('discard', node)"
      >
        <el-icon :size="12"><GitDiscardIcon /></el-icon>
      </button>
    </div>

    <template v-if="node.kind === 'dir' && expanded">
      <GitChangeTreeNode
        v-for="child in node.children"
        :key="child.path"
        :node="child"
        :depth="depth + 1"
        :collapsed="collapsed"
        :deleted-tag="deletedTag"
        :show-discard="showDiscard"
        :discard-disabled-reason="discardDisabledReason"
        :stage-action="stageAction"
        :stage-disabled-reason="stageDisabledReason"
        @toggle="$emit('toggle', $event)"
        @open-diff="$emit('open-diff', $event)"
        @contextmenu="$emit('contextmenu', $event)"
        @discard="$emit('discard', $event)"
        @stage="$emit('stage', $event)"
        @unstage="$emit('unstage', $event)"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { ArrowRight, ArrowDown, Folder, FolderOpened, Document, Minus, Plus } from '@element-plus/icons-vue'
import GitDiscardIcon from '../git/GitDiscardIcon.vue'
import type { GitChangedFile, GitTreeNode } from '../../types/git'

const props = defineProps<{
  node: GitTreeNode
  depth: number
  collapsed: Set<string>
  /**
   * 仅基准分支存在的文件（`changeType === 'DELETED'`）的附加标记文案。
   * 两点分支对比视图传「仅基准分支」；其它视图（变更 / 提交 diff）不传，行为不变。
   */
  deletedTag?: string
  /** 中央 Git 管理器「变更」视图：文件行末尾显示撤销按钮；对比 / 侧边栏视图不传 */
  showDiscard?: boolean
  /** 撤销按钮禁用原因（非空即禁用，并写在 title 上） */
  discardDisabledReason?: string
  /** 文件行暂存 / 取消暂存按钮：'stage'（未暂存区）/ 'unstage'（暂存区）；不传或 null 不渲染 */
  stageAction?: 'stage' | 'unstage' | null
  /** 暂存 / 取消暂存按钮禁用原因（非空即禁用，并写在 title 上） */
  stageDisabledReason?: string
}>()

const emit = defineEmits<{
  toggle: [path: string]
  'open-diff': [file: GitChangedFile]
  'contextmenu': [payload: { node: GitTreeNode; x: number; y: number }]
  discard: [node: GitTreeNode]
  stage: [node: GitTreeNode]
  unstage: [node: GitTreeNode]
}>()

const stageActionLabel = computed(() => {
  const path = props.node.kind === 'file' ? props.node.path : props.node.path || props.node.name
  if (props.node.kind === 'dir') {
    return props.stageAction === 'unstage' ? `取消暂存目录 ${path}` : `暂存目录 ${path}`
  }
  return props.stageAction === 'unstage' ? `取消暂存 ${path}` : `暂存 ${path}`
})

function handleStageClick() {
  if (props.stageAction === 'unstage') emit('unstage', props.node)
  else emit('stage', props.node)
}

const expanded = computed(() => {
  if (props.node.kind !== 'dir') return false
  return !props.collapsed.has(props.node.path)
})

const rowTitle = computed(() => {
  if (props.node.kind === 'file') return props.node.path
  return props.node.path || props.node.name
})

/** 每层缩进与左侧留白：与文件树共用同一组常量。 */
const ROW_INDENT = 12
const ROW_PADDING = 8

/** 行键盘可达：Enter / Space 等价单击（行内撤销按钮自带语义，不在此重复处理）。 */
function onRowKeydown(e: KeyboardEvent) {
  if (e.target instanceof HTMLElement && e.target.closest('button')) return
  if (e.key !== 'Enter' && e.key !== ' ') return
  e.preventDefault()
  handleClick()
}

function handleClick() {
  if (props.node.kind === 'dir') {
    emit('toggle', props.node.path)
    return
  }
  emit('open-diff', props.node.file)
}

function handleContextMenu(event: MouseEvent) {
  emit('contextmenu', {
    node: props.node,
    x: event.clientX,
    y: event.clientY,
  })
}

function typeLabel(type: string) {
  switch (type) {
    case 'CREATED': return 'A'
    case 'DELETED': return 'D'
    case 'RENAMED': return 'R'
    case 'COPIED': return 'C'
    default: return 'M'
  }
}

/** 变更类型的中文说明：字母方块只有 10px，屏幕阅读器与悬停都需要可读文本。 */
function typeDesc(type: string) {
  switch (type) {
    case 'CREATED': return '新增'
    case 'DELETED': return '删除'
    case 'RENAMED': return '重命名'
    case 'COPIED': return '复制'
    default: return '修改'
  }
}

function typeClass(type: string) {
  switch (type) {
    case 'CREATED': return 'created'
    case 'DELETED': return 'deleted'
    case 'RENAMED': return 'renamed'
    case 'COPIED': return 'copied'
    default: return 'modified'
  }
}
</script>

<style scoped>
.git-node-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: var(--panel-row-height);
  padding: 3px 10px 3px 0;
  cursor: pointer;
  user-select: none;
  white-space: nowrap;
  border-radius: var(--panel-row-radius);
  transition: background var(--aw-motion-fast) ease;
}

/* hover 与文件树统一用面板 hover：此前是 --aw-primary-hover，与文件树的「选中态」同色，
   在 Git 树里 hover 看起来像被选中，而 Git 树其实没有选中态。 */
.git-node-row:hover {
  background: var(--panel-hover);
}

.git-node-row:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px var(--aw-primary-ring);
}

.git-expand,
.git-expand-placeholder {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--panel-muted);
}

.git-icon {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  color: var(--panel-muted);
}

.git-node-row.is-dir .git-icon {
  color: var(--aw-primary);
}

/* 14px 方块套 10px 粗体字母几乎糊成一团：放大到 16px / 11px 并加圆角 */
.git-type {
  flex-shrink: 0;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 700;
  line-height: 1;
  font-family: var(--aw-font-mono);
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.git-type.created { color: var(--aw-diff-add); background: var(--aw-diff-add-bg); }
.git-type.modified { color: var(--aw-diff-mod); background: var(--aw-diff-mod-bg); }
.git-type.deleted { color: var(--aw-diff-del); background: var(--aw-diff-del-bg); }
.git-type.renamed,
.git-type.copied { color: var(--aw-diff-info); background: var(--aw-diff-info-bg); }

/* 长文件名行内截断：此前 nowrap + 父级 max-content 靠横向滚动兜底，而滚动条是隐藏的，
   截图里文件名与右侧 +N -N 都被面板右缘裁掉且无省略号。 */
.git-node-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--git-fs-row, var(--aw-text-caption));
  color: var(--panel-ink);
  line-height: 18px;
  white-space: nowrap;
}

.git-file-tag {
  flex-shrink: 0;
  margin-left: 4px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  font-size: var(--aw-text-micro);
  line-height: 14px;
  color: var(--panel-muted);
  background: var(--panel-hover);
  white-space: nowrap;
}

.git-file-old {
  flex-shrink: 0;
  font-size: var(--git-fs-meta, var(--aw-text-fine));
  color: var(--panel-muted);
  text-decoration: line-through;
  white-space: nowrap;
  margin-left: 4px;
}

/* +N -N 右对齐 + 等宽数字 + 固定列宽：此前靠左自然流，窄栏下会被面板右缘裁掉 */
.git-lines {
  flex-shrink: 0;
  margin-left: auto;
  padding-left: 8px;
  min-width: 64px;
  justify-content: flex-end;
  font-family: var(--aw-font-mono);
  font-size: var(--git-fs-code, var(--aw-text-fine));
  font-variant-numeric: tabular-nums;
  display: inline-flex;
  gap: 4px;
  align-items: center;
  white-space: nowrap;
}

.add { color: var(--aw-diff-add); }
.del { color: var(--aw-diff-del); }

.git-discard-btn,
.git-stage-btn {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: 6px;
  border: none;
  border-radius: var(--panel-row-radius);
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.12s, color 0.12s;
}

/* 目录行没有 +N -N 区撑开，暂存按钮靠自身右对齐到行尾 */
.git-node-row.is-dir .git-stage-btn {
  margin-left: auto;
}

.git-node-row:hover .git-discard-btn,
.git-discard-btn:focus-visible,
.git-node-row:hover .git-stage-btn,
.git-stage-btn:focus-visible {
  opacity: 1;
}

.git-discard-btn:hover:not(:disabled),
.git-stage-btn:hover:not(:disabled) {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.git-discard-btn:disabled,
.git-stage-btn:disabled {
  cursor: default;
}

.git-node-row:hover .git-discard-btn:disabled,
.git-node-row:hover .git-stage-btn:disabled {
  opacity: 0.38;
}

@media (hover: none) {
  .git-discard-btn,
  .git-stage-btn { opacity: 1; }
  .git-discard-btn:disabled,
  .git-stage-btn:disabled { opacity: 0.38; }
}
</style>
