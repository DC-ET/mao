# 定时任务模块（scheduled-task）

## 模块职责

查询、维护和手动试跑定时任务：列表、详情、创建、更新名称/提示词/cron/状态/一次性开关、Cron 预览、立即执行、删除。默认仅操作当前用户任务；持 `scheduled-task:read` 的管理端可跨用户查看（`list-all` / 详情），持 `scheduled-task:write` 的管理端可跨用户更新/删除/启停/立即执行。

任务名称上限 200 字符，提示词上限 10000 字符，均不允许为空（服务端校验，超限返回参数错误）。

任务成功后，绑定会话若属于飞书、微信或钉钉通道，最终回复会推回原会话。钉钉侧：机器人配了进度卡模板时发一张「处理完成」卡；没有模板或卡片投放失败时改发 markdown 到原私聊或群。失败、取消，以及非这三个通道的会话，不推渠道消息。

## 明确不包含

创建入口有两类：Agent 内置工具 `create_scheduled_task` 与 `mao scheduled-task create`（桌面端「设置 → 定时任务」也可手动新建）；两者共用 `ScheduledTaskService.createTask` 校验。

`create_scheduled_task` 仅响应用户直接表达的定时处理需求；Agent 不得在自身任务执行中擅自创建（任务结束后仍会循环）。执行期内的轮询/检查走 Shell，不走定时任务。

一次性任务在目标会话正忙时会先入队。若这条排队消息在执行前被取消，任务回到未完结并重新计算下次触发时间，不会因为这次没跑成就永久完结。真正跑完或执行失败后仍按一次性完结。已入队、尚未执行时暂停再启用，不会重开下一档，避免队列里的那一次和调度器各跑一遍。

标准 5 段 cron（分 时 日 月 周，秒按 0）与 6 段是同一套触发点：`0 8 15 8 *` 与 `0 0 8 15 8 ?` 都会被识别为一次性。算不出下次触发时间的表达式（如 2 月 30 日）创建和更新都会拒绝，与预览接口的 `valid=false` 一致。表达式的日（DOM）与周（DOW）字段同时受限时按 Spring/Quartz 语义取交集（两者都满足才触发），不是 POSIX 的「任一命中即触发」；不需要限制的字段用 `?`。

## 命令选择

| 场景 | 命令 |
|------|------|
| 列出任务 | `scheduled-task list` |
| 全量列表（跨用户） | `scheduled-task list-all` |
| 查看详情 | `scheduled-task get` |
| 创建任务 | `scheduled-task create` |
| 预览 Cron | `scheduled-task preview` |
| 更新任务 | `scheduled-task update` |
| 立即试跑一次 | `scheduled-task run` |
| 删除任务 | `scheduled-task delete` |

---

## 命令：mao scheduled-task list

### 用途

列出当前用户的定时任务，按创建时间倒序（含已完结任务：`GET /scheduled-tasks` 不过滤 `finished`；Agent 内置工具 `list_scheduled_tasks` 默认只列未完结，传 `include_finished=true` 才与本命令等价）。传入 `--session-id <id>`（对应查询参数 `?sessionId=<id>`）时仅返回绑定到指定会话的定时任务。

### 参数说明

| 参数 | 必填 | 类型 | 默认 | 含义 |
|------|------|------|------|------|
| `--session-id` | 否 | 正整数 | - | 按绑定的会话 ID 过滤 |

### 示例

```bash
mao scheduled-task list --json
mao scheduled-task list --session-id 4038 --json
```

---

## 命令：mao scheduled-task list-all

### 用途

全量列出所有用户的定时任务（分页 + 筛选），需 `scheduled-task:read` 权限。管理排查用。

### 参数说明

| 参数 | 必填 | 类型 | 默认 | 含义 |
|------|------|------|------|------|
| `--page-num` | 否 | 数字 | 1 | 页码 |
| `--page-size` | 否 | 数字 | 20 | 每页数量 |
| `--keyword` | 否 | 字符串 | - | 任务名称/内容模糊匹配 |
| `--user-id` | 否 | 数字 | - | 按用户过滤 |
| `--agent-id` | 否 | 数字 | - | 按 Agent 过滤 |
| `--status` | 否 | 字符串 | - | `ACTIVE` 或 `PAUSED` |
| `--finished` | 否 | 布尔字符串 | - | `true` 已完结 / `false` 未完结（含暂停） |

`GET /scheduled-tasks/all`

### 示例

```bash
mao scheduled-task list-all --json
mao scheduled-task list-all --page-num 2 --page-size 50
mao scheduled-task list-all --user-id 7 --status PAUSED
mao scheduled-task list-all --keyword 报告 --finished false
```

---

## 命令：mao scheduled-task get

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 定时任务 ID |

### 示例

```bash
mao scheduled-task get --id 3 --json
```

---

## 命令：mao scheduled-task create

### 用途

为本人创建定时任务（`POST /scheduled-tasks`），绑定到所选执行会话，任务 `agentId` 由会话推导、创建即 `ACTIVE`。与 Agent 内置工具 `create_scheduled_task` 共用同一套校验（名称 / 提示词长度、Cron 解析与下次触发时间、一次性判定、可靠性参数范围）。归属取登录用户，不需要 `scheduled-task:write`。

会话校验：所选会话必须归当前用户、为未归档主会话（拒绝子代理 `SUBAGENT` / 边路任务 `SIDE_TASK`）、且 `agentId` 非空；允许 `LOCAL` 会话，但设备离线时任务会等待或失败。他人会话与不存在的会话统一返回「指定的会话不存在」。

### 参数说明

| 参数 | 必填 | 类型 | 默认 | 含义 |
|------|------|------|------|------|
| `--session-id` | 是 | 正整数或 `current` | - | 执行会话 ID；`current` 读取 `MAO_SESSION_ID`（Mao 会话 shell 自动注入），裸终端需显式传数字 |
| `--name` | 是 | 字符串 | - | 任务名称，≤200 字符 |
| `--prompt` | 是 | 字符串 | - | 触发时 Agent 执行的任务本体，≤10000 字符 |
| `--cron-expression` | 是 | 字符串 | - | Spring cron 表达式（6 位秒 分 时 日 月 周；标准 5 位也接受） |
| `--once` | 否 | 布尔 `true`/`false`/`1`/`0` | - | 一次性任务开关；不传由服务端按 Cron 形态自动判定 |
| `--retry-max` | 否 | 数字 | 2 | 失败后再试几次（不含首次），0–5 |
| `--retry-interval-minutes` | 否 | 数字 | 5 | 固定重试间隔（分钟），1–60 |
| `--missed-policy` | 否 | 字符串 | `RUN_ONCE` | `RUN_ONCE` 补最近一次错过，`SKIP` 只记录不补（大小写不敏感） |

### 示例

```bash
mao scheduled-task create --session-id 4038 --name '每日汇总' --prompt '汇总昨天的销售数据' --cron-expression '0 0 9 * * ?'
mao scheduled-task create --session-id current --name '工作日巡检' --prompt '检查昨日任务失败项' --cron-expression '0 0 9 * * MON-FRI' --json
```

返回新建任务的完整行（与 `list` 列表行同形，含 `finished: 0`、`createdAt`、`nextFireTime` 等）。请求体字段：`{ sessionId, name, prompt, cronExpression, once?, retryMax?, retryIntervalMinutes?, missedPolicy? }`；`userId` / `agentId` / `status` 由服务端推导，传了也会被忽略。

---

## 命令：mao scheduled-task preview

### 用途

预览 Cron 表达式的未来触发时间（`POST /scheduled-tasks/cron-preview`，登录即可，无额外权限码）。与调度器同源（croner 解析 + Asia/Shanghai），预览看到的触发时间就是实际执行时间。

### 参数说明

| 参数 | 必填 | 类型 | 默认 | 含义 |
|------|------|------|------|------|
| `--expression` | 是 | 字符串 | - | Spring cron 表达式 |
| `--count` | 否 | 数字 | 3 | 返回的未来触发次数，1–10 |

### 示例

```bash
mao scheduled-task preview --expression '0 0 9 * * ?'
mao scheduled-task preview --expression '0 0 9 * * ?' --count 5 --json
```

返回 `{ valid, oneShot, nextFireTimes[], message }`：非法表达式以正常响应返回 `valid: false` 与 `message`，CLI 不当作命令失败（退出码 0）。

---

## 命令：mao scheduled-task update

### 用途

更新任务名称、提示词、cron 表达式或状态。服务端会校验 cron 表达式与名称/提示词长度，并在恢复 ACTIVE 时重新计算下次触发时间。本人任务直接可改；他人任务需 `scheduled-task:write`（管理端编辑/启停/删除）。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 定时任务 ID |
| `--name` | 否 | 字符串 | 任务名称 |
| `--prompt` | 否 | 字符串 | 定时触发时发送给 Agent 的提示词 |
| `--cron-expression` | 否 | 字符串 | Spring cron 表达式 |
| `--status` | 否 | 字符串 | `ACTIVE` 或 `PAUSED` |
| `--retry-max` | 否 | 数字 | 失败后再试几次（不含首次），0–5，默认 2 |
| `--retry-interval-minutes` | 否 | 数字 | 固定重试间隔（分钟），1–60，默认 5 |
| `--missed-policy` | 否 | 字符串 | `RUN_ONCE` 补最近一次错过，`SKIP` 只记录不补 |
| `--once` | 否 | 布尔 | 一次性任务开关 → `once` |

至少提供一个更新字段。从暂停改回 `ACTIVE` 会把连续失败次数清零；暂停或删除会取消还没开始的重试。

### 示例

```bash
mao scheduled-task update --id 3 --status PAUSED
mao scheduled-task update --id 3 --cron-expression '0 0 9 * * *'
```

---

## 命令：mao scheduled-task runs

### 用途

查看某个定时任务最近的运行记录（触发时间、状态、第几次尝试、耗时、成本、错误摘要）。默认 20 条，最多 50 条。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 定时任务 ID |
| `--limit` | 否 | 数字 | 1–50，默认 20 |

### 示例

```bash
mao scheduled-task runs --id 3 --limit 10 --json
```

---

## 命令：mao scheduled-task delete

### 用途

删除定时任务。本人任务直接可删；他人任务需 `scheduled-task:write`。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 定时任务 ID |

### 示例

```bash
mao scheduled-task delete --id 3
```

## 命令：mao scheduled-task run

### 用途

手动「立即执行」：在绑定会话中立即试跑一次任务，改完提示词当场验证，不必把 Cron 改到一分钟后等调度器扫描。典型流程：`update` 改提示词 → `run` 试跑 → `runs` 看结果。

### 语义（与 cron 周期触发的差异）

- 不改变 `nextFireTime`（下次触发计划原样保留）；
- 一次性任务试跑后不会被打上已完结，真正到点的档期照常触发；
- 失败不自动重试，也不累计连续失败（不会因调试报错把任务自动暂停）；
- `PAUSED` / 已完结（`finished=1`）的任务也允许试跑，跑完保持原状态；
- 运行记录照常写入（运行行 `attempt=0` 标记手动触发），`runs` 里可见并可跳回会话。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--id` | 是 | 数字 | 定时任务 ID |

### 示例

```bash
mao scheduled-task run --id 3 --json
```

返回 `{ taskId, sessionId, fireTime }`（`fireTime` 为本次运行行的触发时刻）；执行异步进行，随后用 `runs --id 3` 查看进度与结果。

### 错误场景

- 任务正在执行中（在飞）或绑定会话正忙：code `3055`「该定时任务正在执行中，请稍后再试」/「绑定会话正在执行中，请稍后再试」；
- 他人任务且无 `scheduled-task:write`：code `3026`；
- 任务不存在：code `3025`。

---

## Cron 预览（REST）

`POST /scheduled-tasks/cron-preview`（登录即可，无额外权限码），请求体 `{ "expression": "0 0 9 * * ?", "count": 3 }`，返回 `{ valid, oneShot, nextFireTimes[], message }`：

- `valid=false` 时带 `message`（该接口用正常响应对表达式的错误，方便编辑过程中反复预览）；`count` 取值 1..10。
- `nextFireTimes` 与调度器同源（同一 croner 解析 + Asia/Shanghai），即预览看到的触发时间就是实际执行时间。
- 管理后台定时任务「编辑」弹窗、桌面端新建/编辑对话框与 `mao scheduled-task preview` 均复用该接口。

## 返回字段

常见字段：`id`、`userId`、`agentId`、`sessionId`、`name`、`prompt`、`cronExpression`、`status`、`once`、`lastFireTime`、`lastExecutionStatus`、`nextFireTime`、`fireCount`、`finished`、`finishedAt`、`consecutiveFailures`、`retryMax`、`retryIntervalMinutes`、`missedPolicy`、`createdAt`、`updatedAt`。

执行状态取值：任务 `status` 为 `ACTIVE` / `PAUSED`；运行记录与 `lastExecutionStatus` 为 `RUNNING` / `QUEUED` / `COMPLETED` / `FAILED` / `CANCELLED` / `MISSED`。前端（桌面与管理后台）对这几个值都有汉化，出现其它值会原样展示。
