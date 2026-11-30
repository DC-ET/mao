<template>
  <!--
    执行进展播报（2026-11-30 §3.5.2）：以 assistant 文本同款样式渲染，无标签、无边框——
    播报文本跟在锚点消息（轮边界）之后，视觉上就是 Agent 在该轮说的话。
    与 MessageBubble 内的 MarkdownContent 同一组件、同一 body-class。
  -->
  <div class="progress-note-line">
    <MarkdownContent :content="note.text" body-class="assistant-text markdown-body" />
  </div>
</template>

<script setup lang="ts">
import MarkdownContent from '../common/MarkdownContent.vue'
import type { ProgressNote } from '../../types/chat'

defineProps<{
  note: ProgressNote
}>()
</script>

<style scoped>
.progress-note-line {
  /* 与 assistant 正文同一排版节奏，仅左右留白对齐气泡内容区 */
  padding: 0 4px;
  color: var(--aw-body);
  font-size: var(--aw-text-caption);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
  word-break: break-word;
}

/* MessageBubble 的 scoped 规则到不了本组件；必须在这里清零 p 的浏览器默认外边距，
   否则刷新后的播报上下间距会明显大于 assistant 正文。 */
.progress-note-line :deep(p) {
  margin: 0;
  font-size: var(--aw-text-caption);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
}
</style>
