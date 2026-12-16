<template>
  <!-- shell await_async 专属富视图：与 ToolShellView 共用终端块骨架与色彩体系，
       顶部一行紧凑元信息（状态胶囊 + 短会话/任务 ID + 等待上限 + wait_for 条件），
       正文展示命中内容 / 终端输出 / 错误 / 静默等待提示；原始 JSON 收在底栏开关后。 -->
  <div class="tool-shell-await">
    <div class="await-head">
      <span class="await-status-pill" :class="view.statusKind">
        <span v-if="view.statusKind === 'running'" class="pulse-dot" aria-hidden="true" />
        {{ view.statusLabel }}
      </span>
      <span v-if="view.targetId" class="await-meta await-target" :title="view.targetId">
        <span class="meta-label">{{ view.targetKind === 'task' ? '任务' : '会话' }}</span>
        <span class="meta-code">{{ view.targetShort }}</span>
        <button
          type="button"
          class="target-copy-btn"
          :title="view.targetKind === 'task' ? '复制任务 ID' : '复制会话 ID'"
          :aria-label="view.targetKind === 'task' ? '复制任务 ID' : '复制会话 ID'"
          @click.stop="copy(view.targetId)"
        >
          <el-icon :size="12"><CopyDocument /></el-icon>
        </button>
      </span>
      <span v-if="view.yieldLabel" class="await-meta">
        <span class="meta-label">等待上限</span>
        <span class="meta-value">{{ view.yieldLabel }}</span>
      </span>
      <span v-if="view.waitFor" class="await-meta await-pattern" :title="view.waitFor">
        <span class="meta-label">匹配</span>
        <span class="meta-code">/{{ view.waitFor }}/</span>
      </span>
    </div>

    <div class="await-body-wrap">
      <div class="await-body">
        <div v-if="view.matched" class="await-matched">
          <span class="matched-tag">命中</span>
          <span class="matched-text">{{ view.matched }}</span>
        </div>
        <div v-if="view.matched && (view.output || view.error)" class="await-divider" />
        <pre v-if="view.error" class="cmd-output cmd-error">{{ view.error }}</pre>
        <pre v-else-if="view.output" class="cmd-output">{{ view.output }}</pre>
        <div v-else-if="view.emptyHint" class="await-empty">{{ view.emptyHint }}</div>
      </div>

      <button
        v-if="view.output || view.error"
        type="button"
        class="copy-btn"
        title="复制输出"
        aria-label="复制输出"
        @click="copy(view.output || view.error)"
      >
        <el-icon :size="14"><CopyDocument /></el-icon>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { CopyDocument } from '@element-plus/icons-vue'
import { copyText as copyToClipboard } from '../../utils/clipboard'
import type { ShellAwaitViewData } from '../../utils/toolRichView'

defineProps<{
  view: ShellAwaitViewData
}>()

async function copy(text: string) {
  const ok = await copyToClipboard(text)
  if (ok) ElMessage.success('已复制')
  else ElMessage.error('复制失败')
}
</script>

<style scoped>
.tool-shell-await {
  position: relative;
  margin-bottom: 8px;
  background: var(--aw-surface-code);
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-sm);
  overflow: hidden;
}

.await-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  padding: 6px 12px;
  border-bottom: 1px solid var(--aw-divider-soft);
  font-size: var(--aw-text-fine);
  line-height: 1.4;
}

.await-status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: var(--aw-radius-xs);
  font-weight: 600;
  line-height: 1.5;
}

.await-status-pill.running {
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-primary) 10%, transparent);
}

.await-status-pill.waiting {
  color: var(--aw-status-waiting);
  background: var(--aw-status-waiting-bg);
}

.await-status-pill.matched {
  color: var(--aw-diff-info);
  background: var(--aw-diff-info-bg);
}

.await-status-pill.ok {
  color: var(--aw-success);
  background: color-mix(in srgb, var(--aw-success) 12%, transparent);
}

.await-status-pill.fail {
  color: var(--aw-danger);
  background: color-mix(in srgb, var(--aw-danger) 12%, transparent);
}

.pulse-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: await-pulse 1.4s ease-in-out infinite;
}

@keyframes await-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}

@media (prefers-reduced-motion: reduce) {
  .pulse-dot { animation: none; }
}

.await-meta {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  color: var(--aw-ink-muted-64);
}

.meta-label {
  color: var(--aw-ink-muted-48);
  flex-shrink: 0;
}

.meta-value {
  font-variant-numeric: tabular-nums;
  color: var(--aw-ink-muted-64);
}

.meta-code {
  font-family: var(--aw-font-mono);
  color: var(--aw-ink);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.await-pattern {
  max-width: 240px;
}

.target-copy-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted-48);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, color 0.15s, background 0.15s;
}

.await-head:hover .target-copy-btn,
.target-copy-btn:focus-visible {
  opacity: 1;
}

.target-copy-btn:hover {
  color: var(--aw-ink);
  background: var(--aw-surface-glass);
}

.target-copy-btn:focus-visible {
  outline: 2px solid var(--aw-primary);
  outline-offset: 1px;
}

.await-body-wrap {
  position: relative;
}

.await-body {
  max-height: 280px;
  overflow: auto;
  padding: 8px 12px;
  font-size: var(--aw-text-fine);
  line-height: 1.5;
}

.await-matched {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.matched-tag {
  flex-shrink: 0;
  padding: 0 5px;
  border-radius: var(--aw-radius-xs);
  background: var(--aw-diff-info-bg);
  color: var(--aw-diff-info);
  font-weight: 600;
  line-height: 1.5;
}

.matched-text {
  min-width: 0;
  font-family: var(--aw-font-mono);
  color: var(--aw-ink);
  white-space: pre-wrap;
  word-break: break-all;
}

.await-divider {
  height: 1px;
  margin: 6px 0;
  background: var(--aw-divider-soft);
}

.cmd-output {
  margin: 0;
  font-family: var(--aw-font-mono);
  color: var(--aw-ink-muted-64);
  white-space: pre;
}

.cmd-error {
  color: var(--aw-danger);
  white-space: pre-wrap;
  word-break: break-all;
}

.await-empty {
  color: var(--aw-ink-muted-48);
}

.copy-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--aw-radius-sm);
  background: var(--aw-surface-glass);
  color: var(--aw-ink-muted-48);
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, color 0.15s;
}

.tool-shell-await:hover .copy-btn,
.copy-btn:focus-visible {
  opacity: 1;
}

.copy-btn:hover {
  color: var(--aw-ink);
}

.copy-btn:focus-visible {
  outline: 2px solid var(--aw-primary);
  outline-offset: 1px;
}
</style>
