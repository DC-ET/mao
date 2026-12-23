<script setup lang="ts">
import { Odometer } from '@element-plus/icons-vue'
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { isMobileDevice } from '../../composables/usePanelLayout'
import UsageDrawer from './UsageDrawer.vue'
import type { UsageTab } from './UsageDrawer.vue'
import { isPositiveSessionId } from './session-id'

const drawerVisible = ref(false)
/**
 * 跨组件打开请求：{ tab, nonce, sessionId? }。nonce 自增——连续两次派发同一个 Tab
 * （如重复打开预算深链）watch 浅比较也能触发（C8）。
 */
const openRequest = ref<{ tab: UsageTab; nonce: number; sessionId?: number } | null>(null)
let openNonce = 0

const route = useRoute()
const router = useRouter()

interface OpenUsageDrawerDetail {
  tab?: UsageTab
  sessionId?: number
}

/**
 * 跨组件入口：dispatch window 事件 'open_usage_drawer' 打开用量抽屉。
 * detail.tab 可选：不带 detail 的存量派发只开抽屉不改 Tab，行为逐字节不变。
 * detail.sessionId 可选（正整数）：隐含打开明细 Tab 并只筛该会话，优先于 detail.tab。
 */
function handleOpenUsageDrawer(e: Event) {
  drawerVisible.value = true
  const detail = (e as CustomEvent<OpenUsageDrawerDetail>).detail
  if (isPositiveSessionId(detail?.sessionId)) {
    openRequest.value = { tab: 'detail', nonce: ++openNonce, sessionId: detail.sessionId }
    return
  }
  const tab = detail?.tab
  if (tab) openRequest.value = { tab, nonce: ++openNonce }
}

/** 预算提醒无会话时的深链：/?usage=budget 打开抽屉预算 Tab，随后清掉 query 避免刷新反复弹开。 */
function consumeUsageQuery() {
  if (route.query.usage !== 'budget') return
  drawerVisible.value = true
  openRequest.value = { tab: 'budget', nonce: ++openNonce }
  const nextQuery = { ...route.query }
  delete nextQuery.usage
  void router.replace({ query: nextQuery })
}

onMounted(() => {
  window.addEventListener('open_usage_drawer', handleOpenUsageDrawer)
  consumeUsageQuery()
})
onUnmounted(() => window.removeEventListener('open_usage_drawer', handleOpenUsageDrawer))
watch(() => route.query.usage, consumeUsageQuery)
</script>

<template>
  <el-tooltip content="我的用量" :show-after="100" placement="bottom" :disabled="isMobileDevice()">
    <div
      class="usage-bell"
      role="button"
      aria-label="我的用量"
      @click="drawerVisible = true"
    >
      <el-icon :size="16"><Odometer /></el-icon>
    </div>
  </el-tooltip>
  <UsageDrawer v-model="drawerVisible" :open-request="openRequest" />
</template>

<style scoped>
/* 与顶栏 .theme-toggle 同一套度量：28px 点击区（触屏下全局扩到 44px），图标 16px 垂直居中 */
.usage-bell {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--aw-radius-xs);
  color: var(--aw-nav-text-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: color 0.15s, background 0.15s;
}

.usage-bell:hover {
  background: rgba(0, 0, 0, 0.06);
  color: var(--aw-nav-text);
}

[data-theme="dark"] .usage-bell:hover {
  background: rgba(255, 255, 255, 0.08);
}
</style>
