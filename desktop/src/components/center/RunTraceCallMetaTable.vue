<template>
  <div class="call-meta">
    <!-- 错误信息置顶高亮，排障时第一眼就能看见 -->
    <div v-if="call.errorMessage != null" class="meta-error-box" role="alert">
      <div class="meta-error-title">调用错误</div>
      <div class="meta-error-body">{{ call.errorMessage }}</div>
    </div>

    <!-- 核心性能指标卡片 -->
    <section class="meta-section">
      <div class="meta-section-title">性能与耗时</div>
      <div class="meta-kpi-grid">
        <div v-for="item in perfCards" :key="item.label" class="meta-kpi-card">
          <span class="meta-kpi-label">{{ item.label }}</span>
          <span class="meta-kpi-value" :class="{ muted: item.value === '—' }">{{ item.value }}</span>
        </div>
      </div>
    </section>

    <!-- Token 与成本构成 -->
    <section class="meta-section">
      <div class="meta-section-head">
        <span class="meta-section-title">Token 与成本</span>
        <span v-if="cacheHitRate != null" class="meta-cache-badge" title="缓存读 tokens ÷ 输入 tokens">
          缓存命中 {{ cacheHitRate }}%
        </span>
      </div>
      <div v-if="tokenBar != null" class="token-bar-wrap">
        <div class="token-bar" :title="tokenBar.title">
          <span v-if="tokenBar.cachedPct > 0" class="token-seg seg-cached" :style="{ width: `${tokenBar.cachedPct}%` }" />
          <span v-if="tokenBar.promptPct > 0" class="token-seg seg-prompt" :style="{ width: `${tokenBar.promptPct}%` }" />
          <span v-if="tokenBar.completionPct > 0" class="token-seg seg-completion" :style="{ width: `${tokenBar.completionPct}%` }" />
        </div>
        <div class="token-bar-legend">
          <span class="legend-dot-item"><i class="t-dot dot-cached" />缓存读</span>
          <span class="legend-dot-item"><i class="t-dot dot-prompt" />未缓存输入</span>
          <span class="legend-dot-item"><i class="t-dot dot-completion" />输出</span>
        </div>
      </div>
      <dl class="meta-kv-grid">
        <div v-for="row in tokenRows" :key="row.label" class="meta-kv">
          <dt class="meta-key">{{ row.label }}</dt>
          <dd class="meta-val" :class="{ muted: row.value === '—' }">{{ row.value }}</dd>
        </div>
      </dl>
    </section>

    <!-- 请求配置与元信息 -->
    <section class="meta-section">
      <div class="meta-section-title">调用元信息</div>
      <dl class="meta-list">
        <div v-for="row in infoRows" :key="row.label" class="meta-row">
          <dt class="meta-row-key">{{ row.label }}</dt>
          <dd class="meta-row-val" :class="{ muted: row.value === '—' }">{{ row.value }}</dd>
        </div>
      </dl>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { formatSize } from '../../utils/file-manager'
import { llmCallSceneLabel, llmCallProtocolLabel } from '../../utils/llmCallLabels'
import { decodingMs, formatThroughput } from '../../utils/trace-display'
import type { TraceCallMeta } from '../../types/trace'

/**
 * 调用元信息表格（技术方案 2026-10-22-run-trace-deep-dive §5.6）：
 * llm_call 全字段 + 派生三行（解码耗时 / 吞吐量 / 请求编号）。
 * 派生量与轮次行读同一组纯函数，避免「两处各算一遍」对不上。
 */

const props = defineProps<{
  call: TraceCallMeta
}>()

const perfCards = computed(() => {
  const c = props.call
  const decode = decodingMs({ durationMs: c.durationMs, firstTokenMs: c.firstTokenMs })
  const speed = formatThroughput({ durationMs: c.durationMs, firstTokenMs: c.firstTokenMs, completionTokens: c.completionTokens })
  return [
    { label: '总耗时', value: formatMs(c.durationMs) },
    { label: '首字耗时', value: c.firstTokenMs == null ? '—' : formatMs(c.firstTokenMs) },
    { label: '解码耗时', value: decode == null ? '—' : formatMs(decode) },
    { label: '吞吐量', value: speed },
  ]
})

const cacheHitRate = computed(() => {
  const c = props.call
  if (c.promptTokens <= 0 || c.cachedTokens <= 0) return null
  return Math.min(100, Math.round((c.cachedTokens / c.promptTokens) * 100))
})

const tokenBar = computed(() => {
  const c = props.call
  const total = c.promptTokens + c.completionTokens
  if (total <= 0) return null
  const cached = Math.min(c.cachedTokens, c.promptTokens)
  const uncachedPrompt = Math.max(0, c.promptTokens - cached)
  return {
    cachedPct: (cached / total) * 100,
    promptPct: (uncachedPrompt / total) * 100,
    completionPct: (c.completionTokens / total) * 100,
    title: `缓存读 ${formatTokens(cached)} / 未缓存输入 ${formatTokens(uncachedPrompt)} / 输出 ${formatTokens(c.completionTokens)}`,
  }
})

const tokenRows = computed(() => {
  const c = props.call
  return [
    { label: '输入 tokens', value: formatTokens(c.promptTokens) },
    { label: '输出 tokens', value: formatTokens(c.completionTokens) },
    { label: '缓存读 tokens', value: formatTokens(c.cachedTokens) },
    { label: '缓存写 tokens', value: formatTokens(c.cacheCreationTokens) },
    { label: '请求体大小', value: c.requestBytes == null ? '—' : formatSize(c.requestBytes) },
    { label: '估算成本', value: c.costMicros == null ? '—' : `${formatCost(c.costMicros)} 元` },
  ]
})

const infoRows = computed(() => {
  const c = props.call
  return [
    { label: '请求编号', value: c.llmCallId == null ? '—' : `#${c.llmCallId}` },
    { label: '模型', value: c.modelName ?? '—' },
    { label: '提供方', value: c.provider ?? '—' },
    { label: '接口协议', value: llmCallProtocolLabel(c.protocol) },
    { label: '传输模式', value: c.stream == null ? '—' : (c.stream ? '流式' : '非流式') },
    { label: '推理强度', value: c.effort ?? '—' },
    { label: '调用场景', value: c.scene == null ? '—' : llmCallSceneLabel(c.scene) },
    { label: '重试次数', value: String(c.retryCount) },
    { label: '调用时刻', value: c.createdAt ?? '—' },
  ]
})

function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.round((ms % 60_000) / 1000)
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function formatTokens(tokens: number): string {
  return tokens.toLocaleString('zh-CN')
}

function formatCost(costMicros: number): string {
  return (costMicros / 1_000_000).toLocaleString('zh-CN', { maximumFractionDigits: 3 })
}
</script>

<style scoped>
.call-meta {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.meta-error-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--panel-red-soft);
  border: 1px solid rgba(220, 38, 38, 0.22);
}

.meta-error-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--panel-red);
  margin-bottom: 4px;
}

.meta-error-body {
  font-family: var(--aw-font-mono);
  font-size: 12px;
  line-height: 1.5;
  color: var(--panel-red);
  word-break: break-word;
}

.meta-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.meta-section-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.meta-section-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--panel-muted);
  letter-spacing: 0.02em;
}

.meta-cache-badge {
  font-size: 11px;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  padding: 1px 7px;
  border-radius: var(--aw-radius-pill);
  color: var(--panel-green);
  background: var(--panel-green-soft);
}

.meta-kpi-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.meta-kpi-card {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  border: 1px solid var(--panel-line);
}

.meta-kpi-label {
  font-size: 11px;
  color: var(--panel-muted);
}

.meta-kpi-value {
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 14px;
  font-weight: 600;
  color: var(--panel-ink);
}

.meta-kpi-value.muted,
.meta-val.muted,
.meta-row-val.muted {
  color: var(--panel-muted-light);
  font-weight: 400;
}

.token-bar-wrap {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.token-bar {
  display: flex;
  height: 7px;
  border-radius: var(--aw-radius-pill);
  overflow: hidden;
  background: var(--panel-bg);
  gap: 1px;
}

.token-seg {
  height: 100%;
  min-width: 2px;
}

.seg-cached {
  background: var(--panel-green);
}

.seg-prompt {
  background: var(--aw-primary);
}

.seg-completion {
  background: var(--panel-violet);
}

.token-bar-legend {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 11px;
  color: var(--panel-muted);
}

.legend-dot-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.t-dot {
  width: 7px;
  height: 7px;
  border-radius: 2px;
  display: inline-block;
}

.dot-cached {
  background: var(--panel-green);
}

.dot-prompt {
  background: var(--aw-primary);
}

.dot-completion {
  background: var(--panel-violet);
}

.meta-kv-grid {
  margin: 0;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.meta-kv {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--panel-surface-subtle);
  border: 1px solid var(--panel-line);
}

.meta-key {
  font-size: 11px;
  color: var(--panel-muted);
}

.meta-val {
  margin: 0;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--panel-ink);
}

.meta-list {
  margin: 0;
  border: 1px solid var(--panel-line);
  border-radius: 8px;
  background: var(--panel-surface-subtle);
  overflow: hidden;
}

.meta-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 12px;
  border-bottom: 1px solid var(--panel-line);
}

.meta-row:last-child {
  border-bottom: none;
}

.meta-row-key {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--panel-muted);
}

.meta-row-val {
  margin: 0;
  min-width: 0;
  text-align: right;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  color: var(--panel-ink);
  word-break: break-all;
}
</style>
