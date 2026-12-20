# admin-session — 管理端会话

## 用途

跨用户检索会话、查看详情与消息，以及筛选项（用户/Agent 下拉数据）。列表、详情和消息需要 `session:read`；归档、删除和失败会话恢复需要 `session:write`。用户下拉同时接受 `session:read`、`scheduled-task:read`、`llm-call:read`、`audit:read`；Agent 下拉同时接受前三个。定时任务、调用流水和审计复用这两个下拉，不因此打开会话列表。

## 命令选择

| 场景 | 命令 |
|------|------|
| 分页筛选会话 | `admin-session list` |
| 会话详情 | `admin-session get` |
| 按轮次拉消息 | `admin-session messages` |
| 用户筛选项 | `admin-session options-users` |
| Agent 筛选项 | `admin-session options-agents` |
| 清理失败会话 | `admin-session delete`（运行中会话被拒绝） |
| 归档会话 | `admin-session archive` |
| 列出失败会话并按 ID 恢复 | `admin-session recover-failed preview`，再 `recover-failed run` |

## 命令：admin-session list

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--page` | 否 | 整数 | 1 | 页码 | `page` |
| `--size` | 否 | 整数 | 20 | 每页 | `size` |
| `--user-id` | 否 | 整数 | — | 用户 ID | `userId` |
| `--agent-id` | 否 | 整数 | — | Agent ID | `agentId` |
| `--execution-mode` | 否 | 字符串 | — | 执行模式，如 `CLOUD`/`LOCAL` | `executionMode` |
| `--phase` | 否 | 字符串 | — | 阶段，如 `IDLE`/`RUNNING` 等 | `phase` |
| `--keyword` | 否 | 字符串 | — | 标题/摘要/消息内容关键词（消息范围见 `--search-scope`） | `keyword` |
| `--search-scope` | 否 | 字符串 | `conversation` | `conversation` 只搜对话双方消息；`all` 连工具输出/系统消息一起搜 | `messageScope` |
| `--status` | 否 | 字符串 | — | 会话状态 | `status` |
| `--source` | 否 | 字符串 | — | 来源过滤（`web` / `embed` / `desktop` / `cli` / `android` / `signal` 等） | `source` |
| `--range` | 否 | 字符串 | `7d` | 活跃时间窗：`1d`/`3d`/`7d`/`30d`/`90d`/`all`（全部时间） | `range` |
| `--date-from` | 否 | 字符串 | — | 活跃时间窗起始日（含），`YYYY-MM-DD`，优先于 `--range` | `dateFrom` |
| `--date-to` | 否 | 字符串 | — | 活跃时间窗结束日（含整日），`YYYY-MM-DD` | `dateTo` |

`GET /admin/sessions`

列表按最后活动时间倒序（`last_activity_at DESC, id DESC`；从未产生活动的会话排在末尾，0.0.380 起）。

**活跃时间窗（0.0.460 起）**：会话按 `last_activity_at`、关键词消息按 `created_at` 在同一窗口内过滤。非关键词列表默认最近 7 天，也可用 `1d`/`3d`/`7d`/`30d`/`90d`/`all`；管理后台关键词表单默认最近 7 天，可改选任意历史区间。为了限制数据库扫描，关键词搜索单次只接受不超过系统设置「会话搜索 → 时间范围上限」个自然日（含首尾，缺省 90，改完即时生效，见 [settings.md](settings.md#会话搜索阈值sessionsearch2026-12-20-起)）：直接调用 API / CLI 时须用 `--date-from/--date-to` 显式传递完整区间（`--range all`、30d、90d 或缺少完整日期会被拒绝）。窗口按北京时间（Asia/Shanghai）日历日切分，起止日均包含；`last_activity_at` 为空的存量会话在带时间窗时不可见（非关键词 `--range all` 可见）。

关键词会同时匹配标题、摘要与消息正文。消息正文默认只搜对话双方（`USER`/`ASSISTANT`），命中片段 `matchSnippet` 同口径——工具输出、读到的文件内容、`ls` 文件名不再把会话顶上来；要反查工具输出里的词时加 `--search-scope all`（等同旧口径，含 `TOOL`/`SYSTEM`）。记录带 `sessionType`（`NORMAL`/`SIDE_TASK`/`SUBAGENT`）与 `parentSessionId`，以及所属 Agent 的 `agentAvatarUrl`（无图为 `null`，未查到 Agent 时缺省）。管理后台列表不再单列「类型」「执行模式」：类型图标作为 Agent 名称的前缀（主会话是 Agent 头像，无图时用名称首字；边路任务与子代理用客户端同款图标），执行模式图标作为标题前缀（云朵=云端，显示器=本地）。悬停看到中文说明，`parentSessionId` 非空时带上父会话编号。来源列和详情页仍用文字标签。

**消息命中有约 60 秒缓存**：同一关键词 + 搜索范围 + 时间窗的「哪些会话的消息命中」结果在后端进程内缓存 60 秒（翻页、重复搜索直接复用），这段时间内新写入的消息不会让新会话出现在结果里，等缓存过期后再搜即可；标题 / 摘要匹配不受缓存影响。命中会话超过 2000 个时退回逐会话检索；管理端搜索 SQL 带 3 秒服务端执行上限，并与用户搜索共用并发闸门（并发数取自系统设置「会话搜索」），超时直接提示搜索繁忙，不会降级成全历史扫描。此时请缩小时间窗或换更具体的关键词。

```bash
mao admin-session list --user-id 1 --execution-mode LOCAL --page 1 --size 20
mao admin-session list --keyword "登录页面报 500" --date-from 2026-11-24 --date-to 2026-11-30
mao admin-session list --keyword "P单" --search-scope all --date-from 2026-11-01 --date-to 2026-11-07
mao admin-session list --range all                              # 仅非关键词列表可查全部时间
mao admin-session list --date-from 2026-11-01 --date-to 2026-11-06
```

## 命令：admin-session get

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 整数 | 会话 ID |

`GET /admin/sessions/{id}`

详情在 `contextTokens` 之外带 `requestBytes`：最近一次上下文快照里的请求体估算字节数（与会话压缩的体积判断同一口径）。快照没有这个字段（升级前的旧会话，或还没跑过一轮）时为 `null`，管理后台会话信息显示为 `-`。

```bash
mao admin-session get --id 100
```

## 命令：admin-session messages

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--id` | 是 | 整数 | — | 会话 ID | 路径 |
| `--round-limit` | 否 | 整数 | 5 | 拉取轮次数 | `roundLimit` |
| `--before-message-id` | 否 | 整数 | — | 向前翻页游标 | `beforeMessageId` |
| `--compact` | 否 | 开关 | 关 | 精简载荷：不返回文件 diff 正文，并截断工具输出与过长参数 | `compact=true` |

`GET /admin/sessions/{id}/messages`

成功 `data` 含 `messages`、`hasMore`、`nextBeforeMessageId`。管理后台详情页使用 `--compact`；需要完整工具输出和 diff 时不要加这个开关（与详情页「导出记录」相同）。

```bash
mao admin-session messages --id 100 --round-limit 5
mao admin-session messages --id 100 --before-message-id 500
mao admin-session messages --id 100 --compact
```

## 命令：admin-session options-users

无参数。`GET /admin/sessions/options/users`。需要 `session:read`、`scheduled-task:read`、`llm-call:read`、`audit:read` 之一。

返回 `{ id, username, displayName }[]`，用于筛选。

```bash
mao admin-session options-users
```

## 命令：admin-session options-agents

无参数。`GET /admin/sessions/options/agents`。需要 `session:read`、`scheduled-task:read`、`llm-call:read` 之一。

返回 `{ id, name }[]`。

```bash
mao admin-session options-agents
```

## 命令：admin-session delete

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 整数 | 会话 ID |

`DELETE /admin/sessions/{id}`（需 `session:write`）。运行中（RUNNING/WAITING_APPROVAL/RESUMING/CANCELLING）的会话会被拒绝（code 2001）；删除级联清理消息、上下文压缩与运行文件。

```bash
mao admin-session delete --id 100
```

## 命令：admin-session archive

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 整数 | 会话 ID |

`PUT /admin/sessions/{id}/archive`（需 `session:write`），将状态置为 ARCHIVED。

```bash
mao admin-session archive --id 100
```

## 命令：admin-session recover-failed

列出时间窗内失败的主会话，再按会话 ID 发起恢复。与管理后台「恢复失败会话」同一接口。两条都需要 `session:write`。

```bash
mao admin-session recover-failed preview --window-hours 24
mao admin-session recover-failed run --session-ids 431,473
```

### preview

| 参数 | 必填 | 类型 | 默认 | 含义 | 后端字段 |
|------|------|------|------|------|----------|
| `--window-hours` | 否 | 整数 | 24 | 最近多少小时内有活动。只接受 1–168 | `windowHours` |

`GET /admin/sessions/recover-failed/preview`

扫描 `phase=FAILED` 的 NORMAL 主会话，**不限失败原因**（402/403、其它模型错误、工具失败、超时等都会列出）。每项带 `willRecover` / `skipReason` / `errorSummary` / `lastUserMessage` / `scheduledTask` / `hasProgressCard`。`willRecover=false` 的行不要传给 `run`（LOCAL、定时任务待重试、执行中）。错误摘要优先取会话终态 `executionError`。最多 200 条，`truncated=true` 表示窗口内还有更早的失败会话未列出。

### run

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--session-ids` | 是 | 逗号分隔正整数 | 要恢复的会话 ID，取自 preview 的 `sessionId`。重复 ID 会合并。单批最多 20 个 | `sessionIds` |

`POST /admin/sessions/recover-failed/run`，立即返回 `{ accepted, skipped }`，恢复在后台异步续跑（不插入新消息）。原飞书/钉钉进度卡片原地复活并持续更新；无卡片映射的会话完成后推送最终回复。LOCAL 模式、子代理/边路、有待重试定时任务 run 的会话会被跳过。

## 未 CLI 封装的排查接口（REST）

以下接口管理后台在用，CLI 暂不封装，直接调 REST（登录态 JWT，需 `session:read`）：

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/admin/sessions/:id/messages/:messageId/attachments/:index` | 按索引下载某条消息的附件（`compact` 消息列表只返回附件元数据，取图依赖它） |
| GET | `/v1/admin/sessions/:id/files/directory` | 会话工作区目录浏览 |
| GET | `/v1/admin/sessions/:id/files/search` | 会话工作区文件搜索 |
| GET | `/v1/admin/sessions/:id/files/read` | 读取文件内容 |
| GET | `/v1/admin/sessions/:id/files/preview` | 文件预览 |
| GET | `/v1/admin/sessions/:id/files/thumbnail` | 图片缩略图（160px webp，按 path + mtime 缓存） |
| GET | `/v1/sessions/:id/files/download` | 下载会话文件 |
| GET | `/v1/admin/sessions/:id/files/download-zip` | 打包下载会话工作区 |

## 成功失败判断

- 列表成功：`data.records` + `total`/`page`/`size`；关键词命中消息时记录含 `matchSnippet`
- 会话不存在：业务错误 message

## 字段提示

列表记录与详情 VO 均含 `pendingQuestionCount`：当前等待用户回答的提问数量（内存态，此时 `phase` 仍为 `RUNNING`）。`phase=RUNNING` 且该值大于 0 表示会话正在等用户答复，管理后台「任务阶段」显示为「等待回复」。

列表记录与详情 VO 均含 `sessionType` 与 `parentSessionId`：`sessionType` 取 `NORMAL`（主会话，缺省同）/`SIDE_TASK`（边路任务）/`SUBAGENT`（子代理）；`parentSessionId` 为边路 / 子代理会话的父会话 ID，主会话为 `null`。列表另含 `agentAvatarUrl`（查到 Agent 时出现，无图为 `null`），供 Agent 列前缀里的主会话头像使用。管理后台列表把类型图标放在 Agent 名前、执行模式图标放在标题前，悬停为中文说明；「来源」和详情页仍是文字标签。

列表记录与详情 VO 均含 `failureReason`：`phase=FAILED` 时的失败原因（后端在终态落库的 `executionError`），非失败态为 `null`。管理后台列表的「失败」标签悬浮展示、详情页「会话信息」展示完整文本；移动端列表限 3 行预览。

消息接口 `GET /admin/sessions/{id}/messages` 在**最新一页**（不传 `beforeMessageId`）末尾追加等待作答的 `ask_user_questions` 伪消息：`id` 形如 `pending-ask-*`，`toolCalls` 为扁平结构（`name`/`input`/`summary`/`status=running`）。该轮真实 tool_calls 尚未落库；用户作答并整轮写入后伪消息消失，由真实记录取代。历史分页不注入。
