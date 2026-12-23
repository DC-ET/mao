export interface NewTaskAgentOption {
  id: number | string
  isDefault?: boolean
}

/** 预填 Agent 不在当前客户端可见列表时，静默回落默认 Agent，否则列表第一项。 */
export function resolveVisibleNewTaskAgentId(
  preferred: string | null | undefined,
  agents: NewTaskAgentOption[],
): string | null {
  if (preferred && agents.some((agent) => String(agent.id) === String(preferred))) {
    return String(preferred)
  }
  const fallback = agents.find((agent) => agent.isDefault) || agents[0]
  return fallback ? String(fallback.id) : (preferred ? String(preferred) : null)
}
