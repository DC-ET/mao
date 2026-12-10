import type { Message } from './types.js';

/**
 * 桌面 / Web 用户端历史载荷保护。
 *
 * 工具截图与图片附件以 base64 存在 `message.metadata.attachments[index].data_uri`，
 * 一张 1800×1200 截图约 350–500KB，5 轮对话里几十张即可把历史响应撑到十余 MB。
 * 管理端 compact 列表已改为剥离 base64 + 附件按需下载；用户端历史接口这里对齐同一思路，
 * 但**不**套用管理端那套工具结果 / thinking / diff 文本截断——桌面端工具卡、思考与文件变更
 * 面板需要完整内容，工具超大输出本身另有 `resultTruncated` 截断机制。
 *
 * 处理结果：
 * - 删除每个附件的内联 `data_uri`（SQL 投影 `COMPACT_MESSAGE_COLUMNS` 已 REMOVE 前 5 个，
 *   这里兜底第 6+ 个，并统一注入下载地址）；
 * - 注入相对 API 版本根（`/api/v1`）的 `downloadUrl`，前端拼 apiBase 与 query token 后用于
 *   `<img src>`；字节仍完整保留在 DB，由属主附件路由
 *   `GET /v1/sessions/:id/messages/:messageId/attachments/:index` 鉴权后按需返回。
 *
 * 幂等：重复执行不会重复注入，`data_uri` 已剥离时只补 `downloadUrl`。
 */
export function compactUserMessageMetadata(
  metadata: string | null | undefined,
  ctx: { sessionId: number; messageId: number | string },
): string | null | undefined {
  if (metadata == null || typeof metadata !== 'string' || metadata.length === 0) return metadata;
  // 快速跳过：绝大多数消息没有附件，避免每条历史都 JSON.parse + stringify。
  if (!metadata.includes('attachments')) return metadata;

  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    // 损坏的 metadata 不阻塞历史加载：原样返回，附件按需接口也会因解析失败而 400。
    return metadata;
  }

  const root = parsed as { attachments?: unknown } | null;
  if (root == null || typeof root !== 'object' || !Array.isArray(root.attachments) || root.attachments.length === 0) {
    return metadata;
  }

  let changed = false;
  root.attachments = root.attachments.map((att, index) => {
    if (att == null || typeof att !== 'object' || Array.isArray(att)) return att;
    const item = att as Record<string, unknown>;

    if (typeof item.data_uri === 'string' && item.data_uri.length > 0) {
      delete item.data_uri;
      changed = true;
    }

    const downloadUrl = `/sessions/${ctx.sessionId}/messages/${ctx.messageId}/attachments/${index}`;
    if (item.downloadUrl !== downloadUrl) {
      item.downloadUrl = downloadUrl;
      changed = true;
    }
    return item;
  });

  return changed ? JSON.stringify(root) : metadata;
}

/** 对一页历史消息批量做用户端载荷保护；无附件 / 无变化的消息保持原引用。 */
export function compactUserMessagesForOwner(messages: Message[], sessionId: number): Message[] {
  return messages.map((message) => {
    if (message.id == null) return message;
    const metadata = compactUserMessageMetadata(message.metadata, {
      sessionId,
      messageId: message.id,
    });
    return metadata === message.metadata ? message : { ...message, metadata };
  });
}
