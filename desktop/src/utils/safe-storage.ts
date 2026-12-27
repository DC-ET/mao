/**
 * localStorage 写操作统一兜底：存储被禁用（隐私模式）或配额满时
 * setItem/removeItem 会抛 SecurityError/QuotaExceededError，调用方不应因此崩溃，
 * 最多退化为「不持久化」。
 */
export function safeSetItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* 存储不可用时静默降级 */
  }
}

export function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key)
  } catch {
    /* 存储不可用时静默降级 */
  }
}

export function safeGetItem(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/**
 * sessionStorage 的同款兜底：用于「整页重载前写入、刷新后读取」的短生命周期状态
 * （如已收到但尚未落地的会话深链），隐私模式下同样可能被禁用。
 */
export function safeSessionGetItem(key: string): string | null {
  try {
    return sessionStorage.getItem(key)
  } catch {
    return null
  }
}

export function safeSessionSetItem(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value)
  } catch {
    /* 存储不可用时静默降级 */
  }
}

export function safeSessionRemoveItem(key: string): void {
  try {
    sessionStorage.removeItem(key)
  } catch {
    /* 存储不可用时静默降级 */
  }
}
