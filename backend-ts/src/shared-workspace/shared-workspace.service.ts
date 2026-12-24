import { randomBytes } from 'node:crypto';
import type {
  SharedWorkspaceMemberCandidateVO,
  SharedWorkspaceMemberVO,
  SharedWorkspaceRole,
  SharedWorkspaceVO,
} from '@mao/contracts';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { User } from '../user/types.js';
import { ensureSharedWorkspaceDirectory } from './shared-workspace-path.js';
import type { SharedWorkspaceRepository, SharedWorkspaceRow } from './shared-workspace.repository.js';

const NAME_MIN = 1;
const NAME_MAX = 64;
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

  async rename(userId: number, workspaceId: number, rawName: unknown): Promise<SharedWorkspaceVO> {
    const membership = await this.requireAdmin(userId, workspaceId);
    const name = normalizeName(rawName);
    await this.repo.updateName(workspaceId, name);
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
    if (target == null || target.status !== 1) {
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

function toWorkspaceVO(row: SharedWorkspaceRow, role: SharedWorkspaceRole): SharedWorkspaceVO {
  return {
    id: row.id,
    name: row.name,
    workspacePath: row.workspacePath,
    creatorUserId: row.creatorUserId,
    role,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
  };
}
