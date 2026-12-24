import type { Db } from '../db/db.js';

export interface SessionUserStateRow {
  sessionId: number;
  userId: number;
  unread: number;
  favorite: number;
}

export class SessionUserStateRepository {
  constructor(private readonly db: Db) {}

  async upsertUnread(sessionId: number, userId: number, unread: boolean): Promise<void> {
    await this.db.execute(
      `INSERT INTO session_user_state (session_id, user_id, unread, favorite)
       VALUES (?, ?, ?, 0)
       ON DUPLICATE KEY UPDATE unread = VALUES(unread)`,
      [sessionId, userId, unread ? 1 : 0],
    );
  }

  async upsertFavorite(sessionId: number, userId: number, favorite: boolean): Promise<void> {
    await this.db.execute(
      `INSERT INTO session_user_state (session_id, user_id, unread, favorite)
       VALUES (?, ?, 0, ?)
       ON DUPLICATE KEY UPDATE favorite = VALUES(favorite)`,
      [sessionId, userId, favorite ? 1 : 0],
    );
  }

  async markUnreadForUsers(sessionId: number, userIds: number[]): Promise<void> {
    if (userIds.length === 0) return;
    for (const userId of userIds) {
      await this.upsertUnread(sessionId, userId, true);
    }
  }

  async markRead(sessionId: number, userId: number): Promise<void> {
    await this.upsertUnread(sessionId, userId, false);
  }

  listByUserAndSessions(userId: number, sessionIds: number[]): Promise<SessionUserStateRow[]> {
    if (sessionIds.length === 0) return Promise.resolve([]);
    const placeholders = sessionIds.map(() => '?').join(',');
    return this.db.query<SessionUserStateRow>(
      `SELECT session_id AS sessionId, user_id AS userId, unread, favorite
         FROM session_user_state
        WHERE user_id = ? AND session_id IN (${placeholders})`,
      [userId, ...sessionIds],
    );
  }

  async markTreesRead(userId: number, sessionIds: number[]): Promise<void> {
    if (sessionIds.length === 0) return;
    const placeholders = sessionIds.map(() => '?').join(',');
    await this.db.execute(
      `UPDATE session_user_state SET unread = 0
        WHERE user_id = ? AND session_id IN (${placeholders}) AND unread = 1`,
      [userId, ...sessionIds],
    );
  }
}
