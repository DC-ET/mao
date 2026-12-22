/** 明细筛选（场景 / 模型 / 结果 / 会话），抽屉明细 Tab 使用。 */
export interface UsageFilters {
  scene: string
  modelId: number | undefined
  success: boolean | undefined
  /** 取消筛选（第三态）：true = 只要取消。「失败」是纯失败，不混取消。 */
  cancelled: boolean | undefined
  /** 会话筛选：正整数会话 ID，undefined = 不筛选。后端 /v1/llm-calls/me 已支持。 */
  sessionId: number | undefined
}

/** 空筛选（重置态）：scene 空串与 undefined 由各宿主转换为不传参。 */
export const EMPTY_USAGE_FILTERS: UsageFilters = {
  scene: '',
  modelId: undefined,
  success: undefined,
  cancelled: undefined,
  sessionId: undefined,
}
