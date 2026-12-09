import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, ref } from 'vue'
import {
  cancelUploadBatch,
  enqueueWorkspaceUpload,
  resetAllWorkspaceUploadQueues,
  retryUploadBatch,
  useWorkspaceUploadQueue,
  validateWorkspaceUploadItems,
  workspaceUploadScope,
  type EnqueueWorkspaceUploadInput,
} from './workspace-upload-queue'

const messageError = vi.fn()
const messageBoxConfirm = vi.fn()

vi.mock('element-plus', () => ({
  ElMessage: {
    error: (...args: unknown[]) => messageError(...args),
    success: vi.fn(),
    info: vi.fn(),
  },
  ElMessageBox: {
    confirm: (...args: unknown[]) => messageBoxConfirm(...args),
  },
}))

vi.mock('../api', () => ({
  api: { post: vi.fn(), delete: vi.fn(), get: vi.fn() },
}))

vi.mock('../utils/auth-storage', () => ({
  getToken: () => 'token',
}))

vi.mock('../utils/storageMode', () => ({
  getUploadConfig: vi.fn().mockResolvedValue({
    storageMode: 'local',
    baseUrl: '',
    maxSizeMb: 1024,
  }),
}))

class FakeXHR {
  static instances: FakeXHR[] = []
  upload = {
    onprogress: null as ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null,
  }
  timeout = 0
  responseText = ''
  aborted = false
  sent = false
  body: FormData | null = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  onabort: (() => void) | null = null

  constructor() {
    FakeXHR.instances.push(this)
  }

  open() {}
  setRequestHeader() {}
  abort() {
    this.aborted = true
    this.onabort?.()
  }
  send(body?: FormData) {
    this.body = body ?? null
    this.sent = true
  }
}

function file(name: string, size = 10) {
  return [{ file: new File([new Uint8Array(size)], name), relativePath: name }]
}

function uploadInput(overrides: Partial<EnqueueWorkspaceUploadInput> = {}): EnqueueWorkspaceUploadInput {
  return {
    sessionId: 1,
    dir: '.',
    items: file('a.txt'),
    ...overrides,
  }
}

function lastXhr(): FakeXHR {
  const xhr = FakeXHR.instances[FakeXHR.instances.length - 1]
  if (!xhr) throw new Error('expected an XHR instance')
  return xhr
}

const wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function settleSuccess(xhr: FakeXHR) {
  xhr.responseText = JSON.stringify({ code: 0, data: { path: '.' } })
  xhr.onload?.()
  await wait()
}

async function settleNetworkError(xhr: FakeXHR) {
  xhr.onerror?.()
  await wait()
}

async function settleConflict(xhr: FakeXHR, code = 3045) {
  xhr.responseText = JSON.stringify({ code, message: '冲突' })
  xhr.onload?.()
  await wait()
}

beforeEach(() => {
  FakeXHR.instances = []
  vi.stubGlobal('XMLHttpRequest', FakeXHR)
  messageError.mockReset()
  messageBoxConfirm.mockReset()
  messageBoxConfirm.mockRejectedValue('cancel')
})

afterEach(() => {
  resetAllWorkspaceUploadQueues()
  vi.unstubAllGlobals()
})

describe('workspace upload queue', () => {
  it('同 scope 串行：第二批入队不中止第一批，第一批成功后才发送', async () => {
    enqueueWorkspaceUpload(uploadInput({ items: file('a.txt') }))
    const first = lastXhr()
    expect(FakeXHR.instances).toHaveLength(1)

    enqueueWorkspaceUpload(uploadInput({ items: file('b.txt') }))
    expect(FakeXHR.instances).toHaveLength(1)
    expect(first.aborted).toBe(false)

    await settleSuccess(first)
    expect(FakeXHR.instances).toHaveLength(2)
    const second = lastXhr()
    expect(second.body?.get('relativePath')).toBe('b.txt')
    expect(first.aborted).toBe(false)

    await settleSuccess(second)
  })

  it('取消进行中批次会 abort 当前 XHR，并继续下一批', async () => {
    const firstId = enqueueWorkspaceUpload(uploadInput({ items: file('a.txt') }))
    enqueueWorkspaceUpload(uploadInput({ items: file('b.txt') }))
    const first = lastXhr()

    cancelUploadBatch(firstId)
    expect(first.aborted).toBe(true)
    await wait()

    const second = lastXhr()
    expect(FakeXHR.instances).toHaveLength(2)
    expect(second.sent).toBe(true)
    expect(second.aborted).toBe(false)

    await settleSuccess(second)
  })

  it('取消排队中批次不产生 XHR，也不 abort 进行中批次', async () => {
    enqueueWorkspaceUpload(uploadInput({ items: file('a.txt') }))
    const first = lastXhr()
    const queuedId = enqueueWorkspaceUpload(uploadInput({ items: file('b.txt') }))

    cancelUploadBatch(queuedId)
    await wait()
    expect(FakeXHR.instances).toHaveLength(1)
    expect(first.aborted).toBe(false)

    await settleSuccess(first)
    await wait()
    expect(FakeXHR.instances).toHaveLength(1)
  })

  it('第一批网络失败后状态为 failed，后续批次仍发送', async () => {
    enqueueWorkspaceUpload(uploadInput({ items: file('a.txt') }))
    enqueueWorkspaceUpload(uploadInput({ items: file('b.txt') }))
    const first = lastXhr()

    await settleNetworkError(first)
    expect(messageError).toHaveBeenCalledWith('上传失败，请重试')

    const second = lastXhr()
    expect(FakeXHR.instances).toHaveLength(2)
    expect(second.sent).toBe(true)
    await settleSuccess(second)
  })

  it('3045 用户拒绝覆盖记为 skipped，不弹错误 toast，后续批次继续', async () => {
    messageBoxConfirm.mockRejectedValueOnce('cancel')
    enqueueWorkspaceUpload(uploadInput({ items: file('a.txt') }))
    enqueueWorkspaceUpload(uploadInput({ items: file('b.txt') }))
    const first = lastXhr()

    await settleConflict(first, 3045)
    expect(messageBoxConfirm).toHaveBeenCalledTimes(1)
    expect(messageError).not.toHaveBeenCalled()

    const second = lastXhr()
    expect(FakeXHR.instances).toHaveLength(2)
    expect(second.sent).toBe(true)
    await settleSuccess(second)
  })

  it('重试失败批次时插到当前进行中批次之后、其余排队批次之前', async () => {
    const aId = enqueueWorkspaceUpload(uploadInput({ items: file('a.txt') }))
    const bId = enqueueWorkspaceUpload(uploadInput({ items: file('b.txt') }))
    enqueueWorkspaceUpload(uploadInput({ items: file('c.txt') }))

    const aXhr = lastXhr()
    await settleSuccess(aXhr)
    expect(aXhr.body?.get('relativePath')).toBe('a.txt')

    const bXhr = lastXhr()
    expect(bXhr.body?.get('relativePath')).toBe('b.txt')
    await settleNetworkError(bXhr)

    const cXhr = lastXhr()
    expect(cXhr.body?.get('relativePath')).toBe('c.txt')

    enqueueWorkspaceUpload(uploadInput({ items: file('d.txt') }))
    retryUploadBatch(bId)

    await settleSuccess(cXhr)
    const retryXhr = lastXhr()
    expect(retryXhr.body?.get('relativePath')).toBe('b.txt')

    await settleSuccess(retryXhr)
    const dXhr = lastXhr()
    expect(dXhr.body?.get('relativePath')).toBe('d.txt')
    await settleSuccess(dXhr)

    // 保持 id 被引用，避免测试调整时误删前两批语义。
    expect(aId).not.toBe(bId)
  })

  it('不同物理工作区的队列并行，两个 XHR 可同时存在', async () => {
    enqueueWorkspaceUpload(uploadInput({
      sessionId: 1,
      physicalRoot: '/opt/mao-data/workspace/a',
      items: file('a.txt'),
    }))
    enqueueWorkspaceUpload(uploadInput({
      sessionId: 2,
      physicalRoot: '/opt/mao-data/workspace/b',
      items: file('b.txt'),
    }))

    expect(FakeXHR.instances).toHaveLength(2)
    expect(FakeXHR.instances.every((xhr) => xhr.sent && !xhr.aborted)).toBe(true)

    await settleSuccess(FakeXHR.instances[0]!)
    await settleSuccess(FakeXHR.instances[1]!)
  })

  it('同一会话工作区从文件树和总览文件管理入队共用一条队列', async () => {
    enqueueWorkspaceUpload(uploadInput({
      sessionId: 123,
      physicalRoot: '/opt/mao-data/workspace/current',
      items: file('tree.txt'),
    }))
    const treeXhr = lastXhr()
    expect(treeXhr.body?.get('sessionId')).toBe('123')
    expect(treeXhr.body?.get('workspacePath')).toBeNull()

    enqueueWorkspaceUpload(uploadInput({
      sessionId: 0,
      workspacePath: '/opt/mao-data/workspace/current',
      physicalRoot: '/opt/mao-data/workspace/current',
      items: file('manager.txt'),
    }))

    expect(FakeXHR.instances).toHaveLength(1)
    expect(treeXhr.aborted).toBe(false)

    await settleSuccess(treeXhr)
    const managerXhr = lastXhr()
    expect(FakeXHR.instances).toHaveLength(2)
    expect(managerXhr.body?.get('workspacePath')).toBe('/opt/mao-data/workspace/current')
    expect(managerXhr.body?.get('relativePath')).toBe('manager.txt')

    await settleSuccess(managerXhr)
  })

  it('reset 中止活动 XHR、丢弃排队批次和订阅状态，阻止旧循环继续', async () => {
    const scope = effectScope()
    const queueScope = workspaceUploadScope({ sessionId: 9, physicalRoot: '/ws/reset' })
    const queue = scope.run(() => useWorkspaceUploadQueue(queueScope))!

    enqueueWorkspaceUpload(uploadInput({
      sessionId: 9,
      physicalRoot: '/ws/reset',
      items: file('a.txt'),
    }))
    enqueueWorkspaceUpload(uploadInput({
      sessionId: 9,
      physicalRoot: '/ws/reset',
      items: file('b.txt'),
    }))
    const first = lastXhr()
    expect(queue.batches.value).toHaveLength(2)

    resetAllWorkspaceUploadQueues()
    expect(first.aborted).toBe(true)
    expect(FakeXHR.instances).toHaveLength(1)
    expect(queue.batches.value).toHaveLength(0)

    await wait()
    expect(FakeXHR.instances).toHaveLength(1)
    scope.stop()
  })

  it('useWorkspaceUploadQueue 跟随响应式 scope 切换', async () => {
    const scope = effectScope()
    const activeScope = ref(workspaceUploadScope({ sessionId: 1 }))
    const queue = scope.run(() => useWorkspaceUploadQueue(activeScope))!

    enqueueWorkspaceUpload(uploadInput({ sessionId: 1, items: file('a.txt') }))
    expect(queue.batches.value).toHaveLength(1)

    activeScope.value = workspaceUploadScope({ sessionId: 2 })
    expect(queue.batches.value).toHaveLength(0)

    scope.stop()
    await settleSuccess(lastXhr())
  })

  it('入队预检拦截超过 500 个文件和单文件超限', async () => {
    const many = Array.from({ length: 501 }, (_, index) => ({
      file: new File(['x'], `f${index}.txt`),
      relativePath: `f${index}.txt`,
    }))
    await expect(validateWorkspaceUploadItems(many)).resolves.toContain('500')

    const huge = [{
      file: { size: 2048 * 1024 * 1024, name: 'big.bin' } as File,
      relativePath: 'big.bin',
    }]
    await expect(validateWorkspaceUploadItems(huge)).resolves.toContain('1024MB')

    await expect(validateWorkspaceUploadItems(file('ok.txt'))).resolves.toBeNull()
  })
})
