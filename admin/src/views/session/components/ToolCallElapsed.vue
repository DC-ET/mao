<template>
  <span v-if="visible" class="tool-elapsed" aria-label="已运行时长">{{ elapsedText }}</span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps<{ startedAtMs?: number }>()

const MIN_VISIBLE_MS = 1000
const now = ref(Date.now())
let timer: ReturnType<typeof setInterval> | null = null

function formatElapsedMs(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`
  if (ms < 3_600_000) {
    const minutes = Math.floor(ms / 60_000)
    const seconds = Math.floor((ms % 60_000) / 1000)
    return seconds > 0 ? `${minutes}m${seconds}s` : `${minutes}m`
  }
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor((ms % 3_600_000) / 60_000)
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`
}

function restartTimer() {
  if (timer != null) clearInterval(timer)
  timer = null
  now.value = Date.now()
  if (props.startedAtMs != null && Number.isFinite(props.startedAtMs)) {
    timer = setInterval(() => { now.value = Date.now() }, 1000)
  }
}

watch(() => props.startedAtMs, restartTimer, { immediate: true })

onBeforeUnmount(() => {
  if (timer != null) clearInterval(timer)
})

const elapsedMs = computed(() => props.startedAtMs == null || !Number.isFinite(props.startedAtMs)
  ? 0
  : Math.max(0, now.value - props.startedAtMs))
const visible = computed(() => elapsedMs.value >= MIN_VISIBLE_MS)
const elapsedText = computed(() => formatElapsedMs(elapsedMs.value))
</script>

<style scoped>
.tool-elapsed {
  color: var(--el-text-color-secondary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
