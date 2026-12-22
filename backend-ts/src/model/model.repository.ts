import type { Db } from '../db/db.js';
import { notDeleted } from '../db/db.js';
import { hasText } from '../common/case.js';
import type { LlmModel, LlmModelRepository, ModelListFilter, SessionModelRepository } from './types.js';

export class MysqlLlmModelRepository implements LlmModelRepository {
  constructor(private readonly db: Db) {}

  async selectPage(
    page: number,
    size: number,
    filter: ModelListFilter,
  ): Promise<{ records: LlmModel[]; total: number }> {
    const where: string[] = [notDeleted()];
    const params: unknown[] = [];
    if (hasText(filter.keyword ?? undefined)) {
      const value = `%${filter.keyword!.trim()}%`;
      where.push('(name LIKE ? OR model_id LIKE ? OR provider LIKE ?)');
      params.push(value, value, value);
    }
    if (hasText(filter.provider ?? undefined)) {
      where.push('provider = ?');
      params.push(filter.provider!.trim());
    }
    if (filter.status != null) {
      where.push('status = ?');
      params.push(filter.status);
    }
    if (filter.supportsVision != null) {
      where.push('supports_vision = ?');
      params.push(filter.supportsVision);
    }
    if (filter.isDefault != null) {
      where.push('is_default = ?');
      params.push(filter.isDefault);
    }
    if (hasText(filter.modelType ?? undefined)) {
      where.push('model_type = ?');
      params.push(filter.modelType!.trim());
    }
    if (filter.clientVisible != null) {
      where.push('client_visible = ?');
      params.push(filter.clientVisible);
    }
    const whereSql = where.join(' AND ');
    const countRow = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM llm_model WHERE ${whereSql}`,
      params,
    );
    const total = Number(countRow?.cnt ?? 0);
    const current = Math.max(page, 1);
    const offset = (current - 1) * size;
    const records = await this.db.query<LlmModel>(
      `SELECT * FROM llm_model WHERE ${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, size, offset],
    );
    return { records, total };
  }

  async listProviders(): Promise<string[]> {
    const rows = await this.db.query<{ provider: string | null }>(
      `SELECT DISTINCT provider FROM llm_model WHERE provider IS NOT NULL AND ${notDeleted()} ORDER BY provider ASC`,
    );
    return rows.map((row) => row.provider).filter((provider): provider is string => provider != null);
  }

  listActiveText(clientVisibleOnly = false): Promise<LlmModel[]> {
    const visibleOnly = clientVisibleOnly ? ' AND client_visible = 1' : '';
    return this.db.query<LlmModel>(
      `SELECT * FROM llm_model WHERE status = 1 AND model_type = 'text'${visibleOnly} AND ${notDeleted()} ORDER BY name ASC`,
    );
  }

  findFirstActiveByType(modelType: string): Promise<LlmModel | null> {
    return this.db.queryOne<LlmModel>(
      `SELECT * FROM llm_model WHERE status = 1 AND model_type = ? AND ${notDeleted()} ORDER BY id ASC LIMIT 1`,
      [modelType],
    );
  }

  /**
   * 语音模型专用查询（技术方案 2026-11-27 §5.3.1 / 2026-12-22 语音生成双协议）：
   * 只认 OpenAI 兼容（Chat 音频输出）与 openai-speech（专用 TTS）协议。
   * Anthropic / Responses 适配器不序列化 audio，配了也「成功但无音频」；
   * id 最小但协议不兼容时跳过，继续取下一条可用行。
   */
  findFirstActiveAudioModel(): Promise<LlmModel | null> {
    return this.db.queryOne<LlmModel>(
      `SELECT * FROM llm_model
       WHERE status = 1
         AND model_type = 'audio'
         AND (api_protocol IS NULL OR api_protocol = '' OR api_protocol = 'openai-compatible' OR api_protocol = 'openai-speech')
         AND ${notDeleted()}
       ORDER BY id ASC
       LIMIT 1`,
    );
  }

  /** audio 的协议兼容过滤片段（默认查询 / 候选列表共用，口径同 findFirstActiveAudioModel）。 */
  private static readonly AUDIO_PROTOCOL_SQL =
    ` AND (api_protocol IS NULL OR api_protocol = '' OR api_protocol = 'openai-compatible' OR api_protocol = 'openai-speech')`;

  findDefaultByType(modelType: string): Promise<LlmModel | null> {
    const audioFilter = modelType === 'audio' ? MysqlLlmModelRepository.AUDIO_PROTOCOL_SQL : '';
    return this.db.queryOne<LlmModel>(
      `SELECT * FROM llm_model WHERE is_default = 1 AND status = 1 AND model_type = ?${audioFilter} AND ${notDeleted()} LIMIT 1`,
      [modelType],
    );
  }

  listActiveByType(modelType: string): Promise<LlmModel[]> {
    const audioFilter = modelType === 'audio' ? MysqlLlmModelRepository.AUDIO_PROTOCOL_SQL : '';
    return this.db.query<LlmModel>(
      `SELECT * FROM llm_model WHERE status = 1 AND model_type = ?${audioFilter} AND ${notDeleted()} ORDER BY id ASC`,
      [modelType],
    );
  }

  findDefault(): Promise<LlmModel | null> {
    return this.db.queryOne<LlmModel>(
      `SELECT * FROM llm_model WHERE is_default = 1 AND status = 1 AND model_type = 'text' AND ${notDeleted()} LIMIT 1`,
    );
  }

  findById(id: number): Promise<LlmModel | null> {
    return this.db.queryOne<LlmModel>(`SELECT * FROM llm_model WHERE id = ? AND ${notDeleted()}`, [id]);
  }

  selectById(id: number): Promise<LlmModel | null> {
    return this.findById(id);
  }

  selectDefault(): Promise<LlmModel | null> {
    return this.findDefault();
  }

  async findByIds(ids: number[]): Promise<LlmModel[]> {
    if (ids.length === 0) return [];
    const placeholders = ids.map(() => '?').join(',');
    return this.db.query<LlmModel>(
      `SELECT * FROM llm_model WHERE id IN (${placeholders}) AND ${notDeleted()}`,
      ids,
    );
  }

  async insert(model: LlmModel): Promise<number> {
    const id = await this.db.insert('llm_model', {
      name: model.name,
      provider: model.provider,
      apiProtocol: model.apiProtocol,
      effort: model.effort,
      ttsVoice: model.ttsVoice ?? '',
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      modelId: model.modelId,
      modelType: model.modelType ?? 'text',
      clientImpersonation: model.clientImpersonation ?? 'none',
      authType: model.authType ?? 'api_key',
      contextWindowTokens: model.contextWindowTokens,
      maxRequestBodyBytes: model.maxRequestBodyBytes ?? null,
      priceInput: model.priceInput ?? null,
      priceCacheRead: model.priceCacheRead ?? null,
      priceCacheWrite: model.priceCacheWrite ?? null,
      priceOutput: model.priceOutput ?? null,
      status: model.status ?? 1,
      supportsVision: model.supportsVision ?? 0,
      isDefault: model.isDefault ?? 0,
      clientVisible: model.clientVisible ?? 1,
      deleted: 0,
    });
    model.id = id;
    return id;
  }

  async updateById(model: LlmModel): Promise<void> {
    if (model.id == null) {
      return;
    }
    await this.db.updateById('llm_model', model.id, {
      name: model.name,
      provider: model.provider,
      apiProtocol: model.apiProtocol,
      effort: model.effort,
      ttsVoice: model.ttsVoice ?? '',
      baseUrl: model.baseUrl,
      apiKey: model.apiKey,
      modelId: model.modelId,
      modelType: model.modelType,
      clientImpersonation: model.clientImpersonation ?? 'none',
      authType: model.authType ?? 'api_key',
      contextWindowTokens: model.contextWindowTokens,
      maxRequestBodyBytes: model.maxRequestBodyBytes ?? null,
      priceInput: model.priceInput ?? null,
      priceCacheRead: model.priceCacheRead ?? null,
      priceCacheWrite: model.priceCacheWrite ?? null,
      priceOutput: model.priceOutput ?? null,
      status: model.status,
      supportsVision: model.supportsVision,
      isDefault: model.isDefault,
      clientVisible: model.clientVisible ?? 1,
    });
  }

  async deleteById(id: number): Promise<void> {
    await this.db.updateById('llm_model', id, { deleted: 1 });
  }

  /** 只清同一 model_type 的默认标记：图片/语音默认与文本默认互不影响（2026-11-27 特色工具模型绑定）。 */
  async clearDefaultFlag(modelType: string): Promise<void> {
    await this.db.execute(
      `UPDATE llm_model SET is_default = 0 WHERE is_default = 1 AND model_type = ? AND ${notDeleted()}`,
      [modelType],
    );
  }

  /** 除 id 外启用中的 text 模型数：停用默认模型前的「还有没有别的默认可用」守位。 */
  async countActiveTextExcept(id: number): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM llm_model WHERE status = 1 AND model_type = 'text' AND id <> ? AND ${notDeleted()}`,
      [id],
    );
    return Number(row?.cnt ?? 0);
  }

  /**
   * 启用且可用的 text 模型数：readiness 就绪判定用（0 = 实例还没法对话；口径与 findDefault / listActiveText 一致）。
   * 凭证方式为 ecp 的模型没有固定 Key，同样计入「可用」——否则纯 ECP 模型的实例会被误判为未就绪。
   */
  async countEnabledWithApiKey(): Promise<number> {
    const row = await this.db.queryOne<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM llm_model WHERE status = 1 AND model_type = 'text' AND (auth_type = 'ecp' OR (api_key IS NOT NULL AND api_key <> '')) AND ${notDeleted()}`,
    );
    return Number(row?.cnt ?? 0);
  }

  async listModelIdsByType(modelType: string): Promise<string[]> {
    const rows = await this.db.query<{ modelId: string | null }>(
      `SELECT DISTINCT model_id AS modelId FROM llm_model WHERE model_type = ? AND ${notDeleted()}`,
      [modelType],
    );
    return rows
      .map((row) => (row.modelId ?? '').trim())
      .filter((id) => id !== '');
  }
}

export class MysqlSessionModelRepository implements SessionModelRepository {
  constructor(private readonly db: Db) {}

  /** 模型迁移不属于会话活动，保留 updated_at 以免扰乱会话列表排序。 */
  async reassignModelId(fromId: number, toId: number | null): Promise<void> {
    await this.db.execute(
      `UPDATE session SET model_id = ?, updated_at = updated_at WHERE model_id = ? AND ${notDeleted()}`,
      [toId, fromId],
    );
  }
}
