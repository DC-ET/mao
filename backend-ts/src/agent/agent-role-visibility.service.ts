import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Db } from '../db/db.js';
import type { Agent } from './types.js';
import type {
  AgentRoleOption,
  AgentRoleVisibilityRepository,
  AgentRoleVisibilityRow,
  RestrictedAgentForRole,
} from './agent-role-visibility.repository.js';

export interface AgentRoleVisibilityUserRoles {
  getUserRoles(userId: number): Promise<Array<{ id?: number }>>;
}

export interface AgentVisibilityFields {
  visibleRoleIds: number[];
  visibleRoleNames: string[];
}

function isEnabled(agent: Pick<Agent, 'enabled'>): boolean {
  return (agent.enabled ?? 1) === 1;
}

function isClientVisible(agent: Pick<Agent, 'clientVisible'>): boolean {
  return (agent.clientVisible ?? 1) === 1;
}

export function normalizeVisibleRoleIds(
  input: unknown,
  opts: { required: boolean },
): number[] | undefined {
  if (input === undefined) {
    return opts.required ? [] : undefined;
  }
  if (input === null || !Array.isArray(input)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, 'visibleRoleIds 必须是正整数数组');
  }
  const normalized: number[] = [];
  for (const raw of input) {
    if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, `visibleRoleIds 含非法 id：${String(raw)}`);
    }
    if (!normalized.includes(raw)) normalized.push(raw);
  }
  return normalized;
}

export class AgentRoleVisibilityService {
  constructor(
    private readonly repo: AgentRoleVisibilityRepository,
    private readonly userRoles: AgentRoleVisibilityUserRoles,
  ) {}

  listRoleIdsByAgentIds(agentIds: number[]): Promise<AgentRoleVisibilityRow[]> {
    return this.repo.listActiveRowsByAgentIds(agentIds);
  }

  listVisibleRoleIds(agentId: number): Promise<number[]> {
    return this.repo.listActiveRoleIds(agentId);
  }

  replaceVisibleRoles(agentId: number, roleIds: readonly number[], db?: Db): Promise<void> {
    return this.repo.replace(agentId, roleIds, db);
  }

  listRestrictedAgentsForRole(roleId: number): Promise<RestrictedAgentForRole[]> {
    return this.repo.listRestrictedAgentsForRole(roleId);
  }

  listRoleOptions(): Promise<AgentRoleOption[]> {
    return this.repo.listActiveRoles();
  }

  async assertRolesExist(roleIds: readonly number[]): Promise<void> {
    if (roleIds.length === 0) return;
    const found = await this.repo.findActiveRolesByIds([...roleIds]);
    if (found.length !== roleIds.length) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '角色不存在或已删除');
    }
    const foundIds = new Set(found.map((role) => role.id));
    if (roleIds.some((id) => !foundIds.has(id))) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '角色不存在或已删除');
    }
  }

  async visibilityFieldsByAgentIds(agentIds: number[]): Promise<Map<number, AgentVisibilityFields>> {
    const rows = await this.repo.listActiveRowsByAgentIds(agentIds);
    const map = new Map<number, AgentVisibilityFields>();
    for (const id of agentIds) {
      map.set(id, { visibleRoleIds: [], visibleRoleNames: [] });
    }
    for (const row of rows) {
      const current = map.get(row.agentId) ?? { visibleRoleIds: [], visibleRoleNames: [] };
      current.visibleRoleIds.push(row.roleId);
      current.visibleRoleNames.push(row.roleName);
      map.set(row.agentId, current);
    }
    for (const fields of map.values()) {
      const paired = fields.visibleRoleIds.map((id, index) => ({
        id,
        name: fields.visibleRoleNames[index] ?? '',
      }));
      paired.sort((a, b) => a.name.localeCompare(b.name, 'zh') || a.id - b.id);
      fields.visibleRoleIds = paired.map((item) => item.id);
      fields.visibleRoleNames = paired.map((item) => item.name);
    }
    return map;
  }

  async isAgentVisibleToUser(
    userId: number,
    agent: Pick<Agent, 'id' | 'enabled' | 'clientVisible'>,
  ): Promise<boolean> {
    if (!isEnabled(agent) || !isClientVisible(agent)) return false;
    if (agent.id == null) return false;
    const roleIds = await this.repo.listActiveRoleIds(agent.id);
    if (roleIds.length === 0) return true;
    const userRoleIds = new Set(
      (await this.userRoles.getUserRoles(userId))
        .map((role) => role.id)
        .filter((id): id is number => id != null),
    );
    return roleIds.some((roleId) => userRoleIds.has(roleId));
  }

  async filterAgentsForClient(userId: number, agents: Agent[]): Promise<Agent[]> {
    if (agents.length === 0) return agents;
    const agentIds = agents.map((agent) => agent.id).filter((id): id is number => id != null);
    const rows = await this.repo.listActiveRowsByAgentIds(agentIds);
    const rolesByAgent = new Map<number, number[]>();
    for (const row of rows) {
      const list = rolesByAgent.get(row.agentId) ?? [];
      list.push(row.roleId);
      rolesByAgent.set(row.agentId, list);
    }
    const userRoleIds = new Set(
      (await this.userRoles.getUserRoles(userId))
        .map((role) => role.id)
        .filter((id): id is number => id != null),
    );
    return agents.filter((agent) => {
      if (agent.id == null) return false;
      if (!isEnabled(agent) || !isClientVisible(agent)) return false;
      const restricted = rolesByAgent.get(agent.id);
      if (restricted == null || restricted.length === 0) return true;
      return restricted.some((roleId) => userRoleIds.has(roleId));
    });
  }

  deleteByAgentId(agentId: number): Promise<void> {
    return this.repo.deleteByAgentId(agentId);
  }

  deleteByRoleId(roleId: number, db?: Db): Promise<void> {
    return this.repo.deleteByRoleId(roleId, db);
  }
}
