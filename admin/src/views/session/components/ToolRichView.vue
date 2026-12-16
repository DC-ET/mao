<template>
  <div class="tool-rich-view">
    <template v-if="view.kind === 'edit'">
      <div class="tool-diff">
        <template v-for="(block, blockIndex) in view.blocks" :key="blockIndex">
          <div v-if="block.kind === 'gap'" class="diff-gap">⋯ {{ block.count }} 行未变化</div>
          <div
            v-for="(line, lineIndex) in block.kind === 'hunk' ? block.lines : []"
            :key="`${blockIndex}-${lineIndex}`"
            class="diff-line"
            :class="`diff-line-${line.type}`"
          >
            <span class="diff-sign">{{ line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ' }}</span>
            <span class="diff-text">{{ line.text || ' ' }}</span>
          </div>
        </template>
      </div>
    </template>

    <div v-else-if="view.kind === 'shell-await'" class="tool-shell-await">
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
          <div v-if="view.matched && (view.output || view.error)" class="cmd-divider" />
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

    <div v-else-if="view.kind === 'shell'" class="tool-shell">
      <div class="shell-scroll">
        <div v-if="view.command" class="cmd-line">
          <span class="cmd-prompt">{{ view.label === '命令' ? '$' : '›' }}</span>
          <span v-if="view.label !== '命令'" class="cmd-tag">{{ view.label }}</span>
          <span class="cmd-text">{{ view.command }}</span>
          <button type="button" class="cmd-copy-btn" title="复制命令" aria-label="复制命令" @click="copy(view.command)">
            <el-icon :size="12"><CopyDocument /></el-icon>
          </button>
        </div>
        <div v-if="view.output || view.error" class="cmd-divider" />
        <pre v-if="view.error" class="cmd-output cmd-error">{{ view.error }}</pre>
        <pre v-else-if="view.output" class="cmd-output">{{ view.output }}</pre>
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

    <div v-else-if="view.kind === 'read' || view.kind === 'write'" class="tool-file-content">
      <div v-if="lineCount > 0" class="file-cols">
        <div class="line-no-col">
          <div v-for="line in lineCount" :key="line" class="line-no">{{ view.kind === 'read' ? view.startLine + line - 1 : line }}</div>
        </div>
        <pre class="file-code"><code>{{ view.content }}</code></pre>
      </div>
      <div v-else class="file-empty">{{ view.kind === 'read' ? '未读取到文件内容' : '未提供写入内容' }}</div>
    </div>

    <div v-else-if="view.kind === 'glob'" class="tool-glob">
      <div class="query-line">
        <span class="query-pattern">{{ view.pattern }}</span>
        <span v-if="view.path || view.searchRoot" class="query-path">in {{ view.path || view.searchRoot }}</span>
      </div>
      <div class="file-list">
        <button v-for="file in view.files" :key="file" type="button" class="file-row" :title="file" @click="emit('open-file', file)">
          <span class="file-dir">{{ dirOf(file) }}</span><span class="file-name">{{ nameOf(file) }}</span>
        </button>
        <div v-if="!view.error && view.files.length === 0" class="empty-hint">未找到匹配的文件</div>
        <div v-if="view.truncated" class="more-hint">… 已达返回上限，仅显示前 {{ view.files.length }} 个</div>
      </div>
    </div>

    <div v-else-if="view.kind === 'grep'" class="tool-grep">
      <div class="query-line">
        <span class="query-pattern">{{ view.pattern }}</span>
        <span v-if="view.glob" class="query-glob">{{ view.glob }}</span>
        <span v-if="view.path" class="query-path">in {{ view.path }}</span>
      </div>
      <div class="match-list">
        <template v-for="(group, groupIndex) in view.groups" :key="groupIndex">
          <button type="button" class="match-file" :title="group.file" @click="emit('open-file', group.file)">{{ group.file }}</button>
          <div
            v-for="(row, rowIndex) in group.rows"
            :key="`${groupIndex}-${rowIndex}`"
            class="match-row"
            :class="{ contextual: row.contextual }"
          >
            <span class="match-line-no">{{ row.line }}</span>
            <span class="match-content">
              <template v-for="(segment, segmentIndex) in highlightPattern(row.content, view.pattern, view.ignoreCase)" :key="segmentIndex">
                <mark v-if="segment.hit" class="hit">{{ segment.text }}</mark><template v-else>{{ segment.text }}</template>
              </template>
            </span>
          </div>
        </template>
        <div v-if="!view.error && view.groups.length === 0" class="empty-hint">未找到匹配内容</div>
      </div>
    </div>

    <div v-else-if="view.kind === 'web-search'" class="tool-web-search">
      <div class="query-line"><span class="query-pattern">{{ view.query }}</span></div>
      <div class="result-list">
        <a v-for="(item, index) in view.items" :key="index" class="result-row" :href="item.url" target="_blank" rel="noopener noreferrer">
          <div class="result-title" :title="item.title">{{ item.title || item.url }}</div>
          <div class="result-host">{{ hostOf(item.url) }}</div>
          <div v-if="item.content" class="result-snippet">{{ item.content }}</div>
        </a>
        <div v-if="!view.error && view.items.length === 0" class="empty-hint">未找到相关结果</div>
      </div>
    </div>

    <div v-else-if="view.kind === 'web-page'" class="tool-web-page">
      <div class="page-head">
        <div class="page-title" :title="view.title || view.url">{{ view.title || view.url }}</div>
        <a v-if="view.url" class="page-url" :href="view.url" target="_blank" rel="noopener noreferrer">{{ view.url }}</a>
      </div>
      <div v-if="view.content" class="page-body markdown-body" v-html="markdownHtml"></div>
      <div v-else-if="!view.error" class="empty-hint">未提取到正文内容</div>
      <div v-if="view.truncated" class="page-truncated">
        <span>正文已截断</span>
        <button v-if="view.fullFile" type="button" class="link-btn" :title="view.fullFile" @click="emit('open-file', view.fullFile)">完整内容：{{ view.fullFile }}</button>
      </div>
    </div>

    <div v-else-if="view.kind === 'image-gen'" class="tool-image-gen">
      <div v-if="view.view.prompt" class="prompt-line" :title="view.view.prompt">{{ view.view.prompt }}</div>
      <div class="image-grid">
        <div v-for="(item, index) in view.view.items" :key="index" class="image-cell">
          <el-image
            :src="item.url"
            :preview-src-list="previewList"
            :initial-index="index"
            fit="contain"
            lazy
            class="image-thumb"
            :preview-teleported="true"
            @click.stop
          >
            <template #error>
              <div class="image-error">
                <span class="error-text">图片不可达</span>
                <span v-if="item.path" class="error-path" :title="item.path">{{ item.path }}</span>
                <button v-if="item.path" type="button" class="error-copy-btn" @click.stop="copy(item.path)">复制路径</button>
              </div>
            </template>
          </el-image>
          <div v-if="item.bytesLabel || item.mimeTag" class="image-meta">
            <span v-if="item.bytesLabel">{{ item.bytesLabel }}</span>
            <span v-if="item.bytesLabel && item.mimeTag">·</span>
            <span v-if="item.mimeTag">{{ item.mimeTag }}</span>
          </div>
        </div>
      </div>
      <div v-if="view.view.hiddenCount > 0" class="hidden-hint">共 {{ totalImages }} 张，其余 {{ view.view.hiddenCount }} 张略</div>
    </div>

    <div v-else-if="view.kind === 'ask-user'" class="tool-ask-user">
      <div v-for="(pair, index) in view.pairs" :key="index" class="qa-group">
        <div class="question-text">{{ pair.question }}</div>
        <div v-if="pair.labels.length > 0" class="chip-row"><span v-for="label in pair.labels" :key="label" class="answer-chip">{{ label }}</span></div>
        <div v-if="pair.customInput" class="custom-input-block">{{ pair.customInput }}</div>
      </div>
    </div>

    <div v-else-if="view.kind === 'subagent'" class="tool-subagent-progress">
      <div v-for="(row, index) in view.rows" :key="row.taskId ?? index" class="progress-row">
        <div class="row-main">
          <span class="task-id">#{{ row.taskId ?? '?' }}</span>
          <span v-if="row.agentType" class="agent-type">{{ row.agentType }}</span>
          <span v-if="row.status" class="status-badge" :class="row.statusKind">{{ row.status }}</span>
        </div>
        <div v-if="row.stats" class="stats-line">{{ row.stats }}</div>
        <div v-if="row.recentOutput" class="recent-line">
          <span class="recent-text" :class="{ expanded: expandedRows.has(index) }">{{ row.recentOutput }}</span>
          <button type="button" class="recent-toggle" @click.stop="toggleExpand(index)">{{ expandedRows.has(index) ? '收起' : '展开' }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument } from '@element-plus/icons-vue'
import { renderMarkdown } from '../composables/useMarkdown'
import { copyText as copyToClipboard } from '../utils/clipboard'
import { highlightPattern } from '../utils/grepHighlight'
import type { ToolRichView } from '../utils/toolRichView'

const props = defineProps<{ view: ToolRichView }>()
const emit = defineEmits<{ (event: 'open-file', path: string): void }>()

const lineCount = computed(() => {
  if (props.view.kind !== 'read' && props.view.kind !== 'write') return 0
  return props.view.content === '' ? 0 : props.view.content.split('\n').length
})
const markdownHtml = computed(() => props.view.kind === 'web-page' ? renderMarkdown(props.view.content) : '')
const previewList = computed(() => props.view.kind === 'image-gen' ? props.view.view.items.map(item => item.url) : [])
const totalImages = computed(() => props.view.kind === 'image-gen' ? props.view.view.items.length + props.view.view.hiddenCount : 0)
const expandedRows = ref(new Set<number>())

watch(() => props.view, () => { expandedRows.value = new Set() })

function toggleExpand(index: number) {
  const next = new Set(expandedRows.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  expandedRows.value = next
}

function nameOf(file: string): string {
  const at = file.lastIndexOf('/')
  return at >= 0 ? file.slice(at + 1) : file
}

function dirOf(file: string): string {
  const at = file.lastIndexOf('/')
  return at >= 0 ? file.slice(0, at + 1) : ''
}

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

async function copy(text: string) {
  const copied = await copyToClipboard(text)
  if (copied) ElMessage.success('已复制')
  else ElMessage.error('复制失败')
}
</script>

<style scoped>
.tool-rich-view { min-width: 0; }
.tool-diff, .tool-file-content, .tool-shell, .file-list, .match-list, .result-list, .page-body {
  background: var(--el-fill-color);
  border-radius: 4px;
}
.tool-diff { margin-bottom: 8px; padding: 6px 0; overflow: auto; max-height: 320px; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; line-height: 1.5; }
.diff-line { display: flex; white-space: pre; }
.diff-sign { flex: 0 0 24px; padding-left: 6px; color: var(--el-text-color-secondary); user-select: none; }
.diff-text { padding-right: 12px; color: var(--el-text-color-regular); }
.diff-line-add { background: var(--el-color-success-light-9); }
.diff-line-add .diff-sign { color: var(--el-color-success); }
.diff-line-del { background: var(--el-color-danger-light-9); }
.diff-line-del .diff-sign { color: var(--el-color-danger); }
.diff-gap { padding: 1px 0 1px 30px; color: var(--el-text-color-secondary); background: var(--el-fill-color-light); font-size: 12px; }
.tool-shell { position: relative; margin-bottom: 8px; border: 1px solid var(--el-border-color-lighter); }
.tool-shell-await { margin-bottom: 8px; border: 1px solid var(--el-border-color-lighter); border-radius: 4px; background: var(--el-fill-color); overflow: hidden; }
.await-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; padding: 6px 12px; border-bottom: 1px solid var(--el-border-color-lighter); font-size: 12px; line-height: 1.4; }
.await-status-pill { display: inline-flex; flex-shrink: 0; align-items: center; gap: 5px; padding: 1px 7px; border-radius: 3px; font-weight: 600; line-height: 1.5; }
.await-status-pill.running { color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.await-status-pill.waiting { color: var(--el-color-warning); background: var(--el-color-warning-light-9); }
.await-status-pill.matched { color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.await-status-pill.ok { color: var(--el-color-success); background: var(--el-color-success-light-9); }
.await-status-pill.fail { color: var(--el-color-danger); background: var(--el-color-danger-light-9); }
.pulse-dot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; animation: await-pulse 1.4s ease-in-out infinite; }
@keyframes await-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
.await-meta { display: inline-flex; align-items: center; gap: 4px; min-width: 0; color: var(--el-text-color-regular); }
.meta-label { flex-shrink: 0; color: var(--el-text-color-secondary); }
.meta-value { font-variant-numeric: tabular-nums; }
.meta-code { overflow: hidden; color: var(--el-text-color-primary); font-family: 'SF Mono', Monaco, Consolas, monospace; text-overflow: ellipsis; white-space: nowrap; }
.await-pattern { max-width: 240px; }
.target-copy-btn { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 3px; background: transparent; color: var(--el-text-color-secondary); cursor: pointer; opacity: 0; }
.await-head:hover .target-copy-btn, .target-copy-btn:focus-visible { opacity: 1; }
.target-copy-btn:hover { color: var(--el-text-color-primary); background: var(--el-fill-color-light); }
.await-body-wrap { position: relative; }
.await-body { max-height: 280px; overflow: auto; padding: 8px 12px; font-size: 12px; line-height: 1.5; }
.await-matched { display: flex; align-items: baseline; gap: 6px; min-width: 0; }
.matched-tag { flex-shrink: 0; padding: 0 5px; border-radius: 2px; background: var(--el-color-primary-light-9); color: var(--el-color-primary); font-weight: 600; line-height: 1.5; }
.matched-text { min-width: 0; color: var(--el-text-color-primary); font-family: 'SF Mono', Monaco, Consolas, monospace; white-space: pre-wrap; word-break: break-all; }
.await-empty { color: var(--el-text-color-secondary); }
.tool-shell-await:hover .copy-btn { opacity: 1; }
.shell-scroll { max-height: 280px; overflow: auto; padding: 8px 12px; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; line-height: 1.5; }
.cmd-line { display: flex; min-width: 0; }
.cmd-prompt { flex: 0 0 1.1em; color: var(--el-text-color-secondary); user-select: none; }
.cmd-tag { flex-shrink: 0; margin-right: 6px; padding: 0 4px; border: 1px solid var(--el-border-color-lighter); border-radius: 2px; color: var(--el-text-color-secondary); }
.cmd-text { min-width: 0; color: var(--el-text-color-primary); white-space: pre-wrap; word-break: break-all; }
.cmd-divider { height: 1px; margin: 6px 0; background: var(--el-border-color-lighter); }
.cmd-output { margin: 0; color: var(--el-text-color-regular); white-space: pre; }
.cmd-error { color: var(--el-color-danger); white-space: pre-wrap; word-break: break-all; }
.cmd-copy-btn, .copy-btn { display: inline-flex; align-items: center; justify-content: center; padding: 0; border: 0; border-radius: 4px; background: var(--el-fill-color-light); color: var(--el-text-color-secondary); cursor: pointer; opacity: 0; }
.cmd-copy-btn { flex-shrink: 0; width: 20px; height: 20px; margin-left: 6px; }
.copy-btn { position: absolute; top: 6px; right: 6px; width: 24px; height: 24px; }
.tool-shell:hover .cmd-copy-btn, .tool-shell:hover .copy-btn, .cmd-copy-btn:focus-visible, .copy-btn:focus-visible { opacity: 1; }
.tool-file-content { margin-bottom: 8px; overflow: auto; max-height: 320px; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; line-height: 1.5; }
.file-cols { display: flex; min-width: min-content; padding: 8px 0; }
.line-no-col { position: sticky; left: 0; z-index: 1; flex: 0 0 48px; padding: 0 10px; text-align: right; background: var(--el-fill-color); color: var(--el-text-color-placeholder); user-select: none; }
.line-no { height: 1.5em; }
.file-code { margin: 0; padding: 0 12px 0 0; color: var(--el-text-color-regular); white-space: pre; }
.file-empty { padding: 10px 12px; color: var(--el-text-color-secondary); }
.tool-glob, .tool-grep, .tool-web-search, .tool-web-page, .tool-image-gen, .tool-ask-user, .tool-subagent-progress { margin-bottom: 8px; }
.query-line { display: flex; align-items: baseline; gap: 8px; min-width: 0; margin-bottom: 4px; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; }
.query-pattern { color: var(--el-text-color-primary); word-break: break-all; }
.query-path { flex-shrink: 0; max-width: 40%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-secondary); }
.query-glob { flex-shrink: 0; padding: 0 4px; border: 1px solid var(--el-border-color-lighter); border-radius: 2px; color: var(--el-text-color-secondary); }
.file-list, .match-list { max-height: 280px; overflow: auto; padding: 6px 0; }
.file-row, .match-file { display: flex; width: 100%; padding: 1px 12px; border: 0; background: none; text-align: left; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; cursor: pointer; }
.file-row { white-space: pre; color: var(--el-text-color-regular); }
.file-dir { color: var(--el-text-color-secondary); }
.file-row:hover, .match-file:hover, .result-row:hover { background: var(--el-color-primary-light-9); }
.empty-hint, .more-hint { padding: 2px 12px; color: var(--el-text-color-secondary); font-size: 12px; }
.match-file { font-weight: 600; color: var(--el-text-color-primary); white-space: pre; }
.match-row { display: flex; padding: 0 12px; font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; line-height: 1.5; color: var(--el-text-color-regular); white-space: pre-wrap; word-break: break-all; }
.match-row.contextual { color: var(--el-text-color-secondary); }
.match-line-no { flex: 0 0 3.5em; margin-right: 10px; text-align: right; color: var(--el-text-color-placeholder); user-select: none; }
.match-content { min-width: 0; }
.hit { padding: 0 1px; border-radius: 2px; background: var(--el-color-warning-light-7); color: inherit; }
.result-list { padding: 4px 0; }
.result-row { display: block; padding: 6px 12px; border-bottom: 1px solid var(--el-border-color-lighter); text-decoration: none; }
.result-row:last-child { border-bottom: 0; }
.result-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-primary); font-size: 13px; font-weight: 600; }
.result-row:hover .result-title { text-decoration: underline; }
.result-host { margin-top: 1px; color: var(--el-text-color-secondary); font-size: 12px; }
.result-snippet { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin-top: 2px; color: var(--el-text-color-regular); font-size: 12px; line-height: 1.5; }
.page-head { margin-bottom: 6px; }
.page-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-primary); font-size: 13px; font-weight: 600; }
.page-url { display: block; margin-top: 1px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-secondary); font-size: 12px; text-decoration: none; }
.page-url:hover { text-decoration: underline; }
.page-body { max-height: 320px; overflow: auto; padding: 8px 12px; }
.page-body :deep(p) { margin: 0; font-size: 13px; line-height: 1.8; }
.page-body :deep(pre), .page-body :deep(.code-block) { margin: 2px 0; border-radius: 4px; overflow: hidden; }
.page-body :deep(.code-block-header) { display: flex; justify-content: space-between; padding: 6px 12px; background: var(--el-fill-color-light); border-bottom: 1px solid var(--el-border-color-lighter); font-size: 12px; }
.page-body :deep(code) { font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; }
.page-body :deep(.hljs) { display: block; padding: 12px; overflow-x: auto; background: var(--el-fill-color); }
.page-body :deep(ul), .page-body :deep(ol) { margin: 2px 0; padding-left: 20px; }
.page-body :deep(li) { font-size: 13px; line-height: 1.8; }
.page-body :deep(blockquote) { margin: 2px 0; padding: 4px 12px; border-left: 3px solid var(--el-color-primary); background: var(--el-fill-color-light); color: var(--el-text-color-regular); }
.page-body :deep(table) { width: 100%; border-collapse: collapse; }
.page-body :deep(th), .page-body :deep(td) { padding: 6px 10px; border: 1px solid var(--el-border-color-lighter); font-size: 13px; text-align: left; }
.page-body :deep(th) { background: var(--el-fill-color-light); }
.page-body :deep(h1), .page-body :deep(h2), .page-body :deep(h3), .page-body :deep(h4) { margin: 4px 0 2px; color: var(--el-text-color-primary); }
.page-truncated { display: flex; align-items: baseline; gap: 8px; margin-top: 4px; color: var(--el-text-color-secondary); font-size: 12px; }
.link-btn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 0; border: 0; background: none; color: var(--el-color-primary); font-size: 12px; cursor: pointer; }
.prompt-line { margin-bottom: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-primary); font-family: 'SF Mono', Monaco, Consolas, monospace; font-size: 12px; }
.image-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 8px; }
.image-cell { min-width: 0; }
.image-thumb { display: block; width: 100%; height: 150px; border-radius: 4px; background: var(--el-fill-color); cursor: zoom-in; }
.image-error { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; width: 100%; height: 150px; padding: 8px; box-sizing: border-box; background: var(--el-fill-color); }
.error-text { color: var(--el-text-color-secondary); font-size: 12px; }
.error-path { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-secondary); font-family: monospace; font-size: 12px; }
.error-copy-btn { padding: 2px 6px; border: 0; background: none; color: var(--el-color-primary); font-size: 12px; cursor: pointer; }
.image-meta { display: flex; gap: 4px; margin-top: 2px; color: var(--el-text-color-secondary); font-size: 12px; }
.hidden-hint { margin-top: 6px; color: var(--el-text-color-secondary); font-size: 12px; }
.qa-group { padding: 4px 0; }
.qa-group + .qa-group { border-top: 1px solid var(--el-border-color-lighter); }
.question-text { margin-bottom: 4px; color: var(--el-text-color-primary); font-size: 13px; line-height: 1.4; }
.chip-row { display: flex; flex-wrap: wrap; gap: 4px; }
.answer-chip { padding: 1px 8px; border-radius: 2px; background: var(--el-color-primary-light-9); color: var(--el-color-primary); font-size: 12px; font-weight: 600; }
.custom-input-block { margin-top: 4px; padding: 2px 0 2px 8px; border-left: 2px solid var(--el-color-primary); color: var(--el-text-color-secondary); font-size: 13px; line-height: 1.45; white-space: pre-wrap; word-break: break-word; }
.progress-row { padding: 5px 8px; border-radius: 4px; background: var(--el-fill-color); }
.progress-row + .progress-row { margin-top: 6px; }
.row-main { display: flex; align-items: center; gap: 8px; min-width: 0; }
.task-id { flex-shrink: 0; color: var(--el-text-color-primary); font-family: monospace; font-size: 13px; font-weight: 600; }
.agent-type { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-regular); font-size: 13px; }
.status-badge { flex-shrink: 0; padding: 0 6px; border-radius: 2px; font-size: 12px; font-weight: 600; line-height: 1.6; }
.status-badge.running { color: var(--el-color-primary); background: var(--el-color-primary-light-9); }
.status-badge.ok { color: var(--el-color-success); background: var(--el-color-success-light-9); }
.status-badge.fail { color: var(--el-color-danger); background: var(--el-color-danger-light-9); }
.status-badge.muted { color: var(--el-text-color-secondary); background: var(--el-fill-color-light); }
.stats-line { margin-top: 2px; color: var(--el-text-color-secondary); font-size: 12px; }
.recent-line { display: flex; align-items: baseline; gap: 6px; min-width: 0; margin-top: 2px; }
.recent-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--el-text-color-regular); font-family: monospace; font-size: 12px; }
.recent-text.expanded { max-height: 160px; overflow-y: auto; white-space: pre-wrap; word-break: break-word; }
.recent-toggle { flex-shrink: 0; padding: 0 2px; border: 0; background: none; color: var(--el-color-primary); font-size: 12px; cursor: pointer; }
</style>
