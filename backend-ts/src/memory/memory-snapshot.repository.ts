import type { Db } from '../db/db.js';

/** 一行 = 一个会话当前生效的长期记忆快照（无历史留档，只保留「当前生效」）。 */
export interface SessionMemorySnapshotRow {
  sessionId: number;
  userId: number;
  projectKey: string;
  memoriesJson: string;
  memoriesHash: string;
  createdAt: string;
  updatedAt: string;
}

/** 待冻结/覆盖写回的一行（时间列由 DB 维护，不入参）。 */
export interface SessionMemorySnapshotUpsert {
  sessionId: number;
  userId: number;
  projectKey: string;
  memoriesJson: string;
  memoriesHash: string;
}

export class MemorySnapshotRepository {
  constructor(private readonly db: Db) {}

  selectBySessionId(sessionId: number): Promise<SessionMemorySnapshotRow | null> {
    return this.db.queryOne<SessionMemorySnapshotRow>(
      `SELECT session_id, user_id, project_key, memories_json, memories_hash, created_at, updated_at
         FROM session_memory_snapshot WHERE session_id = ?`,
      [sessionId],
    );
  }

  /**
   * 冻结或覆盖写回，同刻并发只留一行。
   *
   * ON DUPLICATE KEY 必须是整列赋值而不是 no-op：运行身份（群聊换发言者）或 project_key
   * 不一致的旧行只有被改写，才不会把旧身份的记忆继续注给新身份。
   */
  async upsert(row: SessionMemorySnapshotUpsert): Promise<void> {
    await this.db.execute(
      `INSERT INTO session_memory_snapshot
         (session_id, user_id, project_key, memories_json, memories_hash)
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         user_id = VALUES(user_id),
         project_key = VALUES(project_key),
         memories_json = VALUES(memories_json),
         memories_hash = VALUES(memories_hash)`,
      [row.sessionId, row.userId, row.projectKey, row.memoriesJson, row.memoriesHash],
    );
  }

  /** 失效（压缩提交后）与回收（会话删除/提升）共用；返回删除行数。 */
  async deleteBySessionId(sessionId: number): Promise<number> {
    const result = await this.db.execute(
      `DELETE FROM session_memory_snapshot WHERE session_id = ?`,
      [sessionId],
    );
    return result.affectedRows;
  }
}
