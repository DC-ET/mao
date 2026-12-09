<template>
  <!-- 后台子代理完成通知卡片：独立消息与流式气泡内联两种形态共用，保证视觉一致。
       只在失败/取消时出现（2026-12-09）：完成态的卡片在主时间线里是噪音，直接不展示 -->
  <button
    v-if="visible"
    class="bg-subagent-card"
    :class="`bg-${meta.status}`"
    @click="open"
  >
    <span class="bg-subagent-dot"></span>
    <span class="bg-subagent-label">{{ label }}</span>
  </button>

  <!-- 失败/取消的原因摘要：短内容完整展示，长内容默认压成一行、展开看全文。
       已完成态正文不在主会话展开，结果详情经上面卡片进入子会话查看 -->
  <div v-if="failed && content" class="bg-subagent-detail">
    <MarkdownContent
      v-if="!long || expanded"
      :content="content"
      body-class="assistant-text markdown-body"
    />
    <div v-else class="bg-subagent-detail-excerpt">{{ excerptText }}</div>
    <button
      v-if="long"
      class="bg-subagent-detail-toggle"
      @click="expanded = !expanded"
    >
      {{ expanded ? '收起' : '展开全部' }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import MarkdownContent from '../common/MarkdownContent.vue'
import type { BackgroundCompletionMeta } from '../../utils/backgroundNotice'
import { isBackgroundNoticeFailed, isBackgroundNoticeVisible, isNoticeLong, noticeExcerpt } from '../../utils/backgroundNotice'

const props = defineProps<{
  /** 通知 metadata.backgroundSubagentCompletion（后端 persistCompletionNotice 写入） */
  meta: BackgroundCompletionMeta
  /** 通知正文：完成态只作详情来源，失败/取消态折叠展示原因 */
  content: string
}>()

/** 完成态不画卡片；失败/取消才展示状态与原因摘要 */
const visible = computed(() => isBackgroundNoticeVisible(props.meta))

const label = computed(() => {
  const status = props.meta.status === 'COMPLETED' ? '已完成' : props.meta.status === 'FAILED' ? '执行失败' : props.meta.status === 'CANCELLED' ? '已取消' : (props.meta.status || '已完成')
  return `后台子代理（${props.meta.agentType || '子代理'}）${status} · 点击查看详情`
})

const failed = computed(() => isBackgroundNoticeFailed(props.meta.status))

const long = computed(() => isNoticeLong(props.content))

const excerptText = computed(() => noticeExcerpt(props.content))

const expanded = ref(false)

const openSubagent = inject<(payload: { childSessionId: number; title?: string }) => void>('openSubagent', () => {})

function open() {
  if (props.meta.childSessionId != null && openSubagent) {
    openSubagent({ childSessionId: props.meta.childSessionId, title: '后台子代理' })
  }
}
</script>

<style scoped>
.bg-subagent-card {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  padding: 5px 10px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-pearl, var(--aw-canvas-parchment));
  color: var(--aw-ink);
  cursor: pointer;
  font-size: var(--aw-text-fine);
  line-height: 1.5;
  transition: border-color 0.15s, background 0.15s;
}

.bg-subagent-card:hover {
  border-color: var(--aw-primary);
}

.bg-subagent-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--aw-success);
  flex-shrink: 0;
}

.bg-subagent-card.bg-FAILED .bg-subagent-dot {
  background: var(--aw-danger);
}

.bg-subagent-card.bg-CANCELLED .bg-subagent-dot {
  background: var(--aw-ink-muted-48);
}

.bg-subagent-detail {
  margin-bottom: 6px;
  color: var(--aw-body);
  font-size: var(--aw-text-caption);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
  word-break: break-word;
}

.bg-subagent-detail-excerpt {
  color: var(--aw-ink-muted-80);
}

.bg-subagent-detail-toggle {
  display: inline-block;
  margin-top: 2px;
  padding: 2px 0;
  border: none;
  background: none;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  line-height: 1.5;
}

.bg-subagent-detail-toggle:hover {
  opacity: 0.7;
}

:root[data-theme="dark"] .bg-subagent-detail-toggle {
  color: var(--aw-primary-on-dark);
}
</style>
