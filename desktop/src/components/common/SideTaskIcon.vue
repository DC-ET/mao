<template>
  <!-- 边路任务图标：主干延续轨 + 一笔呵成的旁路变道曲线 + 独立支线节点（16px 双层风格，14–15px 清晰锐利） -->
  <svg class="side-task-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <!-- 主会话主干延续轨（分叉后直行，低不透明度形成主次层次） -->
    <path
      d="M3.75 2.4v8.2"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      opacity="0.38"
    />
    <!-- 共同主干入场 + 丝滑 S 形旁路变道曲线（与主干和支线节点垂直相切） -->
    <path
      d="M3.75 13.6v-1.85C3.75 9.05 11.05 9.05 11.05 6.45"
      stroke="currentColor"
      stroke-width="1.55"
      stroke-linecap="round"
    />
    <!-- 旁路支线独立节点（微填充增强层级与识别度） -->
    <circle
      cx="11.05"
      cy="4.3"
      r="2.15"
      fill="currentColor"
      fill-opacity="0.18"
      stroke="currentColor"
      stroke-width="1.5"
    />
  </svg>
</template>

<style scoped>
.side-task-icon {
  width: 1em;
  height: 1em;
  display: block;
}
</style>
