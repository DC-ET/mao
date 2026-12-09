import { toApiError } from '../utils/apiError'
import type { InternalAxiosRequestConfig } from 'axios'
import { ElMessage, ElMessageBox } from 'element-plus'
import { api } from '../api'
import { getToken } from '../utils/auth-storage'
import { apiBaseUrl } from '../utils/api-base'

const API_BASE = apiBaseUrl()
const SKIP_BUSINESS_CODES = [3044, 3045]
const OVERWRITE_OPS = new Set(['write', 'copy', 'upload'])

export interface UploadItem {
  file: File
  relativePath: string
}

export interface UploadProgress {
  label: string
  percent: number
  error: string
}

/** 用户取消上传。调用方据此跳过成功提示，不把它当成传输失败。 */
export class UploadCancelledError extends Error {
  constructor() {
    super('已取消上传')
    this.name = 'UploadCancelledError'
  }
}

export function isUploadCancelled(error: unknown): boolean {
  return error instanceof UploadCancelledError
}

/** 用户在 3044/3045 确认框选择不强制 / 不覆盖；队列据此记 skipped，而不是失败。 */
export function isUploadPromptSkipped(error: unknown): boolean {
  return error instanceof Error && (error as { uploadSkipped?: boolean }).uploadSkipped === true
}

interface Flags {
  force?: boolean
  overwrite?: boolean
}

interface WriteResult {
  path: string
}

function writeConfig(): InternalAxiosRequestConfig {
  return { timeout: 0, skipBusinessCodes: SKIP_BUSINESS_CODES } as unknown as InternalAxiosRequestConfig
}

function asError(e: unknown): Error & { code?: number; toastShown?: boolean } {
  if (e instanceof Error) return toApiError(e)
  return new Error('操作失败')
}

async function confirmForce(message: string): Promise<boolean> {
  try {
    await ElMessageBox.confirm(
      `${message}\n\n强制操作可能导致 Agent 出错`,
      '文件正在被 Agent 写入',
      {
        confirmButtonText: '取消',
        cancelButtonText: '强制操作',
        distinguishCancelAndClose: true,
        closeOnClickModal: false,
        type: 'warning',
      },
    )
    return false
  } catch (action) {
    return action === 'cancel'
  }
}

async function confirmOverwrite(): Promise<boolean> {
  try {
    await ElMessageBox.confirm('目标已存在，是否覆盖？', '目标已存在', {
      confirmButtonText: '覆盖',
      cancelButtonText: '取消',
      type: 'warning',
    })
    return true
  } catch {
    return false
  }
}

/**
 * Element Plus MessageBox 每次 confirm 都新建实例且没有内部队列；跨工作区并行上传时，
 * 两个异步冲突响应可能同时弹窗。这里把冲突确认框全局串行，后到的响应等前一个框关闭。
 * 等待期间 signal 已 abort 则不再弹框；框已打开时不强行 close，沿用重传前 signal 检查。
 */
let promptChain: Promise<void> = Promise.resolve()
function serializePrompt<T>(signal: AbortSignal | undefined, prompt: () => Promise<T>): Promise<T> {
  const run = promptChain.then(async () => {
    if (signal?.aborted) throw new UploadCancelledError()
    return await prompt()
  })
  promptChain = run.then(() => undefined, () => undefined)
  return run
}

function markPromptSkipped(error: Error & { uploadSkipped?: boolean }) {
  error.uploadSkipped = true
  return error
}

async function withPrompts<T>(
  op: string,
  run: (flags: Flags) => Promise<T>,
  flags: Flags = {},
  signal?: AbortSignal,
): Promise<T> {
  try {
    return await run(flags)
  } catch (e) {
    if (isUploadCancelled(e)) throw e
    const err = asError(e)
    if (err.code === 3044 && !flags.force) {
      const forced = await serializePrompt(signal, () => confirmForce(err.message))
      if (!forced) throw markPromptSkipped(err)
      return withPrompts(op, run, { ...flags, force: true }, signal)
    }
    if (err.code === 3045 && OVERWRITE_OPS.has(op) && !flags.overwrite) {
      const overwrite = await serializePrompt(signal, () => confirmOverwrite())
      if (!overwrite) throw markPromptSkipped(err)
      return withPrompts(op, run, { ...flags, overwrite: true }, signal)
    }
    if (err.code === 3045 || (err.code !== 3044 && !err.toastShown)) {
      ElMessage.error(err.message || '操作失败')
    }
    throw err
  }
}

function flagsOf(flags: Flags): { force?: boolean; overwrite?: boolean } {
  return {
    ...(flags.force ? { force: true } : {}),
    ...(flags.overwrite ? { overwrite: true } : {}),
  }
}

/** 有 workspacePath 时写该目录，不再带 sessionId，避免落到当前会话工作区。 */
function scopeFields(sessionId: number, workspacePath?: string): { sessionId?: number; workspacePath?: string } {
  return workspacePath ? { workspacePath } : { sessionId }
}

export function mkdirWorkspace(sessionId: number, path: string, workspacePath?: string) {
  return withPrompts('mkdir', async (flags) => {
    const res = await api.post('/files/workspace-mkdir', { ...scopeFields(sessionId, workspacePath), path, ...flagsOf(flags) }, writeConfig())
    return res.data as WriteResult
  })
}

export function writeWorkspaceFile(sessionId: number, path: string, content = '', workspacePath?: string) {
  return withPrompts('write', async (flags) => {
    const res = await api.post('/files/workspace-write', { ...scopeFields(sessionId, workspacePath), path, content, ...flagsOf(flags) }, writeConfig())
    return res.data as WriteResult
  })
}

export function renameWorkspacePath(sessionId: number, path: string, newName: string, workspacePath?: string) {
  return withPrompts('rename', async (flags) => {
    const res = await api.post('/files/workspace-rename', { ...scopeFields(sessionId, workspacePath), path, newName, ...flagsOf(flags) }, writeConfig())
    return res.data as WriteResult
  })
}

export function moveWorkspacePath(sessionId: number, from: string, to: string, workspacePath?: string) {
  return withPrompts('move', async (flags) => {
    const res = await api.post('/files/workspace-move', { ...scopeFields(sessionId, workspacePath), from, to, ...flagsOf(flags) }, writeConfig())
    return res.data as WriteResult
  })
}

export function copyWorkspacePath(sessionId: number, from: string, to: string, workspacePath?: string) {
  return withPrompts('copy', async (flags) => {
    const res = await api.post('/files/workspace-copy', { ...scopeFields(sessionId, workspacePath), from, to, ...flagsOf(flags) }, writeConfig())
    return res.data as WriteResult
  })
}

export function deleteWorkspacePath(sessionId: number, path: string, workspacePath?: string) {
  return withPrompts('delete', async (flags) => {
    const res = await api.delete('/files/workspace-delete', {
      ...writeConfig(),
      params: { ...scopeFields(sessionId, workspacePath), path, ...(flags.force ? { force: 'true' } : {}) },
    })
    return res.data as WriteResult
  })
}

export function uploadWorkspace(
  sessionId: number,
  dir: string,
  items: UploadItem[],
  onProgress?: (progress: UploadProgress) => void,
  workspacePath?: string,
  signal?: AbortSignal,
) {
  const label = items.length === 1 ? items[0].relativePath : `${items.length} 个文件`
  return withPrompts('upload', (flags) => {
    // 覆盖 / 强制写入确认之后会整包重传；确认期间已取消则不再发下一次
    if (signal?.aborted) return Promise.reject(new UploadCancelledError())
    return sendUpload(sessionId, dir, items, label, flags, onProgress, workspacePath, signal)
  }, {}, signal)
}

function sendUpload(
  sessionId: number,
  dir: string,
  items: UploadItem[],
  label: string,
  flags: Flags,
  onProgress?: (progress: UploadProgress) => void,
  workspacePath?: string,
  signal?: AbortSignal,
): Promise<WriteResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    let settled = false
    let onAbort = () => {}
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    const settle = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      fn()
    }
    const cancel = () => {
      settle(() => reject(new UploadCancelledError()))
      try {
        xhr.abort()
      } catch {
        // open 之前 abort 在部分环境会抛，请求本身尚未发出
      }
    }
    onAbort = () => cancel()
    xhr.open('POST', `${API_BASE}/files/workspace-upload`)
    xhr.timeout = 0
    const token = getToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (event) => {
      if (settled || signal?.aborted) return
      const percent = event.lengthComputable ? Math.round((event.loaded / event.total) * 100) : 0
      onProgress?.({ label, percent, error: '' })
    }
    xhr.onload = () => settle(() => {
      let body: { code?: number; message?: string; data?: WriteResult } = {}
      try {
        body = JSON.parse(xhr.responseText || '{}')
      } catch {
        body = {}
      }
      if (body.code === 0 && body.data) {
        onProgress?.({ label, percent: 100, error: '' })
        resolve(body.data)
        return
      }
      const err = new Error(body.message || '上传失败') as Error & { code?: number }
      err.code = body.code
      onProgress?.({ label, percent: 0, error: err.message })
      reject(err)
    })
    xhr.onerror = () => settle(() => {
      const err = new Error('上传失败，请重试')
      onProgress?.({ label, percent: 0, error: err.message })
      reject(err)
    })
    xhr.onabort = () => settle(() => reject(new UploadCancelledError()))
    const form = new FormData()
    if (workspacePath) form.append('workspacePath', workspacePath)
    else form.append('sessionId', String(sessionId))
    form.append('dir', dir || '.')
    if (flags.force) form.append('force', 'true')
    if (flags.overwrite) form.append('overwrite', 'true')
    for (const item of items) {
      form.append('relativePath', item.relativePath)
      form.append('file', item.file, item.file.name)
    }
    if (signal?.aborted) {
      cancel()
      return
    }
    signal?.addEventListener('abort', onAbort)
    onProgress?.({ label, percent: 0, error: '' })
    xhr.send(form)
  })
}

export async function filesFromDataTransfer(data: DataTransfer): Promise<UploadItem[]> {
  const entries: FileSystemEntry[] = []
  for (const item of data.items) {
    const entry = item.webkitGetAsEntry?.()
    if (entry) entries.push(entry)
  }
  if (entries.length === 0) {
    return [...data.files].map((file) => ({
      file,
      relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
    }))
  }
  const out: UploadItem[] = []
  for (const entry of entries) {
    out.push(...await walkEntry(entry, ''))
  }
  return out
}

async function walkEntry(entry: FileSystemEntry, prefix: string): Promise<UploadItem[]> {
  if (entry.isFile) {
    const fileEntry = entry as FileSystemFileEntry
    const file = await new Promise<File | null>((resolve) => fileEntry.file((f) => resolve(f), () => resolve(null)))
    if (!file) return []
    return [{ file, relativePath: prefix ? `${prefix}/${file.name}` : file.name }]
  }
  const dirPrefix = prefix ? `${prefix}/${entry.name}` : entry.name
  const children = await readAllEntries(entry as FileSystemDirectoryEntry)
  const out: UploadItem[] = []
  for (const child of children) {
    out.push(...await walkEntry(child, dirPrefix))
  }
  return out
}

function readAllEntries(entry: FileSystemDirectoryEntry): Promise<FileSystemEntry[]> {
  const reader = entry.createReader()
  const all: FileSystemEntry[] = []
  return new Promise((resolve) => {
    const pull = () => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(all)
          return
        }
        all.push(...batch)
        pull()
      }, () => resolve(all))
    }
    pull()
  })
}

export function filesFromInput(list: FileList | null): UploadItem[] {
  if (!list) return []
  return [...list].map((file) => ({
    file,
    relativePath: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
  }))
}
