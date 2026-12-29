import { nextTick, ref } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { api } from './api';
import { useGitStatus } from './composables/useGitStatus';
import { createCloudGitProvider } from './composables/workspace-git-provider';

vi.mock('./api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));

function settle() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

/**
 * 2026-12-29 逻辑 BUG 评审复现锚点（desktop useGitStatus）。
 * 见 docs/code-review/2026-12-29-verified-logic-bugs.md BUG-4。
 *
 * workspace-git-provider 的 getStatus / refreshStatus 在失败时 catch 后返回 emptyStatus
 * （isGit=false, files=[]），并不会抛异常；useGitStatus.loadWithRemoteConfirmation 只在
 * catch 分支保留本地状态，正常分支却无条件 applyStatus(result)，于是远端确认失败时
 * 把刚加载成功的本地 Git 状态整体清空，remoteStatusError 也无法显示。
 * 已修复：返回 emptyStatus / 抛错时保留本地状态并把失败原因写入 remoteStatusError。
 */
describe('2026-12-29 useGitStatus 远端确认失败不得清空本地状态', () => {
  it('refreshStatus 返回 emptyStatus 时保留本地 isGit 与变更清单，并展示失败原因', async () => {
    vi.clearAllMocks();
    vi.mocked(api.get).mockResolvedValue({
      data: {
        isGit: true,
        files: [{ path: 'a.ts', changeType: 'MODIFIED', insertions: 1, deletions: 1 }],
        insertions: 1,
        deletions: 1,
        changedFileCount: 1,
        remotes: ['origin'],
        hasRemote: true,
        hasHead: true,
        detachedHead: false,
        remoteStatusAvailable: false,
        stagingSupported: false,
      },
    } as never);
    // refreshStatus 的 post 请求失败；真实 provider 会 catch 并返回 emptyStatus。
    vi.mocked(api.post).mockRejectedValue(new Error('fetch 失败'));

    const provider = createCloudGitProvider('1');
    const s = useGitStatus(ref(provider), { confirmRemote: ref(true) });
    await settle();
    await nextTick();
    await settle();

    expect(s.status.value?.isGit).toBe(true);
    expect(s.files.value).toHaveLength(1);
    expect(s.status.value?.remoteStatusError).toBe('fetch 失败');
    expect(s.error.value).toBe('');
    expect(s.remoteLoading.value).toBe(false);
  });
});
