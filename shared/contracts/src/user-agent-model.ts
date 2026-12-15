/**
 * 用户级 Agent 默认模型偏好契约（技术方案 2026-12-15 §6.2）。
 *
 * 用户侧 GET /v1/users/me/agent-models 与管理端 GET /v1/users/:id/agent-models
 * 返回同一结构；管理端 Agent 列表为「全部启用 Agent + 该用户已有偏好的停用 Agent 只读行」。
 */
export interface UserAgentModelItemVO {
  agentId: number;
  agentName: string;
  /** Agent 默认模型（后台默认）；null 表示未配置，运行时回落系统默认。 */
  agentDefaultModelId: number | null;
  agentDefaultModelName: string | null;
  /** 个人偏好模型；null = 跟随后台默认。 */
  modelId: number | null;
  /** 偏好模型名；已软删的模型可能为 null（前端显示「原模型已不可用」）。 */
  modelName: string | null;
  /** 偏好模型是否仍满足 deleted=0 && status=1 && model_type='text' && client_visible=1。 */
  modelAvailable: boolean;
  /** Agent 是否 enabled=1 && client_visible=1（管理端忽略 client_visible）；false 时仅允许清除已有偏好。 */
  agentAvailable: boolean;
}

export interface UserAgentModelListVO {
  /** 全局开关（系统设置 userModelPreference.enabled）；false 时页面只读、写接口返回业务错误（HTTP 200 + code=2001）。 */
  enabled: boolean;
  agents: UserAgentModelItemVO[];
}
