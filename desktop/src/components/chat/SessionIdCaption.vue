<template>
  <button
    type="button"
    class="session-id-caption"
    :aria-label="`复制会话 ${sessionId}`"
    title="复制会话 ID，反馈问题时提供给管理员"
    @click="copySessionId"
  >#{{ sessionId }}</button>
</template>

<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { copyText } from '../../utils/clipboard'

const props = defineProps<{
  sessionId: string
}>()

/** 复制当前对话会话 ID。主会话与边路任务各挂在自己的输入框下方。 */
async function copySessionId() {
  if (!props.sessionId) return
  const ok = await copyText(props.sessionId)
  if (ok) {
    ElMessage.success('会话 ID 已复制')
  } else {
    ElMessage.error('复制失败，请手动记录会话 ID')
  }
}
</script>

<style scoped>
.session-id-caption {
  display: block;
  width: 100%;
  box-sizing: border-box;
  margin: 0;
  padding: 4px 8px 4px;
  border: none;
  background: none;
  cursor: pointer;
  text-align: center;
  font-family: inherit;
  font-size: var(--aw-text-fine);
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
  color: #bfbfbf;
}

.session-id-caption:hover,
.session-id-caption:focus-visible {
  color: #a6a6a6;
}

:global([data-theme="dark"]) .session-id-caption {
  color: #4f4f4f;
}

:global([data-theme="dark"]) .session-id-caption:hover,
:global([data-theme="dark"]) .session-id-caption:focus-visible {
  color: #6e6e6e;
}

.session-id-caption:focus-visible {
  outline: 1px solid var(--aw-primary-line);
  outline-offset: 1px;
}
</style>

<style>
/* 会话号贴在卡片外沿。只在这一行出现时吃掉卡片自带的 10px 下边距，
   避免和这一行叠成双倍空隙；没有会话号时（边路占位）仍留卡片自己的 10px。 */
.composer-dock:has(.session-id-caption) .chat-input-card {
  margin-bottom: 0;
}
</style>
