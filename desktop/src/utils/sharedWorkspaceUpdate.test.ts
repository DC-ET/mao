/**
 * 共享工作区改名 / 换头像事件（shared_workspace_updated）的套用：
 * 名称与头像归工作区所有、成员共用一份，事件到达后任务栏、选择器、抽屉读同一张表。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { resetSharedWorkspaceAvatars, sharedWorkspaceAvatarUrl } from './sharedWorkspaceAvatars'
import { resetSharedWorkspaceNames, sharedWorkspaceDisplayName } from './sharedWorkspaceNames'
import { applySharedWorkspaceUpdate } from './sharedWorkspaceUpdate'

describe('applySharedWorkspaceUpdate', () => {
  beforeEach(() => {
    resetSharedWorkspaceNames()
    resetSharedWorkspaceAvatars()
  })

  it('写入名称与头像；头像置空即恢复默认', () => {
    applySharedWorkspaceUpdate({ workspaceId: 12, name: '共享', avatarUrl: '/uploads/7/a.png' })
    expect(sharedWorkspaceDisplayName(12)).toBe('共享')
    expect(sharedWorkspaceAvatarUrl(12)).toBe('/uploads/7/a.png')

    applySharedWorkspaceUpdate({ workspaceId: 12, name: '共享', avatarUrl: null })
    expect(sharedWorkspaceDisplayName(12)).toBe('共享')
    expect(sharedWorkspaceAvatarUrl(12)).toBeNull()
  })

  it('载荷缺 workspaceId 或类型不对时静默忽略，保留当前显示', () => {
    applySharedWorkspaceUpdate({ workspaceId: 12, name: '共享', avatarUrl: '/uploads/7/a.png' })
    applySharedWorkspaceUpdate(null)
    applySharedWorkspaceUpdate({ name: '别的' })
    applySharedWorkspaceUpdate({ workspaceId: 'abc', name: '别的' })
    applySharedWorkspaceUpdate({ workspaceId: 0, name: '别的' })
    expect(sharedWorkspaceDisplayName(12)).toBe('共享')
    expect(sharedWorkspaceAvatarUrl(12)).toBe('/uploads/7/a.png')
  })
})
