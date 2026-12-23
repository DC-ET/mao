# 运维事件 IM 推送与收件箱拆除技术方案

- 日期：2026-12-23
- 状态：已立项（待实施）
- 评审：2026-12-23 可行。同日需求方确认每日摘要功能一起废弃，原「改摘要数据源后继续生成」口径作废
- 关联提案：[运维事件 IM 推送](../../proposals/2026-12/2026-12-23-ops-event-im-push.md)
- 范围：backend-ts + desktop（含 Electron）+ shared/contracts + mao-cli + 文档；不改 admin、不改 android 原生、不改 agent-cli
- 关联代码：`backend-ts/src/inbox/`、`backend-ts/src/digest/`、`backend-ts/src/notification/task/`、`backend-ts/src/openapi/`、`backend-ts/src/schedule/scheduled-task.service.ts`、`backend-ts/src/weixin/webhook-fallback.service.ts`、`desktop/src/views/settings/NotificationSettingsView.vue`、`desktop/src/views/settings/OpenApiView.vue`、`desktop/src/components/inbox/`、`desktop/electron/main.cjs`、`shared/contracts/src/inbox.ts`、`skills/mao-cli/`

## 评审结论（2026-12-23）

**需求可行。** 任务完成 / 失败、提问、审批已经走 `task_notification_delivery` 外推；运维事件目前只写 `notification`。把运维事件接到同一条用户渠道，再拆收件箱，没有架构阻断。未配通道的用户会失去运维触达，这是已拍板口径（D2），设置页必须写明。

**每日摘要一起废弃后，方案仍然可行，而且比「保留摘要、改聚合 SQL」更干净。** 摘要现在有两处绑死收件箱：投递写 `DAILY_DIGEST` 条目，聚合读 `notification` 的任务 / 暂停 / 停用 / 审批行。整功能下线后，不必再为删表改摘要 SQL，也不必补 `last_digest_result`。

| 核对项 | 代码事实 | 结论 |
|---|---|---|
| 投递表可复用 | `task_notification_delivery` 已有幂等键、渠道密文快照、PENDING 调度与 90 天清理 | 运维行可直接 `PENDING` 落库 |
| `session_id` / `terminal_phase` | V054：`session_id NOT NULL`，`terminal_phase VARCHAR(16)` | 必须放宽，原稿正确 |
| 未知相位渲染 | `phaseOfDelivery` 把非 COMPLETED / ASK_USER / APPROVAL 一律当 FAILED；`buildTaskNotificationText` 同样把未知相位写成「执行失败」 | 运维 kind 必须单独分支，卡片和文本都要改 |
| 摘要绑收件箱 | 投递走 `writeDigestEntry`；`digest/repository.ts` 任务成败、失败 Top、定时任务暂停、哨兵停用、审批挂起全部 `FROM notification` | 摘要整功能废弃后，这两处随 digest 域一起删除，不再改聚合 SQL |
| 摘要独立出口 | `/v1/digest/*`、`mao digest`、设置页「每日运营摘要」、出站 `digest.daily`、表 `user_digest_preference` | 全部拆除；`digest.daily` 从出站事件白名单拿掉 |
| 微信超窗 | 超窗路径先 `sendFallback` 再写收件箱；`sendFallback(userId, replyText)` 无场景参数；入站失败也走同一函数 | 超窗门控必须加在定时任务超窗路径，不能改入站失败路径 |
| 提问出站 | `question.pending` 挂在 `InboxService.recordQuestionPending`，由 `ToolDispatcher` 调 inbox recorder | 拆除 inbox 后必须给 dispatcher 另注入出站回调 |
| 设置深链 | `/settings/open-api`、`/settings/scheduled-tasks`、`/settings/signal-watchers` 均存在；用量是顶栏抽屉 | `/?usage=budget` 可行；未登录时 `fullPath !== '/'`，redirect 能带回 query |

## 0. 决策记录（2026-12-23 与需求方逐项确认）

| # | 议题 | 定稿 |
|---|---|---|
| D1 | 交付范围 | 一次完整交付：先把运维事件接到用户已配置的钉钉 / 飞书 / 邮件通道，再拆除收件箱全部代码与 `notification` 表，并废弃每日摘要 |
| D2 | 未配置通道 | 通道总开关关闭或未配好通道时，运维事件不发送，也不做站内兜底 |
| D3 | 细分开关 | 11 个外推场景各一个独立开关：任务完成、任务失败、提问待答、审批待办、预算提醒、开放调用失败、定时任务暂停、触发器停用、哨兵停用、Token 停用、微信超窗。任务完成与任务失败拆开。顶部通道总开关保留为总闸 |
| D4 | 默认值与存量 | 任务完成 / 失败、提问、审批：存量与新用户一律默认开，不继承旧收件箱开关。预算提醒继承旧 `budget_warn_enabled`（无行默认开）。开放调用失败继承旧 `open_api_call_failed_enabled`（无行默认关）。其余五类运维默认开 |
| D5 | 在线抑制 | 任务完成 / 失败、提问、审批继续走现有「默认仅离线推送 / 等人超时外推」。运维事件不看在线状态、不走 `WAITING_WS`，开关打开就立即投递 |
| D6 | 重复推送 | 与现在收件箱一致：停用 / 暂停每次实际发生都再推；预算按「同一预算 + 同一自然月」去重；开放调用失败按「Token + 错误码 + 10 分钟桶」去重 |
| D7 | 每日摘要 | 整功能废弃：停调度、删 `/v1/digest/*`、删设置页摘要分区、删 `mao digest`、DROP `user_digest_preference`。不接任务通知通道，不补替代入口 |
| D8 | 桌面系统通知 | 删除收件箱驱动的系统通知、点击跳转和 Dock 角标，本次不补替代。会话列表未读圆点保留 |
| D9 | 子代理完成 | 不接 IM、不写任何站内通知，事件静默。设置页去掉该开关 |
| D10 | 偏好接口 | 删除全部 `/v1/inbox/*`。细分开关改为 `GET/PUT /v1/user-preferences/notification-events`。表名仍用 `user_inbox_preference` |
| D11 | CLI | 新增 `mao pref notification-events get\|set`。删除 inbox 与 digest 文档及 `mao digest` 命令。不新增运维事件历史查询命令 |
| D12 | 删表时机 | 同一版本迁移直接 `DROP TABLE notification` 与 `DROP TABLE user_digest_preference`，不留观察期，本方案不提供导出 |
| D13 | 卡片链接 | 有关联会话给会话深链；无会话给对应设置页或用量入口。不做一键重新启用 |
| D14 | 微信超窗 | 超窗只发一条：现有回复原文降级推送，正文开头加上超窗说明。「微信超窗」开关门控这一条。其它微信发送失败的降级推送不受该开关影响 |
| D15 | 出站 `digest.daily` | 从 `OUTBOUND_EVENTS` 删除。新建订阅拒绝该事件。同一迁移删除存量 `event = 'digest.daily'` 的订阅行。`outbound_delivery` 历史行不专门清，随现有投递保留策略自然过期。`task.completed` / `task.failed` / `question.pending` 不动 |

**与提案的差异（以本表与正文为准）**：

1. 提案写「六类 / 七类」混用。落地按 7 类运维事件处理，其中微信超窗不另发运维卡片，并入现有降级推送（D14）。
2. 提案要求保留任务 / 提问 / 审批的收件箱开关并改名为 IM 推送。现改为 11 个场景全部独立开关，且任务完成与任务失败拆开（D3）。
3. 提案建议偏好路径暂留 `/v1/inbox/preferences`。现改为新路径并删除全部 inbox REST（D10）。
4. 提案幂等键按「每个实体一次」。现改为与旧收件箱相同的重复策略（D6）。
5. 提案验收写「无偏好配置的用户六类运维事件静默」。现口径是：无通道配置才静默；有通道且对应开关打开则推送。开关默认值见 D4。
6. 提案要求保留每日摘要、`/v1/digest`、`mao digest` 与 `digest.daily` 出站。现改为整功能废弃（D7、D15）。

## 1. 需求背景

收件箱入口已经弱化：顶栏铃铛已去掉，只剩头像菜单里的「站内收件箱」，使用量很低。与此同时，有一批运维级事件目前只写 `notification` 表，没有钉钉 / 飞书 / 邮件出口：

| 事件 | 现在怎么触达 | 收件箱偏好 |
|---|---|---|
| 预算越线 `BUDGET_WARN` | 只写收件箱 | `budgetWarnEnabled`，默认开 |
| 开放接口调用失败 `OPEN_API_CALL_FAILED` | 只写收件箱 | `openApiCallFailedEnabled`，默认关 |
| 定时任务连续失败自动暂停 | 只写收件箱 | 无开关，始终写 |
| 入站 Webhook 触发器自动停用 | 只写收件箱 | 无开关，始终写 |
| 信号哨兵自动停用 | 只写收件箱 | 无开关，始终写 |
| API Token 自动停用 | 只写收件箱 | 无开关，始终写 |
| 定时任务微信回复超过 24 小时窗口 | 收件箱一条说明 + 已有 webhook 降级推送回复原文 | 无开关 |

任务完成 / 失败、提问待答、审批待办已经走 `task_notification_delivery` 外推，不依赖收件箱也能到达 IM。收件箱偏好目前只门控收件箱写入，不门控 IM。

每日摘要的详情入口是收件箱里的 `DAILY_DIGEST` 条目；聚合 SQL 也读 `notification`。收件箱拆除后，摘要既没有产品内详情页，也没有可用的事件源。需求方确认每日摘要一起废弃，不再为它改数据源或补出口。

若直接拆收件箱而不补出口，运维事件会静默失败。本方案把「补运维出口」「废弃每日摘要」和「拆收件箱」做成一次交付。

## 2. 需求描述

### 2.1 做什么

1. 用户启用「消息通知」并配好钉钉 / 飞书 / 邮件后，下列场景按各自开关外推：
   - 任务完成、任务失败、提问待答、审批待办：继续走现有投递管道，新增按场景开关门控。
   - 预算提醒、开放调用失败、定时任务暂停、触发器停用、哨兵停用、Token 停用：新接入同一条投递管道，立即投递。
   - 微信超窗：不新建运维卡片；在现有回复原文降级推送前加上超窗说明，并由「微信超窗」开关门控。
2. 「设置 → 消息通知」展示 11 个细分开关。通道总开关关闭时，细分开关仍展示、仍可编辑，但不发送。
3. 拆除收件箱：backend `inbox/` 域、desktop 抽屉 / store / 系统通知 / Dock 角标、contracts inbox 类型、`notification` 表、全部 `/v1/inbox/*`。
4. 废弃每日摘要：删除 `backend-ts/src/digest/`、`DigestScheduler`、全部 `/v1/digest/*`、设置页摘要分区、desktop digest API、`mao digest`、`user_digest_preference` 表，以及出站事件 `digest.daily`。
5. 提问产生时，出站订阅 `question.pending` 必须继续分发。现在这段逻辑挂在 `InboxService.recordQuestionPending`，拆除收件箱时改挂到 `ask_user_questions` 派发点，且不受站内开关、通道开关、场景开关影响。
6. 同步 README、DEPLOY（若有收件箱或摘要描述）、mao-cli 文档与 CLI，以及 changelog 碎片。

### 2.2 不做什么

- 不新建通知中心、站内通知页、收件箱替代品。
- 子代理完成不接 IM，也不再写任何站内记录。
- 不为每日摘要补桌面详情页、任务通知通道、REST 或 CLI 替代入口。
- 不改任务完成 / 失败的在线抑制、提问 / 审批的 3 分钟升级、重试间隔、测试通知。
- 不把微信超窗做成第二条运维卡片。
- 不做静默时段、通知合并、管理员强制推送。
- 不改 admin、android 原生、mao-agent。
- 不提供 `notification` 或 `user_digest_preference` 导出工具。
- 不做卡片上一键重新启用。
- 不把用量抽屉改成独立设置路由；预算无会话时用查询参数打开现有抽屉。
- 不改 `task.completed` / `task.failed` / `question.pending` 出站订阅。
- 不专门清理 `outbound_delivery` 里历史 `digest.daily` 投递行。

## 3. 技术选型

| 点 | 选型 | 理由 |
|---|---|---|
| 投递管道 | 复用 `task_notification_delivery` + `WebhookDeliveryScheduler` | 已有重试、渠道发送、邮件 SMTP，不另起队列 |
| 运维落行状态 | 直接 `PENDING`，`nextRetryAt = now` | 运维事件不看桌面是否在线（D5） |
| 任务类落行 | 保持现有 `WAITING_WS` / 升级 `PENDING` | 不改现有任务 IM（D5） |
| 偏好存储 | 继续用 `user_inbox_preference`，加列、删列 | 避免无收益的表重命名；语义改为 IM 事件门控 |
| 偏好 API | `/v1/user-preferences/notification-events` | 与 `task-notification` 并列；inbox 路径全部删除 |
| 契约 | 删除 `shared/contracts/src/inbox.ts`；新增 `NotificationEventPreference` | 11 个布尔字段，前端汉化表用 `Record` 穷尽映射 |
| 卡片 | 扩展 `feishu-notification-card.ts`，运维相位单独渲染 | 飞书走卡片，钉钉 / 邮件走同源文本 |
| 每日摘要 | 整域删除，不改聚合、不留偏好表 | 详情入口和事件源都绑收件箱；需求方确认一起废弃（D7） |
| 出站事件 | `OUTBOUND_EVENTS` 去掉 `digest.daily` | 摘要下线后该事件没有生产者（D15） |
| 预算深链 | 桌面识别 `?usage=budget` 并打开用量抽屉预算 Tab | 用量目前是顶栏抽屉，没有独立路由 |
| 处置链接 | 发送时由 `terminal_phase` + `session_id` 现算，不新增列 | 投递表没有 payload / action_url；kind 与会话足够还原链接 |

`task_notification_delivery` 现状（V054，后续迁移未改这些列）：

- `session_id BIGINT NOT NULL`
- `execution_id VARCHAR(64) NOT NULL`
- `terminal_phase VARCHAR(16) NOT NULL`
- `event_key VARCHAR(160) NOT NULL`，唯一
- `title_snapshot VARCHAR(255) NOT NULL`
- `failure_reason VARCHAR(500) NULL`（V060）

运维事件经常没有会话，kind 名最长超过 16。本方案迁移里把 `session_id` 改为可空，把 `terminal_phase` 扩到 `VARCHAR(48)`，运维行写入具体 kind（如 `BUDGET_WARN`）。`execution_id` 保持 NOT NULL：运维行写入截断到 64 字的 event_key 尾段（去掉 `ops:` 前缀后仍超长则再截）。调度器不读 `execution_id`，只满足列约束。

本稿给出的 event_key 在 BIGINT 与现有错误码枚举下都短于 160；实施时若超长必须先截断再落库，禁止依赖 MySQL 截断或插入失败。

调度器 `phaseOfDelivery` 与 `buildTaskNotificationText` 必须识别这些 kind，禁止再把未知相位渲染成「任务失败」。

## 4. 行为口径

### 4.1 发送前提

对任意外推场景，同时满足才发送：

1. `user_task_notification_preference.enabled = 1`，且渠道、密文可用（邮件渠道要求个人资料邮箱可用，与现在 `findEnabled` 一致）。
2. 该场景细分开关为开。
3. 未命中该场景的幂等键。

任一条件不满足：不落 `task_notification_delivery`，不发送。失败只记日志，不回滚业务主流程（停用、暂停、预算拦截照常生效）。

微信超窗不落投递表，但仍须同时满足通道总开关与「微信超窗」开关，见 §4.5。

### 4.2 十一个开关

| 字段 | 场景 | 默认 | 存量迁移 |
|---|---|---|---|
| `taskCompletedEnabled` | 主会话完成 | 开 | 一律置开，不继承旧值 |
| `taskFailedEnabled` | 主会话失败 | 开 | 新列，一律开 |
| `questionPendingEnabled` | 提问待答 | 开 | 一律置开 |
| `approvalPendingEnabled` | 审批待办 | 开 | 一律置开 |
| `budgetWarnEnabled` | 预算越线 | 开 | 继承旧列 |
| `openApiCallFailedEnabled` | 开放调用失败 | 关 | 继承旧列 |
| `scheduledTaskPausedEnabled` | 定时任务自动暂停 | 开 | 新列，默认开 |
| `triggerDisabledEnabled` | 触发器自动停用 | 开 | 新列，默认开 |
| `watcherDisabledEnabled` | 哨兵自动停用 | 开 | 新列，默认开 |
| `tokenDisabledEnabled` | Token 自动停用 | 开 | 新列，默认开 |
| `weixinReplyWindowClosedEnabled` | 微信超窗降级推送 | 开 | 新列，默认开 |

删除列：`system_notify_enabled`、`subagent_done_enabled`。

无偏好行的用户：按上表默认值视为已配置，不要求先保存一次。GET 无行时返回默认值，不懒插入。

通道总开关关闭时：11 个开关的保存值保留；重新打开总开关后按保存值生效。设置页在总开关关闭时仍展示这 11 个开关。

### 4.3 任务类 IM（有行为变化的部分）

现有 `prepare` / `prepareEscalation` 在 `findEnabled` 之后增加场景开关检查：

- `COMPLETED` 看 `taskCompletedEnabled`
- `FAILED` 看 `taskFailedEnabled`
- `ASK_USER` 看 `questionPendingEnabled`
- `APPROVAL` 看 `approvalPendingEnabled`

在线抑制、微信会话跳过、子代理跳过、队列未消费完不发完成通知，这些规则全部保持。

### 4.4 运维事件 IM

新建 `backend-ts/src/notification/ops/ops-event-notify.service.ts`：

```
notifyOpsEvent({ kind, userId, title, detail, sessionId?, eventKey, actionUrl? })
  1. preferenceService.findEnabled(userId) 为空 → 返回
  2. 对应细分开关关闭 → 返回
  3. insert PENDING 行：
       sessionId 可空
       terminalPhase = kind
       executionId = clip(eventKey 去掉 ops: 前缀, 64)
       channel / webhookCiphertext 取 findEnabled 快照
       titleSnapshot = clip(title, 255)
       failureReason = clip(detail, 500)
       userMessageSnapshot = null
       status = PENDING
       nextRetryAt = now
  4. Duplicate → 静默返回
  5. 其它插入失败只记日志，不抛回业务主流程
```

`actionUrl` 不落库。发送时按 §4.6 用 kind + sessionId 现算。

挂点替换现在的 `inboxService.record*`，位置不变：

| kind | 原入口 | event_key |
|---|---|---|
| `BUDGET_WARN` | `BudgetService` 结算 / 留队提醒 | `ops:budget-warn:{userId}:{budgetId}:{period}` |
| `OPEN_API_CALL_FAILED` | `OpenApiCallLogService` 聚合 flush | `ops:openapi-fail:{userId}:{tokenId}:{errorCode}:{bucket}` |
| `SCHEDULED_TASK_PAUSED` | 定时任务失败达阈值暂停 | `ops:scheduled-paused:{taskId}:{pausedAt}` |
| `TRIGGER_DISABLED` | 触发器连续失败停用 | `ops:trigger-disabled:{triggerId}:{disabledAt}` |
| `WATCHER_DISABLED` | 哨兵连续失败停用 | `ops:watcher-disabled:{watcherId}:{disabledAt}` |
| `TOKEN_DISABLED` | Token 连续失败停用 | `ops:token-disabled:{tokenId}:{disabledAt}` |

`pausedAt` / `disabledAt` 用本次状态转换的时间戳，保证重新启用后再次自动停用会再推一条。预算 `period` 仍为服务器本地时区的 `yyyy-MM`。开放调用失败的 `bucket` 仍为 10 分钟桶。标题与详情沿用现在收件箱的 title / content 文案。

微信超窗不走 `notifyOpsEvent`。

### 4.5 微信超窗

定时任务回复前若 24 小时窗口已关，现在会：

1. `WeixinWebhookFallbackService.sendFallback` 推送回复原文；
2. `recordWeixinWindowClosed` 写收件箱。

改为只保留第 1 步，并同时满足：

- 通道总开关开启；
- `weixinReplyWindowClosedEnabled = true`；
- 降级正文 / 卡片开头固定写：`定时任务的回复已生成，但超过 24 小时主动发送窗口，无法从微信推送。以下为回复原文。`

`sendFallback` 现签名是 `(userId, replyText)`。超窗路径改为传入可选前缀（或等价的 `reason: 'WINDOW_CLOSED'`），由降级服务把前缀拼进 text 与飞书卡片。入站处理器 `inbound-processor.ts` 的失败降级继续调用无前缀签名，不读超窗开关。

非超窗的微信发送失败（定时任务 ilink 拒收 / 网络异常、入站回复失败）仍走现有降级推送，不看「微信超窗」开关，正文不加这段说明。

通道未开启或超窗开关关闭：超窗场景不发降级原文，也不发说明。此时 `notifyWeixinWindowClosed` 整段删除，不再写任何站内记录。

超窗说明会占用现有 4000 / 3000 字截断预算：先拼说明，再截回复原文，避免说明被裁掉。

### 4.6 卡片与链接

运维卡片头部用「Mao 运维通知」，正文为事件标题 + 详情摘要（详情截到 300 字）+ 处置链接 + 时间。不渲染「用户消息」「任务完成 / 失败」状态段。钉钉文本与邮件正文使用同一套标题 / 详情 / 链接，不得走 `buildTaskNotificationText` 的失败回退。

链接规则：

| 场景 | 链接 |
|---|---|
| 有关联会话（含哨兵排查会话、定时任务绑定会话、触发器绑定会话） | `{siteBase}/tasks/{sessionId}`，与现有任务通知相同 |
| 预算提醒且无会话 | `{siteBase}/?usage=budget` |
| Token 停用、开放调用失败、触发器停用且无会话 | `{siteBase}/settings/open-api` |
| 定时任务暂停且无会话 | `{siteBase}/settings/scheduled-tasks` |
| 哨兵停用且排查会话未启动 | `{siteBase}/settings/signal-watchers` |

桌面启动或路由进入时若 query 含 `usage=budget`，打开用量抽屉并切到预算 Tab，然后清掉该 query，避免刷新反复弹开。处理点放在持有抽屉的 `UsageBell`（或同等已挂载顶栏的组件）：`/?usage=budget` 走 Layout，顶栏此时已在。未登录访问该地址时，现有守卫因 `fullPath !== '/'` 会把完整路径写入 login redirect，登录后能回到带 query 的首页。

邮件渠道继续用文本正文；运维文本必须带上同一条可点击 URL。现有任务类邮件是否补会话链接，本次不改。

站点根地址继续用现有 `getSiteBaseUrl()`；未配置时卡片省略按钮，文本省略链接，不阻断发送。调度器现有 `TaskNotificationContextProvider` 只有 `sessionDetailUrl`；运维无会话链接改为注入 `getSiteBaseUrl`，或扩展 provider 增加按 kind 解析处置 URL。任务类仍走现有 `/tasks/{id}` 解析，本次不改。

### 4.7 每日摘要废弃

上线后不再生成、不再投递、不再提供配置入口。

- 进程启动不再构造 `DigestService` / `DigestScheduler`。
- `GET/PATCH /v1/digest/preferences`、`POST /v1/digest/send-now` 随路由删除，调用方得到 404。
- 设置页去掉「每日运营摘要」整块：总开关、推送时间、出站同步、昨日三态、「立即发送昨日摘要」。
- 开放接口页创建出站订阅时，事件下拉去掉「每日运营摘要（digest.daily）」。
- 存量 `digest.daily` 订阅在迁移中删除；列表不再返回这些行。用户若仍要接收任务 / 提问事件，需保留对应订阅，不受影响。
- `mao digest` 整模块删除；执行该命令报未知模块。
- 不把摘要改接到任务通知通道，不补产品内日报页。

### 4.8 收件箱拆除后的连带行为

- 任务完成 / 失败、提问、审批不再写站内记录；会话未读圆点逻辑不改。
- 子代理完成不再写站内记录。
- 提问被回答、审批被处理后，不再做收件箱置已读；IM 升级抑制逻辑保持。
- WS 不再广播 `inbox_updated`。
- Electron 不再弹收件箱系统通知，Dock 不再显示收件箱未读数。
- 「等待审批时闪烁任务栏」是本机偏好，保留。

## 5. 数据层

实施时取当时最大迁移号 +1。写本文时最大号为 `V255`，预期文件名 `V256__ops_event_im_push_drop_inbox.sql`。若实施前已有更新的迁移，按实际最大号顺延，禁止手改已执行脚本。

同一文件内按顺序执行：

1. `user_inbox_preference` 增加 6 列（失败开关 + 五类新运维开关），默认值按 §4.2。
2. 存量行：`task_completed_enabled`、`question_pending_enabled`、`approval_pending_enabled` 更新为 1；`budget_warn_enabled`、`open_api_call_failed_enabled` 保持原值。
3. 删除 `system_notify_enabled`、`subagent_done_enabled`。
4. `task_notification_delivery.session_id` 改为 `NULL` 允许；`terminal_phase` 改为 `VARCHAR(48)`。`execution_id` 仍 NOT NULL。
5. `DELETE FROM outbound_subscription WHERE event = 'digest.daily'`。
6. `DROP TABLE notification`。
7. `DROP TABLE user_digest_preference`。

不改表名 `user_inbox_preference`。不做历史收件箱或摘要数据迁移。不改 `outbound_delivery`。

## 6. 后端实现

### 6.1 偏好

- 新建偏好读写，挂到 `notification/task/preference.routes.ts`（或同目录新文件，由 `registerTaskNotificationPreferenceRoutes` 一并注册）：
  - `GET /v1/user-preferences/notification-events`
  - `PUT /v1/user-preferences/notification-events`
- 请求体 11 个布尔字段；缺省字段保持当前值；非布尔拒绝。
- GET 无行返回 §4.2 默认值。
- `InboxPreference` 契约删除，改为 `NotificationEventPreference`。desktop / admin 的汉化表用 `Record<keyof NotificationEventPreference, string>` 或等价穷尽映射。
- 删除 `registerInboxRoutes` 及全部 `/v1/inbox` 处理函数。
- 删除 `registerDigestRoutes` 及全部 `/v1/digest` 处理函数。

### 6.2 任务类门控

`TaskNotificationDeliveryService.prepare` 与 `prepareEscalation` 注入事件偏好读取。开关关闭时返回 `null`，不落行。单测覆盖：总开关开但场景开关关 → 不落行；场景开关开 → 行为与现在一致。

### 6.3 运维投递

- `OpsEventNotifyService` 复用现有 `DeliveryStore.insert` 与渠道密文快照。
- 调度器发送运维行时走新的卡片 / 文本构造，不走 `phaseOfDelivery` 的失败兜底，也不走 `buildTaskNotificationText` 的失败回退。
- 各域原来的 inbox notifier 改为 ops notifier，装配层改 `create-app.ts`、`app-openapi-services.ts`、`app-session-services.ts`、`app-harness-engine.ts`、`app-routes.ts`、`app-lifecycle.ts`。
- `LocalToolExecutor`、`ToolDispatcher` 去掉 inbox recorder。审批 / 提问的 `prepareEscalation` 与抑制逻辑保留。
- 提问派发点在现有 `recordQuestionPending` 位置改为直接调用 `outboundSubscriptionService.dispatchQuestionPending`。出站失败只 warn，不阻断提问等待。飞书无进度卡且用户离线而跳过提问的现有分支保持不派发。
- `OpenApiCallLogService` 的 deps 字段从 `inbox` 改名为 ops notifier，flush 路径一起改。

### 6.4 摘要拆除与收件箱清理

- 删除整个 `backend-ts/src/digest/` 及全部 digest 测试。
- `app-openapi-services.ts` 去掉 DigestRepository / DigestService / DigestScheduler 的构造与 `digestScheduler.start()`，返回值不再带 `digestService` / `digestScheduler`。
- `create-app.ts`、`app-routes.ts` 去掉 digest 注入与路由注册。
- `OUTBOUND_EVENTS` 改为 `['task.completed', 'task.failed', 'question.pending']`。删除 `dispatchDigest`、测试事件 `digest.daily` 分支，以及相关单测。
- 删除 `InboxCleanupScheduler` 及其在 `app-lifecycle.ts` 的启停，以及 `create-app.ts` 的 `inboxCleanupStore`。
- `task_notification_delivery` 现有历史清理继续覆盖运维行。

### 6.5 删除清单

删除整个 `backend-ts/src/inbox/`、整个 `backend-ts/src/digest/`，以及所有 inbox / digest 测试。编译期应能扫出残留引用。同步改 `logic-bug-review-2026-11-19.spec.ts` 等跨域用例里对 inbox / digest 的引用。

## 7. 前端实现

### 7.1 设置页 `NotificationSettingsView.vue`

- 删除「站内收件箱」分区、系统通知开关、「保存收件箱设置」。
- 删除「每日运营摘要」分区及其偏好读写、试发、出站订阅探测。
- 在通道配置下方新增「推送场景」：11 个开关，文案用场景名。该分区在通道总开关关闭时仍渲染。
- 每个开关变更后立即 `PUT` 保存；失败回滚并提示。
- 页头说明改为：开启消息通知并配好渠道后，按下方场景开关推送；关闭总开关后全部不推送。
- 「等待审批时闪烁任务栏」保留。

### 7.2 拆除收件箱 UI

删除：

- `InboxDrawer.vue`、`DigestDetailDialog.vue`、`digest-payload.ts` 及对应测试
- `stores/inbox/`
- `composables/useInboxSystemNotify.ts` 及测试
- `api/index.ts` 中 7 个收件箱函数，以及 digest 偏好 / 试发函数
- `TopNav.vue` 头像菜单「站内收件箱」与抽屉挂载
- 命令面板 `open-inbox`（`useCommandRegistry.ts` 与 `command-palette.test.ts`）
- `useStreamWS.ts` 的 `inbox_updated` 分支与重连拉未读数
- `OpenApiView.vue` 出站事件下拉中的 `digest.daily`

新增：`UsageBell` 处理 `usage=budget`。

### 7.3 Electron

删除 `main.cjs` / `preload.cjs` / `electron.d.ts` 中的 `desktop-notify`、`desktop-notification-click`、`desktop-badge`，以及 macOS `setBadgeCount`。同步删 `mainShell.test.cjs`、`mainShellHarness.cjs` 相关用例。托盘、快捷键、开机自启不改。

## 8. 契约、CLI 与文档

- 删除 `shared/contracts/src/inbox.ts` 及 `index.ts` 导出。
- 新增 `NotificationEventPreference`。
- `skills/mao-cli/lib/commands/pref.js` 增加 `notification-events get|set`，11 个字段均可用 `--task-completed` 这类开关参数修改；`set` 至少提供一个字段。
- 删除 `lib/commands/digest.js`，`cli.js` 去掉 digest 模块注册与帮助文案。
- `lib/commands/open.js` 的事件白名单去掉 `digest.daily`。
- 删除 `reference/inbox.md`、`reference/digest.md`，`SKILL.md` 去掉收件箱与每日摘要入口。
- 更新 `reference/pref.md`、`desktop.md`、`open-api.md`、`electron.md`（系统通知 / 角标）、`business_process.md`，以及 budget / open-api / scheduled-task / signal-watcher 里「写入收件箱」的句子，改为「按消息通知开关推送到用户渠道」。`desktop.md` 删除「每日运营摘要」小节。
- 仓库 `README.md` 若仍写收件箱或每日摘要，改为消息通知与运维推送说明。
- 新增 `changelog/unreleased/2026-12-23-ops-event-im-push.md`。
- Playwright：`tests/desktop.spec.ts` 删除收件箱用例，补设置页 11 开关、头像菜单不再出现收件箱、设置页不再出现每日运营摘要；`tests/desktop-inbox-badge.spec.ts` 整文件删除或改为断言无收件箱入口、无角标请求。

## 9. 实现步骤

按这个顺序做，保证中间态可编译、可回滚代码（删表除外）：

1. 写迁移：偏好加列 / 改默认、投递表放宽；**先不 DROP** `notification` / `user_digest_preference`，也先不删 `digest.daily` 订阅，便于本地对照。
2. 落地事件偏好服务、新 REST、契约类型。
3. 任务类投递加上 4 个场景开关，补单测。
4. 实现 `OpsEventNotifyService` 与卡片 / 文本，改调度器相位分支。
5. 替换 6 个运维挂点；微信超窗改为门控后的降级推送。
6. 把 `question.pending` 出站从 inbox 挪到提问派发点。
7. 停掉并删除 digest 域、digest 路由、`digest.daily` 出站生产与白名单。
8. 桌面设置页去掉收件箱与摘要分区，补预算 query、CLI。
9. 删除 desktop / Electron 收件箱代码。
10. 删除 backend inbox 域与全部注入。
11. 迁移补上删除 `digest.daily` 订阅、`DROP TABLE notification`、`DROP TABLE user_digest_preference`。
12. 文档、changelog、E2E。
13. 验证：`cd backend-ts && npm test`；`cd desktop && npm run build`；`cd admin && npm run build`（确认无 contracts 残留引用）。

同一版本上线时，步骤 1 与 11 合并进最终迁移文件。步骤 7 必须在步骤 11 之前完成。

## 10. 验收

| 场景 | 期望 |
|---|---|
| 用户已开飞书通知，哨兵自动停用，哨兵开关开 | 飞书收到运维卡片；库中无 `notification` 表、无 `user_digest_preference` 表；`GET /v1/inbox` 与 `GET /v1/digest/preferences` 为 404 |
| 通道总开关关闭 | 11 类场景都不外推；设置页仍能改 11 个开关 |
| 关闭「任务失败」开关，任务失败 | 不发失败 IM；任务完成开关不受影响 |
| 关闭「预算提醒」，预算越线 | 不发 IM |
| 开放调用失败保持默认关 | 不发 IM；用户打开开关后，下一桶失败才发 |
| 桌面端在线且未开「在线也推送」 | 任务完成 IM 仍抑制；同时发生的预算提醒仍立即推送 |
| 定时任务暂停后用户重新启用，再次自动暂停 | 再收到一条 IM |
| 同一预算同一自然月再次越线 | 不重复推送 |
| 微信超窗且开关开 | 只收到一条带超窗说明的回复原文，没有第二条运维卡片 |
| 微信超窗且开关关 | 不发降级原文 |
| 微信非超窗发送失败 | 仍降级推送原文，不受超窗开关影响 |
| 入站微信回复失败 | 仍走原降级推送，不受超窗开关影响 |
| 打开「设置 → 消息通知」 | 无「每日运营摘要」分区 |
| 开放接口创建出站订阅 | 事件列表无 `digest.daily`；`task.completed` 等仍可创建 |
| 升级前已有 `digest.daily` 订阅 | 升级后该订阅行不存在；其它事件订阅仍在 |
| 打开 `/?usage=budget` | 用量抽屉打开并停在预算 Tab，随后 query 被清掉 |
| 打开旧头像菜单 | 无「站内收件箱」；命令面板搜不到收件箱 |
| macOS Dock | 不再出现收件箱未读角标 |
| `mao pref notification-events set --budget-warn false` | 预算开关关闭 |
| `mao digest get` | 未知模块 |
| 回归 | backend 测试通过，desktop / admin `npm run build` 通过 |

## 11. 落地清单

- [ ] 迁移：偏好列、投递表、删除 `digest.daily` 订阅、DROP `notification`、DROP `user_digest_preference`
- [ ] `NotificationEventPreference` 契约；删除 inbox 契约
- [ ] `GET/PUT /v1/user-preferences/notification-events`
- [ ] 任务完成 / 失败 / 提问 / 审批按场景开关门控
- [ ] `OpsEventNotifyService` + 6 个运维挂点 + 幂等键 + `execution_id` 填值
- [ ] 运维卡片 / 文本 / 深链；调度器不再把运维相位渲染成任务失败
- [ ] 微信超窗合并进降级推送，并由超窗开关门控；入站失败路径不读该开关
- [ ] `question.pending` 出站改挂提问派发点
- [ ] 删除 digest 域、digest 路由、调度器、`digest.daily` 出站
- [ ] 删除 backend `inbox/` 域、路由、清理任务、全部注入
- [ ] 设置页 11 开关；去掉收件箱与每日摘要分区
- [ ] 删除 desktop 收件箱 UI / store / WS / 命令面板入口 / digest API
- [ ] 开放接口页去掉 `digest.daily` 选项
- [ ] 删除 Electron 系统通知与 Dock 角标
- [ ] 桌面支持 `?usage=budget`
- [ ] `mao pref notification-events get|set`；删除 `mao digest`
- [ ] 更新 mao-cli / README / changelog 碎片
- [ ] 更新 Playwright 收件箱用例（含 `desktop-inbox-badge.spec.ts`）
- [ ] `backend-ts` 测试、`desktop` 与 `admin` 的 `npm run build`

## 12. 风险与回退

| 风险 | 对策 |
|---|---|
| 未配通道的用户再也收不到运维事件 | 设置页写明触达前提；这是 D2 的既定口径 |
| 任务类 IM 新增场景开关后，用户关掉开关会少收通知 | 存量任务 / 提问 / 审批开关一律置开，避免继承旧收件箱关闭值 |
| 运维行 `session_id` 为空或 kind 超过 16 字导致插入失败，或被渲染成任务失败 | 迁移放宽列；补齐 `execution_id`；`phaseOfDelivery`、卡片、文本对运维 kind 单测覆盖 |
| 摘要废弃后，依赖 `digest.daily` 的外部系统再也收不到日报 | 设置页与开放接口文档写明该事件已下线；迁移删除存量订阅，避免继续显示一条永不触发的订阅 |
| 删表后无法回查收件箱或摘要偏好 | 同一版本直接 DROP；需要留底由运维上线前自行导出 |
| 漏接某个原 inbox 挂点 | 删除 inbox 域后 TypeScript 编译失败即暴露；单测覆盖 6 个运维挂点与微信超窗 |
| 回退 | 代码可回滚；`notification` 与 `user_digest_preference` DROP、以及 `digest.daily` 订阅删除均不可逆。回退后即使恢复代码，历史收件箱条目、摘要偏好和这些订阅也已不在 |
