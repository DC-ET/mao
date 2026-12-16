import type { UserRepository } from './cloud-approval-ports.js';
import type { Db } from '../../db/db.js';
import { notDeleted } from '../../db/db.js';
import { toCamel } from '../../common/case.js';

/**
 * 云端审批用户归属查询（2026-12-16 技术方案）：
 * - findById：user 表三态列（INHERIT/FORCE_ON/FORCE_OFF），SELECT * 驼峰映射。
 * - findOwnerIdBySessionId：userId 缺失时按会话回查归属人（口径同 harness-service：
 *   session.userId，不是 executionUserId / runtimeUserId）。查不到返回 null，调用方
 *   告警并回落全局策略，不改执行身份。
 */
export class CloudApprovalUserRepository implements UserRepository {
  constructor(private readonly db: Db) {}

  async findById(id: number): Promise<{ cloudApprovalMode?: string | null } | null> {
    const row = await this.db.queryOne<Record<string, unknown>>(
      `SELECT cloud_approval_mode FROM \`user\` WHERE id = ? AND ${notDeleted()}`,
      [id],
    );
    if (row == null) return null;
    const camel = toCamel(row) as { cloudApprovalMode?: string | null };
    return { cloudApprovalMode: camel.cloudApprovalMode ?? 'INHERIT' };
  }

  async findOwnerIdBySessionId(sessionId: number): Promise<number | null> {
    const row = await this.db.queryOne<{ user_id: number | null }>(
      'SELECT user_id FROM `session` WHERE id = ?',
      [sessionId],
    );
    return row?.user_id ?? null;
  }
}
