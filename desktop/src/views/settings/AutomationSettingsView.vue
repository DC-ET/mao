<template>
  <div class="automation-page">
    <div class="page-header">
      <h1 class="page-title">自动化</h1>
      <p class="page-desc">按 Cron 计划或外部信号变化自动触发 Agent 会话。</p>
    </div>

    <div class="tab-bar">
      <button
        class="tab-btn"
        :class="{ active: activeTab === 'scheduled' }"
        aria-label="切换到定时任务"
        @click="switchTab('scheduled')"
      >
        定时任务
      </button>
      <button
        class="tab-btn"
        :class="{ active: activeTab === 'signal' }"
        aria-label="切换到信号哨兵"
        @click="switchTab('signal')"
      >
        信号哨兵
      </button>
    </div>

    <div class="tab-content">
      <!-- 两个子页保留各自的页头（标题 + 说明 + 新建按钮）：tab 切换即页面主体切换 -->
      <ScheduledTaskPanel v-show="activeTab === 'scheduled'" />
      <SignalWatchersView v-show="activeTab === 'signal'" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import ScheduledTaskPanel from '../../components/ScheduledTaskPanel.vue'
import SignalWatchersView from './SignalWatchersView.vue'

type AutomationTab = 'scheduled' | 'signal'

const route = useRoute()
const router = useRouter()

const activeTab = ref<AutomationTab>(route.query.tab === 'signal' ? 'signal' : 'scheduled')

// 旧路径 redirect 与站内通知链接都带 ?tab=signal/scheduled：进入或变化时同步子页
watch(
  () => route.query.tab,
  (tab) => {
    activeTab.value = tab === 'signal' ? 'signal' : 'scheduled'
  },
)

function switchTab(tab: AutomationTab) {
  activeTab.value = tab
  // 同步地址栏：可刷新保持、可分享直达；重复导航由 vue-router 自行去重
  void router.replace({ query: tab === 'scheduled' ? {} : { tab } })
}
</script>

<style scoped>
.automation-page {
  max-width: 900px;
}

.page-header {
  margin-bottom: 20px;
}

.page-title {
  margin: 0 0 8px;
  color: var(--aw-ink);
  font-size: 20px;
  font-weight: 600;
}

.page-desc {
  margin: 0;
  color: var(--aw-ink-muted);
  font-size: 13px;
  line-height: 1.5;
}

.tab-bar {
  display: flex;
  gap: 4px;
  margin-bottom: 20px;
  border-bottom: 1px solid var(--aw-divider-soft);
}

.tab-btn {
  padding: 8px 16px;
  font-size: 13px;
  font-weight: 500;
  color: var(--aw-ink-muted);
  background: none;
  border: none;
  border-bottom: 2px solid transparent;
  margin-bottom: -1px;
  cursor: pointer;
  transition: color 0.15s, border-color 0.15s;
}

.tab-btn:hover {
  color: var(--aw-ink);
}

.tab-btn.active {
  color: var(--aw-primary);
  border-bottom-color: var(--aw-primary);
}
</style>
