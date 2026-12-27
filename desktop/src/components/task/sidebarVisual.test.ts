import { describe, expect, it } from 'vitest'
import {
  avatarMark,
  avatarTone,
  compareGroupsByRecentActivity,
  formatSidebarTime,
  groupAvatarTone,
  groupKindLabel,
  localGroupDeviceName,
  resolveSidebarStatus,
  sessionAvatarText,
  avatarMarkLines,
  compareSessionsByRecentActivity,
  sessionActivityTime,
  sessionPrimaryText,
  sessionSecondaryText,
  sidebarStatusLabel,
  draftPreviewText,
  filterPrimaryText,
  filterSnippetText,
  sessionListRowId,
  applySessionListUserPreview,
  claimSessionListUserPreview,
} from './sidebarVisual'

describe('sidebarVisual', () => {
  it('分组按最近活跃时间倒序，时间相同按 key 稳定', () => {
    const older = { key: 'CLOUD:/b', sessions: [{ updatedAt: '2026-12-01T00:00:00' }] }
    const newer = { key: 'CLOUD:/a', sessions: [{ updatedAt: '2026-12-04T10:00:00' }] }
    const tied = { key: 'CLOUD:/c', sessions: [{ updatedAt: '2026-12-04T10:00:00' }] }
    expect(compareGroupsByRecentActivity(older, newer)).toBeGreaterThan(0)
    expect(compareGroupsByRecentActivity(newer, older)).toBeLessThan(0)
    expect(compareGroupsByRecentActivity(newer, tied)).toBeLessThan(0)
    expect(compareGroupsByRecentActivity(
      { key: 'A', sessions: [{ createdAt: '2026-12-04T10:00:00' }] },
      { key: 'B', sessions: [{ createdAt: '2026-12-01T00:00:00' }] },
    )).toBeLessThan(0)
  })

  it('共享工作区分组图标类型为 shared', () => {
    expect(groupKindLabel('shared')).toBe('共享工作区')
  })

  it('会话头像用标题关键词（2 字或 4 字），没有则取标题前两字', () => {
    expect(sessionAvatarText({ title: '排查登录超时', titleMark: '登录' })).toBe('登录')
    expect(sessionAvatarText({ title: '排查本地目录', titleMark: '本地目录' })).toBe('本地目录')
    expect(sessionAvatarText({ title: 'ZCode领鸡蛋专用' })).toBe('ZC')
    expect(sessionAvatarText({ title: '你好' })).toBe('你好')
    expect(sessionAvatarText({ title: '' })).toBe('?')
  })

  it('关键词长度不是 2 或 4 时回退标题前两字', () => {
    expect(sessionAvatarText({ title: '排查本地目录', titleMark: '本地目' })).toBe('排查')
    expect(sessionAvatarText({ title: '排查本地目录', titleMark: '本地目录啊' })).toBe('排查')
    expect(sessionAvatarText({ title: '排查本地目录', titleMark: '  ' })).toBe('排查')
  })

  it('avatarMarkLines 把 4 字关键词拆成两行，其他长度走单行', () => {
    expect(avatarMarkLines('本地目录')).toEqual(['本地', '目录'])
    expect(avatarMarkLines('ZYDH')).toEqual(['ZY', 'DH'])
    expect(avatarMarkLines('登录')).toBeNull()
    expect(avatarMarkLines('')).toBeNull()
  })

  it('头像字：中文首字、短拉丁前缀、长英文首字母', () => {
    expect(avatarMark('梁子')).toBe('梁')
    expect(avatarMark('ET快跑')).toBe('ET')
    expect(avatarMark('workspace')).toBe('W')
    expect(avatarMark('Mao')).toBe('M')
    expect(avatarMark('')).toBe('?')
  })

  it('同一名字的色调稳定', () => {
    expect(avatarTone('信号哨兵')).toBe(avatarTone('信号哨兵'))
  })

  it('本地分组可识别设备平台时采用平台色调，未知平台回落按 key 哈希的色调', () => {
    expect(groupAvatarTone('LOCAL:/Users/me/code', [{ platform: 'darwin' }])).toBe('violet')
    expect(groupAvatarTone('LOCAL:C:\\work', [{ platform: 'win32' }])).toBe('cyan')
    expect(groupAvatarTone('LOCAL:/home/me', [{ platform: 'linux' }])).toBe('orange')
    expect(groupAvatarTone('LOCAL:/Users/me/code', [{ platform: null }])).toBe(avatarTone('LOCAL:/Users/me/code'))
    expect(groupAvatarTone('LOCAL:/Users/me/code')).toBe(avatarTone('LOCAL:/Users/me/code'))
    expect(groupAvatarTone('CLOUD:/opt/1/projects/mao', [{ platform: 'darwin' }])).toBe(avatarTone('CLOUD:/opt/1/projects/mao'))
  })

  it('分组种类文案', () => {
    expect(groupKindLabel('cloud')).toBe('云端项目')
    expect(groupKindLabel('temp')).toBe('临时工作区')
    expect(groupKindLabel('folder')).toBe('本地目录')
    expect(groupKindLabel('signal')).toBe('信号哨兵')
    expect(groupKindLabel('fold')).toBe('折叠区')
    expect(groupKindLabel('archive')).toBe('已归档')
  })

  it('今天显示钟点，昨天和更早用相对日期', () => {
    const now = new Date(2026, 11, 4, 15, 48).getTime()
    expect(formatSidebarTime('2026-12-04T09:05:00', now)).toBe('09:05')
    expect(formatSidebarTime('2026-12-03T22:00:00', now)).toBe('昨天')
    expect(formatSidebarTime('2026-12-02T08:00:00', now)).toBe('前天')
    expect(formatSidebarTime('2026-11-16T08:00:00', now)).toBe('11/16')
  })

  it('主标题优先摘要，副标题始终用最近一条用户消息', () => {
    expect(sessionPrimaryText({ summary: '双层会话列表设计', title: '内部标题' })).toBe('双层会话列表设计')
    expect(sessionSecondaryText({ summary: '双层会话列表设计', title: '内部标题' })).toBe('内部标题')
    expect(sessionSecondaryText({ summary: '同一个', title: '同一个' })).toBe('')
    expect(sessionSecondaryText({
      title: '重新部署desktop',
      summary: '重新部署desktop',
      lastUserText: '把 desktop 重新部署一下',
    })).toBe('把 desktop 重新部署一下')
    // 标题模型超时走兜底时 title 可能就是首条消息，仍要显示副标题
    expect(sessionSecondaryText({ title: '你好', summary: '你好', lastUserText: '你好' })).toBe('你好')
    expect(sessionSecondaryText({ title: '提交推送', lastUserText: '提交推送' })).toBe('提交推送')
  })

  it('边路任务的列表副标题写回根主会话', () => {
    expect(sessionListRowId(20, (id) => (id === 20 ? '1' : null))).toBe('1')
    expect(sessionListRowId(10, () => null)).toBe('10')
    expect(sessionListRowId('tab-1', () => '1')).toBe('tab-1')
    const updates: Array<{ id: string; text: string }> = []
    const deps = {
      findSideTaskRootKey: (id: number) => (id === 20 ? '1' : null),
      updateSession: (id: string, patch: { lastUserText: string }) => updates.push({ id, text: patch.lastUserText }),
    }
    applySessionListUserPreview(20, '发布', false, deps)
    applySessionListUserPreview(20, '   ', false, deps)
    expect(updates).toEqual([{ id: '1', text: '发布' }])
  })

  it('两条边路同时写副标题时，先失败的那条不会盖掉后写入的', () => {
    let text: string | null = '旧'
    const deps = {
      findSideTaskRootKey: () => '1' as string | null,
      readPreview: () => text,
      updateSession: (_id: string, patch: { lastUserText: string | null }) => { text = patch.lastUserText },
    }
    const first = claimSessionListUserPreview(20, '先发', false, deps)
    const second = claimSessionListUserPreview(21, '后发', false, deps)
    expect(text).toBe('后发')
    first.rollback()
    expect(text).toBe('后发')
    second.rollback()
    expect(text).toBe('旧')
  })

  it('副标题已被别的写入换掉时，失败回滚不再改它', () => {
    let text: string | null = '旧'
    const deps = {
      findSideTaskRootKey: () => '1' as string | null,
      readPreview: () => text,
      updateSession: (_id: string, patch: { lastUserText: string | null }) => { text = patch.lastUserText },
    }
    const claim = claimSessionListUserPreview(20, '边路', false, deps)
    text = '主会话刚发的'
    claim.rollback()
    expect(text).toBe('主会话刚发的')
  })

  it('发送成功后，更早一次失败不会把副标题退回到成功之前', () => {
    let text: string | null = '旧'
    const deps = {
      findSideTaskRootKey: () => '1' as string | null,
      readPreview: () => text,
      updateSession: (_id: string, patch: { lastUserText: string | null }) => { text = patch.lastUserText },
    }
    const first = claimSessionListUserPreview(20, '先发', false, deps)
    const second = claimSessionListUserPreview(21, '后发', false, deps)
    second.commit()
    first.rollback()
    expect(text).toBe('后发')
  })

  it('草稿预览：正文压成一行并截断，只有附件/引用时给占位文案', () => {
    expect(draftPreviewText(null)).toBe('')
    expect(draftPreviewText({ text: '  还没\n发出去的  草稿 ' })).toBe('还没 发出去的 草稿')
    expect(draftPreviewText({ text: 'x'.repeat(80) })).toHaveLength(60)
    expect(draftPreviewText({ text: '', files: [{ previewUrl: 'blob:x' }] })).toBe('图片')
    expect(draftPreviewText({ text: '', files: [{ type: 'image/png' }] })).toBe('图片')
    expect(draftPreviewText({ text: '', files: [{ previewUrl: '' }] })).toBe('附件')
    expect(draftPreviewText({ text: '', files: [], quotes: [{ id: 'q1' }] })).toBe('引用回复')
    expect(draftPreviewText({ text: '正文', files: [{ previewUrl: '' }] })).toBe('正文')
  })

  it('列表时间取树活跃时间，没有则回落到 updatedAt', () => {
    expect(sessionActivityTime({
      updatedAt: '2026-12-03T18:00:00',
      treeLastActivityAt: '2026-12-04T11:01:36',
    })).toBe('2026-12-04T11:01:36')
    expect(sessionActivityTime({ updatedAt: '2026-12-03T18:00:00' })).toBe('2026-12-03T18:00:00')
  })

  it('会话按树活跃时间倒序，时间相同按 id 倒序', () => {
    const older = { id: '3', updatedAt: '2026-12-04T12:30:00', treeLastActivityAt: '2026-11-13T08:00:00' }
    const newer = { id: '1', updatedAt: '2026-11-01T00:00:00', treeLastActivityAt: '2026-12-04T12:30:00' }
    const tiedLow = { id: '2', treeLastActivityAt: '2026-12-04T12:30:00' }
    expect([older, tiedLow, newer].sort(compareSessionsByRecentActivity).map(item => item.id)).toEqual(['2', '1', '3'])
  })

  it('状态优先级：待审批压过执行中，执行中压过未读', () => {
    expect(resolveSidebarStatus({ phase: 'RUNNING', pendingApproval: true, running: true, unread: true })).toBe('waiting')
    expect(resolveSidebarStatus({ phase: 'RUNNING', pendingQuestion: true })).toBe('question')
    expect(resolveSidebarStatus({ phase: 'FAILED', running: true })).toBe('failed')
    expect(resolveSidebarStatus({ phase: 'COMPLETED', running: true })).toBe('running')
    expect(resolveSidebarStatus({ phase: 'COMPLETED', unread: true })).toBe('unread')
    expect(resolveSidebarStatus({ phase: 'COMPLETED' })).toBe('idle')
    expect(sidebarStatusLabel('running', 3)).toBe('3 执行中')
    expect(sidebarStatusLabel('waiting')).toBe('待审批')
  })
})
describe('第七轮审查：预览与头像截断不得切断代理对（160/2 与后端 USER_MESSAGE_PREVIEW_LIMIT 同口径）', () => {
  const bugIt = it
  const LONE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

  bugIt('lastUserPreviewText 160 码元切点落在 emoji 中间时不得留下孤立代理', async () => {
    const { lastUserPreviewText } = await import('./sidebarVisual')
    const content = 'x'.repeat(159) + '🎉' + 'y'.repeat(20)
    const out = lastUserPreviewText(content)
    expect(LONE.test(out)).toBe(false)
    expect(out.length).toBeLessThanOrEqual(160)
  })

  it('sessionAvatarText 标题首字为 emoji 时不切断代理对（compactMark 按码点展开后按码元 slice，恰好保留完整 emoji）', () => {
    const out = sessionAvatarText({ title: '🎉abc' })
    expect(LONE.test(out)).toBe(false)
    expect(out).toBe('🎉')
  })

  it('对照组：纯 ASCII 预览仍按 160 截断', async () => {
    const { lastUserPreviewText } = await import('./sidebarVisual')
    const out = lastUserPreviewText('x'.repeat(200))
    expect(out).toBe('x'.repeat(160))
  })
})

describe('列表过滤的行文本（技术方案 2026-12-20）', () => {
  it('filterPrimaryText：关键词只命中标题时把标题换到主文本位，命中摘要或都没命中时保持原主文本', () => {
    const session = { title: '登录排查', summary: '一句话总结' }
    expect(filterPrimaryText(session, '')).toBe('一句话总结')
    expect(filterPrimaryText(session, '登录')).toBe('登录排查')
    expect(filterPrimaryText(session, '总结')).toBe('一句话总结')
    expect(filterPrimaryText(session, '不存在')).toBe('一句话总结')
    // 忽略大小写
    expect(filterPrimaryText({ title: 'Fix Login', summary: 'summary' }, 'login')).toBe('Fix Login')
    // 摘要与标题都命中时优先摘要（与原主文本一致）
    expect(filterPrimaryText({ title: '登录甲', summary: '登录乙' }, '登录')).toBe('登录乙')
  })

  it('filterSnippetText：剥掉 IM 段落包装与发送人前缀，压成一行', () => {
    expect(filterSnippetText(null)).toBe('')
    expect(filterSnippetText('【用户消息】\n张三：登录一直\n失败')).toBe('登录一直 失败')
    expect(filterSnippetText('登录一直失败')).toBe('登录一直失败')
  })
})

describe('本地工作区分组设备名（名称后括号内容）', () => {
  it('非 LOCAL 分组与未绑定的旧 LOCAL 分组不显示设备名', () => {
    expect(localGroupDeviceName('CLOUD:/a', [{ targetDeviceId: 'd1', targetDeviceName: 'Mac' }])).toBeNull()
    expect(localGroupDeviceName('SHARED:1', [{ targetDeviceId: 'd1', targetDeviceName: 'Mac' }])).toBeNull()
    expect(localGroupDeviceName('LOCAL:/legacy', [{ targetDeviceId: 'd1', targetDeviceName: 'Mac' }])).toBeNull()
    expect(localGroupDeviceName('LOCAL:未设置', [])).toBeNull()
  })

  it('LOCAL_DEV 分组优先用设备清单里的最新名称，缺省回落会话绑定快照', () => {
    expect(localGroupDeviceName('LOCAL_DEV:d1:/home/a', [
      { targetDeviceId: 'd1', targetDeviceName: '旧名字' },
      { targetDeviceId: 'd2', targetDeviceName: '别的设备' },
    ], [{ deviceId: 'd1', deviceName: '书房 Mac' }])).toBe('书房 Mac')
    expect(localGroupDeviceName('LOCAL_DEV:d2:/home/a', [
      { targetDeviceId: 'd1', targetDeviceName: '旧名字' },
      { targetDeviceId: 'd2', targetDeviceName: 'Linux 机' },
    ], [])).toBe('Linux 机')
  })

  it('绑定设备但名称缺失兜底「本地设备」；同名路径不同设备各自成组', () => {
    expect(localGroupDeviceName('LOCAL_DEV:d9:/home/a', [{ targetDeviceId: 'd9', targetDeviceName: null }], [])).toBe('本地设备')
    expect(localGroupDeviceName('LOCAL_DEV:d1:/home/a', [])).toBe('本地设备')
    // key 中的设备 id 不同 → 不会落到同一设备名
    expect(localGroupDeviceName('LOCAL_DEV:d1:/home/a', [], [{ deviceId: 'd1', deviceName: 'ECS' }, { deviceId: 'd2', deviceName: '家里 Ubuntu' }])).toBe('ECS')
    expect(localGroupDeviceName('LOCAL_DEV:d2:/home/a', [], [{ deviceId: 'd1', deviceName: 'ECS' }, { deviceId: 'd2', deviceName: '家里 Ubuntu' }])).toBe('家里 Ubuntu')
  })
})
