import { createRouter, createWebHistory, createWebHashHistory } from 'vue-router'
import type { RouteRecordRaw } from 'vue-router'
import { useAuthStore } from '../stores/auth'
import { getToken } from '../utils/auth-storage'
import { readRedirectQuery } from '../utils/login-redirect'

const routes: RouteRecordRaw[] = [
  {
    path: '/welcome',
    name: 'Welcome',
    component: () => import('../views/welcome/WelcomeView.vue'),
    meta: { public: true }
  },
  {
    path: '/docs/:slug?',
    name: 'Docs',
    component: () => import('../views/docs/DocsView.vue'),
    meta: { public: true }
  },
  {
    path: '/share/public/:token',
    name: 'PublicShare',
    component: () => import('../views/share/ShareView.vue'),
    meta: { public: true }
  },
  {
    path: '/share/:token',
    name: 'Share',
    component: () => import('../views/share/ShareView.vue')
  },
  {
    path: '/login',
    name: 'Login',
    component: () => import('../views/auth/LoginView.vue'),
    meta: { public: true }
  },
  {
    // 浏览器直播画中画窗口（方案 2026-11-20 v2 D4）：独立 frameless BrowserWindow 加载，
    // 不带 Layout。与主窗同源同 partition，auth store 直接可用，guard 正常校验登录态。
    path: '/pip',
    name: 'PipBrowserLive',
    component: () => import('../views/PipBrowserLiveView.vue')
  },
  {
    path: '/auth/ecp/feishu-callback',
    name: 'EcpFeishuCallback',
    component: () => import('../views/auth/EcpFeishuCallbackView.vue'),
    meta: { public: true }
  },
  {
    path: '/',
    name: 'Layout',
    component: () => import('../components/common/Layout.vue'),
    children: [
      {
        path: '',
        name: 'Home',
        component: () => import('../views/task/TaskView.vue')
      },
      {
        path: 'dingtalk/bind/:state',
        name: 'DingtalkBind',
        component: () => import('../views/settings/DingtalkBindRedirect.vue')
      },
      {
        path: 'feishu/bind/:state',
        name: 'FeishuBindConfirm',
        component: () => import('../views/auth/ChannelBindConfirmView.vue'),
        // 通道标识：通用确认页按 meta.channel 调对应域的预览/complete 接口
        meta: { channel: 'feishu' }
      },
      {
        path: 'dingtalk/bind-pwd/:state',
        name: 'DingtalkBindPwdConfirm',
        component: () => import('../views/auth/ChannelBindConfirmView.vue'),
        meta: { channel: 'dingtalk' }
      },
      {
        path: 'tasks/:sessionId',
        name: 'Task',
        component: () => import('../views/task/TaskView.vue')
      },
      {
        path: 'settings',
        component: () => import('../views/settings/SettingsView.vue'),
        children: [
          {
            path: '',
            redirect: '/settings/profile'
          },
          {
            path: 'profile',
            name: 'Profile',
            component: () => import('../views/settings/ProfileView.vue')
          },
          {
            path: 'devices',
            name: 'Devices',
            component: () => import('../views/settings/DevicesView.vue')
          },
          {
            // 服务器 + 桌面合并为「客户端」页；旧路径 redirect 保持外链/书签可达
            path: 'client',
            name: 'ClientSettings',
            component: () => import('../views/settings/ClientSettingsView.vue')
          },
          {
            path: 'server',
            redirect: '/settings/client'
          },
          {
            path: 'desktop',
            redirect: '/settings/client'
          },
          {
            // Git 凭证 + 环境变量合并为「凭据」页；旧路径 redirect
            path: 'credentials',
            name: 'CredentialsSettings',
            component: () => import('../views/settings/CredentialsSettingsView.vue')
          },
          {
            path: 'git-credentials',
            redirect: '/settings/credentials'
          },
          {
            path: 'env-variables',
            redirect: '/settings/credentials'
          },
          {
            path: 'notifications',
            name: 'NotificationSettings',
            component: () => import('../views/settings/NotificationSettingsView.vue')
          },
          {
            path: 'model-preferences',
            name: 'ModelPreferences',
            component: () => import('../views/settings/ModelPreferencesView.vue')
          },
          {
            path: 'memory',
            name: 'Memory',
            component: () => import('../views/settings/MemoryView.vue')
          },
          {
            path: 'approval-rules',
            name: 'ApprovalRules',
            component: () => import('../views/settings/ApprovalRulesView.vue')
          },
          {
            path: 'channel-bindings',
            name: 'ChannelBindings',
            component: () => import('../views/settings/ChannelBindingsView.vue')
          },
          {
            path: 'mcp-servers',
            name: 'McpServers',
            component: () => import('../views/settings/McpServersView.vue')
          },
          {
            path: 'skills',
            name: 'Skills',
            component: () => import('../views/settings/SkillsView.vue')
          },
          {
            path: 'commands',
            name: 'Commands',
            component: () => import('../views/settings/CommandsView.vue')
          },
          {
            path: 'open-api',
            name: 'OpenApi',
            component: () => import('../views/settings/OpenApiView.vue')
          },
          {
            // 定时任务 + 信号哨兵合并为「自动化」页；旧路径 redirect
            path: 'automation',
            name: 'AutomationSettings',
            component: () => import('../views/settings/AutomationSettingsView.vue')
          },
          {
            path: 'signal-watchers',
            redirect: () => ({ path: '/settings/automation', query: { tab: 'signal' } })
          },
          {
            // 浏览器回放跨会话入口（技术方案 2026-11-27 §6.1）：命名跟随设置子路由惯例
            // （路径段 PascalCase、无 Settings 前缀），与既有路由名无冲突
            path: 'browser-replays',
            name: 'BrowserReplays',
            component: () => import('../views/settings/BrowserReplaysView.vue')
          },
          {
            path: 'scheduled-tasks',
            redirect: () => ({ path: '/settings/automation', query: { tab: 'scheduled' } })
          }
        ]
      }
    ]
  },
  {
    // 未知路径兜底（2026-12-01 白屏反馈）：聊天消息里的相对链接、外部落错地址等
    // 都会整页导航到不存在的路径，Nginx SPA 回退仍返回 index.html；没有这条兜底时
    // <router-view> 无匹配路由可渲染，页面全白。redirect 在确认导航前替换到首页，
    // 不渲染空路由、不留历史项（回退不会弹回坏 URL）；name 供聊天气泡判定
    // “这是不是站内已知路由”（router.resolve 不会展开 redirect，matched 仍是本条）。
    path: '/:pathMatch(.*)*',
    name: 'NotFound',
    redirect: () => ({ path: '/', query: {}, hash: '', replace: true })
  }
]

function isCapacitorLocalBundle(): boolean {
  try {
    const capacitor = (window as any).Capacitor
    if (capacitor?.isNativePlatform?.()) {
      const host = window.location.hostname || ''
      return /^(localhost|127\.0\.0\.1)$/i.test(host)
    }
  } catch {
    // ignore
  }
  // Capacitor 注入前的兜底：旧版内嵌包以 localhost 加载
  const host = window.location.hostname || ''
  return /Android/i.test(navigator.userAgent || '') && /^(localhost|127\.0\.0\.1)$/i.test(host)
}

function createAppHistory() {
  // Electron 打包后从本地 dist 加载（file://），需使用 hash 路由
  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    return createWebHashHistory()
  }
  // 旧版安卓内嵌包（--base=./ + localhost）：History 刷新会使 ./assets 404
  if (typeof window !== 'undefined' && isCapacitorLocalBundle()) {
    return createWebHashHistory()
  }
  return createWebHistory()
}

const router = createRouter({
  history: createAppHistory(),
  routes
})

// Navigation guard — 未登录只能进公开页（/login），已登录访问 /login 时回跳目标页
router.beforeEach(async (to, _from, next) => {
  const token = getToken()
  const isPublic = to.meta.public === true

  if (!token) {
    if (isPublic) return next()
    return next({
      name: 'Login',
      query: to.fullPath && to.fullPath !== '/' ? { redirect: to.fullPath } : undefined,
      replace: true
    })
  }

  if (to.name === 'Login') {
    return next({ path: readRedirectQuery(to.query), replace: true })
  }

  const authStore = useAuthStore()
  if (!authStore.user) {
    try {
      await authStore.fetchUserInfo()
    } catch {
      // 401 由 API 拦截器处理（refresh → 失败强制下线）；其它错误不阻断导航，避免弱网被踢出
    }
  }
  next()
})

export default router
