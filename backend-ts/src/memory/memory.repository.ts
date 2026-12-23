import type { Db } from '../db/db.js';
import { nowSql } from '../common/datetime.js';
import { hasText } from '../common/case.js';
import type { MemoryCaptureRuleRow, MemoryItemRow, MemoryListQuery, UserMemoryPreferenceRow } from './types.js';

/** 捕获 uk_memory_dedup 唯一键冲突（并发抽取同事实时转为更新分支）。 */
export function isDuplicateKeyError(e: unknown): boolean {
  return typeof e === 'object' && e != null && (e as { errno?: number }).errno === 1062;
}

/** 转义 LIKE 通配符（与 command.repository escapeLike 语义一致），配合 ESCAPE '\\' 反斜杠转义。 */
function escapeLike(keyword: string): string {
  return keyword.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

export class MemoryRepository {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  async page(query: MemoryListQuery): Promise<MemoryItemRow[]> {
    const { where, params } = this.buildFilter(query);
    const offset = (query.page - 1) * query.pageSize;
    return this.db.query<MemoryItemRow>(
      `SELECT * FROM \`memory_item\` WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`,
      [...params, query.pageSize, offset],
    );
  }

  async count(query: MemoryListQuery): Promise<number> {
    const { where, params } = this.buildFilter(query);
    const row = await this.db.queryOne<{ total: number }>(
      `SELECT COUNT(*) AS total FROM \`memory_item\` WHERE ${where}`,
      params,
    );
    return row?.total ?? 0;
  }

  /** 该用户 ACTIVE 状态记忆总量（D7 限额口径，含 DISMISSED 之外的全部 scope）。 */
  async countActive(userId: number): Promise<number> {
    const row = await this.db.queryOne<{ total: number }>(
      `SELECT COUNT(*) AS total FROM \`memory_item\` WHERE user_id = ? AND status = 'ACTIVE'`,
      [userId],
    );
    return row?.total ?? 0;
  }

  findById(id: number): Promise<MemoryItemRow | null> {
    return this.db.queryOne<MemoryItemRow>('SELECT * FROM `memory_item` WHERE id = ?', [id]);
  }

  findByHash(userId: number, dedupHash: string): Promise<MemoryItemRow | null> {
    return this.db.queryOne<MemoryItemRow>(
      'SELECT * FROM `memory_item` WHERE user_id = ? AND dedup_hash = ?',
      [userId, dedupHash],
    );
  }

  async insert(row: MemoryItemRow): Promise<number> {
    return this.db.insert('memory_item', {
      userId: row.userId,
      scope: row.scope,
      projectKey: row.projectKey ?? '',
      content: row.content,
      source: row.source ?? 'MANUAL',
      status: row.status ?? 'ACTIVE',
      dedupHash: row.dedupHash,
      originSessionId: row.originSessionId ?? null,
    });
  }

  async updateContent(id: number, content: string, dedupHash: string, db?: Db): Promise<void> {
    await (db ?? this.db).execute(
      'UPDATE `memory_item` SET content = ?, dedup_hash = ? WHERE id = ?',
      [content, dedupHash, id],
    );
  }

  async updateStatus(id: number, status: string, db?: Db): Promise<void> {
    await (db ?? this.db).execute('UPDATE `memory_item` SET status = ? WHERE id = ?', [status, id]);
  }

  /**
   * 置为 DISMISSED 并写入来源标记（2026-11-15 技术方案 E1/E3/E4）：不传 status 拼死值，
   * 强制两条置 DISMISSED 路径（用户/管理员显式忽略、溢出淘汰）都必须显式选择 reason，杜绝残留。
   * 恢复（→ACTIVE）走 updateStatus，不动本列。
   */
  async dismiss(id: number, reason: 'USER' | 'EVICTED', db?: Db): Promise<void> {
    await (db ?? this.db).execute(
      "UPDATE `memory_item` SET status = 'DISMISSED', dismiss_reason = ? WHERE id = ?",
      [reason, id],
    );
  }

  /** 再次确认：仅刷新 updated_at，让高频事实在注入排序中稳定占据名额。 */
  async touch(id: number): Promise<void> {
    await this.db.execute('UPDATE `memory_item` SET updated_at = ? WHERE id = ?', [nowSql(), id]);
  }

  async deleteById(id: number): Promise<void> {
    await this.db.execute('DELETE FROM `memory_item` WHERE id = ?', [id]);
  }

  /**
   * 注入查询：USER 级 ACTIVE 按 updated_at DESC 截断（D7 上限 8 条）。
   * 内层先按「最新」截断出名额，外层再按 id ASC 输出：选择口径完全不变（仍取最新 N 条），
   * 但注入顺序稳定——否则任一条记忆被 touch（用户编辑 / 别的会话结束触发抽取）都会重排
   * 整个记忆块，打掉 system 之后的一切前缀缓存（技术方案 2026-10-12 §4.4）。
   */
  listActiveUser(userId: number, limit: number): Promise<MemoryItemRow[]> {
    return this.db.query<MemoryItemRow>(
      `SELECT * FROM (
         SELECT * FROM \`memory_item\`
          WHERE user_id = ? AND scope = 'USER' AND status = 'ACTIVE'
          ORDER BY updated_at DESC, id DESC LIMIT ?
       ) t ORDER BY t.id ASC`,
      [userId, limit],
    );
  }

  /** 注入查询：PROJECT 级 ACTIVE 按 (userId, projectKey) 定位，同序截断（D7 上限 12 条）；输出顺序同 USER 段稳定为 id ASC。 */
  listActiveProject(userId: number, projectKey: string, limit: number): Promise<MemoryItemRow[]> {
    return this.db.query<MemoryItemRow>(
      `SELECT * FROM (
         SELECT * FROM \`memory_item\`
          WHERE user_id = ? AND scope = 'PROJECT' AND project_key = ? AND status = 'ACTIVE'
          ORDER BY updated_at DESC, id DESC LIMIT ?
       ) t ORDER BY t.id ASC`,
      [userId, projectKey, limit],
    );
  }

  findPreference(userId: number): Promise<UserMemoryPreferenceRow | null> {
    return this.db.queryOne<UserMemoryPreferenceRow>(
      'SELECT * FROM `user_memory_preference` WHERE user_id = ?',
      [userId],
    );
  }

  async insertPreference(userId: number, enabled: boolean): Promise<void> {
    await this.db.insert('user_memory_preference', {
      userId,
      autoCaptureEnabled: enabled ? 1 : 0,
    });
  }

  async updatePreference(userId: number, enabled: boolean): Promise<void> {
    await this.db.execute(
      'UPDATE `user_memory_preference` SET auto_capture_enabled = ? WHERE user_id = ?',
      [enabled ? 1 : 0, userId],
    );
  }

  // ── 用户采集规则（2026-12-23 技术方案 §4.2） ──

  /** 抽取用：当前用户全部启用规则的正文，按 id 升序（无条数上限，prompt 侧另有字符预算）。 */
  async listEnabledRules(userId: number): Promise<string[]> {
    const rows = await this.db.query<MemoryCaptureRuleRow>(
      'SELECT content FROM `user_memory_capture_rule` WHERE user_id = ? AND enabled = 1 ORDER BY id ASC',
      [userId],
    );
    return rows.map((row) => row.content ?? '').filter(hasText);
  }

  /** 设置页展示：含停用项，按 id 升序。 */
  listRules(userId: number): Promise<MemoryCaptureRuleRow[]> {
    return this.db.query<MemoryCaptureRuleRow>(
      'SELECT id, user_id, content, enabled, created_at, updated_at FROM `user_memory_capture_rule` WHERE user_id = ? ORDER BY id ASC',
      [userId],
    );
  }

  /** 归属校验用（存在性与归属均由 service 先判，不依赖 UPDATE 影响行数）。 */
  findRule(userId: number, id: number): Promise<MemoryCaptureRuleRow | null> {
    return this.db.queryOne<MemoryCaptureRuleRow>(
      'SELECT id, user_id, content, enabled, created_at, updated_at FROM `user_memory_capture_rule` WHERE id = ? AND user_id = ?',
      [id, userId],
    );
  }

  async insertRule(userId: number, content: string): Promise<number> {
    return this.db.insert('user_memory_capture_rule', { userId, content, enabled: 1 });
  }

  /** 同值更新在 MySQL 下 affectedRows=0，调用方必须先经 findRule 判存在，不要以影响行数判不存在。 */
  async updateRule(userId: number, id: number, patch: { content?: string; enabled?: boolean }): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.content !== undefined) {
      sets.push('content = ?');
      params.push(patch.content);
    }
    if (patch.enabled !== undefined) {
      sets.push('enabled = ?');
      params.push(patch.enabled ? 1 : 0);
    }
    if (sets.length === 0) return;
    await this.db.execute(
      `UPDATE \`user_memory_capture_rule\` SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
      [...params, id, userId],
    );
  }

  /** 硬删（规则是配置不是事实，不软删）。 */
  async deleteRule(userId: number, id: number): Promise<void> {
    await this.db.execute('DELETE FROM `user_memory_capture_rule` WHERE id = ? AND user_id = ?', [id, userId]);
  }

  /** D13 比较集：某分组的 AUTO ACTIVE 行（USER 组 projectKey 传 null）。 */
  listActiveForDedup(userId: number, scope: string, projectKey?: string | null): Promise<MemoryItemRow[]> {
    const conditions = ['user_id = ?', 'scope = ?', "status = 'ACTIVE'", "source = 'AUTO'"];
    const params: unknown[] = [userId, scope];
    if (hasText(projectKey)) {
      conditions.push('project_key = ?');
      params.push(projectKey);
    }
    return this.db.query<MemoryItemRow>(
      `SELECT id, scope, project_key, content FROM \`memory_item\` WHERE ${conditions.join(' AND ')}
       ORDER BY updated_at DESC, id DESC`,
      params,
    );
  }

  /** D14 溢出淘汰源：某分组最旧的 AUTO ACTIVE 行（排除刚被本轮回改的行，其 updated_at 已刷新排在后面）。 */
  listStaleAuto(userId: number, scope: string, projectKey: string | null, limit: number): Promise<MemoryItemRow[]> {
    const conditions = ['user_id = ?', 'scope = ?', "status = 'ACTIVE'", "source = 'AUTO'"];
    const params: unknown[] = [userId, scope];
    if (hasText(projectKey)) {
      conditions.push('project_key = ?');
      params.push(projectKey);
    }
    return this.db.query<MemoryItemRow>(
      `SELECT id FROM \`memory_item\` WHERE ${conditions.join(' AND ')}
       ORDER BY updated_at ASC, id ASC LIMIT ?`,
      [...params, limit],
    );
  }

  /**
   * D13 负面约束集：最近「用户显式忽略」（dismiss_reason=USER）的 content 列表，MANUAL/AUTO 均含。
   * 系统淘汰行（EVICTED）不进：淘汰仅代表容量不足，不代表用户态度（2026-11-15 技术方案 E2）。
   */
  listDismissedContents(userId: number, limit: number): Promise<MemoryItemRow[]> {
    return this.db.query<MemoryItemRow>(
      `SELECT content FROM \`memory_item\` WHERE user_id = ? AND status = 'DISMISSED' AND dismiss_reason = 'USER'
       ORDER BY updated_at DESC, id DESC LIMIT ?`,
      [userId, limit],
    );
  }

  /**
   * 列表过滤条件。user_id 条件仅当 userId 为正整数时追加（跨用户列表是 admin 专属能力，
   * D5 的「跨用户必须至少一个过滤条件」由路由层裁决，仓库层不重复把关）。
   */
  private buildFilter(query: MemoryListQuery): { where: string; params: unknown[] } {
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (Number.isSafeInteger(query.userId) && (query.userId as number) > 0) {
      conditions.push('user_id = ?');
      params.push(query.userId);
    }
    if (query.scope) {
      conditions.push('scope = ?');
      params.push(query.scope);
    }
    if (query.source) {
      conditions.push('source = ?');
      params.push(query.source);
    }
    if (query.projectKey) {
      conditions.push('project_key = ?');
      params.push(query.projectKey);
    }
    if (query.status) {
      conditions.push('status = ?');
      params.push(query.status);
    }
    if (query.updatedFrom) {
      conditions.push('updated_at >= ?');
      params.push(query.updatedFrom);
    }
    if (query.updatedTo) {
      conditions.push('updated_at <= ?');
      params.push(query.updatedTo);
    }
    const keyword = typeof query.keyword === 'string' && query.keyword.trim() !== '' ? query.keyword.trim() : null;
    if (keyword != null) {
      // 关键词对 content / project_key 做包含匹配；通配符转义按字面匹配（跨用户无索引兜底时靠 D5 过滤裁剪扫描面）
      conditions.push("(content LIKE CONCAT('%', ?, '%') ESCAPE '\\\\' OR project_key LIKE CONCAT('%', ?, '%') ESCAPE '\\\\')");
      const escaped = escapeLike(keyword);
      params.push(escaped, escaped);
    }
    // 兜底：调用方未给任何条件时按恒真拼接（admin 路由已保证跨用户必有过滤），避免拼出 WHERE 后缀为空
    return { where: conditions.length > 0 ? conditions.join(' AND ') : '1 = 1', params };
  }
}
