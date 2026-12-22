/**
 * 会话筛选输入的解析与边界校验（明细筛选栏 + 跨组件深链共用）。
 *
 * 后端 `/v1/llm-calls/me` 的 `sessionId` 走 `queryOptInt`（`Math.trunc(Number(raw))`），
 * 不拒绝任何输入：非数字被静默当未传（列表变全量）、小数被截断（`1.5` 查成会话 1）、
 * `0` 命中空列表。所以进入请求前必须在桌面端收口成「正整数或 undefined」。
 */

/**
 * 解析输入框文本：先全角数字转半角、去首尾空格与前导零，再要求结果是十进制正安全整数。
 * 返回 null = 归一化后不是正整数，由调用方提示；空串（trim 后为空）由调用方按清空处理。
 */
export function parseSessionIdInput(raw: string): number | null {
  const normalized = raw
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .trim()
    .replace(/^0+(?=\d)/, '')
  if (!/^[1-9]\d*$/.test(normalized)) return null
  const n = Number(normalized)
  return Number.isSafeInteger(n) ? n : null
}

/** 深链事件的 sessionId 边界校验：必须是正的安全整数（number），字符串形式不接受。 */
export function isPositiveSessionId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}
