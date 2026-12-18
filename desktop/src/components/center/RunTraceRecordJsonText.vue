<template>
  <div class="json-text">
    <div v-if="raw == null || raw === ''" class="json-empty">{{ emptyText }}</div>
    <div v-else class="json-card">
      <div class="json-toolbar">
        <div class="json-mode-group" role="group" aria-label="展示格式">
          <button
            type="button"
            class="json-mode-btn"
            :class="{ active: pretty && isJson }"
            :disabled="!isJson"
            :title="isJson ? '格式化展示' : '不是合法 JSON，只能按原样展示'"
            @click="pretty = true"
          >格式化</button>
          <button
            type="button"
            class="json-mode-btn"
            :class="{ active: !pretty || !isJson }"
            title="按服务端存储的原文展示"
            @click="pretty = false"
          >原样</button>
        </div>
        <span class="json-meta">
          <template v-if="!isJson">非 JSON 文本 · </template>{{ lengthLabel }}
        </span>
        <button
          type="button"
          class="json-copy-btn"
          :class="{ copied }"
          :title="copied ? '已复制到剪贴板' : '复制当前内容'"
          @click="copyContent"
        >
          <svg v-if="copied" class="json-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
          <svg v-else class="json-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect x="5.5" y="5.5" width="7.5" height="8" rx="1.5" stroke="currentColor" stroke-width="1.4" />
            <path d="M3.5 10.5H3a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1v.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
          </svg>
          <span>{{ copied ? '已复制' : '复制' }}</span>
        </button>
      </div>
      <pre class="json-pre">{{ display }}</pre>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref } from 'vue'

/**
 * 参数 / 结果原文展示（技术方案 2026-10-22-run-trace-deep-dive §5.6）。
 * 不引 JSON 树库：抽屉是排障视图，原样文本最利于复制比对；树形折叠在深嵌套大对象上
 * 反而更难定位。非法 JSON 按原样展示，不报错、不显示「解析失败」红字——多模态
 * 结果（图片分片数组）与纯文本结果都要能看。
 */

const props = defineProps<{
  raw: string | null
  emptyText: string
}>()

const pretty = ref(true)
const copied = ref(false)
let copyTimer: number | null = null

const isJson = computed(() => {
  if (props.raw == null || props.raw.trim() === '') return false
  try {
    JSON.parse(props.raw)
    return true
  } catch {
    return false
  }
})

const display = computed(() => {
  if (props.raw == null) return ''
  if (!pretty.value || !isJson.value) return props.raw
  try {
    return JSON.stringify(JSON.parse(props.raw), null, 2)
  } catch {
    return props.raw
  }
})

const lengthLabel = computed(() => {
  const len = props.raw?.length ?? 0
  return `${len.toLocaleString('zh-CN')} 字符`
})

async function copyContent() {
  if (!display.value) return
  try {
    await navigator.clipboard?.writeText(display.value)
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
.json-text {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.json-empty {
  color: var(--panel-muted);
  font-size: 12.5px;
  padding: 24px 12px;
  text-align: center;
  background: var(--panel-surface-subtle);
  border: 1px dashed var(--panel-line);
  border-radius: 8px;
}

.json-card {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--aw-surface-code);
  overflow: hidden;
  min-height: 0;
}

.json-toolbar {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--panel-surface-subtle);
  border-bottom: 1px solid var(--panel-line);
}

.json-mode-group {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  border-radius: 6px;
  background: var(--panel-bg);
  border: 1px solid var(--panel-line);
  gap: 2px;
}

.json-mode-btn {
  font-size: 11px;
  font-family: var(--aw-font-text);
  height: 20px;
  padding: 0 8px;
  border-radius: 4px;
  border: none;
  background: transparent;
  color: var(--panel-muted);
  cursor: pointer;
  transition: color 0.14s, background 0.14s, box-shadow 0.14s;
}

.json-mode-btn:hover:not(:disabled):not(.active) {
  color: var(--panel-ink);
}

.json-mode-btn.active:not(:disabled) {
  color: var(--panel-ink);
  background: var(--panel-surface);
  font-weight: 500;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}

.json-mode-btn:disabled {
  opacity: 0.45;
  cursor: default;
}

.json-meta {
  font-size: 11px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  color: var(--panel-muted-light);
}

.json-copy-btn {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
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

.json-copy-btn:hover {
  color: var(--aw-primary);
  border-color: var(--aw-primary-line);
  background: var(--aw-primary-soft);
}

.json-copy-btn.copied {
  color: var(--panel-green);
  border-color: var(--panel-green-soft);
  background: var(--panel-green-soft);
}

.json-icon {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
}

.json-pre {
  margin: 0;
  padding: 12px 14px;
  background: transparent;
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.62;
  color: var(--aw-text-code);
  white-space: pre-wrap;
  word-break: break-word;
  overflow: auto;
  max-height: 68vh;
}
</style>
