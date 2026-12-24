<template>
  <div class="commands-page">
    <header class="page-header">
      <div class="header-copy">
        <h1 class="page-title">我的指令</h1>
        <p class="page-desc">
          个人指令可在对话输入框用 / 触发。系统指令由平台提供，只能查看和复制内容。
        </p>
      </div>
    </header>
    <CommandManager />
  </div>
</template>

<script setup lang="ts">
import CommandManager from '../../components/command/CommandManager.vue'
</script>

<style scoped>
.commands-page {
  max-width: 820px;
  padding-bottom: 32px;
}

.page-header {
  margin-bottom: 20px;
}

.header-copy {
  min-width: 0;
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
</style>
