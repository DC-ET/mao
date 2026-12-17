<template>
  <!-- 与桌面端 components/common/SubagentIcon.vue 同一图形：信号天线 + 面罩 + 双眼 -->
  <svg class="subagent-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
    <circle cx="8" cy="2.35" r="1.15" fill="currentColor" />
    <path
      d="M8 3.35V5"
      stroke="currentColor"
      stroke-width="1.45"
      stroke-linecap="round"
    />
    <rect
      x="2.25"
      y="5"
      width="11.5"
      height="8.75"
      rx="3.4"
      fill="currentColor"
      fill-opacity="0.14"
      stroke="currentColor"
      stroke-width="1.5"
    />
    <path
      d="M5.9 8.25v2.2M10.1 8.25v2.2"
      stroke="currentColor"
      stroke-width="1.65"
      stroke-linecap="round"
    />
  </svg>
</template>

<style scoped>
.subagent-icon {
  width: 1em;
  height: 1em;
  display: block;
}
</style>
