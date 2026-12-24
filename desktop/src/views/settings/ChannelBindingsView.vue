<template>
  <div class="channel-binding-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">渠道绑定</h1>
        <p class="page-desc">
          把 Mao 账号绑到外部机器人渠道，绑定后即可在对应渠道里与 Agent 对话。三个渠道互不影响，可分别绑定或解绑。
        </p>
      </div>
    </header>

    <!-- pill tab 切换器 -->
    <div class="scope-tabs" role="tablist" aria-label="渠道选择">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        role="tab"
        :aria-selected="activeTab === tab.key"
        class="scope-tab"
        :class="{ 'is-active': activeTab === tab.key }"
        @click="activeTab = tab.key"
      >
        {{ tab.label }}
      </button>
    </div>

    <!-- 面板内容 -->
    <div class="tab-content">
      <WeixinBotPanel v-if="activeTab === 'weixin'" />
      <FeishuBotPanel v-else-if="activeTab === 'feishu'" />
      <DingtalkBotPanel v-else />
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useRoute } from 'vue-router'
import WeixinBotPanel from '../../components/channel-binding/WeixinBotPanel.vue'
import FeishuBotPanel from '../../components/channel-binding/FeishuBotPanel.vue'
import DingtalkBotPanel from '../../components/channel-binding/DingtalkBotPanel.vue'
import { CHANNEL_BINDING_TABS, resolveInitialChannelBindingTab, type ChannelBindingTabKey } from '../../components/channel-binding/tabs'

const route = useRoute()

const tabs = CHANNEL_BINDING_TABS
const activeTab = ref<ChannelBindingTabKey>(resolveInitialChannelBindingTab(route.query))
</script>

<style scoped>
.channel-binding-page {
  max-width: 720px;
}

/* ── 页头 ── */
.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 20px;
  margin-bottom: 20px;
}

.header-copy {
  min-width: 0;
  flex: 1;
}

.page-title {
  font-size: 20px;
  font-weight: 600;
  color: var(--aw-ink);
  margin: 0 0 6px;
  line-height: 1.3;
}

.page-desc {
  font-size: 13px;
  color: var(--aw-ink-muted);
  margin: 0;
  line-height: 1.6;
  max-width: 580px;
}

/* ── Pill tab 切换器 ── */
.scope-tabs {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  background: var(--panel-hover);
  border-radius: var(--aw-radius-pill);
  margin-bottom: 20px;
}

.scope-tab {
  display: inline-flex;
  align-items: center;
  height: 26px;
  padding: 0 13px;
  border: none;
  border-radius: var(--aw-radius-pill);
  background: transparent;
  color: var(--aw-ink-muted);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--aw-motion-fast) var(--aw-ease-standard),
    color var(--aw-motion-fast) var(--aw-ease-standard),
    box-shadow var(--aw-motion-fast) var(--aw-ease-standard);
}

.scope-tab:hover:not(.is-active) {
  color: var(--aw-ink);
  background: var(--panel-hover-strong);
}

.scope-tab.is-active {
  background: var(--aw-surface);
  color: var(--aw-ink);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.1);
}

/* 暗色下 --aw-surface 与轨道 --panel-hover 几乎同色，选中 pill 抬不起来 */
[data-theme="dark"] .scope-tabs {
  background: var(--panel-bg);
  box-shadow: inset 0 0 0 1px var(--aw-divider-soft);
}

[data-theme="dark"] .scope-tab.is-active {
  background: var(--aw-surface-hover);
  box-shadow: var(--aw-shadow-card);
}

.tab-content {
  /* 面板各自负责最大宽度，容器不额外限制 */
}
</style>
