/**
 * 集成配置各组的字段文案。表单（IntegrationConfigPanel）与系统设置搜索共用，
 * 避免搜索索引和页面上的标签各写一份。
 */
import type { StorageMode } from '@mao/contracts'

export interface IntegrationFieldSpec {
  key: string
  label: string
  type?: 'switch' | 'select' | 'number' | 'text'
  secret?: boolean
  placeholder?: string
  hint?: string
  min?: number
  max?: number
  options?: Array<{ label: string; value: string }>
  pattern?: RegExp
  patternMessage?: string
}

export interface IntegrationGroupSpec {
  name: string
  title: string
  keys: string[]
  fields: IntegrationFieldSpec[]
}

/** 存储模式下拉文案：Record 吃编译期穷尽，StorageMode（contracts）加值漏改此处即 tsc 报错。 */
const STORAGE_MODE_LABELS: Record<StorageMode, string> = {
  local: '本地存储',
  oss: '阿里云 OSS 直传',
  cos: '腾讯云 COS 直传',
  obs: '华为云 OBS 直传',
}

export const STORAGE_MODE_OPTIONS = (Object.keys(STORAGE_MODE_LABELS) as StorageMode[])
  .map((value) => ({ label: STORAGE_MODE_LABELS[value], value }))

/** 回放归档只支持对象存储，不提供 local。 */
export const ARCHIVE_STORAGE_OPTIONS = STORAGE_MODE_OPTIONS.filter(({ value }) => value !== 'local')

export const INTEGRATION_GROUP_CATALOG: IntegrationGroupSpec[] = [
  {
    name: 'password',
    title: '账号密码登录',
    keys: ['auth.password.enabled'],
    fields: [
      {
        key: 'auth.password.enabled',
        label: '启用账号密码登录',
        type: 'switch',
        hint: '默认开启。关闭后只影响桌面 / Web / 安卓和 mao auth login（含 LDAP）。管理后台登录页始终保留用户名密码，方便 admin 账号进入。已登录会话不受影响。关闭前须已启用飞书 OAuth（真实 App ID）或 ECP 飞书登录，否则桌面端将没有入口，无法保存。',
      },
    ],
  },
  {
    name: 'ldap',
    title: 'LDAP 认证',
    keys: ['auth.ldap.enabled', 'auth.ldap.url', 'auth.ldap.baseDn', 'auth.ldap.userDn', 'auth.ldap.password', 'auth.ldap.userSearchBase'],
    fields: [
      { key: 'auth.ldap.enabled', label: '启用', type: 'switch' },
      { key: 'auth.ldap.url', label: '服务地址', placeholder: 'ldap://或ldaps://开头', pattern: /^ldaps?:\/\//, patternMessage: '需以 ldap:// 或 ldaps:// 开头' },
      { key: 'auth.ldap.baseDn', label: 'Base DN' },
      { key: 'auth.ldap.userDn', label: '绑定账号 DN' },
      { key: 'auth.ldap.password', label: '绑定密码', secret: true },
      { key: 'auth.ldap.userSearchBase', label: '用户搜索 Base', hint: '默认 ou=users' },
    ],
  },
  {
    name: 'feishu',
    title: '飞书 OAuth 登录',
    keys: ['auth.feishu.enabled', 'auth.feishu.appId', 'auth.feishu.appSecret', 'auth.feishu.redirectUri'],
    fields: [
      { key: 'auth.feishu.enabled', label: '启用', type: 'switch' },
      { key: 'auth.feishu.appId', label: 'App ID' },
      { key: 'auth.feishu.appSecret', label: 'App Secret', secret: true },
      { key: 'auth.feishu.redirectUri', label: '回调地址', hint: '需与飞书开放平台配置一致', pattern: /^https?:\/\//, patternMessage: '需以 http:// 或 https:// 开头' },
    ],
  },
  {
    name: 'dingtalk',
    title: '钉钉 OAuth 登录',
    keys: ['dingtalk.oauth.clientId', 'dingtalk.oauth.clientSecret', 'dingtalk.oauth.redirectUri'],
    fields: [
      { key: 'dingtalk.oauth.clientId', label: 'Client ID', hint: '绑定用登录应用，须与机器人同一企业' },
      { key: 'dingtalk.oauth.clientSecret', label: 'Client Secret', secret: true },
      { key: 'dingtalk.oauth.redirectUri', label: '回调地址', hint: '需与钉钉开放平台「登录与分享」配置一致', pattern: /^https?:\/\//, patternMessage: '需以 http:// 或 https:// 开头' },
    ],
  },
  {
    name: 'upload',
    title: '上传配置',
    keys: ['upload.storageMode', 'upload.baseUrl', 'file.maxSizeMb'],
    fields: [
      {
        key: 'upload.storageMode',
        label: '存储模式',
        type: 'select',
        options: STORAGE_MODE_OPTIONS,
        hint: '对象存储三家均为预签名直传，切换后即时生效；选非 local 模式须先填好对应云的配置组',
      },
      { key: 'upload.baseUrl', label: '访问基础地址', hint: '留空使用相对路径 /uploads/', pattern: /^https?:\/\//, patternMessage: '需以 http:// 或 https:// 开头' },
      { key: 'file.maxSizeMb', label: '单文件上限 (MB)', type: 'number', min: 1, max: 102400, hint: '默认 1024（1GB）' },
    ],
  },
  {
    name: 'site',
    title: '站点',
    keys: ['site.baseUrl'],
    fields: [
      {
        key: 'site.baseUrl',
        label: '站点根地址',
        placeholder: 'https://mao.example.com',
        hint: 'IM 卡片「会话详情」等网页深链的域名来源；留空回落「上传基础地址」',
        pattern: /^https?:\/\//,
        patternMessage: '需以 http:// 或 https:// 开头',
      },
    ],
  },
  {
    name: 'oss',
    title: '阿里云 OSS',
    keys: ['oss.region', 'oss.accessKeyId', 'oss.accessKeySecret', 'oss.bucket'],
    fields: [
      { key: 'oss.region', label: 'Region', hint: '如 cn-hangzhou 或 oss-cn-hangzhou' },
      { key: 'oss.bucket', label: 'Bucket' },
      { key: 'oss.accessKeyId', label: 'AccessKey ID' },
      { key: 'oss.accessKeySecret', label: 'AccessKey Secret', secret: true, hint: 'V4 预签名直传用长期 AK/SK，原 STS 子账号配置已废弃' },
    ],
  },
  {
    name: 'cos',
    title: '腾讯云 COS',
    keys: ['cos.region', 'cos.secretId', 'cos.secretKey', 'cos.bucket'],
    fields: [
      { key: 'cos.region', label: 'Region', hint: '如 ap-guangzhou' },
      { key: 'cos.bucket', label: 'Bucket', hint: '存储桶名称含 APPID 后缀，如 name-1250000000' },
      { key: 'cos.secretId', label: 'SecretId' },
      { key: 'cos.secretKey', label: 'SecretKey', secret: true },
    ],
  },
  {
    name: 'obs',
    title: '华为云 OBS',
    keys: ['obs.endpoint', 'obs.accessKeyId', 'obs.accessKeySecret', 'obs.bucket'],
    fields: [
      { key: 'obs.endpoint', label: '终端节点', hint: '如 obs.cn-north-4.myhuaweicloud.com' },
      { key: 'obs.bucket', label: 'Bucket' },
      { key: 'obs.accessKeyId', label: 'AccessKey ID' },
      { key: 'obs.accessKeySecret', label: 'AccessKey Secret', secret: true },
    ],
  },
  {
    name: 'tools',
    title: '网络工具',
    keys: ['tools.webSearchProvider', 'tools.tavilyApiKey', 'tools.tinyfishApiKey'],
    fields: [
      {
        key: 'tools.webSearchProvider',
        label: '搜索实现',
        type: 'select',
        options: [
          { label: 'Tavily（默认）', value: 'tavily' },
          { label: 'TinyFish', value: 'tinyfish' },
        ],
        hint: 'Web 搜索（web_search 工具）的底层实现，保存后即时生效',
      },
      { key: 'tools.tavilyApiKey', label: 'Tavily API Key', secret: true, hint: '搜索实现为 Tavily 时使用' },
      { key: 'tools.tinyfishApiKey', label: 'TinyFish API Key', secret: true, hint: '搜索实现为 TinyFish 时使用' },
    ],
  },
  {
    name: 'agent',
    title: 'Agent 运行',
    keys: ['agent.threadPoolSize', 'agent.threadPoolMax', 'agent.threadPoolQueue', 'ws.idleTimeoutMs'],
    fields: [
      { key: 'agent.threadPoolSize', label: '线程池核心数', type: 'number', min: 1, max: 10000, hint: '默认 20，重启后端后生效' },
      { key: 'agent.threadPoolMax', label: '线程池最大数', type: 'number', min: 1, max: 10000, hint: '默认 100，重启后端后生效' },
      { key: 'agent.threadPoolQueue', label: '线程池队列容量', type: 'number', min: 1, max: 100000, hint: '默认 200，重启后端后生效' },
      { key: 'ws.idleTimeoutMs', label: 'WS 空闲超时 (ms)', type: 'number', min: 1000, max: 3600000, hint: '默认 90000，重启后端后生效' },
    ],
  },
  {
    name: 'session-search',
    title: '会话搜索',
    keys: [
      'session.searchMaxDays', 'session.searchScanSessions', 'session.searchTimeoutMs',
      'session.searchConcurrencyPerUser', 'session.searchConcurrencyGlobal',
    ],
    fields: [
      { key: 'session.searchMaxDays', label: '时间范围上限 (天)', type: 'number', min: 1, max: 3650, hint: '默认 90。搜索面板可选区间的上限；聚焦模式列表过滤与管理后台关键词搜索的窗口上限同为该值。保存后即时生效。' },
      { key: 'session.searchScanSessions', label: '正文扫描会话数上限', type: 'number', min: 1, max: 5000, hint: '默认 500。单次搜索最多覆盖最近活跃的多少个会话，搜索面板与列表过滤共用；调大更全但更费数据库。保存后即时生效。' },
      { key: 'session.searchTimeoutMs', label: '查询超时 (ms)', type: 'number', min: 200, max: 10000, hint: '默认 1500。单次搜索扫正文的总时限，超出即停下并返回已扫到的结果（界面提示「结果可能不全」）。保存后即时生效。' },
      { key: 'session.searchConcurrencyPerUser', label: '每人并发上限', type: 'number', min: 1, max: 20, hint: '默认 3。同一用户同时在途的搜索数，超出直接提示搜索繁忙。保存后即时生效。' },
      { key: 'session.searchConcurrencyGlobal', label: '全局并发上限', type: 'number', min: 1, max: 50, hint: '默认 5。全进程同时在途的搜索数；小于每人上限时按每人上限生效。多实例部署时每实例独立计数。保存后即时生效。' },
    ],
  },
  {
    name: 'notify',
    title: '任务通知',
    keys: ['notify.workerDelayMs', 'notify.batchSize', 'notify.maxAttempts'],
    fields: [
      { key: 'notify.workerDelayMs', label: '轮询间隔 (ms)', type: 'number', min: 1000, max: 3600000, hint: '默认 30000，保存后即时生效' },
      { key: 'notify.batchSize', label: '每轮批量拉取条数', type: 'number', min: 1, max: 10000, hint: '默认 100，保存后即时生效' },
      { key: 'notify.maxAttempts', label: '最大重试次数', type: 'number', min: 1, max: 100, hint: '默认 4，保存后即时生效' },
    ],
  },
  {
    name: 'harness-compaction',
    title: '上下文压缩',
    keys: ['harness.compaction.enabled', 'harness.compaction.contextWindowTokens', 'harness.compaction.triggerRatio', 'harness.compaction.triggerPayloadBytes', 'harness.compaction.maxSummaryTokens', 'harness.compaction.loopMidwayCompact'],
    fields: [
      { key: 'harness.compaction.enabled', label: '启用', type: 'switch', hint: '会话上下文自动压缩总开关' },
      { key: 'harness.compaction.contextWindowTokens', label: '上下文窗口 (tokens)', type: 'number', min: 1000, max: 10000000, hint: '默认 256000' },
      { key: 'harness.compaction.triggerRatio', label: '触发比例', hint: '0~1 之间的小数，默认 0.8' },
      { key: 'harness.compaction.triggerPayloadBytes', label: '请求体体积阈值 (字节)', type: 'number', min: 0, max: 2000000000, hint: '默认 41943040（40 MiB）；0 表示关闭体积触发' },
      { key: 'harness.compaction.maxSummaryTokens', label: '摘要上限 (tokens)', type: 'number', min: 1000, max: 1000000, hint: '默认 12000' },
      { key: 'harness.compaction.loopMidwayCompact', label: '循环中途压缩', type: 'switch', hint: '默认开启' },
    ],
  },
  {
    name: 'harness-llm',
    title: 'LLM 超时与重试',
    keys: ['harness.llm.rateLimitMaxRetries', 'harness.llm.rateLimitRetryDelaySeconds', 'harness.llm.rateLimitMaxRetryDelaySeconds', 'harness.llm.callTimeoutSeconds', 'harness.llm.httpCallTimeoutSeconds', 'harness.llm.streamIdleTimeoutSeconds'],
    fields: [
      { key: 'harness.llm.rateLimitMaxRetries', label: '限流最大重试次数', type: 'number', min: 1, max: 100, hint: '默认 10' },
      { key: 'harness.llm.rateLimitRetryDelaySeconds', label: '限流重试基础间隔 (s)', type: 'number', min: 1, max: 600, hint: '默认 2' },
      { key: 'harness.llm.rateLimitMaxRetryDelaySeconds', label: '限流重试最大间隔 (s)', type: 'number', min: 1, max: 3600, hint: '默认 30' },
      { key: 'harness.llm.callTimeoutSeconds', label: '单次调用超时 (s)', type: 'number', min: 1, max: 3600, hint: '默认 120' },
      { key: 'harness.llm.httpCallTimeoutSeconds', label: 'HTTP 请求超时 (s)', type: 'number', min: 1, max: 3600, hint: '默认 180' },
      { key: 'harness.llm.streamIdleTimeoutSeconds', label: '流式空闲超时 (s)', type: 'number', min: 1, max: 3600, hint: '默认 300' },
    ],
  },
  {
    name: 'harness-webpage',
    title: '网页抓取',
    keys: ['harness.webPage.connectTimeout', 'harness.webPage.readTimeout', 'harness.webPage.maxRawBytes', 'harness.webPage.maxOutputLength', 'harness.webPage.userAgent'],
    fields: [
      { key: 'harness.webPage.connectTimeout', label: '连接超时 (ms)', type: 'number', min: 1000, max: 120000, hint: '默认 10000' },
      { key: 'harness.webPage.readTimeout', label: '读取超时 (ms)', type: 'number', min: 1000, max: 600000, hint: '默认 30000' },
      { key: 'harness.webPage.maxRawBytes', label: '原始内容上限 (字节)', type: 'number', min: 1024, max: 104857600, hint: '默认 1048576 (1MB)' },
      { key: 'harness.webPage.maxOutputLength', label: '输出字符上限', type: 'number', min: 1000, max: 10000000, hint: '默认 50000，超出部分写入 runtime 临时文件可回读' },
      { key: 'harness.webPage.userAgent', label: 'User-Agent' },
    ],
  },
  {
    name: 'harness-shell',
    title: 'Shell 会话',
    keys: ['harness.shell.maxSessionsPerConversation', 'harness.shell.sessionIdleTimeoutMinutes', 'harness.shell.sessionMaxLifetimeHours'],
    fields: [
      { key: 'harness.shell.maxSessionsPerConversation', label: '每会话最大 Shell 数', type: 'number', min: 1, max: 1000, hint: '默认 30' },
      { key: 'harness.shell.sessionIdleTimeoutMinutes', label: '空闲超时 (分钟)', type: 'number', min: 1, max: 1440, hint: '默认 30' },
      { key: 'harness.shell.sessionMaxLifetimeHours', label: '最长存活 (小时)', type: 'number', min: 1, max: 168, hint: '默认 2' },
    ],
  },
  {
    name: 'terminal',
    title: '云端终端',
    keys: ['terminal.maxSessionsPerTask', 'terminal.maxSessionsGlobal', 'terminal.idleTimeoutMinutes', 'terminal.maxLifetimeHours', 'terminal.outputBufferBytes'],
    fields: [
      { key: 'terminal.maxSessionsPerTask', label: '每任务终端上限', type: 'number', min: 1, max: 100, hint: '默认 5' },
      { key: 'terminal.maxSessionsGlobal', label: '全局终端上限', type: 'number', min: 1, max: 1000, hint: '默认 50' },
      { key: 'terminal.idleTimeoutMinutes', label: '空闲回收 (分钟)', type: 'number', min: 1, max: 10080, hint: '默认 120' },
      { key: 'terminal.maxLifetimeHours', label: '最长存活 (小时)', type: 'number', min: 1, max: 720, hint: '默认 24' },
      { key: 'terminal.outputBufferBytes', label: '输出缓冲上限 (字节)', type: 'number', min: 1024, max: 10485760, hint: '默认 262144 (256KB)' },
    ],
  },
  {
    // 浏览器直播回放（V202；归档技术方案 2026-11-30）：录制开关 + 本地 TTL + 独立归档配置
    name: 'browser-live',
    title: '浏览器直播',
    keys: [
      'browserLive.recordEnabled',
      'harness.cleanup.browserReplayTtlDays',
      'browserReplay.archive.enabled',
      'browserReplay.archive.provider',
      'browserReplay.archive.bucket',
      'browserReplay.archive.extraRetentionDays',
      'harness.cleanup.shellOutputMaxAgeDays',
    ],
    fields: [
      { key: 'browserLive.recordEnabled', label: '启用操作录制', type: 'switch', hint: '开启后浏览器直播画面在采集侧落盘为回放，可在直播结束后回看（聊天输入框上方「浏览器」状态条 → 直播 Tab → 历史回放）。录屏含登录态页面的敏感信息（邮箱、后台、令牌等），按回放保留天数自动清理；对开启后新启动的浏览器采集进程生效，已开始的直播不补录。' },
      { key: 'harness.cleanup.browserReplayTtlDays', label: '本地保留天数', type: 'number', min: 0, max: 365, hint: '默认 7；0 表示不按天清理本地，也不会自动归档（回放仍随会话删除清理）。保存后即时生效。' },
      {
        key: 'browserReplay.archive.enabled',
        label: '启用回放归档',
        type: 'switch',
        hint: '默认关闭。开启后本地 TTL 到期的回放先归档成功再删本地；归档内容含登录态页面（邮箱、后台、令牌等），保留期内管理员可查看；删除会话会同步删除归档；总保留 = 本地保留 + 归档额外保留；仅对开启后新到期的录制生效，已在本地删除的场次无法恢复。请先配置并测试归档存储。',
      },
      {
        key: 'browserReplay.archive.provider',
        label: '归档存储',
        type: 'select',
        options: ARCHIVE_STORAGE_OPTIONS,
        hint: '复用对应云已配置的 region / endpoint、AccessKey 与 Secret；未配置时请先填写「文件与存储」中的对应存储组。',
      },
      { key: 'browserReplay.archive.bucket', label: '归档 Bucket', placeholder: '留空复用 provider bucket', hint: '留空复用 provider bucket；建议独立私有 bucket。' },
      { key: 'browserReplay.archive.extraRetentionDays', label: '归档额外保留天数', type: 'number', min: 1, max: 365, hint: '默认 90；本地删除后额外保留天数，总保留 = 本地保留 + 归档额外保留。' },
      { key: 'harness.cleanup.shellOutputMaxAgeDays', label: 'Shell 输出保留天数', type: 'number', min: 0, max: 365, hint: 'shell 输出与网页全文缓存的保留天数，默认 7；0 表示不清理。保存后即时生效。' },
    ],
  },
]
