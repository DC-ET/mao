<template>
  <el-tooltip :content="tip" placement="top" :show-after="300">
    <span class="mark" role="img" :aria-label="tip">
      <el-icon v-if="kind === 'cloud'" :size="18" class="mode-cloud"><Cloudy /></el-icon>
      <el-icon v-else-if="kind === 'local'" :size="18" class="mode-local"><Monitor /></el-icon>
      <span v-else class="mark-text">{{ tip }}</span>
    </span>
  </el-tooltip>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Cloudy, Monitor } from '@element-plus/icons-vue'
import { executionModeKind, executionModeTip } from '../utils/sessionMarks'

const props = defineProps<{
  mode?: string | null
}>()

const kind = computed(() => executionModeKind(props.mode))
const tip = computed(() => executionModeTip(props.mode))
</script>

<style scoped>
.mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  height: 24px;
  vertical-align: middle;
}

.mode-cloud {
  color: var(--el-color-primary);
}

.mode-local {
  color: var(--el-color-warning);
}

.mark-text {
  max-width: 64px;
  overflow: hidden;
  font-size: 12px;
  line-height: 1.2;
  color: var(--el-text-color-secondary);
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
