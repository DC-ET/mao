import type { SharedWorkspaceRole } from '@mao/contracts';
import type { Db } from '../db/db.js';

export interface SharedWorkspaceRow {
  id: number;
  name: string;
  /** 自定义头像 URL；null / undefined 表示未设置（老行或未迁移时可能缺列值）。 */
  avatarUrl?: string | null;
  creatorUserId: number;
  workspacePath: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  /** 由 listByMember 聚合得到：工作区内未删除会话最晚的 updated_at。 */
  lastUsedAt?: string | null;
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

  /** 改名 / 换头像：只更新传入的字段，avatarUrl 传 null 表示恢复默认头像。 */
  async updateProfile(id: number, patch: { name?: string; avatarUrl?: string | null }): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if (patch.name !== undefined) {
      sets.push('name = ?');
      params.push(patch.name);
    }
    if (patch.avatarUrl !== undefined) {
      sets.push('avatar_url = ?');
      params.push(patch.avatarUrl);
    }
    if (sets.length === 0) return;
    params.push(id);
    await this.db.execute(
      `UPDATE \`shared_workspace\` SET ${sets.join(', ')} WHERE id = ?`,
      params,
    );
  }

  async deleteById(id: number): Promise<void> {
    await this.db.execute('DELETE FROM `shared_workspace_member` WHERE workspace_id = ?', [id]);
    await this.db.execute('DELETE FROM `shared_workspace` WHERE id = ?', [id]);
  }

  listByMember(userId: number): Promise<Array<SharedWorkspaceRow & { role: SharedWorkspaceRole }>> {
    return this.db.query(
      `SELECT w.*, m.role, agg.lastUsedAt
         FROM shared_workspace w
         INNER JOIN shared_workspace_member m ON m.workspace_id = w.id
         LEFT JOIN (
           SELECT shared_workspace_id, MAX(updated_at) AS lastUsedAt
             FROM \`session\`
            WHERE shared_workspace_id IS NOT NULL AND deleted = 0
            GROUP BY shared_workspace_id
         ) agg ON agg.shared_workspace_id = w.id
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
        WHERE deleted = 0 AND (status = 1 OR status IS NULL)
          AND (username LIKE ? ESCAPE '\\\\' OR display_name LIKE ? ESCAPE '\\\\')
        ORDER BY id ASC
        LIMIT ${Math.max(1, Math.min(limit, 20))}`,
      [like, like],
    );
  }
}
