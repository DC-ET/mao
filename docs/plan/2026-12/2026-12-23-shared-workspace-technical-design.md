# 技术方案：共享工作区与工作区成员（一期）

- 状态：需求已简化（2026-12-23）。需求可行，方案主路径可行。同日二次对照 `main` 补齐身份、扇出、未读预写与迁移号。
- 日期：2026-12-23
- 关联：飞书 / 钉钉群聊目录共享见 [2026-12-04-feishu-group-shared-workspace-technical-design.md](./2026-12-04-feishu-group-shared-workspace-technical-design.md)（通道会话仍仅属主可在客户端打开；本期不迁成员机制）。
- 本轮只改方案文档，不进入功能开发。

## 需求简化（2026-12-23）

原需求把读写 / 只读 / 不可见做在单条会话上，但协作对象是同一个目录。成员又能在该工作区新建会话，会话级只读挡不住改文件，不可见也挡不住从另一条会话看到同一棵目录树。权限叠了工作区角色、会话创建人、会话权限、操作人四层，实现分支多，隔离并不成立。

本期改成一条规则：**加入共享工作区的人，共用这个目录和其中全部会话。**

拿掉的需求：

- 会话级读写 / 只读 / 不可见
- 创建会话时选择「其他成员的权限」
- 工作区默认会话权限
- 创建后冻结会话权限
- 管理员打开不可见会话、创建人绕过只读这类例外
- 只读成员不能发言 / 改文件 / 审批的整套前端分支

保留的需求：

- 创建共享工作区、添加成员、管理员 / 成员两级角色
- 成员都能看见并协作全部会话
- 按人未读、按人收藏
- 打开中的会话实时同步
- 执行身份、预算、Git 凭证跟当前操作人

顺手收紧的实现口径：

- 容器挂载只看「当前仍是成员」，不再要求该 Agent 下已有可读会话
- 一期共享会话不绑定定时任务 / 信号哨兵 / OpenAPI，避免再留一套「仅创建人可绑」
- 提升边路仅边路创建人或管理员可做，新主会话创建人仍是原边路创建人

## 评审结论（2026-12-23）

**需求可行。** 多人共用一个云端目录、在客户端打开同一批会话协作，可以建立在现有 CLOUD 执行、通道群目录、运行身份 `executionUserId`、按会话工作区挂载之上。LOCAL 工作区在用户自己的机器上，本期不做共享。不迁移飞书 / 钉钉、不把个人项目转共享、不做删除 / 退出，都是范围选择。

**方案主路径可行。** 共享目录放在 `{workspaceRoot}/shared-workspaces/{id}/`、会话仍用 `session.user_id` 表示创建人、成员身份走统一判定、执行身份改发言人、流式事件改按订阅者扇出，这几条与现网约束一致。

对照当前 `main` 后，原稿有几处会让功能落空、串身份或越权，已在正文修正：

1. 容器附加挂载现在按 `session.user_id + agent_id` 取目录。成员 B 去跑成员 A 创建的会话时，B 的容器根本列不到这个共享目录，Docker 模式会直接失败。
2. `project_key` 若继续取路径末段，会得到数字 id，和 `{userId}/{sessionId}` 临时目录撞键，项目记忆会串。
3. 「总是允许」现在要求审批人等于会话属主，规则也写到属主名下。共享后其他成员点了不会落规则，或错误落到创建人。
4. 重试、压缩、队列崩溃恢复、审批 / 云端审批身份、发送文件下载、若干旁路属主判断原稿没写全。
5. 前端分组键、空工作区、队列 VO、乐观回显，原稿只写了原则。

同日二次对照后又补上这些会直接做错的点：

6. 最新迁移已是 `V256__ops_event_im_push_drop_inbox.sql`，不能再写 V256。
7. 「总是允许」幂等按 `(session_id, rule_type, rule_value)` 查重，不含 `user_id`。成员 A 先点过后，成员 B 再点同一条会静默跳过，B 自己的规则落不下去。
8. MCP 今天明确绑会话属主。成员 B 发言会加载创建人 A 的 MCP 与凭据。
9. 云端审批门读的是 `invocation.userId`（会话属主），不是 `executionUserId`。
10. 任务终态通知、预算 WARN、`session_status` / `session_list_update` 发给 `session.userId`。只改执行身份，通知仍打到创建人，其他正在看的成员收不到终态。
11. 崩溃恢复 listener、通知、收尾 `autoConsumeQueue` 用的是 `snapshot.userId`。
12. `WsStreamingEventListener.send` 只 `registry.send(单用户)`。只改订阅校验不够。
13. 新会话 / 分叉 / 提升若只靠缺省 `last_read_message_id = 0`，其他成员会把复制来的历史整段算成未读。
14. `saveMessage` 没有发送人参数；`task-terminal` 仍按属主投递终态事件。
15. 分组展开 `SessionGroupKey.applyFilter` 没有 `SHARED:{id}` 分支。
16. 工作区环境变量创建接口不校验路径归属。共享目录路径一旦被成员猜到，就能给该路径写自己的变量；这与现网「知道路径就能写」同一口径，但共享会话抽屉必须能配，且不得读到别人的值。

残留风险（接受，不在本期消除）：同一共享目录上多个会话可以同时跑，文件和 Git 可能互相覆盖，与现有通道群目录同一口径。host 模式文件工具仍允许绝对路径直达工作区外，本期不借这次收紧。被移出成员刷新前仍可能停在已打开页面上。任一成员可停止他人触发的执行。浏览器直播同一会话同时只能有一路，两人同时注入输入会互相覆盖。创建人账号被禁用且没有其他管理员时，工作区无法再加人。未打开该会话的成员不会收到新消息推送，侧边栏等下次拉取。

## 0. 决策记录

| # | 决策点 | 定稿 |
|---|---|---|
| D1 | 项目键 | 共享会话 `project_key` 固定为 `shared-workspace-{id}`，禁止 `deriveProjectKey` 取路径末段 |
| D2 | 分组键 | 前后端都先认 `shared_workspace_id`，键为 `SHARED:{workspaceId}`，不得掉进「临时工作区」。`SessionGroupKey.applyFilter` 必须能按该键展开 |
| D3 | 容器挂载集合 | 查询改为「当前仍是该工作区成员」，不能只查 `session.user_id = 容器用户`。预挂范围与通道同一口径：该 `(user, agent)` 下该用户能访问的共享会话工作区。成员 B 首次运行成员 A 创建的会话、自己在该 Agent 下还没有会话时，靠 `ensureWorkspaceMounted` 按需并入。刚加入、尚未打开任何会话时，容器不必预挂；文件浏览走 REST |
| D4 | 执行身份 | 发送、重试、编辑重发、压缩、继续 / 忽略、队列消费，一律用**本次操作人 / 入队人**作 `executionUserId`。崩溃恢复用 `lastRuntimeUserId` |
| D5 | 审批规则 | 「总是允许」写成**当前审批人**自己的 SESSION 规则；匹配继续用 `executionUserId ?? userId`。幂等查重改为 `(session_id, user_id, rule_type, rule_value)`。云端审批身份跟发言人：`cloudApprovalGate.check` 必须传 `runtimeUserId` / `executionUserId`，禁止继续传 `invocation.userId`（会话属主） |
| D6 | 定时任务 / 哨兵 / OpenAPI | 一期共享会话不支持绑定。个人会话和通道会话口径不变 |
| D7 | 嵌入 | `source=embed` 不得带 `sharedWorkspaceId`。嵌入浮窗不出现共享工作区入口 |
| D8 | 未读落库 | 共享会话不写 `session.unread`。`session_status.unread` 对共享会话固定为 false，客户端改看自己的 `unreadCount`。正在看该会话的成员推进自己的 `last_read_message_id` |
| D9 | 已读预写 | 加入工作区时，为当时已有会话写入 `session_user_state`，`last_read_message_id` 取该会话当前最大消息 id。此后任意共享会话创建（含空会话、边路、分叉、提升）时，为当时全部成员同样预写；创建人自己也写。禁止靠缺省 0 |
| D10 | host 沙箱 | 不借本期把 host 模式文件工具收成工作区沙箱。隔离靠 REST 成员校验；Docker 靠挂载 + 会话 workspace 为有效根。host 模式文件工具的 `toolUserId` 仍改走 `runtimeUserId`，避免附件和运行时目录落到创建人目录 |
| D11 | 经验库 | 仍把 `团队经验` 符号链接挂到共享目录根。换 Agent 时重指，与今天同一用户多会话复用项目目录相同。并发不同 Agent 互相覆盖，接受 |
| D12 | 终端 | 成员各自开自己的云端终端，不把 A 的 PTY 交给 B |
| D13 | 旁路鉴权 | 技能包下载、有效环境变量、点踩、发送文件、浏览器回放 / 直播，共享会话一律走成员判定 |
| D14 | 错误信封 | 继续 `BusinessException` + HTTP 200 业务信封。非成员统一当「无权」或「不存在」，不新造 REST 404 |
| D15 | 管理后台 | 不改。管理端会话排查仍按 `session:read` 跨用户查看 |
| D16 | 会话权限 | 不做会话级读写 / 只读 / 不可见。成员对工作区内全部未删除会话一律可协作 |
| D17 | MCP | 共享会话的 MCP 清单、加载模式、凭据跟本次 `runtimeUserId`，不沿用通道群「MCP 绑 owner」的已知缺口 |
| D18 | 运行模式 | Docker / host 判定跟发言人 `runtimeUserId`（现网 `enabledFor(routeUserId)` 已按运行身份）。成员之间运行模式可以不同，同一共享会话先后两轮可以进不同执行面 |
| D19 | 终态投递 | 任务结束通知、预算 WARN、外推跟本次发言人（`lastRuntimeUserId ?? 操作人`）。`session_status` / `session_list_update` 对共享会话扇出给仍是成员的订阅者 |
| D20 | 未读展示 | 共享会话行显示该主会话树的未读消息数；分组角标显示有未读的主会话数。个人会话继续用圆点 |
| D21 | 正在查看 | 以该用户对该 `sessionId` 的 WS 订阅为准。打开会话会 subscribe，离开会 unsubscribe。不另造「页面打开」状态 |
| D22 | 工作区环境变量 | 仍按 `(user_id, workspace_path)` 各管各的。共享会话检查器抽屉继续用 `session.workspace` 配置自己的变量。执行注入跟发言人。不把共享目录加进「我的工作区」 |
| D23 | Git 提交说明 | 生成提交说明的 LLM 用量记到当前操作人，不记到会话创建人 |

## 1. 目标与范围

把「多人共用一个工作区目录、在会话里协作」做成客户端能力。一期只做客户端创建的共享工作区，飞书 / 钉钉群聊仍走现有通道工作区，二期再迁到这套成员机制。

### 做什么

- 任意登录用户可创建共享工作区，创建人成为管理员，再从本实例用户中添加成员。
- 成员分管理员、成员。管理员可管理成员、改共享名称。
- 成员都能看见该工作区的全部会话，都能新建会话、打开会话、发言、审批、改文件和 Git。
- 共享工作区使用按人计算的未读数和收藏。个人会话的未读、收藏不变。
- 打开中的会话实时同步其他成员的发言和 Agent 回复。

### 不做什么

- 不做会话级读写 / 只读 / 不可见，也不做工作区级只读成员。
- 不迁移飞书、钉钉群聊，不改变现有通道会话「仅属主可在客户端打开」的行为。
- 不把个人项目转成共享工作区，不支持从 Git 仓库直接克隆出整个共享工作区。
- 不提供删除共享工作区、退出工作区。
- 不做 LOCAL 共享工作区。
- 不改个人会话的未读规则（仍是任务结束时的未读标记）。
- 不新增通知。不提供工作区级文件管理入口，「我的工作区」总览不列出共享目录。
- 不新增 mao-agent 的共享工作区管理命令。已有会话接口若被调用，仍走同一套服务端鉴权。
- 安卓壳不改；安卓继续加载桌面 Web。
- 共享会话一期不绑定定时任务、信号哨兵、OpenAPI（D6）。嵌入浮窗不创建、不展示共享工作区（D7）。不改管理后台会话排查（D15）。不借本期收紧 host 模式文件工具绝对路径（D10）。
- 不在本期处理「Agent 按角色可见」。若后续上线，共享会话打开 / 发言是否再校验 Agent 可见性另案。

## 2. 现状

- 云端项目在 `{workspaceRoot}/{userId}/projects/`。文档里的「共享云项目」只表示同一用户的多个会话复用目录，不是跨用户共享。前端 `isSharedCloudProject` 只认路径含 `/projects/`，与本期共享工作区不是同一概念。未指定项目时，CLOUD 会话落到 `{workspaceRoot}/{userId}/{sessionId}`。
- 会话归属是 `session.user_id`。列表、详情、消息、文件、Git、终端、分享、WS 订阅、归档、删除都要求调用人等于属主。非属主多数返回「无权操作该会话」；文件、浏览器回放、技能同步、点踩用「无权访问该会话」；定时任务 / 哨兵 / OpenAPI 把越权伪装成「会话不存在」。实现时不要假设全入口同一句文案，但共享会话必须改走统一判定。
- 飞书 / 钉钉群会话的目录是共享的，但 `session.user_id` 仍是创建人。其他人可以在群里触发执行，客户端打不开这条会话。运行身份是 `executionUserId ?? session.userId`，技能、记忆、用量跟发言人；权限、列表仍认属主。用量记账口径是 `executionUserId ?? session.userId`，不是 `runtimeUserId`。MCP 仍绑属主，代码里标成已知缺口。
- 桌面 WS 发送走 `executeFromEvent`，没有传入 `executionUserId`，非属主即使被放行，也会按会话属主身份执行。WS 重试同样不传 `lastRuntimeUserId`。`requireOwnedSession` 要求 `session.userId === userId`。
- 流式事件用 `registry.send(userId)` 发给某一个账号的全部连接。`WsStreamingEventListener` 构造时记下单个 `userId`，之后所有 delta / 工具 / 终态都只发给这个人。订阅关系记在 `userId → sessionIds`，但 `send()` 本身不按订阅过滤。没有 `sessionId → 订阅用户` 反查。
- 消息表没有发送人列，只有 `metadata`。`saveMessage` 也不接收发送人。队列行已有 `user_id`，但 `toQueueMessageVO` 不返回它；队列消费用的是收尾传入的 `userId`，不是队列行上的入队人。
- 未读是 `session.unread` 单标记，任务进入终态时置位。`task-terminal.service` 的 `session_status.unread` 也按这个口径。收藏是 `session.is_favorite`。两者都挂在会话行上，无法按人区分。前端未读是圆点，不是数字。
- 预算准入按 `session.userId` 检查。终态预算 WARN 也按 `session.userId` 结算。界面 Git 写操作取 `session.userId` 的凭证；Git 提交说明 LLM 用量记 `session.userId`。`GitTokenResolver.resolveForSession` 允许属主或 `lastRuntimeUserId`。
- 云端审批门 `cloudApprovalGate.check` 传入 `invocation.userId`，而 agent-loop 里这个字段是 `context.userId`（会话属主）。用户缺失时再回查 `findOwnerIdBySessionId`。
- 任务结束通知 `delivery.service` 读 `session.userId` 的偏好，收件人也是属主。
- 崩溃恢复用 `snapshot.userId` 构造 listener、通知客户端，收尾 `autoConsumeQueue(sessionId, userId)` 也传属主。执行本身已传 `lastRuntimeUserId`。
- 容器只把本人用户根挂进容器。用户根之外的会话目录，只有通道工作区会被附加挂载。`sessionWorkspacesOf`、`container-registry.ts` 的通道过滤、`ContainerMountPlanner.planSessionWorkspace`、`ensureWorkspaceMounted` 四处都按通道根判断。`listWorkspacesByUserAndAgent` 还要求 `user_id = 容器用户`。`assertSafe` 对 rw 挂载要求路径含 `/{userId}/`，通道目录靠 `sessionWorkspace: true` 豁免。Docker 派发已按 `runtimeUserId` 选容器。
- `assertOwnedSessionWorkspace` 允许本人用户根、本人通道私聊，或本人参与过的通道群目录。
- Docker 模式容器内 `PathSandbox` 以 `{workspaceRoot}/{userId}` 为根且 `strict: true`，有效根取会话 `workspace`。共享目录只要挂进去且 `session.workspace` 指向它，相对路径和落在该目录内的绝对路径可以工作。host 模式默认 `MAO_CLOUD_RUNTIME=host`，文件工具 `resolveLenient` 对绝对路径几乎不拦。host 模式下非 shell 工具的 `toolUserId` 仍是会话属主。
- `GET /v1/users` 需要 `user:read`，普通用户不能用它选成员。
- 创建失败回滚 `rollbackCreatedSession` 会删除会话工作区目录。共享目录不能走这条删除。用户删除会话本身不删工作区目录。
- 边路提升 `promoteSideTaskToMainSession` 要求边路属主本人操作，并把新主会话的 `user_id` 写成操作人。边路创建复制父会话 `workspace`，列表却按 `user_id = 当前用户` 过滤。分叉复制消息走 `INSERT ... SELECT`，不会自动带上新列。
- 分组键由后端 `session-group-key.ts` 与前端 `cloudGroupKey` 各自计算。`ofMode` 只把路径含 `/projects/` 或通道根的会话分到项目组，共享路径会掉进 `CLOUD:临时工作区`。`applyFilter` 没有共享组分支。`GET /v1/sessions/groups` 只从已有会话反推分组，空组不会出现。
- 「总是允许」`createSessionRuleFromAlwaysAllow` 要求审批人等于会话属主，规则 `user_id` 写成属主。`findBySessionAndValue` 按会话 + 类型 + 值查重，不含用户。匹配 `listEnabledForMatch` 已按 `user_id` 过滤。
- 工作区环境变量按 `(user_id, workspace_path)` 存储。创建接口只校验路径非空和长度，不校验路径是否属于当前用户。会话抽屉用 `session.workspace` 读写当前用户自己的变量。
- 最新迁移为 `V256__ops_event_im_push_drop_inbox.sql`。

## 3. 数据层

新增迁移 `backend-ts/db/migration/V257__shared_workspace.sql`。落地时若 main 已超过 V256，按当时最新号顺延。

### 3.1 共享工作区

```sql
CREATE TABLE `shared_workspace` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `name` VARCHAR(64) NOT NULL COMMENT '共享名称，管理员可改',
  `creator_user_id` BIGINT NOT NULL,
  `workspace_path` VARCHAR(512) NOT NULL COMMENT '绝对路径，创建后不变',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_shared_workspace_path` (`workspace_path`),
  KEY `idx_shared_workspace_creator` (`creator_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE `shared_workspace_member` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `workspace_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `role` VARCHAR(16) NOT NULL COMMENT 'ADMIN / MEMBER',
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_shared_workspace_member` (`workspace_id`, `user_id`),
  KEY `idx_shared_workspace_member_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

目录固定为 `{workspaceRoot}/shared-workspaces/{id}/`。不放在任何用户根下，也不放进 `feishu-chat` / `dingtalk-chat`。创建顺序：先插入工作区行拿到 id，再按 id 建目录并回写 `workspace_path`；建目录失败则删除该行和成员行。不初始化 Git 仓库。名称 trim 后 1–64 字，不要求唯一，界面用名称展示，身份用 id。路径由服务端拼接，禁止客户端传入。创建时对 `shared-workspaces` 根做与通道目录同类的符号链接 / 越界校验。

### 3.2 会话与消息

`session` 增加：

- `shared_workspace_id BIGINT NULL`：非空表示共享工作区会话。个人会话和通道会话保持 NULL。

不再增加 `member_access`。`session.user_id` 继续表示创建人，不改成「当前发言人」。索引补 `idx_session_shared_workspace (shared_workspace_id, status)`。

共享会话的 `project_key` 必须写成 `shared-workspace-{id}`（D1）。`PATCH` 改 `projectKey` 对共享会话拒绝。记忆侧把该前缀视为真实项目键，按**当前运行身份用户**注入 PROJECT 记忆，不在成员之间共享记忆内容。`isRobotChannelProjectKey` 不得把 `shared-workspace-` 判成渠道键。

`message` 增加 `sender_user_id BIGINT NULL`。用户消息写入发送人；助手、工具、系统消息为空。历史消息为空，展示时不标发送人。未读统计把空发送人的用户消息视为「不是当前用户发的」。`saveMessage` 增加可选发送人参数，所有写入用户消息的路径都要带上。分叉复制、边路提升的 `INSERT ... SELECT` 必须带上 `sender_user_id`。

边路任务、子代理创建时复制父会话的 `shared_workspace_id`、`workspace`、`project_key`。边路的 `session.user_id` 是开这条边路的人。子代理仍只读，访问资格沿父链看调用人是否仍是工作区成员。

共享会话禁止改 `projectKey`，也禁止把 `workspace` 改到共享目录之外。

### 3.3 按人状态

个人会话继续用 `session.unread`、`session.is_favorite`。共享工作区会话改用：

```sql
CREATE TABLE `session_user_state` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `session_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `last_read_message_id` BIGINT NOT NULL DEFAULT 0,
  `favorite` TINYINT NOT NULL DEFAULT 0,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_session_user_state` (`session_id`, `user_id`),
  KEY `idx_session_user_state_user` (`user_id`, `favorite`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

未读数不落计数器，按 `last_read_message_id` 现算，避免并发发言把计数写乱。计入未读的消息：

- 别人的用户消息；
- Agent 回复（`ASSISTANT`）；
- 不含当前用户自己发出的消息。

主会话行的未读数等于该主会话及其未归档边路任务的未读数之和。打开某条会话只推进该会话的已读位置；边路未读继续算进主会话行，直到打开该边路，或「全部已读」把当前用户这些树标为已读。

补充：

- 共享会话进入终态时不写 `session.unread`（D8）。`updatePhase` 与 `countsUnreadOnTerminal` 对 `shared_workspace_id` 非空的会话跳过。个人会话逻辑不动。
- 当前用户已订阅某条共享会话时，收到新消息后把该会话 `last_read_message_id` 推进到最新，避免自己盯着看还涨未读（D21）。
- 列表富化必须批量计算未读，禁止对每条会话各查一次消息表。消息表现有 `(session_id, deleted, created_at, id)` 索引可支撑按会话取 `id > last_read_message_id`；计数条件用 `session_id + id`。若执行计划走不好，再补 `(session_id, id)`。
- 没有 `session_user_state` 行时，视为 `last_read_message_id = 0`、未收藏。加入成员、创建会话、分叉、提升都必须按 D9 预写，不能靠缺省 0。
- 仅主会话可收藏，与现状一致。

## 4. 权限

统一入口 `resolveSharedSessionAccess(userId, session)`，替换共享会话上的属主判断。个人会话和通道会话仍要求 `session.user_id === userId`，一期不放宽。

共享会话只判一件事：调用人是不是该工作区的当前成员。是，则可协作；不是，则不可见。管理员与普通成员在会话读写上相同，差别只在成员管理和改名。

边路任务、子代理不单独存一套权限，沿父链找到主会话后，仍只看工作区成员身份。已删除会话仍按现有「不存在」处理。

| 操作 | 成员 | 管理员 |
| --- | --- | --- |
| 列表、打开、看消息、看文件、下载、看 Git、分享、看轨迹 / 活动 / 回放 / 直播画面、导出、收藏 | 是 | 是 |
| 发言、停止、改标题、改头像、改摘要、改权限档、审批、回答提问、继续 / 忽略、压缩、改 Agent / 模型、待办写入、文件写入、Git 写入、建边路、分叉、浏览器直播输入 | 是 | 是 |
| 编辑用户消息 | 仅自己发的最后一条用户消息 | 同左 |
| 归档、恢复、删除会话 | 仅自己创建的会话 | 是 |
| 提升边路 | 仅自己创建的边路 | 是 |
| 云端终端 | 还需 `terminal:use` | 还需 `terminal:use` |
| 管理成员、改共享名称 | 否 | 是 |
| 绑定定时任务 / 哨兵 / OpenAPI | 否 | 否 |

补充规则：

- 创建人不能被降为成员，也不能被移出。任意管理员可以提升、降级、移出其他管理员。
- 不能自己退出。没有删除工作区。
- 被移出的成员：服务端立即拒绝其后续访问；已打开的页面不主动踢下线，刷新后工作区消失。其已在运行的任务跑完。其尚未开始执行的排队消息不再启动。其创建的会话保留。扇出事件时再次做成员校验，已失去成员身份的订阅者不再收到新事件。
- 新成员加入后，下一次列表请求就能看到该工作区全部未删除会话。加入时按 D9 把当时已有消息记为已读。
- 提升边路后，新主会话的创建人仍是原边路创建人，不改成操作人。
- 成员账号之后被禁用：不能登录，成员行保留；候选列表不再出现该账号。
- 非成员访问共享会话：与今天非属主一样拒绝。列表、搜索不得把共享会话漏给非成员。
- 任一成员可停止当前正在跑的这一轮，不要求停止人等于本轮发言人。

## 5. 后端

领域落点：`backend-ts/src/shared-workspace/`（routes / service / repository / spec）。会话访问判定放 `backend-ts/src/session/`，供路由、WS、文件、终端共用。契约枚举下沉 `shared/contracts`：`SharedWorkspaceRole`。desktop 汉化表用 `Record<契约联合, 文案>`。不再引入 `SharedMemberAccess`、`SessionAccess`。

错误一律走现有业务信封（D14）。

### 5.1 工作区接口

- `POST /v1/shared-workspaces`：`{ name }`。创建人写入管理员。返回 id、名称、路径、当前用户角色。
- `GET /v1/shared-workspaces`：当前用户加入的工作区，含无会话的空工作区。
- `PATCH /v1/shared-workspaces/:id`：管理员改 `name`。
- `GET /v1/shared-workspaces/:id/members`：成员可看列表，含角色、显示名、头像。
- `POST /v1/shared-workspaces/:id/members`：管理员添加成员，角色默认 `MEMBER`。已是成员则拒绝。`user.status !== 1` 的账号不能添加。加入成功后按 D9 为该用户预写当时已有会话的已读位置。
- `PATCH /v1/shared-workspaces/:id/members/:userId`：管理员改角色。不能改创建人。
- `DELETE /v1/shared-workspaces/:id/members/:userId`：管理员移出成员。不能移出创建人。
- `GET /v1/shared-workspaces/member-candidates?keyword=`：登录即可搜。`keyword` trim 后至少 1 个字符，否则返回空列表；最多 20 条；只返回 `status = 1` 用户的 id、用户名、显示名、头像，不返回邮箱、角色、权限。不复用 `GET /v1/users`。路由注册时静态路径 `member-candidates` 必须写在 `/:id` 之前。

个人侧边栏别名继续走现有 `groupAliases`，键为 `SHARED:{workspaceId}`。别名只影响当前用户的显示，不改共享名称。现有 `isGroupRenameable` 只要求 key 非空，别名存储不用改结构。折叠、分组头像同样按这个键存，沿用现有偏好结构。

### 5.2 会话创建与列表

- 创建共享会话时客户端传 `sharedWorkspaceId`，不传绝对路径。服务端确认成员身份后写入工作区路径、`shared_workspace_id`、D1 的 `project_key`。创建成功后按 D9 为当时全部成员预写该会话已读位置。客户端有两条触发路径，payload 口径相同：① 新建会话面板（`ProjectPicker`）中选中共享工作区条目后提交；② 任务栏共享分组头的「新会话」按钮（`TaskIndexPanel.onGroupNewTask`）预填 `sharedWorkspaceId` 后进入面板提交。两条路径都不传 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode`，模式锁 `CLOUD`。
- `executionMode` 必须是 `CLOUD`。传入共享目录的绝对路径但不带 `sharedWorkspaceId` 时拒绝，避免猜路径绕过成员校验。带了 `sharedWorkspaceId` 时忽略客户端的 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode`。
- `source=embed` 同时带 `sharedWorkspaceId` 时拒绝（D7）。
- Agent、模型仍按现有新建逻辑。
- 共享目录在创建工作区时已经存在。会话创建失败只逻辑删除会话，不删除共享目录。`rollbackCreatedSession` 见 `shared_workspace_id` 非空或路径落在 `shared-workspaces/` 下时跳过删目录。
- `assertOwnedSessionWorkspace`：共享会话不走「本人用户根 / 通道目录」那条，改由 `sharedWorkspaceId` + 成员身份放行。其它创建路径保持现状。
- 列表、分组、搜索、聚焦、归档、收藏、边路列表、dashboard 不再只查 `user_id = 当前用户`。共享会话返回给该工作区的当前成员。`markOwnedTreesRead` 今天先 `listIdsOwnedByUser`，共享树必须改成「个人属主会话 ∪ 仍是成员的共享会话」。
- 边路列表不得再加 `user_id = 当前用户`。先校验调用人仍是该工作区成员，再返回该父节点下的边路。`listDescendantSideTasksByRoots` 在共享树上同样不能按属主过滤。
- 分组键为 `SHARED:{workspaceId}`。后端 `SessionGroupKey.of`、`applyFilter` 与前端 `cloudGroupKey` 都必须先判断 `sharedWorkspaceId`（D2）。`applyFilter('SHARED:{id}')` 的 SQL 为 `shared_workspace_id = ?`，并继续排除 embed / signal。空工作区也要出现在任务栏分组里，不能只从已有会话反推分组。`GET /v1/sessions/groups` 合并 `GET /v1/shared-workspaces` 的空组，或由前端用工作区列表补空组，两端必须一致。
- 列表默认全部会话。`mine=1` 只返回当前用户创建的会话。
- 工作区内搜索和顶部搜索都能搜到别人创建的共享会话。搜索候选不得再写死 `user_id = ?`。
- 聚焦「待查看」对共享会话使用当前用户的未读数，不用 `session.unread`。
- 收藏视图合并两类：个人会话的 `is_favorite`，以及当前用户仍是成员的共享会话收藏。
- `SessionVO` 增加 `sharedWorkspaceId`、`creator`（id、显示名、头像）、`unreadCount`。个人会话 `unreadCount` 仍由原 `unread` 映射，不改个人列表语义。`MessageVO` 增加 `sender`（id、显示名、头像），历史空发送人不返回该对象。队列 VO 增加 `userId` 与入队人显示名。

### 5.3 会话内操作

`session.routes.ts`、`file.routes.ts`、`terminal.routes.ts`、`session-share.routes.ts`、`browser-replay.routes.ts` 以及运行轨迹等按会话鉴权的入口，共享会话改为成员判定。成员即可读可写，不再区分只读接口和写接口两套会话权限。WS 侧 `requireOwnedSession` 对共享会话改为同一成员判定。

下列旁路今天也在做属主判断，漏改则成员会在会话里看到文件、一点技能包或附件就失败：

- `skill.routes.ts` 技能包下载
- `env-variable.routes.ts` `GET /v1/sessions/:id/effective-env`（按**当前调用人**解析，不返回其他成员的工作区变量）
- `feedback.service.ts` 点踩列表
- `file.routes.ts` `canReadSendFile`（成员可下载该会话发出的文件）
- `file.routes.ts` `upload-incoming`（附件落到**上传人**自己的 incoming 目录；提示词侧已按 `runtimeUserId` 解析 incoming，两边必须是同一个人）
- 浏览器直播输入
- 终端 WS attach：仍校验终端是当前用户自己打开的（D12），打开前先要求仍是成员且具备 `terminal:use`

写文件若带 `workspacePath`，继续只走「我的工作区」受管目录。`resolveManagedPath` 必须拒绝 `shared-workspaces` 下的路径，避免绕开会话入口去改共享目录。

- 读消息时带上发送人。用户消息展示发送人。
- `PATCH .../messages/:messageId` 仍只允许编辑最后一条用户消息，并且发送人必须是当前用户。历史消息 `sender_user_id` 为空时，仅会话创建人可按旧口径编辑。编辑后的截断行为保持现状，其他正在看的成员通过同步看到截断结果。
- 归档、恢复、删除要求会话创建人或管理员。删除仍不删共享目录。
- 分享：成员可创建、查看、撤销自己有权看到的会话分享。分享页仍是既有只读分享，不把分享链接变成成员入口。
- 标记已读：共享会话更新当前用户的 `last_read_message_id`，不改 `session.unread`。`PUT /v1/sessions/read` 清当前用户自己的个人未读，以及其仍是成员的共享会话树；别人的个人会话 id 继续静默跳过。
- 收藏：共享会话写 `session_user_state.favorite`，不改 `session.is_favorite`，也不刷新 `updated_at`。
- 队列删除：仅入队人或工作区管理员。调整顺序仅入队人。后端必须校验，不能只靠前端藏按钮。
- 定时任务、信号哨兵、OpenAPI 绑定共享会话时直接拒绝（D6）。
- 分叉 / 建边路：成员可做。新会话复制 `shared_workspace_id`，创建人是操作人，并按 D9 预写已读。

### 5.4 执行身份

- 桌面发送、重试、编辑重发、压缩、继续 / 忽略、队列消费都把**本次操作人**作为 `executionUserId` 传入 `HarnessService.execute`（D4）。`executeFromEvent` 必须增加身份参数，不能继续写死 `execute(..., null, ...)`。
- 技能、记忆、环境变量、执行期 Git 凭证、MCP（D17）使用发言人。`lastRuntimeUserId` 继续记录本次运行身份。崩溃恢复继续传 `lastRuntimeUserId`。
- 用量和预算按发言人计算。共享会话的预算准入不得再使用 `session.userId`。队列预算阻断通知发给入队人。终态预算 WARN 的 `settleWarn` 目标用户和通知人都改发言人（D19）。
- 同一会话同时只能跑一轮，后来的发送进入现有队列。队列消费必须用队列行上的 `user_id` 执行，不能用上一轮结束者的身份。上一轮结束时 `autoConsumeQueue` 传入的 `userId` 只用于个人会话的既有路径。崩溃恢复后的 `autoConsumeQueue` 今天传 `session.userId`，共享会话必须改为逐条读取队列行 `user_id`。
- 消费前若入队人已不是成员，跳过该条并继续后续队列，不按已移出用户的身份执行。
- 任务结束的既有通知只发给本次发言人，不发给其他成员。`delivery.service` 今天读 `session.userId` 的偏好和收件人，共享会话必须改发言人。收件箱、外推、`session_status` 里跟「这次谁跑的」有关的字段跟发言人；会话级流式事件仍按 5.5 扇出。
- 云端审批读取的用户，改为本次 `executionUserId` / `runtimeUserId`，不再读 `session.userId`，也不再把 `invocation.userId` 传给 `cloudApprovalGate.check`（D5）。
- 「总是允许」改为：当前审批人必须仍是该工作区成员；规则写成该审批人自己的 SESSION 规则；查重带上 `user_id`（D5）。`createSessionRuleFromAlwaysAllow` 里「必须等于属主才落库」对共享会话改为「是成员即可」。
- Docker / host 判定跟发言人（D18）。host 模式文件工具的 `toolUserId` 改走 `runtimeUserId`（D10）。
- Git 提交说明的 LLM 用量记操作人（D23）。界面 Git 写操作的 askpass 脚本路径也改用操作人，不得继续 `resolveGitAskpassScript(session.userId, ...)`。

### 5.5 实时同步

- 订阅前做成员校验。非成员不能订阅。
- 共享会话的会话级事件发给当前订阅了该会话、且此刻仍是成员的用户。个人会话保持 `registry.send(属主)`。
- 注册表增加 `sessionId → userIds` 反查。扇出时对每个订阅用户 `registry.send(userId)`，沿用「该账号全部连接都收到、客户端按 sessionId 过滤」的现状。个人会话不要改成按订阅过滤，避免回归。
- `WsStreamingEventListener.send`、崩溃恢复 listener、`task-terminal.service` 的 `session_status` / `session_list_update`，共享会话都走上述扇出，不能继续只发给构造 listener 时的那一个 `userId` 或 `session.userId`。
- 审批请求、提问请求发给此刻仍是成员的订阅者。任一人处理后，结果同步给其他订阅者。
- 队列快照发给该会话的成员订阅者，不再只推给一个 `userId`。
- `user_message_saved` 必须带 `senderUserId`，供其他成员插入消息，也避免前端用「最后一条乐观消息内容相同」误配。
- 共享会话的 `session_status.unread` 固定 false（D8）。客户端用自己的未读数，不要被终态事件把别人的会话标成未读圆点。
- 不新增「工作区有更新」通知。侧边栏在下一次拉取时更新。已打开会话的消息、执行状态、审批和队列实时同步。当前用户自己的已读 / 收藏立即反映在自己的列表。

### 5.6 文件、Git、终端、容器

- 文件只能从会话进入。成员可浏览、下载、上传、新建目录、重命名、删除、移动、复制。文件管理仍不能直接改文件内容，与现有页面一致。
- Git 状态、差异、仓库列表、提交、拉取、推送、丢弃、切换分支、stash、fetch，成员都可做。
- Git 页继续按目录实时探测仓库。成员之后让 Agent 克隆到子目录，已有会话也能看到 Git，不依赖创建时的 `is_git` 快照。
- 界面上的 Git 拉取、推送使用操作者自己的凭证。没有凭证则失败，不回退到会话创建人或上一次运行人的凭证。`GitTokenResolver.resolveForSession` 对共享会话：调用人必须仍是成员（或本次运行身份），然后只解析该 `userId` 自己的凭证；不得因为 `ownerMatch` 把创建人凭证发给其他成员。界面 Git 写操作今天走 `resolveForAgent(session.userId)`，必须改成操作者。
- 云端终端要求 `terminal:use` 且仍是成员。终端按打开人隔离（D12）。终端环境变量、Git 凭证、ECP / Lark 注入跟打开人，与现网「终端属主即打开人」一致。
- 路径准入增加共享目录：仅当调用人对该工作区仍是成员，且目标路径落在该工作区目录内。不能因为加入一个共享工作区就访问其他共享目录或其他用户根。
- 容器附加挂载增加共享工作区目录，只挂该工作区目录，不挂 `shared-workspaces` 根。下列位置都要放行，缺一处 Docker 模式就看不到目录：
  1. 挂载集合：当前用户仍是成员、且该 `(user, agent)` 需要的共享工作区目录（D3）。不能只查 `session.user_id = 容器用户`。成员 B 跑成员 A 创建的会话时，即使 B 自己还没在该工作区建过会话，也要能挂上。
  2. `app-container-runtime.ts` 的 `sessionWorkspacesOf` 过滤。
  3. `container-registry.ts` 的通道过滤，以及 `ensureWorkspaceMounted`「不是通道工作区就抛错」。
  4. `ContainerMountPlanner.planSessionWorkspace`：识别 `{workspaceRoot}/shared-workspaces/{id}`，校验 id 为数字、路径就是该工作区根、无符号链接逃逸。
  5. `assertSafe`：共享目录没有 `/{userId}/` 段，必须走与通道目录相同的 `sessionWorkspace: true` 豁免，并继续禁止挂上 `shared-workspaces` 根。
- 新成员加入后，若其已有容器的挂载指纹因后续会话变化，按现有「挂载清单变化则重建」处理。
- Docker 严格沙箱以会话 `workspace` 为有效根，共享目录挂载后不必把整个 `shared-workspaces` 加进允许根。
- host 模式工具路径保持现口径（D10）。REST 文件接口仍用严格路径解析，钳在会话 workspace 内。
- 「我的工作区」总览不枚举共享目录，`resolveManagedPath` 拒绝这些路径，避免出现总览里的删除、浏览入口。
- 经验库继续挂到会话 workspace 根（D11）。文件管理对 `团队经验` 的只读规则不变。
- 共享会话检查器的环境变量抽屉继续可用（D22）。`POST /v1/user/workspace-env-variables` 对 `shared-workspaces/{id}` 路径：调用人必须仍是该工作区成员，否则拒绝。列表 / 生效解析仍只返回当前用户自己的行。

## 6. 前端

桌面 / Web / 安卓共用页面。

### 6.1 创建共享工作区与新建会话

共享工作区的创建和选择**复用现有新建会话面板**（`ProjectPicker`），作为工作区来源的第三种类型并入现有下拉列表，不新增独立的「新建共享工作区」任务栏入口。

**工作区来源扩展：**

- 现有面板的 `CloudProjectOption.kind` 已有 `project` / `channel` 两种类型，以带前缀的 option value 区分（`project:xxx`、`channel:xxx`）。共享工作区作为第三种类型加入：`kind: 'shared'`，option value 为 `shared:{workspaceId}`。`cloudProjectKeyFromOptionValue` 补 `shared:` 前缀的还原分支。
- `GET /v1/shared-workspaces` 返回当前用户加入的全部工作区（含空工作区）。面板数据源合并该列表，使共享工作区条目与个人项目、通道并列出现在下拉中。别名、头像、图标、按会话数倒序排序的现有逻辑同样适用于共享条目。
- 选中共享条目即 `workspaceMode = 'existing'`，会话创建 payload 带 `sharedWorkspaceId`（见 §5.2）；忽略 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode` 字段，模式锁 `CLOUD`，隐藏 LOCAL。

**新建共享工作区：**

- 在面板「新建工作区」行内表单区增加「共享」入口（开关或并列选项）。用户填入共享名称后创建工作区，创建成功后直接带 `sharedWorkspaceId` 建会话；不强制跳转成员管理，建区后即可用。
- 共享名称校验规则与个人项目 slug 不同：trim 后 1–64 字，允许中文、空格，不要求唯一，不要求白名单字符集。必须新增独立的 `validateSharedWorkspaceName`，禁止改动 `validateProjectSlug`（该函数与后端 `cloud-workspace-resolver.ts` 是双向镜像，注释明确禁止单改一侧），错误提示文案也要与 slug 错误区分。
- 建区后 `workspaceMode` 在面板内切换为「已选中该共享工作区」（existing + shared key），用户继续填写会话配置后一并提交。

**成员管理：**

- 成员管理入口不放在创建时的强制流程里，而是收在共享分组头部或会话检查器抽屉中，管理员可随时打开。窄屏下以抽屉形式呈现，与现有抽屉模式一致。
- 嵌入浮窗（`source=embed`）不出现创建共享工作区入口，也不出现共享工作区条目（D7）。

### 6.2 任务栏分组与组内操作

- 共享工作区分组与个人项目、通道工作区分组并列。分组标题默认用共享名称；当前用户设置了别名时显示别名。管理员可改共享名称，所有成员看到新名称；别人的别名不变。
- `cloudGroupKey`、分组标签、图标、折叠、搜索 `groupKey` 必须识别 `SHARED:{id}`。不要复用 `isSharedCloudProject`（它只表示个人 `/projects/` 目录）。`SHARED:{id}` 分支在 `cloudGroupKey` 里按 `sharedWorkspaceId` 判断，排在 `/projects/` 路径判断之前。
- 空工作区通过面板数据源（`GET /v1/shared-workspaces`）补入分组，不依赖已有会话反推。
- 组内「新会话」：点击后打开面板并预选该共享工作区，带上 `sharedWorkspaceId`，模式锁 `CLOUD`，隐藏 LOCAL，与面板内选择共享条目的行为保持同一套 payload 口径。
- 分组内默认显示全部会话，提供「只看我创建的」。

### 6.3 会话列表与消息

- 共享工作区的会话行，头像左下角显示创建人头像，自己创建的也显示。个人会话和通道会话不显示。左上收藏、右下 Agent 头像保持不变。
- 新建会话不再出现「其他成员的权限」。
- 共享会话对成员保持现有可写输入、文件、Git、终端能力。归档 / 删除只给会话创建人和管理员。
- 未读按 D20 显示。自己发出的消息不增加自己的未读。个人会话继续用圆点。聚焦「待查看」用当前用户未读数是否大于 0。收到共享会话的 `session_status` 时不要按 `unread: true` 点亮个人圆点逻辑。
- 用户消息显示发送人。只能编辑自己发出的最后一条用户消息。吸顶条文案在共享会话改为「最新问题」，避免继续写「我的问题」。
- 队列对能打开会话的人可见，并显示入队人。删除只允许该条的入队人或管理员；调整顺序只允许入队人。
- 打开非成员会话时，提示无权访问，不要落成「会话可能已被删除」。
- Git 凭证缺失时提示配置自己的 Git 凭证，不提示去找创建人。
- 无可见文本的新图标按钮带 `aria-label` 或 `title`，文案与实际行为一致。
- 用户消息继续走 `stripPromptSectionsForDisplay`，不在新组件里另写剥离。
- 乐观回显按 `senderUserId` + 内容匹配，不能只拿「最后一条乐观消息内容相同」。

## 7. 测试

- 权限：成员能打开并协作该工作区全部会话；非成员、被移出成员不能看见。管理员能改名、管成员。普通成员不能管成员。任一成员可停止他人触发的执行。
- 列表、搜索、聚焦、归档、收藏、边路列表、dashboard 不把共享会话漏给非成员。
- 非属主发送时，执行身份、预算、用量、MCP、云端审批是发言人，不是会话创建人。队列中后一个人的消息按入队人执行。重试、压缩按点击人执行。崩溃恢复后的队列仍按入队人执行。崩溃恢复的流式事件其他订阅成员也能收到。
- 两个成员同时打开同一会话，一方发言后另一方收到消息和流式事件。任一方都能处理审批。任务终态的 `session_status` 双方都能收到。
- 成员 A 点「总是允许」后，规则落在自己名下；成员 B 再点同一条，B 自己名下也有规则。下一次各自发言只命中自己的规则，不会写到会话创建人名下。
- 未读按人计算；自己的发言不增加自己的未读；正在查看时不涨未读；边路消息计入主会话行；全部已读只清当前用户。新成员加入后历史消息不是未读。分叉 / 提升后，其他成员不会把复制历史算成未读。共享会话终态不写 `session.unread`，`session_status.unread` 为 false。
- 收藏按人隔离。个人会话收藏和未读回归不变。
- 成员 Git 拉取使用自己的凭证，缺失则失败。提交说明用量记操作人。
- 容器挂载和路径准入：成员 B 运行成员 A 创建的会话时能挂上该共享目录；不能访问其他共享目录或其他用户根。`ensureWorkspaceMounted` 对共享目录不再报「仅支持通道工作区」。
- `project_key` 为 `shared-workspace-{id}`，不会变成路径末段数字。`SHARED:{id}` 分组展开能列出该工作区会话。
- 创建失败回滚不删除共享目录。删除会话不删除共享目录。`workspacePath` 写接口不能指向共享目录。非成员不能给共享路径写工作区环境变量。
- 提升边路后创建人保持不变。边路列表能看到其他成员创建的边路。非创建人且非管理员不能提升别人的边路。
- 共享会话绑定定时任务 / 哨兵 / OpenAPI 失败。`source=embed` 不能创建共享会话。
- 任务结束通知只发给本轮发言人，不发给创建人（若两者不同）。
- 前端构建用 `npm run build`，后端用 `npm test`。

## 8. 变更清单

| 位置 | 改动 |
| --- | --- |
| `backend-ts/db/migration/V257__shared_workspace.sql` | 工作区、成员、会话 `shared_workspace_id`、消息发送人、按人状态 |
| `backend-ts/src/shared-workspace/` | 工作区与成员 CRUD、候选人搜索、加入时预写已读 |
| `backend-ts/src/session/` | 成员判定、列表范围、已读、收藏、发送人、`saveMessage`、提升边路、分组键、`applyFilter`、`project_key`、终态未读跳过 |
| `backend-ts/src/session/ws/` | 订阅鉴权、按订阅者扇出、`WsStreamingEventListener`、发言人执行、队列身份、审批规则归属与按人查重 |
| `backend-ts/src/session/task-terminal.service.ts`、`notification/task/delivery.service.ts` | 终态扇出、通知 / 预算 WARN 跟发言人、共享会话 `unread: false` |
| `backend-ts/src/harness/core/crash-recovery-runner.ts` | 恢复 listener 与收尾队列按订阅扇出 / 入队人 |
| `backend-ts/src/harness/core/harness-service.ts`、`tool-dispatcher.ts`、`cloud-approval-gate.ts` | MCP 与云端审批跟运行身份；host 文件工具 `toolUserId` |
| `backend-ts/src/file/`、`terminal.routes.ts`、`session-share.routes.ts`、`browser-replay.routes.ts`、`skill.routes.ts`、`env-variable.routes.ts` | 按成员身份放行；共享路径环境变量校验成员 |
| `backend-ts/src/harness/container/`、`app-container-runtime.ts`、挂载查询、路径沙箱 | 共享目录挂载与准入 |
| `backend-ts/src/user/git-token-resolver.ts`、界面 Git 写凭证、`git-commit-message.service.ts` | 共享会话只取操作者凭证；提交说明用量记操作人 |
| `backend-ts/src/approval-rule/` | 共享会话「总是允许」按审批人落规则，查重含 `user_id` |
| `backend-ts/src/schedule/`、`signal/`、`openapi/` | 共享会话拒绝绑定 |
| `shared/contracts/` | `SharedWorkspaceRole` 下沉契约并补汉化表 |
| `desktop/src/` | `ProjectPicker` 新增共享来源（`kind: 'shared'`、`shared:` 前缀、`validateSharedWorkspaceName`）、`cloudGroupKey` 加 `SHARED:{id}` 分支、`GroupIconKind` 加 shared 图标、`TaskIndexPanel.onGroupNewTask` 传 `sharedWorkspaceId`、成员管理抽屉、创建人头像、未读数、发送人、队列入队人 |
| 实现时同步 | `changelog/unreleased/`、README 或对应使用说明、`skills/mao-cli/` |

## 9. 风险与限制

- 现有属主判断分散在路由、WS、文件和终端。漏改一处，成员会看到「无权操作该会话」，或者反过来个人会话被放宽。共享会话必须走统一成员判定，个人会话和通道会话保持原判断。
- 流式事件现在按账号发送。只改订阅校验、不改 `WsStreamingEventListener` 与终态投递，其他成员能打开会话但看不到实时输出，也收不到结束状态。
- 队列消费若继续使用上一轮的 `userId`，后一个人的消息会按前一个人的技能、凭证和预算执行。
- 共享目录若误建在创建人用户根下，其他成员的容器和路径校验都进不去。
- 容器挂载若继续按 `session.user_id` 收集目录，成员跑别人的会话时 Docker 模式不可用。
- MCP、云端审批、任务通知若继续认 `session.userId`，成员 B 会用到创建人的 MCP / 审批档，结束通知也会打到创建人。
- 「总是允许」若继续按会话查重、不按人查重，后一个成员点了不会落自己的规则。
- 被移出成员在刷新前仍可能留在已打开页面上。服务端拒绝其新的请求，但不保证其页面立即消失。
- 编辑最后一条用户消息会截断后续消息，这是现有行为。共享会话里只有发送人能做，但仍会影响所有成员看到的历史。
- 同一共享目录多会话并发写文件 / Git，可能互相覆盖。与通道群目录相同，靠协作约定，不引入目录锁。
- 任一成员可停止当前这一轮。浏览器直播同一会话只有一路，两人同时操作会互相覆盖。
- 不同 Agent 的会话共用一个 `团队经验` 链接，后一次执行会重指。与今天同一用户多会话复用项目目录相同。
- 成员运行模式可以不同：同一共享会话上一轮进 Docker、下一轮进 host，取决于本轮发言人。
- host 模式文件工具绝对路径仍可指向工作区外，这是现网口径，不是本期新开的口子。
- 未打开该会话的成员不会收到新消息通知，要等下次拉列表才看到未读数。
- 创建人账号被禁用且没有其他管理员时，工作区无法再加人。一期不提供移交创建人。
- 二期把飞书、钉钉迁过来之前，通道群会话继续只有属主能在客户端打开。
- 一期没有只读成员。需要「只能看不能改」时，先不要把对方加进工作区。

## 10. 评审记录（2026-12-23）

对照代码核实了属主判断、列表只查本人、桌面执行不传 `executionUserId`、WS 按账号投递、队列消费身份、未读 / 收藏挂会话行、Git 凭证、容器四处通道过滤、`listWorkspacesByUserAndAgent`、`assertSafe` 的 userId 段、`deriveProjectKey`、前后端分组键、经验库符号链接、「总是允许」属主校验、回滚删目录、普通用户不能搜 `GET /v1/users`。

同日按「目录共享则会话权限无法真正隔离」简化需求：去掉会话级读写 / 只读 / 不可见，成员对工作区内全部会话一律可协作。

同日二次对照补上：迁移号 V256 已被占用、审批规则按会话查重、MCP / 云端审批 / 终态通知仍认属主、`WsStreamingEventListener` 与崩溃恢复只发给单用户、分叉未读预写、`saveMessage` 无发送人、`applyFilter` 无共享组、host 文件工具 userId、Git 提交说明用量、工作区环境变量成员校验。无需要求方再拍板的阻塞项。
