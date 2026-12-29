import { randomBytes } from 'node:crypto';
import type {
  SharedWorkspaceMemberCandidateVO,
  SharedWorkspaceMemberVO,
  SharedWorkspaceRole,
  SharedWorkspaceVO,
} from '@mao/contracts';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import { isStoredAvatarUrl } from '../common/avatar-url.js';
import { isActiveAccount } from '../permission/permission.service.js';
import type { User } from '../user/types.js';
import { ensureSharedWorkspaceDirectory } from './shared-workspace-path.js';
import type { SharedWorkspaceRepository, SharedWorkspaceRow } from './shared-workspace.repository.js';

const NAME_MIN = 1;
const NAME_MAX = 64;
/** 头像地址上限：与 shared_workspace.avatar_url 列宽一致（VARCHAR(1024)）。 */
const AVATAR_URL_MAX = 1024;
const CANDIDATE_LIMIT = 20;

export interface SharedWorkspaceUserLookup {
  findById(id: number): Promise<User | null>;
}

export class SharedWorkspaceService {
  constructor(
    private readonly repo: SharedWorkspaceRepository,
    private readonly users: SharedWorkspaceUserLookup,
    private readonly workspaceRoot: () => string,
  ) {}

  findMembership(workspaceId: number, userId: number) {
    return this.repo.findMembership(workspaceId, userId);
  }

  listMemberUserIds(workspaceId: number) {
    return this.repo.listMemberUserIds(workspaceId);
  }

  listWorkspaceIdsByUser(userId: number) {
    return this.repo.listWorkspaceIdsByUser(userId);
  }

  async findWorkspace(workspaceId: number) {
    const row = await this.repo.findById(workspaceId);
    if (row == null) return null;
    return {
      id: row.id,
      name: row.name,
      creatorUserId: row.creatorUserId,
      workspacePath: row.workspacePath,
    };
  }

  async create(userId: number, rawName: unknown): Promise<SharedWorkspaceVO> {
    const name = normalizeName(rawName);
    const placeholder = `__pending_${userId}_${Date.now()}_${randomBytes(8).toString('hex')}`;
    const id = await this.repo.insertPending(name, userId, placeholder);
    try {
      await this.repo.insertMember(id, userId, 'ADMIN');
      const dir = ensureSharedWorkspaceDirectory(this.workspaceRoot(), id);
      await this.repo.updatePath(id, dir);
      const row = await this.repo.findById(id);
      if (row == null) {
        throw new BusinessException(ErrorCode.PARAM_INVALID, '共享工作区创建失败');
      }
      return toWorkspaceVO(row, 'ADMIN');
    } catch (error) {
      await this.repo.deleteById(id);
      throw error;
    }
  }

  async listMine(userId: number): Promise<SharedWorkspaceVO[]> {
    const rows = await this.repo.listByMember(userId);
    return rows.map((row) => toWorkspaceVO(row, row.role));
  }

  /**
   * 改名 / 换头像：两者都归工作区所有，全部成员共用同一份，因此只允许管理员改。
   * patch 里没传的字段保持不变；avatarUrl 传 null 或空串表示恢复默认头像。
   */
  async update(
    userId: number,
    workspaceId: number,
    patch: { name?: unknown; avatarUrl?: unknown },
  ): Promise<SharedWorkspaceVO> {
    const membership = await this.requireAdmin(userId, workspaceId);
    const update: { name?: string; avatarUrl?: string | null } = {};
    if (patch.name !== undefined) update.name = normalizeName(patch.name);
    if (patch.avatarUrl !== undefined) update.avatarUrl = normalizeAvatarUrl(patch.avatarUrl);
    if (update.name === undefined && update.avatarUrl === undefined) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '没有需要修改的内容');
    }
    await this.repo.updateProfile(workspaceId, update);
    const row = await this.requireWorkspace(workspaceId);
    return toWorkspaceVO(row, membership.role);
  }

  async listMembers(userId: number, workspaceId: number): Promise<SharedWorkspaceMemberVO[]> {
    await this.requireMember(userId, workspaceId);
    const rows = await this.repo.listMembers(workspaceId);
    return rows.map((row) => ({
      userId: row.userId,
      role: row.role,
      username: row.username,
      displayName: row.displayName ?? null,
      avatarUrl: row.avatarUrl ?? null,
    }));
  }

  async addMember(userId: number, workspaceId: number, targetUserId: number, role?: SharedWorkspaceRole | null): Promise<SharedWorkspaceMemberVO> {
    await this.requireAdmin(userId, workspaceId);
    if (!Number.isSafeInteger(targetUserId) || targetUserId <= 0) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, 'userId 必须为正整数');
    }
    const resolvedRole: SharedWorkspaceRole = role === 'ADMIN' ? 'ADMIN' : 'MEMBER';
    const target = await this.users.findById(targetUserId);
    if (target == null || !isActiveAccount(target.status)) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '只能添加启用中的用户');
    }
    const existing = await this.repo.findMembership(workspaceId, targetUserId);
    if (existing != null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该用户已是工作区成员');
    }
    await this.repo.insertMember(workspaceId, targetUserId, resolvedRole);
    return {
      userId: targetUserId,
      role: resolvedRole,
      username: target.username,
      displayName: target.displayName ?? null,
      avatarUrl: target.avatarUrl ?? null,
    };
  }

  async updateMemberRole(
    userId: number,
    workspaceId: number,
    targetUserId: number,
    rawRole: unknown,
  ): Promise<SharedWorkspaceMemberVO> {
    await this.requireAdmin(userId, workspaceId);
    const workspace = await this.requireWorkspace(workspaceId);
    if (targetUserId === workspace.creatorUserId) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '不能修改创建人的角色');
    }
    if (rawRole !== 'ADMIN' && rawRole !== 'MEMBER') {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '角色仅允许 ADMIN 或 MEMBER');
    }
    const membership = await this.repo.findMembership(workspaceId, targetUserId);
    if (membership == null) {
      throw new BusinessException(ErrorCode.PARAM_INVALID, '该用户不是工作区成员');
    }
    await this.repo.updateMemberRole(workspaceId, targetUserId, rawRole);
    const target = await this.users.findById(targetUserId);
    return {
      userId: targetUserId,
      role: rawRole,
      username: target?.username ?? '',
      displayName: target?.displayName ?? null,
      avatarUrl: target?.avatarUrl ?? null,
    };
  }

  async searchCandidates(keyword: unknown): Promise<SharedWorkspaceMemberCandidateVO[]> {
    const trimmed = typeof keyword === 'string' ? keyword.trim() : '';
    if (trimmed.length < 1) return [];
    return this.repo.searchCandidates(trimmed, CANDIDATE_LIMIT);
  }

  async requireMember(userId: number, workspaceId: number) {
    const workspace = await this.repo.findById(workspaceId);
    if (workspace == null) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权访问该共享工作区');
    }
    const membership = await this.repo.findMembership(workspaceId, userId);
    if (membership == null) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权访问该共享工作区');
    }
    return membership;
  }

  async requireAdmin(userId: number, workspaceId: number) {
    const membership = await this.requireMember(userId, workspaceId);
    if (membership.role !== 'ADMIN') {
      throw new BusinessException(ErrorCode.FORBIDDEN, '只有管理员可以执行该操作');
    }
    return membership;
  }

  private async requireWorkspace(workspaceId: number): Promise<SharedWorkspaceRow> {
    const row = await this.repo.findById(workspaceId);
    if (row == null) {
      throw new BusinessException(ErrorCode.FORBIDDEN, '无权访问该共享工作区');
    }
    return row;
  }
}

export function normalizeName(rawName: unknown): string {
  if (typeof rawName !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '共享名称须为 1–64 个字');
  }
  const name = rawName.trim();
  if (name.length < NAME_MIN || name.length > NAME_MAX) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '共享名称须为 1–64 个字');
  }
  return name;
}

/** 头像地址：null / 空串 = 恢复默认头像；其余必须是上传接口返回的站内路径或 http(s) 公开地址。 */
export function normalizeAvatarUrl(raw: unknown): string | null {
  if (raw == null) return null;
  if (typeof raw !== 'string') {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '头像地址无效');
  }
  const url = raw.trim();
  if (url === '') return null;
  if (url.length > AVATAR_URL_MAX || !isStoredAvatarUrl(url)) {
    throw new BusinessException(ErrorCode.PARAM_INVALID, '头像地址无效');
  }
  return url;
}

function toWorkspaceVO(row: SharedWorkspaceRow, role: SharedWorkspaceRole): SharedWorkspaceVO {
  return {
    id: row.id,
    name: row.name,
    avatarUrl: row.avatarUrl ?? null,
    workspacePath: row.workspacePath,
    creatorUserId: row.creatorUserId,
    role,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
    lastUsedAt: row.lastUsedAt ?? null,
  };
}
