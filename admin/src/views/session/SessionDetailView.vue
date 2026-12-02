<template>
  <div class="session-detail">
    <!-- Header：桌面用 el-page-header；移动端压成单行，避免标题竖排 + 按钮换行吃掉半屏 -->
    <el-page-header v-if="!isMobile" @back="router.push('/sessions')" :title="'返回列表'">
      <template #content>
        <span class="page-title">{{ sessionInfo?.title || '会话详情' }}</span>
      </template>
      <template #extra>
        <el-button :loading="exporting" @click="exportMessages">导出记录</el-button>
        <el-button :loading="infoLoading || messagesLoading" @click="fetchDetail">
          <el-icon><Refresh /></el-icon>
        </el-button>
      </template>
    </el-page-header>
    <div v-else class="mobile-page-bar">
      <el-button text class="mobile-back" aria-label="返回列表" @click="router.push('/sessions')">
        <el-icon><ArrowLeft /></el-icon>
      </el-button>
      <span class="page-title">{{ sessionInfo?.title || '会话详情' }}</span>
      <div class="mobile-page-actions">
        <el-button text :loading="exporting" aria-label="导出记录" @click="exportMessages">
          <el-icon><Download /></el-icon>
        </el-button>
        <el-button text :loading="infoLoading || messagesLoading" aria-label="刷新" @click="fetchDetail">
          <el-icon><Refresh /></el-icon>
        </el-button>
      </div>
    </div>

    <div ref="detailLayoutRef" class="detail-layout">
      <!-- Session info -->
      <el-card class="info-card" :class="{ 'is-collapsed': isMobile && !infoExpanded }" v-loading="infoLoading">
        <template #header>
          <div class="card-header-bar">
            <span class="card-header">会话信息</span>
            <button
              v-if="isMobile"
              type="button"
              class="info-toggle"
              :aria-expanded="infoExpanded"
              @click="toggleInfo"
            >
              <span v-if="!infoExpanded" class="info-summary">{{ mobileInfoSummary }}</span>
              <span v-else class="info-toggle-text">收起</span>
              <el-icon class="info-arrow" :class="{ expanded: infoExpanded }"><ArrowDown /></el-icon>
            </button>
          </div>
        </template>
        <el-descriptions v-if="sessionInfo && (!isMobile || infoExpanded)" :column="1" border size="small">
          <el-descriptions-item label="ID">{{ sessionInfo.id }}</el-descriptions-item>
          <el-descriptions-item label="用户">
            <router-link v-if="sessionInfo.userId != null" class="drill-link" :to="`/sessions?userId=${sessionInfo.userId}`">
              {{ sessionInfo.userName || `用户 ${sessionInfo.userId}` }}
            </router-link>
            <span v-else>{{ sessionInfo.userName || '-' }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="Agent">
            <router-link v-if="sessionInfo.agentId != null" class="drill-link" to="/agents">
              {{ sessionInfo.agentName || `Agent ${sessionInfo.agentId}` }}
            </router-link>
            <span v-else>{{ sessionInfo.agentName || '-' }}</span>
          </el-descriptions-item>
          <el-descriptions-item label="模型">{{ sessionInfo.modelName || '-' }}</el-descriptions-item>
          <el-descriptions-item label="执行模式">
            <el-tag :type="sessionInfo.executionMode === 'CLOUD' ? 'primary' : 'warning'" size="small">
              {{ executionModeLabel(sessionInfo.executionMode) }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="来源">
            <el-tag :type="sessionSourceTagType(sessionInfo.source)" size="small">
              {{ sessionSourceLabel(sessionInfo.source) }}
            </el-tag>
          </el-descriptions-item>
          <el-descriptions-item label="类型">
            <el-tag :type="sessionTypeTag(sessionInfo.sessionType).type" size="small">
              {{ sessionTypeTag(sessionInfo.sessionType).label }}
            </el-tag>
            <router-link v-if="sessionInfo.parentSessionId != null" class="drill-link" :to="`/sessions/${sessionInfo.parentSessionId}`">
              父会话 #{{ sessionInfo.parentSessionId }}
            </router-link>
          </el-descriptions-item>
          <el-descriptions-item label="任务阶段">
            <el-tag :type="phaseTagType(sessionInfo.phase, sessionInfo.pendingQuestionCount)" size="small">{{ phaseLabel(sessionInfo.phase, sessionInfo.pendingQuestionCount) }}</el-tag>
          </el-descriptions-item>
          <el-descriptions-item v-if="sessionInfo.failureReason" label="失败原因">
            <div class="failure-reason">{{ sessionInfo.failureReason }}</div>
          </el-descriptions-item>
          <el-descriptions-item label="项目">{{ sessionInfo.projectKey || '-' }}</el-descriptions-item>
          <el-descriptions-item label="工作区">
            <span v-if="!sessionInfo.workspace">-</span>
            <template v-else>
              <span class="workspace-path" :title="sessionInfo.workspace">{{ sessionInfo.workspace }}</span>
              <el-button link type="primary" size="small" @click="copyWorkspace">复制</el-button>
              <el-tooltip :content="browseDisabledTip" :disabled="canBrowseFiles" placement="top">
                <span class="browse-entry-wrap">
                  <el-button size="small" :disabled="!canBrowseFiles" @click="openFileBrowser">查看文件</el-button>
                </span>
              </el-tooltip>
            </template>
          </el-descriptions-item>
          <el-descriptions-item label="上下文Token">{{ sessionInfo.contextTokens || '-' }}</el-descriptions-item>
          <el-descriptions-item label="请求体">{{ formatRequestBytes(sessionInfo.requestBytes) }}</el-descriptions-item>
          <el-descriptions-item label="摘要">{{ sessionInfo.summary || '-' }}</el-descriptions-item>
          <el-descriptions-item label="创建时间">{{ formatDateTime(sessionInfo.createdAt) }}</el-descriptions-item>
          <el-descriptions-item label="最后活动">{{ formatDateTime(sessionInfo.lastActivityAt || sessionInfo.updatedAt) }}</el-descriptions-item>
        </el-descriptions>
      </el-card>

      <ExecutionMetaPanel
        :session-id="sessionInfo?.id ?? route.params.id"
        :active="isSessionActive"
      />

      <!-- Chat messages -->
      <el-card class="chat-card" v-loading="messagesLoading">
        <template #header>
          <div class="chat-header">
            <span class="card-header">聊天记录 ({{ dialogueTurnCount }} 轮对话)</span>
            <el-button
              v-if="progressNotesHasMore"
              link
              type="primary"
              :loading="progressNotesLoading"
              @click="loadMoreProgressNotes"
            >加载更早播报</el-button>
          </div>
        </template>

        <div v-if="messages.length === 0 && !messagesLoading" class="empty-state">
          <el-empty description="暂无消息" />
        </div>

        <div v-else ref="chatContainerRef" class="chat-container">
          <div v-if="hasMore" class="load-more">
            <el-button :loading="loadingMore" @click="loadMoreMessages">加载更多</el-button>
          </div>
          <MessageGroup
            v-for="(turn, index) in messageTurns"
            :key="turn.user?.id || turn.assistants[0]?.id || turn.key"
            :user-message="turn.user"
            :system-message="turn.systemMessage"
            :assistant-messages="turn.assistants"
            :session-id="sessionInfo?.id ?? route.params.id"
            :workspace="sessionInfo?.workspace"
            :is-last-turn="index === messageTurns.length - 1"
            :phase="sessionInfo?.phase"
            :phase-ready="sessionInfo != null"
            :progress-notes="progressNotes"
            :compaction-events="compactionEvents"
            @preview="onFileChangePreview"
            @open-subagent="openSubagent"
          />
        </div>
      </el-card>
    </div>

    <!-- 会话工作区文件浏览器（只读）：CLOUD 会话可浏览/预览/下载，LOCAL 工作区在用户设备上服务端不可见 -->
    <WorkspaceFileDialog
      :visible="fileDialogVisible"
      :files="workspaceFiles"
      @update:visible="onFileDialogVisibleChange"
      @preview="onWorkspaceFilePreview"
    />
    <!-- 文件预览独立弹窗：与目录列表分离，避免两者纵向堆叠把列表弹窗顶高 -->
    <WorkspaceFilePreviewDialog
      :visible="previewDialogVisible"
      :files="workspaceFiles"
      @update:visible="onPreviewDialogVisibleChange"
    />
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted, onActivated, onBeforeUnmount, onDeactivated, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Refresh, Download, ArrowDown, ArrowLeft } from '@element-plus/icons-vue'
import { api } from '../../api'
import { downloadBlob } from '../../utils/download'
import { formatDateTime } from '../../utils/datetime'
import { formatSize } from './utils/file-format'
import { executionModeLabel, phaseLabel, sessionTypeTag } from '../../utils/labels'
import { sessionSourceLabel, sessionSourceTagType } from '../../utils/sessionSourceLabels'
import { useBreakpoint } from '../../composables/useBreakpoint'
import { mapApiMessagesToChat, mapCompactionEvents, mapProgressNotes } from './utils/chatMessage'
import { mergeLatestPage } from './utils/messagePageMerge'
import type { ChatMessage, CompactionEvent, ProgressNote } from './types/chat'
import MessageGroup from './components/MessageGroup.vue'
import ExecutionMetaPanel from './components/ExecutionMetaPanel.vue'
import WorkspaceFileDialog from './components/WorkspaceFileDialog.vue'
import WorkspaceFilePreviewDialog from './components/WorkspaceFilePreviewDialog.vue'
import { useWorkspaceFiles } from './composables/useWorkspaceFiles'

function formatRequestBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '-'
  return formatSize(bytes)
}

const route = useRoute()
const router = useRouter()
const { isMobile } = useBreakpoint()
const infoLoading = ref(false)
const messagesLoading = ref(false)
const loadingMore = ref(false)
const chatContainerRef = ref<HTMLElement | null>(null)
const detailLayoutRef = ref<HTMLElement | null>(null)
const sessionInfo = ref<any>(null)
const messages = ref<ChatMessage[]>([])
const progressNotes = ref<ProgressNote[]>([])
const progressNotesHasMore = ref(false)
const progressNotesLoading = ref(false)
const compactionEvents = ref<CompactionEvent[]>([])
const hasMore = ref(false)
const nextBeforeMessageId = ref<string | null>(null)
const exporting = ref(false)
// 移动端会话信息默认收起：把屏幕留给聊天记录（桌面端不受影响，始终展开）
const infoExpanded = ref(false)
const ROUND_LIMIT = 5
/** 运行中会话的静默刷新间隔：既能看到新落库的工具轮，也能刷出内存态的「正在执行」卡片 */
const POLL_INTERVAL_MS = 5000
/** 轮询只拉最新一轮：5 轮整页在带截图的会话里能到十几兆，轮询没必要重复搬运 */
const POLL_ROUND_LIMIT = 1
/** keep-alive 切回 Tab 时复用已加载内容的窗口：超过才重拉，避免一页消息反复下载 */
const ACTIVATION_REUSE_MS = 30_000
const ACTIVE_PHASES = new Set(['RUNNING', 'WAITING_APPROVAL', 'CANCELLING'])

// 会话工作区文件浏览器：状态机由父页面持有，聊天记录联动可直接驱动预览
const workspaceFiles = useWorkspaceFiles()
const fileDialogVisible = ref(false)
const previewDialogVisible = ref(false)

const canBrowseFiles = computed(() =>
  sessionInfo.value?.executionMode === 'CLOUD' && Boolean(sessionInfo.value?.workspace),
)

const browseDisabledTip = computed(() =>
  sessionInfo.value?.workspace
    ? '本地执行会话的文件在用户设备上，服务端不可见'
    : '会话未配置工作区',
)

function openFileBrowser() {
  const id = sessionInfo.value?.id ?? Number(route.params.id)
  if (!Number.isFinite(id)) return
  fileDialogVisible.value = true
  void workspaceFiles.open(id)
}

/** 聊天记录文件变更路径点击：CLOUD 会话直接打开该文件预览，LOCAL / 无工作区给明确提示 */
function onFileChangePreview(relativePath: string) {
  const id = sessionInfo.value?.id ?? Number(route.params.id)
  if (!canBrowseFiles.value || !Number.isFinite(id)) {
    ElMessage.warning('本地执行会话的文件在用户设备上，服务端不可见')
    return
  }
  fileDialogVisible.value = true
  previewDialogVisible.value = true
  void workspaceFiles.open(id, relativePath)
}

function openSubagent(sessionId: string | number) {
  const id = Number(sessionId)
  if (!Number.isSafeInteger(id) || id <= 0) return
  void router.push(`/sessions/${id}`)
}

/** 目录列表内点击「预览」：打开独立预览弹窗（列表弹窗保持打开） */
function onWorkspaceFilePreview(relativePath: string) {
  previewDialogVisible.value = true
  void workspaceFiles.previewFile(relativePath)
}

function closeFileBrowser() {
  fileDialogVisible.value = false
  previewDialogVisible.value = false
  workspaceFiles.reset()
}

/** Dialog 关闭（X / ESC / 遮罩）：收起并清空浏览状态（含 PDF blob URL 释放） */
function onFileDialogVisibleChange(value: boolean) {
  if (value) {
    fileDialogVisible.value = true
    return
  }
  closeFileBrowser()
}

/** 预览弹窗关闭：只收起预览（释放 PDF blob URL），目录浏览状态保留 */
function onPreviewDialogVisibleChange(value: boolean) {
  if (value) {
    previewDialogVisible.value = true
    return
  }
  previewDialogVisible.value = false
  workspaceFiles.closePreview()
}

// 预览态被清空（列表内刷新 / 目录导航触发）时同步收起预览弹窗，避免停在「未选择文件」
watch(
  () => workspaceFiles.state.preview,
  (preview) => {
    if (preview == null) previewDialogVisible.value = false
  },
)

/** 复制工作区路径：clipboard API 优先，execCommand 兜底（参照 utils/codeCopy.ts 降级写法） */
async function copyWorkspace() {
  const path = sessionInfo.value?.workspace
  if (!path) return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(path)
    } else {
      const textarea = document.createElement('textarea')
      textarea.value = path
      textarea.style.position = 'fixed'
      textarea.style.top = '-9999px'
      document.body.appendChild(textarea)
      textarea.select()
      document.execCommand('copy')
      document.body.removeChild(textarea)
    }
    ElMessage.success('已复制工作区路径')
  } catch {
    ElMessage.error('复制失败，请手动选择复制')
  }
}

const mobileInfoSummary = computed(() => {
  const info = sessionInfo.value
  if (!info) return ''
  return [info.userName, info.agentName, phaseLabel(info.phase, info.pendingQuestionCount)].filter(Boolean).join(' · ')
})

interface MessageTurn {
  key: string
  user: ChatMessage | null
  systemMessage?: ChatMessage
  assistants: ChatMessage[]
}

const messageTurns = computed((): MessageTurn[] => {
  const turns: MessageTurn[] = []
  let currentTurn: MessageTurn | null = null
  let orphanSeq = 0

  for (const msg of messages.value) {
    if (msg.role === 'user') {
      currentTurn = { key: `user-${msg.id}`, user: msg, assistants: [] }
      turns.push(currentTurn)
    } else if (msg.role === 'system') {
      turns.push({ key: `system-${msg.id}`, user: null, systemMessage: msg, assistants: [] })
      currentTurn = null
    } else if (msg.role === 'assistant') {
      // Orphan assistants (no preceding user) still render for admin diagnostics.
      if (!currentTurn) {
        orphanSeq += 1
        currentTurn = { key: `orphan-${orphanSeq}-${msg.id}`, user: null, assistants: [] }
        turns.push(currentTurn)
      }
      currentTurn.assistants.push(msg)
    }
  }

  return turns
})

const dialogueTurnCount = computed(() => messageTurns.value.filter(turn => turn.user != null || turn.assistants.length > 0).length)

function phaseTagType(phase: string, pendingQuestionCount?: number): 'primary' | 'success' | 'danger' | 'warning' | 'info' {
  if (phase === 'RUNNING' && (pendingQuestionCount ?? 0) > 0) return 'warning'
  switch (phase) {
    case 'RUNNING': return 'primary'
    case 'COMPLETED': return 'success'
    case 'FAILED': return 'danger'
    case 'CANCELLED': return 'warning'
    default: return 'info'
  }
}

let latestFetchSeq = 0
/** 上一次成功拉取完整详情的时间：keep-alive 切回 Tab 时用于判断能否复用 */
let lastFetchedAt = 0

async function fetchDetail() {
  const id = route.params.id
  const seq = ++latestFetchSeq
  infoLoading.value = true
  messagesLoading.value = true
  if (String(sessionInfo.value?.id ?? '') !== String(id)) {
    sessionInfo.value = null
    messages.value = []
    progressNotes.value = []
    progressNotesHasMore.value = false
    compactionEvents.value = []
    hasMore.value = false
    nextBeforeMessageId.value = null
  }
  // 会话信息很轻，先单独落地，避免被消息里的工具输出拖住整页
  const sessionTask = api.get(`/admin/sessions/${id}`).then((res) => {
    if (seq !== latestFetchSeq) return
    sessionInfo.value = (res as { data?: unknown }).data
  }).catch(() => { /* 拦截器已提示失败 */ }).finally(() => {
    if (seq === latestFetchSeq) infoLoading.value = false
  })
  const messagesTask = api.get(`/admin/sessions/${id}/messages`, {
    params: { roundLimit: ROUND_LIMIT, compact: true }
  }).then(async (res) => {
    if (seq !== latestFetchSeq) return
    applyMessagePage((res as { data?: unknown }).data, false)
    await scrollChatToBottom()
  }).catch(() => { /* 拦截器已提示失败 */ }).finally(() => {
    if (seq === latestFetchSeq) messagesLoading.value = false
  })
  await Promise.all([sessionTask, messagesTask])
  if (seq === latestFetchSeq) lastFetchedAt = Date.now()
}

async function loadMoreMessages() {
  const id = route.params.id
  if (!hasMore.value || !nextBeforeMessageId.value || loadingMore.value) return
  // 与 keepChatViewport 用同一个滚动宿主，否则移动端（滚动在 detail-layout）锚定会跑偏
  const container = scrollHost()
  const previousScrollHeight = container?.scrollHeight || 0
  const previousScrollTop = container?.scrollTop || 0
  // keep-alive 复用下「在飞加载更多」与「切到别的会话」会并发：必须按 fetchDetail
  // 同款的 seq 守卫落地，否则旧会话的响应会 prepend 进新会话的消息列表（跨会话串页），
  // 游标也会被旧会话的 id 空间覆写，后续加载更多撞 beforeMessageId 归属校验报错。
  const seq = ++latestFetchSeq
  loadingMore.value = true
  try {
    const { data } = await api.get(`/admin/sessions/${id}/messages`, {
      params: {
        roundLimit: ROUND_LIMIT,
        compact: true,
        beforeMessageId: nextBeforeMessageId.value
      }
    })
    if (seq !== latestFetchSeq || String(route.params.id) !== String(id)) return
    applyMessagePage(data, true)
    await keepChatViewport(previousScrollHeight, previousScrollTop)
  } catch { /* 拦截器已提示失败，吞掉避免误报页面异常 */ } finally {
    if (seq === latestFetchSeq) loadingMore.value = false
  }
}

function replaceProgressNotes(notes: ProgressNote[]) {
  progressNotes.value = notes
  progressNotesHasMore.value = notes.length >= 200
}

function mergeProgressNotes(latest: ProgressNote[]) {
  const byId = new Map(progressNotes.value.map(note => [note.id, note]))
  for (const note of latest) byId.set(note.id, note)
  progressNotes.value = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id))
  progressNotesHasMore.value = progressNotesHasMore.value || latest.length >= 200
}

function applyMessagePage(data: any, prepend: boolean) {
  const rawMessages = data?.messages || []
  const pageMessages = mapApiMessagesToChat(rawMessages, String(route.params.id))
  messages.value = prepend ? mergeMessages(pageMessages, messages.value) : pageMessages
  if (Array.isArray(data?.progressNotes)) {
    replaceProgressNotes(mapProgressNotes(data.progressNotes))
  }
  if (Array.isArray(data?.compactionEvents)) {
    compactionEvents.value = mapCompactionEvents(data.compactionEvents)
  }
  hasMore.value = Boolean(data?.hasMore)
  nextBeforeMessageId.value = data?.nextBeforeMessageId != null ? String(data.nextBeforeMessageId) : null
}

function mergeMessages(olderMessages: ChatMessage[], currentMessages: ChatMessage[]): ChatMessage[] {
  const seen = new Set(olderMessages.map(msg => msg.id))
  return olderMessages.concat(currentMessages.filter(msg => !seen.has(msg.id)))
}

async function loadMoreProgressNotes(): Promise<void> {
  const id = route.params.id
  if (progressNotesLoading.value || progressNotes.value.length === 0) return
  const seq = ++latestFetchSeq
  const oldestId = Math.min(...progressNotes.value.map(note => Number(note.id)).filter(Number.isSafeInteger))
  if (!Number.isSafeInteger(oldestId) || oldestId <= 0) return
  progressNotesLoading.value = true
  try {
    const res = await api.get(`/admin/sessions/${id}/progress-notes`, {
      params: { beforeId: oldestId, limit: 200 },
      skipErrorToast: true,
    })
    if (seq !== latestFetchSeq || String(route.params.id) !== String(id)) return
    const data = (res as { data?: { records?: Array<Record<string, unknown>>; nextBeforeId?: number | string | null } }).data
    const older = mapProgressNotes(data?.records || []).reverse()
    const seen = new Set(progressNotes.value.map(note => note.id))
    progressNotes.value = [...older.filter(note => !seen.has(note.id)), ...progressNotes.value]
    progressNotesHasMore.value = data?.nextBeforeId != null && data.nextBeforeId !== ''
  } catch {
    // 静默失败：保留当前已加载播报，下一次可继续重试。
  } finally {
    progressNotesLoading.value = false
  }
}

/** 循环 beforeMessageId 拉全量消息（含工具调用、思考过程），导出 JSON 文件留存证据 */
async function exportMessages() {
  const id = route.params.id
  if (exporting.value) return
  exporting.value = true
  try {
    const allMessages: ChatMessage[] = []
    let exportedProgressNotes: ProgressNote[] = []
    let exportedCompactionEvents: CompactionEvent[] = []
    let beforeId: string | null = null
    // 游标防御：后端异常重复返回同一 nextBeforeMessageId 时中断；轮次封顶避免无限循环
    const MAX_EXPORT_ROUNDS = 200
    const pageOf = (payload: unknown): { messages?: Array<Record<string, unknown>>; progressNotes?: Array<Record<string, unknown>>; compactionEvents?: Array<Record<string, unknown>>; hasMore?: boolean; nextBeforeMessageId?: number | string | null } =>
      (payload ?? {}) as { messages?: Array<Record<string, unknown>>; progressNotes?: Array<Record<string, unknown>>; compactionEvents?: Array<Record<string, unknown>>; hasMore?: boolean; nextBeforeMessageId?: number | string | null }
    for (let round = 0; round < MAX_EXPORT_ROUNDS; round++) {
      const res = await api.get(`/admin/sessions/${id}/messages`, {
        params: { roundLimit: 50, ...(beforeId ? { beforeMessageId: beforeId } : {}) }
      })
      const page = pageOf((res as { data?: unknown }).data)
      const pageMessages = mapApiMessagesToChat(page.messages || [], String(id))
      allMessages.unshift(...pageMessages)
      if (beforeId == null) {
        exportedCompactionEvents = mapCompactionEvents(page.compactionEvents)
      }
      if (!page.hasMore || !page.nextBeforeMessageId || pageMessages.length === 0) break
      const nextCursor = String(page.nextBeforeMessageId)
      if (nextCursor === beforeId) break
      beforeId = nextCursor
    }
    // 消息首屏只带最近 200 条播报；导出走独立游标接口拉全，避免长会话导出缺证据。
    let progressBeforeId: number | null = null
    interface ProgressNotesPageResponse {
      records?: Array<Record<string, unknown>>
      nextBeforeId?: number | string | null
    }
    for (let pageIndex = 0; pageIndex < MAX_EXPORT_ROUNDS; pageIndex++) {
      const res: { data?: ProgressNotesPageResponse } = await api.get(`/admin/sessions/${id}/progress-notes`, {
        params: { limit: 200, ...(progressBeforeId != null ? { beforeId: progressBeforeId } : {}) }
      })
      const page: ProgressNotesPageResponse | undefined = res.data
      const records = mapProgressNotes(page?.records || [])
      exportedProgressNotes = [...records].reverse().concat(exportedProgressNotes)
      const next: number | null = page?.nextBeforeId != null && page.nextBeforeId !== '' ? Number(page.nextBeforeId) : null
      if (!Number.isSafeInteger(next) || next === null || next <= 0 || next === progressBeforeId || records.length === 0) break
      progressBeforeId = next
    }
    const payload = {
      sessionId: sessionInfo.value?.id ?? id,
      title: sessionInfo.value?.title ?? '',
      exportedAt: new Date().toISOString(),
      summary: sessionInfo.value?.summary ?? null,
      progressNotes: exportedProgressNotes,
      compactionEvents: exportedCompactionEvents,
      messages: allMessages
    }
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' })
    downloadBlob(blob, `session-${id}-${new Date().toISOString().slice(0, 10)}.json`)
    ElMessage.success(`已导出 ${allMessages.length} 条消息`)
  } catch {
    /* 拦截器已提示失败 */
  } finally {
    exporting.value = false
  }
}

/** 桌面端聊天区自己滚；移动端聊天区随内容伸展，滚动由 detail-layout 承担 */
function scrollHost(): HTMLElement | null {
  return (isMobile.value ? detailLayoutRef.value : chatContainerRef.value) ?? chatContainerRef.value
}

/** 展开会话信息在页面顶部，移动端顺手滚回顶部，否则用户看不到刚展开的内容 */
async function toggleInfo() {
  infoExpanded.value = !infoExpanded.value
  if (!isMobile.value || !infoExpanded.value) return
  await nextTick()
  detailLayoutRef.value?.scrollTo({ top: 0 })
}

async function scrollChatToBottom() {
  await nextTick()
  const container = scrollHost()
  if (container) {
    container.scrollTop = container.scrollHeight
  }
}

async function keepChatViewport(previousScrollHeight: number, previousScrollTop: number) {
  await nextTick()
  const container = scrollHost()
  if (container) {
    container.scrollTop = container.scrollHeight - previousScrollHeight + previousScrollTop
  }
}

const isSessionActive = computed(() => ACTIVE_PHASES.has(String(sessionInfo.value?.phase ?? '')))

let pollTimer: ReturnType<typeof setInterval> | null = null
let polling = false
let pageActive = true

function nearScrollBottom(container: HTMLElement): boolean {
  return container.scrollHeight - container.scrollTop - container.clientHeight < 80
}

/**
 * 运行中会话的静默刷新：不发 loading、不弹错误、不打断历史浏览。
 * 管理后台没有 WS 通道，只能靠轮询同时拿到「新落库的工具轮」和「内存态的正在执行卡片」。
 */
async function refreshSessionSilently(): Promise<void> {
  if (polling || messagesLoading.value || infoLoading.value || loadingMore.value) return
  if (!pageActive || document.visibilityState === 'hidden' || !isSessionActive.value) return
  const id = route.params.id
  const seq = ++latestFetchSeq
  polling = true
  const wasActive = isSessionActive.value
  const chatContainer = scrollHost()
  const stickToBottom = chatContainer != null && nearScrollBottom(chatContainer)
  const pullMessages = () => api.get(`/admin/sessions/${id}/messages`, {
    params: { roundLimit: POLL_ROUND_LIMIT, compact: true },
    skipErrorToast: true,
  })
  const applyLatest = (payload: unknown) => {
    const data = payload as { messages?: Array<Record<string, unknown>>; progressNotes?: Array<Record<string, unknown>>; compactionEvents?: Array<Record<string, unknown>> } | undefined
    messages.value = mergeLatestPage(messages.value, mapApiMessagesToChat(data?.messages || [], String(id)))
    if (Array.isArray(data?.progressNotes)) mergeProgressNotes(mapProgressNotes(data.progressNotes))
    if (Array.isArray(data?.compactionEvents)) compactionEvents.value = mapCompactionEvents(data.compactionEvents)
  }
  try {
    const [sessionRes, messagesRes] = await Promise.all([
      api.get(`/admin/sessions/${id}`, { skipErrorToast: true }),
      pullMessages(),
    ])
    if (seq !== latestFetchSeq) return
    sessionInfo.value = (sessionRes as { data?: unknown }).data
    applyLatest((messagesRes as { data?: unknown }).data)
    // 终态详情与消息请求是并行的：消息可能早于最终落库返回。观察到活跃→终态切换后
    // 必须强制再拉一次，否则轮询随会话停止，最终回复会一直缺到手动刷新。
    if (wasActive && !isSessionActive.value) {
      const finalRes = await pullMessages()
      if (seq !== latestFetchSeq) return
      applyLatest((finalRes as { data?: unknown }).data)
    }
    if (stickToBottom) await scrollChatToBottom()
  } catch {
    // 静默刷新失败不打扰用户，下一轮自动重试
  } finally {
    polling = false
  }
}

function startPolling() {
  stopPolling()
  pollTimer = setInterval(() => { void refreshSessionSilently() }, POLL_INTERVAL_MS)
}

function stopPolling() {
  if (pollTimer != null) {
    clearInterval(pollTimer)
    pollTimer = null
  }
}

watch(() => route.params.id, (id, prev) => {
  if (id && id !== prev) fetchDetail()
})

onMounted(() => {
  void fetchDetail()
  startPolling()
})
onBeforeUnmount(stopPolling)
// keep-alive 首次挂载：onActivated 紧随 onMounted 触发，首次跳过避免重复请求；之后重新激活时
// 只有距上次加载超过复用窗口才重拉 —— 一页消息可能上兆，切个 Tab 就整包重下纯属浪费。
let activatedOnce = false
onActivated(() => {
  pageActive = true
  if (!activatedOnce) {
    activatedOnce = true
    return
  }
  if (Date.now() - lastFetchedAt < ACTIVATION_REUSE_MS) return
  fetchDetail()
})
onDeactivated(() => {
  pageActive = false
})
</script>

<style scoped>
.session-detail {
  width: 100%;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.page-title {
  font-size: 16px;
  font-weight: 600;
}

/* 移动端页头：单行标题 + 图标操作，替代会被挤成竖排的 el-page-header */
.mobile-page-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
}

.mobile-page-bar .page-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mobile-back {
  flex-shrink: 0;
  margin-left: 0;
  padding: 6px 8px;
  font-size: 18px;
}

.mobile-page-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.mobile-page-actions :deep(.el-button) {
  margin-left: 0;
  padding: 6px 8px;
  font-size: 18px;
}

.card-header-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.info-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  max-width: 60%;
  padding: 4px 8px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--mao-accent);
  font-family: inherit;
  font-size: 13px;
  cursor: pointer;
}

.info-toggle .info-summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--mao-muted);
}

.info-arrow {
  flex-shrink: 0;
  transition: transform 0.2s ease;
}

.info-arrow.expanded {
  transform: rotate(180deg);
}

.detail-layout {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 16px;
  margin-top: 16px;
}

.info-card {
  width: 360px;
  flex-shrink: 0;
  overflow-y: auto;
}

.chat-card {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.info-card :deep(.el-card__body),
.info-card :deep(.el-descriptions__body) {
  height: auto;
}

.info-card :deep(.el-descriptions__label) {
  width: 96px;
}

/* 失败原因可能是长异常串/堆栈：保留换行、允许纵向滚动，避免撑爆信息卡 */
.failure-reason {
  max-height: 160px;
  overflow-y: auto;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.5;
}

.chat-card :deep(.el-card__body) {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.chat-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.card-header {
  font-size: 16px;
  font-weight: 600;
}

.drill-link {
  color: var(--el-color-primary);
  text-decoration: none;
}

/* 工作区路径超长省略；入口按钮包一层 span 让禁用态也能挂 tooltip */
.workspace-path {
  display: inline-block;
  max-width: 180px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  vertical-align: bottom;
  font-family: 'SF Mono', Monaco, Consolas, monospace;
  font-size: 12px;
}

.browse-entry-wrap {
  display: inline-block;
  margin-left: 4px;
}

.drill-link:hover {
  text-decoration: underline;
}

.chat-container {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 4px;
}

.load-more {
  display: flex;
  justify-content: center;
  padding: 8px 0 16px;
}

.empty-state {
  padding: 40px 0;
}

@media (max-width: 768px) {
  .detail-layout {
    flex-direction: column;
    gap: 12px;
    margin-top: 12px;
    /* 会话信息展开后可整体滚动，聊天区保持最小可用高度 */
    overflow-y: auto;
  }

  .info-card {
    width: 100%;
    max-height: none;
    overflow: visible;
    flex: 0 0 auto;
  }

  /* 收起态不占正文高度，只剩卡片头一行 */
  .info-card.is-collapsed :deep(.el-card__body) {
    display: none;
  }

  .chat-card {
    flex: 1 0 auto;
    min-height: 56vh;
  }
}
</style>
