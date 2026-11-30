import { randomUUID } from 'node:crypto';
import type { Db } from '../db/db.js';
import type { ObjectStorageProvider } from '../upload/object-storage.client.js';

export type BrowserReplayArchiveStatus = 'pending' | 'archiving' | 'archived' | 'failed' | 'deleting';

export interface BrowserReplayArchiveRecord {
  id: number;
  userId: number;
  sessionId: number;
  liveId: string;
  startedAt: number;
  endedAt: number | null;
  frameCount: number;
  durationMs: number | null;
  approxBytes: number;
  truncated: boolean;
  pageUrl: string | null;
  storage: ObjectStorageProvider;
  bucket: string;
  objectPrefix: string;
  status: BrowserReplayArchiveStatus;
  generation: number;
  claimToken: string | null;
  claimExpiresAt: Date | null;
  attempts: number;
  nextRetryAt: Date | null;
  lastError: string | null;
  archivedAt: Date | null;
  archiveExpiresAt: Date | null;
  localDeletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ReplayArchiveSummaryInput {
  userId: number;
  sessionId: number;
  liveId: string;
  startedAt: number;
  endedAt: number | null;
  frameCount: number;
  durationMs: number | null;
  approxBytes: number;
  truncated: boolean;
  pageUrl: string | null;
}

export interface BrowserReplayArchiveListRow extends BrowserReplayArchiveRecord {
  sessionTitle: string | null;
  agentId: number | null;
  sessionUserId: number;
}

export interface ReplayArchiveListFilters {
  userId?: number | null;
  agentId?: number | null;
  sessionId?: number | null;
  keyword?: string | null;
  fromMs?: number | null;
  toMs?: number | null;
}

function prefixedColumns(): string {
  return COLUMNS.split(',')
    .map((column) => {
      const match = column.trim().match(/^([a-z_]+)(?:\s+AS\s+([A-Za-z][A-Za-z0-9_]*))?$/i);
      return match == null ? column.trim() : `a.${match[1]}${match[2] == null ? '' : ` AS ${match[2]}`}`;
    })
    .join(', ');
}

function asDate(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

/** dateStrings:true 下 mysql2 返回 SQL 日期字符串，仓库边界统一还原为 Date。 */
function normalizeRecord<T extends BrowserReplayArchiveRecord>(row: T): T {
  return {
    ...row,
    claimExpiresAt: asDate(row.claimExpiresAt),
    nextRetryAt: asDate(row.nextRetryAt),
    archivedAt: asDate(row.archivedAt),
    archiveExpiresAt: asDate(row.archiveExpiresAt),
    localDeletedAt: asDate(row.localDeletedAt),
    createdAt: asDate(row.createdAt) ?? new Date(0),
    updatedAt: asDate(row.updatedAt) ?? new Date(0),
  };
}

function page<T>(rows: T[], limit: number): { rows: T[]; truncated: boolean } {
  const truncated = rows.length >= limit;
  return { rows: truncated ? rows.slice(0, limit - 1) : rows, truncated };
}

const COLUMNS = `id, user_id AS userId, session_id AS sessionId, live_id AS liveId,
  started_at AS startedAt, ended_at AS endedAt, frame_count AS frameCount, duration_ms AS durationMs,
  approx_bytes AS approxBytes, truncated, page_url AS pageUrl, storage, bucket,
  object_prefix AS objectPrefix, status, generation, claim_token AS claimToken,
  claim_expires_at AS claimExpiresAt, attempts, next_retry_at AS nextRetryAt, last_error AS lastError,
  archived_at AS archivedAt, archive_expires_at AS archiveExpiresAt,
  local_deleted_at AS localDeletedAt, created_at AS createdAt, updated_at AS updatedAt`;

async function queryRecords<T extends BrowserReplayArchiveRecord>(db: Db, sql: string, params: unknown[]): Promise<T[]> {
  return (await db.query<T>(sql, params)).map(normalizeRecord);
}

async function queryRecord<T extends BrowserReplayArchiveRecord>(db: Db, sql: string, params: unknown[]): Promise<T | null> {
  const row = await db.queryOne<T>(sql, params);
  return row == null ? null : normalizeRecord(row);
}

export class BrowserReplayArchiveRepository {
  constructor(private readonly db: Db) {}

  async findBySessionLive(sessionId: number, liveId: string): Promise<BrowserReplayArchiveRecord | null> {
    return queryRecord<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${COLUMNS} FROM browser_replay_archive WHERE session_id = ? AND live_id = ?`,
      [sessionId, liveId],
    );
  }

  async getReadableBySessionLive(sessionId: number, liveId: string): Promise<BrowserReplayArchiveRecord | null> {
    return queryRecord<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${COLUMNS} FROM browser_replay_archive
       WHERE session_id = ? AND live_id = ? AND status = 'archived' AND archive_expires_at > NOW()`,
      [sessionId, liveId],
    );
  }

  async listActiveRuntimeUsersBySession(sessionId: number): Promise<number[]> {
    const rows = await this.db.query<{ userId: number }>(
      'SELECT DISTINCT user_id AS userId FROM browser_replay_archive WHERE session_id = ?', [sessionId],
    );
    return rows.map((row) => Number(row.userId));
  }

  async listForUser(userId: number, fromMs: number | null, toMs: number | null, limit: number): Promise<BrowserReplayArchiveRecord[]> {
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${prefixedColumns()}
       FROM browser_replay_archive a JOIN session s ON s.id = a.session_id
       WHERE s.user_id = ? AND s.deleted = 0 AND a.status = 'archived' AND a.archive_expires_at > NOW()
         AND (? IS NULL OR a.started_at >= ?) AND (? IS NULL OR a.started_at < ?)
       ORDER BY a.started_at DESC, a.live_id DESC LIMIT ?`,
      [userId, fromMs, fromMs, toMs, toMs, limit],
    );
  }

  async listForAdmin(filters: ReplayArchiveListFilters, limit: number): Promise<BrowserReplayArchiveRecord[]> {
    const where: string[] = ["a.status = 'archived'", 'a.archive_expires_at > NOW()', 's.deleted = 0'];
    const params: unknown[] = [];
    if (filters.userId != null) { where.push('s.user_id = ?'); params.push(filters.userId); }
    if (filters.agentId != null) { where.push('s.agent_id = ?'); params.push(filters.agentId); }
    if (filters.sessionId != null) { where.push('a.session_id = ?'); params.push(filters.sessionId); }
    if (filters.keyword) { where.push('s.title LIKE ?'); params.push(`%${filters.keyword}%`); }
    if (filters.fromMs != null) { where.push('a.started_at >= ?'); params.push(filters.fromMs); }
    if (filters.toMs != null) { where.push('a.started_at < ?'); params.push(filters.toMs); }
    params.push(limit);
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${prefixedColumns()}
       FROM browser_replay_archive a JOIN session s ON s.id = a.session_id
       WHERE ${where.join(' AND ')} ORDER BY a.started_at DESC, a.live_id DESC LIMIT ?`, params,
    );
  }

  async listForUserPage(
    userId: number,
    filters: ReplayArchiveListFilters,
    fromMs: number | null,
    toMs: number | null,
    limit: number,
  ): Promise<{ rows: BrowserReplayArchiveListRow[]; truncated: boolean }> {
    const rows = await queryRecords<BrowserReplayArchiveListRow>(
      this.db,
      `SELECT ${prefixedColumns()}, s.title AS sessionTitle, s.agent_id AS agentId, s.user_id AS sessionUserId
       FROM browser_replay_archive a JOIN session s ON s.id = a.session_id
       WHERE s.user_id = ? AND s.deleted = 0 AND a.status = 'archived' AND a.archive_expires_at > NOW()
         AND (? IS NULL OR a.session_id = ?) AND (? IS NULL OR s.agent_id = ?)
         AND (? IS NULL OR s.title LIKE ?) AND (? IS NULL OR a.started_at >= ?) AND (? IS NULL OR a.started_at < ?)
       ORDER BY a.started_at DESC, a.live_id DESC LIMIT ?`,
      [userId, filters.sessionId, filters.sessionId, filters.agentId, filters.agentId,
        filters.keyword, filters.keyword ? `%${filters.keyword}%` : null,
        fromMs, fromMs, toMs, toMs, limit],
    );
    return page(rows, limit);
  }

  async listForAdminPage(
    filters: ReplayArchiveListFilters,
    fromMs: number | null,
    toMs: number | null,
    limit: number,
  ): Promise<{ rows: BrowserReplayArchiveListRow[]; truncated: boolean }> {
    const where: string[] = ["a.status = 'archived'", 'a.archive_expires_at > NOW()', 's.deleted = 0'];
    const params: unknown[] = [];
    if (filters.userId != null) { where.push('s.user_id = ?'); params.push(filters.userId); }
    if (filters.agentId != null) { where.push('s.agent_id = ?'); params.push(filters.agentId); }
    if (filters.sessionId != null) { where.push('a.session_id = ?'); params.push(filters.sessionId); }
    if (filters.keyword) { where.push('s.title LIKE ?'); params.push(`%${filters.keyword}%`); }
    if (fromMs != null) { where.push('a.started_at >= ?'); params.push(fromMs); }
    if (toMs != null) { where.push('a.started_at < ?'); params.push(toMs); }
    params.push(limit);
    const rows = await queryRecords<BrowserReplayArchiveListRow>(
      this.db,
      `SELECT ${prefixedColumns()}, s.title AS sessionTitle, s.agent_id AS agentId, s.user_id AS sessionUserId
       FROM browser_replay_archive a JOIN session s ON s.id = a.session_id
       WHERE ${where.join(' AND ')} ORDER BY a.started_at DESC, a.live_id DESC LIMIT ?`, params,
    );
    return page(rows, limit);
  }

  /** 首次插入即固化目标；后续失败重试绝不更换 provider/bucket。 */
  async upsertPending(
    summary: ReplayArchiveSummaryInput,
    target: { storage: ObjectStorageProvider; bucket: string; objectPrefix: string },
  ): Promise<BrowserReplayArchiveRecord | null> {
    return this.db.transaction(async (tx) => {
      // 与会话逻辑删同序锁 session 行：删除先提交则这里看到 deleted=1；插入先提交则删除事务随后的 fence 必能命中。
      const liveSession = await tx.queryOne<{ id: number }>(
        'SELECT id FROM session WHERE id = ? AND deleted = 0 FOR SHARE', [summary.sessionId],
      );
      if (liveSession == null) return null;
      await tx.execute(
        `INSERT INTO browser_replay_archive
         (user_id, session_id, live_id, started_at, ended_at, frame_count, duration_ms, approx_bytes,
          truncated, page_url, storage, bucket, object_prefix, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
         ON DUPLICATE KEY UPDATE
           started_at = IF(status IN ('pending','failed'), VALUES(started_at), started_at),
           ended_at = IF(status IN ('pending','failed'), VALUES(ended_at), ended_at),
           frame_count = IF(status IN ('pending','failed'), VALUES(frame_count), frame_count),
           duration_ms = IF(status IN ('pending','failed'), VALUES(duration_ms), duration_ms),
           approx_bytes = IF(status IN ('pending','failed'), VALUES(approx_bytes), approx_bytes),
           truncated = IF(status IN ('pending','failed'), VALUES(truncated), truncated),
           page_url = IF(status IN ('pending','failed'), VALUES(page_url), page_url)`,
        [summary.userId, summary.sessionId, summary.liveId, summary.startedAt, summary.endedAt,
          summary.frameCount, summary.durationMs, summary.approxBytes, summary.truncated ? 1 : 0,
          summary.pageUrl, target.storage, target.bucket, target.objectPrefix],
      );
      return new BrowserReplayArchiveRepository(tx).findBySessionLive(summary.sessionId, summary.liveId);
    });
  }

  async claim(row: BrowserReplayArchiveRecord, staleBefore: Date): Promise<BrowserReplayArchiveRecord | null> {
    const token = randomUUID();
    const result = await this.db.executeText(
      `UPDATE browser_replay_archive SET status = 'archiving', generation = generation + 1,
         claim_token = ?, claim_expires_at = DATE_ADD(NOW(), INTERVAL 30 MINUTE),
         attempts = attempts + 1, last_error = NULL, updated_at = NOW()
       WHERE id = ? AND (status = 'pending' OR (status = 'failed' AND (next_retry_at IS NULL OR next_retry_at <= NOW()))
         OR (status = 'archiving' AND claim_expires_at < ?))`,
      [token, row.id, staleBefore],
    );
    if (result.affectedRows !== 1) return null;
    return this.findBySessionLive(row.sessionId, row.liveId);
  }

  async heartbeat(row: BrowserReplayArchiveRecord): Promise<boolean> {
    const result = await this.db.executeText(
      `UPDATE browser_replay_archive SET claim_expires_at = DATE_ADD(NOW(), INTERVAL 30 MINUTE), updated_at = NOW()
       WHERE id = ? AND status = 'archiving' AND claim_token = ? AND generation = ?`,
      [row.id, row.claimToken, row.generation],
    );
    return result.affectedRows === 1;
  }

  async markArchived(row: BrowserReplayArchiveRecord, expiresAt: Date): Promise<boolean> {
    const result = await this.db.executeText(
      `UPDATE browser_replay_archive SET status = 'archived', archived_at = NOW(), archive_expires_at = ?,
         claim_token = NULL, claim_expires_at = NULL, last_error = NULL, updated_at = NOW()
       WHERE id = ? AND status = 'archiving' AND claim_token = ? AND generation = ?`,
      [expiresAt, row.id, row.claimToken, row.generation],
    );
    return result.affectedRows === 1;
  }

  async markFailed(row: BrowserReplayArchiveRecord, error: string, nextRetryAt: Date): Promise<boolean> {
    const result = await this.db.executeText(
      `UPDATE browser_replay_archive SET status = 'failed', claim_token = NULL, claim_expires_at = NULL,
         last_error = ?, next_retry_at = ?, updated_at = NOW()
       WHERE id = ? AND status = 'archiving' AND claim_token = ? AND generation = ?`,
      [error.slice(0, 1024), nextRetryAt, row.id, row.claimToken, row.generation],
    );
    return result.affectedRows === 1;
  }

  async markLocalDeleted(row: BrowserReplayArchiveRecord): Promise<void> {
    await this.db.execute(
      `UPDATE browser_replay_archive SET local_deleted_at = NOW()
       WHERE id = ? AND status = 'archived' AND generation = ?`, [row.id, row.generation],
    );
  }

  /** 删除/取消优先级最高；重复调用幂等。 */
  async fenceAndMarkDeleting(sessionId: number, liveId?: string): Promise<void> {
    const params: unknown[] = [sessionId];
    let where = 'session_id = ? AND status <> ?';
    params.push('deleting');
    if (liveId != null) { where += ' AND live_id = ?'; params.push(liveId); }
    await this.db.executeText(
      `UPDATE browser_replay_archive SET status = 'deleting', generation = generation + 1,
         claim_token = NULL, updated_at = NOW() WHERE ${where}`, params,
    );
  }

  async listExpired(now: Date, limit: number): Promise<BrowserReplayArchiveRecord[]> {
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${COLUMNS} FROM browser_replay_archive
       WHERE status = 'archived' AND archive_expires_at <= ? ORDER BY archive_expires_at LIMIT ?`, [now, limit],
    );
  }

  async listUnarchived(limit: number): Promise<BrowserReplayArchiveRecord[]> {
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${COLUMNS} FROM browser_replay_archive WHERE status IN ('pending','failed','archiving') ORDER BY updated_at LIMIT ?`, [limit],
    );
  }

  async deletePendingRow(id: number): Promise<void> {
    await this.db.execute("DELETE FROM browser_replay_archive WHERE id = ? AND status = 'pending'", [id]);
  }

  async listArchiving(limit: number): Promise<BrowserReplayArchiveRecord[]> {
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${COLUMNS} FROM browser_replay_archive WHERE status = 'archiving' ORDER BY updated_at LIMIT ?`, [limit],
    );
  }

  /** 只列可认领的删除行；其它进程持有有效租约的行不占扫描窗口。 */
  async listDeleting(limit: number): Promise<BrowserReplayArchiveRecord[]> {
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${COLUMNS} FROM browser_replay_archive
       WHERE status = 'deleting' AND (claim_expires_at IS NULL OR claim_expires_at <= NOW())
       ORDER BY updated_at LIMIT ?`, [limit],
    );
  }

  async claimDeleting(row: BrowserReplayArchiveRecord): Promise<BrowserReplayArchiveRecord | null> {
    const token = randomUUID();
    const result = await this.db.executeText(
      `UPDATE browser_replay_archive SET claim_token = ?, claim_expires_at = DATE_ADD(NOW(), INTERVAL 30 MINUTE),
         generation = generation + 1, updated_at = NOW()
       WHERE id = ? AND status = 'deleting'
         AND (claim_expires_at IS NULL OR claim_expires_at <= NOW())`,
      [token, row.id],
    );
    if (result.affectedRows !== 1) return null;
    return this.findBySessionLive(row.sessionId, row.liveId);
  }

  async heartbeatDeleting(row: BrowserReplayArchiveRecord): Promise<boolean> {
    const result = await this.db.executeText(
      `UPDATE browser_replay_archive SET claim_expires_at = DATE_ADD(NOW(), INTERVAL 30 MINUTE), updated_at = NOW()
       WHERE id = ? AND status = 'deleting' AND claim_token = ? AND generation = ?`,
      [row.id, row.claimToken, row.generation],
    );
    return result.affectedRows === 1;
  }

  /** 删除失败立即释放认领；updated_at 后移，避免固定前缀的失败行饿死后续归档。 */
  async releaseDeleting(row: BrowserReplayArchiveRecord): Promise<void> {
    await this.db.executeText(
      `UPDATE browser_replay_archive SET claim_token = NULL, claim_expires_at = NULL, updated_at = NOW()
       WHERE id = ? AND status = 'deleting' AND claim_token = ? AND generation = ?`,
      [row.id, row.claimToken, row.generation],
    );
  }

  async listSoftDeletedSessions(limit: number): Promise<BrowserReplayArchiveRecord[]> {
    return queryRecords<BrowserReplayArchiveRecord>(
      this.db,
      `SELECT ${prefixedColumns()}
       FROM browser_replay_archive a JOIN session s ON s.id = a.session_id
       WHERE s.deleted = 1 AND a.status <> 'deleting' ORDER BY a.updated_at LIMIT ?`, [limit],
    );
  }

  async deleteRow(id: number, generation: number): Promise<void> {
    await this.db.execute('DELETE FROM browser_replay_archive WHERE id = ? AND status = ? AND generation = ?',
      [id, 'deleting', generation]);
  }
}
