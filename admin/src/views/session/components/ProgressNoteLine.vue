<template>
  <div class="progress-note-line">
    <div class="assistant-text markdown-body" v-html="renderMarkdown(note.text)" />
  </div>
</template>

<script setup lang="ts">
import type { ProgressNote } from '../types/chat'
import { renderMarkdown } from '../composables/useMarkdown'

defineProps<{
  note: ProgressNote
}>()
</script>

<style scoped>
.progress-note-line {
  color: var(--el-text-color-regular);
  font-size: 14px;
  line-height: 2;
  word-break: break-word;
}

.progress-note-line :deep(p) {
  margin: 0;
  font-size: 14px;
  line-height: 2;
}
</style>
