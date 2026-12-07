<template>
  <button type="button" class="ws-local-pick" :class="{ 'is-mobile': isMobile }" @click="emit('pick')">
    <el-icon :size="13"><FolderAdd /></el-icon>
    <span>选择其他目录</span>
  </button>
</template>

<script setup lang="ts">
/**
 * 「选择其他目录」动作钮（2026-12-06）：仅桌面客户端渲染，调原生目录对话框。
 * 抽成组件是给居中态面板（WorkspaceConfigFields）与 docked 配置条共用——
 * 两处必须同一观感，不能一处虚线描边、一处被 flex 压扁。
 *
 * 不复用列表动作钮的 .pp-action（flex: 1 1 0）：放在纵向 flex 面板里 flex-basis
 * 为 0 会被压扁成一条细边（线上反馈）。这里固定高度 + 虚线描边，语义上表示
 * 「新增一个目录」，与上方实线列表行分层。
 */
import { FolderAdd } from '@element-plus/icons-vue'

withDefaults(defineProps<{
  /** 触屏：对齐大号输入框 40px */
  isMobile?: boolean
}>(), {
  isMobile: false,
})

const emit = defineEmits<{
  pick: []
}>()
</script>

<style scoped>
.ws-local-pick {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 36px;
  padding: 0 12px;
  border: 1px dashed color-mix(in srgb, var(--aw-primary) 40%, var(--aw-hairline));
  border-radius: var(--aw-radius-md);
  background: transparent;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  transition: border-color 0.15s, background-color 0.15s, color 0.15s;
}

.ws-local-pick:hover {
  border-color: var(--aw-primary);
  background: var(--aw-primary-soft);
}

.ws-local-pick:focus-visible {
  outline: 2px solid var(--aw-primary);
  outline-offset: 2px;
}

.ws-local-pick.is-mobile {
  height: 40px;
  font-size: var(--aw-text-caption);
}
</style>
