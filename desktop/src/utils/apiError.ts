/**
 * axios 拦截器与调用方统一识别的错误形态（OD-13 收口）。
 *
 * desktop/src/api/index.ts 的响应拦截器对 HTTP 错误与 Result 业务错误统一
 * reject 一个 Error 实例，并附带：
 * - `code`：Result 业务码（仅业务错误有）；
 * - `toastShown`：拦截器已弹过错误条的去重标记，调用方据此防双 toast；
 * - `response`：axios 原始 response（仅 HTTP 错误有），取状态码做分支。
 *
 * 此前这三层形状分散在 23 处手写 `as Error & { toastShown?: boolean }` /
 * `catch (e: any)` 猜形状，统一到这里。
 */
export interface ApiError extends Error {
  code?: number
  toastShown?: boolean
  response?: { status?: number; data?: { message?: string } }
}

/** unknown → ApiError 视图：不构造新 Error，只做一次性视图断言。 */
export function toApiError(e: unknown): ApiError {
  return e as ApiError
}
