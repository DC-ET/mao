<template>
  <div class="ws-summary">
    <div class="ws-summary-row">
      <span class="ws-summary-main">{{ head }}{{ name && name !== '—' ? '：' + name : '' }}</span>
      <span class="ws-summary-lock">🔒 创建后不可更改</span>
    </div>
    <div class="ws-summary-path">{{ path }}</div>
  </div>
</template>

<script setup lang="ts">
// 结果摘要块（技术方案 2026-12-05 §4.6，解 P0-2）：固定在面板底栏不随内容滚动，
// 一行结果 + 右侧不可逆提示，一行路径尾段。项目名非法时由调用方传 head='项目名待修正'、path='—'。
defineProps<{
  head: string
  /** 摘要主体名；空串或 '—' 时不拼接。 */
  name?: string
  path?: string
}>()
</script>

<style scoped>
.ws-summary {
  margin: 0;
  padding: 8px 12px;
  border-radius: var(--aw-radius-md);
  background: var(--aw-canvas-parchment);
}

.ws-summary-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.ws-summary-main {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--aw-text-caption);
  font-weight: 500;
  color: var(--aw-ink);
}

.ws-summary-lock {
  flex: none;
  font-size: var(--aw-text-micro);
  color: #b37400;
}

.ws-summary-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--aw-font-mono);
  font-size: 11px;
  color: var(--aw-ink-muted-48);
}
</style>
