<template>
  <div class="share-page">
    <div v-if="notFound" class="share-missing">链接不存在或已撤销</div>
    <div v-else-if="loadError" class="share-missing share-error">
      <p>加载失败，请稍后重试</p>
      <button type="button" class="share-retry" @click="retryInitial">重试</button>
    </div>
    <div v-else-if="!payload" class="share-missing">加载中…</div>
    <template v-else>
      <header class="share-bar">
        <h1>{{ payload.session.title || '未命名会话' }}</h1>
        <p>{{ payload.session.agentName || 'Agent' }} · 来自 {{ payload.session.ownerName }} 的只读分享</p>
      </header>
      <main class="share-main">
        <button v-if="hasMore" type="button" class="share-more" :disabled="loadingMore" @click="loadMore">
          {{ loadingMore ? '加载中…' : '加载更早的消息' }}
        </button>
        <ChatRoundList
          :messages="messages"
          :sending="false"
          session-id=""
          :readonly-links="true"
          :dislike-enabled="false"
          :fork-enabled="false"
          :hide-thinking="true"
          :hide-subagent-process="true"
          :show-file-change-panel="false"
          :show-user-copy="false"
        />
        <section class="share-files">
          <h2>文件变更</h2>
          <p v-if="fileChanges.length === 0" class="share-empty">无文件变更</p>
          <ul v-else>
            <li v-for="change in fileChanges" :key="change.path">
              <span class="share-path">{{ change.path }}</span>
              <span>{{ changeTypeLabel(change.type) }}</span>
              <span>+{{ change.linesAdded }} -{{ change.linesDeleted }}</span>
            </li>
          </ul>
        </section>
      </main>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { useRoute } from 'vue-router'
import { ElMessage } from 'element-plus'
import ChatRoundList from '../../components/chat/ChatRoundList.vue'
import { mapMessagesWithFileChanges } from '../../utils/chatMessage'
import { mergeFileChangesByPath } from '../../utils/mergeFileChanges'
import { apiBaseUrl } from '../../utils/sessionShare'
import { getToken } from '../../utils/auth-storage'
import type { ChatMessage } from '../../types/chat'

interface SharePayload {
  session: {
    id: number
    title?: string | null
    agentName?: string | null
    ownerName: string
    createdAt?: string | null
    sessionType?: string | null
  }
  share: { createdAt?: string | null; viewCount: number }
  messages: Array<Record<string, unknown>>
  hasMore: boolean
  nextBeforeMessageId: number | null
}

const SHARE_NOT_FOUND = 3041

const route = useRoute()
const notFound = ref(false)
const loadError = ref(false)
const payload = ref<SharePayload | null>(null)
const messages = ref<ChatMessage[]>([])
const hasMore = ref(false)
const nextBefore = ref<number | null>(null)
const loadingMore = ref(false)

const isPublic = computed(() => route.name === 'PublicShare')
const token = computed(() => String(route.params.token || ''))

const fileChanges = computed(() => mergeFileChangesByPath(
  messages.value.flatMap(message => message.fileChanges ?? [])
))

onMounted(() => {
  void load(null, false)
})

function retryInitial() {
  loadError.value = false
  notFound.value = false
  void load(null, false)
}

function changeTypeLabel(type: string): string {
  switch ((type || '').toUpperCase()) {
    case 'CREATED': return '新建'
    case 'MODIFIED': return '修改'
    case 'DELETED': return '删除'
    case 'RENAMED': return '重命名'
    case 'COPIED': return '复制'
    default: return type || '变更'
  }
}

function appendFailed() {
  ElMessage.error('加载更早的消息失败，请重试')
}

async function load(beforeMessageId: number | null, append: boolean) {
  const params = new URLSearchParams({ roundLimit: '5' })
  if (beforeMessageId != null) params.set('beforeMessageId', String(beforeMessageId))
  const path = isPublic.value
    ? `/share/public/${token.value}?${params}`
    : `/share/${token.value}?${params}`
  const headers: Record<string, string> = {}
  if (!isPublic.value) {
    const access = getToken()
    if (access) headers.Authorization = `Bearer ${access}`
  }
  let resp: Response
  try {
    resp = await fetch(`${apiBaseUrl()}${path}`, { headers })
  } catch {
    if (append) appendFailed()
    else loadError.value = true
    return
  }
  if (resp.status === 404) {
    notFound.value = true
    return
  }
  const body = await resp.json().catch(() => null) as { code?: number; message?: string; data?: SharePayload } | null
  if (!body) {
    if (append) appendFailed()
    else loadError.value = true
    return
  }
  if (body.code === SHARE_NOT_FOUND) {
    notFound.value = true
    return
  }
  if (body.code !== 0 || !body.data) {
    if (append) appendFailed()
    else loadError.value = true
    return
  }
  const mapped = mapMessagesWithFileChanges(body.data.messages || [])
  if (append) {
    // 旧消息 prepend 到顶部：记录插入前高度并在 DOM 更新后补偿滚动位置，保持阅读位置不跳
    const prevHeight = document.documentElement.scrollHeight
    const prevTop = window.scrollY
    messages.value = [...mapped.messages, ...messages.value]
    await nextTick()
    const delta = document.documentElement.scrollHeight - prevHeight
    if (delta > 0) window.scrollTo({ top: prevTop + delta })
  } else {
    messages.value = mapped.messages
  }
  hasMore.value = body.data.hasMore
  nextBefore.value = body.data.nextBeforeMessageId
  payload.value = body.data
}

async function loadMore() {
  if (nextBefore.value == null || loadingMore.value) return
  loadingMore.value = true
  try {
    await load(nextBefore.value, true)
  } finally {
    loadingMore.value = false
  }
}
</script>

<style>
.share-page {
  min-height: 100%;
  background: var(--aw-canvas-parchment, #f5f5f7);
  color: var(--aw-ink, #1d1d1f);
}
.share-bar {
  position: sticky;
  top: 0;
  padding: 16px 24px;
  background: var(--aw-surface-glass, rgba(255, 255, 255, 0.72));
  border-bottom: 1px solid var(--aw-divider-soft, #f0f0f0);
}
.share-bar h1 {
  margin: 0;
  font-size: 20px;
}
.share-bar p {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--aw-ink-muted, #86868b);
}
.share-main {
  max-width: 860px;
  margin: 0 auto;
  padding: 16px 16px 48px;
}
.share-missing {
  min-height: 60vh;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--aw-ink-muted, #86868b);
}
.share-error p {
  margin: 0;
}
.share-retry,
.share-more {
  border: 1px solid var(--aw-hairline, #e0e0e0);
  background: var(--aw-canvas, #fff);
  border-radius: 8px;
  padding: 6px 14px;
  cursor: pointer;
}
.share-more {
  display: block;
  margin: 0 auto 12px;
}
.share-files {
  margin-top: 24px;
  padding: 12px 16px;
  background: var(--aw-canvas, #fff);
  border-radius: 12px;
}
.share-files h2 {
  margin: 0 0 8px;
  font-size: 14px;
}
.share-files ul {
  list-style: none;
  margin: 0;
  padding: 0;
}
.share-files li {
  display: flex;
  gap: 12px;
  padding: 6px 0;
  font-size: 13px;
  border-top: 1px solid var(--aw-divider-soft, #f0f0f0);
}
.share-path {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.share-empty {
  margin: 0;
  font-size: 13px;
  color: var(--aw-ink-muted, #86868b);
}
</style>
