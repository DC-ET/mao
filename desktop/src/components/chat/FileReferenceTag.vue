<template>
  <el-tooltip
    :content="filePath"
    placement="top"
    :show-after="300"
    :popper-options="{ strategy: 'fixed' }"
    popper-class="file-reference-tag-tip"
  >
    <span
      class="file-reference-tag"
      :class="{ 'is-expanded': expanded }"
      role="button"
      tabindex="0"
      :aria-expanded="expanded"
      :aria-label="`${filePath}${display.meta}`"
      @click.stop="toggleExpanded"
      @keydown.enter.prevent.stop="toggleExpanded"
      @keydown.space.prevent.stop="toggleExpanded"
    >
      <span class="file-reference-icon" aria-hidden="true">📄</span>
      <span class="file-reference-name">{{ expanded ? fullName : display.name }}</span>
      <span v-if="display.meta" class="file-reference-meta">{{ display.meta }}</span>
    </span>
  </el-tooltip>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { fileReferenceDisplay, fileReferenceName } from '../../utils/file-range-label'

const props = defineProps<{
  filePath: string
  lineStart?: number
  lineEnd?: number
}>()

const expanded = ref(false)

// 与 tiptap 节点渲染 HTML 共用同一份标签格式化（utils/file-range-label）
const display = computed(() => fileReferenceDisplay(props))
const fullName = computed(() => fileReferenceName(props.filePath))

function toggleExpanded(): void {
  expanded.value = !expanded.value
}
</script>

<style>
.file-reference-tag-tip {
  max-width: 400px;
  word-break: break-word;
}
</style>

<style scoped>
.file-reference-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  /* 长文件名不允许撑出气泡：胶囊不宽于所在内容区，文件名中间省略，行号/过期后缀不截 */
  max-width: 100%;
  min-width: 0;
  padding: 2px 8px;
  border-radius: 10px;
  font-weight: 500;
  line-height: 1.4;
  vertical-align: baseline;
  white-space: nowrap;
  background: var(--aw-tag-file);
  color: var(--aw-tag-file-ink);
  cursor: pointer;
}

.file-reference-icon {
  flex-shrink: 0;
}

.file-reference-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-reference-meta {
  flex-shrink: 0;
}

/* 触屏没有 hover 看 tooltip：点击胶囊展开完整文件名（多行换行，不再截断） */
.file-reference-tag.is-expanded {
  align-items: flex-start;
  white-space: normal;
}

.file-reference-tag.is-expanded .file-reference-name {
  overflow: visible;
  overflow-wrap: anywhere;
  white-space: normal;
}
</style>
