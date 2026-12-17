<template>
  <!-- 与桌面端 components/common/SideTaskIcon.vue 同一图形：主干延续轨 + 旁路变道 + 支线节点 -->
  <svg class="side-task-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <path
      d="M3.75 2.4v8.2"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      opacity="0.38"
    />
    <path
      d="M3.75 13.6v-1.85C3.75 9.05 11.05 9.05 11.05 6.45"
      stroke="currentColor"
      stroke-width="1.55"
      stroke-linecap="round"
    />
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
