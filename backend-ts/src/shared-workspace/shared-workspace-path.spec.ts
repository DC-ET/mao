import { describe, expect, it } from 'vitest';
import {
  isSharedWorkspaceProjectKey,
  parseSharedWorkspacePath,
  sharedWorkspaceDir,
  sharedWorkspaceProjectKey,
} from './shared-workspace-path.js';

describe('shared workspace path', () => {
  const root = '/opt/mao-data/workspace';

  it('只认 shared-workspaces/{id} 根目录', () => {
    expect(parseSharedWorkspacePath(`${root}/shared-workspaces/12`, root)).toEqual({
      workspaceId: 12,
      path: `${root}/shared-workspaces/12`,
    });
    expect(parseSharedWorkspacePath(`${root}/shared-workspaces`, root)).toBeNull();
    expect(parseSharedWorkspacePath(`${root}/shared-workspaces/12/src`, root)).toBeNull();
    expect(parseSharedWorkspacePath(`${root}/7/projects/demo`, root)).toBeNull();
  });

  it('project_key 固定 shared-workspace-{id}', () => {
    expect(sharedWorkspaceProjectKey(12)).toBe('shared-workspace-12');
    expect(isSharedWorkspaceProjectKey('shared-workspace-12')).toBe(true);
    expect(isSharedWorkspaceProjectKey('shared-workspace-12a')).toBe(false);
    expect(sharedWorkspaceDir(root, 12)).toBe(`${root}/shared-workspaces/12`);
  });
});
