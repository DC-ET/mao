<template>
  <el-tooltip :content="tip" placement="top" :show-after="300">
    <span class="mark" role="img" :aria-label="tip">
      <el-icon v-if="glyph === 'web'" :size="18" class="tone-web"><ChromeFilled /></el-icon>
      <svg v-else-if="glyph === 'embed'" class="glyph tone-embed" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="4" width="18" height="13" rx="2" />
        <path d="M8 21h8M12 17v4" />
      </svg>
      <svg v-else-if="glyph === 'desktop'" class="glyph tone-desktop" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="4.5" y="3.5" width="15" height="10" rx="1.5" />
        <path d="M2.5 17.5h19" />
        <path d="M7 17.5 8.4 13.5h7.2L17 17.5" />
      </svg>
      <svg v-else-if="glyph === 'cli'" class="glyph tone-cli" viewBox="0 0 24 24" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M7 9.5 10.2 12.5 7 15.5" />
        <path d="M12 15.5h5" />
      </svg>
      <el-icon v-else-if="glyph === 'android'" :size="18" class="tone-android"><Cellphone /></el-icon>
      <img v-else-if="glyph === 'feishu'" class="brand" :src="feishuLogo" alt="" />
      <img v-else-if="glyph === 'dingtalk'" class="brand" :src="dingtalkLogo" alt="" />
      <img v-else-if="glyph === 'weixin'" class="brand" :src="weixinLogo" alt="" />
      <svg v-else-if="glyph === 'signal'" class="glyph tone-signal" viewBox="0 0 24 24" aria-hidden="true">
        <circle cx="12" cy="12" r="2.5" />
        <path d="M16.2 7.8a6 6 0 0 1 0 8.4M7.8 16.2a6 6 0 0 1 0-8.4" />
      </svg>
      <el-icon v-else-if="glyph === 'openapi'" :size="18" class="tone-openapi"><Connection /></el-icon>
      <span v-else class="mark-text">{{ tip }}</span>
    </span>
  </el-tooltip>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Cellphone, ChromeFilled, Connection } from '@element-plus/icons-vue'
import { sessionSourceLabel } from '../../../utils/sessionSourceLabels'
import { sessionSourceGlyph } from '../utils/sessionMarks'
import feishuLogo from '../../../assets/session-source/feishu-logo.svg'
import dingtalkLogo from '../../../assets/session-source/dingtalk-logo.svg'
import weixinLogo from '../../../assets/session-source/weixin-logo.png'

const props = defineProps<{
  source?: string | null
}>()

const glyph = computed(() => sessionSourceGlyph(props.source))
const tip = computed(() => sessionSourceLabel(props.source))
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

.glyph {
  width: 18px;
  height: 18px;
  display: block;
  fill: none;
  stroke: currentColor;
  stroke-width: 2;
  stroke-linecap: round;
  stroke-linejoin: round;
}

.brand {
  width: 18px;
  height: 18px;
  display: block;
  object-fit: contain;
}

.tone-web,
.tone-desktop {
  color: var(--el-color-primary);
}

.tone-embed {
  color: #64748b;
}

.tone-cli {
  color: var(--el-text-color-regular);
}

.tone-android,
.tone-openapi {
  color: var(--el-color-success);
}

.tone-signal {
  color: #8b5cf6;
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
