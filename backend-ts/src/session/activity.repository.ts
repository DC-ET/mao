import type { Db } from '../db/db.js';
import { notDeleted } from '../db/db.js';
import type { SessionActivity, SessionTodo, SubagentExecution } from './types.js';

export class SessionActivityRepository {
  constructor(private readonly db: Db) {}

  async insert(activity: SessionActivity): Promise<number> {
    const id = await this.db.insert('session_activity', {
      sessionId: activity.sessionId,
      type: activity.type,
      target: activity.target,
      summary: activity.summary,
      detailJson: activity.detailJson,
      status: activity.status,
      durationMs: activity.durationMs,
    });
    activity.id = id;
    return id;
  }

  listBySession(sessionId: number, limit: number): Promise<SessionActivity[]> {
    return this.db.query<SessionActivity>(
      `SELECT * FROM session_activity WHERE session_id = ? ORDER BY created_at DESC LIMIT ?`,
      [sessionId, limit],
    );
  }

  /**
   * run 轨迹用：会话在 [startAtInclusive, endAtExclusive) 时间窗内的活动行。
   * 窗口由本页 run 的时间范围决定（两端传 null 表示该侧开放），走
   * idx_session_created（session_id, created_at，InnoDB 末尾隐含主键 id）顺序扫描，
   * 不再把长会话的全部活动行与 detail_json 拉进内存。
   */
  selectBySessionWindow(
    sessionId: number,
    startAtInclusive: string | null,
    endAtExclusive: string | null,
  ): Promise<SessionActivity[]> {
    const conditions: string[] = [];
    const params: unknown[] = [sessionId];
    if (startAtInclusive != null) {
      conditions.push('created_at >= ?');
      params.push(startAtInclusive);
    }
    if (endAtExclusive != null) {
      conditions.push('created_at < ?');
      params.push(endAtExclusive);
    }
    const where = conditions.length === 0 ? '' : ` AND ${conditions.join(' AND ')}`;
    return this.db.query<SessionActivity>(
      `SELECT * FROM session_activity WHERE session_id = ?${where} ORDER BY created_at ASC, id ASC`,
      params,
    );
  }

  /**
   * run 轨迹用：按 detail_json.toolCallId 精确取迟到插入的活动行。
   * 工具活动是异步落库的，created_at 可能晚到下一页甚至更晚、落进别的 run 时间窗；
   * 只对本页声明但未在时间窗内出现的 tool_call_id 补查，避免整会话拉取。
   */
  selectBySessionAndToolCallIds(
    sessionId: number,
    toolCallIds: string[],
  ): Promise<SessionActivity[]> {
    if (toolCallIds.length === 0) return Promise.resolve([]);
    return this.db.query<SessionActivity>(
      `SELECT a.* FROM session_activity a
       JOIN JSON_TABLE(CAST(? AS JSON), '$[*]' COLUMNS (call_id VARCHAR(255) PATH '$')) wanted
         ON JSON_UNQUOTE(JSON_EXTRACT(a.detail_json, '$.toolCallId')) = wanted.call_id
       WHERE a.session_id = ? ORDER BY a.created_at ASC, a.id ASC`,
      [JSON.stringify(toolCallIds), sessionId],
    );
  }

  /**
   * 按类型取会话活动行（2026-11-30 播报历史 §3.7）：id 倒序取最近 limit 条。
   * 与轨迹时间窗查询的区别是带 type 过滤与 limit——播报按执行次数累积，
   * 消息首屏只要最近一批；不混入工具活动行。
   */
  selectBySessionAndType(sessionId: number, type: string, limit: number): Promise<SessionActivity[]> {
    return this.db.query<SessionActivity>(
      `SELECT * FROM session_activity WHERE session_id = ? AND type = ? ORDER BY id DESC LIMIT ?`,
      [sessionId, type, limit],
    );
  }

  /** 游标翻页：beforeId 为上一页最后一条的 id，继续向更早的播报读取。 */
  selectBySessionAndTypeBeforeId(
    sessionId: number,
    type: string,
    beforeId: number,
    limit: number,
  ): Promise<SessionActivity[]> {
    return this.db.query<SessionActivity>(
      `SELECT * FROM session_activity WHERE session_id = ? AND type = ? AND id < ? ORDER BY id DESC LIMIT ?`,
      [sessionId, type, beforeId, limit],
    );
  }
}

export class SessionTodoRepository {
  constructor(private readonly db: Db) {}

  async insert(todo: SessionTodo): Promise<number> {
    const id = await this.db.insert('session_todo', {
      sessionId: todo.sessionId,
      content: todo.content ?? '',
      description: todo.description ?? '',
      activeForm: todo.activeForm ?? '',
      status: todo.status ?? 'pending',
      sortOrder: todo.sortOrder ?? 0,
      owner: todo.owner ?? null,
      claimedAt: todo.claimedAt ?? null,
      blockedBy: todo.blockedBy ?? null,
    });
    todo.id = id;
    return id;
  }

  listBySession(sessionId: number): Promise<SessionTodo[]> {
    return this.db.query<SessionTodo>(
      `SELECT * FROM session_todo WHERE session_id = ? AND ${notDeleted()} ORDER BY sort_order ASC, id ASC`,
      [sessionId],
    );
  }

  /** 目标待办是否存在（未软删且属于该会话）。REST PATCH 先确认再降级，假 id 不得清掉真实 in_progress。 */
  async existsById(todoId: number, sessionId: number): Promise<boolean> {
    const row = await this.db.queryOne<{ id: number }>(
      `SELECT id FROM session_todo WHERE id = ? AND session_id = ? AND ${notDeleted()} LIMIT 1`,
      [todoId, sessionId],
    );
    return row != null;
  }

  async resetInProgressExcept(sessionId: number, todoId: number): Promise<void> {
    await this.db.execute(
      `UPDATE session_todo SET status = 'pending' WHERE session_id = ? AND status = 'in_progress' AND id <> ? AND ${notDeleted()}`,
      [sessionId, todoId],
    );
  }

  /** 返回是否有行被更新（false = 目标不存在/已删除/不属于该会话，调用方据此报错而非假成功）。 */
  async updateFields(todoId: number, sessionId: number, fields: Record<string, unknown>): Promise<boolean> {
    const row: Record<string, unknown> = {};
    if (fields.status !== undefined) row.status = fields.status;
    if (fields.content !== undefined) row.content = fields.content;
    if (Object.keys(row).length === 0) {
      return false;
    }
    const keys = Object.keys(row);
    const result = await this.db.execute(
      `UPDATE session_todo SET ${keys.map((k) => `\`${camelToSnake(k)}\` = ?`).join(', ')} WHERE id = ? AND session_id = ? AND ${notDeleted()}`,
      [...Object.values(row), todoId, sessionId],
    );
    return result.affectedRows > 0;
  }

  async logicalDelete(todoId: number, sessionId: number): Promise<void> {
    await this.db.execute(
      `UPDATE session_todo SET deleted = 1 WHERE id = ? AND session_id = ? AND ${notDeleted()}`,
      [todoId, sessionId],
    );
  }
}

export class SubagentExecutionRepository {
  constructor(private readonly db: Db) {}

  findByChildSessionIds(childIds: number[]): Promise<SubagentExecution[]> {
    if (childIds.length === 0) {
      return Promise.resolve([]);
    }
    const placeholders = childIds.map(() => '?').join(',');
    return this.db.query<SubagentExecution>(
      `SELECT * FROM subagent_execution WHERE child_session_id IN (${placeholders}) ORDER BY id DESC`,
      childIds,
    );
  }
}

function camelToSnake(key: string): string {
  return key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}
