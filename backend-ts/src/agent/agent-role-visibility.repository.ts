import type { Db } from '../db/db.js';

export interface AgentRoleVisibilityRow {
  agentId: number;
  roleId: number;
  roleName: string;
}

export interface AgentRoleOption {
  id: number;
  name: string;
  code: string;
}

export interface RestrictedAgentForRole {
  id: number;
  name: string;
}

export class AgentRoleVisibilityRepository {
  constructor(private readonly db: Db) {}

  async listActiveRowsByAgentIds(agentIds: number[]): Promise<AgentRoleVisibilityRow[]> {
    if (agentIds.length === 0) return [];
    const placeholders = agentIds.map(() => '?').join(',');
    return this.db.query<AgentRoleVisibilityRow>(
      `SELECT v.agent_id AS agentId, v.role_id AS roleId, r.name AS roleName
       FROM agent_role_visibility v
       INNER JOIN role r ON r.id = v.role_id AND r.deleted = 0
       WHERE v.agent_id IN (${placeholders})
       ORDER BY v.agent_id, r.name, v.role_id`,
      agentIds,
    );
  }

  async listActiveRoleIds(agentId: number): Promise<number[]> {
    const rows = await this.db.query<{ roleId: number }>(
      `SELECT v.role_id AS roleId
       FROM agent_role_visibility v
       INNER JOIN role r ON r.id = v.role_id AND r.deleted = 0
       WHERE v.agent_id = ?
       ORDER BY v.role_id`,
      [agentId],
    );
    return rows.map((row) => row.roleId);
  }

  async replace(agentId: number, roleIds: readonly number[], db: Db = this.db): Promise<void> {
    await db.execute('DELETE FROM agent_role_visibility WHERE agent_id = ?', [agentId]);
    for (const roleId of roleIds) {
      await db.insert('agent_role_visibility', { agentId, roleId });
    }
  }

  async deleteByAgentId(agentId: number): Promise<void> {
    await this.db.execute('DELETE FROM agent_role_visibility WHERE agent_id = ?', [agentId]);
  }

  async deleteByRoleId(roleId: number, db: Db = this.db): Promise<void> {
    await db.execute('DELETE FROM agent_role_visibility WHERE role_id = ?', [roleId]);
  }

  listActiveRoles(): Promise<AgentRoleOption[]> {
    return this.db.query<AgentRoleOption>(
      'SELECT id, name, code FROM role WHERE deleted = 0 ORDER BY name ASC, id ASC',
    );
  }

  async findActiveRolesByIds(ids: number[]): Promise<AgentRoleOption[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.db.query<AgentRoleOption>(
      `SELECT id, name, code FROM role WHERE deleted = 0 AND id IN (${placeholders})`,
      ids,
    );
  }

  listRestrictedAgentsForRole(roleId: number): Promise<RestrictedAgentForRole[]> {
    return this.db.query<RestrictedAgentForRole>(
      `SELECT a.id AS id, a.name AS name
       FROM agent a
       INNER JOIN agent_role_visibility v ON v.agent_id = a.id
       INNER JOIN role r ON r.id = v.role_id AND r.deleted = 0
       WHERE v.role_id = ? AND a.deleted = 0
       ORDER BY a.name ASC, a.id ASC`,
      [roleId],
    );
  }
}
