import { describe, expect, it } from 'vitest';
import { resolve, sep } from 'node:path';
import {
  isSharedWorkspaceProjectKey,
  parseSharedWorkspacePath,
  sharedWorkspaceDir,
  sharedWorkspaceProjectKey,
} from './shared-workspace-path.js';

describe('shared workspace path', () => {
  // 实现经 path.resolve / path.relative 归一，返回值是本机形态（分隔符随平台，Windows 上
  // resolve('/x') 还会落到当前盘符）。root 与期望值都用 resolve 现算，不写死字符串形态。
  const root = resolve('/opt/mao-data/workspace');
  const dir = (id: number) => resolve(root, 'shared-workspaces', String(id));

  it('只认 shared-workspaces/{id} 根目录', () => {
    expect(parseSharedWorkspacePath(`${root}/shared-workspaces/12`, root)).toEqual({
      workspaceId: 12,
      path: dir(12),
    });
    expect(parseSharedWorkspacePath(`${root}/shared-workspaces`, root)).toBeNull();
    expect(parseSharedWorkspacePath(`${root}/shared-workspaces/12/src`, root)).toBeNull();
    expect(parseSharedWorkspacePath(`${root}/7/projects/demo`, root)).toBeNull();
  });

  it('project_key 固定 shared-workspace-{id}', () => {
    expect(sharedWorkspaceProjectKey(12)).toBe('shared-workspace-12');
    expect(isSharedWorkspaceProjectKey('shared-workspace-12')).toBe(true);
    expect(isSharedWorkspaceProjectKey('shared-workspace-12a')).toBe(false);
    expect(sharedWorkspaceDir(root, 12)).toBe(dir(12));
  });
});
