<template>
  <div class="credentials-page">
    <div class="page-header">
      <h1 class="page-title">凭据</h1>
      <p class="page-desc">管理 Git 仓库凭证与注入 Agent Shell 的环境变量，均加密存储。</p>
    </div>

    <section class="settings-section">
      <h2 class="section-title">Git 凭证</h2>
      <GitCredentialsView embedded />
    </section>

    <section class="settings-section">
      <h2 class="section-title">环境变量</h2>
      <EnvVariablesView embedded />
    </section>
  </div>
</template>

<script setup lang="ts">
import GitCredentialsView from './GitCredentialsView.vue'
import EnvVariablesView from './EnvVariablesView.vue'
</script>

<style scoped>
.credentials-page {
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
