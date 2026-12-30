import { ElMessage } from 'element-plus'
import { api } from '../api'
import { toApiError } from './apiError'

export interface LocalAttachmentsRelayResult {
  /** 拼接了 @{absolutePath}@ 文件引用的消息文本 */
  text: string
  /** 中继成功的文件数；与入参 files.length 对比可判断全部/部分失败 */
  uploadedCount: number
}

function relayErrorMessage(e: unknown): string {
  const err = toApiError(e)
  // HTTP 错误（404/403/413 等）下 axios 的 message 是英文通用串，服务端中文原因在 response.data.message
  const server = err?.response?.data?.message
  if (typeof server === 'string' && server.trim().length > 0) return server.trim()
  if (err?.response != null) return '上传失败'
  const message = typeof err?.message === 'string' ? err.message.trim() : ''
  return message.length > 0 ? message : '上传失败'
}

/**
 * 浏览器端 LOCAL 会话附件中继（技术方案 2026-12-29 §4.3.2）：
 * 逐文件上传到服务端暂存 → 服务端委托会话绑定设备拉取写入本机 `~/.mao/attachments/<host>/<sid>/` →
 * 返回设备侧绝对路径，拼成 `@{absolutePath}@` 引用（与 CLOUD 上传 / LOCAL 本机拷贝同结构）。
 *
 * 两个请求参数必须保留：
 * - `timeout: 0`：服务端要等设备拉取写盘（最长 600s），axios 默认 30s 会把正常的大文件中转截断；
 * - `skipErrorToast: true`：拦截器不弹，由本函数统一弹一次（取服务端中文 message，404 等回落「上传失败」）。
 */
export async function uploadLocalAttachmentsViaDevice(
  text: string,
  files: File[],
  sessionId: string,
): Promise<LocalAttachmentsRelayResult> {
  const refs: string[] = []
  for (const file of files) {
    try {
      const formData = new FormData()
      formData.append('file', file)
      formData.append('sessionId', String(sessionId))
      const { data } = await api.post<{ absolutePath?: string; fileName?: string }>(
        '/files/local-attachment-upload',
        formData,
        {
          headers: { 'Content-Type': 'multipart/form-data' },
          timeout: 0,
          skipErrorToast: true,
        },
      )
      if (data?.absolutePath) {
        refs.push(`@{${data.absolutePath}}@`)
      } else {
        ElMessage.error(`文件 ${file.name} 加入失败：上传失败`)
      }
    } catch (e) {
      ElMessage.error(`文件 ${file.name} 加入失败：${relayErrorMessage(e)}`)
    }
  }
  if (refs.length === 0) return { text, uploadedCount: 0 }
  return {
    text: text ? `${text}\n${refs.join(' ')}` : refs.join(' '),
    uploadedCount: refs.length,
  }
}
