/** 浏览器直播帧大小策略：与后端 WebSocket maxPayload（4 MiB）共同容纳 1080p 超清帧。 */
export const MAX_FRAME_BYTES = 2 * 1024 * 1024;

/** CDP 返回标准 base64；按解码字节上限精确推导字符串长度，避免约数误杀边界帧。 */
export function maxFrameBase64Length() {
  return Math.ceil(MAX_FRAME_BYTES / 3) * 4;
}

export function isFramePayloadAllowed(data) {
  return typeof data === 'string' && data.length > 0 && data.length <= maxFrameBase64Length();
}
