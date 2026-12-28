/**
 * 提问 requestId 安全字符集：会用作 REST 路径段、飞书卡片 action value 与通知 eventKey。
 * 仅允许字母数字与 . _ : -，长度 1~128；同时排除 "." / ".."——URL 解析会把它们当作
 * 路径点段归一化，导致 /questions/../answer 无法命中路由。
 */
export const ASK_REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function isSafeAskRequestId(value: unknown): value is string {
  return typeof value === 'string'
    && ASK_REQUEST_ID_PATTERN.test(value)
    && value !== '.'
    && value !== '..';
}
