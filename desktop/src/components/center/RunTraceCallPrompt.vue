<template>
  <div class="call-prompt">
    <template v-if="bothEmpty">
      <div class="prompt-empty-box">该调用未记录请求构成（历史行）</div>
    </template>
    <template v-else>
      <section class="prompt-card">
        <div class="prompt-section-head">
          <span class="prompt-section-label">工具清单</span>
          <span v-if="toolsNote" class="prompt-badge">{{ toolsNote }}</span>
          <button
            v-if="toolNames.length > TOOL_COLLAPSE_THRESHOLD"
            type="button"
            class="prompt-action-btn"
            @click="toolsExpanded = !toolsExpanded"
          >{{ toolsExpanded ? '折叠清单' : '展开全部' }}</button>
        </div>
        <div
          v-if="toolNames.length > 0"
          class="prompt-tools"
          :class="{ collapsed: !toolsExpanded && toolNames.length > TOOL_COLLAPSE_THRESHOLD }"
        >
          <!-- toolsJson 保序不去重：同一轮内多次调用同一工具会产生同名 chip，key 必须带 index -->
          <span v-for="(name, index) in toolNames" :key="`${name}-${index}`" class="prompt-tool-chip">{{ name }}</span>
        </div>
        <pre v-else-if="toolsRaw != null" class="prompt-pre">{{ toolsRaw }}</pre>
      </section>

      <section class="prompt-card prompt-system-card">
        <div class="prompt-section-head">
          <span class="prompt-section-label">系统提示词</span>
          <span v-if="systemPromptLength != null" class="prompt-badge">{{ systemPromptLength }}</span>
          <span v-if="truncated" class="prompt-truncated" :title="truncationHint">已截断</span>
          <div class="prompt-head-actions">
            <button
              v-if="call.systemPrompt != null"
              type="button"
              class="prompt-action-btn"
              :class="{ copied }"
              :title="copied ? '已复制到剪贴板' : '复制系统提示词'"
              @click="copyPrompt"
            >
              {{ copied ? '已复制' : '复制' }}
            </button>
            <button
              v-if="call.systemPrompt != null"
              type="button"
              class="prompt-wrap-btn"
              :class="{ active: wrap }"
              title="长行自动换行 / 按原样不换行"
              @click="wrap = !wrap"
            >{{ wrap ? '换行' : '原样' }}</button>
          </div>
        </div>
        <pre v-if="call.systemPrompt != null" class="prompt-pre" :class="{ nowrap: !wrap }">{{ call.systemPrompt }}</pre>
        <div v-else class="prompt-empty">未记录系统提示词（历史行 / 无 system 消息）</div>
      </section>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'
import type { TraceCallMeta } from '../../types/trace'

/**
 * 「请求构成」tab（技术方案 2026-10-25-run-trace-content-and-prompt §5.6）：
 * 工具抽屉与轮次抽屉共用——两处配对到的是同一行 llm_call，口径必须一致。
 * 系统提示词是模板文本，按原样 <pre> 展示不做 markdown 渲染（渲染会破坏模板结构
 * 的可读性）；工具清单解析成功显示 chips，解析失败按原样文本展示，不报错。
 */

const TOOL_COLLAPSE_THRESHOLD = 12

const props = defineProps<{
  call: TraceCallMeta
}>()

const wrap = ref(true)
const toolsExpanded = ref(false)
const copied = ref(false)
let copyTimer: number | null = null

const TRUNCATION_SUFFIX = /…\[已截断，原长 \d+ 字符\]$/

const toolsRaw = computed(() => props.call.toolsJson)
const truncated = computed(() => props.call.systemPrompt != null && TRUNCATION_SUFFIX.test(props.call.systemPrompt))
const truncationHint = computed(() => {
  const match = TRUNCATION_SUFFIX.exec(props.call.systemPrompt ?? '')
  return match != null ? `超过采集上限被截断（${match[0].slice(1)}）` : ''
})

const bothEmpty = computed(() => props.call.systemPrompt == null && props.call.toolsJson == null)

const systemPromptLength = computed(() => {
  if (props.call.systemPrompt == null) return null
  return `${props.call.systemPrompt.length.toLocaleString('zh-CN')} 字符`
})

const toolNames = computed<string[]>(() => {
  if (props.call.toolsJson == null) return []
  try {
    const parsed: unknown = JSON.parse(props.call.toolsJson)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((name): name is string => typeof name === 'string' && name !== '')
  } catch {
    return []
  }
})

/** 工具清单侧的说明：未记录（历史行）/ N 个；解析失败不写说明，原样文本自明。 */
const toolsNote = computed(() => {
  if (props.call.toolsJson == null) return '未记录（历史行 / 无工具）'
  return toolNames.value.length > 0 ? `${toolNames.value.length} 个` : ''
})

async function copyPrompt() {
  if (props.call.systemPrompt == null) return
  try {
    await navigator.clipboard?.writeText(props.call.systemPrompt)
    copied.value = true
    if (copyTimer != null) window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      copied.value = false
      copyTimer = null
    }, 1500)
  } catch {
    /* 无剪贴板权限时静默 */
  }
}

onUnmounted(() => {
  if (copyTimer != null) window.clearTimeout(copyTimer)
})
</script>

<style scoped>
.call-prompt {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.prompt-empty-box {
  color: var(--panel-muted);
  font-size: 12.5px;
  padding: 24px 12px;
  text-align: center;
  background: var(--panel-surface-subtle);
  border: 1px dashed var(--panel-line);
  border-radius: 8px;
}

.prompt-empty {
  color: var(--panel-muted);
  font-size: 12px;
  padding: 12px 14px;
}

.prompt-card {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  overflow: hidden;
}

.prompt-section-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--panel-line);
  background: var(--panel-surface);
}

.prompt-section-label {
  font-size: 12px;
  color: var(--panel-ink);
  font-weight: 600;
}

.prompt-badge {
  font-size: 11px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  background: var(--panel-bg);
  color: var(--panel-muted);
}

.prompt-truncated {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: var(--aw-radius-pill);
  color: var(--panel-amber);
  background: var(--panel-amber-soft);
  cursor: help;
}

.prompt-head-actions {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.prompt-action-btn,
.prompt-wrap-btn {
  font-size: 11px;
  font-family: var(--aw-font-text);
  height: 22px;
  padding: 0 8px;
  border-radius: 5px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface);
  color: var(--panel-ink-2);
  cursor: pointer;
  transition: color 0.14s, border-color 0.14s, background 0.14s;
}

.prompt-section-head > .prompt-action-btn {
  margin-left: auto;
}

.prompt-action-btn:hover,
.prompt-wrap-btn:hover {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.prompt-wrap-btn.active {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.prompt-action-btn.copied {
  color: var(--panel-green);
  border-color: var(--panel-green-soft);
  background: var(--panel-green-soft);
}

.prompt-tools {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  padding: 10px 12px;
}

.prompt-tools.collapsed {
  max-height: 98px;
  overflow-y: auto;
}

.prompt-tool-chip {
  font-size: 11px;
  font-family: var(--aw-font-mono);
  padding: 2px 7px;
  border-radius: 5px;
  border: 1px solid var(--panel-line);
  background: var(--panel-surface);
  color: var(--panel-ink-2);
  line-height: 1.45;
}

.prompt-pre {
  margin: 0;
  padding: 12px 14px;
  background: var(--aw-surface-code);
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.65;
  color: var(--aw-text-code);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 62vh;
  overflow: auto;
}

.prompt-pre.nowrap {
  white-space: pre;
  word-break: normal;
}
</style>
