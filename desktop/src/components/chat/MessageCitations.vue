<template>
  <!-- 引用来源区（回复引用溯源）：正文之后、文件变更之前；≥4 条默认折叠 -->
  <section v-if="citations.length > 0" ref="rootRef" class="message-citations" aria-label="引用来源">
    <div class="cite-header">
      <button
        type="button"
        class="cite-toggle"
        :class="{ expanded: isExpanded }"
        :aria-expanded="isExpanded"
        :title="isExpanded ? '收起引用来源' : '展开引用来源'"
        @click="toggleExpanded"
      >
        <span v-if="stackBadges.length > 0" class="cite-avatar-stack" aria-hidden="true">
          <span
            v-for="(badge, i) in stackBadges"
            :key="`${badge.host}-${i}`"
            class="cite-avatar"
            :class="`cite-tone-${badge.tone}`"
          >{{ badge.glyph }}</span>
        </span>
        <span class="cite-toggle-label">引用来源</span>
        <span class="cite-count">{{ citations.length }}</span>
        <span v-if="!isExpanded && domainPreviewText" class="cite-preview-domains">
          <span class="cite-preview-sep" aria-hidden="true">·</span>
          <span class="cite-preview-text">{{ domainPreviewText }}</span>
        </span>
        <svg
          class="cite-chevron"
          :class="{ expanded: isExpanded }"
          viewBox="0 0 16 16"
          width="12"
          height="12"
          fill="none"
          aria-hidden="true"
        >
          <path
            d="M4 6.25L8 10.25L12 6.25"
            stroke="currentColor"
            stroke-width="1.6"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </button>
    </div>

    <ol v-show="isExpanded" class="cite-list" :class="gridClass">
      <li
        v-for="(item, idx) in viewItems"
        :key="item.citation.n"
        class="cite-item"
        :class="{ 'cite-item-flash': flashingIndex === idx + 1 }"
        :data-cite-item="idx + 1"
        role="button"
        tabindex="0"
        :title="item.tooltip"
        @click="openCitation(item.citation)"
        @keydown.enter.prevent="openCitation(item.citation)"
        @keydown.space.prevent="openCitation(item.citation)"
        @mouseenter="emit('hover-citation', idx + 1)"
        @mouseleave="emit('hover-citation', null)"
        @focus="emit('hover-citation', idx + 1)"
        @blur="emit('hover-citation', null)"
      >
        <div class="cite-item-meta">
          <div class="cite-item-source">
            <span class="cite-index">{{ idx + 1 }}</span>
            <span
              class="cite-favicon"
              :class="`cite-tone-${item.badge.tone}`"
              aria-hidden="true"
            >{{ item.badge.glyph }}</span>
            <span v-if="item.badge.host" class="cite-domain">{{ item.badge.host }}</span>
          </div>
          <div class="cite-item-actions">
            <button
              type="button"
              class="cite-copy-btn"
              :class="{ copied: copiedKey === item.citation.n }"
              :title="copiedKey === item.citation.n ? '已复制链接' : '复制链接'"
              :aria-label="copiedKey === item.citation.n ? '已复制链接' : '复制链接'"
              @click.stop="copyCitationUrl(item.citation)"
              @keydown.enter.stop
              @keydown.space.stop
            >
              <svg v-if="copiedKey === item.citation.n" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
                <path d="M3.5 8.5L6.5 11.5L12.5 4.75" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
              </svg>
              <svg v-else viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
                <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1.35" />
                <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4V9A1.5 1.5 0 0 0 4 10.5H5.5" stroke="currentColor" stroke-width="1.35" />
              </svg>
            </button>
            <svg class="cite-ext-icon" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
              <path d="M6 3.5H12.5V10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
              <path d="M12.25 3.75L4 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
            </svg>
          </div>
        </div>
        <div class="cite-title">{{ item.title }}</div>
      </li>
    </ol>

    <!-- 正文上标悬浮预览卡：Teleport 到 body 避免被滚动/裁剪容器截断 -->
    <Teleport to="body">
      <div
        v-if="hoverCard"
        class="cite-hover-card"
        :class="{ 'is-below': hoverCard.placement === 'below' }"
        :style="{ top: `${hoverCard.top}px`, left: `${hoverCard.left}px` }"
        role="tooltip"
        @mouseenter="cancelHideHover"
        @mouseleave="scheduleHideHover"
        @click="openHoverCard"
      >
        <div class="cite-hover-meta">
          <div class="cite-item-source">
            <span class="cite-index cite-hover-index">{{ hoverCard.displayIndex }}</span>
            <span
              class="cite-favicon"
              :class="`cite-tone-${hoverCard.item.badge.tone}`"
              aria-hidden="true"
            >{{ hoverCard.item.badge.glyph }}</span>
            <span v-if="hoverCard.item.badge.host" class="cite-domain">{{ hoverCard.item.badge.host }}</span>
          </div>
          <button
            type="button"
            class="cite-hover-copy-btn"
            :class="{ copied: copiedKey === hoverCard.item.citation.n }"
            :title="copiedKey === hoverCard.item.citation.n ? '已复制链接' : '复制链接'"
            :aria-label="copiedKey === hoverCard.item.citation.n ? '已复制链接' : '复制链接'"
            @click.stop="copyCitationUrl(hoverCard.item.citation)"
          >
            <svg v-if="copiedKey === hoverCard.item.citation.n" viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
              <path d="M3.5 8.5L6.5 11.5L12.5 4.75" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <svg v-else viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
              <rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1.35" />
              <path d="M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4V9A1.5 1.5 0 0 0 4 10.5H5.5" stroke="currentColor" stroke-width="1.35" />
            </svg>
          </button>
        </div>
        <div class="cite-hover-title">{{ hoverCard.item.title }}</div>
        <div class="cite-hover-footer">
          <span class="cite-hover-url">{{ hoverCard.item.compactUrl }}</span>
          <span class="cite-hover-open">
            打开
            <svg viewBox="0 0 16 16" width="11" height="11" fill="none" aria-hidden="true">
              <path d="M6 3.5H12.5V10" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" stroke-linejoin="round" />
              <path d="M12.25 3.75L4 12" stroke="currentColor" stroke-width="1.55" stroke-linecap="round" />
            </svg>
          </span>
        </div>
      </div>
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { Citation } from '../../types/chat'
import { openExternalUrl } from '../../utils/capacitor'
import { copyText } from '../../utils/clipboard'
import {
  citationCompactUrl,
  citationDisplayTitle,
  citationDomainPreview,
  citationSiteBadge,
  citationTooltip,
  citationUniqueBadges,
  type CitationSiteBadge,
} from '../../utils/citationDisplay'

const props = defineProps<{
  citations: Citation[]
}>()

const emit = defineEmits<{
  /** 鼠标悬停/键盘聚焦某条来源卡片时通知父组件联动高亮正文上标 */
  (e: 'hover-citation', displayIndex: number | null): void
}>()

interface CitationViewItem {
  citation: Citation
  title: string
  badge: CitationSiteBadge
  tooltip: string
  compactUrl: string
}

interface HoverCardState {
  displayIndex: number
  item: CitationViewItem
  top: number
  left: number
  placement: 'above' | 'below'
}

const rootRef = ref<HTMLElement | null>(null)

/** ≥4 条默认折叠；null = 未手动操作，跟随自动态（metadata 异步到达也能正确） */
const autoExpanded = computed(() => props.citations.length < 4)
const manualExpanded = ref<boolean | null>(null)
const isExpanded = computed(() => manualExpanded.value ?? autoExpanded.value)

function toggleExpanded(): void {
  manualExpanded.value = !isExpanded.value
}

const stackBadges = computed(() => citationUniqueBadges(props.citations, 3))

const domainPreviewText = computed(() => {
  const { hosts, extraCount } = citationDomainPreview(props.citations, 2)
  if (hosts.length === 0) return ''
  const base = hosts.join('、')
  return extraCount > 0 ? `${base} +${extraCount}` : base
})

const gridClass = computed(() => {
  if (props.citations.length === 1) return 'is-single'
  if (props.citations.length === 2) return 'is-pair'
  return 'is-grid'
})

const viewItems = computed<CitationViewItem[]>(() =>
  props.citations.map((citation) => ({
    citation,
    title: citationDisplayTitle(citation),
    badge: citationSiteBadge(citation.url),
    tooltip: citationTooltip(citation),
    compactUrl: citationCompactUrl(citation.url),
  })),
)

/** 外跳系统浏览器：安卓 Capacitor 壳的 WebView 不支持多窗口，裸 window.open 点击无响应 */
function openCitation(c: Citation): void {
  void openExternalUrl(c.url)
}

const copiedKey = ref<number | null>(null)
let copyTimer: ReturnType<typeof setTimeout> | null = null

async function copyCitationUrl(c: Citation): Promise<void> {
  const ok = await copyText(c.url)
  if (!ok) return
  copiedKey.value = c.n
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => {
    if (copiedKey.value === c.n) copiedKey.value = null
  }, 1800)
}

const flashingIndex = ref<number | null>(null)
let flashTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 响应正文上标点击：先关闭悬浮预览；若来源区当前折叠则先自动展开，待 DOM 可见后再滚动定位并脉冲高亮。
 */
async function focusCitation(displayIndex: number): Promise<void> {
  hideHoverPreview()
  if (!Number.isInteger(displayIndex) || displayIndex < 1 || displayIndex > props.citations.length) return
  if (!isExpanded.value) {
    manualExpanded.value = true
    await nextTick()
  }
  const item = rootRef.value?.querySelector(`[data-cite-item="${displayIndex}"]`) as HTMLElement | null
  if (!item) return
  if (typeof item.scrollIntoView === 'function') {
    item.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }
  if (flashTimer) clearTimeout(flashTimer)
  // 连续点击同一上标时先清空再下一帧重挂，保证脉冲动画能重新播放；首次点击无需多余等待
  if (flashingIndex.value === displayIndex) {
    flashingIndex.value = null
    await nextTick()
  }
  flashingIndex.value = displayIndex
  flashTimer = setTimeout(() => {
    if (flashingIndex.value === displayIndex) flashingIndex.value = null
  }, 1800)
}

// ─── 正文上标悬浮预览卡 ───
const HOVER_CARD_WIDTH = 312
const HOVER_CARD_ESTIMATED_HEIGHT = 126
const VIEWPORT_MARGIN = 12
const SHOW_DELAY_MS = 120
const HIDE_DELAY_MS = 160

const hoverCard = ref<HoverCardState | null>(null)
let hoverShowTimer: ReturnType<typeof setTimeout> | null = null
let hoverHideTimer: ReturnType<typeof setTimeout> | null = null

function clearHoverTimers(): void {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
}

function computeHoverPosition(anchor: HTMLElement): { top: number; left: number; placement: 'above' | 'below' } {
  const rect = anchor.getBoundingClientRect()
  const vw = window.innerWidth || 1280
  const vh = window.innerHeight || 800
  const cardWidth = Math.min(HOVER_CARD_WIDTH, vw - VIEWPORT_MARGIN * 2)
  const centerX = rect.left + rect.width / 2
  const left = Math.max(VIEWPORT_MARGIN, Math.min(centerX - cardWidth / 2, vw - cardWidth - VIEWPORT_MARGIN))
  // 优先放上标上方，顶部空间不足时翻到下方
  const spaceAbove = rect.top - VIEWPORT_MARGIN
  const spaceBelow = vh - rect.bottom - VIEWPORT_MARGIN
  if (spaceAbove >= HOVER_CARD_ESTIMATED_HEIGHT || spaceAbove >= spaceBelow) {
    return { top: Math.max(VIEWPORT_MARGIN, rect.top - 8), left, placement: 'above' }
  }
  return { top: Math.min(vh - VIEWPORT_MARGIN, rect.bottom + 8), left, placement: 'below' }
}

function handleSupMouseOver(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const sup = target?.closest('.cite-ref') as HTMLElement | null
  if (!sup) return
  const raw = sup.getAttribute('data-cite')
  const displayIndex = raw ? Number(raw) : NaN
  const item = Number.isInteger(displayIndex) ? viewItems.value[displayIndex - 1] : undefined
  if (!item) return

  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
  // 已经在显示同一条上标时只需刷新位置，不重复延迟
  if (hoverCard.value?.displayIndex === displayIndex) {
    const pos = computeHoverPosition(sup)
    hoverCard.value = { ...hoverCard.value, ...pos }
    return
  }
  if (hoverShowTimer) clearTimeout(hoverShowTimer)
  hoverShowTimer = setTimeout(() => {
    hoverShowTimer = null
    if (!sup.isConnected) return
    const pos = computeHoverPosition(sup)
    hoverCard.value = { displayIndex, item, ...pos }
  }, SHOW_DELAY_MS)
}

function handleSupMouseOut(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const sup = target?.closest('.cite-ref') as HTMLElement | null
  if (!sup) return
  const related = event.relatedTarget as HTMLElement | null
  if (related && (sup.contains(related) || related.closest('.cite-hover-card'))) return
  scheduleHideHover()
}

function cancelHideHover(): void {
  if (hoverHideTimer) {
    clearTimeout(hoverHideTimer)
    hoverHideTimer = null
  }
}

function scheduleHideHover(): void {
  if (hoverShowTimer) {
    clearTimeout(hoverShowTimer)
    hoverShowTimer = null
  }
  if (hoverHideTimer) clearTimeout(hoverHideTimer)
  hoverHideTimer = setTimeout(() => {
    hoverHideTimer = null
    hoverCard.value = null
  }, HIDE_DELAY_MS)
}

function hideHoverPreview(): void {
  clearHoverTimers()
  hoverCard.value = null
}

function openHoverCard(): void {
  if (!hoverCard.value) return
  const c = hoverCard.value.item.citation
  hideHoverPreview()
  openCitation(c)
}

function onWindowScroll(): void {
  hideHoverPreview()
}

function onWindowKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') hideHoverPreview()
}

// citations 变化（如复用组件切换消息）时清理旧悬浮预览，避免残留错位
watch(() => props.citations, () => {
  hideHoverPreview()
})

// 仅在浮层真正展开期间挂载全局关闭监听，对长会话零常驻开销
watch(
  () => hoverCard.value != null,
  (visible) => {
    if (visible) {
      window.addEventListener('scroll', onWindowScroll, true)
      window.addEventListener('keydown', onWindowKeydown)
    } else {
      window.removeEventListener('scroll', onWindowScroll, true)
      window.removeEventListener('keydown', onWindowKeydown)
    }
  },
)

onBeforeUnmount(() => {
  if (copyTimer) clearTimeout(copyTimer)
  if (flashTimer) clearTimeout(flashTimer)
  clearHoverTimers()
  window.removeEventListener('scroll', onWindowScroll, true)
  window.removeEventListener('keydown', onWindowKeydown)
})

defineExpose({
  focusCitation,
  handleSupMouseOver,
  handleSupMouseOut,
  hideHoverPreview,
})
</script>

<style scoped>
.message-citations {
  margin-top: 14px;
  padding-top: 10px;
  border-top: 1px solid var(--aw-divider-soft);
}

.cite-header {
  display: flex;
  align-items: center;
  min-width: 0;
}

.cite-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  min-height: 28px;
  padding: 4px 10px 4px 6px;
  border: 1px solid var(--panel-line);
  border-radius: var(--aw-radius-pill);
  background: var(--panel-surface-subtle);
  color: var(--aw-ink-muted-80);
  font-size: var(--aw-text-fine);
  line-height: 1.4;
  cursor: pointer;
  user-select: none;
  transition: background 0.16s ease, border-color 0.16s ease, color 0.16s ease, box-shadow 0.16s ease;
}

.cite-toggle:hover {
  background: var(--panel-hover);
  border-color: var(--panel-line-strong);
  color: var(--aw-ink);
}

.cite-toggle:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
  border-color: var(--aw-primary);
}

.cite-avatar-stack {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  padding-right: 1px;
}

.cite-avatar {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 9px;
  font-weight: 700;
  line-height: 1;
  box-shadow: 0 0 0 1.5px var(--panel-surface);
  font-family: var(--aw-font-display);
}

.cite-avatar + .cite-avatar {
  margin-left: -4px;
}

.cite-toggle-label {
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

.cite-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 17px;
  padding: 0 5px;
  border-radius: var(--aw-radius-pill);
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-size: 11px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  flex-shrink: 0;
}

.cite-preview-domains {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  color: var(--aw-ink-muted-48);
  font-size: 11.5px;
}

.cite-preview-sep {
  flex-shrink: 0;
  opacity: 0.7;
}

.cite-preview-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cite-chevron {
  flex-shrink: 0;
  color: var(--aw-ink-muted-48);
  transition: transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), color 0.16s ease;
}

.cite-chevron.expanded {
  transform: rotate(180deg);
}

.cite-toggle:hover .cite-chevron {
  color: var(--aw-ink);
}

/* 卡片网格：按条数自适应（1 条单列舒展、2 条并排等高、3+ 条自动多列） */
.cite-list {
  margin: 10px 0 0 0;
  padding: 0;
  list-style: none;
  display: grid;
  gap: 8px;
}

.cite-list.is-single {
  grid-template-columns: minmax(0, 440px);
}

.cite-list.is-pair {
  grid-template-columns: repeat(2, minmax(0, 1fr));
}

.cite-list.is-grid {
  grid-template-columns: repeat(auto-fill, minmax(224px, 1fr));
}

.cite-item {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--panel-line);
  border-radius: var(--aw-radius-md);
  background: var(--panel-surface);
  box-shadow: var(--aw-shadow-card);
  cursor: pointer;
  min-width: 0;
  transition:
    border-color 0.16s ease,
    background 0.16s ease,
    box-shadow 0.16s ease,
    transform 0.16s cubic-bezier(0.22, 1, 0.36, 1);
}

.cite-item:hover {
  border-color: color-mix(in srgb, var(--aw-primary) 42%, var(--panel-line));
  background: color-mix(in srgb, var(--aw-primary) 4%, var(--panel-surface));
  box-shadow: 0 3px 10px rgba(0, 0, 0, 0.05);
  transform: translateY(-1px);
}

.cite-item:active {
  transform: translateY(0);
}

.cite-item:focus-visible {
  outline: none;
  border-color: var(--aw-primary);
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.cite-item-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.cite-item-source {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.cite-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 18px;
  height: 18px;
  padding: 0 4px;
  border-radius: 5px;
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-family: var(--aw-font-mono);
  font-size: 10.5px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  flex-shrink: 0;
  transition: background 0.16s ease, color 0.16s ease;
}

.cite-item:hover .cite-index,
.cite-item:focus-visible .cite-index {
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.cite-favicon {
  width: 16px;
  height: 16px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 9px;
  font-weight: 700;
  line-height: 1;
  flex-shrink: 0;
  font-family: var(--aw-font-display);
}

.cite-domain {
  font-size: 11.5px;
  line-height: 1.3;
  color: var(--aw-ink-muted-48);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  transition: color 0.16s ease;
}

.cite-item:hover .cite-domain {
  color: var(--aw-ink-muted-64);
}

.cite-item-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.cite-copy-btn {
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted-48);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease;
}

.cite-item:hover .cite-copy-btn,
.cite-item:focus-within .cite-copy-btn,
.cite-copy-btn.copied {
  opacity: 1;
}

.cite-copy-btn:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.cite-copy-btn:focus-visible {
  outline: none;
  opacity: 1;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.cite-copy-btn.copied {
  color: var(--aw-success);
}

.cite-ext-icon {
  color: var(--aw-ink-muted-40);
  flex-shrink: 0;
  transition: color 0.16s ease, transform 0.16s cubic-bezier(0.22, 1, 0.36, 1);
}

.cite-item:hover .cite-ext-icon {
  color: var(--aw-primary);
  transform: translate(1.5px, -1.5px);
}

.cite-title {
  font-size: 12.5px;
  font-weight: 500;
  line-height: 1.48;
  color: var(--aw-ink-muted-80);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
  transition: color 0.16s ease;
}

.cite-item:hover .cite-title {
  color: var(--aw-ink);
}

/* ─── 正文上标悬浮预览卡 ─── */
.cite-hover-card {
  position: fixed;
  z-index: var(--aw-z-overlay, 3000);
  width: min(312px, calc(100vw - 24px));
  padding: 10px 12px;
  border: 1px solid var(--panel-line-strong);
  border-radius: var(--aw-radius-md);
  background: var(--panel-surface);
  box-shadow: var(--aw-shadow-menu);
  cursor: pointer;
  transform: translateY(-100%);
  display: flex;
  flex-direction: column;
  gap: 7px;
  animation: cite-hover-enter-above 0.14s cubic-bezier(0.22, 1, 0.36, 1);
}

.cite-hover-card.is-below {
  transform: translateY(0);
  animation: cite-hover-enter-below 0.14s cubic-bezier(0.22, 1, 0.36, 1);
}

@keyframes cite-hover-enter-above {
  from { opacity: 0; transform: translateY(calc(-100% + 4px)); }
  to { opacity: 1; transform: translateY(-100%); }
}

@keyframes cite-hover-enter-below {
  from { opacity: 0; transform: translateY(-4px); }
  to { opacity: 1; transform: translateY(0); }
}

.cite-hover-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.cite-hover-index {
  background: var(--aw-primary);
  color: var(--aw-on-primary);
}

.cite-hover-copy-btn {
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted-48);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}

.cite-hover-copy-btn:hover {
  background: var(--panel-hover-strong);
  color: var(--aw-ink);
}

.cite-hover-copy-btn.copied {
  color: var(--aw-success);
}

.cite-hover-title {
  font-size: 13px;
  font-weight: 500;
  line-height: 1.48;
  color: var(--aw-ink);
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  word-break: break-word;
}

.cite-hover-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding-top: 6px;
  border-top: 1px solid var(--aw-divider-soft);
  font-size: 11px;
  line-height: 1.3;
}

.cite-hover-url {
  color: var(--aw-ink-muted-48);
  font-family: var(--aw-font-mono);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}

.cite-hover-open {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: var(--aw-primary);
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
}

/* 6 组柔和低饱和站点徽标色调（亮色） */
.cite-tone-0 { background: rgba(37, 99, 235, 0.12); color: #1d4ed8; }
.cite-tone-1 { background: rgba(13, 148, 136, 0.13); color: #0f766e; }
.cite-tone-2 { background: rgba(124, 58, 237, 0.12); color: #6d28d9; }
.cite-tone-3 { background: rgba(217, 119, 6, 0.13); color: #b45309; }
.cite-tone-4 { background: rgba(225, 29, 72, 0.11); color: #be123c; }
.cite-tone-5 { background: rgba(22, 163, 74, 0.12); color: #15803d; }

/* 暗色模式下徽标提亮一档、卡片阴影加深 */
:global(html[data-theme='dark']) .cite-tone-0 { background: rgba(96, 165, 250, 0.2); color: #93c5fd; }
:global(html[data-theme='dark']) .cite-tone-1 { background: rgba(45, 212, 191, 0.2); color: #5eead4; }
:global(html[data-theme='dark']) .cite-tone-2 { background: rgba(167, 139, 250, 0.22); color: #c4b5fd; }
:global(html[data-theme='dark']) .cite-tone-3 { background: rgba(251, 191, 36, 0.2); color: #fcd34d; }
:global(html[data-theme='dark']) .cite-tone-4 { background: rgba(251, 113, 133, 0.2); color: #fda4af; }
:global(html[data-theme='dark']) .cite-tone-5 { background: rgba(74, 222, 128, 0.2); color: #86efac; }

:global(html[data-theme='dark']) .cite-item:hover {
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.32);
}

/* 正文上标点击跳转后的主色光晕脉冲 */
.cite-item-flash {
  animation: cite-card-pulse 1.8s cubic-bezier(0.22, 1, 0.36, 1);
}

@keyframes cite-card-pulse {
  0% {
    border-color: var(--aw-primary);
    background: color-mix(in srgb, var(--aw-primary) 12%, var(--panel-surface));
    box-shadow: 0 0 0 3px var(--aw-primary-ring);
  }
  35% {
    border-color: var(--aw-primary);
    background: color-mix(in srgb, var(--aw-primary) 10%, var(--panel-surface));
    box-shadow: 0 0 0 3px var(--aw-primary-ring);
  }
  100% {
    border-color: var(--panel-line);
    background: var(--panel-surface);
    box-shadow: var(--aw-shadow-card);
  }
}

/* 窄屏单列排布 */
@media (max-width: 560px) {
  .cite-list.is-pair,
  .cite-list.is-grid,
  .cite-list.is-single {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* 触屏设备：复制按钮常显并适当扩大命中区 */
@media (pointer: coarse) {
  .cite-copy-btn {
    opacity: 1;
    width: 28px;
    height: 28px;
  }

  .cite-toggle {
    min-height: 32px;
  }
}
</style>
