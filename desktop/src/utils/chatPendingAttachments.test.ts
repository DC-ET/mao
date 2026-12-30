import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  uploadPendingFiles: vi.fn(),
  copyLocalPendingFiles: vi.fn(),
  uploadLocalAttachmentsViaDevice: vi.fn(),
}))

vi.mock('./chatFileUpload', () => ({ uploadPendingFiles: mocks.uploadPendingFiles }))
vi.mock('./chatLocalAttach', () => ({ copyLocalPendingFiles: mocks.copyLocalPendingFiles }))
vi.mock('./chatAttachmentRelay', () => ({ uploadLocalAttachmentsViaDevice: mocks.uploadLocalAttachmentsViaDevice }))

import { processPendingAttachments } from './chatPendingAttachments'
import type { LocalPendingFile } from './chatLocalAttach'

function pending(name: string): LocalPendingFile {
  return { file: new File(['x'], name), localPath: '' }
}

describe('processPendingAttachments（统一附件调度）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.copyLocalPendingFiles.mockResolvedValue({ text: 'copied', copiedCount: 1 })
    mocks.uploadLocalAttachmentsViaDevice.mockResolvedValue({ text: 'relayed', uploadedCount: 1 })
    mocks.uploadPendingFiles.mockResolvedValue({ text: 'uploaded', uploadedCount: 1 })
  })

  it('LOCAL + Electron → 本机拷贝，failureLabel=拷贝', async () => {
    const result = await processPendingAttachments('t', [pending('a.txt')], {
      sessionId: '12',
      executionMode: 'LOCAL',
      isElectron: true,
    })
    expect(mocks.copyLocalPendingFiles).toHaveBeenCalledWith('t', [expect.objectContaining({ localPath: '' })], '12')
    expect(mocks.uploadPendingFiles).not.toHaveBeenCalled()
    expect(mocks.uploadLocalAttachmentsViaDevice).not.toHaveBeenCalled()
    expect(result).toEqual({ text: 'copied', uploadedCount: 1, failureLabel: '拷贝' })
  })

  it('LOCAL + 非 Electron → 服务端暂存 + 设备拉取中继，failureLabel=上传', async () => {
    const result = await processPendingAttachments('t', [pending('a.txt')], {
      sessionId: '12',
      executionMode: 'LOCAL',
      isElectron: false,
    })
    expect(mocks.uploadLocalAttachmentsViaDevice).toHaveBeenCalledWith(
      't',
      [expect.any(File)],
      '12',
    )
    expect(mocks.copyLocalPendingFiles).not.toHaveBeenCalled()
    expect(mocks.uploadPendingFiles).not.toHaveBeenCalled()
    expect(result).toEqual({ text: 'relayed', uploadedCount: 1, failureLabel: '上传' })
  })

  it('CLOUD → 上传 runtime incoming，failureLabel=上传', async () => {
    const result = await processPendingAttachments('t', [pending('a.txt')], {
      sessionId: '9',
      executionMode: 'CLOUD',
      isElectron: true,
    })
    expect(mocks.uploadPendingFiles).toHaveBeenCalledWith('t', [expect.any(File)], '9')
    expect(mocks.copyLocalPendingFiles).not.toHaveBeenCalled()
    expect(mocks.uploadLocalAttachmentsViaDevice).not.toHaveBeenCalled()
    expect(result).toEqual({ text: 'uploaded', uploadedCount: 1, failureLabel: '上传' })
  })

  it('部分失败计数原样透传', async () => {
    mocks.uploadLocalAttachmentsViaDevice.mockResolvedValue({ text: 't\n@{/abs/a.txt}@', uploadedCount: 1 })
    const result = await processPendingAttachments('t', [pending('a.txt'), pending('b.txt')], {
      sessionId: '12',
      executionMode: 'LOCAL',
      isElectron: false,
    })
    expect(result.uploadedCount).toBe(1)
    expect(result.text).toBe('t\n@{/abs/a.txt}@')
  })
})
