<template>
  <div class="callback-page">
    <div v-if="showReturnCard" class="return-card">
      <p class="return-title">登录成功</p>
      <p class="return-hint">授权已完成，请返回 Mao App</p>
      <a class="return-btn" :href="APP_RETURN_DEEP_LINK">返回 Mao App</a>
      <p class="return-fallback">
        按钮无效（旧版 App）时，请手动切换回 Mao App；
        <a class="return-link" href="#" @click.prevent="continueInBrowser">在浏览器中继续</a>
      </p>
    </div>
    <p v-else>{{ statusText }}</p>
  </div>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { api } from '../../api'
import { useAuthStore } from '../../stores/auth'
import { readRedirectQuery, safeRedirect } from '../../utils/login-redirect'
import { APP_RETURN_DEEP_LINK, isAndroidBrowser } from '../../utils/app-return'

const route = useRoute()
const router = useRouter()
const authStore = useAuthStore()
const statusText = ref('正在完成飞书登录…')
/** 安卓系统浏览器登录成功后停在这张卡片：App 内轮询已完成登录，等用户点 deep link 回 App */
const showReturnCard = ref(false)
let pendingTarget = '/'

onMounted(() => {
  document.title = '飞书登录 · Mao'
  void completeLogin()
})

async function completeLogin() {
  const state = String(route.query.state ?? '')
  const code = String(route.query.code ?? '')
  if (!state || !code) {
    statusText.value = '缺少授权参数'
    ElMessage.error('飞书回调参数不完整')
    await router.replace('/login')
    return
  }
  try {
    const { data } = await api.post('/auth/ecp/feishu/callback', { state, code })
    await authStore.applyLogin(data)
    statusText.value = '登录成功，正在返回…'
    const target = safeRedirect(readRedirectQuery(route.query))
    // 从登录页弹出的授权窗口：关掉自己，原页面轮询到结果后进入。
    // 安卓系统浏览器的标签页关不掉自己（非 JS 打开）：停在「返回 App」卡片，
    // deep link 把 App 拉回前台；关不掉且非安卓再在本页跳转。
    window.close()
    window.setTimeout(() => {
      if (window.closed) return
      if (isAndroidBrowser()) {
        pendingTarget = target
        showReturnCard.value = true
        return
      }
      void router.replace(target)
    }, 400)
  } catch (error: any) {
    statusText.value = '登录失败'
    // 业务失败（HTTP 200 + code≠0）拦截器已弹过同一条并标记 toastShown，再弹就是两条
    if (!error?.toastShown) {
      ElMessage.error(error?.response?.data?.message || error?.message || '飞书登录失败')
    }
    await router.replace('/login')
  }
}

function continueInBrowser() {
  showReturnCard.value = false
  statusText.value = '登录成功'
  void router.replace(pendingTarget)
}
</script>

<style scoped>
.callback-page {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--el-text-color-regular);
}

.return-card {
  max-width: 320px;
  padding: 0 24px;
  text-align: center;
}

.return-title {
  margin: 0 0 8px;
  font-size: 20px;
  font-weight: 600;
}

.return-hint {
  margin: 0 0 20px;
  color: var(--el-text-color-secondary);
}

.return-btn {
  display: block;
  padding: 12px 0;
  border-radius: 8px;
  background: var(--el-color-primary);
  color: #fff;
  text-decoration: none;
  font-size: 15px;
}

.return-btn:active {
  opacity: 0.85;
}

.return-fallback {
  margin: 16px 0 0;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}

.return-link {
  color: var(--el-color-primary);
}
</style>
