# 提案：废弃并移除收件箱

> 收件箱入口已被刻意弱化（顶栏铃铛已移除，仅头像菜单深藏）、使用量极低。核心问题是有一批**运维级事件仅靠收件箱触达属主**（预算告警、定时任务暂停、哨兵/触发器/Token 停用、微信超窗），废弃前必须先补齐这些事件的 IM 推送出口。本提案将两件事合并为一个完整交付：先接通运维事件的 IM 推送，再拆除收件箱的全部代码。

- 状态：已立项
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：大（约 4-5 人日；1 次迁移（DROP notification 表）；backend 新建 OpsEventNotifyService + 六个挂点 + 拆除 inbox 域；desktop 移除 InboxDrawer / store / composable / API + 更新通知设置页；contracts 删除 inbox 类型；mao-cli 文档更新）
- 关联：`backend-ts/src/inbox/`（整体移除）、`notification/task/`（新增 ops 落行）、`desktop/src/components/inbox/`、`desktop/src/stores/inbox/`、`desktop/src/composables/useInboxSystemNotify.ts`、`desktop/electron/main.cjs`（badge + 系统通知链路）、`shared/contracts/src/inbox.ts`、`backend-ts/db/migration/`（DROP notification 表）

## 1. 背景

| 现状 | 问题 |
|---|---|
| 顶栏铃铛已移除，收件箱仅藏在头像菜单 | 用户几乎不打开；使用量极低 |
| 六类运维事件仅写收件箱，无 IM/邮件出口 | 收件箱一旦废弃即静默失败 |
| `user_inbox_preference` 事件开关同时覆盖六类运维事件 | 可复用为 IM 推送的事件级门控，不需要新建偏好机制 |
| `DigestDetailDialog` 仅挂在 `InboxDrawer` 内部 | 每日摘要详情随收件箱消失，摘要出站订阅/CLI 不受影响 |

六类仅靠收件箱触达的运维事件：

| 事件（InboxKind） | 偏好开关 | 默认值 |
|---|---|---|
| BUDGET_WARN | budgetWarnEnabled | 开 |
| OPEN_API_CALL_FAILED | openApiCallFailedEnabled | 关 |
| SCHEDULED_TASK_PAUSED | 无（始终） | 始终 |
| TRIGGER_DISABLED | 无（始终） | 始终 |
| WATCHER_DISABLED | 无（始终） | 始终 |
| TOKEN_DISABLED | 无（始终） | 始终 |
| WEIXIN_REPLY_WINDOW_CLOSED | 无（始终） | 始终 |

## 2. 目标 / 非目标

**目标**

1. **运维事件接入 IM 推送**：新建 `notification/ops/ops-event-notify.service.ts`，复用 `task_notification_delivery` 落行 + `WebhookDeliveryScheduler` 调度，将七类运维事件接入用户已配置的 IM/邮件渠道；事件级门控复用 `user_inbox_preference` 现有开关（`isKindEnabled` 逻辑迁移至推送层）；未配置渠道一律不发送。
2. **移除 backend inbox 域**：删除 `inbox.service.ts`、`inbox.routes.ts`、`inbox.repository.ts`、`inbox.cleanup.ts`、`inbox/types.ts` 及其在 `create-app.ts`、`app-session-services.ts`、`app-openapi-services.ts`、`app-harness-engine.ts`、`app-routes.ts` 中全部注入与调用点。各事件原 `inboxService.record*` 调用替换为 `opsEventNotifyPort` 或直接删除（TASK/QUESTION/APPROVAL 已有任务终态推送管道覆盖，SUBAGENT_DONE/DAILY_DIGEST 见非目标）。
3. **迁移 `user_inbox_preference` 语义**：表保留，角色从「收件箱写入门控」变为「IM 推送事件门控」；删除 `systemNotifyEnabled` 列（桌面系统通知链路随收件箱一并移除）；`InboxPreference` 契约类型随 inbox 域一并删除，偏好 API 路由迁入 `notification/task/preference.routes.ts`（扩展现有偏好路由或合并）。
4. **移除 desktop inbox 相关代码**：`InboxDrawer.vue`、`DigestDetailDialog.vue`、`stores/inbox/`、`composables/useInboxSystemNotify.ts`、`api/index.ts` 收件箱接口（7 个函数）、命令面板 `open-inbox` 条目、`TopNav.vue` 头像菜单「站内收件箱」项与 `inboxDrawerVisible` 状态、`useStreamWS.ts` 的 `inbox_updated` 分支。
5. **移除 Electron 收件箱管道**：`main.cjs` 的 `desktop-notify` / `desktop-notification-click` / `desktop-badge` IPC handler；`preload.cjs` 对应桥接；`electron.d.ts` 相关类型声明；macOS dock 角标（`setBadgeCount`）随之关闭。
6. **更新通知设置页**（`NotificationSettingsView.vue`）：移除「站内收件箱」总开关行与「保存收件箱设置」按钮；保留各事件 toggle（文案从「xxx 通知」统一改为「IM 推送：xxx」）；整块 Section 改标题为「消息推送」。
7. **移除 contracts inbox 类型**：`shared/contracts/src/inbox.ts` 整文件删除，`index.ts` 移除导出；前端 `stores/inbox/inbox-kind-contract.regression.test.ts` 随之删除。
8. **数据库**：新迁移 DROP TABLE `notification`（inbox 存储表）；`user_inbox_preference` 表保留（偏好门控延用），迁移 DROP COLUMN `system_notify_enabled`。
9. **mao-cli**：删除 `skills/mao-cli/reference/inbox.md`，从 `SKILL.md` 移除该条目；`digest send-now` 的语义说明去掉「写入收件箱」描述，改为「写入每日摘要记录 + 触发出站订阅（若启用）」。

**非目标**

- 不新建收件箱替代品（无「通知中心」、无单独通知页面）。
- SUBAGENT_DONE 不接 IM 推送（属任务流事件、偏好默认关、使用量低；废弃后该事件静默，可后续单独评估）。
- DAILY_DIGEST 不接 IM 推送（摘要六板块结构化内容不适合卡片承载）；`DigestDetailDialog` 随收件箱删除，用户通过出站订阅推到外部 IM 查看摘要详情；`mao digest get/set/send-now` CLI 与出站订阅不受影响。
- 不移除 `user_digest_preference` 与每日摘要的 `/v1/digest` 路由。
- 不改任务终态/审批/提问的现有 IM 推送逻辑（`task_notification_delivery` 路径不动）。
- 不改 admin 端（无收件箱视图）、android（无收件箱）。

## 3. 方案设计

### 3.1 运维事件 IM 推送（先行，扫清依赖）

新建 `notification/ops/ops-event-notify.service.ts`：

```
notifyOpsEvent({ kind, userId, title, detail?, sessionId?, eventKey })
  1. preferenceService.findEnabled(userId) → null 返回（渠道未配置/未启用不落行）
  2. isKindEnabled(userId, kind) → false 返回（复用迁移后的偏好逻辑；无专用开关的 kind 始终 true）
  3. store.insert({
       eventKey,            // 幂等键，格式见下
       userId, sessionId,
       terminalPhase: 'OPS',
       channel, webhookCiphertext,
       titleSnapshot: clip(title,255),
       failureReason: clip(detail,500),
       status: PENDING, nextRetryAt: now+10s, attemptCount: 0
     })
  4. 捕获 Duplicate → 静默返回
```

**event_key 口径**（幂等粒度）：
- `ops:budget-warn:{userId}:{yyyy-MM}` — 当月一次，避免 BLOCK 反复落行
- `ops:scheduled-paused:{taskId}` — 每次停用一条
- `ops:watcher-disabled:{watcherId}` / `ops:trigger-disabled:{triggerId}` / `ops:token-disabled:{tokenId}` — 各实体一次
- `ops:weixin-window:{sessionId}:{executionId}` — 每次发送失败一条

**OPS 相位在卡片构造**：`feishu-notification-card.ts` 的 `TaskNotificationPhase` 增 `OPS`；卡片头部标注「运维事件」；正文段：事件标题 + 详情摘要（≤300 字）+ 处置链接（有 sessionId 给任务深链，纯实体事件给 `/settings/` 对应页）。

### 3.2 偏好迁移

`user_inbox_preference.system_notify_enabled` 列弃用（新迁移 DROP COLUMN）；其余列（`task_completed_enabled`、`question_pending_enabled`、`approval_pending_enabled`、`subagent_done_enabled`、`budget_warn_enabled`、`open_api_call_failed_enabled`）保留，语义从「收件箱写入门控」扩展为「IM 推送事件门控」。

偏好读写 API 路由从 `inbox.routes.ts` 迁移至 `notification/task/preference.routes.ts`（新增两个端点或合并现有），路径保持 `/v1/inbox/preferences`（向前兼容，desktop 偏好页不改 URL），后续版本可重命名。

### 3.3 移除顺序

1. 新建 `OpsEventNotifyService`，各域挂点替换 `inboxService.record*` 为 ops 通知调用（同一位置，双写过渡期可并行一个 commit）。
2. 删除 `InboxService` 全量写入路径（`recordTaskTerminal` 等），保留 `getPreferences` / `savePreferences` / `isKindEnabled` 供偏好迁移过渡。
3. 偏好 API 迁入 `notification/task/preference.routes.ts`，从 `inbox.routes.ts` 移除。
4. 完整删除 `inbox/` 域（服务、仓库、路由、cleanup、类型）及全部注入点。
5. 新迁移：DROP COLUMN `system_notify_enabled`，DROP TABLE `notification`。
6. 移除 desktop inbox 代码（Drawer、store、composable、API、TopNav 入口、命令面板、WS 分支、Electron IPC）。
7. 更新 `NotificationSettingsView.vue`（见 §2 目标 6）。
8. 删除 `shared/contracts/src/inbox.ts`。
9. 更新 mao-cli 文档。

## 4. 改动面（预估）

| 层 | 改动 | 量级 |
|---|---|---|
| backend 新增 | `notification/ops/ops-event-notify.service.ts` + 七个挂点 + feishu-notification-card OPS 相位 | ~200 行增 |
| backend 删除 | `inbox/` 整目录（service/repo/routes/cleanup/types）+ 各注入点 + `create-app.ts` 装配 | ~800 行删 |
| backend 迁移 | 偏好路由迁入 `notification/task/preference.routes.ts` | ~40 行改 |
| backend DB | 新迁移：DROP COLUMN + DROP TABLE | ~10 行 SQL |
| backend 测试 | ops 新增 ~150 行；inbox 存量测试整体删除 | 增减抵消 |
| desktop 删除 | InboxDrawer / DigestDetailDialog / stores/inbox / useInboxSystemNotify / api 收件箱接口 / TopNav 入口 / useStreamWS inbox_updated 分支 / 命令面板条目 | ~700 行删 |
| desktop 改 | NotificationSettingsView（移除 inbox 块、改文案）+ Electron main/preload（移除 badge/notify IPC）| ~80 行改 |
| contracts | inbox.ts 整文件删除 + index.ts 移除导出 | ~50 行删 |
| mao-cli | reference/inbox.md 删除，SKILL.md 移除条目，digest.md 改描述 | 少量 |

## 5. 验收

| 场景 | 期望 |
|---|---|
| 哨兵连续失败自动停用，用户已配飞书 Webhook | 飞书收到运维事件卡片；`notification` 表已不存在，收件箱 API 返回 404 |
| 用户偏好页关闭「预算提醒通知」 | 预算告警不写 inbox（已不存在）也不发 IM |
| 无偏好配置的用户 | 六类运维事件静默（与现状等价，收件箱无人打开） |
| 打开收件箱旧深链 / 命令面板搜「收件箱」| 路由/命令均已移除，不报 JS 错误 |
| macOS dock 角标 | 不再显示收件箱未读数（badge 已关闭） |
| 任务终态/审批/提问 IM 推送 | 行为完全不变（走 task_notification_delivery 路径） |
| `mao digest send-now` | 写摘要记录 + 触发出站订阅，不再写 inbox；不报错 |
| 通知设置页 | 仅显示「消息推送」事件 toggle，无「站内收件箱」总开关 |
| 回归 | `cd backend-ts && npm test`、`cd desktop && npm run build` 通过 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| `notification` 表 DROP 后无法回查历史 | 迁移前数据最多保留 90 天（现有 cleanup 策略），DROP 前确认无生产告警依赖该表 |
| `user_inbox_preference` 偏好路由路径 `/v1/inbox/preferences` 迁移后断联 | 路径保持不变（仅后端实现迁移），客户端零改动；后续版本再做路径重命名 |
| 运维事件挂点漏接（某路径仍走旧 inbox 调用） | 移除 inbox 域后编译器报错即可发现所有引用；单测覆盖七个挂点 |
| DigestDetailDialog 下线后用户找不到摘要详情 | 摘要出站订阅可推到 IM；`mao digest get` CLI 可查；设置页「每日摘要」section 文案补充说明 |
| 回退 | 分步骤提交；若运维事件推送出问题，ops 挂点代码回滚即可，不影响数据库；表 DROP 是不可逆操作，放最后一步、上线稳定后执行 |

## 7. 待决策点

1. **notification 表 DROP 时机**：与代码上线同一版本一起执行（已拍板，2026-12-23）。
2. **每日摘要详情入口**：不补替代入口，仅在设置页摘要 section 加一行说明「摘要详情请通过出站订阅推送到 IM 查看」（已拍板，2026-12-23）。
