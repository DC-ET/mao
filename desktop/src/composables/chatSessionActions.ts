import { ElMessage, ElMessageBox } from 'element-plus'
import { api } from '../api'
import { useSessionStore } from '../stores/session'
import { useStreamWS } from './useStreamWS'
import { readInboundQueueSnapshot } from '../utils/queue-view'
import { collectLocalUnsyncedSkills } from '../utils/localSkills'
import { collectAgentsMdContent } from '../utils/agentsMd'
import { normalizeMessageRole, type ChatMessage } from '../types/chat'

/** 拉取会话待发送队列（取消后的状态回填等场景只有 sessionId，没有输入框上下文） */
export async function fetchSessionQueue(sessionId: string): Promise<void> {
  const sessionStore = useSessionStore()
  const sid = String(sessionId)
  // 飞书入站队列是补充信息：独立拉取，不参与调用方的等待——
  // 该端点慢/失败都不该拖住「会话队列已加载」这个判据，失败侧保留旧值（后续事件会再刷新）。
  api.get(`/sessions/${sid}/inbound-queue`)
    .then(({ data }) => {
      const snapshot = readInboundQueueSnapshot(data)
      sessionStore.setInboundQueue(sid, snapshot.items)
      sessionStore.setRunningChannel(sid, snapshot.runningChannel)
      sessionStore.setLastRunFailed(sid, snapshot.lastRunFailed)
    })
    .catch(() => { /* ignore：后续 inbound_queue_updated 事件会再刷新 */ })
  try {
    const { data } = await api.get(`/sessions/${sid}/queue`)
    sessionStore.setQueueMessages(sid, data || [])
  } catch {
    // ignore：队列拉取失败不影响主流程，后续事件会再刷新
  }
}

/**
 * 发送前的附件上传防线（主会话 / 边路任务共用）：
 * 全部失败 → 提示并阻断；部分失败 → 弹「仍然发送 / 取消」；最终内容为空 → 阻断。
 * 返回 true 才可继续发送。
 *
 * @param failureLabel 失败动作的文案（「上传」/「拷贝」）：LOCAL 附件是拷贝到本机目录，
 *   CLOUD 是上传到服务端，提示用语随之区分。
 */
export async function guardUploadsBeforeSend(params: {
  imageCount: number
  imageUrls: string[]
  fileCount: number
  uploadedFileCount: number
  resolvedText: string
  failureLabel?: string
}): Promise<boolean> {
  const { imageCount, imageUrls, fileCount, uploadedFileCount, resolvedText } = params
  const failureLabel = params.failureLabel || '上传'
  const total = imageCount + fileCount
  const succeeded = imageUrls.length + uploadedFileCount
  if (total > 0 && succeeded === 0) {
    ElMessage.error(`附件全部${failureLabel}失败，已取消发送`)
    return false
  }
  if (succeeded < total) {
    try {
      await ElMessageBox.confirm(
        `${total - succeeded} 个附件${failureLabel}失败，仍要发送其余内容吗？`,
        '部分附件处理失败',
        { confirmButtonText: '仍然发送', cancelButtonText: '取消', type: 'warning' }
      )
    } catch {
      return false
    }
  }
  if (!resolvedText.trim() && imageUrls.length === 0) {
    ElMessage.warning('消息内容为空，已取消发送')
    return false
  }
  return true
}

/**
 * 等待 `user_message_saved`：只在服务端确认落库后返回 true。
 * 超时 / 主动取消 / 服务端落库前拒绝（error 帧，如本地执行端未连接）返回 false
 * ——拒绝是立即结算，不必等满超时（调用方据此解锁输入框并回滚乐观消息）。
 *
 * sessionId 支持传 getter：边路首发尚未拿到真实会话 id，需要等
 * `side_session_created` 回填后再匹配。
 */
export function waitForMessageSaved(
  sessionId: string | (() => string | null),
  options?: { timeoutMs?: number; signal?: AbortSignal; onQueued?: () => void },
): Promise<boolean> {
  const { onMessageSaved, offMessageSaved } = useStreamWS()
  const signal = options?.signal
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let callbackId = ''

    const onAbort = () => finish(false)
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      if (timer != null) clearTimeout(timer)
      offMessageSaved(callbackId)
      signal?.removeEventListener('abort', onAbort)
      resolve(ok)
    }

    callbackId = onMessageSaved((callbackSessionId: string, _messageId: string | null, saved: boolean) => {
      const expected = typeof sessionId === 'function' ? sessionId() : sessionId
      // saved=false：服务端落库前明确拒绝（本地执行端未连接等），与超时同径返回 false，
      // 调用方解锁输入框并回滚乐观消息，但无需再等满超时。
      if (expected != null && callbackSessionId === String(expected)) {
        // 成功但没有消息 ID：直发抢占失败，已由服务端代为入队。
        if (saved && _messageId === null) options?.onQueued?.()
        finish(saved)
      }
    })

    if (signal?.aborted) {
      finish(false)
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => finish(false), options?.timeoutMs ?? 60000)
  })
}

/** 新等待接手后，旧调用方应直接退出，不再回滚消息或重置运行状态。 */
export class SupersededWaitError extends Error {
  constructor() {
    super('superseded by a newer wait')
  }
}

/**
 * 等待本轮执行收敛（终态 / 失败）。
 * 与 useStreamWS 的 pendingCallbacks 同源：主会话的停止后重试、发送后等待完成
 * 与边路任务的重试都走这里，避免各自维护一份等待逻辑。
 */
export function awaitExecutionSettled(sessionId: string): Promise<void> {
  const { pendingCallbacks } = useStreamWS()
  const sid = String(sessionId)
  const superseded = pendingCallbacks.get(sid)
  if (superseded) {
    // 单槽 Map：同一会话只保留最后一个等待者，旧等待者显式失败而不是永远悬挂
    pendingCallbacks.delete(sid)
    superseded.reject?.(new SupersededWaitError())
  }
  return new Promise<void>((resolve, reject) => {
    pendingCallbacks.set(sid, { resolve, reject })
  })
}

/**
 * 取消执行的本地收尾（主会话 / 边路任务同一套）。
 *
 * 顺序有讲究：必须先把正在流式的气泡标记为「已中止」，再做终态重拉，
 * 否则 REST 覆盖会把已流出内容的唯一副本当成尾部残留删掉。
 */
export function finalizeCancelledSession(sessionId: string): void {
  const sid = String(sessionId)
  const { clearActiveExecution, pendingCallbacks } = useStreamWS()
  const sessionStore = useSessionStore()

  clearActiveExecution(sid)
  sessionStore.setThinking(sid, false)
  sessionStore.setStreaming(sid, false)
  sessionStore.setCompacting(sid, false)
  sessionStore.clearAskQuestions(sid)
  sessionStore.clearLlmRetry(sid)
  sessionStore.finishInterruptedStreamingMessage(sid, '执行已被中止')
  sessionStore.updateSessionPhase(sid, 'CANCELLED')

  // clearActiveExecution 会让后续 CANCELLED 帧被陈旧过滤器吞掉，
  // 必须在这里手工唤醒等待本轮收敛的调用方（否则停止后重试会一直挂着）
  const pending = pendingCallbacks.get(sid)
  if (pending) {
    pendingCallbacks.delete(sid)
    pending.resolve?.()
  }

  void fetchSessionQueue(sid)
}

/**
 * 能否编辑某条消息（主会话 / 边路任务同一判据）：
 * 仅最后一条用户消息可编辑，且会话不在执行中。
 */
export function canEditUserMessage(
  messages: ChatMessage[],
  msg: ChatMessage,
  running: boolean,
  opts?: { currentUserId?: number | null; isShared?: boolean; sessionCreatorId?: number | null },
): boolean {
  if (running) return false
  if (normalizeMessageRole(msg.role) !== 'user') return false
  const lastUserMsg = [...messages].reverse().find(m => normalizeMessageRole(m.role) === 'user')
  if (lastUserMsg?.id !== msg.id) return false
  if (!opts?.isShared) return true
  const senderId = msg.sender?.id ?? msg.senderUserId ?? null
  if (senderId != null) return opts.currentUserId != null && Number(senderId) === Number(opts.currentUserId)
  return opts.sessionCreatorId != null && opts.currentUserId != null && Number(opts.sessionCreatorId) === Number(opts.currentUserId)
}

/** 编辑重发（主会话 / 边路任务共用）的调用方挂钩：各自维护忙碌态、会话守卫与收尾。 */
export interface EditAndResendParams {
  /** 真实会话 id（消息已落库） */
  sessionId: string
  messageId: string
  newContent: string
  /** 三态（D5）：undefined = 沿用原消息图片；数组（含空数组）= 显式指定本次重发的图片集合 */
  images?: string[] | null
  executionMode: string
  workspace: string
  isElectron: boolean
  /** WS 订阅 owner：主会话 'main:chat'，边路 `side:${sid}` */
  subscribeOwner: string
  isRunning: () => boolean
  /** 忙碌态开关（主会话写 useChat.sending，边路写面板 sending） */
  setRunning: (running: boolean) => void
  /**
   * 连接 / 收集本地技能后再次确认会话仍是当前目标（切走时返回 false）。
   * 返回 false 时本动作复位忙碌态并退出，提示由调用方在回调里给出。
   */
  isStillCurrent: () => boolean
  /** 校验通过、开始连接前回调（主会话用于记 startedAt 算耗时） */
  onStarted?: () => void
  /** 因会话切走提前退出（未改任何数据）时的清理（主会话用于清 startedAt） */
  onAborted?: () => void
  /** 执行收敛、忙碌态复位后的成功收尾；缺省只补拉会话详情 */
  onSettled?: (sessionId: string) => void | Promise<void>
  /** 失败回滚后的会话补拉；缺省 sessionStore.fetchSession */
  onRollback?: (sessionId: string) => void | Promise<unknown>
}

/**
 * 编辑最后一条用户消息并重新发送（主会话 useChat 与边路任务 SideChatPanel 共用同一实现）。
 *
 * 顺序约定（都是踩过的坑）：
 * - connect / 收集本地技能在乐观更新之前，收集期间会话可能被切走，乐观更新先行就无法回滚；
 * - 乐观截断/改写后必须走 ensureStreamingAssistantMessage 注册占位气泡，否则首包 delta 会另起一条；
 * - sendEditMessage 成功后才注册 awaitExecutionSettled，终态到达才会让等待收敛；
 * - 失败回滚必须写回入口捕获的 sid（M-10：期间用户可能切到别的会话）。
 */
export async function editAndResendMessage(params: EditAndResendParams): Promise<void> {
  const sessionStore = useSessionStore()
  const { connect, subscribe, sendEditMessage } = useStreamWS()
  const sid = String(params.sessionId)
  if (!sid) return

  if (params.isRunning()) {
    ElMessage.warning('会话正在执行中，无法编辑')
    return
  }

  sessionStore.clearExecutionError(sid)

  // 校验是否是最后一条用户消息
  const msgs = sessionStore.getMessages(sid)
  const lastUserMsg = [...msgs].reverse().find(m => m.role === 'user')
  if (!lastUserMsg || String(lastUserMsg.id) !== String(params.messageId)) {
    ElMessage.warning('只能编辑最后一条用户消息')
    return
  }

  // 三态 images（D5）：undefined = 未显式传图，保留原消息图片；null 与 [] 同义（显式清空）
  const imagesToSend = params.images === undefined ? (lastUserMsg.images ?? []) : (params.images ?? [])

  // 快照用于失败回滚：乐观截断/更新仅在连接成功后执行，失败时恢复原消息列表。
  // 必须拷贝消息对象，updateMessageContent 会原地改 content。getMessages 恒返回数组（OD-15）。
  const sidMessagesBeforeEdit = sessionStore.getMessages(sid).map(m => ({
    ...m,
    images: m.images ? [...m.images] : m.images,
  }))

  params.setRunning(true)
  params.onStarted?.()

  try {
    // Ensure WS connection is established
    await connect()

    // 通过 WS 发送编辑请求（先收集本地技能/AGENTS.md 再做乐观更新）
    const localSkills = await collectLocalUnsyncedSkills(params.executionMode, params.isElectron)
    const agentsMdContent = await collectAgentsMdContent(params.workspace, params.executionMode, params.isElectron)
    if (!params.isStillCurrent()) {
      params.setRunning(false)
      params.onAborted?.()
      return
    }

    // 连接成功后乐观更新：截断后续消息，更新编辑内容。
    // images 显式传入（含 []）必须原样写回——[] 表示移除全部图片，不能回落成
    // undefined（updateMessageContent 对 undefined 是「不动图片」，气泡会一直显示已移除的原图）
    sessionStore.truncateMessagesAfter(sid, params.messageId)
    sessionStore.updateMessageContent(
      sid,
      params.messageId,
      params.newContent,
      params.images === undefined
        ? (imagesToSend.length > 0 ? imagesToSend : undefined)
        : imagesToSend
    )

    // 注册空 assistant 占位气泡：与 prepareAndSendMessage 同口径。必须走
    // ensureStreamingAssistantMessage 写进流式注册表，否则首个 content_delta
    // 认不出尾部是自己的气泡，会再新建一条，同一轮回复被劈成两段
    sessionStore.ensureStreamingAssistantMessage(sid)

    void subscribe(sid, params.subscribeOwner)
    const sent = await sendEditMessage(sid, params.newContent, params.messageId, imagesToSend, localSkills, agentsMdContent)
    if (!sent) {
      throw new Error('消息发送失败，网络连接不可用，请重试')
    }

    // Wait for completion
    await awaitExecutionSettled(sid)

    params.setRunning(false)
    if (params.onSettled) await params.onSettled(sid)
    else sessionStore.fetchSession(sid)
  } catch (error: any) {
    if (error instanceof SupersededWaitError) return
    params.setRunning(false)
    // M-10：失败时回滚乐观编辑——恢复截断/更新前的完整消息列表。
    // 必须写回入口捕获的 sid：执行期用户可能已切到别的会话，
    // 用当前会话会把目标会话的消息整表换成编辑目标会话的快照。
    sessionStore.setMessages(sid, sidMessagesBeforeEdit)
    ElMessage.error(error?.message || '编辑重新发送失败')
    if (params.onRollback) await params.onRollback(sid)
    else sessionStore.fetchSession(sid)
  }
}
