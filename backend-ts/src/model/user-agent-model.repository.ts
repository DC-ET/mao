import type { Db } from '../db/db.js';
import type { UserAgentModelPreference } from './user-agent-model.types.js';

/** 用户 × Agent 模型偏好仓储：一行一个生效偏好，UNIQUE(user_id, agent_id)。 */
export class MysqlUserAgentModelRepository {
  constructor(private readonly db: Db) {}

  findOne(userId: number, agentId: number): Promise<UserAgentModelPreference | null> {
    return this.db.queryOne<UserAgentModelPreference>(
      'SELECT * FROM `user_agent_model_preference` WHERE `user_id` = ? AND `agent_id` = ?',
      [userId, agentId],
    );
  }

  /** 解析专用：Agent 有效性与偏好一次联表查出，避免每条通道消息多打一次 Agent 表。 */
  findEffective(userId: number, agentId: number): Promise<UserAgentModelPreference | null> {
    return this.db.queryOne<UserAgentModelPreference>(
      `SELECT p.* FROM \`user_agent_model_preference\` p
       JOIN \`agent\` a ON a.\`id\` = p.\`agent_id\` AND a.\`deleted\` = 0 AND a.\`enabled\` = 1
       WHERE p.\`user_id\` = ? AND p.\`agent_id\` = ?`,
      [userId, agentId],
    );
  }

  listByUser(userId: number): Promise<UserAgentModelPreference[]> {
    return this.db.query<UserAgentModelPreference>(
      'SELECT * FROM `user_agent_model_preference` WHERE `user_id` = ? ORDER BY `agent_id` ASC',
      [userId],
    );
  }

  /** 同一用户 + Agent 覆盖写；依赖唯一键保证并发下仍是一行。 */
  async upsert(userId: number, agentId: number, modelId: number): Promise<void> {
    await this.db.execute(
      `INSERT INTO \`user_agent_model_preference\` (\`user_id\`, \`agent_id\`, \`model_id\`)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE \`model_id\` = VALUES(\`model_id\`)`,
      [userId, agentId, modelId],
    );
  }

  async delete(userId: number, agentId: number): Promise<void> {
    await this.db.execute(
      'DELETE FROM `user_agent_model_preference` WHERE `user_id` = ? AND `agent_id` = ?',
      [userId, agentId],
    );
  }
}
