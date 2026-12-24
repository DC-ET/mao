<template>
  <svg
    class="device-platform-icon"
    :data-platform="kind"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    aria-hidden="true"
    focusable="false"
  >
    <!-- macOS：苹果轮廓 -->
    <path
      v-if="kind === 'macos'"
      fill="currentColor"
      stroke="none"
      d="M17.05 12.28c-.03-2.84 2.32-4.22 2.43-4.29-1.33-1.94-3.39-2.2-4.12-2.23-1.75-.18-3.42 1.03-4.31 1.03-.89 0-2.26-1.01-3.72-.98-1.91.03-3.68 1.11-4.66 2.81-1.99 3.45-.51 8.56 1.43 11.36.95 1.37 2.08 2.91 3.56 2.86 1.43-.06 1.97-.93 3.7-.93 1.72 0 2.21.93 3.72.9 1.54-.03 2.52-1.4 3.46-2.77.68-.99 1.21-2.08 1.52-3.21-3.3-1.26-2.98-5.65-.01-7.55zM14.4 3.8c.79-.95 1.32-2.28 1.17-3.6-1.13.05-2.5.75-3.31 1.7-.73.84-1.37 2.18-1.2 3.47 1.26.1 2.55-.64 3.34-1.57z"
    />
    <!-- Windows：旗帜四格 -->
    <path
      v-else-if="kind === 'windows'"
      fill="currentColor"
      stroke="none"
      d="M3 5.6L10.5 4.5V11.5H3V5.6zM11.5 4.35L21 3V11.5H11.5V4.35zM3 12.5H10.5V19.5L3 18.4V12.5zM11.5 12.5H21V21L11.5 19.65V12.5z"
    />
    <!-- Linux：企鹅轮廓 -->
    <g
      v-else-if="kind === 'linux'"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <path
        d="M12 2C9 2 7 4.5 7 7.5c0 1.5.3 2.8.8 3.8C6.5 12.5 6 14 6 15.5c0 2 1 3.5 2 4.5H8c-.5.3-.8.8-.8 1.5H16.8c0-.7-.3-1.2-.8-1.5H16c1-1 2-2.5 2-4.5 0-1.5-.5-3-1.8-4.2.5-1 .8-2.3.8-3.8C17 4.5 15 2 12 2z"
      />
      <circle cx="9.5" cy="8" r="1" fill="currentColor" stroke="none" />
      <circle cx="14.5" cy="8" r="1" fill="currentColor" stroke="none" />
      <path d="M10 11.5c.5.5 1 .7 2 .7s1.5-.2 2-.7" />
      <path d="M9 17.5c-1 0-1.5.5-1.5 1.5M15 17.5c1 0 1.5.5 1.5 1.5" />
    </g>
    <!-- 其他/未知：通用显示器 -->
    <g
      v-else
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </g>
  </svg>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { devicePlatformKind } from '../../utils/devicePlatform'

const props = withDefaults(defineProps<{
  platform?: string | null
  /** 默认跟随字号（1em），父级可用 CSS width/height 覆盖 */
  size?: number | string
}>(), {
  platform: '',
  size: '1em',
})

const kind = computed(() => devicePlatformKind(props.platform))
</script>

<style scoped>
.device-platform-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: -0.15em;
}
</style>
