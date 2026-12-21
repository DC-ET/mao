<template>
  <div class="todo-checklist">
    <div v-if="!todos || todos.length === 0" class="todo-empty">
      暂无任务清单
    </div>
    <template v-else>
      <div v-if="!hideProgressBar" class="todo-progress-bar" aria-hidden="true">
        <div class="todo-progress-fill" :style="{ width: progressPercent + '%' }"></div>
      </div>
      <div
        ref="listEl"
        class="todo-list"
        :class="{
          'has-more-above': hasMoreAbove,
          'has-more-below': hasMoreBelow,
        }"
        @scroll.passive="updateOverflowHint"
      >
        <div
          v-for="item in todos"
          :key="item.id"
          class="todo-item"
          :class="`status-${item.status}`"
        >
          <span class="todo-icon" aria-hidden="true">
            <el-icon v-if="item.status === 'completed'" :size="12" class="icon-done"><Select /></el-icon>
            <span v-else-if="item.status === 'in_progress'" class="icon-active"></span>
            <span v-else class="icon-pending"></span>
          </span>
          <span class="todo-content" :title="item.content">{{ item.content }}</span>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { Select } from '@element-plus/icons-vue'
import type { TodoItem } from '../../types/chat'
import { focusScrollDelta } from '../../utils/todoScroll'

const props = defineProps<{
  todos?: TodoItem[]
  hideProgressBar?: boolean
}>()

const listEl = ref<HTMLElement | null>(null)
const hasMoreAbove = ref(false)
const hasMoreBelow = ref(false)

const completedCount = computed(() =>
  props.todos?.filter(t => t.status === 'completed').length ?? 0,
)

const progressPercent = computed(() =>
  props.todos?.length ? Math.round((completedCount.value / props.todos.length) * 100) : 0,
)

/**
 * 焦点项：进行中优先（历史脏数据可能残留多条，取最后一条即最新推进的），
 * 否则最后一条已完成，都没有则取第一项。
 */
const focusIndex = computed(() => {
  const list = props.todos ?? []
  let focus = -1
  for (let i = 0; i < list.length; i++) {
    if (list[i].status === 'in_progress') focus = i
  }
  if (focus >= 0) return focus
  for (let i = 0; i < list.length; i++) {
    if (list[i].status === 'completed') focus = i
  }
  return focus >= 0 ? focus : 0
})

/**
 * 让焦点项落在列表可视区内。列表超出 5 项后内部滚动，不跟随的话
 * 当前推进的项会滑出视野；已在可视区内则不动，避免用户回看时被拽回来。
 */
function revealFocus() {
  const el = listEl.value
  const item = el?.querySelectorAll<HTMLElement>('.todo-item')[focusIndex.value]
  if (el && item) {
    const listRect = el.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    if (itemRect.top < listRect.top || itemRect.bottom > listRect.bottom) {
      el.scrollTop += focusScrollDelta({
        listTop: listRect.top,
        listHeight: el.clientHeight,
        itemTop: itemRect.top,
        itemHeight: itemRect.height,
      })
    }
  }
  updateOverflowHint()
}

/**
 * 滚动条隐藏后不再占侧栏宽度，改用顶部/底部双向渐隐表达「上方/下方还有」；
 * 滚到顶或滚到底时对应边缘渐隐自动消失，避免顶部文字被生硬腰斩。
 */
function updateOverflowHint() {
  const el = listEl.value
  if (!el) {
    hasMoreAbove.value = false
    hasMoreBelow.value = false
    return
  }
  hasMoreAbove.value = el.scrollTop > 2
  hasMoreBelow.value = el.scrollHeight - el.scrollTop - el.clientHeight > 2
}

watch(focusIndex, () => nextTick(revealFocus))
watch(() => props.todos, () => nextTick(updateOverflowHint))

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  void nextTick(revealFocus)
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => updateOverflowHint())
    if (listEl.value) resizeObserver.observe(listEl.value)
  }
})

onUnmounted(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

watch(listEl, (next, prev) => {
  if (!resizeObserver) return
  if (prev) resizeObserver.unobserve(prev)
  if (next) resizeObserver.observe(next)
  void nextTick(updateOverflowHint)
})

/**
 * 「任务」页签用 v-show 隐藏时布局尺寸为 0，自动跟随无从计算；
 * 切回页签后由 TaskInspector 调用该入口重算滚动位置与渐隐。
 */
defineExpose({ revealFocus })
</script>

<style scoped>
.todo-checklist {
  display: flex;
  flex-direction: column;
}

.todo-empty {
  font-size: var(--panel-text-sub);
  color: var(--panel-muted);
  padding: 6px 0;
}

.todo-progress-bar {
  height: 3px;
  margin-bottom: 8px;
  background: var(--panel-line);
  border-radius: var(--aw-radius-pill);
  overflow: hidden;
}

.todo-progress-fill {
  height: 100%;
  background: var(--panel-green);
  border-radius: var(--aw-radius-pill);
  transition: width 0.3s ease;
}

.todo-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-inline: -6px;
  /* 最多约 5 项：超出后列表内部滚动，避免任务多时把右栏整体顶长；
     到顶/到底后自然衔接父级侧栏滚动 */
  max-height: 176px;
  overflow-y: auto;
  /* 侧栏本来就窄，滚动条不再占位：自定义 ::-webkit-scrollbar 会把 Android 的
     overlay 滚动条变成常驻占位条，直接吃掉任务名的可用宽度 */
  scrollbar-width: none;
}

.todo-list::-webkit-scrollbar {
  display: none;
}

/* 双向渐隐遮罩：上方或下方仍有内容时柔和渐隐，滚到边缘自动消失 */
.todo-list.has-more-above {
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 18px);
  mask-image: linear-gradient(to bottom, transparent, #000 18px);
}

.todo-list.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 18px), transparent);
  mask-image: linear-gradient(to bottom, #000 calc(100% - 18px), transparent);
}

.todo-list.has-more-above.has-more-below {
  -webkit-mask-image: linear-gradient(to bottom, transparent, #000 18px, #000 calc(100% - 18px), transparent);
  mask-image: linear-gradient(to bottom, transparent, #000 18px, #000 calc(100% - 18px), transparent);
}

.todo-item {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: var(--panel-text-sub);
  line-height: 1.48;
  color: var(--panel-ink-2);
  letter-spacing: var(--aw-tracking);
  padding: 4.5px 8px 4.5px 9px;
  border-radius: var(--panel-item-radius);
  transition: background-color var(--aw-motion-fast) ease;
}

.todo-item:hover {
  background: var(--panel-hover);
}

.todo-icon {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  margin-top: 2px;
}

.icon-done {
  color: var(--panel-green);
  opacity: 0.78;
}

.icon-active {
  width: 6.5px;
  height: 6.5px;
  border-radius: 50%;
  background: var(--panel-primary);
  animation: pulse 1.5s infinite ease-in-out;
}

.icon-pending {
  width: 10.5px;
  height: 10.5px;
  border: 1.4px solid var(--panel-line-strong);
  border-radius: 50%;
  display: inline-block;
}

.todo-content {
  min-width: 0;
  flex: 1;
  /* 任务名完整展示，多行折行而不是截断；长英文标识符也不会撑破侧栏 */
  overflow-wrap: anywhere;
}

/* 进行中：淡主色底 + 左侧内嵌圆角细竖条，聚焦但不生硬 */
.status-in_progress {
  background: var(--panel-selected);
}

.status-in_progress::before {
  content: '';
  position: absolute;
  left: 0;
  top: 5px;
  bottom: 5px;
  width: 2.5px;
  border-radius: 2px;
  background: var(--panel-primary);
}

.status-in_progress .todo-content {
  color: var(--panel-ink);
  font-weight: 500;
}

/* 已完成：去删除线，靠轻灰文字 + 柔化绿勾区分层级 */
.status-completed .todo-content {
  color: var(--panel-muted);
}

.status-pending .todo-content {
  color: var(--panel-ink-2);
}

@keyframes pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(0.86); }
}

@media (prefers-reduced-motion: reduce) {
  .icon-active {
    animation: none;
  }
}
</style>
