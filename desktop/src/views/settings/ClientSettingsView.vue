<template>
  <div class="client-settings-page">
    <div class="page-header">
      <h1 class="page-title">客户端</h1>
      <p class="page-desc">当前桌面客户端的连接服务器与本机行为设置。</p>
    </div>

    <!-- 服务器区块 -->
    <section class="settings-section">
      <h2 class="section-title">服务器</h2>
      <ServerSettingsView embedded />
    </section>

    <!-- 桌面区块（仅 Electron） -->
    <section v-if="isElectron" class="settings-section">
      <h2 class="section-title">桌面偏好</h2>
      <DesktopSettingsView embedded />
    </section>
  </div>
</template>

<script setup lang="ts">
import { isElectronClient } from '../../utils/platform'
import ServerSettingsView from './ServerSettingsView.vue'
import DesktopSettingsView from './DesktopSettingsView.vue'

const isElectron = isElectronClient()
</script>

<style scoped>
.client-settings-page {
  max-width: 640px;
}

.page-header {
  margin-bottom: 24px;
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

.settings-section {
  margin-bottom: 32px;
}

.section-title {
  margin: 0 0 16px;
  color: var(--aw-ink);
  font-size: 15px;
  font-weight: 600;
}
</style>
