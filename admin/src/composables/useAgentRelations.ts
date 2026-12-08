import { ref } from 'vue'
import type { AgentVO } from '@mao/contracts'
import { apiGet } from '../api'

/** 关联反查所需的最小 Agent 形态（GET /agents?includeDisabled=true 的行裁剪）。 */
export interface RelatedAgent {
  id: number
  name: string
  enabled: boolean
  skillNames: string[]
  mcpServerIds: number[]
  httpToolIds: number[]
}

/**
 * 「资源 → 引用它的 Agent」反向索引（技术方案 2026-11-03 §4.3）：
 * 拉一次全量 Agent 列表内存聚合，供 MCP / 自定义工具 / Skill 列表的
 * 「关联 Agent」列复用。fail-soft：无 agent:read 权限或请求失败时置空数组，
 * 关联列显 0，不阻塞页面主数据。
 */
export function useAgentRelations() {
  const agents = ref<RelatedAgent[]>([])
  const loading = ref(false)
  let seq = 0

  async function load(): Promise<void> {
    const current = ++seq
    loading.value = true
    try {
      // 契约收口（OD-22/32）：AgentVO 的 name/enabled 已必填，直接信任；
      // skillNames/mcpServerIds/httpToolIds 仍可选（toVO 条件赋值），缺省回空数组。
      const data = await apiGet<AgentVO[]>('/agents', { params: { includeDisabled: true } })
      if (current !== seq) return
      agents.value = (Array.isArray(data) ? data : [])
        .map((row): RelatedAgent => ({
          id: Number(row.id),
          name: row.name,
          enabled: row.enabled,
          skillNames: row.skillNames ?? [],
          mcpServerIds: row.mcpServerIds ?? [],
          httpToolIds: row.httpToolIds ?? [],
        }))
        .filter((agent) => Number.isInteger(agent.id) && agent.id > 0)
    } catch {
      if (current === seq) agents.value = []
    } finally {
      if (current === seq) loading.value = false
    }
  }

  function agentsByMcpServer(serverId: number): RelatedAgent[] {
    return agents.value.filter((agent) => agent.mcpServerIds.includes(serverId))
  }

  function agentsByHttpTool(toolId: number): RelatedAgent[] {
    return agents.value.filter((agent) => agent.httpToolIds.includes(toolId))
  }

  function agentsBySkill(skillName: string): RelatedAgent[] {
    return agents.value.filter((agent) => agent.skillNames.includes(skillName))
  }

  return { agents, loading, load, agentsByMcpServer, agentsByHttpTool, agentsBySkill }
}