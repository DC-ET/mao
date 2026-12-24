<template>
  <router-view />
</template>

<script setup lang="ts">
import { onMounted, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { dismissSplash, dismissSplashAfterPaint } from './utils/splash'
import { useAppStatusIndicators } from './composables/useParallelStatus'
import { useBrowserLiveStore } from './stores/browserLive'
import { openBrowserLiveTabFor } from './composables/useCenterTabs'
import { isElectronClient } from './utils/platform'

const router = useRouter()
const route = useRoute()
// 多会话并行可见性（批次 29 提案 5）：浏览器标题态 + Electron 等待审批任务栏闪烁
useAppStatusIndicators()

// 浏览器直播（方案 2026-11-20 v2 D10）：两条 renderer（主窗 / 画中画窗）都经 App 挂载，
// 在此幂等绑定主进程枢纽的 IPC 一路。
const browserLiveStore = useBrowserLiveStore()
browserLiveStore.bindMainProcess()
if (isElectronClient()) {
  ;window.electronAPI?.browserLive?.onExpand?.((payload: { sessionId: number | null }) => {
    // 画中画双击放大：目标会话 = 该场直播所属会话（主进程 hub 的最近活跃直播）。
    // 关键顺序：先按显式会话把 Tab 建进模块级 Tab 表，再路由（审计 2026-11-28 问题 29 的
    // 另一半：此前靠 router.push 后派发 CustomEvent，而 TaskView 未挂载时无人接、
    // 会话激活态又要等 loadSession 的异步 GET 才切——Tab 会落到旧会话）。
    const target = payload?.sessionId
    if (target == null) return
    void (async () => {
      const { resolveNavigateSessionTarget } = await import('./utils/navigateToSession')
      const resolved = await resolveNavigateSessionTarget(target)
      const rootId = resolved?.rootSessionId ?? String(target)
      openBrowserLiveTabFor(rootId, target)
      if (route.path !== `/tasks/${rootId}`) void router.push(`/tasks/${rootId}`)
    })()
  })
}

onMounted(async () => {
  // 兜底：异常情况下最多 10 秒后强制移除 Splash
  window.setTimeout(() => dismissSplash(), 10_000)

  // 路由与懒加载页面就绪后即可移除 Splash，不必等待首屏 API
  await router.isReady()
  await nextTick()
  dismissSplashAfterPaint()
})
</script>

<style>
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
}

#app {
  height: 100%;
}
</style>
