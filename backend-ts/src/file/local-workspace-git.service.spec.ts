import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BusinessException } from '../common/business-exception.js';
import { ErrorCode } from '../common/error-code.js';
import type { Session } from '../session/types.js';
import { LocalWorkspaceGitService, normalizeLocalGitRepoPath } from './local-workspace-git.service.js';

function localSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 11,
    userId: 7,
    executionMode: 'LOCAL',
    workspace: '/Users/yang/proj',
    targetDeviceId: 'dev-1',
  } as Session;
}

describe('LocalWorkspaceGitService', () => {
  let proxy: { execute: ReturnType<typeof vi.fn> };
  let commitMessageService: { generate: ReturnType<typeof vi.fn> };
  let gitWrite: { recordLocalActivity: ReturnType<typeof vi.fn> };
  let service: LocalWorkspaceGitService;
  const session = localSession();

  beforeEach(() => {
    proxy = { execute: vi.fn(async () => ({ ok: true })) };
    commitMessageService = { generate: vi.fn(async () => ({ title: 'feat: x', message: 'feat: x\n\n- y' })) };
    gitWrite = { recordLocalActivity: vi.fn(async () => undefined) };
    service = new LocalWorkspaceGitService(proxy as never, commitMessageService as never, gitWrite as never);
  });

  it('读接口参数映射（22 op 的读半边）', async () => {
    proxy.execute.mockResolvedValueOnce({ isRootGit: false, repos: [] });
    await expect(service.listRepos(session)).resolves.toEqual({ isRootGit: false, repos: [] });
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_repos', {});

    proxy.execute.mockResolvedValueOnce({ isGit: true });
    await expect(service.getStatus(session, 'mao')).resolves.toEqual({ isGit: true });
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_status', { repoPath: 'mao' });

    proxy.execute.mockResolvedValueOnce({ isGit: true, branch: 'main' });
    await expect(service.refreshRemoteStatus(session, 'mao')).resolves.toEqual({ isGit: true, branch: 'main' });
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_status_refresh', { repoPath: 'mao' });

    proxy.execute.mockResolvedValueOnce({ path: 'a', changeType: 'MODIFIED', beforeContent: '', afterContent: '' });
    await service.getFileDiff(session, 'mao', 'a.txt', 'staged');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_file_diff', { repoPath: 'mao', path: 'a.txt', scope: 'staged' });

    proxy.execute.mockResolvedValueOnce([{ hash: 'h' }]);
    await expect(service.getLog(session, 'mao', { limit: 20, offset: 10, path: 'p', keyword: 'k', allBranches: true }))
      .resolves.toEqual([{ hash: 'h' }]);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_log', {
      repoPath: 'mao',
      options: { limit: 20, offset: 10, path: 'p', keyword: 'k', allBranches: true },
    });

    proxy.execute.mockResolvedValueOnce({ hash: 'abc1234', files: [], body: '' });
    await service.getCommitFiles(session, 'mao', 'abc1234');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_commit_files', { repoPath: 'mao', hash: 'abc1234' });

    proxy.execute.mockResolvedValueOnce({ path: 'a', changeType: 'MODIFIED', beforeContent: '', afterContent: '' });
    await service.getCommitFileDiff(session, 'mao', 'abc1234', 'b.txt', 'a.txt');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_commit_file_diff', {
      repoPath: 'mao', hash: 'abc1234', path: 'b.txt', oldPath: 'a.txt',
    });

    proxy.execute.mockResolvedValueOnce({ base: 'main', target: 'feature', aheadCount: 1, behindCount: 0, files: [] });
    await service.compareBranches(session, 'mao', 'main', 'feature');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_branch_compare', {
      repoPath: 'mao', base: 'main', target: 'feature',
    });

    proxy.execute.mockResolvedValueOnce({ path: 'a', changeType: 'MODIFIED', beforeContent: '', afterContent: '' });
    await service.compareBranchFileDiff(session, 'mao', 'main', 'feature', 'b.txt', 'a.txt');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_branch_compare_file_diff', {
      repoPath: 'mao', base: 'main', target: 'feature', path: 'b.txt', oldPath: 'a.txt',
    });

    proxy.execute.mockResolvedValueOnce([{ name: 'main' }]);
    await service.getBranches(session, 'mao');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_branches', { repoPath: 'mao' });

    proxy.execute.mockResolvedValueOnce([{ ref: 'stash@{0}' }]);
    await service.getStashes(session, 'mao');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_stashes', { repoPath: 'mao' });

    proxy.execute.mockResolvedValueOnce([{ name: 'origin' }]);
    await service.getRemotes(session, 'mao');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_remotes', { repoPath: 'mao' });

    // 读接口不记审计
    expect(gitWrite.recordLocalActivity).not.toHaveBeenCalled();
  });

  it('写接口参数映射与审计（成功 / 业务失败 / refresh 不记）', async () => {
    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'pull', branch: 'main' });
    await expect(service.pull(session, 'mao')).resolves.toEqual({ success: true, operation: 'pull', branch: 'main' });
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_pull', { repoPath: 'mao' });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({
      operation: 'pull', repoPath: 'mao', success: true, branch: 'main', durationMs: expect.any(Number),
    }));

    proxy.execute.mockResolvedValueOnce({ success: false, operation: 'push', error: 'non-fast-forward', conflict: true, stashRef: 'stash@{0}' });
    await expect(service.push(session, 'mao')).resolves.toEqual({
      success: false, operation: 'push', error: 'non-fast-forward', conflict: true, stashRef: 'stash@{0}',
    });
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_push', { repoPath: 'mao' });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({
      operation: 'push', success: false, conflict: true, stashRef: 'stash@{0}', error: 'non-fast-forward',
    }));

    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'fetch', branch: 'main' });
    await service.fetchRemote(session, 'mao');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_fetch', { repoPath: 'mao' });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({ operation: 'fetch', success: true }));

    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'switch', branch: 'feature' });
    await service.switchBranch(session, 'mao', 'feature', true);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_switch_branch', { repoPath: 'mao', branch: 'feature', create: true });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({ operation: 'switch' }));

    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'stash', stashRef: 'stash@{0}' });
    await service.stashOp(session, 'mao', 'pop', 'stash@{0}');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_stash_op', { repoPath: 'mao', action: 'pop', ref: 'stash@{0}' });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({ operation: 'stash' }));

    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'discard' });
    await service.discard(session, 'mao', null, 'digest-1');
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_discard', { repoPath: 'mao', paths: null, expectedDigest: 'digest-1' });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({ operation: 'discard' }));

    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'stage' });
    await service.stage(session, 'mao', ['a.txt']);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_stage', { repoPath: 'mao', paths: ['a.txt'] });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({ operation: 'stage' }));

    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'unstage' });
    await service.unstage(session, 'mao', null);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_unstage', { repoPath: 'mao', paths: null });
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({ operation: 'unstage' }));

    // status refresh 不记审计（与直连 IPC 一致）
    const callsBefore = gitWrite.recordLocalActivity.mock.calls.length;
    proxy.execute.mockResolvedValueOnce({ isGit: true });
    await service.refreshRemoteStatus(session, 'mao');
    expect(gitWrite.recordLocalActivity.mock.calls.length).toBe(callsBefore);

    // 审计失败不改变返回
    gitWrite.recordLocalActivity.mockRejectedValueOnce(new Error('db down'));
    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'pull' });
    await expect(service.pull(session, 'mao')).resolves.toEqual({ success: true, operation: 'pull' });
  });

  it('stage / unstage 的 paths: undefined 原样透传，不兜底成 null', async () => {
    proxy.execute.mockResolvedValue({ success: true, operation: 'stage' });
    await service.stage(session, 'mao', undefined);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_stage', { repoPath: 'mao', paths: undefined });
    await service.unstage(session, 'mao', undefined);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_unstage', { repoPath: 'mao', paths: undefined });
  });

  it('commit：带 message 直接 git_commit 并审计一次', async () => {
    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'commit', commitHash: 'abc', commitTitle: 'wip' });
    await expect(service.commit(session, 'mao', 'wip', 'all')).resolves.toEqual({
      success: true, operation: 'commit', commitHash: 'abc', commitTitle: 'wip',
    });
    expect(proxy.execute).toHaveBeenCalledTimes(1);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_commit', { repoPath: 'mao', message: 'wip', scope: 'all' });
    expect(commitMessageService.generate).not.toHaveBeenCalled();
    expect(gitWrite.recordLocalActivity).toHaveBeenCalledTimes(1);
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({
      operation: 'commit', success: true, commitHash: 'abc', commitTitle: 'wip',
    }));
  });

  it('commit：message 为空串直接下发设备（不生成），设备校验失败原样返回', async () => {
    proxy.execute.mockResolvedValueOnce({ success: false, operation: 'commit', error: '提交信息不能为空' });
    const result = await service.commit(session, 'mao', '', 'staged');
    expect(result).toEqual({ success: false, operation: 'commit', error: '提交信息不能为空' });
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_commit', { repoPath: 'mao', message: '', scope: 'staged' });
    expect(commitMessageService.generate).not.toHaveBeenCalled();
  });

  it('commit：无 message 走 commit_input → LLM generate → git_commit 三段式', async () => {
    const changes = { files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], truncated: false, diffBytes: 0 };
    proxy.execute.mockResolvedValueOnce(changes);
    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'commit', commitHash: 'abc' });
    const result = await service.commit(session, 'mao', undefined, 'staged');
    expect(result).toEqual({ success: true, operation: 'commit', commitHash: 'abc' });
    expect(proxy.execute.mock.calls[0]).toEqual([session, 'git_commit_input', { repoPath: 'mao', scope: 'staged' }]);
    expect(commitMessageService.generate).toHaveBeenCalledWith(session, changes, 7);
    expect(proxy.execute.mock.calls[1]).toEqual([session, 'git_commit', {
      repoPath: 'mao', message: 'feat: x\n\n- y', scope: 'staged',
    }]);
    expect(gitWrite.recordLocalActivity).toHaveBeenCalledTimes(1);
  });

  it('commit：scope !== staged 空 files 抛「没有待提交的变更」，不调 LLM 与提交', async () => {
    proxy.execute.mockResolvedValueOnce({ files: [], truncated: false, diffBytes: 0 });
    await expect(service.commit(session, 'mao')).rejects.toThrow('没有待提交的变更');
    expect(commitMessageService.generate).not.toHaveBeenCalled();
    expect(gitWrite.recordLocalActivity).not.toHaveBeenCalled();
    expect(proxy.execute).toHaveBeenCalledTimes(1);
  });

  it('commit：scope = staged 空 files 抛「没有已暂存的更改」', async () => {
    proxy.execute.mockResolvedValueOnce({ files: [], truncated: false, diffBytes: 0 });
    await expect(service.commit(session, 'mao', undefined, 'staged')).rejects.toThrow('没有已暂存的更改');
  });

  it('commit：LLM 生成失败补记失败 GIT_COMMIT 审计并原样抛错', async () => {
    proxy.execute.mockResolvedValueOnce({ files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], truncated: false, diffBytes: 0 });
    const err = new BusinessException(ErrorCode.LLM_CALL_FAILED, '提交信息生成失败');
    commitMessageService.generate.mockRejectedValueOnce(err);
    await expect(service.commit(session, 'mao')).rejects.toBe(err);
    expect(proxy.execute).toHaveBeenCalledTimes(1);
    expect(gitWrite.recordLocalActivity).toHaveBeenCalledTimes(1);
    expect(gitWrite.recordLocalActivity).toHaveBeenLastCalledWith(session, expect.objectContaining({
      operation: 'commit', success: false, error: '提交信息生成失败',
    }));
  });

  it('generateCommitMessage：只收集 + 生成，不提交不审计', async () => {
    const changes = { files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], truncated: false, diffBytes: 0 };
    proxy.execute.mockResolvedValueOnce(changes);
    await expect(service.generateCommitMessage(session, 'mao', 9, 'all')).resolves.toEqual({ title: 'feat: x', message: 'feat: x\n\n- y' });
    expect(proxy.execute).toHaveBeenCalledTimes(1);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_commit_input', { repoPath: 'mao', scope: 'all' });
    expect(commitMessageService.generate).toHaveBeenCalledWith(session, changes, 9);
    expect(gitWrite.recordLocalActivity).not.toHaveBeenCalled();
  });

  it('generateCommitMessage：空 files 抛「没有待提交的变更」', async () => {
    proxy.execute.mockResolvedValueOnce({ files: [], truncated: false, diffBytes: 0 });
    await expect(service.generateCommitMessage(session, 'mao')).rejects.toThrow('没有待提交的变更');
    expect(commitMessageService.generate).not.toHaveBeenCalled();
  });

  it('代理抛出的 BusinessException 原样透传', async () => {
    const err = new BusinessException(ErrorCode.PARAM_INVALID, '执行端客户端版本过旧，暂不支持远程 Git 管理，请升级桌面客户端后重试');
    proxy.execute.mockRejectedValueOnce(err);
    await expect(service.getStatus(session, 'mao')).rejects.toBe(err);
    expect(gitWrite.recordLocalActivity).not.toHaveBeenCalled();
  });

  it('repoPath 前置校验：允许空值 = 工作区根，拒绝 .. / 斜杠 / 绝对路径 / 盘符 / 非字符串', () => {
    expect(normalizeLocalGitRepoPath(undefined)).toBeUndefined();
    expect(normalizeLocalGitRepoPath(null)).toBeUndefined();
    expect(normalizeLocalGitRepoPath('')).toBeUndefined();
    expect(normalizeLocalGitRepoPath('mao')).toBe('mao');
    expect(normalizeLocalGitRepoPath('mao/')).toBe('mao');
    for (const bad of ['.', '..', 'a/b', 'a\\b', '../x', '/etc', 'C:\\repo', 'C:repo', 'a:b', 'a\0b', 123, {}, 'x'.repeat(256)]) {
      expect(() => normalizeLocalGitRepoPath(bad), String(bad)).toThrow(BusinessException);
    }
  });

  it('repoPath 校验失败时不调用代理', async () => {
    await expect(service.getStatus(session, 'a/b')).rejects.toThrow('仓库路径不合法');
    await expect(service.pull(session, '../x')).rejects.toThrow('仓库路径不合法');
    expect(proxy.execute).not.toHaveBeenCalled();
  });

  it('paths 非法形状前置拒绝（非数组 / 超长 / 非字符串项）', async () => {
    await expect(service.stage(session, 'mao', 'a.txt')).rejects.toThrow('文件路径列表不合法');
    await expect(service.stage(session, 'mao', [1])).rejects.toThrow('文件路径列表不合法');
    await expect(service.unstage(session, 'mao', new Array(1001).fill('a'))).rejects.toThrow('文件路径列表不合法');
    expect(proxy.execute).not.toHaveBeenCalled();
  });
  it('getLog options 前置校验（limit/offset 必须为整数，path/keyword 限长）', async () => {
    await expect(service.getLog(session, 'mao', { limit: 'x' as never })).rejects.toThrow('分页大小不合法');
    await expect(service.getLog(session, 'mao', { path: 'a\0b' })).rejects.toThrow('文件路径不合法');
    await expect(service.getLog(session, 'mao', { keyword: 'k'.repeat(101) })).rejects.toThrow('关键词不合法');
    expect(proxy.execute).not.toHaveBeenCalled();
  });

  it('commit：message === null 走自动生成；commit_input 失败透传且不记审计', async () => {
    proxy.execute.mockResolvedValueOnce({ files: [{ path: 'a.txt', changeType: 'MODIFIED', insertions: 1, deletions: 0 }], truncated: false, diffBytes: 0 });
    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'commit' });
    await service.commit(session, 'mao', null);
    expect(commitMessageService.generate).toHaveBeenCalledTimes(1);
    expect(proxy.execute.mock.calls.at(-1)?.[1]).toBe('git_commit');

    const err = new BusinessException(ErrorCode.PARAM_INVALID, '读取变更失败');
    proxy.execute.mockRejectedValueOnce(err);
    gitWrite.recordLocalActivity.mockClear();
    await expect(service.commit(session, 'mao')).rejects.toBe(err);
    expect(gitWrite.recordLocalActivity).not.toHaveBeenCalled();
  });

  it('discard 的 paths: undefined 归一成 null（全部，须带 digest）', async () => {
    proxy.execute.mockResolvedValueOnce({ success: true, operation: 'discard' });
    await service.discard(session, 'mao', undefined);
    expect(proxy.execute).toHaveBeenLastCalledWith(session, 'git_discard', { repoPath: 'mao', paths: null, expectedDigest: undefined });
  });

});
