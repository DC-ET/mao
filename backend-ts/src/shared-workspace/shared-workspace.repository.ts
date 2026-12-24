import type { SharedWorkspaceRole } from '@mao/contracts';
import type { Db } from '../db/db.js';

export interface SharedWorkspaceRow {
  id: number;
  name: string;
  creatorUserId: number;
  workspacePath: string;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SharedWorkspaceMemberRow {
  id: number;
  workspaceId: number;
  userId: number;
  role: SharedWorkspaceRole;
  createdAt?: string | null;
  updatedAt?: string | null;
}

export interface SharedWorkspaceMemberView extends SharedWorkspaceMemberRow {
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  status: number | null;
}

export class SharedWorkspaceRepository {
  constructor(private readonly db: Db) {}

  transaction<T>(fn: (db: Db) => Promise<T>): Promise<T> {
    return this.db.transaction(fn);
  }

  findById(id: number): Promise<SharedWorkspaceRow | null> {
    return this.db.queryOne<SharedWorkspaceRow>(
      'SELECT * FROM `shared_workspace` WHERE id = ?',
      [id],
    );
  }

  findByPath(workspacePath: string): Promise<SharedWorkspaceRow | null> {
    return this.db.queryOne<SharedWorkspaceRow>(
      'SELECT * FROM `shared_workspace` WHERE workspace_path = ?',
      [workspacePath],
    );
  }

  async insertPending(name: string, creatorUserId: number, placeholderPath: string): Promise<number> {
    return this.db.insert('shared_workspace', {
      name,
      creatorUserId,
      workspacePath: placeholderPath,
    });
  }

  async updatePath(id: number, workspacePath: string): Promise<void> {
    await this.db.execute(
      'UPDATE `shared_workspace` SET workspace_path = ? WHERE id = ?',
      [workspacePath, id],
    );
  }

  async updateName(id: number, name: string): Promise<void> {
    await this.db.execute(
      'UPDATE `shared_workspace` SET name = ? WHERE id = ?',
      [name, id],
    );
  }

  async deleteById(id: number): Promise<void> {
    await this.db.execute('DELETE FROM `shared_workspace_member` WHERE workspace_id = ?', [id]);
    await this.db.execute('DELETE FROM `shared_workspace` WHERE id = ?', [id]);
  }

  listByMember(userId: number): Promise<Array<SharedWorkspaceRow & { role: SharedWorkspaceRole }>> {
    return this.db.query(
      `SELECT w.*, m.role
         FROM shared_workspace w
         INNER JOIN shared_workspace_member m ON m.workspace_id = w.id
        WHERE m.user_id = ?
        ORDER BY w.id DESC`,
      [userId],
    );
  }

  listWorkspaceIdsByUser(userId: number): Promise<number[]> {
    return this.db.query<{ workspaceId: number }>(
      'SELECT workspace_id AS workspaceId FROM `shared_workspace_member` WHERE user_id = ?',
      [userId],
    ).then((rows) => rows.map((r) => Number(r.workspaceId)));
  }

  findMembership(workspaceId: number, userId: number): Promise<SharedWorkspaceMemberRow | null> {
    return this.db.queryOne<SharedWorkspaceMemberRow>(
      'SELECT * FROM `shared_workspace_member` WHERE workspace_id = ? AND user_id = ?',
      [workspaceId, userId],
    );
  }

  async insertMember(workspaceId: number, userId: number, role: SharedWorkspaceRole): Promise<void> {
    await this.db.insert('shared_workspace_member', { workspaceId, userId, role });
  }

  async updateMemberRole(workspaceId: number, userId: number, role: SharedWorkspaceRole): Promise<void> {
    await this.db.execute(
      'UPDATE `shared_workspace_member` SET role = ? WHERE workspace_id = ? AND user_id = ?',
      [role, workspaceId, userId],
    );
  }

  listMembers(workspaceId: number): Promise<SharedWorkspaceMemberView[]> {
    return this.db.query(
      `SELECT m.*, u.username, u.display_name AS displayName, u.avatar_url AS avatarUrl, u.status
         FROM shared_workspace_member m
         INNER JOIN \`user\` u ON u.id = m.user_id
        WHERE m.workspace_id = ?
        ORDER BY m.id ASC`,
      [workspaceId],
    );
  }

  listMemberUserIds(workspaceId: number): Promise<number[]> {
    return this.db.query<{ userId: number }>(
      'SELECT user_id AS userId FROM `shared_workspace_member` WHERE workspace_id = ?',
      [workspaceId],
    ).then((rows) => rows.map((r) => Number(r.userId)));
  }

  searchCandidates(keyword: string, limit: number): Promise<Array<{
    id: number;
    username: string;
    displayName: string | null;
    avatarUrl: string | null;
  }>> {
    const like = `%${keyword.replace(/[%_\\]/g, '\\$&')}%`;
    return this.db.query(
      `SELECT id, username, display_name AS displayName, avatar_url AS avatarUrl
         FROM \`user\`
        WHERE deleted = 0 AND status = 1
          AND (username LIKE ? ESCAPE '\\\\' OR display_name LIKE ? ESCAPE '\\\\')
        ORDER BY id ASC
        LIMIT ${Math.max(1, Math.min(limit, 20))}`,
      [like, like],
    );
  }
}
