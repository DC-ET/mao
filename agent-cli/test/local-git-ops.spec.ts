import { afterEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import path from 'node:path';
import {
  buildGitFrame,
  GIT_OP_MAX_FRAME_BYTES,
  isGitRemoteOp,
  REMOTE_GIT_OPS,
  runGitOp,
  type RemoteGitOp,
} from '../src/local/git-ops';
import { executeFileOp, FILE_OP_CAPABILITIES } from '../src/local/file-ops';

/**
 * CLI 执行端 Git 适配层（技术方案 2026-12-30 CLI 执行端 §4.2）。
 * 引擎是 vendor 副本：测试里直接拿同一个模块对象打 spy，断言 22 个 op 的映射、参数归一、
 * 失败降级与桌面 `local-file-op.ts` / `gitIpc.cjs` 同口径，再覆盖 `buildGitFrame` 帧规则。
 */

type EngineLike = Record<string, (...args: unknown[]) => Promise<unknown>>;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const gitStatus = require('../vendor/gitStatus.cjs') as EngineLike;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gitOperations = require('../vendor/gitOperations.cjs') as EngineLike;

const ENGINES = { status: gitStatus, ops: gitOperations } as const;

/** 假工作区：引擎全部被 mock，路径只作为透传值参与断言（不做真实 IO）。 */
const WS = path.join(os.tmpdir(), 'mao-git-ops-ws');
const FILE = 'src/a.txt';
const BASE = { type: 'file_op_result' as const, sessionId: 11, requestId: 'r1' };

function okSpy(engine: EngineLike, fn: string, value: unknown = { probe: fn }) {
  return vi.spyOn(engine, fn).mockResolvedValue(value);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('REMOTE_GIT_OPS / isGitRemoteOp', () => {
  it('列出 22 个 git op 且全部以 git_ 开头、无重复', () => {
    expect(REMOTE_GIT_OPS).toHaveLength(22);
    expect(new Set(REMOTE_GIT_OPS).size).toBe(22);
    expect(REMOTE_GIT_OPS.every((op) => op.startsWith('git_'))).toBe(true);
  });

  it('isGitRemoteOp 只认 git_ 前缀', () => {
    expect(isGitRemoteOp('git_status')).toBe(true);
    expect(isGitRemoteOp('git_future_op')).toBe(true);
    expect(isGitRemoteOp('list')).toBe(false);
    expect(isGitRemoteOp('attachment_upload')).toBe(false);
  });

  it('能力常量含 git_op 且排在既有三项之后', () => {
    expect(FILE_OP_CAPABILITIES).toEqual(['file_op', 'file_op_write', 'attachment_upload', 'git_op']);
  });
});

describe('runGitOp 映射表（mock 引擎，逐项断言引擎函数与实参）', () => {
  const CASES: Array<{
    op: RemoteGitOp;
    params: Record<string, unknown>;
    engine: keyof typeof ENGINES;
    fn: string;
    args: unknown[];
  }> = [
    { op: 'git_repos', params: {}, engine: 'status', fn: 'listGitRepos', args: [WS] },
    { op: 'git_status', params: {}, engine: 'status', fn: 'getGitStatus', args: [WS, undefined] },
    { op: 'git_status', params: { repoPath: 'sub' }, engine: 'status', fn: 'getGitStatus', args: [WS, 'sub'] },
    { op: 'git_status', params: { repoPath: '' }, engine: 'status', fn: 'getGitStatus', args: [WS, undefined] },
    { op: 'git_status_refresh', params: { repoPath: 'sub' }, engine: 'status', fn: 'refreshGitStatus', args: [WS, 'sub'] },
    {
      op: 'git_file_diff',
      params: { repoPath: 'sub', path: FILE, scope: 'staged' },
      engine: 'status',
      fn: 'getGitFileDiff',
      args: [WS, 'sub', FILE, 'staged'],
    },
    {
      op: 'git_file_diff',
      params: { path: FILE, scope: 'everything' },
      engine: 'status',
      fn: 'getGitFileDiff',
      args: [WS, undefined, FILE, undefined],
    },
    {
      op: 'git_log',
      params: { options: { limit: 10, offset: 3, path: 'src', keyword: 'fix', allBranches: true, extraneous: 1 } },
      engine: 'status',
      fn: 'getGitLog',
      args: [WS, undefined, { limit: 10, offset: 3, path: 'src', keyword: 'fix', allBranches: true }],
    },
    { op: 'git_log', params: { options: ['x'] }, engine: 'status', fn: 'getGitLog', args: [WS, undefined, {}] },
    { op: 'git_log', params: {}, engine: 'status', fn: 'getGitLog', args: [WS, undefined, {}] },
    {
      op: 'git_commit_files',
      params: { hash: 'abc1234' },
      engine: 'status',
      fn: 'getGitCommitFiles',
      args: [WS, undefined, 'abc1234'],
    },
    {
      op: 'git_commit_file_diff',
      params: { hash: 'abc', path: FILE, oldPath: 'src/old.txt' },
      engine: 'status',
      fn: 'getGitCommitFileDiff',
      args: [WS, undefined, 'abc', FILE, 'src/old.txt'],
    },
    {
      op: 'git_commit_file_diff',
      params: { hash: 'abc', path: FILE, oldPath: '' },
      engine: 'status',
      fn: 'getGitCommitFileDiff',
      args: [WS, undefined, 'abc', FILE, undefined],
    },
    {
      op: 'git_branch_compare',
      params: { base: 'main', target: 'dev' },
      engine: 'status',
      fn: 'getGitBranchCompare',
      args: [WS, undefined, 'main', 'dev'],
    },
    {
      op: 'git_branch_compare_file_diff',
      params: { base: 'main', target: 'dev', path: FILE, oldPath: 'src/b.txt' },
      engine: 'status',
      fn: 'getGitBranchCompareFileDiff',
      args: [WS, undefined, 'main', 'dev', FILE, 'src/b.txt'],
    },
    { op: 'git_branches', params: { repoPath: 'r' }, engine: 'status', fn: 'getGitBranches', args: [WS, 'r'] },
    { op: 'git_stashes', params: {}, engine: 'status', fn: 'getGitStashes', args: [WS, undefined] },
    { op: 'git_remotes', params: { repoPath: 'r' }, engine: 'status', fn: 'getGitRemotes', args: [WS, 'r'] },
    { op: 'git_commit_input', params: { scope: 'staged' }, engine: 'ops', fn: 'buildCommitInput', args: [WS, undefined, 'staged'] },
    { op: 'git_commit_input', params: {}, engine: 'ops', fn: 'buildCommitInput', args: [WS, undefined, 'all'] },
    // 空串消息放行：由引擎 validateCommitMessage 回 success:false 业务结果
    { op: 'git_commit', params: { message: '' }, engine: 'ops', fn: 'commit', args: [WS, undefined, '', 'all'] },
    { op: 'git_commit', params: { message: 'feat: x', scope: 'staged' }, engine: 'ops', fn: 'commit', args: [WS, undefined, 'feat: x', 'staged'] },
    { op: 'git_pull', params: {}, engine: 'ops', fn: 'pull', args: [WS, undefined] },
    { op: 'git_push', params: {}, engine: 'ops', fn: 'push', args: [WS, undefined] },
    { op: 'git_fetch', params: {}, engine: 'ops', fn: 'fetch', args: [WS, undefined] },
    { op: 'git_switch_branch', params: { branch: 'feat/x', create: true }, engine: 'ops', fn: 'switchBranch', args: [WS, undefined, 'feat/x', true] },
    { op: 'git_switch_branch', params: { branch: 'feat/x', create: 'true' }, engine: 'ops', fn: 'switchBranch', args: [WS, undefined, 'feat/x', false] },
    { op: 'git_stash_op', params: { action: 'pop', ref: 'stash@{0}' }, engine: 'ops', fn: 'stashOp', args: [WS, undefined, 'pop', 'stash@{0}'] },
    // paths 缺省语义：discard → null（= 全部），stage / unstage → 原样 undefined
    { op: 'git_discard', params: {}, engine: 'ops', fn: 'discard', args: [WS, undefined, null, undefined] },
    { op: 'git_discard', params: { paths: null }, engine: 'ops', fn: 'discard', args: [WS, undefined, null, undefined] },
    { op: 'git_discard', params: { paths: [FILE], expectedDigest: 'd1' }, engine: 'ops', fn: 'discard', args: [WS, undefined, [FILE], 'd1'] },
    { op: 'git_stage', params: {}, engine: 'ops', fn: 'stage', args: [WS, undefined, undefined] },
    { op: 'git_stage', params: { paths: [FILE] }, engine: 'ops', fn: 'stage', args: [WS, undefined, [FILE]] },
    { op: 'git_unstage', params: {}, engine: 'ops', fn: 'unstage', args: [WS, undefined, undefined] },
    { op: 'git_unstage', params: { paths: null }, engine: 'ops', fn: 'unstage', args: [WS, undefined, null] },
  ];

  for (const c of CASES) {
    it(`${c.op} ${JSON.stringify(c.params)} → ${c.fn}`, async () => {
      const spy = okSpy(ENGINES[c.engine], c.fn);
      const out = await runGitOp(WS, c.op, c.params);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(...c.args);
      expect(out).toEqual({ probe: c.fn });
    });
  }

  it.each([
    ['git_file_diff', {}, '缺少文件路径'],
    ['git_commit_files', {}, '缺少提交哈希'],
    ['git_commit_file_diff', { path: FILE }, '缺少提交哈希'],
    ['git_commit_file_diff', { hash: 'abc' }, '缺少文件路径'],
    ['git_branch_compare', {}, '缺少基准分支'],
    ['git_branch_compare', { base: 'main' }, '缺少目标分支'],
    ['git_branch_compare_file_diff', { base: 'main', target: 'dev' }, '缺少文件路径'],
    ['git_commit', {}, '缺少提交信息'],
    ['git_commit', { message: 42 }, '缺少提交信息'],
    ['git_switch_branch', {}, '缺少分支名'],
    ['git_stash_op', { action: 'reset', ref: 'stash@{0}' }, 'stash 操作类型无效'],
    ['git_stash_op', { action: 'pop' }, '缺少stash 引用'],
    ['git_discard', { paths: 'src/a.txt' }, '文件路径列表不合法'],
    ['git_discard', { paths: [1] }, '文件路径列表不合法'],
    ['git_discard', { expectedDigest: 123 }, '改动摘要不合法'],
    ['git_commit_file_diff', { hash: 'abc', path: FILE, oldPath: 1 }, '旧文件路径不合法'],
    ['git_branch_compare_file_diff', { base: 'main', target: 'dev', path: FILE, oldPath: 1 }, '旧文件路径不合法'],
    ['git_stage', { paths: 'src/a.txt' }, '文件路径列表不合法'],
    ['git_stage', { paths: [null] }, '文件路径列表不合法'],
    ['git_unstage', { paths: 7 }, '文件路径列表不合法'],
    ['git_repos', { repoPath: 123 }, '仓库路径不合法'],
  ])('参数校验 %s %j → %s', async (op, params, message) => {
    await expect(runGitOp(WS, op as RemoteGitOp, params as Record<string, unknown>)).rejects.toThrow(message);
  });

  it('repoPath 归一先于分发：非法 repoPath 时引擎不被调用', async () => {
    const spy = okSpy(gitStatus, 'listGitRepos');
    await expect(runGitOp(WS, 'git_repos', { repoPath: {} })).rejects.toThrow('仓库路径不合法');
    expect(spy).not.toHaveBeenCalled();
  });

  it('未知 git_* op 抛「当前客户端不支持远程 Git 操作」', async () => {
    await expect(runGitOp(WS, 'git_future_op' as RemoteGitOp, {})).rejects.toThrow('当前客户端不支持远程 Git 操作');
  });
});

describe('runGitOp 读 op 失败降级（镜像 gitIpc.cjs，e.message 为空时回默认文案）', () => {
  const DEGRADES: Array<[RemoteGitOp, Record<string, unknown>, keyof typeof ENGINES, string, unknown]> = [
    ['git_repos', {}, 'status', 'listGitRepos', { isRootGit: false, repos: [], error: '扫描 Git 仓库失败' }],
    ['git_status', {}, 'status', 'getGitStatus', { isGit: false, remoteStatusAvailable: false, error: '读取 Git 状态失败' }],
    ['git_status_refresh', {}, 'status', 'refreshGitStatus', { isGit: false, remoteStatusAvailable: false, error: '刷新 Git 状态失败' }],
    [
      'git_file_diff', { path: FILE }, 'status', 'getGitFileDiff',
      { path: FILE, changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: '读取 Git diff 失败' },
    ],
    ['git_log', {}, 'status', 'getGitLog', { error: '读取提交历史失败' }],
    ['git_commit_files', { hash: 'abc' }, 'status', 'getGitCommitFiles', { error: '读取提交文件清单失败' }],
    [
      'git_commit_file_diff', { hash: 'abc', path: FILE }, 'status', 'getGitCommitFileDiff',
      { path: FILE, changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: '读取提交 diff 失败' },
    ],
    ['git_branch_compare', { base: 'main', target: 'dev' }, 'status', 'getGitBranchCompare', { error: '读取分支对比失败' }],
    [
      'git_branch_compare_file_diff', { base: 'main', target: 'dev', path: FILE }, 'status', 'getGitBranchCompareFileDiff',
      { path: FILE, changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: '读取分支 diff 失败' },
    ],
    ['git_branches', {}, 'status', 'getGitBranches', { error: '读取分支列表失败' }],
    ['git_stashes', {}, 'status', 'getGitStashes', { error: '读取 stash 列表失败' }],
    ['git_remotes', {}, 'status', 'getGitRemotes', { error: '读取远端列表失败' }],
  ];

  for (const [op, params, engine, fn, expected] of DEGRADES) {
    it(`${op} 异常 → 降级形态`, async () => {
      vi.spyOn(ENGINES[engine], fn).mockRejectedValue(new Error(''));
      await expect(runGitOp(WS, op, params)).resolves.toEqual(expected);
    });
  }

  it('降级形态保留真实 e.message（非固定文案）', async () => {
    vi.spyOn(gitStatus, 'getGitBranches').mockRejectedValue(new Error('fatal: not a git repository'));
    await expect(runGitOp(WS, 'git_branches', {})).resolves.toEqual({ error: 'fatal: not a git repository' });
    vi.spyOn(gitStatus, 'getGitStatus').mockRejectedValue(new Error('boom'));
    await expect(runGitOp(WS, 'git_status', {})).resolves.toEqual({
      isGit: false, remoteStatusAvailable: false, error: 'boom',
    });
    vi.spyOn(gitStatus, 'getGitCommitFileDiff').mockRejectedValue(new Error('boom'));
    await expect(runGitOp(WS, 'git_commit_file_diff', { hash: 'abc', path: FILE })).resolves.toEqual({
      path: FILE, changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: 'boom',
    });
  });

  it.each<[RemoteGitOp, Record<string, unknown>, keyof typeof ENGINES, string]>([
    ['git_commit_input', { scope: 'staged' }, 'ops', 'buildCommitInput'],
    ['git_commit', { message: 'x' }, 'ops', 'commit'],
    ['git_pull', {}, 'ops', 'pull'],
    ['git_push', {}, 'ops', 'push'],
    ['git_fetch', {}, 'ops', 'fetch'],
    ['git_switch_branch', { branch: 'main' }, 'ops', 'switchBranch'],
    ['git_stash_op', { action: 'drop', ref: 'stash@{0}' }, 'ops', 'stashOp'],
    ['git_discard', { paths: [FILE] }, 'ops', 'discard'],
    ['git_stage', { paths: [FILE] }, 'ops', 'stage'],
    ['git_unstage', { paths: [FILE] }, 'ops', 'unstage'],
  ])('写 op %s 异常直接冒泡（不 catch）', async (op, params, engine, fn) => {
    vi.spyOn(ENGINES[engine], fn).mockRejectedValue(new Error('boom'));
    await expect(runGitOp(WS, op, params)).rejects.toThrow('boom');
  });
});

function frameBytes(frame: unknown): number {
  return Buffer.byteLength(JSON.stringify(frame), 'utf8');
}

describe('buildGitFrame（镜像桌面 local-file-op.ts 的帧规则）', () => {
  it('读类 { error } → 失败帧', () => {
    expect(buildGitFrame(BASE, 'git_status', { isGit: false, error: '读取 Git 状态失败' }))
      .toEqual({ ...BASE, ok: false, error: '读取 Git 状态失败' });
    expect(buildGitFrame(BASE, 'git_repos', { isRootGit: false, repos: [], error: '扫描 Git 仓库失败' }))
      .toEqual({ ...BASE, ok: false, error: '扫描 Git 仓库失败' });
  });

  it('写结果 success:false 也走成功帧原样透传（conflict / stashRef 不丢）', () => {
    const result = { success: false, operation: 'pull', error: '有冲突', conflict: true, stashRef: 'stash@{0}' };
    expect(buildGitFrame(BASE, 'git_pull', result)).toEqual({ ...BASE, ok: true, data: result });
  });

  it('写结果 success:true 走成功帧原样透传', () => {
    const result = { success: true, operation: 'commit', branch: 'main' };
    expect(buildGitFrame(BASE, 'git_commit', result)).toEqual({ ...BASE, ok: true, data: result });
  });

  it('降级 diff（unavailableReason，无 error 字段）→ 成功帧', () => {
    const diff = {
      path: FILE, changeType: 'MODIFIED', beforeContent: '', afterContent: '', unavailableReason: '读取 Git diff 失败',
    };
    expect(buildGitFrame(BASE, 'git_file_diff', diff)).toEqual({ ...BASE, ok: true, data: diff });
  });

  it('未超限的 diff 原样透传（不加 truncated）', () => {
    const data = { path: FILE, changeType: 'MODIFIED', beforeContent: 'a', afterContent: 'b' };
    const frame = buildGitFrame(BASE, 'git_file_diff', data);
    expect(frame).toEqual({ ...BASE, ok: true, data });
  });

  it('非 diff op 超 3MB → 失败帧文案', () => {
    const frame = buildGitFrame(BASE, 'git_log', { items: 'x'.repeat(GIT_OP_MAX_FRAME_BYTES) });
    expect(frame).toEqual({ ...BASE, ok: false, error: 'Git 返回数据过大（git_log），请缩小查询范围后重试' });
  });

  it('diff op 超 3MB → 从尾部截断 + truncated:true，整帧 ≤ 3MB', () => {
    const big = 'x'.repeat(2 * 1024 * 1024);
    const frame = buildGitFrame(BASE, 'git_file_diff', {
      path: FILE, changeType: 'MODIFIED', beforeContent: big, afterContent: big,
    });
    expect(frame.ok).toBe(true);
    expect(frameBytes(frame)).toBeLessThanOrEqual(GIT_OP_MAX_FRAME_BYTES);
    const data = frame.data as { truncated?: boolean; beforeContent: string; afterContent: string; path: string };
    expect(data.truncated).toBe(true);
    expect(data.path).toBe(FILE);
    expect(data.beforeContent.length + data.afterContent.length).toBeLessThan(big.length * 2);
    expect(data.beforeContent.length + data.afterContent.length).toBeGreaterThan(0);
  });

  it('diff 截断不切开代理对（emoji 两侧只保留完整码点）', () => {
    const emoji = '😀'.repeat(1024 * 1024); // 4MB UTF-8，UTF-16 长度 2M
    const frame = buildGitFrame(BASE, 'git_branch_compare_file_diff', {
      path: FILE, changeType: 'MODIFIED', beforeContent: emoji, afterContent: emoji,
    });
    expect(frame.ok).toBe(true);
    expect(frameBytes(frame)).toBeLessThanOrEqual(GIT_OP_MAX_FRAME_BYTES);
    const data = frame.data as { truncated?: boolean; beforeContent: string; afterContent: string };
    expect(data.truncated).toBe(true);
    // 全是代理对组成：安全切片后长度必为偶数，末尾（若有内容）是低位代理或完整字符
    for (const side of [data.beforeContent, data.afterContent]) {
      expect(side.length % 2).toBe(0);
      if (side.length > 0) {
        const last = side.charCodeAt(side.length - 1);
        expect(last >= 0xd800 && last <= 0xdbff).toBe(false);
      }
    }
    expect(data.beforeContent.length + data.afterContent.length).toBeGreaterThan(0);
  });

  it('diff 截断后内容仍塞不进 3MB（其它字段过大）→ 失败帧', () => {
    const frame = buildGitFrame(BASE, 'git_file_diff', {
      path: 'x'.repeat(GIT_OP_MAX_FRAME_BYTES + 4096), changeType: 'MODIFIED', beforeContent: '', afterContent: '',
    });
    expect(frame).toEqual({ ...BASE, ok: false, error: 'Git 差异内容过大，请在桌面客户端查看' });
  });

  it('diff op 的非对象数据超限 → 失败帧（不抛错）', () => {
    const frame = buildGitFrame(BASE, 'git_file_diff', 'x'.repeat(GIT_OP_MAX_FRAME_BYTES + 4096));
    expect(frame).toEqual({ ...BASE, ok: false, error: 'Git 差异内容过大，请在桌面客户端查看' });
  });
});

describe('executeFileOp 的 git_* 分派（workspace 校验后、文件 op 规则之外）', () => {
  it('git_status 回成功帧，数据原样透传', async () => {
    vi.spyOn(gitStatus, 'getGitStatus').mockResolvedValue({ isGit: true, changes: [] });
    const frame = await executeFileOp(11, { requestId: 'r1', op: 'git_status', params: {}, workspace: WS });
    expect(frame).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: true, data: { isGit: true, changes: [] },
    });
  });

  it('git_commit 的 success:false 业务结果回成功帧（不被 { error } 规则吞掉）', async () => {
    const result = { success: false, operation: 'commit', error: '提交信息不能为空' };
    vi.spyOn(gitOperations, 'commit').mockResolvedValue(result);
    const frame = await executeFileOp(11, { requestId: 'r1', op: 'git_commit', params: { message: '' }, workspace: WS });
    expect(frame).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: true, data: result,
    });
  });

  it('读 op 异常降级 { error } → 失败帧', async () => {
    vi.spyOn(gitStatus, 'getGitBranches').mockRejectedValue(new Error('boom'));
    const frame = await executeFileOp(11, { requestId: 'r1', op: 'git_branches', params: {}, workspace: WS });
    expect(frame).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: false, error: 'boom',
    });
  });

  it('未知 git op 收敛为失败帧（不是「不支持的文件操作类型」）', async () => {
    const frame = await executeFileOp(11, {
      requestId: 'r1', op: 'git_future_op' as never, params: {}, workspace: WS,
    });
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('当前客户端不支持远程 Git 操作');
  });

  it('参数校验失败经 executeFileOp 回失败帧（文案与桌面一致）', async () => {
    const frame = await executeFileOp(11, {
      requestId: 'r1', op: 'git_discard', params: { expectedDigest: 1, paths: [FILE] }, workspace: WS,
    });
    expect(frame).toEqual({
      type: 'file_op_result', sessionId: 11, requestId: 'r1', ok: false, error: '改动摘要不合法',
    });
  });

  it('缺 workspace → 失败帧「缺少工作区路径」（git op 同文件 op 口径）', async () => {
    const frame = await executeFileOp(11, { requestId: 'r1', op: 'git_status', params: {}, workspace: '' });
    expect(frame.ok).toBe(false);
    expect(frame.error).toBe('缺少工作区路径');
  });

  it('大 diff 走 git 3MB 预算（不被文件 op 的 700KB 文案拦下）', async () => {
    const big = 'x'.repeat(2 * 1024 * 1024);
    vi.spyOn(gitStatus, 'getGitFileDiff').mockResolvedValue({
      path: FILE, changeType: 'MODIFIED', beforeContent: big, afterContent: big,
    });
    const frame = await executeFileOp(11, {
      requestId: 'r1', op: 'git_file_diff', params: { path: FILE }, workspace: WS,
    });
    expect(frame.ok).toBe(true);
    expect(frame.error).toBeUndefined();
    expect((frame.data as { truncated?: boolean }).truncated).toBe(true);
    expect(frameBytes(frame)).toBeLessThanOrEqual(GIT_OP_MAX_FRAME_BYTES);
  });

  it('文件 op 的 700KB 规则仍生效（未被 git 分支影响）', async () => {
    const frame = await executeFileOp(11, {
      requestId: 'r1', op: 'list', params: { dir: '.' }, workspace: os.tmpdir(),
    });
    expect(frame.ok).toBe(true);
  });
});
