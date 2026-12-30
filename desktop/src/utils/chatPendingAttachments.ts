import { uploadPendingFiles } from './chatFileUpload'
import { copyLocalPendingFiles, type LocalPendingFile } from './chatLocalAttach'
import { uploadLocalAttachmentsViaDevice } from './chatAttachmentRelay'

export interface PendingAttachmentsContext {
  /** 目标会话 id（边路首发用来源会话 id，附件落来源会话目录） */
  sessionId: string
  executionMode: string
  isElectron: boolean
}

export interface PendingAttachmentsProcessResult {
  text: string
  uploadedCount: number
  /** 失败动作文案：「拷贝」（LOCAL+Electron 本机拷贝）/「上传」（CLOUD 上传、浏览器中继） */
  failureLabel: string
}

/**
 * 发送前统一调度非图片附件（技术方案 2026-12-29 §4.3.3）：主会话发送 / 入队 / 边路三处同一口径。
 * - LOCAL + Electron → 本机直接拷贝到 ~/.mao/attachments（不经服务端，文件不出本机）
 * - LOCAL + 浏览器 / 安卓 → 服务端暂存 + 会话绑定设备拉取写盘（附件中继）
 * - CLOUD → 上传到 runtime incoming
 */
export async function processPendingAttachments(
  text: string,
  pendingUploads: LocalPendingFile[],
  ctx: PendingAttachmentsContext,
): Promise<PendingAttachmentsProcessResult> {
  if (ctx.executionMode === 'LOCAL' && ctx.isElectron) {
    const copied = await copyLocalPendingFiles(text, pendingUploads, ctx.sessionId)
    return { text: copied.text, uploadedCount: copied.copiedCount, failureLabel: '拷贝' }
  }
  if (ctx.executionMode === 'LOCAL') {
    const relayed = await uploadLocalAttachmentsViaDevice(
      text,
      pendingUploads.map((item) => item.file),
      ctx.sessionId,
    )
    return { text: relayed.text, uploadedCount: relayed.uploadedCount, failureLabel: '上传' }
  }
  const uploaded = await uploadPendingFiles(
    text,
    pendingUploads.map((item) => item.file),
    ctx.sessionId,
  )
  return { text: uploaded.text, uploadedCount: uploaded.uploadedCount, failureLabel: '上传' }
}
