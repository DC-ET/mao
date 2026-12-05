<template>
  <div class="ws-panel">
    <div class="ws-panel-head">
      <span class="ws-panel-title">工作区</span>
      <button type="button" class="ws-panel-done" @click="emit('done')">完成</button>
    </div>
    <div class="ws-panel-body">
      <slot />
    </div>
  </div>
</template>

<script setup lang="ts">
// 工作区面板壳（技术方案 2026-12-05 §4.2）：标题栏「工作区 + 完成」（iOS sheet 惯例，
// 不占底栏整行）+ 自适应内容区。移动抽屉与桌面浮层、docked 配置条弹层共用，避免三套壳。
// 「完成」仅收起面板（选择即时生效，无取消/保存语义，见方案 §9.2）。
const emit = defineEmits<{
  done: []
}>()
</script>

<style scoped>
.ws-panel {
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: min(70vh, 520px);
}

.ws-panel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 2px 2px 10px;
  flex: none;
}

.ws-panel-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--aw-ink);
}

.ws-panel-done {
  border: 0;
  background: transparent;
  color: var(--aw-primary);
  font-size: var(--aw-text-caption);
  font-weight: 500;
  cursor: pointer;
  padding: 4px 2px;
}

.ws-panel-done:hover {
  opacity: 0.85;
}

.ws-panel-body {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
</style>

<style>
/* 弹层上下文限高（技术方案 2026-12-05 §4.7 复核修正）：居中态 chip 大致位于视口中部
   （vh=800 时 chip 顶 y≈405），弹层锚定 chip 上方且上下都容不下完整面板时 Element Plus
   不翻转、会溢出视口顶，把「完成」顶出屏外——面板必须自限高度并让 body 可滚兜底。
   抽屉（workspace-ws-drawer）不受此限，仍用上方 70vh 规则。 */
.workspace-chip-popper .ws-panel {
  max-height: min(40vh, 440px);
}

.workspace-chip-popper .ws-panel-body {
  overflow-y: auto;
}
</style>
