import { lstatSync, mkdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';

/** 共享工作区根目录名：{workspaceRoot}/shared-workspaces/{id}/ */
export const SHARED_WORKSPACES_DIR = 'shared-workspaces';

export function sharedWorkspacesRoot(workspaceRoot: string): string {
  return resolve(workspaceRoot, SHARED_WORKSPACES_DIR);
}

export function sharedWorkspaceDir(workspaceRoot: string, workspaceId: number): string {
  return resolve(sharedWorkspacesRoot(workspaceRoot), String(workspaceId));
}

export function sharedWorkspaceProjectKey(workspaceId: number): string {
  return `shared-workspace-${workspaceId}`;
}

export function isSharedWorkspaceProjectKey(projectKey: string | null | undefined): boolean {
  return projectKey != null && /^shared-workspace-\d+$/.test(projectKey);
}

/**
 * 解析共享工作区路径：必须恰好是 {workspaceRoot}/shared-workspaces/{id}，
 * id 为数字。根目录本身、更深子路径、越界路径均返回 null。
 */
export function parseSharedWorkspacePath(
  workspace: string,
  workspaceRoot: string,
): { workspaceId: number; path: string } | null {
  const resolved = resolve(workspace);
  const root = sharedWorkspacesRoot(workspaceRoot);
  const rel = relative(root, resolved);
  if (rel === '' || rel.startsWith('..') || rel.includes('..')) return null;
  const segments = rel.split(/[/\\]/).filter(Boolean);
  if (segments.length !== 1) return null;
  if (!/^\d+$/.test(segments[0]!)) return null;
  const workspaceId = Number(segments[0]);
  if (!Number.isSafeInteger(workspaceId) || workspaceId <= 0) return null;
  return { workspaceId, path: resolved };
}

export function isSharedWorkspacePath(workspace: string | null | undefined, workspaceRoot: string): boolean {
  return workspace != null && parseSharedWorkspacePath(workspace, workspaceRoot) != null;
}

export function isUnderSharedWorkspacesRoot(target: string, workspaceRoot: string): boolean {
  const resolved = resolve(target);
  const root = sharedWorkspacesRoot(workspaceRoot);
  return resolved === root || resolved.startsWith(root + '/') || resolved.startsWith(root + '\\');
}

/** 创建共享目录前：根与目标路径不得是符号链接，且不得越出 workspaceRoot。 */
export function assertSharedWorkspacePathSafe(workspaceRoot: string, workspaceId: number): string {
  const root = resolve(workspaceRoot);
  const sharedRoot = sharedWorkspacesRoot(root);
  const dir = sharedWorkspaceDir(root, workspaceId);
  for (const candidate of [root, sharedRoot, dir]) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        throw new Error('共享工作区路径不允许符号链接');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const rel = relative(root, dir);
  if (rel.startsWith('..') || rel.includes('..')) {
    throw new Error('共享工作区路径非法');
  }
  return dir;
}

export function ensureSharedWorkspaceDirectory(workspaceRoot: string, workspaceId: number): string {
  const dir = assertSharedWorkspacePathSafe(workspaceRoot, workspaceId);
  mkdirSync(sharedWorkspacesRoot(workspaceRoot), { recursive: true });
  assertSharedWorkspacePathSafe(workspaceRoot, workspaceId);
  mkdirSync(dir, { recursive: true });
  assertSharedWorkspacePathSafe(workspaceRoot, workspaceId);
  return dir;
}
