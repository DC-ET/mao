<template>
  <div class="round-reply">
    <div v-for="message in messages" :key="message.messageId" class="reply-message">
      <div
        v-if="hasThinking(message)"
        class="reply-thinking"
      >
        <button type="button" class="thinking-header" @click="toggleThinking(message.messageId)">
          <span class="thinking-caret" :class="{ expanded: expandedThinking.has(message.messageId) }">▸</span>
          <span class="thinking-label">思考过程</span>
          <span class="thinking-count">{{ message.thinkingContent!.length.toLocaleString('zh-CN') }} 字</span>
        </button>
        <pre v-if="expandedThinking.has(message.messageId)" class="thinking-body">{{ message.thinkingContent }}</pre>
      </div>
      <div v-if="hasText(message)" class="reply-content">
        <MarkdownContent :content="message.content!" />
      </div>
      <div v-if="!hasThinking(message) && !hasText(message)" class="reply-empty">该条消息无正文内容</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import MarkdownContent from '../common/MarkdownContent.vue'
import type { TraceRoundMessage } from '../../types/trace'

/**
 * 轮次抽屉「回复」tab（技术方案 2026-10-25-run-trace-content-and-prompt §5.6）。
 * 每条助手消息 = 思考折叠块（默认收起，纯文本——聊天侧 ThinkingBlock 同款处理）+
 * markdown 正文（复用聊天同源渲染链路，DOMPurify 消毒在 renderMarkdown 内统一做）。
 * 不渲染工具调用块与图片：工具回到工具抽屉、媒体回到聊天视图，抽屉只做排障文本。
 */

defineProps<{
  messages: TraceRoundMessage[]
}>()

const expandedThinking = ref<Set<number>>(new Set())

function hasThinking(message: TraceRoundMessage): boolean {
  return message.thinkingContent != null && message.thinkingContent !== ''
}

function hasText(message: TraceRoundMessage): boolean {
  return message.content != null && message.content.trim() !== ''
}

function toggleThinking(messageId: number) {
  const next = new Set(expandedThinking.value)
  if (next.has(messageId)) next.delete(messageId)
  else next.add(messageId)
  expandedThinking.value = next
}
</script>

<style scoped>
.round-reply {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.reply-message {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.reply-message + .reply-message {
  border-top: 1px solid var(--panel-line);
  padding-top: 14px;
}

.reply-thinking {
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  overflow: hidden;
}

.thinking-header {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 8px 12px;
  border: none;
  background: transparent;
  cursor: pointer;
  font-family: var(--aw-font-text);
  text-align: left;
  transition: background 0.14s;
}

.thinking-header:hover {
  background: var(--panel-hover);
}

.thinking-caret {
  color: var(--panel-muted);
  font-size: 11px;
  transition: transform 0.16s var(--aw-ease-standard);
}

.thinking-caret.expanded {
  transform: rotate(90deg);
}

.thinking-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--panel-ink-2);
}

.thinking-count {
  margin-left: auto;
  font-size: 11px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-muted-light);
}

.thinking-body {
  margin: 0;
  padding: 10px 12px;
  border-top: 1px solid var(--panel-line);
  background: var(--aw-surface-code);
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.6;
  color: var(--panel-ink-2);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 360px;
  overflow: auto;
}

.reply-content {
  font-size: 13px;
  line-height: 1.65;
  color: var(--panel-ink);
  word-break: break-word;
  padding: 12px 14px;
  border-radius: 8px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface-subtle);
}

.reply-empty {
  color: var(--panel-muted);
  font-size: 12.5px;
  padding: 16px 12px;
  text-align: center;
  background: var(--panel-surface-subtle);
  border: 1px dashed var(--panel-line);
  border-radius: 8px;
}
</style>
