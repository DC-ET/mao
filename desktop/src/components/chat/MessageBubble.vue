<template>
  <div
    :id="messageDomId"
    ref="rootEl"
    :class="['message-bubble', role, { 'tool-only': isToolOnly, 'message-locate-flash': flashing, 'shared-other-sender': isOtherSender }]"
    @click="onMessageClick"
    @mouseover="onMessageMouseOver"
    @mouseout="onMessageMouseOut"
  >
    <div class="message-content">
      <div v-if="showTime || senderLabel" class="message-time-top">
        <span v-if="senderLabel" class="message-sender">{{ senderLabel }}</span>
        <span v-if="showTime" class="message-time" :title="formatDateTime(message.createdAt)">{{ formatMessageTime(message.createdAt) }}</span>
      </div>

      <!-- 后台子代理完成通知卡片：独立消息形态（执行中由流式气泡内联节点代表，
           见 renderSegments 的 background-notice 段），两种形态共用同一组件 -->
      <BackgroundNoticeCard
        v-if="backgroundCompletion"
        :meta="backgroundCompletion"
        :content="message.content"
      />

      <!-- 用户消息：正常态 -->
      <!-- 群上下文折叠块（技术方案 2026-12-17）：IM 群聊触发带入的【群内最近消息】展示。
           放在 .user-text 之前、气泡外，避免被 user-text 的 line-clamp 截断；
           只读分享页不渲染（群上下文含他人消息，不暴露给匿名访问者）。 -->
      <div v-if="imContextVisible" class="im-context-block">
        <button
          type="button"
          class="im-context-toggle"
          :aria-expanded="imContextExpanded"
          :aria-controls="imContextPanelId"
          title="查看本次触发带入的群内消息（不含更早轮次已带入的上下文）"
          aria-label="查看本次触发带入的群内消息（不含更早轮次已带入的上下文）"
          @click="toggleImContext"
        >
          <span class="im-context-toggle-label">群内消息</span>
          <span class="im-context-toggle-state">{{ imContextExpanded ? '收起' : '展开' }}</span>
        </button>
        <div v-if="imContextExpanded" :id="imContextPanelId" class="im-context-panel">{{ imSections.groupContext }}</div>
      </div>
      <div v-if="role === 'user' && !isEditing" class="message-text user-text" :class="{ collapsed: isUserLong && userCollapsed }">
        <div v-if="message.images && message.images.length > 0 && !isEditing" class="message-images">
          <el-image
            v-for="(url, idx) in message.images"
            :key="idx"
            :src="url"
            :preview-src-list="message.images"
            :initial-index="idx"
            fit="cover"
            class="message-image"
            :preview-teleported="true"
          />
        </div>
        <div class="user-text-content">
          <div v-if="userReplyQuotes.length" class="user-reply-quotes">
            <div v-for="(quote, qIdx) in userReplyQuotes" :key="`q-${qIdx}`" class="user-reply-quote">{{ summarizeQuote(quote) }}</div>
          </div>
          <template v-for="(seg, idx) in userParsedSegments" :key="idx">
            <FileReferenceTag v-if="seg.type === 'file'" :file-path="seg.filePath" :line-start="seg.lineStart" :line-end="seg.lineEnd" />
            <QuickCommandTag v-else-if="seg.type !== 'text'" :type="seg.type" :name="seg.name" :content="seg.type === 'command' ? getCommandContent(seg.name) : undefined" />
            <span v-else>{{ seg.content }}</span>
          </template>
        </div>
        <button v-if="isUserLong" class="user-collapse-toggle" @click="userCollapsed = !userCollapsed">
          {{ userCollapsed ? '展开全部' : '收起' }}
        </button>
      </div>

      <!-- 用户消息：编辑态（v-else-if 分支：每次进入编辑态 MessageEditEditor 全新挂载，content 一次性注入） -->
      <div v-else-if="role === 'user' && isEditing" class="message-edit">
        <MessageEditEditor
          ref="editEditorRef"
          v-model="editContent"
          :session-id="sessionId"
          @confirm="handleConfirm"
          @cancel="$emit('cancelEdit')"
        />
        <!-- 编辑态原图可见可删（静默失败可见化）：移除只影响本次重发，历史消息不受影响 -->
        <div v-if="message.images && message.images.length > 0" class="edit-images">
          <div
            v-for="(url, idx) in message.images"
            :key="`edit-img-${idx}`"
            class="edit-image-item"
            :class="{ removed: removedImages.has(url) }"
          >
            <el-image
              :src="url"
              :preview-src-list="message.images"
              :initial-index="idx"
              fit="cover"
              class="edit-image-thumb"
              :preview-teleported="true"
            />
            <el-tooltip
              :content="removedImages.has(url) ? '恢复携带此图' : '仅本次重发不携带此图，历史消息不受影响'"
              placement="top"
            >
              <button
                type="button"
                class="edit-image-remove"
                :aria-label="removedImages.has(url) ? '恢复携带此图' : '移除此图'"
                @click="toggleRemovedImage(url)"
              >
                <el-icon :size="12"><Plus v-if="removedImages.has(url)" /><Close v-else /></el-icon>
              </button>
            </el-tooltip>
          </div>
        </div>
        <div class="edit-actions">
          <button class="edit-confirm-btn" @click="handleConfirm" :disabled="!editContent.trim()">
            <el-icon><Check /></el-icon> 确认
          </button>
          <button class="edit-cancel-btn" @click="$emit('cancelEdit')">
            <el-icon><Close /></el-icon> 取消
          </button>
        </div>
      </div>

      <!-- assistant：按时间线穿插正文与工具 -->
      <template v-else-if="renderSegments.length > 0">
        <template v-for="(seg, idx) in renderSegments" :key="`${message.id}-seg-${idx}`">
          <ThinkingBlock
            v-if="seg.type === 'thinking' && seg.content"
            :thinking="seg.content"
            :streaming="replyLive && sessionThinkingActive && idx === lastThinkingIdx && lastRenderIsThinking"
          />
          <MarkdownContent
            v-else-if="seg.type === 'text'"
            :content="seg.content"
            :cite-map="citeMap"
            :streaming="replyLive"
            :session-id="sessionId"
            :session-execution-mode="sessionExecutionMode"
            body-class="assistant-text markdown-body"
            code-block-enhance
          />
          <template v-else-if="seg.type === 'tool-group' && seg.toolCalls">
            <ToolCallGroup
              :tool-calls="seg.toolCalls"
              :hide-process="hideSubagentProcess"
            />
            <!-- 执行中气泡没有落库 id，toolCallId 锚定的压缩分隔线画在拥有该调用的
                 工具组之后：整次执行的步骤长在同一条气泡里，气泡级挂点会漂到最新内容后 -->
            <CompactionMarker
              v-for="ev in markersForGroup(seg)"
              :key="'seg-c-' + ev.id"
              :event="ev"
            />
          </template>
          <MarkdownContent
            v-else-if="seg.type === 'progress-note'"
            :content="seg.note.text"
            body-class="assistant-text markdown-body"
            class="progress-note-live"
          />
          <BackgroundNoticeCard
            v-else-if="seg.type === 'background-notice'"
            :meta="seg.notice.meta"
            :content="seg.notice.content"
          />
        </template>
      </template>

      <!-- assistant 回退：无 segments 时 -->
      <template v-else-if="role === 'assistant'">
        <MarkdownContent
          v-if="message.content && !isBackgroundNotice"
          :content="message.content"
          :cite-map="citeMap"
          :streaming="replyLive"
          :session-id="sessionId"
          :session-execution-mode="sessionExecutionMode"
          body-class="assistant-text markdown-body"
          code-block-enhance
        />
        <div v-if="visibleToolCalls.length > 0" class="tool-calls">
          <ToolCallGroup :tool-calls="visibleToolCalls" :hide-process="hideSubagentProcess" />
        </div>
      </template>

      <!-- 引用来源区（回复引用溯源）：正文之后、文件变更之前；≥4 条默认折叠 -->
      <MessageCitations
        v-if="showCitations"
        ref="citationsRef"
        :citations="citations"
        @hover-citation="onCitationCardHover"
      />

      <FileChangePanel
        v-if="!hideFileChanges && message.fileChanges && message.fileChanges.length > 0"
        :changes="message.fileChanges"
        :session-id="fileChangeSessionId || sessionId"
        mode="history"
      />

      <div v-if="message.files && message.files.length > 0" class="file-attachments">
        <el-tag v-for="file in message.files" :key="file.id" size="small" type="info" class="file-tag">
          <el-icon><Document /></el-icon>
          {{ file.originalName || file.name }}
        </el-tag>
      </div>
      <div v-if="isAssistantRunning && llmRetry?.attempt" class="llm-retry-bar">
        <span class="llm-retry-spinner"></span>
        <span class="llm-retry-text">上游响应异常{{ llmRetry.statusCode ? `（HTTP ${llmRetry.statusCode}）` : '' }}，正在第 {{ llmRetry.attempt }}/{{ llmRetry.maxRetries }} 次重试，{{ llmRetry.delaySeconds }} 秒后继续…</span>
      </div>
      <div v-if="displayText && showCopy && !replyLive && !isEditing" class="message-footer">
        <button v-if="canEdit" class="edit-btn" @click="$emit('edit')" title="编辑消息" aria-label="编辑消息">
          <el-icon :size="12"><Edit /></el-icon>
        </button>
        <button v-if="role === 'user'" class="add-command-btn" @click="$emit('addToCommand', userText)" title="添加到我的指令" aria-label="添加到我的指令">
          <el-icon :size="12"><Plus /></el-icon>
        </button>
        <button class="copy-btn" :class="{ copied }" :title="copied ? '已复制' : '复制消息'" aria-label="复制消息" @click="copyMessage">
          <el-icon v-if="copied" :size="12"><Select /></el-icon>
          <el-icon v-else :size="12"><CopyDocument /></el-icon>
        </button>
        <el-popover
          v-if="showDislike"
          :visible="dislikePopoverVisible"
          placement="top"
          :width="220"
          trigger="click"
          popper-class="dislike-popover"
        >
          <template #reference>
            <button
              class="dislike-btn"
              :class="{ disliked: messageDisliked, submitting: dislikeSubmitting }"
              :disabled="dislikeSubmitting"
              :aria-pressed="messageDisliked"
              aria-haspopup="dialog"
              :aria-expanded="dislikePopoverVisible"
              @click="toggleDislikePopover"
              title="不满意此结果"
              aria-label="不满意此结果"
            >
              <svg class="dislike-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" xmlns="http://www.w3.org/2000/svg">
                <path
                  d="M10 15v4a3 3 0 0 0 3 3l4-9V2H5.72a2 2 0 0 0-2 1.7l-1.38 9a2 2 0 0 0 2 2.3zm7-13h2.67A2.31 2.31 0 0 1 22 4v7a2.31 2.31 0 0 1-2.33 2H17"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                />
              </svg>
            </button>
          </template>
          <div class="dislike-popover-body" @click.stop>
            <div class="dislike-popover-title">{{ messageDisliked ? '已点踩，可重新选择原因' : '这个结果哪里不满意？' }}</div>
            <div class="dislike-reason-list">
              <button
                v-for="option in FEEDBACK_REASON_OPTIONS"
                :key="option.value"
                class="dislike-reason-item"
                :class="{ active: selectedReason === option.value }"
                @click="chooseReason(option.value)"
              >
                {{ option.label }}
              </button>
            </div>
            <button
              v-if="messageDisliked"
              class="dislike-cancel-btn"
              :disabled="dislikeSubmitting"
              @click="handleCancelDislike"
            >
              取消点踩
            </button>
          </div>
        </el-popover>
        <button v-if="showFork" class="fork-btn" @click="$emit('fork', props.message.id)" title="Fork 到边路任务" aria-label="Fork 到边路任务">
          <svg class="fork-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <circle cx="6" cy="6" r="2.6" stroke="currentColor" stroke-width="1.5" />
            <circle cx="18" cy="6" r="2.6" stroke="currentColor" stroke-width="1.5" />
            <circle cx="12" cy="18" r="2.6" stroke="currentColor" stroke-width="1.5" />
            <path
              d="M18 8.6v.9a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2v-.9M12 11.5v3.9"
              stroke="currentColor"
              stroke-width="1.5"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <button v-if="showShare" class="share-btn-icon" @click="$emit('share')" title="分享会话" aria-label="分享会话">
          <el-icon :size="12"><Link /></el-icon>
        </button>
      </div>
    </div>
  </div>
  <Teleport to="body">
    <button
      v-if="quoteFloat"
      type="button"
      class="selection-quote-float"
      :style="{ top: `${quoteFloat.top}px`, left: `${quoteFloat.left}px` }"
      @mousedown.prevent
      @click="applyFloatQuote"
    >引用</button>
  </Teleport>
</template>

<script lang="ts">
import {
  ensureCommandContent,
  getCommandContent as lookupCommandContent
} from '../../utils/commandContent'
</script>

<script setup lang="ts">
import { computed, ref, watch, nextTick, inject, onMounted, onUnmounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { Document, CopyDocument, Edit, Check, Close, Plus, Link, Select } from '@element-plus/icons-vue'
import MarkdownContent from '../common/MarkdownContent.vue'
import ToolCallGroup from './ToolCallGroup.vue'
import ThinkingBlock from './ThinkingBlock.vue'
import FileChangePanel from './FileChangePanel.vue'
import QuickCommandTag from './QuickCommandTag.vue'
import FileReferenceTag from './FileReferenceTag.vue'
import {
  normalizeMessageRole,
  type ChatMessage,
  type MessageSegment,
  type ToolCall
} from '../../composables/useChat'
import { buildSegmentsFromContentAndTools, extractCitationsFromMetadata, insertProgressNoteAtRound, insertBackgroundNoticeAtCall, shouldFlushToolBufferAtRound } from '../../utils/chatMessage'
import { buildCiteMap, stripCitationMarkers } from '../../utils/citationMarkers'
import { isAndroidCapacitor, openExternalUrl } from '../../utils/capacitor'
import { computeQuoteFloatPosition, plainTextFromRange, splitUserMessageForDisplay, summarizeQuote } from '../../utils/selection-quote'
import type { Citation, CompactionEvent, LiveBackgroundNotice, ProgressNote } from '../../types/chat'
import type { CenterPaneId } from '../../types/file-browser'
import { formatDateTime, formatMessageTime } from '../../utils/datetime'
import { copyText } from '../../utils/clipboard'
import CompactionMarker from './CompactionMarker.vue'
import { isActiveSessionPhase } from '../../utils/sessionPhase'
import { isReplyLive } from '../../utils/sessionRunState'
import { useSessionStore } from '../../stores/session'
import { useAuthStore } from '../../stores/auth'
import { useCenterTabs } from '../../composables/useCenterTabs'
import { resolveChatLinkTarget } from '../../utils/chat-links'
import { LOCATE_FLASH_KEY } from '../../composables/useMessageLocate'
import { subscribeReplyQuoteSelection } from '../../composables/replyQuoteSelectionBus'
import {
  FEEDBACK_REASON_OPTIONS,
  isDislikeEligible,
  isDislikeSubmitting,
  isMessageDisliked,
  removeDislike,
  submitDislike
} from '../../composables/useMessageFeedback'
import type { FeedbackReason } from '../../api'
import { stripInternalMarkers } from '../../utils/internalMarkers'
import { userVisibleText } from '../../utils/imageUrlAnnotation'
import { splitPromptSections } from '../../utils/promptSections'
import MessageEditEditor from './MessageEditEditor.vue'
import BackgroundNoticeCard from './BackgroundNoticeCard.vue'
import MessageCitations from './MessageCitations.vue'
import { findSubagentCollectorCall, getBackgroundCompletion, isBackgroundNoticeVisible, type BackgroundCompletionMeta } from '../../utils/backgroundNotice'

const props = withDefaults(defineProps<{
  message: ChatMessage
  showTime?: boolean
  showCopy?: boolean
  isLast?: boolean
  canEdit?: boolean
  isEditing?: boolean
  hideThinking?: boolean
  hideFileChanges?: boolean
  /** 消息所属会话 ID；用于读取该会话自身的 LLM 重试状态（多会话场景，缺省回退主会话） */
  sessionId?: string
  /** 文件变更数据所属会话（历史摘要按 id 懒加载详情）；缺省回退 sessionId */
  fileChangeSessionId?: string
  /** 是否启用点踩按钮（主聊天/边路会话传入 true；子代理面板不传则不显示） */
  dislikeEnabled?: boolean
  /** 是否显示「Fork 到边路任务」按钮（仅主聊天传入 true） */
  forkEnabled?: boolean
  /** 是否显示「分享会话」入口（仅已有真实会话的主聊天/边路会话传入 true） */
  shareEnabled?: boolean
  /** 只读分享页隐藏 delegate「查看过程」（无会话上下文，点击无效果） */
  hideSubagentProcess?: boolean
  /** 只读分享页：聊天正文链接不写中心区页签、不做站内路由跳转（外链/锚点照常） */
  readonlyLinks?: boolean
  /** toolCallId 锚定的实时压缩分隔线（2026-12-22）：画在拥有该调用的工具组之后 */
  segmentMarkers?: CompactionEvent[]
}>(), {
  showCopy: true,
  isLast: false,
  canEdit: false,
  isEditing: false,
  hideThinking: false,
  hideFileChanges: false,
  sessionId: '',
  dislikeEnabled: false,
  forkEnabled: false,
  shareEnabled: false,
  hideSubagentProcess: false,
  readonlyLinks: false
})

const emit = defineEmits<{
  edit: []
  cancelEdit: []
  /** images 是编辑后确认携带的剩余图片集合（含空数组 = 移除全部图片，D5 三态语义） */
  confirmEdit: [content: string, images: string[]]
  addToCommand: [content: string]
  /** 分叉到边路任务，payload 是被点击这一轮的助手最终回复 id（即切点） */
  fork: [messageId: string]
  /** 打开「分享会话」弹窗（与任务列表右键分享同一弹窗） */
  share: []
}>()

// Edit mode state
const editContent = ref(userVisibleText(props.message.content))
const editEditorRef = ref<InstanceType<typeof MessageEditEditor> | null>(null)
// 编辑态被移除的图片集合：只影响本次重发载荷，历史消息与已落库图片不受影响（D2 不二次确认，tooltip 明示）
const removedImages = ref<Set<string>>(new Set())
const userCollapsed = ref(true)
const authStore = useAuthStore()
const sessionStore = useSessionStore()
/** 发送人只在共享会话展示。个人 / 通道会话即使消息带了 sender 也不画名字。 */
const isSharedSession = computed(() => {
  if (!props.sessionId) return false
  const sharedId = sessionStore.getSessionEntity(props.sessionId)?.sharedWorkspaceId
  return sharedId != null && Number(sharedId) > 0
})
const senderId = computed(() => props.message.sender?.id ?? props.message.senderUserId ?? null)
const isOwnMessage = computed(() => {
  const id = senderId.value
  const me = authStore.user
  return id != null && me != null && Number(id) === Number(me.id)
})
const senderLabel = computed(() => {
  if (!isSharedSession.value || normalizeMessageRole(props.message.role) !== 'user') return ''
  const named = (props.message.sender?.displayName || '').trim()
  if (named) return named
  if (isOwnMessage.value) return (authStore.user?.displayName || authStore.user?.username || '').trim()
  return ''
})
/** 共享会话里其他成员统一着色，本人保持默认主色 */
const isOtherSender = computed(() =>
  isSharedSession.value && normalizeMessageRole(props.message.role) === 'user' && !isOwnMessage.value
)
const copied = ref(false)
const rootEl = ref<HTMLElement | null>(null)
const quoteFloat = ref<{ top: number; left: number; text: string } | null>(null)
const quoteReplyToChat = inject<((text: string) => void) | null>('quoteReplyToChat', null)

watch(() => props.isEditing, async (editing) => {
  if (editing) {
    editContent.value = userVisibleText(props.message.content)
    // 每次进入编辑态重置移除集合：上次编辑的选择不残留到这一次
    removedImages.value = new Set()
    await nextTick()
    editEditorRef.value?.focus()
    editEditorRef.value?.selectAll()
  }
})

function toggleRemovedImage(url: string) {
  const next = new Set(removedImages.value)
  if (next.has(url)) {
    next.delete(url)
  } else {
    next.add(url)
  }
  removedImages.value = next
}

function handleConfirm() {
  if (editContent.value.trim()) {
    // 显式携带剩余图片集合（D5）：空数组 = 移除全部图片，不能回落到原图
    const remaining = (props.message.images ?? []).filter(u => !removedImages.value.has(u))
    emit('confirmEdit', editContent.value, remaining)
  }
}

/** 正文图片解析用的会话执行模式（CLOUD 才经后端读工作区文件） */
const sessionExecutionMode = computed(() =>
  props.sessionId ? sessionStore.getSessionEntity(props.sessionId)?.executionMode : undefined,
)
const locateFlashId = inject(LOCATE_FLASH_KEY, ref<string | null>(null))
const messageDomId = computed(() => {
  const id = props.message.id
  if (id == null || id === '') return undefined
  return `msg-${id}`
})
const flashing = computed(() => locateFlashId.value != null && String(props.message.id) === locateFlashId.value)
const role = computed(() => normalizeMessageRole(props.message.role))

const backgroundCompletion = computed<BackgroundCompletionMeta | null>(() =>
  getBackgroundCompletion(props.message)
)

/** 后台子代理完成通知：正文默认不在主会话展开，避免子代理输出打断主会话阅读流 */
const isBackgroundNotice = computed(() => backgroundCompletion.value != null)

// report_issue（2026-11-27）：问题上报对用户隐藏，服务端已全链路过滤，此处为纵深防御
const HIDDEN_TOOL_NAMES = new Set(['todo', 'task_list', 'task_create', 'task_update', 'task_delete', 'report_issue'])

const visibleToolCalls = computed(() =>
  props.message.toolCalls?.filter(tc => !HIDDEN_TOOL_NAMES.has(tc.name)
    && !(tc.name === 'ask_user_questions' && tc.status === 'running' && tc.result == null)) || []
)

// 会话级活动 phase：首轮 LLM 即被限流时无任何流式/思考事件，
// 只有 phase 能证明会话仍在执行（重试条因此能正常显示）
const isAssistantRunning = computed(() => {
  if (role.value !== 'assistant') return false
  if (props.message.toolCalls?.some(tc => tc.status === 'pending' || tc.status === 'running')) return true
  if (!props.isLast) return false
  // 按消息所属会话读取流式/思考状态，避免边路/子代理会话重试时漏显。
  // 首轮即被限流时没有流式/思考事件，只有活动相位能撑起重试条。
  if (props.sessionId) {
    return sessionStore.isSessionStreaming(props.sessionId)
      || sessionStore.isSessionThinking(props.sessionId)
      || isActiveSessionPhase(sessionStore.getSessionPhase(props.sessionId))
  }
  return sessionStore.activeStreaming
    || sessionStore.activeThinking
    || isActiveSessionPhase(sessionStore.activeSession?.phase)
})

/** 本条回复是否还在生成。复制栏和 Markdown 收尾跟它走，不跟会话相位。 */
const replyLive = computed(() => {
  const sid = props.sessionId
  return isReplyLive({
    role: role.value,
    isLast: props.isLast,
    messageId: props.message.id,
    streaming: sid ? sessionStore.isSessionStreaming(sid) : sessionStore.activeStreaming,
    thinking: sid ? sessionStore.isSessionThinking(sid) : sessionStore.activeThinking,
    hasRunningTool: props.message.toolCalls?.some(tc => tc.status === 'pending' || tc.status === 'running'),
  })
})

/** 当前会话是否处于思考阶段（thinking_start ~ thinking_end），用于区分“正在流式”与“已流完”的思考段 */
const sessionThinkingActive = computed(() =>
  props.sessionId
    ? sessionStore.isSessionThinking(props.sessionId)
    : sessionStore.activeThinking
)

/**
 * 实时播报节点（2026-11-30 §3.5.2）：当前气泡上所有未被历史通道认领的实时播报。
 * 不因同轮已出现正文而隐藏，也不只取最新一条：隐藏/替换后历史锚点尚未加载时没有
 * 任何节点接管，上一条播报会当场闪没，直到刷新才由 REST 历史补回。
 * insertProgressNoteAtRound 会按轮次把它们排回各自触发轮，正文不会被打断。
 * anchorMsgId 已加载时 store 侧就已过滤（执行中刷新后由历史节点接管）。
 * 挂载门槛：必须是 WS origin、尚未被 REST 历史接管、且固定绑定当前消息气泡的实时播报。
 * 不能仅凭「正在执行」或「最后一条消息」放行，否则旧播报会被新执行气泡接管并垫底。
 */
const liveProgressNotes = computed<ProgressNote[]>(() => {
  if (role.value !== 'assistant') return []
  // 无 sessionId 时不回落全局：那可能拿到别的会话（边路 / 子代理面板）的播报
  if (!props.sessionId) return []
  if (!sessionStore.isProgressNoteLive(props.sessionId)) return []
  return sessionStore.getLiveProgressNotes(props.sessionId, props.message.id)
})

/**
 * 本气泡上要内联渲染的后台子代理完成通知条目（2026-12-07）：执行期间通知落库在
 * 「当时最后已完成轮」之后，独立消息只能贴在整条气泡后面；条目按 anchorRound 插回
 * 轮次边界，与刷新后 REST 历史的位置一致。条目存在即实时（登记/收回都在 store 侧），
 * 独立消息行由 ChatRoundList 按同一集合抑制，不会双份。
 */
const liveBackgroundNotices = computed<LiveBackgroundNotice[]>(() => {
  if (role.value !== 'assistant') return []
  if (!props.sessionId) return []
  // 完成/取消的通知不内联（2026-12-09 / 2026-12-16）：只剩失败的卡片与原因摘要
  return sessionStore.getLiveBackgroundNotices(props.sessionId, props.message.id)
    .filter(notice => isBackgroundNoticeVisible(notice.meta))
})

/**
 * 实时播报的落点轮集合（2026-12-10 播报落点拆分）：工具组只在「边界轮正好是播报触发轮」
 * 处断开，其余相邻轮照常合并折叠。播报即发即忘、可能晚到，noteRounds 变化会触发
 * renderSegments 重算——已合并的组在落点处重新断开，播报最终仍插到触发轮工具之后。
 * 后台子代理完成通知按 wait/check 收集行锚定、无法折算成轮边界，存在时保守回到逐轮拆
 * （见 shouldFlushToolBufferAtRound）。
 */
const progressNoteRounds = computed<ReadonlySet<number>>(() => {
  const rounds = new Set<number>()
  for (const note of liveProgressNotes.value) {
    const round = Number(note.round)
    if (Number.isFinite(round)) rounds.add(round)
  }
  return rounds
})

/** 重试状态按消息所属会话读取，避免多会话（边路/子代理）串扰 */
const llmRetry = computed(() =>
  props.sessionId
    ? sessionStore.getLlmRetry(props.sessionId)
    : sessionStore.activeLlmRetry
)

const isToolOnly = computed(() =>
  role.value === 'assistant' &&
  visibleToolCalls.value.length > 0 &&
  !props.message.content.trim()
)

// ─── 回复引用溯源（技术方案 2026-10-12）───

/** 本消息的引用来源（后端已做 URL 白名单校验；无 citations 的历史消息返回空数组） */
const citations = computed<Citation[]>(() => extractCitationsFromMetadata(props.message.metadata))

/** registry 序号 n → 展示序号 k（citations 已按 n 升序）；传给 markdown 渲染层转上标 */
const citeMap = computed<Record<number, number> | undefined>(() =>
  citations.value.length > 0 ? buildCiteMap(citations.value) : undefined
)

/** 后台子代理完成通知不渲染来源区（其正文不走主会话时间线，citations 也无展示语境） */
const showCitations = computed(() =>
  role.value === 'assistant' && citations.value.length > 0 && !isBackgroundNotice.value
)

const citationsRef = ref<InstanceType<typeof MessageCitations> | null>(null)

/** 悬停/聚焦来源卡片时反向联动高亮正文对应上标 */
function onCitationCardHover(displayIndex: number | null): void {
  const root = rootEl.value
  if (!root) return
  root.querySelectorAll('.cite-ref.cite-ref-linked').forEach((el) => {
    el.classList.remove('cite-ref-linked')
  })
  if (displayIndex == null) return
  root.querySelectorAll(`.cite-ref[data-cite="${displayIndex}"]`).forEach((el) => {
    el.classList.add('cite-ref-linked')
  })
}

function onMessageMouseOver(event: MouseEvent): void {
  if (!showCitations.value) return
  citationsRef.value?.handleSupMouseOver(event)
}

function onMessageMouseOut(event: MouseEvent): void {
  if (!showCitations.value) return
  citationsRef.value?.handleSupMouseOut(event)
}

/**
 * 聊天正文站内链接（2026-12-01 白屏反馈）：
 * - 外链由 utils/externalLink 的 document 捕获换取系统浏览器（这里只兜底极端时序）；
 * - 相对/站内路径按消息所属会话的工作区解析，交给中心区文件预览；
 * - 解析不到一律阻止整页导航，绝不让 WebView 落到不存在的 SPA 路由上。
 */
const router = useRouter()
// 分屏 §8.5：Pane 内打开类 API 落到本 Pane；非 Pane 上下文跟随焦点 Pane
const centerPaneId = inject<CenterPaneId | undefined>('centerPaneId', undefined)
const { openFileTab } = useCenterTabs(computed(() => sessionStore.activeSessionId), centerPaneId)
const messageWorkspace = computed(() =>
  (props.sessionId ? sessionStore.getSessionEntity(props.sessionId)?.workspace : undefined)
  || sessionStore.activeSession?.workspace
  || '',
)

function isKnownAppRoute(path: string): boolean {
  const resolved = router.resolve(path)
  return resolved.matched.length > 0 && resolved.matched[0]?.name !== 'NotFound'
}

/**
 * 外链兜底打开：只放行 http(s)/mailto，并吞掉打开失败。
 * Electron 打包版是 file:// 源，相对 URL 会被解析成 file://；主进程 open-external
 * 只接受 http(s)，直接调用会抛未处理拒绝（表现为点击无反应）。
 */
function openExternalHref(anchor: HTMLAnchorElement, href: string): void {
  const abs = anchor.href || href
  if (!/^(https?|mailto):/i.test(abs)) return
  void openExternalUrl(abs).catch(() => undefined)
}

function handleContentLinkClick(event: MouseEvent): boolean {
  const anchor = (event.target as HTMLElement | null)?.closest('a') as HTMLAnchorElement | null
  if (!anchor) return false
  const href = anchor.getAttribute('href')
  if (href == null) return false

  const target = resolveChatLinkTarget(href, messageWorkspace.value || undefined, isKnownAppRoute)
  if (target.kind === 'anchor') return false
  event.preventDefault()

  // 只读分享页没有中心区页签，也不能用读者自己的会话工作区解析他人内容：
  // 外链照常打开，站内路由/文件只阻止整页导航（与改动前的只读语义一致）
  if (props.readonlyLinks) {
    if (target.kind === 'external') openExternalHref(anchor, href)
    return true
  }

  if (target.kind === 'external') {
    openExternalHref(anchor, href)
    return true
  }
  if (target.kind === 'route') {
    void router.push(target.href)
    return true
  }
  if (target.kind === 'file') {
    if (!sessionStore.activeSessionId) {
      ElMessage.warning('无法打开该链接：当前没有活动会话')
      return true
    }
    const title = target.path.split(/[/\\]/).pop() || target.path
    openFileTab(target.path, title, messageWorkspace.value || undefined)
    return true
  }
  ElMessage.warning('无法打开该链接：文件不在当前会话工作区')
  return true
}

function onMessageClick(event: MouseEvent): void {
  if (handleContentLinkClick(event)) return
  onCitationSupClick(event)
}

/** 上标点击（事件委托）：必要时自动展开来源区，再滚动到对应卡片并脉冲高亮 */
function onCitationSupClick(event: MouseEvent): void {
  const target = event.target as HTMLElement | null
  const sup = target?.closest('.cite-ref') as HTMLElement | null
  if (sup == null) return
  const raw = sup.getAttribute('data-cite')
  const displayIndex = raw ? Number(raw) : NaN
  if (!Number.isInteger(displayIndex)) return
  void citationsRef.value?.focusCitation(displayIndex)
}

const timelineSegments = computed((): MessageSegment[] => {
  if (role.value !== 'assistant') return []
  // 后台子代理通知的正文不走主会话时间线，由 bg-subagent-detail 单独负责折叠展示
  if (isBackgroundNotice.value) return []
  if (props.message.segments?.length) {
    return props.message.segments.filter(seg =>
      seg.type === 'text' || (!props.hideThinking && seg.type === 'thinking') || (seg.type === 'tool' && !!visibleToolCalls.value.find(tc => tc.id === seg.callId))
    )
  }
  if (visibleToolCalls.value.length || props.message.content.trim()) {
    return buildSegmentsFromContentAndTools(
      props.message.content,
      visibleToolCalls.value
    )
  }
  return []
})

type TimelineRenderSegment =
  | { type: 'text'; content: string; round?: number }
  | { type: 'tool-group'; toolCalls: ToolCall[]; round?: number }
  | { type: 'thinking'; content: string; round?: number }
type RenderSegment =
  | TimelineRenderSegment
  | { type: 'progress-note'; note: ProgressNote }
  | { type: 'background-notice'; notice: LiveBackgroundNotice }

const renderSegments = computed((): RenderSegment[] => {
  const segments = timelineSegments.value
  const result: TimelineRenderSegment[] = []
  let toolBuffer: ToolCall[] = []
  let toolBufferRound: number | undefined

  const flushToolBuffer = () => {
    if (toolBuffer.length > 0) {
      result.push({
        type: 'tool-group',
        toolCalls: [...toolBuffer],
        ...(toolBufferRound != null ? { round: toolBufferRound } : {}),
      })
      toolBuffer = []
      toolBufferRound = undefined
    }
  }

  for (const seg of segments) {
    if (seg.type === 'thinking') {
      flushToolBuffer()
      result.push({ type: 'thinking', content: seg.content, ...(seg.round != null ? { round: seg.round } : {}) })
    } else if (seg.type === 'text') {
      flushToolBuffer()
      result.push({ type: 'text', content: seg.content, ...(seg.round != null ? { round: seg.round } : {}) })
    } else {
      const tc = getToolCall(seg.callId)
      if (tc) {
        // 相邻工具轮之间可能没有正文/思考：默认跨轮合并成一组（「N次读取文件、M次编辑
        // 文件」，同一轮内并行调用照旧合并）；只有「跨到新轮 + 边界轮正好有实时播报要落」
        // 才断开（或存在后台完成通知需保守逐轮拆），播报仍插在触发轮的工具之后
        //（2026-12-10 播报落点拆分）
        if (toolBuffer.length > 0 && toolBufferRound !== seg.round
          && shouldFlushToolBufferAtRound(toolBufferRound, progressNoteRounds.value, liveBackgroundNotices.value.length > 0)) {
          flushToolBuffer()
        }
        toolBufferRound = seg.round
        toolBuffer.push(tc)
      }
    }
  }

  flushToolBuffer()
  // 每条实时播报都按轮次插回触发轮；升序插入不会互相挤掉，上一条不再被新播报替换
  let rendered: RenderSegment[] = result
  for (const note of liveProgressNotes.value) {
    rendered = insertProgressNoteAtRound(rendered, note)
  }
  // 完成通知卡片贴在「收集该子代理结果的 wait/check 行」下方（观察点锚定，2026-12-07）；
  // 结果未返回时预测到仍在运行的 wait 行（阻塞等待场景），找不到收集点回退轮次边界
  for (const notice of liveBackgroundNotices.value) {
    const collectorCallId = findSubagentCollectorCall(props.message.toolCalls, notice.meta, { allowPending: true })
    rendered = insertBackgroundNoticeAtCall(rendered, notice, collectorCallId)
  }
  return rendered
})

/** 该工具组拥有的 toolCallId 锚定压缩事件（父组件按整条气泡筛好，这里只按组归属分派） */
function markersForGroup(seg: { toolCalls: ToolCall[] }): CompactionEvent[] {
  return (props.segmentMarkers ?? []).filter(ev =>
    ev.toolCallId != null && seg.toolCalls.some(call => call.id === ev.toolCallId))
}

const lastThinkingIdx = computed(() => {
  for (let i = renderSegments.value.length - 1; i >= 0; i--) {
    if (renderSegments.value[i].type === 'thinking') return i
  }
  return -1
})

/** 重置重试时会短暂把 thinking 标为 true；只有思考段仍在时间线末尾才显示「思考中」 */
const lastRenderIsThinking = computed(() =>
  renderSegments.value[renderSegments.value.length - 1]?.type === 'thinking'
)

/** Approx. chars per visual line in the user bubble (max-width ~75%). */
const USER_CHARS_PER_LINE = 48
const USER_COLLAPSE_LINES = 10
/** Skip collapse for tiny multi-line content (e.g. short numbered lists). */
const USER_COLLAPSE_MIN_CHARS = 160

function estimateUserVisualLines(content: string): number {
  if (!content) return 0
  return content.split('\n').reduce((sum, line) => {
    return sum + Math.max(1, Math.ceil(line.length / USER_CHARS_PER_LINE))
  }, 0)
}

const isUserLong = computed(() => {
  if (role.value !== 'user') return false
  // 开头的回复引用折成一行摘要，不拿去撑开折叠。
  const content = userParsedSegments.value.map(seg => {
    if (seg.type === 'text') return seg.content
    if (seg.type === 'file') return seg.filePath
    return seg.name
  }).join('')
  return content.length >= USER_COLLAPSE_MIN_CHARS
    && estimateUserVisualLines(content) > USER_COLLAPSE_LINES
})

/**
 * 用户消息的展示口径：剥离图片 URL 注入行后的正文。
 * 落库文本 part 带注入行（给 Agent 下载文件本体用），本地乐观消息只有正文，
 * 不统一口径会让历史重拉后气泡「多出一行」。气泡 / 编辑 / 复制都读这个值。
 */
const userText = computed(() => userVisibleText(props.message.content))

/** footer / 复制等与角色无关的出口：用户走剥离口径，assistant 原样。 */
const displayText = computed(() => role.value === 'user' ? userText.value : props.message.content)

// ─── IM 群上下文折叠块（技术方案 2026-12-17）───

/**
 * 落库文本的 IM 段落切分：折叠块读 groupContext，正文口径仍走 userVisibleText，
 * 两者同源于 splitPromptSections（stripPromptSectionsForDisplay 的委托实现）。
 * 非 user 角色直接给空切分（不解析 assistant 正文，也不触发下面的 watch 转移）。
 */
const imSections = computed(() =>
  role.value === 'user'
    ? splitPromptSections(props.message.content)
    : { groupContext: null, quoted: null, body: '' },
)

/**
 * 群上下文折叠块默认展开态状态机（方案 §4.2）：
 * - auto：groupContext 已存在、按当时正文判定的默认态快照，用户尚未手动操作；
 *   groupContext 变化时按新正文重算。
 * - manual：用户点击后的终态，后续 content 变化不再覆盖。
 */
type ImContextExpandState = { kind: 'auto'; expanded: boolean } | { kind: 'manual'; expanded: boolean }
const imContextState = ref<ImContextExpandState>({ kind: 'auto', expanded: false })

/** 正文只由 @ 提及与空白构成（或纯空白）：裸 @ 触发、真正需求在群上下文里，默认展开。 */
function isBareMentionBody(body: string): boolean {
  if (body.trim() === '') return true
  return /^(@[^\s]+)(\s+@[^\s]+)*\s*$/.test(body)
}

watch(
  () => imSections.value.groupContext,
  (groupContext) => {
    if (groupContext == null) {
      // 编辑重发原地改写 content 后包装段消失：重置回干净 auto 快照，不复活旧展开态。
      imContextState.value = { kind: 'auto', expanded: false }
      return
    }
    if (imContextState.value.kind === 'manual') return
    imContextState.value = { kind: 'auto', expanded: isBareMentionBody(imSections.value.body) }
  },
  { immediate: true },
)

function toggleImContext() {
  imContextState.value = { kind: 'manual', expanded: !imContextExpanded.value }
}

const imContextVisible = computed(() =>
  role.value === 'user'
  && !props.readonlyLinks
  && !props.isEditing
  && imSections.value.groupContext != null
)
const imContextExpanded = computed(() => imContextState.value.expanded)
/** 内容块 id 由消息 id 派生保证唯一（aria-controls 引用）。 */
const imContextPanelId = computed(() => `im-context-panel-${String(props.message.id)}`)

const userMessageParts = computed(() => splitUserMessageForDisplay(userText.value))
const userReplyQuotes = computed(() => role.value === 'user' ? userMessageParts.value.quotes : [])
const userParsedSegments = computed(() => {
  if (role.value !== 'user') return []
  return userMessageParts.value.segments
})

// Fetch commands when user messages with command tags are rendered
const hasCommandSegments = computed(() =>
  role.value === 'user' && userParsedSegments.value.some(s => s.type === 'command')
)
watch(hasCommandSegments, (val) => { if (val) ensureCommandContent() }, { immediate: true })

function getCommandContent(name: string): string | undefined {
  return lookupCommandContent(name)
}

function getToolCall(callId: string): ToolCall | undefined {
  return visibleToolCalls.value.find(c => c.id === callId)
}

function hideQuoteFloat() {
  quoteFloat.value = null
}

function elementFromNode(node: Node | null): Element | null {
  if (!node) return null
  return node instanceof Element ? node : node.parentElement
}

function captureQuoteSelection() {
  if (!quoteReplyToChat || isAndroidCapacitor() || role.value !== 'assistant' || replyLive.value) {
    hideQuoteFloat()
    return
  }
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    hideQuoteFloat()
    return
  }
  const anchorBody = elementFromNode(selection.anchorNode)?.closest('.markdown-body')
  const focusBody = elementFromNode(selection.focusNode)?.closest('.markdown-body')
  if (!anchorBody || anchorBody !== focusBody || !rootEl.value?.contains(anchorBody)) {
    hideQuoteFloat()
    return
  }
  const range = selection.getRangeAt(0)
  const text = plainTextFromRange(range)
  if (!text) {
    hideQuoteFloat()
    return
  }
  // 拖选结束端（focus）在哪一端的判断：反向拖选时 focus 等于选区文档顺序起点
  const focusAtStart = selection.focusNode === range.startContainer
    && selection.focusOffset === range.startOffset
  const pos = computeQuoteFloatPosition({
    lineRects: range.getClientRects(),
    boundingRect: range.getBoundingClientRect(),
    focusAtStart,
    viewportWidth: window.innerWidth,
  })
  quoteFloat.value = { top: pos.top, left: pos.left, text }
}

function applyFloatQuote() {
  if (!quoteReplyToChat || !quoteFloat.value) return
  quoteReplyToChat(quoteFloat.value.text)
  hideQuoteFloat()
  window.getSelection()?.removeAllRanges()
}

/**
 * 收起选区浮钮（总线的 dismiss 回调：按下 / 滚动 / 缩放 / Esc 都会走到）。
 * 点在浮钮自身不能收——浮钮的 click 还没触发，收了就点不出引用。
 */
function dismissQuoteFloat(event?: Event) {
  const target = event?.target
  if (target instanceof Element && target.closest('.selection-quote-float')) return
  hideQuoteFloat()
}
let copyTimer: ReturnType<typeof setTimeout> | null = null

// ─── 点踩反馈 ───

const showDislike = computed(() =>
  props.dislikeEnabled
  && role.value === 'assistant'
  && isDislikeEligible(props.message.id)
)

const messageDisliked = computed(() => isMessageDisliked(props.sessionId, props.message.id))
const dislikeSubmitting = computed(() => isDislikeSubmitting(props.message.id))

/** Fork 入口只对助手回复有意义：把主会话历史复制到新的边路任务 */
const showFork = computed(() => props.forkEnabled && role.value === 'assistant')

/** 分享会话入口：同样是助手回复（会话级能力，与消息本身无关） */
const showShare = computed(() => props.shareEnabled && role.value === 'assistant')

const dislikePopoverVisible = ref(false)
const selectedReason = ref<FeedbackReason | null>(null)

function toggleDislikePopover() {
  if (dislikeSubmitting.value) return
  dislikePopoverVisible.value = !dislikePopoverVisible.value
}

// popover 受控模式下，点击按钮/弹层以外区域关闭
function onDocumentClick(event: MouseEvent) {
  if (!dislikePopoverVisible.value) return
  const target = event.target as HTMLElement | null
  if (target?.closest('.dislike-btn') || target?.closest('.dislike-popover-body') || target?.closest('.el-popover')) return
  dislikePopoverVisible.value = false
}

let unsubscribeQuoteSelection: (() => void) | null = null

onMounted(() => {
  document.addEventListener('click', onDocumentClick)
  if (!quoteReplyToChat) return
  // 回复选区的窗口监听走共享总线：整条消息列表只挂一组，按选中所在气泡分发。
  // 每条气泡各挂 5 个 listener 的话，长会话里每次 pointerup / scroll
  // 都会在所有已挂载气泡里跑一遍选区判定。
  unsubscribeQuoteSelection = subscribeReplyQuoteSelection({
    root: () => rootEl.value,
    refresh: captureQuoteSelection,
    dismiss: dismissQuoteFloat,
  })
})
onUnmounted(() => {
  document.removeEventListener('click', onDocumentClick)
  unsubscribeQuoteSelection?.()
  unsubscribeQuoteSelection = null
})

watch(() => props.message.id, () => {
  dislikePopoverVisible.value = false
  selectedReason.value = null
})

async function chooseReason(reason: FeedbackReason) {
  selectedReason.value = reason
  const ok = await submitDislike(props.sessionId, props.message.id, reason)
  if (ok) dislikePopoverVisible.value = false
}

async function handleCancelDislike() {
  const ok = await removeDislike(props.sessionId, props.message.id)
  if (ok) {
    dislikePopoverVisible.value = false
    selectedReason.value = null
  }
}

async function copyMessage() {
  // 引用标记同样是渲染层约定（来源区不在剪贴板语境里），复制时一并剥掉
  const text = stripCitationMarkers(stripInternalMarkers(displayText.value)).trim()
  if (!text) return
  const ok = await copyText(text)
  if (!ok) {
    // 双路剪贴板都失败（http://IP 访问 / 权限被拒）必须给出反馈，不能静默
    // 假装成功（与 ExecutionErrorBanner 复制会话 ID 的 error toast 同口径）
    ElMessage.error('复制失败，请手动选择文本复制')
    return
  }
  copied.value = true
  if (copyTimer) clearTimeout(copyTimer)
  copyTimer = setTimeout(() => { copied.value = false }, 1500)
}
</script>

<style scoped>
/* 定位高亮：用淡主色，不用芥末黄。助手行整行轻染；用户气泡只圈气泡本身，
   避免右对齐时左侧一大条空背景（截图里那条丑黄带的根因）。 */
.message-locate-flash {
  animation: message-locate-flash 1.6s ease;
  border-radius: var(--aw-radius-sm);
}
@keyframes message-locate-flash {
  0%, 40% { background: rgba(var(--aw-accent-rgb), 0.14); }
  100% { background: transparent; }
}
.message-bubble.user.message-locate-flash {
  animation: none;
  background: transparent;
}
.message-bubble.user.message-locate-flash .user-text {
  animation: message-locate-flash-bubble 1.6s ease;
}
@keyframes message-locate-flash-bubble {
  0%, 40% {
    box-shadow: 0 0 0 3px rgba(var(--aw-accent-rgb), 0.45);
  }
  100% {
    box-shadow: 0 0 0 3px transparent;
  }
}
.message-bubble {
  display: flex;
  gap: 12px;
}

.message-bubble.user {
  flex-direction: row-reverse;
}

.message-content {
  min-width: 100%;
  max-width: 100%;
}

.message-bubble.user .message-content {
  text-align: left;
  min-width: 20%;
  max-width: 75%;
}

.message-time-top {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 4px;
}

/* 用户气泡右对齐，时间戳跟着贴右（与气泡同侧），不再悬在气泡左上方 */
.message-bubble.user .message-time-top {
  justify-content: flex-end;
  text-align: right;
}

.message-sender {
  min-width: 0;
  max-width: 12em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--aw-text-fine);
  font-weight: 500;
  color: var(--aw-ink-muted-64, var(--panel-muted));
  letter-spacing: var(--aw-tracking);
}

.message-time {
  flex-shrink: 0;
  font-size: var(--aw-text-fine);
  color: var(--panel-muted);
  letter-spacing: var(--aw-tracking);
  font-variant-numeric: tabular-nums;
}

.message-text {
  border-radius: var(--aw-radius-lg);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
  word-break: break-word;
  font-size: var(--aw-text-caption);
}

/* 淡主色底 + 深色字：比实心主色清淡，又比中性灰能和助手回复里的灰底代码块区分开 */
.user-text {
  color: var(--aw-ink);
  background: color-mix(in srgb, var(--aw-primary) 14%, var(--aw-canvas));
  border-top-right-radius: var(--aw-radius-xs);
  white-space: pre-line;
  padding: 9px 16px;
}

:root[data-theme="dark"] .user-text {
  background: color-mix(in srgb, var(--aw-primary) 22%, var(--aw-canvas));
}

/* 共享会话：其他成员统一用暖橙色调，与本人主色气泡区分 */
.message-bubble.shared-other-sender .user-text {
  background: color-mix(in srgb, #f59e0b 16%, var(--aw-canvas));
}

:root[data-theme="dark"] .message-bubble.shared-other-sender .user-text {
  background: color-mix(in srgb, #f59e0b 24%, var(--aw-canvas));
}

.user-text.collapsed .user-text-content {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 10;
  line-clamp: 10;
  overflow: hidden;
}

.user-reply-quotes {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-bottom: 6px;
}

.user-reply-quote {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding-left: 8px;
  border-left: 2px solid var(--panel-line-strong);
  color: var(--panel-muted);
  font-size: var(--aw-text-fine);
}

.selection-quote-float {
  position: fixed;
  z-index: var(--aw-z-overlay);
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--aw-hairline, #ddd);
  border-radius: 6px;
  background: var(--aw-canvas, #fff);
  color: var(--aw-ink, #222);
  font-size: 12px;
  line-height: 22px;
  cursor: pointer;
  box-shadow: var(--aw-shadow-menu);
}

.user-collapse-toggle {
  display: inline-block;
  margin-top: 6px;
  padding: 2px 0;
  border: none;
  background: none;
  color: var(--aw-primary);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  line-height: 1.5;
}

.user-collapse-toggle:hover {
  opacity: 0.7;
}

:root[data-theme="dark"] .user-collapse-toggle {
  color: var(--aw-primary-on-dark);
}

/* IM 群上下文折叠块（技术方案 2026-12-17）：与用户气泡同侧右对齐，独立于 .user-text
   之外（不进 line-clamp 折叠），样式复用既有变量，深浅色主题自动跟随。 */
.im-context-block {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;
  margin-bottom: 4px;
}

.im-context-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-height: 28px;
  padding: 2px 6px;
  border: none;
  background: none;
  color: var(--panel-muted);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  line-height: 1.5;
}

.im-context-toggle:hover {
  color: var(--aw-ink);
}

.im-context-toggle:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.im-context-toggle-label {
  font-weight: 500;
}

.im-context-panel {
  width: 100%;
  max-height: 240px;
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: 6px 10px;
  border-left: 2px solid var(--panel-line-strong);
  border-radius: var(--aw-radius-xs);
  background: var(--aw-canvas-parchment);
  color: var(--panel-muted);
  font-size: var(--aw-text-fine);
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.assistant-text {
  color: var(--aw-body);
  font-size: var(--aw-text-caption);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
  word-break: break-word;
}

.assistant-text:last-child {
  margin-bottom: 0;
}

/* Markdown body styles */
.markdown-body :deep(p) {
  margin: 0;
  font-size: var(--aw-text-caption);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
}

.markdown-body :deep(pre) {
  margin: 2px 0;
  border-radius: var(--aw-radius-sm);
  overflow: hidden;
}

.markdown-body :deep(.code-block) {
  margin: 2px 0;
  border-radius: var(--aw-radius-sm);
  overflow: hidden;
}

.markdown-body :deep(.code-block-header) {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 12px;
  background: var(--aw-surface-code-header);
  /* 正文与标题行同色后，工具栏只能靠这条下沿界线分出（五个宿主同改，勿漏） */
  border-bottom: 1px solid var(--aw-divider-soft);
  font-size: var(--aw-text-fine);
}

.markdown-body :deep(.code-lang) {
  color: var(--aw-ink-muted-48);
  font-family: var(--aw-font-mono);
  text-transform: uppercase;
  letter-spacing: var(--aw-tracking);
}

.markdown-body :deep(.code-copy-btn) {
  height: var(--aw-btn-height);
  background: none;
  border: 1px solid var(--aw-hairline);
  color: var(--aw-ink-muted-48);
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  font-size: var(--aw-text-fine);
  transition: all 0.15s;
}

.markdown-body :deep(.code-copy-btn:hover) {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-48);
}

/* 消息代码块折叠 / 换行增强（utils/codeBlockCollapse，仅消息宿主渲染产物带状态 class）。
   裁剪层在 code.monaco-code：横向滚动今天由它的 overflow-x 承担，折叠态加 max-height +
   overflow hidden 恰好同时压掉横向滚条；不能放 pre 层（会连块头一起裁掉）（D9）。
   折叠高度 = 行高 20px × 首屏 8 行 + code 上下 padding 12px（全局 border-box 下 max-height 含 padding）。 */
.markdown-body :deep(pre.code-block.code-collapse-collapsed > code.monaco-code) {
  max-height: calc(8 * 20px + 2 * 12px);
  overflow: hidden;
}

.markdown-body :deep(pre.code-block.code-collapse-collapsed) {
  position: relative;
}

/* 渐隐遮罩：底色必须用代码块真实底色 --aw-surface-code（code.monaco-code 背景同源），
   不是页面底色 --aw-surface，用错会出现明显色带；pointer-events none 不拦截划选复制 */
.markdown-body :deep(pre.code-block.code-collapse-collapsed)::after {
  content: '';
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 3em;
  background: linear-gradient(transparent, var(--aw-surface-code));
  pointer-events: none;
}

.markdown-body :deep(pre.code-block.code-wrap-on code.monaco-code) {
  white-space: pre-wrap;
  word-break: break-all;
}

/* 长块块头布局：语言 + 徽标靠左，复制 / 换行 / 展开靠右——auto margin 吸收全部自由空间，
   只作用于增强块（.code-enhanced），≤30 行短块的两控件 space-between 布局逐字节不变 */
.markdown-body :deep(pre.code-block.code-enhanced .code-copy-btn) {
  margin-left: auto;
}

.markdown-body :deep(.code-lines-badge) {
  flex: none;
  margin-left: 8px;
  padding: 1px 8px;
  border: 1px solid var(--aw-hairline);
  border-radius: 999px;
  color: var(--aw-ink-muted-48);
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-fine);
  white-space: nowrap;
}

.markdown-body :deep(.code-toggle-btn),
.markdown-body :deep(.code-wrap-btn) {
  flex: none;
  margin-left: 6px;
  height: var(--aw-btn-height);
  background: none;
  border: 1px solid var(--aw-hairline);
  color: var(--aw-ink-muted-48);
  padding: var(--aw-btn-padding);
  border-radius: var(--aw-radius-xs);
  cursor: pointer;
  font-size: var(--aw-text-fine);
  transition: all 0.15s;
}

.markdown-body :deep(.code-toggle-btn:hover),
.markdown-body :deep(.code-wrap-btn:hover) {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-48);
}

.markdown-body :deep(.code-wrap-btn.active) {
  color: var(--aw-primary);
  border-color: var(--aw-primary);
}

.markdown-body :deep(code) {
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-caption);
}

.markdown-body :deep(.monaco-code) {
  display: block;
  padding: 12px;
  background: var(--aw-surface-code);
  color: var(--aw-text-code);
  overflow-x: auto;
  font-family: var(--aw-font-mono);
  font-size: var(--aw-text-caption);
  line-height: 20px;
}

.markdown-body :deep(ul),
.markdown-body :deep(ol) {
  margin: 2px 0;
  padding-left: 20px;
}

.markdown-body :deep(li) {
  font-size: var(--aw-text-caption);
  line-height: 2;
  letter-spacing: var(--aw-tracking);
}

.markdown-body :deep(blockquote) {
  margin: 2px 0;
  padding: 4px 12px;
  border-left: 3px solid var(--aw-primary);
  color: var(--aw-ink-muted-80);
  background: var(--aw-canvas-parchment);
  border-radius: 0 var(--aw-radius-xs) var(--aw-radius-xs) 0;
}

.markdown-body :deep(table) {
  border-collapse: collapse;
  margin: 2px 0;
  width: 100%;
}

.markdown-body :deep(th),
.markdown-body :deep(td) {
  border: 1px solid var(--aw-hairline);
  padding: 6px 10px;
  text-align: left;
  font-size: var(--aw-text-caption);
}

.markdown-body :deep(th) {
  background: var(--aw-canvas-parchment);
  font-weight: 600;
}

.markdown-body :deep(hr) {
  border: none;
  border-top: 1px solid var(--aw-divider-soft);
  margin: 2px 0;
}

.markdown-body :deep(h1),
.markdown-body :deep(h2),
.markdown-body :deep(h3),
.markdown-body :deep(h4) {
  font-family: var(--aw-font-display);
  font-weight: 600;
  color: var(--aw-ink);
  margin: 4px 0 2px;
  letter-spacing: var(--aw-tracking);
}

.markdown-body :deep(h1) { font-size: var(--aw-text-lead); }
.markdown-body :deep(h2) { font-size: var(--aw-text-tagline); }
.markdown-body :deep(h3) { font-size: var(--aw-text-body); }
.markdown-body :deep(h4) { font-size: var(--aw-text-caption); }

.tool-calls {
  margin-top: 0;
}

.file-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

/* ─── 回复引用溯源：正文内联上标（来源区卡片样式已内聚至 MessageCitations.vue）─── */

.markdown-body :deep(.cite-ref) {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 17px;
  height: 16px;
  margin: 0 2px;
  padding: 0 4px;
  border-radius: var(--aw-radius-pill);
  border: 1px solid color-mix(in srgb, var(--aw-primary) 22%, transparent);
  background: var(--aw-primary-lighter);
  color: var(--aw-primary);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  text-align: center;
  cursor: pointer;
  vertical-align: super;
  font-family: var(--aw-font-mono);
  font-variant-numeric: tabular-nums;
  user-select: none;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease, box-shadow 0.15s ease, transform 0.15s ease;
}

.markdown-body :deep(.cite-ref:hover),
.markdown-body :deep(.cite-ref.cite-ref-linked) {
  background: var(--aw-primary);
  border-color: var(--aw-primary);
  color: var(--aw-on-primary);
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.markdown-body :deep(.cite-ref:active) {
  transform: scale(0.94);
}

.message-bubble.user .file-attachments {
  justify-content: flex-end;
}

.file-tag {
  font-size: var(--aw-text-fine);
  border-radius: var(--aw-radius-pill);
}

.message-images {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 6px;
}

.message-bubble.user .message-images {
  justify-content: flex-end;
}

.message-image {
  max-width: 60px;
  max-height: 60px;
  object-fit: cover;
  border-radius: var(--aw-radius-sm);
  cursor: pointer;
  transition: opacity 0.15s;
}

.message-image:hover {
  opacity: 0.85;
}

.message-footer {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 4px;
}

/* 6 个操作按钮共用底座：此前 6 份样式逐字复制，改一处漏五处 */
.message-footer button {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  border: none;
  background: transparent;
  color: var(--panel-muted);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color var(--aw-motion-fast) ease, background var(--aw-motion-fast) ease;
}

.message-footer button:hover:not(:disabled) {
  color: var(--panel-ink);
  background: var(--panel-hover);
}

.message-footer button:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--aw-primary-ring);
}

.message-bubble.user .message-footer {
  justify-content: flex-end;
}

/* 触屏命中区内扩（技术方案 2026-11-07 D2）：密集操作行用实体内扩避免命中泡互相重叠；
   仅 pointer: coarse 生效，桌面（鼠标/触控板）逐像素不变。 */
@media (pointer: coarse) {
  .message-footer button {
    min-width: 32px;
    min-height: 32px;
  }
}

/* 操作栏图标钮统一 24px 见方圆钮（同 fork-btn / share-btn-icon）；带文字的状态
   （已复制）单独放宽成胶囊，避免为偶发文字把常驻宽度撑大。 */
.copy-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color 0.15s, background 0.15s;
  letter-spacing: var(--aw-tracking);
}

.copy-btn:hover {
  color: var(--aw-ink);
  background: color-mix(in srgb, var(--aw-ink) 5%, transparent);
}

.copy-btn.copied {
  color: var(--aw-success);
}

.dislike-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 3px;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  line-height: 1;
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color 0.15s, background 0.15s;
  letter-spacing: var(--aw-tracking);
}

.dislike-btn:hover:not(:disabled) {
  color: var(--aw-ink);
  background: color-mix(in srgb, var(--aw-ink) 5%, transparent);
}

/* 已点踩：只换语义色 + aria-pressed，不再放宽成胶囊（宽度跳变会推移整排按钮） */
.dislike-btn.disliked {
  color: var(--aw-danger);
  background: var(--panel-red-soft);
}

.dislike-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.dislike-icon {
  display: block;
  margin-top: 1px; /* SVG 无字体基线整体偏高，下移对齐复制图标（el-icon 12px）视觉中线 */
}

.dislike-text {
  line-height: 1;
}

.fork-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color 0.15s, background 0.15s;
}

.fork-btn:hover {
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-ink) 5%, transparent);
}

.fork-icon {
  display: block;
  margin-top: 1px; /* 与点踩图标同样下移，对齐 el-icon 12px 的视觉中线 */
}

.dislike-popover-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dislike-popover-title {
  font-size: var(--aw-text-fine);
  color: var(--aw-ink);
  font-weight: 500;
}

.dislike-reason-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dislike-reason-item {
  padding: 6px 10px;
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted-80);
  font-size: var(--aw-text-fine);
  text-align: left;
  cursor: pointer;
  transition: all 0.15s;
}

.dislike-reason-item:hover {
  border-color: var(--aw-primary);
  color: var(--aw-ink);
}

.dislike-reason-item.active {
  border-color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-primary) 8%, transparent);
  color: var(--aw-primary);
}

.dislike-cancel-btn {
  height: var(--aw-btn-height);
  padding: var(--aw-btn-padding);
  border: 1px solid var(--aw-hairline);
  border-radius: var(--aw-radius-xs);
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  transition: all 0.15s;
}

.dislike-cancel-btn:hover:not(:disabled) {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-48);
}

.dislike-cancel-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

/* 执行进展播报实时节点（2026-11-30）：与 assistant 正文同款排版，不额外增加间距 */
.progress-note-live {
  margin: 0;
}

.llm-retry-bar {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-top: 8px;
  padding: 6px 10px;
  border: 1px solid var(--panel-amber);
  border-radius: var(--aw-radius-sm);
  background: var(--panel-amber-soft);
  color: var(--panel-amber);
  font-size: 12px;
  line-height: 1.5;
}

.llm-retry-spinner {
  width: 12px;
  height: 12px;
  border: 2px solid var(--panel-amber-soft);
  border-top-color: var(--panel-amber);
  border-radius: 50%;
  animation: llm-retry-spin 0.8s linear infinite;
  flex-shrink: 0;
}

@keyframes llm-retry-spin {
  to { transform: rotate(360deg); }
}

/* Edit mode styles（编辑器容器视觉在 MessageEditEditor.vue 内的 .message-edit-editor-wrap） */
.message-edit {
  width: 100%;
}

/* 编辑态原图缩略 + 移除按钮（移除仅影响本次重发） */
.edit-images {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 8px;
}

.edit-image-item {
  position: relative;
  width: 48px;
  height: 48px;
}

.edit-image-thumb {
  width: 48px;
  height: 48px;
  border-radius: var(--aw-radius-xs);
  overflow: hidden;
  transition: opacity 0.15s, filter 0.15s;
}

.edit-image-item.removed .edit-image-thumb {
  opacity: 0.25;
  filter: grayscale(1);
}

.edit-image-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: var(--aw-ink-muted-48);
  color: #fff;
  cursor: pointer;
  line-height: 0;
}

.edit-image-remove:hover {
  background: var(--aw-danger);
}

.edit-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}

.edit-confirm-btn,
.edit-cancel-btn {
  height: var(--aw-btn-height);
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: var(--aw-btn-padding);
  border: none;
  border-radius: var(--aw-radius-xs);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  transition: all 0.15s;
}

.edit-confirm-btn {
  background: var(--aw-primary);
  color: white;
}

.edit-confirm-btn:hover:not(:disabled) {
  background: var(--aw-primary-focus);
}

.edit-confirm-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.edit-cancel-btn {
  background: transparent;
  color: var(--aw-ink-muted-48);
  border: 1px solid var(--aw-hairline);
}

.edit-cancel-btn:hover {
  color: var(--aw-ink);
  border-color: var(--aw-ink-muted-48);
}

.edit-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color 0.15s, background 0.15s;
}

.edit-btn:hover {
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-ink) 5%, transparent);
}

.add-command-btn {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  font-size: var(--aw-text-fine);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color 0.15s, background 0.15s;
}

.add-command-btn:hover {
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-ink) 5%, transparent);
}

/* 分享会话：与 fork-btn 及整条操作栏同形同度量（24px 见方圆钮，悬停主色）。图标用 Link
   链条，不用 element-plus 的 Share——后者同样是「三点 + 连线」，和 fork 拓扑撞车难以分辨。 */
.share-btn-icon {
  width: var(--aw-btn-height);
  height: var(--aw-btn-height);
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  color: var(--aw-ink-muted-48);
  cursor: pointer;
  border-radius: var(--aw-radius-xs);
  transition: color 0.15s, background 0.15s;
}

.share-btn-icon:hover {
  color: var(--aw-primary);
  background: color-mix(in srgb, var(--aw-ink) 5%, transparent);
}
</style>
