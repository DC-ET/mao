import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Db } from '../db/db.js';
import { notDeleted } from '../db/db.js';
import type {
  Agent,
  AgentExperience,
  AgentExperienceRepository,
  AgentFeaturedModelBindingRepository,
  AgentRepository,
  AgentPromptVersion,
  AgentSuggestedQuestion,
  AgentSuggestedQuestionRepository,
} from './types.js';

export class MysqlAgentRepository implements AgentRepository, AgentFeaturedModelBindingRepository {
  constructor(private readonly db: Db) {}

  selectList(
    keyword?: string | null,
    includeDisabled = false,
    clientVisibleOnly = false,
    missingGitAllowedDomains = false,
  ): Promise<Agent[]> {
    const where: string[] = [notDeleted()];
    const params: unknown[] = [];
    if (!includeDisabled) {
      where.push('enabled = 1');
    }
    if (clientVisibleOnly) {
      where.push('client_visible = 1');
    }
    if (missingGitAllowedDomains) {
      where.push('git_allowed_domains IS NULL');
    }
    if (keyword != null && keyword.length > 0) {
      where.push('name LIKE ?');
      params.push(`%${keyword}%`);
    }
    return this.db.query<Agent>(
      `SELECT * FROM agent WHERE ${where.join(' AND ')} ORDER BY is_default DESC, created_at DESC`,
      params,
    );
  }

  findById(id: number): Promise<Agent | null> {
    return this.db.queryOne<Agent>(`SELECT * FROM agent WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  selectById(id: number): Promise<Agent | null> {
    return this.findById(id);
  }

  async findByIds(ids: number[]): Promise<Agent[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.db.query<Agent>(
      `SELECT * FROM agent WHERE id IN (${placeholders}) AND ${notDeleted()}`,
      ids,
    );
  }

  findDefault(): Promise<Agent | null> {
    return this.db.queryOne<Agent>(
      `SELECT * FROM agent WHERE is_default = 1 AND enabled = 1 AND ${notDeleted()} LIMIT 1`,
    );
  }

  /**
   * 不过滤软删的轻量查询（技术方案 2026-11-06 D1）：只取 git_allowed_domains 一列。
   * 用 query（数组）而非 queryOne 以区分「行不存在」与「行存在但值为 NULL」。
   */
  async selectGitAllowedDomainsById(id: number): Promise<{ domains: string | null } | null> {
    const rows = await this.db.query<{ domains: string | null }>(
      'SELECT git_allowed_domains AS domains FROM agent WHERE id = ?',
      [id],
    );
    if (rows.length === 0) {
      return null;
    }
    return { domains: rows[0].domains ?? null };
  }

  /** 绑定该模型（image_model_id / audio_model_id 任一）的未删除 Agent 数（模型类型变更守卫用）。 */
  async countBindingsByModelId(modelId: number): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM agent
       WHERE (image_model_id = ? OR audio_model_id = ?) AND ${notDeleted()}`,
      [modelId, modelId],
    );
    return Number(row?.cnt ?? 0);
  }

  /** 模型软删前清理 Agent 绑定（2026-11-27）：两列分别置 NULL；返回清理的绑定列总数。 */
  async clearByModelId(modelId: number): Promise<number> {
    const image = await this.db.execute(
      `UPDATE agent SET image_model_id = NULL WHERE image_model_id = ? AND ${notDeleted()}`,
      [modelId],
    );
    const audio = await this.db.execute(
      `UPDATE agent SET audio_model_id = NULL WHERE audio_model_id = ? AND ${notDeleted()}`,
      [modelId],
    );
    return Number(image.affectedRows ?? 0) + Number(audio.affectedRows ?? 0);
  }

  async insert(
    agent: Agent,
    afterInsert?: (tx: Db, id: number) => Promise<void>,
  ): Promise<number> {
    const id = await this.db.transaction(async (tx) => {
      const id = await tx.insert('agent', {
        name: agent.name,
        description: agent.description,
        avatarUrl: agent.avatarUrl ?? null,
        systemPrompt: agent.systemPrompt,
        creatorId: agent.creatorId,
        configJson: agent.configJson,
        skillNames: agent.skillNames,
        mcpServerIds: agent.mcpServerIds,
        httpToolIds: agent.httpToolIds,
        featuredTools: agent.featuredTools ?? null,
        reportIssueEnabled: agent.reportIssueEnabled ?? 1,
        imageModelId: agent.imageModelId ?? null,
        audioModelId: agent.audioModelId ?? null,
        gitAllowedDomains: agent.gitAllowedDomains ?? null,
        defaultModelId: agent.defaultModelId ?? null,
        isDefault: agent.isDefault ?? 0,
        enabled: agent.enabled ?? 1,
        clientVisible: agent.clientVisible ?? 1,
        experienceLibraryEnabled: agent.experienceLibraryEnabled ?? 1,
        deleted: 0,
      });
      await tx.insert('agent_prompt_versions', {
        agentId: id, version: 1, systemPrompt: agent.systemPrompt,
        operatorId: agent.creatorId ?? null, sourceVersion: null,
      });
      if (afterInsert != null) await afterInsert(tx, id);
      return id;
    });
    agent.id = id;
    return id;
  }

  async updateById(
    agent: Agent,
    operatorId: number,
    writePrompt: boolean,
    afterUpdate?: (tx: Db) => Promise<void>,
  ): Promise<void> {
    if (agent.id == null) return;
    await this.db.transaction(async (tx) => {
      const current = await tx.queryOne<Agent>(
        `SELECT * FROM agent WHERE id = ? AND ${notDeleted()} FOR UPDATE`, [agent.id],
      );
      if (!current) throw new BusinessException(ErrorCode.AGENT_NOT_FOUND);
      if (!writePrompt) agent.systemPrompt = current.systemPrompt;
      await tx.updateById('agent', agent.id!, {
        name: agent.name,
        description: agent.description,
        avatarUrl: agent.avatarUrl ?? null,
        systemPrompt: agent.systemPrompt,
        creatorId: agent.creatorId,
        configJson: agent.configJson,
        skillNames: agent.skillNames ?? null,
        mcpServerIds: agent.mcpServerIds ?? null,
        httpToolIds: agent.httpToolIds ?? null,
        featuredTools: agent.featuredTools ?? null,
        // 全量回写：service 层已合并好最终值（undefined 不回写该列由 service 先读当前值兜底）。
        reportIssueEnabled: agent.reportIssueEnabled ?? 1,
        // 全量回写：service 层已按「undefined=不修改 / null=清空」合并好最终值（与 featuredTools 同款口径）。
        imageModelId: agent.imageModelId ?? null,
        audioModelId: agent.audioModelId ?? null,
        // 全量回写：'[]' 字符串原样保留（不能被 ?? null 折叠），否则无法表达「显式禁止」（技术方案 2026-11-06）
        gitAllowedDomains: agent.gitAllowedDomains ?? null,
        defaultModelId: agent.defaultModelId ?? null,
        isDefault: agent.isDefault,
        clientVisible: agent.clientVisible ?? 1,
        experienceLibraryEnabled: agent.experienceLibraryEnabled ?? 1,
      });
      if (agent.systemPrompt !== current.systemPrompt) {
        await this.appendPromptVersion(tx, agent.id!, agent.systemPrompt, operatorId, null);
      }
      if (afterUpdate != null) await afterUpdate(tx);
    });
  }

  listPromptVersions(agentId: number): Promise<AgentPromptVersion[]> {
    return this.db.query<AgentPromptVersion>(
      'SELECT * FROM agent_prompt_versions WHERE agent_id = ? ORDER BY version DESC', [agentId],
    );
  }

  private async appendPromptVersion(
    tx: Db, agentId: number, systemPrompt: string,
    operatorId: number | null, sourceVersion: number | null,
  ): Promise<void> {
    const latest = await tx.queryOne<{ version: number }>(
      'SELECT version FROM agent_prompt_versions WHERE agent_id = ? ORDER BY version DESC LIMIT 1', [agentId],
    );
    await tx.insert('agent_prompt_versions', {
      agentId, version: (latest?.version ?? 0) + 1, systemPrompt, operatorId, sourceVersion,
    });
  }

  async rollbackPrompt(agentId: number, version: number, operatorId: number): Promise<Agent> {
    return this.db.transaction(async (tx) => {
      const agent = await tx.queryOne<Agent>(`SELECT * FROM agent WHERE id = ? AND ${notDeleted()} FOR UPDATE`, [agentId]);
      if (!agent) throw new BusinessException(ErrorCode.AGENT_NOT_FOUND);
      const target = await tx.queryOne<AgentPromptVersion>('SELECT * FROM agent_prompt_versions WHERE agent_id = ? AND version = ?', [agentId, version]);
      if (!target) throw new BusinessException(ErrorCode.PARAM_INVALID, '提示词版本不存在');
      if (target.systemPrompt !== agent.systemPrompt) {
        await tx.updateById('agent', agentId, { systemPrompt: target.systemPrompt });
        await this.appendPromptVersion(tx, agentId, target.systemPrompt, operatorId, version);
        agent.systemPrompt = target.systemPrompt;
      }
      return agent;
    });
  }

  async deleteById(id: number): Promise<void> {
    await this.db.updateById('agent', id, { deleted: 1 });
  }

  async updateEnabled(id: number, enabled: number): Promise<void> {
    await this.db.updateById('agent', id, { enabled });
  }

  async updateExperienceLibraryEnabled(id: number, experienceLibraryEnabled: number): Promise<void> {
    await this.db.updateById('agent', id, { experienceLibraryEnabled });
  }

  async clearDefaultFlag(): Promise<void> {
    await this.db.execute(`UPDATE agent SET is_default = 0 WHERE is_default = 1 AND ${notDeleted()}`);
  }

  async removeSkillName(skillName: string): Promise<number> {
    // 从所有 agent 的 skillNames JSON 数组中移除指定 skillName
    // 如果移除后数组为空，则置为 NULL
    const raw = await this.db.query<{ id: number; skillNames: string | null }>(
      `SELECT id, skill_names AS skillNames FROM agent WHERE skill_names IS NOT NULL AND ${notDeleted()}`,
    );
    let affected = 0;
    for (const row of raw) {
      if (row.skillNames == null) continue;
      try {
        const names: string[] = JSON.parse(row.skillNames);
        const idx = names.indexOf(skillName);
        if (idx === -1) continue;
        names.splice(idx, 1);
        const newVal = names.length === 0 ? null : JSON.stringify(names);
        await this.db.updateById('agent', row.id, { skillNames: newVal });
        affected++;
      } catch {
        // 跳过解析失败的记录
        continue;
      }
    }
    return affected;
  }
}

export class MysqlAgentExperienceRepository implements AgentExperienceRepository {
  constructor(private readonly db: Db) {}

  listByAgentId(agentId: number): Promise<AgentExperience[]> {
    return this.db.query<AgentExperience>(
      'SELECT * FROM agent_experiences WHERE agent_id = ? ORDER BY sort_order ASC, id ASC',
      [agentId],
    );
  }

  listEnabledByAgentId(agentId: number): Promise<AgentExperience[]> {
    return this.db.query<AgentExperience>(
      'SELECT * FROM agent_experiences WHERE agent_id = ? AND enabled = 1 ORDER BY sort_order ASC, id ASC',
      [agentId],
    );
  }

  findById(id: number): Promise<AgentExperience | null> {
    return this.db.queryOne<AgentExperience>('SELECT * FROM agent_experiences WHERE id = ?', [id]);
  }

  async insert(experience: AgentExperience): Promise<number> {
    const id = await this.db.insert('agent_experiences', {
      agentId: experience.agentId,
      content: experience.content,
      sortOrder: experience.sortOrder ?? 0,
      enabled: experience.enabled ?? 1,
    });
    experience.id = id;
    return id;
  }

  async updateById(experience: AgentExperience): Promise<void> {
    if (experience.id == null) {
      return;
    }
    await this.db.updateById('agent_experiences', experience.id, {
      agentId: experience.agentId,
      content: experience.content,
      sortOrder: experience.sortOrder,
      enabled: experience.enabled,
    });
  }

  async deleteById(id: number): Promise<void> {
    await this.db.execute('DELETE FROM agent_experiences WHERE id = ?', [id]);
  }

  async deleteByAgentId(agentId: number): Promise<void> {
    await this.db.execute('DELETE FROM agent_experiences WHERE agent_id = ?', [agentId]);
  }
}

export class MysqlAgentSuggestedQuestionRepository implements AgentSuggestedQuestionRepository {
  constructor(private readonly db: Db) {}

  listByAgentId(agentId: number): Promise<AgentSuggestedQuestion[]> {
    return this.db.query<AgentSuggestedQuestion>(
      'SELECT * FROM agent_suggested_questions WHERE agent_id = ? ORDER BY sort_order ASC, id ASC',
      [agentId],
    );
  }

  findById(id: number): Promise<AgentSuggestedQuestion | null> {
    return this.db.queryOne<AgentSuggestedQuestion>(
      'SELECT * FROM agent_suggested_questions WHERE id = ?', [id],
    );
  }

  async insert(question: AgentSuggestedQuestion): Promise<number> {
    const id = await this.db.insert('agent_suggested_questions', {
      agentId: question.agentId,
      content: question.content,
      sortOrder: question.sortOrder ?? 0,
    });
    question.id = id;
    return id;
  }

  async updateById(question: AgentSuggestedQuestion): Promise<void> {
    if (question.id == null) return;
    await this.db.updateById('agent_suggested_questions', question.id, {
      agentId: question.agentId,
      content: question.content,
      sortOrder: question.sortOrder,
    });
  }

  async deleteById(id: number): Promise<void> {
    await this.db.execute('DELETE FROM agent_suggested_questions WHERE id = ?', [id]);
  }

  async deleteByAgentId(agentId: number): Promise<void> {
    await this.db.execute('DELETE FROM agent_suggested_questions WHERE agent_id = ?', [agentId]);
  }
}
