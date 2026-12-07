import { afterEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ fetchChannelWorkspaceLabels: vi.fn() }))
vi.mock('../api', () => ({ fetchChannelWorkspaceLabels: mocks.fetchChannelWorkspaceLabels }))

import {
  channelWorkspaceAvatarUrl,
  channelWorkspaceDisplayName,
  loadChannelWorkspaceLabels,
  resetChannelWorkspaceLabelsForTest,
  setChannelWorkspaceLabels,
} from './channel-labels'

describe('loadChannelWorkspaceLabels', () => {
  afterEach(() => {
    resetChannelWorkspaceLabelsForTest()
    mocks.fetchChannelWorkspaceLabels.mockReset()
  })

  it('加载成功后写入名称/头像表，全空条目被丢弃', async () => {
    mocks.fetchChannelWorkspaceLabels.mockResolvedValue([
      { path: '/ws/feishu-chat/2/oc_a', name: '群A', avatar: 'https://cdn/a.png' },
      { path: '/ws/feishu-chat/2/private-7', name: '', avatar: '' },
    ])
    await loadChannelWorkspaceLabels()
    expect(channelWorkspaceDisplayName('/ws/feishu-chat/2/oc_a')).toBe('群A')
    expect(channelWorkspaceAvatarUrl('/ws/feishu-chat/2/oc_a')).toBe('https://cdn/a.png')
    expect(channelWorkspaceDisplayName('/ws/feishu-chat/2/private-7')).toBeNull()
    expect(channelWorkspaceAvatarUrl('/ws/feishu-chat/2/private-7')).toBeNull()
  })

  it('5 分钟内重复调用不再请求，force 强制刷新', async () => {
    mocks.fetchChannelWorkspaceLabels.mockResolvedValue([{ path: '/ws/feishu-chat/2/oc_a', name: '群A', avatar: '' }])
    await loadChannelWorkspaceLabels()
    await loadChannelWorkspaceLabels()
    expect(mocks.fetchChannelWorkspaceLabels).toHaveBeenCalledTimes(1)
    mocks.fetchChannelWorkspaceLabels.mockResolvedValue([
      { path: '/ws/feishu-chat/2/oc_a', name: '群A2', avatar: 'https://cdn/a2.png' },
    ])
    await loadChannelWorkspaceLabels({ force: true })
    expect(mocks.fetchChannelWorkspaceLabels).toHaveBeenCalledTimes(2)
    expect(channelWorkspaceDisplayName('/ws/feishu-chat/2/oc_a')).toBe('群A2')
    expect(channelWorkspaceAvatarUrl('/ws/feishu-chat/2/oc_a')).toBe('https://cdn/a2.png')
  })

  it('请求失败静默保留旧表，不抛出', async () => {
    setChannelWorkspaceLabels([{ path: '/ws/feishu-chat/2/oc_a', name: '旧名称', avatar: 'https://cdn/old.png' }])
    mocks.fetchChannelWorkspaceLabels.mockRejectedValue(new Error('network down'))
    await expect(loadChannelWorkspaceLabels({ force: true })).resolves.toBeUndefined()
    expect(channelWorkspaceDisplayName('/ws/feishu-chat/2/oc_a')).toBe('旧名称')
    expect(channelWorkspaceAvatarUrl('/ws/feishu-chat/2/oc_a')).toBe('https://cdn/old.png')
  })
})
