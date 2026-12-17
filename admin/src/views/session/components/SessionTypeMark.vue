<template>
  <el-tooltip :content="tip" placement="top" :show-after="300">
    <span class="mark" role="img" :aria-label="tip">
      <SideTaskIcon v-if="kind === 'side_task'" class="type-icon type-icon-side" />
      <SubagentIcon v-else-if="kind === 'subagent'" class="type-icon type-icon-sub" />
      <span v-else-if="kind === 'text'" class="mark-text">{{ label }}</span>
      <el-avatar v-else class="agent-avatar" :size="22" :src="avatarSrc">{{ initial }}</el-avatar>
    </span>
  </el-tooltip>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { sessionTypeTag } from '../../../utils/labels'
import { resolveAgentAvatarUrl } from '../../../utils/agent-avatar'
import { agentInitial, sessionTypeKind, sessionTypeTip } from '../utils/sessionMarks'
import SideTaskIcon from './SideTaskIcon.vue'
import SubagentIcon from './SubagentIcon.vue'

const props = defineProps<{
  sessionType?: string | null
  parentSessionId?: number | null
  agentName?: string | null
  agentAvatarUrl?: string | null
}>()

const kind = computed(() => sessionTypeKind(props.sessionType))
const label = computed(() => sessionTypeTag(props.sessionType).label)
const tip = computed(() => sessionTypeTip(props))
const initial = computed(() => agentInitial(props.agentName))
const avatarSrc = computed(() => resolveAgentAvatarUrl(props.agentAvatarUrl))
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

.type-icon {
  font-size: 18px;
}

.type-icon-side {
  color: #0d9488;
}

.type-icon-sub {
  color: #7c3aed;
}

.agent-avatar {
  --el-avatar-bg-color: var(--el-color-primary-light-7);
  --el-avatar-text-color: var(--el-color-primary);
  --el-avatar-text-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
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
