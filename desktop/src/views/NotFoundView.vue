<template>
  <div class="not-found-page">
    <div class="not-found-card">
      <p class="not-found-title">页面不存在</p>
      <p class="not-found-desc">即将返回工作台</p>
      <button type="button" class="not-found-btn" @click="goHome">立即返回</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onMounted } from 'vue'
import { useRouter } from 'vue-router'

const router = useRouter()

function goHome(): void {
  void router.replace('/')
}

onMounted(goHome)
</script>

<style scoped>
.not-found-page {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100vh;
  background: var(--aw-bg);
}

.not-found-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 32px;
}

.not-found-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  color: var(--aw-ink);
}

.not-found-desc {
  margin: 0;
  font-size: 13px;
  color: var(--aw-ink-muted-48);
}

.not-found-btn {
  margin-top: 8px;
  padding: 6px 18px;
  border: 1px solid var(--aw-hairline);
  border-radius: 999px;
  background: transparent;
  color: var(--aw-primary);
  font-size: 13px;
  cursor: pointer;
}

.not-found-btn:hover {
  background: var(--aw-primary-soft);
}
</style>