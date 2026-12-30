import { beforeEach, describe, expect, it, vi } from 'vitest'

const el = vi.hoisted(() => ({ error: vi.fn() }))
const apiMock = vi.hoisted(() => ({ post: vi.fn() }))

vi.mock('element-plus', () => ({ ElMessage: { error: el.error } }))
vi.mock('../api', () => ({ api: apiMock }))

import { uploadLocalAttachmentsViaDevice } from './chatAttachmentRelay'

function makeFile(name: string): File {
  return new File([`content-${name}`], name, { type: 'application/octet-stream' })
}

describe('uploadLocalAttachmentsViaDevice（浏览器 LOCAL 附件中继）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('成功：逐文件串行上传，追加 @{absolutePath}@ 引用，请求带 timeout:0 / skipErrorToast', async () => {
    apiMock.post.mockImplementation(async (_url: string, formData: FormData) => {
      const name = (formData.get('file') as File).name
      return {
        data: {
          absolutePath: `/home/u/.mao/attachments/host/12/${name}`,
          fileName: name,
        },
      }
    })
    const result = await uploadLocalAttachmentsViaDevice(
      '请看文件',
      [makeFile('a.txt'), makeFile('b.txt')],
      '12',
    )
    expect(result.uploadedCount).toBe(2)
    expect(result.text).toBe(
      '请看文件\n@{/home/u/.mao/attachments/host/12/a.txt}@ @{/home/u/.mao/attachments/host/12/b.txt}@',
    )
    expect(apiMock.post).toHaveBeenCalledTimes(2)
    const [url, formData, config] = apiMock.post.mock.calls[0]
    expect(url).toBe('/files/local-attachment-upload')
    expect(formData).toBeInstanceOf(FormData)
    expect((formData as FormData).get('sessionId')).toBe('12')
    expect(config).toEqual({
      headers: { 'Content-Type': 'multipart/form-data' },
      timeout: 0,
      skipErrorToast: true,
    })
  })

  it('原文为空：引用直接作为消息文本', async () => {
    apiMock.post.mockResolvedValue({
      data: { absolutePath: '/home/u/.mao/attachments/host/1/a.txt', fileName: 'a.txt' },
    })
    const result = await uploadLocalAttachmentsViaDevice('', [makeFile('a.txt')], '1')
    expect(result.text).toBe('@{/home/u/.mao/attachments/host/1/a.txt}@')
    expect(result.uploadedCount).toBe(1)
  })

  it('部分失败：透出服务端 message、不阻断其余文件', async () => {
    apiMock.post.mockImplementation(async (_url: string, formData: FormData) => {
      const name = (formData.get('file') as File).name
      if (name === 'b.txt') {
        throw new Error('执行端设备「Mac」已离线，无法接收本地任务附件')
      }
      return { data: { absolutePath: `/abs/${name}`, fileName: name } }
    })
    const result = await uploadLocalAttachmentsViaDevice('文本', [makeFile('a.txt'), makeFile('b.txt')], '3')
    expect(result.uploadedCount).toBe(1)
    expect(result.text).toBe('文本\n@{/abs/a.txt}@')
    expect(el.error).toHaveBeenCalledWith('文件 b.txt 加入失败：执行端设备「Mac」已离线，无法接收本地任务附件')
  })

  it('全部失败：返回原文本与 uploadedCount=0；HTTP 404 无服务端 message 回落「上传失败」', async () => {
    const http404 = Object.assign(new Error('Request failed with status code 404'), {
      response: { status: 404, data: { message: '' } },
    })
    apiMock.post.mockRejectedValue(http404)
    const result = await uploadLocalAttachmentsViaDevice('文本', [makeFile('a.txt')], '3')
    expect(result.uploadedCount).toBe(0)
    expect(result.text).toBe('文本')
    expect(el.error).toHaveBeenCalledWith('文件 a.txt 加入失败：上传失败')
  })

  it('HTTP 错误优先透出 response.data.message 的服务端中文文案', async () => {
    const http403 = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403, data: { message: '无权访问该会话' } },
    })
    apiMock.post.mockRejectedValue(http403)
    await uploadLocalAttachmentsViaDevice('文本', [makeFile('a.txt')], '3')
    expect(el.error).toHaveBeenCalledWith('文件 a.txt 加入失败：无权访问该会话')
  })

  it('成功响应缺 absolutePath：按失败提示且不计入成功数', async () => {
    apiMock.post.mockResolvedValue({ data: {} })
    const result = await uploadLocalAttachmentsViaDevice('', [makeFile('a.txt')], '3')
    expect(result.uploadedCount).toBe(0)
    expect(result.text).toBe('')
    expect(el.error).toHaveBeenCalledWith('文件 a.txt 加入失败：上传失败')
  })
})
