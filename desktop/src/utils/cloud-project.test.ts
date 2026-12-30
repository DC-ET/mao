import { afterEach, describe, expect, it } from 'vitest'
import {
  channelGroupKey,
  channelWorkspaceLabel,
  cloudGroupKey,
  cloudProjectKeyFromOptionValue,
  storedCloudProjectKeyFromOptionValue,
  sharedWorkspaceIdFromOptionValue,
  cloudProjectKeyForNewTask,
  cloudProjectOptionLabel,
  cloudProjectOptionValue,
  cloudProjectSessionCount,
  cloudProjectSessionTotal,
  cloudWorkspaceIndicator,
  findCloudProjectOption,
  selectedCloudProjectOptionValue,
  formatCloudGroupLabel,
  gitSlugCollidesWithProject,
  groupIconKind,
  isFeishuChatWorkspace,
  isFeishuGroupKey,
  isGroupRenameable,
  isSignalGroupKey,
  sortCloudWorkspaceOptions,
  isWeixinGroupSession,
  localWorkspaceLabel,
  TEMP_WORKSPACE_GROUP_KEY,
  newTaskWorkspaceFromSession,
  newTaskWorkspacePrefill,
  normalizeGitCloneInput,
  PROJECT_SLUG_RULE_TEXT,
  PROJECT_SLUG_TOO_LONG_TEXT,
  resolveGroupLabel,
  resolveSessionTargetDeviceName,
  shortWorkspacePath,
  splitWorkspacePath,
  SIGNAL_GROUP_KEY,
  validateHttpsGitUrl,
  validateProjectSlug,
  workspaceTailLabel
} from './cloud-project'
import { channelWorkspaceDisplayName, resetChannelWorkspaceLabelsForTest, setChannelWorkspaceLabels } from './channel-labels'
import { rememberSharedWorkspaceName, resetSharedWorkspaceNames } from './sharedWorkspaceNames'

const cloud = (workspace: string, extra: Partial<{ projectKey: string; agentId: string; source: string }> = {}) => ({ executionMode: 'CLOUD' as const, workspace, ...extra })

describe('isFeishuChatWorkspace', () => {
  it('detects feishu-chat workspace paths', () => {
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/feishu-chat/1/oc_abc')).toBe(true)
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/2/projects/mao')).toBe(false)
    expect(isFeishuChatWorkspace(undefined)).toBe(false)
  })

  it('rejects projects whose slug happens to be feishu-chat and channel root/account dirs', () => {
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/7/projects/feishu-chat')).toBe(false)
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/7/projects/feishu-chat/sub')).toBe(false)
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/feishu-chat')).toBe(false)
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/feishu-chat/2')).toBe(false)
  })

  it('仅当通道段紧邻 projects 段时才排除（workspaceRoot 祖先含 projects 不能误伤）', () => {
    expect(isFeishuChatWorkspace('/opt/mao-data/workspace/7/projects/feishu-chat/2/oc_abc')).toBe(false)
    expect(isFeishuChatWorkspace('/srv/projects/mao-data/workspace/feishu-chat/2/oc_abc')).toBe(true)
  })
})

describe('cloudGroupKey', () => {
  it('groups feishu chat sessions by workspace', () => {
    expect(cloudGroupKey(cloud('/opt/mao-data/workspace/feishu-chat/1/oc_abc'))).toBe('FEISHU_GROUP:/opt/mao-data/workspace/feishu-chat/1/oc_abc')
  })

  it('groups Feishu private sessions by Agent', () => {
    expect(cloudGroupKey(cloud('/tmp', { projectKey: 'feishu-1-private-2', agentId: '7' }))).toBe('FEISHU_PRIVATE:7')
  })

  it('keeps regular temp sessions in the temp bucket', () => {
    expect(cloudGroupKey(cloud('/opt/mao-data/workspace/2/sessions/xx'))).toBe('CLOUD:临时工作区')
  })

  it('groups embed SDK sessions per agent regardless of workspace', () => {
    expect(cloudGroupKey(cloud('/opt/mao-data/workspace/7/42', { source: 'embed', agentId: '7' }))).toBe('EMBED:7')
    expect(cloudGroupKey(cloud('/opt/mao-data/workspace/1/projects/demo', { source: 'embed', agentId: '7' }))).toBe('EMBED:7')
    expect(cloudGroupKey(cloud('/opt/mao-data/workspace/7/42', { source: 'web' }))).toBe('CLOUD:临时工作区')
  })

  it('routes signal sessions to the SIGNAL group regardless of workspace/agent', () => {
    // 哨兵会话实际形态：CLOUD + workspace NULL（openRun 建会话不传 workspace）
    expect(cloudGroupKey(cloud('', { source: 'signal', agentId: '3' }))).toBe(SIGNAL_GROUP_KEY)
    expect(cloudGroupKey({ executionMode: 'CLOUD', workspace: undefined, source: 'signal' })).toBe(SIGNAL_GROUP_KEY)
    // 即使落在共享项目工作区，source 优先级最高（不隔离会混进置顶的「临时工作区」）
    expect(cloudGroupKey(cloud('/opt/mao-data/workspace/1/projects/demo', { source: 'signal' }))).toBe(SIGNAL_GROUP_KEY)
    // 一个用户的全部哨兵会话进同一组：不带 agentId
    expect(cloudGroupKey(cloud('', { source: 'signal', agentId: '9' }))).toBe(SIGNAL_GROUP_KEY)
    // web 来源不受影响
    expect(cloudGroupKey(cloud('', { source: 'web' }))).toBe('CLOUD:临时工作区')
    expect(isSignalGroupKey(SIGNAL_GROUP_KEY)).toBe(true)
    expect(isSignalGroupKey('EMBED:7')).toBe(false)
    expect(isSignalGroupKey('CLOUD:临时工作区')).toBe(false)
  })

  it('本地工作区按绑定设备拆组：不同设备同名路径不同 key，未绑定沿用 LOCAL:path', () => {
    const ws = '/home/ubuntu/default'
    const keyA = cloudGroupKey({ executionMode: 'LOCAL', workspace: ws, targetDeviceId: 'dev-a' })
    const keyB = cloudGroupKey({ executionMode: 'LOCAL', workspace: ws, targetDeviceId: 'dev-b' })
    expect(keyA).toBe(`LOCAL_DEV:dev-a:${ws}`)
    expect(keyB).toBe(`LOCAL_DEV:dev-b:${ws}`)
    expect(keyA).not.toBe(keyB)
    expect(cloudGroupKey({ executionMode: 'LOCAL', workspace: ws })).toBe(`LOCAL:${ws}`)
    expect(cloudGroupKey({ executionMode: 'LOCAL', workspace: ws, targetDeviceId: 'bad:id' })).toBe(`LOCAL:${ws}`)
    expect(cloudGroupKey({ executionMode: 'LOCAL', workspace: '', targetDeviceId: 'dev-a' })).toBe('LOCAL_DEV:dev-a:')
    // 分组标签与图标同样能解析新 key
    expect(resolveGroupLabel(`LOCAL_DEV:dev-a:${ws}`, {})).toBe('default')
    expect(resolveGroupLabel('LOCAL_DEV:dev-a:', {})).toBe('未设置')
    expect(formatCloudGroupLabel(`LOCAL_DEV:dev-a:${ws}`)).toBe('default')
    expect(groupIconKind(`LOCAL_DEV:dev-a:${ws}`, [{ platform: 'linux' }])).toBe('linux')
  })

  it('执行端设备显示名：设备清单最新名优先，快照兜底，均无则 null', () => {
    const devices = [{ deviceId: 'dev-a', deviceName: '阿里云ECS' }]
    expect(resolveSessionTargetDeviceName({ targetDeviceId: 'dev-a', targetDeviceName: '旧名字' }, devices)).toBe('阿里云ECS')
    // 设备清单还没加载 / 找不到该设备时回落快照
    expect(resolveSessionTargetDeviceName({ targetDeviceId: 'dev-a', targetDeviceName: '快照名' }, [])).toBe('快照名')
    // 未绑定设备只有快照时仍可用；两者皆空返回 null
    expect(resolveSessionTargetDeviceName({ targetDeviceId: null, targetDeviceName: '快照名' }, devices)).toBe('快照名')
    expect(resolveSessionTargetDeviceName({ targetDeviceId: 'dev-x', targetDeviceName: ' ' }, devices)).toBeNull()
    expect(resolveSessionTargetDeviceName(null, devices)).toBeNull()
  })
})

describe('channelGroupKey（通道工作区 → 任务面板分组 key）', () => {
  it('群聊按工作区路径分组', () => {
    expect(channelGroupKey('/data/workspace/feishu-chat/2/oc_abc', undefined, '7'))
      .toBe('FEISHU_GROUP:/data/workspace/feishu-chat/2/oc_abc')
    expect(channelGroupKey('/data/workspace/dingtalk-chat/3/cid_1', undefined, '7'))
      .toBe('DINGTALK_GROUP:/data/workspace/dingtalk-chat/3/cid_1')
  })

  it('私聊按 Agent 分组（workspace leaf 或 projectKey 均可识别）', () => {
    expect(channelGroupKey('/data/workspace/feishu-chat/2/private-7', undefined, '7')).toBe('FEISHU_PRIVATE:7')
    expect(channelGroupKey('/data/workspace/feishu-chat/2/private-7', 'feishu-2-private-7', '7')).toBe('FEISHU_PRIVATE:7')
    expect(channelGroupKey(undefined, 'dingtalk-3-private-7', '7')).toBe('DINGTALK_PRIVATE:7')
  })

  it('非通道工作区返回 null', () => {
    expect(channelGroupKey('/data/workspace/7/projects/demo', 'demo', '7')).toBeNull()
    expect(channelGroupKey(undefined, undefined, '7')).toBeNull()
  })

  it('projectKey 存在但不是私聊格式时按后端口径归群组', () => {
    // 后端 feishuGroupKey：先匹配 projectKey 私聊正则，不命中再看 workspace 是否含 /feishu-chat/
    expect(channelGroupKey('/data/workspace/feishu-chat/2/private-7', 'private-7', '7'))
      .toBe('FEISHU_GROUP:/data/workspace/feishu-chat/2/private-7')
  })

  it('非数字 leaf 不识别为私聊', () => {
    expect(channelGroupKey('/data/workspace/feishu-chat/2/private-foo', undefined, '7'))
      .toBe('FEISHU_GROUP:/data/workspace/feishu-chat/2/private-foo')
  })

  it('跨前缀私聊 leaf 与后端 chatType 判定一致', () => {
    expect(channelGroupKey('/data/workspace/dingtalk-chat/3/private-7', undefined, '7')).toBe('DINGTALK_PRIVATE:7')
    expect(channelGroupKey('/data/workspace/feishu-chat/2/p2p-7', undefined, '7')).toBe('FEISHU_PRIVATE:7')
  })
})

describe('formatCloudGroupLabel 私聊判定与分组 key 同口径', () => {
  it('只有数字后缀的 private/p2p leaf 才显示私聊', () => {
    expect(formatCloudGroupLabel('CLOUD:/data/workspace/feishu-chat/2/private-7')).toBe('飞书私聊')
    expect(formatCloudGroupLabel('CLOUD:/data/workspace/dingtalk-chat/3/p2p-7')).toBe('钉钉私聊')
    expect(formatCloudGroupLabel('CLOUD:/data/workspace/feishu-chat/2/private-foo')).toBe('飞书群2·private-fo')
    expect(formatCloudGroupLabel('CLOUD:/data/workspace/dingtalk-chat/3/p2p-abc')).toBe('钉钉群3·p2p-abc')
  })

  it('跨前缀私聊目录与后端 chatType 一致，仍显示私聊', () => {
    expect(formatCloudGroupLabel('CLOUD:/data/workspace/feishu-chat/2/p2p-7')).toBe('飞书私聊')
    expect(formatCloudGroupLabel('CLOUD:/data/workspace/dingtalk-chat/3/private-7')).toBe('钉钉私聊')
  })
})

describe('工作区下拉 option 工具', () => {
  it('optionLabel 通道别名优先，其次项目别名，最后原始 key', () => {
    const channel = { name: 'feishu-chat-2-oc_abc', path: '/data/workspace/feishu-chat/2/oc_abc', kind: 'channel' as const }
    expect(cloudProjectOptionLabel(channel, '7', { [`FEISHU_GROUP:${channel.path}`]: '飞书群2' })).toBe('飞书群2')
    expect(cloudProjectOptionLabel(channel, '7', {})).toBe('飞书群2·oc_abc')
    const project = { name: 'demo', path: '/data/workspace/7/projects/demo', kind: 'project' as const }
    expect(cloudProjectOptionLabel(project, '7', { [`CLOUD:${project.path}`]: '演示项目' })).toBe('演示项目')
    expect(cloudProjectOptionLabel(project, '7', {})).toBe('demo')
  })

  it('optionValue 带来源前缀，避免 project/channel 同名', () => {
    expect(cloudProjectOptionValue({ name: 'demo', kind: 'project' })).toBe('project:demo')
    expect(cloudProjectOptionValue({ name: 'demo', kind: 'channel' })).toBe('channel:demo')
    // 老数据没有 kind 时按 project 处理
    expect(cloudProjectOptionValue({ name: 'demo' })).toBe('project:demo')
  })

  it('keyFromOptionValue 还原真实 key，非 option 形态原样返回', () => {
    expect(cloudProjectKeyFromOptionValue('channel:feishu-chat-2-oc_abc')).toBe('feishu-chat-2-oc_abc')
    expect(cloudProjectKeyFromOptionValue('project:demo')).toBe('demo')
    expect(cloudProjectKeyFromOptionValue('demo')).toBe('demo')
    // 只识别 channel:/project: 前缀，其它含冒号的值原样保留
    expect(cloudProjectKeyFromOptionValue('http://example.com/a')).toBe('http://example.com/a')
  })

  it('同名 project/channel 按 workspace 路径精确选中与回显', () => {
    const project = { name: 'feishu-chat-2-oc_abc', path: '/data/workspace/7/projects/feishu-chat-2-oc_abc', kind: 'project' as const }
    const channel = { name: 'feishu-chat-2-oc_abc', path: '/data/workspace/feishu-chat/2/oc_abc', kind: 'channel' as const }
    const projects = [project, channel]
    expect(findCloudProjectOption(projects, channel.name, channel.path)).toBe(channel)
    expect(findCloudProjectOption(projects, project.name, project.path)).toBe(project)
    expect(selectedCloudProjectOptionValue(projects, channel.name, channel.path)).toBe('channel:feishu-chat-2-oc_abc')
    expect(selectedCloudProjectOptionValue(projects, project.name, project.path)).toBe('project:feishu-chat-2-oc_abc')
  })

  it('workspace 为空时同名条目按通道 key 形态优先通道', () => {
    const project = { name: 'feishu-chat-2-oc_abc', path: '/data/workspace/7/projects/feishu-chat-2-oc_abc', kind: 'project' as const }
    const channel = { name: 'feishu-chat-2-oc_abc', path: '/data/workspace/feishu-chat/2/oc_abc', kind: 'channel' as const }
    expect(findCloudProjectOption([project, channel], channel.name, '')).toBe(channel)
  })
})

describe('channelWorkspaceLabel（通道工作区展示名）', () => {
  const groupWs = '/data/workspace/feishu-chat/2/oc_abc'

  it('任务面板别名优先', () => {
    expect(channelWorkspaceLabel(groupWs, undefined, '7', { [`FEISHU_GROUP:${groupWs}`]: '飞书群2' })).toBe('飞书群2')
    expect(channelWorkspaceLabel(groupWs, undefined, '7', { [`FEISHU_GROUP:${groupWs}`]: '  ' }))
      .toBe('飞书群2·oc_abc')
  })

  it('无别名回落通道推导标签', () => {
    expect(channelWorkspaceLabel(groupWs, undefined, '7', {})).toBe('飞书群2·oc_abc')
    expect(channelWorkspaceLabel('/data/workspace/feishu-chat/2/private-7', undefined, '7', {})).toBe('飞书私聊')
    expect(channelWorkspaceLabel('/data/workspace/dingtalk-chat/3/p2p-7', undefined, '7', {})).toBe('钉钉私聊')
  })

  it('非通道工作区返回 null（调用方沿用原口径）', () => {
    expect(channelWorkspaceLabel('/data/workspace/7/projects/demo', 'demo', '7', {})).toBeNull()
  })
})

describe('workspaceTailLabel', () => {
  it('extracts last segment from POSIX paths', () => {
    expect(workspaceTailLabel('/Users/me/code/mao')).toBe('mao')
    expect(workspaceTailLabel('/opt/mao-data/workspace/')).toBe('workspace')
  })

  it('extracts last segment from Windows paths with backslashes', () => {
    expect(workspaceTailLabel('D:\\projects\\aiprojects')).toBe('aiprojects')
    expect(workspaceTailLabel('C:\\Users\\me\\code')).toBe('code')
  })
})

describe('localWorkspaceLabel（LOCAL 工作区展示名）', () => {
  const ws = 'D:\\Projects\\workspace'

  it('按当前选中设备命中任务面板分组别名', () => {
    expect(localWorkspaceLabel(ws, 'dev-win', { [`LOCAL_DEV:dev-win:${ws}`]: 'Mao' })).toBe('Mao')
  })

  it('设备未选中或别名挂在别的设备下时回退同路径扫描', () => {
    const aliases = { [`LOCAL_DEV:dev-win:${ws}`]: 'Mao' }
    expect(localWorkspaceLabel(ws, null, aliases)).toBe('Mao')
    expect(localWorkspaceLabel(ws, 'dev-other', aliases)).toBe('Mao')
    expect(localWorkspaceLabel(ws, undefined, { [`LOCAL:${ws}`]: 'Mao' })).toBe('Mao')
  })

  it('别名缺失或全为空白时回落路径末段，空路径返回空串', () => {
    expect(localWorkspaceLabel(ws, 'dev-win', {})).toBe('workspace')
    expect(localWorkspaceLabel(ws, 'dev-win', { [`LOCAL_DEV:dev-win:${ws}`]: '   ' })).toBe('workspace')
    expect(localWorkspaceLabel('', 'dev-win', {})).toBe('')
  })
})

describe('formatCloudGroupLabel', () => {
  it('labels private Feishu groups with Agent name', () => {
    expect(formatCloudGroupLabel('FEISHU_PRIVATE:7', { agentName: 'Coder', title: '飞书Bot会话' })).toBe('Coder')
  })

  it('labels Feishu groups with workspace path, not Agent prefix or topic session title', () => {
    expect(formatCloudGroupLabel('FEISHU_GROUP:/opt/mao-data/workspace/feishu-chat/1/oc_abc', { agentName: 'Coder', title: '告警群' }))
      .toBe('飞书群1·oc_abc')
  })

  it('labels embed groups with Agent name and honors aliases via resolveGroupLabel', () => {
    expect(formatCloudGroupLabel('EMBED:7', { agentName: 'Coder', title: 'x' })).toBe('Coder')
    expect(formatCloudGroupLabel('EMBED:7')).toBe('未知 Agent')
    expect(resolveGroupLabel('EMBED:7', {})).toBe('未知 Agent')
    expect(resolveGroupLabel('EMBED:7', { 'EMBED:7': '官网客服' })).toBe('官网客服')
  })

  it('labels the signal sentinel group with fixed text, ignoring agent name and aliases', () => {
    // 哨兵分组不带 agentId（一个用户的全部哨兵同组），不能复用 Agent 名当标签
    expect(formatCloudGroupLabel(SIGNAL_GROUP_KEY, { agentName: 'Coder', title: '汇率' })).toBe('信号哨兵')
    expect(formatCloudGroupLabel(SIGNAL_GROUP_KEY)).toBe('信号哨兵')
  })

  it('labels shared workspace groups from the workspace name, ignoring personal aliases', () => {
    expect(formatCloudGroupLabel('SHARED:12', { title: '协作区' })).toBe('共享工作区 12')
    expect(formatCloudGroupLabel('SHARED:12')).toBe('共享工作区 12')
    rememberSharedWorkspaceName(12, '协作区')
    expect(formatCloudGroupLabel('SHARED:12', { title: '会话标题' })).toBe('协作区')
    // 名称归工作区所有、成员共用一份：个人别名对共享工作区不生效，改名由管理员写工作区本身
    expect(resolveGroupLabel('SHARED:12', { 'SHARED:12': '我的别名' }, { title: '协作区' })).toBe('协作区')
    expect(cloudProjectOptionLabel({ name: '协作区', path: '/x', kind: 'shared', sharedWorkspaceId: 12 }, null, { 'SHARED:12': '我的别名' })).toBe('协作区')
    resetSharedWorkspaceNames()
  })

  it('keeps personal aliases for non-shared groups', () => {
    expect(resolveGroupLabel('CLOUD:/opt/mao-data/workspace/projects/alpha', { 'CLOUD:/opt/mao-data/workspace/projects/alpha': '我的项目' })).toBe('我的项目')
    expect(cloudProjectOptionLabel({ name: 'alpha', path: '/opt/mao-data/workspace/projects/alpha' }, null, { 'CLOUD:/opt/mao-data/workspace/projects/alpha': '我的项目' })).toBe('我的项目')
  })
})

describe('shared workspace grouping', () => {
  it('cloudGroupKey prefers sharedWorkspaceId over projects path', () => {
    expect(cloudGroupKey({
      executionMode: 'CLOUD',
      workspace: '/opt/mao-data/workspace/shared-workspaces/9',
      projectKey: 'shared-workspace-9',
      sharedWorkspaceId: 9,
    })).toBe('SHARED:9')
  })

  it('option value round-trips shared:{id}', () => {
    expect(cloudProjectOptionValue({ name: '协作区', kind: 'shared', sharedWorkspaceId: 9 })).toBe('shared:9')
    expect(cloudProjectKeyFromOptionValue('shared:9')).toBe('9')
  })
})

describe('groupIconKind', () => {
  it('detects Feishu group keys', () => {
    expect(isFeishuGroupKey('FEISHU_PRIVATE:7')).toBe(true)
    expect(isFeishuGroupKey('FEISHU_GROUP:/opt/mao-data/workspace/feishu-chat/1/oc_abc')).toBe(true)
    expect(isFeishuGroupKey('CLOUD:/tmp')).toBe(false)
  })

  it('detects Weixin sessions by projectKey', () => {
    expect(isWeixinGroupSession({ projectKey: 'weixin-bot' })).toBe(true)
    expect(isWeixinGroupSession({ projectKey: 'mao' })).toBe(false)
    expect(isWeixinGroupSession(undefined)).toBe(false)
  })

  it('prefers Feishu over cloud, Weixin over cloud, else cloud/folder', () => {
    expect(groupIconKind('FEISHU_GROUP:/ws/feishu-chat/1/oc_a')).toBe('feishu')
    expect(groupIconKind('CLOUD:/opt/1/projects/weixin-bot', [{ projectKey: 'weixin-bot' }])).toBe('weixin')
    expect(groupIconKind('CLOUD:/opt/1/projects/mao', [{ projectKey: 'mao' }])).toBe('cloud')
    expect(groupIconKind('EMBED:7')).toBe('embed')
    expect(groupIconKind(SIGNAL_GROUP_KEY)).toBe('signal')
    expect(groupIconKind('LOCAL:/Users/me/code')).toBe('folder')
    expect(groupIconKind('UNKNOWN_KEY')).toBe('folder')
  })

  // 临时工作区兜底分组必须有专用图标（沙漏），否则和普通云项目的云图标混在一起分不出。
  it('maps the temp workspace catch-all group to the temp icon kind', () => {
    expect(groupIconKind(TEMP_WORKSPACE_GROUP_KEY)).toBe('temp')
    // 共享云项目的 key 不会被误判成临时工作区
    expect(groupIconKind('CLOUD:/opt/1/projects/mao')).toBe('cloud')
    expect(groupIconKind('LOCAL:/Users/me/code')).toBe('folder')
  })

  // 钉钉分组（私聊 DINGTALK_PRIVATE:{agentId} / 群聊 DINGTALK_GROUP:{workspace}）必须映射到
  // 'dingtalk'，否则侧边栏回落成云图标，用户看不出这条分组来自钉钉通道。
  it('maps Dingtalk group keys to the dingtalk icon kind', () => {
    expect(groupIconKind('DINGTALK_PRIVATE:7')).toBe('dingtalk')
    expect(groupIconKind('DINGTALK_GROUP:/opt/mao-data/workspace/dingtalk-chat/1/p2p-2')).toBe('dingtalk')
    expect(groupIconKind('DINGTALK_GROUP:/opt/mao-data/workspace/dingtalk-chat/1/cid_abc')).toBe('dingtalk')
  })

  it('本地分组能识别设备平台时使用平台图标，识别不到仍用文件夹', () => {
    expect(groupIconKind('LOCAL:/Users/me/code', [{ platform: 'darwin' }])).toBe('macos')
    expect(groupIconKind('LOCAL:C:\\work', [{ platform: 'win32' }])).toBe('windows')
    expect(groupIconKind('LOCAL:/home/me', [{ platform: 'linux' }])).toBe('linux')
    expect(groupIconKind('LOCAL:/Users/me/code', [{}])).toBe('folder')
    expect(groupIconKind('LOCAL:/Users/me/code', [{ platform: 'freebsd' }])).toBe('folder')
    expect(groupIconKind('LOCAL:/Users/me/code', [{ platform: '' }, { platform: 'darwin' }])).toBe('macos')
    expect(groupIconKind('CLOUD:/opt/1/projects/mao', [{ platform: 'darwin' }])).toBe('cloud')
  })
})

describe('isGroupRenameable', () => {
  it('allows workspace-backed local and cloud groups', () => {
    expect(isGroupRenameable('LOCAL:/Users/me/code/mao')).toBe(true)
    expect(isGroupRenameable('LOCAL:D:\\projects\\aiprojects')).toBe(true)
    expect(isGroupRenameable('CLOUD:/opt/mao-data/workspace/2/projects/mao')).toBe(true)
  })

  it('allows system buckets and channel identity groups (方案 A 全部放开)', () => {
    expect(isGroupRenameable('LOCAL:未设置')).toBe(true)
    expect(isGroupRenameable('CLOUD:临时工作区')).toBe(true)
    expect(isGroupRenameable('FEISHU_PRIVATE:7')).toBe(true)
    expect(isGroupRenameable('FEISHU_GROUP:/ws/feishu-chat/1/oc_a')).toBe(true)
    expect(isGroupRenameable('DINGTALK_PRIVATE:7')).toBe(true)
    expect(isGroupRenameable('DINGTALK_GROUP:/ws/dingtalk-chat/1/p2p-x')).toBe(true)
    expect(isGroupRenameable(SIGNAL_GROUP_KEY)).toBe(true)
  })

  it('rejects only empty keys', () => {
    expect(isGroupRenameable('')).toBe(false)
    expect(isGroupRenameable('   ')).toBe(false)
  })
})

describe('resolveGroupLabel', () => {
  it('prefers alias over derived label for workspace groups', () => {
    expect(resolveGroupLabel('LOCAL:D:\\projects\\aiprojects', { 'LOCAL:D:\\projects\\aiprojects': 'AI 项目' }))
      .toBe('AI 项目')
    expect(resolveGroupLabel('CLOUD:/opt/1/projects/mao', { 'CLOUD:/opt/1/projects/mao': '主项目' }))
      .toBe('主项目')
  })

  it('falls back to derived label when no alias hits', () => {
    expect(resolveGroupLabel('LOCAL:D:\\projects\\aiprojects', {})).toBe('aiprojects')
    expect(resolveGroupLabel('LOCAL:D:\\projects\\aiprojects', { 'LOCAL:/other': 'x' })).toBe('aiprojects')
    expect(resolveGroupLabel('CLOUD:/opt/1/projects/mao', { 'CLOUD:/opt/1/projects/mao': '  ' })).toBe('mao')
  })

  it('prefers alias for system buckets and channel groups (方案 A)', () => {
    expect(resolveGroupLabel('CLOUD:临时工作区', { 'CLOUD:临时工作区': '别名' })).toBe('别名')
    expect(resolveGroupLabel('LOCAL:未设置', { 'LOCAL:未设置': '别名' })).toBe('别名')
    expect(
      resolveGroupLabel('FEISHU_PRIVATE:7', { 'FEISHU_PRIVATE:7': '别名' }, { agentName: 'Coder', title: 't' })
    ).toBe('别名')
    expect(
      resolveGroupLabel('FEISHU_GROUP:/ws/feishu-chat/1/oc_a', { 'FEISHU_GROUP:/ws/feishu-chat/1/oc_a': '告警群' }, { agentName: 'Coder', title: 't' })
    ).toBe('告警群')
    expect(
      resolveGroupLabel('DINGTALK_PRIVATE:7', { 'DINGTALK_PRIVATE:7': '报销助手' }, { agentName: 'Coder', title: 't' })
    ).toBe('报销助手')
    expect(resolveGroupLabel(SIGNAL_GROUP_KEY, { SIGNAL: '监控' })).toBe('监控')
  })

  it('falls back to the fixed signal label when no alias hits', () => {
    expect(resolveGroupLabel(SIGNAL_GROUP_KEY, {})).toBe('信号哨兵')
    expect(resolveGroupLabel(SIGNAL_GROUP_KEY, { [SIGNAL_GROUP_KEY]: '   ' })).toBe('信号哨兵')
  })

  it('falls back to derived label for channel groups without alias', () => {
    expect(
      resolveGroupLabel('FEISHU_PRIVATE:7', {}, { agentName: 'Coder', title: 't' })
    ).toBe('Coder')
    expect(
      resolveGroupLabel('CLOUD:临时工作区', { 'CLOUD:临时工作区': '  ' })
    ).toBe('临时工作区')
  })

  it('keeps feishu group path label as fallback (no Agent prefix)', () => {
    expect(
      resolveGroupLabel(
        'FEISHU_GROUP:/opt/mao-data/workspace/feishu-chat/1/oc_abc',
        {},
        { agentName: 'Coder', title: '话题标题' }
      )
    ).toBe('飞书群1·oc_abc')
  })
})

describe('cloudWorkspaceIndicator', () => {  it('shows stable workspace path label for feishu chat sessions', () => {
    expect(cloudWorkspaceIndicator('CLOUD', '/opt/mao-data/workspace/feishu-chat/1/oc_c8757d032af2', 'oc_c8757d032af2')).toBe('飞书群1·oc_c8757d0')
  })

  it('ignores session title for feishu group workspaces (topic multi-session)', () => {
    // 话题多会话：session.title 是话题标题，不能当工作区名。
    expect(cloudWorkspaceIndicator('CLOUD', '/opt/mao-data/workspace/feishu-chat/1/oc_c8757d032af2', 'oc_c8757d032af2')).toBe('飞书群1·oc_c8757d0')
  })

  it('labels feishu private workspaces without chat id noise', () => {
    expect(cloudWorkspaceIndicator('CLOUD', '/opt/mao-data/workspace/feishu-chat/1/private-3', 'feishu-1-private-3')).toBe('飞书私聊')
  })

  it('still shows temp workspace for unrelated workspaces', () => {
    expect(cloudWorkspaceIndicator('CLOUD', '/opt/mao-data/workspace/2/sessions/xx', undefined)).toBe('临时工作区')
  })
})

describe('newTaskWorkspacePrefill（新建态工作区预填口径）', () => {
  it('LOCAL 沿用所选目录（有无复用标记都预填）', () => {
    expect(newTaskWorkspacePrefill('LOCAL', { workspace: '/Users/x/p' })).toBe('/Users/x/p')
    expect(newTaskWorkspacePrefill('LOCAL', { workspace: '/Users/x/p', reuseWorkspace: true })).toBe('/Users/x/p')
  })

  it('CLOUD 仅显式复用（reuseWorkspace）时预填绝对路径', () => {
    expect(newTaskWorkspacePrefill('CLOUD', { workspace: '/root/7/123', reuseWorkspace: true })).toBe('/root/7/123')
  })

  it('CLOUD 无复用标记不预填：上次查看的会话 / 分组新建 / 路由直开都走自动建目录', () => {
    // 回归：lastViewedSession 回退会带上次 CLOUD 会话的 workspace，不得复用成新任务工作区
    expect(newTaskWorkspacePrefill('CLOUD', { workspace: '/root/7/5' })).toBe('')
    expect(newTaskWorkspacePrefill('CLOUD', { workspace: '/root/7/5', reuseWorkspace: false })).toBe('')
  })

  it('无 workspace 一律空串', () => {
    expect(newTaskWorkspacePrefill('LOCAL', {})).toBe('')
    expect(newTaskWorkspacePrefill('CLOUD', { reuseWorkspace: true })).toBe('')
    expect(newTaskWorkspacePrefill('CLOUD', null)).toBe('')
  })
})

describe('cloudProjectKeyForNewTask（新建态项目沿用口径）', () => {
  it('共享云项目（projects/ 下）带回 projectKey', () => {
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '12', workspace: '/opt/mao-data/workspace/2/projects/mao', projectKey: 'mao'
    })).toBe('mao')
  })

  it('飞书群聊会话不带回通道 key：否则新会话按 existing 解析 projects/feishu-chat-* 报「工作区不存在」', () => {
    // 回归：飞书群会话点「新会话」后首发消息报错，projectKey 是通道工作区标识而非项目 slug
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '88', workspace: '/opt/mao-data/workspace/feishu-chat/2/oc_4fc3cb715272aae592213f167743846d',
      projectKey: 'feishu-chat-2-0c_4fc3cb715272aae592213f167743846d'
    })).toBeUndefined()
  })

  it('飞书私聊 / 钉钉 / 微信通道会话同样不带回', () => {
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '9', workspace: '/opt/mao-data/workspace/feishu-chat/1/private-3', projectKey: 'feishu-1-private-3'
    })).toBeUndefined()
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '9', workspace: '/opt/mao-data/workspace/dingtalk-chat/1/cid_abc', projectKey: 'dingtalk-chat-1-cid_abc'
    })).toBeUndefined()
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '9', workspace: '/opt/mao-data/workspace/weixin/1', projectKey: 'weixin-bot'
    })).toBeUndefined()
  })

  it('独立临时会话（projectKey = 会话 id）不带回', () => {
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '77', workspace: '/opt/mao-data/workspace/2/77', projectKey: '77'
    })).toBeUndefined()
  })

  it('CLOUD 显式工作区（非 projects/，如总览复用的临时目录）不带回', () => {
    expect(cloudProjectKeyForNewTask({
      executionMode: 'CLOUD', id: '5', workspace: '/opt/mao-data/workspace/2/5', projectKey: '5'
    })).toBeUndefined()
  })

  it('LOCAL 会话与无 projectKey 一律不带回', () => {
    expect(cloudProjectKeyForNewTask({ executionMode: 'LOCAL', id: '3', workspace: '/Users/x/p', projectKey: 'x' })).toBeUndefined()
    expect(cloudProjectKeyForNewTask({ executionMode: 'CLOUD', id: '3', workspace: '/opt/mao-data/workspace/2/3' })).toBeUndefined()
  })
})

describe('newTaskWorkspaceFromSession（新建态工作区沿用）', () => {
  it('LOCAL 沿用所选目录', () => {
    expect(newTaskWorkspaceFromSession({ executionMode: 'LOCAL', workspace: '/Users/x/p' })).toBe('/Users/x/p')
    expect(newTaskWorkspaceFromSession({ executionMode: 'LOCAL' })).toBe('')
  })

  it('飞书群聊工作区沿用：新会话继续落在该群共享目录', () => {
    // 回归：通道会话只有靠显式 workspace 预填才能沿用（projectKey 是通道标识，不是项目 slug）
    expect(newTaskWorkspaceFromSession({
      executionMode: 'CLOUD', workspace: '/opt/mao-data/workspace/feishu-chat/2/oc_4fc3cb715272aae592213f167743846d'
    })).toBe('/opt/mao-data/workspace/feishu-chat/2/oc_4fc3cb715272aae592213f167743846d')
  })

  it('飞书私聊 / 钉钉通道工作区同样沿用', () => {
    expect(newTaskWorkspaceFromSession({ executionMode: 'CLOUD', workspace: '/opt/mao-data/workspace/feishu-chat/1/private-3' }))
      .toBe('/opt/mao-data/workspace/feishu-chat/1/private-3')
    expect(newTaskWorkspaceFromSession({ executionMode: 'CLOUD', workspace: '/opt/mao-data/workspace/dingtalk-chat/1/cid_abc' }))
      .toBe('/opt/mao-data/workspace/dingtalk-chat/1/cid_abc')
  })

  it('共享云项目与临时工作区都不预填：项目走 cloudProjectKey，临时的由后端自动建目录', () => {
    expect(newTaskWorkspaceFromSession({ executionMode: 'CLOUD', workspace: '/opt/mao-data/workspace/2/projects/mao' })).toBe('')
    expect(newTaskWorkspaceFromSession({ executionMode: 'CLOUD', workspace: '/opt/mao-data/workspace/2/77' })).toBe('')
    expect(newTaskWorkspaceFromSession({ executionMode: 'CLOUD' })).toBe('')
  })
})

describe('normalizeGitCloneInput', () => {
  it('把 scp 形式的 SSH 地址改写成 HTTPS', () => {
    expect(normalizeGitCloneInput('git@gitee.com:yangjiayi/agent-workbench-mimo.git')).toEqual({
      url: 'https://gitee.com/yangjiayi/agent-workbench-mimo.git',
      convertedFromSsh: true,
    })
  })

  it('去掉 git clone 前缀、引号和空白后再转换', () => {
    expect(normalizeGitCloneInput("  git clone 'git@github.com:org/repo.git'  ")).toEqual({
      url: 'https://github.com/org/repo.git',
      convertedFromSsh: true,
    })
    expect(normalizeGitCloneInput('git clone --depth 1 git@github.com:org/repo.git').url)
      .toBe('https://github.com/org/repo.git')
  })

  it('ssh:// 默认端口与 22 端口改写成 HTTPS，用户名不带进地址', () => {
    expect(normalizeGitCloneInput('ssh://git@gitee.com/yangjiayi/repo.git')).toEqual({
      url: 'https://gitee.com/yangjiayi/repo.git',
      convertedFromSsh: true,
    })
    expect(normalizeGitCloneInput('ssh://git@gitee.com:22/yangjiayi/repo.git').url)
      .toBe('https://gitee.com/yangjiayi/repo.git')
  })

  it('没有分组也没有 .git 的短路径，逐字输入不改写，整段粘贴才改写', () => {
    expect(normalizeGitCloneInput('git@gitee.com:repo')).toEqual({
      url: 'git@gitee.com:repo',
      convertedFromSsh: false,
    })
    expect(normalizeGitCloneInput('git@gitee.com:repo', { acceptShortPath: true })).toEqual({
      url: 'https://gitee.com/repo',
      convertedFromSsh: true,
    })
  })

  it('非 22 端口、SSH 别名和带口令的地址保持原样', () => {
    expect(normalizeGitCloneInput('ssh://git@git.example.com:2222/org/repo.git')).toEqual({
      url: 'ssh://git@git.example.com:2222/org/repo.git',
      convertedFromSsh: false,
    })
    expect(normalizeGitCloneInput('git@myserver:org/repo.git').convertedFromSsh).toBe(false)
    expect(normalizeGitCloneInput('ssh://git:token@github.com/org/repo.git').convertedFromSsh).toBe(false)
  })

  it('HTTPS 只做清理，不标记成从 SSH 转来', () => {
    expect(normalizeGitCloneInput(' git clone https://github.com/org/repo.git ')).toEqual({
      url: 'https://github.com/org/repo.git',
      convertedFromSsh: false,
    })
  })

  it('还没写完的 SSH 地址不改写', () => {
    expect(normalizeGitCloneInput('git@')).toEqual({ url: 'git@', convertedFromSsh: false })
    expect(normalizeGitCloneInput('git@gitee.com:')).toEqual({ url: 'git@gitee.com:', convertedFromSsh: false })
  })
})

describe('validateHttpsGitUrl', () => {
  it('SSH 与自定义端口给出可操作的原因', () => {
    expect(validateHttpsGitUrl('git@gitee.com:org/repo.git')).toContain('不支持 SSH')
    expect(validateHttpsGitUrl('ssh://git@git.example.com:2222/org/repo.git')).toContain('非默认端口')
    expect(validateHttpsGitUrl('http://github.com/org/repo.git')).toContain('HTTP')
    expect(validateHttpsGitUrl('https://github.com/org/repo.git')).toBeNull()
  })

  it('带账号/Token 的 HTTPS 拒绝（与后端 git-url-parser 同文案，门禁前置，审查 P2-9）', () => {
    const msg = '仓库地址不能携带账号或 Token，请在「设置 → Git 凭证」配置对应域名的 Access Token 后重试'
    expect(validateHttpsGitUrl('https://user@github.com/org/repo.git')).toBe(msg)
    expect(validateHttpsGitUrl('https://token:x@github.com/org/repo.git')).toBe(msg)
    expect(validateHttpsGitUrl('https://github.com/org/repo.git')).toBeNull()
  })
})

// 与后端 cloud-workspace-resolver.ts 的规则与 BusinessException 文案逐字对齐（2026-12-09 Unicode 宽口径），
// 改这里之前先确认后端是否同步——前端放过、后端拒绝 = 填完一整条消息才报错。
// 样例组与后端 spec（file-change-diff-util.spec.ts CloudWorkspaceResolver describe）同源：一侧加样例另一侧同步。
describe('validateProjectSlug（与后端 cloud-workspace-resolver 同源）', () => {
  it('合法 slug 放行：字母/数字/下划线/连字符，1-64 位，字母或数字开头', () => {
    expect(validateProjectSlug('mao')).toBeNull()
    expect(validateProjectSlug('my-app_2')).toBeNull()
    expect(validateProjectSlug('A')).toBeNull()
    expect(validateProjectSlug('a'.repeat(64))).toBeNull()
    expect(validateProjectSlug('  mao  ')).toBeNull()
  })

  it('中文等 Unicode 放行（宽口径 D2，样例同后端）', () => {
    expect(validateProjectSlug('我的项目')).toBeNull()
    expect(validateProjectSlug('项目-2026')).toBeNull()
    expect(validateProjectSlug('项目_01')).toBeNull()
    expect(validateProjectSlug('日本語プロジェクト')).toBeNull()
    expect(validateProjectSlug('한국어')).toBeNull()
    expect(validateProjectSlug('Ünïcödé')).toBeNull()
    expect(validateProjectSlug('Ａb1')).toBeNull()
    // 字节边界（D3）：32 个 4 字节 CJK 扩展区汉字 = 128 字节恰在限内；纯中文 42 字 = 126 字节
    expect(validateProjectSlug('𠮷'.repeat(32))).toBeNull()
    expect(validateProjectSlug('汉'.repeat(42))).toBeNull()
  })

  it('NFC 归一化（D4）：组合序列与预组合字符同一结果', () => {
    expect(validateProjectSlug('cafe\u0301')).toBeNull()
    expect(validateProjectSlug('café')).toBeNull()
  })

  it('空与非空空白拒绝（文案同后端）', () => {
    expect(validateProjectSlug('')).toBe('工作区名称不能为空')
    expect(validateProjectSlug('   ')).toBe('工作区名称不能为空')
    expect(validateProjectSlug(null)).toBe('工作区名称不能为空')
    expect(validateProjectSlug(undefined)).toBe('工作区名称不能为空')
  })

  it('`.` / `..` 拒绝', () => {
    expect(validateProjectSlug('.')).toBe('工作区名称非法')
    expect(validateProjectSlug('..')).toBe('工作区名称非法')
  })

  it('字符集/开头/码点长度拒绝（文案内联字面量，防与后端单向漂移）', () => {
    // 逐字字面量而非 import 常量：后端文案单独改动时这里必须同步失败（双向锁定）
    const patternMsg = '工作区名称仅允许中文、字母、数字、下划线和连字符，长度 1-64 个字符（按 Unicode 码点计），必须以中文、字母或数字开头'
    expect(validateProjectSlug('-lead')).toBe(patternMsg)
    expect(validateProjectSlug('_lead')).toBe(patternMsg)
    expect(validateProjectSlug('a b')).toBe(patternMsg)
    expect(validateProjectSlug('mao.app')).toBe(patternMsg)
    expect(validateProjectSlug('a'.repeat(65))).toBe(patternMsg)
    expect(validateProjectSlug('项目/名')).toBe(patternMsg)
    expect(validateProjectSlug('a\\b')).toBe(patternMsg)
    expect(validateProjectSlug('项目.')).toBe(patternMsg)
    expect(validateProjectSlug('项 目')).toBe(patternMsg)
    expect(validateProjectSlug('项\u200B目')).toBe(patternMsg)
    expect(validateProjectSlug('项\u202E名')).toBe(patternMsg)
    expect(validateProjectSlug('项\uFEFF目')).toBe(patternMsg)
    expect(validateProjectSlug('项目🎉')).toBe(patternMsg)
    expect(validateProjectSlug('项目．')).toBe(patternMsg)
    expect(validateProjectSlug('项目＿')).toBe(patternMsg)
    expect(validateProjectSlug('')).not.toBe(patternMsg)
    expect(PROJECT_SLUG_RULE_TEXT).toBe(patternMsg)
  })

  it('字节超限独立文案（D13/D3，内联字面量，样例同后端）', () => {
    const tooLongMsg = '工作区名称过长：UTF-8 编码不超过 128 字节，请缩短名称'
    expect(validateProjectSlug('𠮷'.repeat(33))).toBe(tooLongMsg)
    expect(validateProjectSlug('汉'.repeat(43))).toBe(tooLongMsg)
    expect(PROJECT_SLUG_TOO_LONG_TEXT).toBe(tooLongMsg)
  })

  it('保留字 projects/sessions（大小写不敏感，文案同后端）', () => {
    expect(validateProjectSlug('projects')).toBe('工作区名称不能使用保留字: projects')
    expect(validateProjectSlug('Sessions')).toBe('工作区名称不能使用保留字: Sessions')
  })
})

describe('gitSlugCollidesWithProject（Git 重名判定，不自动降级的前提）', () => {
  const projects = [{ name: 'mao' }, { name: 'docs-site' }]

  it('slug 与已有项目同名命中', () => {
    expect(gitSlugCollidesWithProject('https://github.com/DC-ET/mao.git', projects)).toBe(true)
    expect(gitSlugCollidesWithProject('https://github.com/DC-ET/docs-site', projects)).toBe(true)
  })

  it('percent-encoded 中文仓库名解码后与已有项目比对（与后端 D12 同口径）', () => {
    const cn = [{ name: '中文' }]
    // 输入原始中文与 percent-encoded 两种形态（WHATWG pathname 都会转成 %E4%B8%AD…）
    expect(gitSlugCollidesWithProject('https://git.example.com/a/中文.git', cn)).toBe(true)
    expect(gitSlugCollidesWithProject('https://git.example.com/a/%E4%B8%AD%E6%96%87.git', cn)).toBe(true)
    expect(gitSlugCollidesWithProject('https://git.example.com/a/%E4%B8%AD%E6%96%87.git', projects)).toBe(false)
  })

  it('不同名 / 无法解析 slug / 空列表不命中', () => {
    expect(gitSlugCollidesWithProject('https://github.com/DC-ET/other.git', projects)).toBe(false)
    expect(gitSlugCollidesWithProject('https://github.com/DC-ET/mao.git', [])).toBe(false)
    expect(gitSlugCollidesWithProject('git@github.com:DC-ET/mao.git', projects)).toBe(false)
    expect(gitSlugCollidesWithProject('', projects)).toBe(false)
  })
})

describe('cloudProjectSessionCount（列表只展示会话数，不展示大小/Git 标记）', () => {
  it('富化字段缺省显示「—」', () => {
    expect(cloudProjectSessionCount({ activeSessions: undefined, archivedSessions: undefined, totalSessions: undefined })).toBe('—')
    expect(cloudProjectSessionCount({ activeSessions: null, archivedSessions: null, totalSessions: null })).toBe('—')
  })

  it('有会话数时显示「N 会话」（totalSessions=全部会话口径，2026-12-06）', () => {
    expect(cloudProjectSessionCount({ activeSessions: 0, archivedSessions: 0, totalSessions: 7 })).toBe('7 会话')
    expect(cloudProjectSessionCount({ activeSessions: 3, archivedSessions: 0, totalSessions: undefined })).toBe('3 会话')
    expect(cloudProjectSessionCount({ activeSessions: 0, archivedSessions: 0, totalSessions: 0 })).toBe('0 会话')
  })

  it('旧后端无 totalSessions 时以 active+archived 近似（空闲会话仍缺，可接受的降级）', () => {
    expect(cloudProjectSessionCount({ activeSessions: 1, archivedSessions: 4, totalSessions: undefined })).toBe('5 会话')
    expect(cloudProjectSessionCount({ activeSessions: null, archivedSessions: 2, totalSessions: undefined })).toBe('2 会话')
  })
})

describe('cloudProjectSessionTotal（数值口径，排序用）', () => {
  it('totalSessions 优先，旧后端 active+archived 近似，未富化 null', () => {
    expect(cloudProjectSessionTotal({ activeSessions: 1, archivedSessions: 0, totalSessions: 9 })).toBe(9)
    expect(cloudProjectSessionTotal({ activeSessions: 1, archivedSessions: 4, totalSessions: undefined })).toBe(5)
    expect(cloudProjectSessionTotal({ activeSessions: undefined, archivedSessions: undefined, totalSessions: undefined })).toBeNull()
    expect(cloudProjectSessionTotal({ activeSessions: null, archivedSessions: null, totalSessions: null })).toBeNull()
  })
})

describe('sharedWorkspaceIdFromOptionValue', () => {
  it('只认 shared: 前缀，纯数字项目名仍是个人工作区', () => {
    expect(sharedWorkspaceIdFromOptionValue('shared:12')).toBe(12)
    expect(sharedWorkspaceIdFromOptionValue('12')).toBeNull()
    expect(sharedWorkspaceIdFromOptionValue('project:12')).toBeNull()
    expect(sharedWorkspaceIdFromOptionValue('shared:0')).toBeNull()
    expect(sharedWorkspaceIdFromOptionValue('shared:abc')).toBeNull()
  })
})

describe('storedCloudProjectKeyFromOptionValue', () => {
  it('共享工作区保留 shared:{id}，项目和通道仍去掉来源前缀', () => {
    expect(storedCloudProjectKeyFromOptionValue('shared:1')).toBe('shared:1')
    expect(storedCloudProjectKeyFromOptionValue('project:demo')).toBe('demo')
    expect(storedCloudProjectKeyFromOptionValue('channel:feishu-chat-2-oc_abc')).toBe('feishu-chat-2-oc_abc')
    expect(storedCloudProjectKeyFromOptionValue('demo')).toBe('demo')
  })

  it('保留前缀后能按共享 id 选中条目，芯片也不回落成数字', () => {
    const shared = { name: 'ET共享', path: '/ws/shared-workspaces/1', kind: 'shared' as const, sharedWorkspaceId: 1 }
    const stored = storedCloudProjectKeyFromOptionValue(cloudProjectOptionValue(shared))
    expect(findCloudProjectOption([shared], stored)).toBe(shared)
    rememberSharedWorkspaceName(1, 'ET共享')
    expect(cloudWorkspaceIndicator('CLOUD', undefined, undefined, { draftProjectKey: stored })).toBe('ET共享')
    resetSharedWorkspaceNames()
    expect(findCloudProjectOption([shared], '1')).toBeUndefined()
    expect(cloudWorkspaceIndicator('CLOUD', undefined, undefined, { draftProjectKey: '1' })).toBe('1')
  })
})

describe('sortCloudWorkspaceOptions（选择器列表最近使用时间倒序，2026-12-25）', () => {
  const p = (name: string, lastUsedAt?: string | null) => ({ name, path: `/w/${name}`, lastUsedAt })

  it('最近使用时间倒序；从未使用（空值）垫底；同时间按名称升序', () => {
    const list = [
      p('demo-proj', '2026-12-20 09:00:00'),
      p('mao', '2026-12-24 18:30:00'),
      p('my-app', undefined), // 未富化 / 从未使用
      p('docs-site', '2026-12-20 09:00:00'),
      p('bookly', '2026-12-25 08:00:00'),
      p('legacy', null),
    ]
    expect(sortCloudWorkspaceOptions(list as never[]).map(x => x.name)).toEqual([
      'bookly', 'mao', 'demo-proj', 'docs-site', 'legacy', 'my-app',
    ])
  })

  it('兼容 ISO 时间且不改入参数组', () => {
    const list = [
      p('a', '2026-12-20T10:00:00'),
      p('b', '2026-12-21 10:00:00'),
    ]
    const sorted = sortCloudWorkspaceOptions(list as never[])
    expect(sorted.map(x => x.name)).toEqual(['b', 'a'])
    expect(list.map(x => x.name)).toEqual(['a', 'b'])
  })
})

describe('shortWorkspacePath（摘要块第二行的路径尾段）', () => {
  it('多于两段只保留最后两级', () => {
    expect(shortWorkspacePath('/opt/mao-data/workspace/1/projects/mao')).toBe('…/projects/mao')
  })

  it('短路径原样展示，Windows 盘符路径同样只留后两级', () => {
    expect(shortWorkspacePath('/tmp/ws')).toBe('/tmp/ws')
    expect(shortWorkspacePath('D:\\work\\demo')).toBe('…/work/demo')
  })
})

describe('splitWorkspacePath（列表路径副标题的中部省略拆分）', () => {
  it('拆出前缀与带分隔符的末段，保留原分隔符', () => {
    expect(splitWorkspacePath('/Users/me/AiProjects/mao')).toEqual({
      prefix: '/Users/me/AiProjects',
      tail: '/mao',
    })
    expect(splitWorkspacePath('D:\\work\\proj')).toEqual({
      prefix: 'D:\\work',
      tail: '\\proj',
    })
  })

  it('去掉末尾多余分隔符，单段路径 / 根路径 / 空值不丢内容', () => {
    expect(splitWorkspacePath('/Users/me/workspace/')).toEqual({
      prefix: '/Users/me',
      tail: '/workspace',
    })
    expect(splitWorkspacePath('workspace')).toEqual({ prefix: '', tail: 'workspace' })
    expect(splitWorkspacePath('/')).toEqual({ prefix: '', tail: '/' })
    expect(splitWorkspacePath('')).toEqual({ prefix: '', tail: '' })
  })
})

describe('通道工作区接口名称（飞书机器人名 / 群名称）', () => {
  const groupWs = '/data/workspace/feishu-chat/2/oc_abc'
  const privateWs = '/data/workspace/feishu-chat/2/private-7'

  afterEach(() => {
    resetChannelWorkspaceLabelsForTest()
  })

  it('群聊：名称表优先于路径推导名，且不带 Agent 前缀', () => {
    setChannelWorkspaceLabels([{ path: groupWs, name: 'VTN研发群' }])
    expect(formatCloudGroupLabel(`FEISHU_GROUP:${groupWs}`, { agentName: 'Coder', title: '' })).toBe('VTN研发群')
    expect(formatCloudGroupLabel(`CLOUD:${groupWs}`)).toBe('VTN研发群')
    expect(channelWorkspaceLabel(groupWs, undefined, '7', {})).toBe('VTN研发群')
    expect(resolveGroupLabel(`FEISHU_GROUP:${groupWs}`, {}, { agentName: 'Coder', title: '' })).toBe('VTN研发群')
  })

  it('私聊：展示机器人名称，未命中回退 Agent 名（分组）/「飞书私聊」（芯片）', () => {
    setChannelWorkspaceLabels([{ path: privateWs, name: '梁子' }])
    expect(formatCloudGroupLabel('FEISHU_PRIVATE:7', { agentName: 'Coder', title: '', workspace: privateWs })).toBe('梁子')
    expect(channelWorkspaceLabel(privateWs, 'feishu-2-private-7', '7', {})).toBe('梁子')
    // 未命中：分组 label 保持 Agent 名兜底，工作区芯片回落「飞书私聊」。
    expect(formatCloudGroupLabel('FEISHU_PRIVATE:7', { agentName: 'Coder', title: '', workspace: '/data/workspace/feishu-chat/2/private-8' })).toBe('Coder')
    expect(channelWorkspaceLabel('/data/workspace/feishu-chat/2/private-8', 'feishu-2-private-8', '7', {})).toBe('飞书私聊')
  })

  it('用户重命名别名优先级最高（高于接口名称）', () => {
    setChannelWorkspaceLabels([{ path: groupWs, name: 'VTN研发群' }])
    expect(channelWorkspaceLabel(groupWs, undefined, '7', { [`FEISHU_GROUP:${groupWs}`]: '我的群' })).toBe('我的群')
    expect(resolveGroupLabel(`FEISHU_GROUP:${groupWs}`, { [`FEISHU_GROUP:${groupWs}`]: '我的群' }, { agentName: 'Coder', title: '' })).toBe('我的群')
  })

  it('空名称与重复路径按覆盖语义处理，路径分隔符做归一化', () => {
    setChannelWorkspaceLabels([
      { path: groupWs + '/', name: '第一版' },
      { path: groupWs, name: '最终版' },
      { path: privateWs, name: '  ' },
    ])
    expect(channelWorkspaceDisplayName(groupWs)).toBe('最终版')
    // 空名称条目不进入名称表
    expect(channelWorkspaceDisplayName(privateWs)).toBeNull()
  })
})
