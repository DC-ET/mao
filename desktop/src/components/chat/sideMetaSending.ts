/**
 * 边路详情补拉返回时，能否用有效相位回写面板的 sending。
 *
 * 编辑重发结束和失败回滚都会补拉会话详情。请求返回前，用户可能已经再发一条、
 * 重试或再次编辑：本地 sending 已经置位，新一轮的相位帧却还没到，快照仍是上一轮终态。
 * 这时回写 false 会把停止按钮和执行中状态清掉，下一条会直发而不是入队。
 * 相位已经追上（实时相位为执行中）时仍回写，让补拉继续把忙碌态对齐到真实相位。
 */
export function shouldSyncSendingFromSideMeta(
  epochAtRequest: number,
  epochNow: number,
  sending: boolean,
  phaseActive: boolean,
): boolean {
  if (epochNow !== epochAtRequest && sending && !phaseActive) return false
  return true
}
