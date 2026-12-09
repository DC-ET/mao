import { computed, onScopeDispose, reactive, toValue, watchEffect, type MaybeRefOrGetter } from 'vue'
import { getUploadConfig } from '../utils/storageMode'
import {
  isUploadCancelled,
  isUploadPromptSkipped,
  uploadWorkspace,
  type UploadItem,
} from './workspace-file-write'

export type WorkspaceUploadStatus =
  | 'queued'
  | 'uploading'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'cancelled'

export interface WorkspaceUploadBatch {
  id: string
  scope: string
  sessionId: number
  workspacePath?: string
  dir: string
  items: UploadItem[]
  label: string
  status: WorkspaceUploadStatus
  percent: number
  error: string
  createdAt: number
}

export interface EnqueueWorkspaceUploadInput {
  sessionId: number
  /** 总览 / 受管目录上传时传给服务端；会话文件树上传为空。 */
  workspacePath?: string
  /**
   * 客户端已知的物理工作区根。会话 FileTree / FileManager 用它把
   * session:{id} 与 ws:{root} 两种请求身份归到同一队列；不知道时回落 session 键。
   */
  physicalRoot?: string
  dir: string
  items: UploadItem[]
}

export type WorkspaceUploadEventType = 'success' | 'cancelled-settled'

export interface WorkspaceUploadEvent {
  type: WorkspaceUploadEventType
  batch: WorkspaceUploadBatch
}

export interface UseWorkspaceUploadQueueOptions {
  onEvent?: (event: WorkspaceUploadEvent) => void
}

interface QueueState {
  scope: string
  batches: WorkspaceUploadBatch[]
  running: boolean
}

const TERMINAL_AUTO_DISMISS_MS = 2000
export const WORKSPACE_UPLOAD_MAX_FILES = 500

const queues = reactive<Record<string, QueueState>>({})
const controllers = new Map<string, AbortController>()
const dismissTimers = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<(scope: string, event: WorkspaceUploadEvent) => void>()
let queueGeneration = 0

/** 归一化客户端工作区键：服务端路径是规范绝对路径，这里只处理尾斜杠 / 分隔符 / Windows 盘符。 */
export function normalizeWorkspaceUploadRoot(root: string): string {
  let normalized = root.trim().replace(/\\/g, '/')
  if (!normalized) return ''
  if (/^[a-zA-Z]:/.test(normalized)) {
    normalized = normalized[0]!.toUpperCase() + normalized.slice(1)
  }
  normalized = normalized.replace(/\/{2,}/g, '/')
  if (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

export function workspaceUploadScope(input: {
  sessionId: number
  workspacePath?: string
  physicalRoot?: string
}): string {
  const root = normalizeWorkspaceUploadRoot(
    input.physicalRoot?.trim() || input.workspacePath?.trim() || '',
  )
  if (root) return `ws:${root}`
  return `session:${input.sessionId}`
}

/** 目录比较前把 '' 与 '.'、反斜杠和尾斜杠归一，避免 foo / foobar 这类前缀误判由调用方按段处理。 */
export function normalizeUploadDir(dir: string | undefined | null): string {
  const normalized = (dir ?? '').trim().replace(/\\/g, '/')
  return normalized || '.'
}

export function isSameUploadDir(left: string | undefined | null, right: string | undefined | null): boolean {
  return normalizeUploadDir(left) === normalizeUploadDir(right)
}

function ensureQueue(scope: string): QueueState {
  let queue = queues[scope]
  if (!queue) {
    queue = { scope, batches: [], running: false }
    queues[scope] = queue
  }
  return queue
}

function clearDismissTimer(id: string) {
  const timer = dismissTimers.get(id)
  if (timer) {
    clearTimeout(timer)
    dismissTimers.delete(id)
  }
}

function removeBatch(queue: QueueState, id: string) {
  clearDismissTimer(id)
  const index = queue.batches.findIndex((batch) => batch.id === id)
  if (index >= 0) queue.batches.splice(index, 1)
}

function findBatch(id: string): { queue: QueueState; scope: string; batch: WorkspaceUploadBatch } | null {
  for (const scope of Object.keys(queues)) {
    const queue = queues[scope]!
    const index = queue.batches.findIndex((batch) => batch.id === id)
    if (index >= 0) {
      return { queue, scope, batch: queue.batches[index]! }
    }
  }
  return null
}

function emitEvent(scope: string, type: WorkspaceUploadEventType, batch: WorkspaceUploadBatch) {
  for (const listener of [...listeners]) {
    try {
      listener(scope, { type, batch })
    } catch {
      // 订阅者刷新失败不能影响上传循环。
    }
  }
}

export function subscribeWorkspaceUploadEvents(
  listener: (scope: string, event: WorkspaceUploadEvent) => void,
): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function scheduleDismiss(scope: string, batch: WorkspaceUploadBatch) {
  if (batch.status === 'queued' || batch.status === 'uploading' || batch.status === 'failed') return
  clearDismissTimer(batch.id)
  const timer = setTimeout(() => {
    dismissTimers.delete(batch.id)
    const queue = queues[scope]
    const current = queue?.batches.find((item) => item.id === batch.id)
    if (queue && current && current.status === batch.status) {
      removeBatch(queue, batch.id)
    }
  }, TERMINAL_AUTO_DISMISS_MS)
  dismissTimers.set(batch.id, timer)
}

function uploadErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '上传失败，请重试'
}

function skippedMessage(error: unknown): string {
  const code = (error as { code?: number } | null)?.code
  if (code === 3044) return '文件正在被 Agent 写入，已跳过'
  if (code === 3045) return '目标已存在，未覆盖'
  return uploadErrorMessage(error)
}

async function runBatch(scope: string, batch: WorkspaceUploadBatch) {
  const queue = queues[scope]
  if (!queue) return
  const runGeneration = queueGeneration
  batch.status = 'uploading'
  batch.percent = 0
  batch.error = ''

  const controller = new AbortController()
  controllers.set(batch.id, controller)

  try {
    await uploadWorkspace(
      batch.sessionId,
      batch.dir,
      batch.items,
      (progress) => {
        if (controllers.get(batch.id) !== controller || controller.signal.aborted) return
        batch.percent = progress.percent
        if (progress.error) batch.error = progress.error
      },
      batch.workspacePath,
      controller.signal,
    )
    if (runGeneration !== queueGeneration) return

    batch.status = 'succeeded'
    batch.percent = 100
    batch.error = ''
    emitEvent(scope, 'success', batch)
    scheduleDismiss(scope, batch)
  } catch (error) {
    if (runGeneration !== queueGeneration) return

    if (isUploadCancelled(error) || controller.signal.aborted) {
      batch.status = 'cancelled'
      batch.error = ''
      batch.percent = 0
      emitEvent(scope, 'cancelled-settled', batch)
      scheduleDismiss(scope, batch)
    } else if (isUploadPromptSkipped(error)) {
      batch.status = 'skipped'
      batch.error = skippedMessage(error)
      batch.percent = 0
      scheduleDismiss(scope, batch)
    } else {
      batch.status = 'failed'
      batch.error = uploadErrorMessage(error)
      batch.percent = 0
    }
  } finally {
    if (controllers.get(batch.id) === controller) controllers.delete(batch.id)
  }
}

async function processQueue(scope: string) {
  const queue = ensureQueue(scope)
  if (queue.running) return
  queue.running = true
  try {
    while (queue.batches.some((batch) => batch.status === 'queued')) {
      const index = queue.batches.findIndex((batch) => batch.status === 'queued')
      if (index === -1) break
      const batch = queue.batches[index]!
      await runBatch(scope, batch)
    }
  } finally {
    queue.running = false
  }
}

export function enqueueWorkspaceUpload(input: EnqueueWorkspaceUploadInput): string {
  const scope = workspaceUploadScope(input)
  const queue = ensureQueue(scope)
  const id = `upload-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const label = input.items.length === 1
    ? input.items[0]!.relativePath
    : `${input.items.length} 个文件`

  const batch: WorkspaceUploadBatch = {
    id,
    scope,
    sessionId: input.sessionId,
    ...(input.workspacePath ? { workspacePath: input.workspacePath } : {}),
    dir: normalizeUploadDir(input.dir),
    items: input.items,
    label,
    status: 'queued',
    percent: 0,
    error: '',
    createdAt: Date.now(),
  }
  queue.batches.push(batch)
  void processQueue(scope)
  return id
}

export function cancelUploadBatch(id: string) {
  const found = findBatch(id)
  if (!found) return
  const { queue, batch } = found

  if (batch.status === 'queued') {
    removeBatch(queue, id)
    return
  }
  if (batch.status === 'uploading') {
    controllers.get(id)?.abort()
  }
}

export function cancelWorkspaceUploads(scope: string) {
  const queue = queues[scope]
  if (!queue) return
  for (const batch of [...queue.batches]) {
    if (batch.status === 'queued') {
      removeBatch(queue, batch.id)
    } else if (batch.status === 'uploading') {
      controllers.get(batch.id)?.abort()
    }
  }
}

export function abortAllWorkspaceUploads() {
  for (const scope of Object.keys(queues)) {
    cancelWorkspaceUploads(scope)
  }
}

export function retryUploadBatch(id: string) {
  const found = findBatch(id)
  if (!found) return
  const { queue, scope, batch } = found
  if (batch.status !== 'failed') return

  clearDismissTimer(id)
  batch.status = 'queued'
  batch.percent = 0
  batch.error = ''
  batch.createdAt = Date.now()

  const currentIndex = queue.batches.findIndex((item) => item.id === id)
  if (currentIndex >= 0) queue.batches.splice(currentIndex, 1)

  const uploadingIndex = queue.batches.findIndex((item) => item.status === 'uploading')
  let insertAt: number
  if (uploadingIndex >= 0) {
    const nextQueuedIndex = queue.batches.findIndex(
      (item, index) => index > uploadingIndex && item.status === 'queued',
    )
    insertAt = nextQueuedIndex === -1 ? uploadingIndex + 1 : nextQueuedIndex
  } else {
    const firstQueuedIndex = queue.batches.findIndex((item) => item.status === 'queued')
    insertAt = firstQueuedIndex === -1 ? queue.batches.length : firstQueuedIndex
  }
  queue.batches.splice(Math.min(insertAt, queue.batches.length), 0, batch)
  void processQueue(scope)
}

export function dismissUploadBatch(id: string) {
  const found = findBatch(id)
  if (!found) return
  const { queue, batch } = found
  if (batch.status === 'queued' || batch.status === 'uploading') return
  removeBatch(queue, id)
}

/** 登出 / 401 强制下线：中止传输、丢弃排队与终态记录，避免 File 对象跨账号残留。 */
export function resetAllWorkspaceUploadQueues() {
  queueGeneration++
  for (const [id, controller] of controllers) {
    try {
      controller.abort()
    } catch {
      // abort 在请求未发出时也可能抛错，登出清理忽略。
    }
    controllers.delete(id)
  }
  for (const timer of dismissTimers.values()) clearTimeout(timer)
  dismissTimers.clear()
  // 不清 listeners：订阅由组件 onScopeDispose 自清；reset 后 generation 已递增，旧循环不会再发事件。
  // 若这里 clear，仍挂载组件的 onEvent 会永久失聪，而 composable 没有重订阅机制。
  for (const scope of Object.keys(queues)) {
    const queue = queues[scope]
    queue?.batches.splice(0)
    if (queue) queue.running = false
    delete queues[scope]
  }
}

export async function validateWorkspaceUploadItems(items: UploadItem[]): Promise<string | null> {
  if (items.length === 0) return '没有可上传的文件'

  let maxSizeMb = 1024
  try {
    const config = await getUploadConfig()
    if (Number.isFinite(config.maxSizeMb) && config.maxSizeMb > 0) {
      // 与 create-app.ts multipart fileSize 一致：后台调小不把默认 1GB 截断阈值降下来。
      maxSizeMb = Math.max(1024, config.maxSizeMb)
    }
  } catch {
    // getUploadConfig 内部已回落 1024MB；这里保留防御性兜底，异常时使用同一硬编码安全限额，最终仍由服务端校验。
  }

  const maxBytes = maxSizeMb * 1024 * 1024
  const oversized = items.find((item) => item.file.size > maxBytes)
  if (oversized) {
    return `文件 ${oversized.relativePath} 超过 ${maxSizeMb}MB 上限`
  }
  if (items.length > WORKSPACE_UPLOAD_MAX_FILES) {
    return `单次最多上传 ${WORKSPACE_UPLOAD_MAX_FILES} 个文件`
  }
  return null
}

export function useWorkspaceUploadQueue(
  scopeInput: MaybeRefOrGetter<string>,
  options: UseWorkspaceUploadQueueOptions = {},
) {
  const scope = computed(() => toValue(scopeInput))

  watchEffect(() => {
    ensureQueue(scope.value)
  })

  const queue = computed(() => ensureQueue(scope.value))
  const batches = computed(() => queue.value.batches)
  const activeBatch = computed(() => batches.value.find((batch) => batch.status === 'uploading') ?? null)
  const queuedCount = computed(() => batches.value.filter((batch) => batch.status === 'queued').length)

  if (options.onEvent) {
    const off = subscribeWorkspaceUploadEvents((eventScope, event) => {
      if (eventScope === scope.value) options.onEvent?.(event)
    })
    onScopeDispose(off)
  }

  return {
    scope,
    batches,
    activeBatch,
    queuedCount,
    enqueue: enqueueWorkspaceUpload,
    cancelBatch: cancelUploadBatch,
    cancelAll: () => cancelWorkspaceUploads(scope.value),
    retryBatch: retryUploadBatch,
    dismissBatch: dismissUploadBatch,
  }
}
