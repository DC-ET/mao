# 技术方案：共享工作区与工作区成员（一期）

- 状态：评审修订（2026-12-23）。需求可行，方案主路径可行；本版已按代码核对补齐不完善点（各处标注「**评审补充**」/「**评审修正**」）。
- 日期：2026-12-23
- 关联：飞书 / 钉钉群聊目录共享见 [2026-12-04-feishu-group-shared-workspace-technical-design.md](./2026-12-04-feishu-group-shared-workspace-technical-design.md)（通道会话仍仅属主可在客户端打开；本期不迁成员机制）。
- 本轮只改方案文档，不进入功能开发。

## 评审结论（2026-12-23）

**需求可行。** 多人共用一个云端目录、在客户端打开同一批会话协作，可以建立在现有 CLOUD 执行、通道群目录、运行身份 `executionUserId`、按会话工作区挂载之上。LOCAL 工作区在用户自己的机器上，本期不做共享是对的。不迁移飞书 / 钉钉、不把个人项目转共享、不做删除 / 退出，都是范围选择，不是技术阻塞。

**方案主路径可行。** 共享目录放在 `{workspaceRoot}/shared-workspaces/{id}/`、会话仍用 `session.user_id` 表示创建人、成员权限走统一判定、执行身份改发言人、流式事件改按订阅者扇出，这几条与现网约束一致。

对照当前 `main` 后，原稿有几处会让功能落空、串身份或越权，已在正文修正：

1. 容器附加挂载现在按 `session.user_id + agent_id` 取目录。成员 B 去跑成员 A 创建的会话时，B 的容器根本列不到这个共享目录，Docker 模式会直接失败。
2. `project_key` 若继续取路径末段，会得到数字 id，和 `{userId}/{sessionId}` 临时目录撞键，项目记忆会串。
3. 「总是允许」现在要求审批人等于会话属主，规则也写到属主名下。共享后可写成员点了不会落规则，或错误落到创建人。
4. 重试、压缩、队列崩溃恢复、审批 / 云端审批身份、发送文件下载、若干旁路属主判断原稿没写全。
5. 前端分组键、空工作区、只读要关的控件、队列 VO、乐观回显，原稿只写了原则。

残留风险（接受，不在本期消除）：同一共享目录上多个会话可以同时跑，文件和 Git 可能互相覆盖，与现有通道群目录同一口径。host 模式文件工具仍允许绝对路径直达工作区外，本期不借这次收紧。被移出成员刷新前仍可能停在已打开页面上。

## 0. 决策记录（评审补充）

原稿把产品口径写在「做什么 / 不做什么」里，但有一批实现必须先定死、否则会各写各的。下列条目按现网行为补齐，不扩大一期范围。

| # | 决策点 | 定稿 |
|---|---|---|
| D1 | 项目键 | 共享会话 `project_key` 固定为 `shared-workspace-{id}`，禁止 `deriveProjectKey` 取路径末段 |
| D2 | 分组键 | 前后端都先认 `shared_workspace_id`，键为 `SHARED:{workspaceId}`，不得掉进「临时工作区」 |
| D3 | 容器挂载集合 | 按「运行身份仍是成员、且该 Agent 下存在其可读的共享会话」收集目录，不能只查 `session.user_id = 容器用户` |
| D4 | 执行身份 | 发送、重试、编辑重发、压缩、继续 / 忽略、队列消费，一律用**本次操作人 / 入队人**作 `executionUserId`。崩溃恢复用 `lastRuntimeUserId` |
| D5 | 审批规则 | 「总是允许」写成**当前审批人**自己的 SESSION 规则；匹配继续用 `executionUserId ?? userId`。云端审批身份跟发言人 |
| D6 | 定时任务 / 哨兵 / OpenAPI | 一期仍要求 `session.user_id === 调用人`，即只有会话创建人能绑定。不把共享会话扩成协作自动化入口 |
| D7 | 嵌入 | `source=embed` 不得带 `sharedWorkspaceId`。嵌入浮窗不出现共享工作区入口 |
| D8 | 未读落库 | 共享会话不写 `session.unread`。正在看该会话的成员推进自己的 `last_read_message_id` |
| D9 | 新成员已读 | 加入时为当时已有会话写入 `session_user_state`，`last_read_message_id` 取该会话当前最大消息 id |
| D10 | host 沙箱 | 不借本期把 host 模式文件工具收成工作区沙箱。隔离靠 REST 成员校验；Docker 靠挂载 + 会话 workspace 为有效根 |
| D11 | 经验库 | 仍把 `团队经验` 符号链接挂到共享目录根。换 Agent 时重指，与今天同一用户多会话复用项目目录相同。并发不同 Agent 互相覆盖，接受 |
| D12 | 终端 | 可写成员各自开自己的云端终端，不把 A 的 PTY 交给 B |
| D13 | 自动化入口以外的旁路 | 技能包下载、有效环境变量、点踩、发送文件、浏览器回放 / 直播，共享会话一律走 `resolveSessionAccess` |
| D14 | 错误信封 | 继续 `BusinessException` + HTTP 200 业务信封。非成员 / 不可见统一当「无权」或「不存在」，不新造 REST 404 |
| D15 | 管理后台 | 不改。管理端会话排查仍按 `session:read` 跨用户查看 |

## 1. 目标与范围

把「多人共用一个工作区目录、在会话里协作」做成客户端能力。一期只做客户端创建的共享工作区，飞书 / 钉钉群聊仍走现有通道工作区，二期再迁到这套成员机制。

### 做什么

- 任意登录用户可创建共享工作区，创建人成为管理员，再从本实例用户中添加成员。
- 成员分管理员、成员。管理员不受会话权限限制，并可管理成员、改共享名称、改工作区默认会话权限。
- 成员都能在共享工作区新建会话。会话对其他成员的权限为读写、只读、不可见，创建时确定，之后不可改。
- 有权查看的成员能在客户端打开会话、看消息和文件；有写权限的成员能发言、审批、改文件和 Git。
- 共享工作区使用按人计算的未读数和收藏。个人会话的未读、收藏不变。
- 打开中的会话实时同步其他成员的发言和 Agent 回复。

### 不做什么

- 不迁移飞书、钉钉群聊，不改变现有通道会话「仅属主可在客户端打开」的行为。
- 不把个人项目转成共享工作区，不支持从 Git 仓库直接克隆出整个共享工作区。
- 不提供删除共享工作区、退出工作区。
- 不做 LOCAL 共享工作区。
- 不改个人会话的未读规则（仍是任务结束时的未读标记）。
- 不新增通知。不提供工作区级文件管理入口，「我的工作区」总览不列出共享目录。
- 不新增 mao-agent 的共享工作区管理命令。已有会话接口若被调用，仍走同一套服务端鉴权。
- 安卓壳不改；安卓继续加载桌面 Web。
- **评审补充**：不把共享会话开放给定时任务 / 信号哨兵 / OpenAPI 的非创建人绑定（D6）。嵌入浮窗不创建、不展示共享工作区（D7）。不改管理后台会话排查（D15）。不借本期收紧 host 模式文件工具绝对路径（D10）。

## 2. 现状

- 云端项目在 `{workspaceRoot}/{userId}/projects/`。文档里的「共享云项目」只表示同一用户的多个会话复用目录，不是跨用户共享。未指定项目时，CLOUD 会话落到 `{workspaceRoot}/{userId}/{sessionId}`。
- 会话归属是 `session.user_id`。列表、详情、消息、文件、Git、终端、分享、WS 订阅、归档、删除都要求调用人等于属主。非属主多数返回「无权操作该会话」；文件、浏览器回放、技能同步、点踩用「无权访问该会话」；定时任务 / 哨兵 / OpenAPI 把越权伪装成「会话不存在」。**评审修正**：实现时不要假设全入口同一句文案，但共享会话必须改走统一判定。
- 飞书 / 钉钉群会话的目录是共享的，但 `session.user_id` 仍是创建人。其他人可以在群里触发执行，客户端打不开这条会话。运行身份是 `executionUserId ?? session.userId`，技能、记忆、用量跟发言人；权限、列表仍认属主。用量记账口径是 `executionUserId ?? session.userId`，不是 `runtimeUserId`。
- 桌面 WS 发送走 `executeFromEvent`，没有传入 `executionUserId`，非属主即使被放行，也会按会话属主身份执行。WS 重试同样不传 `lastRuntimeUserId`。
- 流式事件用 `registry.send(userId)` 发给某一个账号的全部连接。订阅关系记在 `userId → sessionIds`，但 `send()` 本身不按订阅过滤。没有 `sessionId → 订阅用户` 反查。
- 消息表没有发送人列，只有 `metadata`。队列行已有 `user_id`，但 `toQueueMessageVO` 不返回它；队列消费用的是收尾传入的 `userId`，不是队列行上的入队人。
- 未读是 `session.unread` 单标记，任务进入终态时置位。收藏是 `session.is_favorite`。两者都挂在会话行上，无法按人区分。前端未读是圆点，不是数字。
- 预算准入按 `session.userId` 检查。界面 Git 写操作取 `session.userId` 的凭证；`GitTokenResolver.resolveForSession` 允许属主或 `lastRuntimeUserId`。
- 容器只把本人用户根挂进容器。用户根之外的会话目录，只有通道工作区会被附加挂载。`sessionWorkspacesOf`、`container-registry.ts` 的通道过滤、`ContainerMountPlanner.planSessionWorkspace`、`ensureWorkspaceMounted` 四处都按通道根判断。`listWorkspacesByUserAndAgent` 还要求 `user_id = 容器用户`。`assertSafe` 对 rw 挂载要求路径含 `/{userId}/`，通道目录靠 `sessionWorkspace: true` 豁免。
- `assertOwnedSessionWorkspace` 允许本人用户根、本人通道私聊，或本人参与过的通道群目录。**评审修正**：原稿漏写了本人私聊。
- Docker 模式容器内 `PathSandbox` 以 `{workspaceRoot}/{userId}` 为根且 `strict: true`，有效根取会话 `workspace`。共享目录只要挂进去且 `session.workspace` 指向它，相对路径和落在该目录内的绝对路径可以工作。host 模式默认 `MAO_CLOUD_RUNTIME=host`，文件工具 `resolveLenient` 对绝对路径几乎不拦。
- `GET /v1/users` 需要 `user:read`，普通用户不能用它选成员。
- 创建失败回滚 `rollbackCreatedSession` 会删除会话工作区目录。共享目录不能走这条删除。用户删除会话本身不删工作区目录。
- 边路提升 `promoteSideTaskToMainSession` 要求边路属主本人操作，并把新主会话的 `user_id` 写成操作人。边路创建复制父会话 `workspace`，列表却按 `user_id = 当前用户` 过滤。
- 分组键由后端 `session-group-key.ts` 与前端 `cloudGroupKey` 各自计算。共享路径既不含 `/projects/` 也不含通道根，按现状会掉进 `CLOUD:临时工作区`。`GET /v1/sessions/groups` 只从已有会话反推分组，空组不会出现。
- 「总是允许」`createSessionRuleFromAlwaysAllow` 要求审批人等于会话属主，规则 `user_id` 写成属主。
- 最新迁移为 `V255__notification_notify_when_online.sql`。

## 3. 数据层

新增迁移 `backend-ts/db/migration/V256__shared_workspace.sql`。落地时若 main 已超过 V255，按当时最新号顺延。

### 3.1 共享工作区

```sql
CREATE TABLE `shared_workspace` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `name` VARCHAR(64) NOT NULL COMMENT '共享名称，管理员可改',
  `creator_user_id` BIGINT NOT NULL,
  `default_member_access` VARCHAR(16) NOT NULL DEFAULT 'READ_WRITE' COMMENT 'READ_WRITE / READ_ONLY / INVISIBLE',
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

目录固定为 `{workspaceRoot}/shared-workspaces/{id}/`。不放在任何用户根下，也不放进 `feishu-chat` / `dingtalk-chat`。创建顺序（**评审补充**）：先插入工作区行拿到 id，再按 id 建目录并回写 `workspace_path`；建目录失败则删除该行和成员行。不初始化 Git 仓库。名称 trim 后 1–64 字，不要求唯一，界面用名称展示，身份用 id。`default_member_access` 只接受三个枚举值。路径由服务端拼接，禁止客户端传入。创建时对 `shared-workspaces` 根做与通道目录同类的符号链接 / 越界校验。

### 3.2 会话与消息

`session` 增加：

- `shared_workspace_id BIGINT NULL`：非空表示共享工作区会话。个人会话和通道会话保持 NULL。
- `member_access VARCHAR(16) NULL`：创建时冻结的 `READ_WRITE` / `READ_ONLY` / `INVISIBLE`。个人会话为 NULL。

`session.user_id` 继续表示创建人，不改成「当前发言人」。索引补 `idx_session_shared_workspace (shared_workspace_id, status)`。

共享会话的 `project_key` 必须写成 `shared-workspace-{id}`（D1）。`PATCH` 改 `projectKey` 对共享会话拒绝。记忆侧把该前缀视为真实项目键，按**当前运行身份用户**注入 PROJECT 记忆，不在成员之间共享记忆内容。

`message` 增加 `sender_user_id BIGINT NULL`。用户消息写入发送人；助手、工具、系统消息为空。历史消息为空，展示时不标发送人。未读统计把空发送人的用户消息视为「不是当前用户发的」。分叉复制、边路提升搬运消息时必须带上 `sender_user_id`。

边路任务、子代理创建时复制父会话的 `shared_workspace_id`、`member_access`、`workspace`、`project_key`。边路的 `session.user_id` 是开这条边路的人。子代理仍只读，权限沿父链。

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

**评审补充**：

- 共享会话进入终态时不写 `session.unread`（D8）。个人会话逻辑不动。
- 当前用户正在看某条共享会话（本端已订阅且页面打开）时，收到新消息后把该会话 `last_read_message_id` 推进到最新，避免自己盯着看还涨未读。
- 列表富化必须批量计算未读，禁止对每条会话各查一次消息表。消息表现有 `(session_id, created_at)` 索引可支撑 `id > last_read_message_id` 计数；若执行计划走不好，再补 `(session_id, id)`。
- 没有 `session_user_state` 行时，视为 `last_read_message_id = 0`、未收藏。新成员加入必须按 D9 预写，不能靠缺省 0，否则一加入就是满屏历史未读。
- 仅主会话可收藏，与现状一致。

## 4. 权限

统一入口 `resolveSessionAccess(userId, session)`，替换共享会话上的属主判断。个人会话和通道会话仍要求 `session.user_id === userId`，一期不放宽。

共享会话的判定顺序：

1. 调用人不是该工作区成员：不可见。
2. 调用人是管理员：可写，包括不可见会话。
3. 调用人是该会话创建人：可写，不受这条会话的只读、不可见限制。
4. `member_access = INVISIBLE`：不可见。
5. `member_access = READ_ONLY`：只读。
6. 否则可写。

边路任务、子代理不单独存一套权限，沿父链找到主会话后按主会话判定。已删除会话仍按现有「不存在」处理。

| 操作 | 只读 | 读写成员 | 会话创建人 | 管理员 |
| --- | --- | --- | --- | --- |
| 列表、打开、看消息、看文件、下载、看 Git、分享、看轨迹 / 活动 / 回放 / 直播画面、导出 | 是 | 是 | 是 | 是 |
| 发言、停止、改标题、改头像、改摘要、改权限档、审批、回答提问、继续 / 忽略、压缩、改 Agent / 模型、待办写入、文件写入、Git 写入、建边路、提升边路、浏览器直播输入 | 否 | 是 | 是 | 是 |
| 编辑用户消息 | 否 | 仅自己发的最后一条用户消息 | 同左 | 同左 |
| 归档、恢复、删除 | 否 | 否 | 是 | 是 |
| 云端终端 | 否 | 还需 `terminal:use` | 还需 `terminal:use` | 还需 `terminal:use` |
| 收藏 | 是 | 是 | 是 | 是 |
| 管理成员、改共享名称、改默认会话权限 | 否 | 否 | 创建人是管理员，可以 | 是 |
| 绑定定时任务 / 哨兵 / OpenAPI | 否 | 否 | 是（D6） | 否，除非自己就是创建人 |

**评审修正**：原稿权限表漏了权限档、头像、压缩、继续 / 忽略、回放、导出、待办、直播输入。收藏对只读成员开放，因为它是按人状态，不改会话内容。

补充规则：

- 创建人不能被降为成员，也不能被移出。任意管理员可以提升、降级、移出其他管理员。
- 不能自己退出。没有删除工作区。
- 会话创建后，读写 / 只读 / 不可见不可再改。工作区默认权限只影响之后新建的会话。创建时未另行指定，则冻结当时的工作区默认值。
- 被移出的成员：服务端立即拒绝其后续列表外的访问；已打开的页面不主动踢下线，刷新后工作区消失。其已在运行的任务跑完。其尚未开始执行的排队消息不再启动。其创建的会话保留。扇出事件时再次做可读校验，已失去权限的订阅者不再收到新事件。
- 新成员加入后，下一次列表请求就能看到对其可见的已有会话。加入时按 D9 把当时已有消息记为已读。
- 恢复归档后，会话权限保持原值。
- 提升边路后，新主会话的创建人仍是原边路创建人，权限沿用原主会话，不改成操作人，也不改成提升当时的工作区默认值。可写成员可以提升别人的边路，但新主会话 `user_id` 仍是原边路创建人。
- 成员账号之后被禁用：不能登录，成员行保留；候选列表不再出现该账号。
- 非成员访问共享会话：与今天非属主一样拒绝。列表、搜索不得返回不可见会话。

## 5. 后端

领域落点（**评审补充**）：`backend-ts/src/shared-workspace/`（routes / service / repository / spec）。会话访问判定放 `backend-ts/src/session/`，供路由、WS、文件、终端共用。契约枚举下沉 `shared/contracts`：`SharedWorkspaceRole`、`SharedMemberAccess`、`SessionAccess`。desktop / 如有 admin 展示，汉化表用 `Record<契约联合, 文案>`。

错误一律走现有业务信封（D14）。

### 5.1 工作区接口

- `POST /v1/shared-workspaces`：`{ name }`。创建人写入管理员。返回 id、名称、路径、默认权限、当前用户角色。
- `GET /v1/shared-workspaces`：当前用户加入的工作区，含无会话的空工作区。
- `PATCH /v1/shared-workspaces/:id`：管理员改 `name`、`defaultMemberAccess`。改默认权限不影响已有会话。
- `GET /v1/shared-workspaces/:id/members`：成员可看列表，含角色、显示名、头像。
- `POST /v1/shared-workspaces/:id/members`：管理员添加成员，角色默认 `MEMBER`。已是成员则拒绝。`user.status !== 1` 的账号不能添加。
- `PATCH /v1/shared-workspaces/:id/members/:userId`：管理员改角色。不能改创建人。
- `DELETE /v1/shared-workspaces/:id/members/:userId`：管理员移出成员。不能移出创建人。
- `GET /v1/shared-workspaces/member-candidates?keyword=`：登录即可搜。**评审补充**：`keyword` trim 后至少 1 个字符，否则返回空列表；最多 20 条；只返回 `status = 1` 用户的 id、用户名、显示名、头像，不返回邮箱、角色、权限。不复用 `GET /v1/users`。路由注册时静态路径 `member-candidates` 必须写在 `/:id` 之前。

个人侧边栏别名继续走现有 `groupAliases`，键为 `SHARED:{workspaceId}`。别名只影响当前用户的显示，不改共享名称。现有 `isGroupRenameable` 只要求 key 非空，别名存储不用改结构。

### 5.2 会话创建与列表

- 创建共享会话时客户端传 `sharedWorkspaceId`，不传绝对路径。服务端确认成员身份后写入工作区路径、`shared_workspace_id`、冻结后的 `member_access`、D1 的 `project_key`。可选 `memberAccess` 覆盖默认值。
- `executionMode` 必须是 `CLOUD`。传入共享目录的绝对路径但不带 `sharedWorkspaceId` 时拒绝，避免猜路径绕过成员校验。带了 `sharedWorkspaceId` 时忽略客户端的 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode`。
- `source=embed` 同时带 `sharedWorkspaceId` 时拒绝（D7）。
- Agent、模型仍按现有新建逻辑。
- 共享目录在创建工作区时已经存在。会话创建失败只逻辑删除会话，不删除共享目录。`rollbackCreatedSession` 见 `shared_workspace_id` 非空或路径落在 `shared-workspaces/` 下时跳过删目录。
- `assertOwnedSessionWorkspace`：共享会话不走「本人用户根 / 通道目录」那条，改由 `sharedWorkspaceId` + 成员身份放行。其它创建路径保持现状。
- 列表、分组、搜索、聚焦、归档、收藏、边路列表、dashboard 不再只查 `user_id = 当前用户`。共享会话按第 4 节过滤：不可见且调用人不是管理员、也不是创建人的，不返回。
- 边路列表不得再加 `user_id = 当前用户`。先校验调用人对父主会话可读，再返回该父节点下的边路。`listDescendantSideTasksByRoots` 在共享树上同样不能按属主过滤。
- 分组键为 `SHARED:{workspaceId}`。后端 `SessionGroupKey.of` 与前端 `cloudGroupKey` 都必须先判断 `sharedWorkspaceId`（D2）。空工作区也要出现在任务栏分组里，不能只从已有会话反推分组。`GET /v1/sessions/groups` 合并 `GET /v1/shared-workspaces` 的空组，或由前端用工作区列表补空组，两端必须一致。
- 列表默认全部可见会话。`mine=1` 只返回当前用户创建的会话。
- 工作区内搜索和顶部搜索都能搜到别人创建、且当前用户可见的会话。搜索候选不得再写死 `user_id = ?`。
- 聚焦「待查看」对共享会话使用当前用户的未读数，不用 `session.unread`。
- 收藏视图合并两类：个人会话的 `is_favorite`，以及当前用户仍可见的共享会话收藏。
- `SessionVO` 增加 `sharedWorkspaceId`、`memberAccess`、`access`（`READ` / `WRITE`）、`creator`（id、显示名、头像）、`unreadCount`。个人会话 `unreadCount` 仍由原 `unread` 映射，不改个人列表语义。`MessageVO` 增加 `sender`（id、显示名、头像），历史空发送人不返回该对象。队列 VO 增加 `userId` 与入队人显示名。

### 5.3 会话内操作

`session.routes.ts`、`file.routes.ts`、`terminal.routes.ts`、`session-share.routes.ts`、`browser-replay.routes.ts` 以及运行轨迹等按会话鉴权的入口，共享会话改为 `resolveSessionAccess`。只读接口要求可读，写接口要求可写。

**评审补充**：下列旁路今天也在做属主判断，漏改则成员会在会话里看到文件、一点技能包或附件就失败：

- `skill.routes.ts` 技能包下载
- `env-variable.routes.ts` `GET /v1/sessions/:id/effective-env`（按**当前调用人**解析，不返回其他成员的工作区变量）
- `feedback.service.ts` 点踩列表（可读即可）
- `file.routes.ts` `canReadSendFile`（可读成员可下载该会话发出的文件）
- `file.routes.ts` `upload-incoming`
- 浏览器直播输入（可写）
- 终端 WS attach：仍校验终端是当前用户自己打开的（D12），但打开前先要求会话可写

写文件若带 `workspacePath`，继续只走「我的工作区」受管目录。`resolveManagedPath` 必须拒绝 `shared-workspaces` 下的路径，避免绕开会话权限去改共享目录。

- 读消息时带上发送人。用户消息展示发送人。
- `PATCH .../messages/:messageId` 仍只允许编辑最后一条用户消息，并且发送人必须是当前用户。历史消息 `sender_user_id` 为空时，仅会话创建人可按旧口径编辑。编辑后的截断行为保持现状，其他正在看的成员通过同步看到截断结果。
- 归档、恢复、删除要求会话创建人或管理员。删除仍不删共享目录。
- 分享：可读即可创建、查看、撤销自己有权看到的会话分享。分享页仍是既有只读分享，不把分享链接变成成员入口。
- 标记已读：共享会话更新当前用户的 `last_read_message_id`，不改 `session.unread`。`PUT /v1/sessions/read` 清当前用户自己的个人未读，以及其仍可见的共享会话树；别人的个人会话 id 继续静默跳过。
- 收藏：共享会话写 `session_user_state.favorite`，不改 `session.is_favorite`，也不刷新 `updated_at`。只读成员可以收藏。
- 队列删除：仅入队人，或该会话创建人，或工作区管理员。调整顺序仅入队人。后端必须校验，不能只靠前端藏按钮。

### 5.4 执行身份

- 桌面发送、重试、编辑重发、压缩、继续 / 忽略、队列消费都把**本次操作人**作为 `executionUserId` 传入 `HarnessService.execute`（D4）。`executeFromEvent` 必须增加身份参数，不能继续写死 `execute(..., null, ...)`。
- 技能、记忆、环境变量、执行期 Git 凭证使用发言人。`lastRuntimeUserId` 继续记录本次运行身份。崩溃恢复继续传 `lastRuntimeUserId`。
- 用量和预算按发言人计算。共享会话的预算准入不得再使用 `session.userId`。队列预算阻断通知发给入队人。
- 同一会话同时只能跑一轮，后来的发送进入现有队列。队列消费必须用队列行上的 `user_id` 执行，不能用上一轮结束者的身份。上一轮结束时 `autoConsumeQueue` 传入的 `userId` 只用于个人会话的既有路径。崩溃恢复后的 `autoConsumeQueue` 今天传 `session.userId`，共享会话必须改为逐条读取队列行 `user_id`。
- 消费前若入队人已不是可写成员，跳过该条并继续后续队列，不按已移出用户的身份执行。
- 任务结束的既有通知只发给本次发言人，不发给其他成员。收件箱、外推、`session_status` 里跟「这次谁跑的」有关的字段跟发言人；会话级流式事件仍按 5.5 扇出。
- 云端审批读取的用户，改为本次 `executionUserId`，不再读 `session.userId`。
- 「总是允许」改为：当前审批人必须对该会话可写；规则写成该审批人自己的 SESSION 规则（D5）。`createSessionRuleFromAlwaysAllow` 里「必须等于属主才落库」对共享会话改为「可写即可」。

### 5.5 实时同步

- 订阅前做可读校验。不可见或非成员不能订阅。
- 共享会话的会话级事件发给当前订阅了该会话、且此刻仍可读的用户。个人会话保持 `registry.send(属主)`。
- **评审补充**：注册表增加 `sessionId → userIds` 反查。扇出时对每个订阅用户 `registry.send(userId)`，沿用「该账号全部连接都收到、客户端按 sessionId 过滤」的现状。个人会话不要改成按订阅过滤，避免回归。
- 审批请求、提问请求只发给此刻可写的订阅者。只读成员能看到执行过程，但不能批准。任一人处理后，结果同步给其他订阅者。
- 队列快照发给该会话的可读订阅者，不再只推给一个 `userId`。
- `user_message_saved` 必须带 `senderUserId`，供其他成员插入消息，也避免前端用「最后一条乐观消息内容相同」误配。
- 不新增「工作区有更新」通知。侧边栏在下一次拉取时更新。已打开会话的消息、执行状态、审批和队列实时同步。当前用户自己的已读 / 收藏立即反映在自己的列表。

### 5.6 文件、Git、终端、容器

- 文件只能从会话进入。共享会话的浏览、下载要求可读；上传、新建目录、重命名、删除、移动、复制要求可写。文件管理仍不能直接改文件内容，与现有页面一致。`workspace-write` 的覆盖写同样要求可写，不能只藏 UI。
- Git 状态、差异、仓库列表要求可读。提交、拉取、推送、丢弃、切换分支、stash、fetch 要求可写。
- Git 页继续按目录实时探测仓库。成员之后让 Agent 克隆到子目录，已有会话也能看到 Git，不依赖创建时的 `is_git` 快照。
- 界面上的 Git 拉取、推送使用操作者自己的凭证。没有凭证则失败，不回退到会话创建人或上一次运行人的凭证。`GitTokenResolver.resolveForSession` 对共享会话：调用人必须是可写成员（或本次运行身份），然后只解析该 `userId` 自己的凭证；不得因为 `ownerMatch` 把创建人凭证发给其他成员。界面 Git 写操作今天走 `resolveForAgent(session.userId)`，必须改成操作者。
- 云端终端同时要求 `terminal:use` 和可写。只读成员不能打开。终端按打开人隔离（D12）。
- 路径准入增加共享目录：仅当调用人对该工作区仍是成员，且目标路径落在该工作区目录内。不能因为加入一个共享工作区就访问其他共享目录或其他用户根。
- 容器附加挂载增加共享工作区目录，只挂该会话的工作区目录，不挂 `shared-workspaces` 根。下列位置都要放行，缺一处 Docker 模式就看不到目录（**评审修正**：原稿写了三处，漏了 `ensureWorkspaceMounted` 和挂载集合查询）：
  1. `session.repository.ts` `listWorkspacesByUserAndAgent`：不能只查 `user_id = 容器用户`。应包含该用户仍是成员、且该 Agent 下存在其可读共享会话的目录（D3）。成员 B 跑 A 创建的会话时，容器键是 `(B, session.agentId)`。
  2. `app-container-runtime.ts` 的 `sessionWorkspacesOf` 过滤。
  3. `container-registry.ts` 的通道过滤，以及 `ensureWorkspaceMounted`「不是通道工作区就抛错」。
  4. `ContainerMountPlanner.planSessionWorkspace`：识别 `{workspaceRoot}/shared-workspaces/{id}`，校验 id 为数字、路径就是该工作区根、无符号链接逃逸。
  5. `assertSafe`：共享目录没有 `/{userId}/` 段，必须走与通道目录相同的 `sessionWorkspace: true` 豁免，并继续禁止挂上 `shared-workspaces` 根。
- 新成员加入或成员首次用某个 Agent 打开共享会话时，该 `(user, agent)` 容器的挂载指纹会变，按现有「挂载清单变化则重建」处理。
- Docker 严格沙箱以会话 `workspace` 为有效根，共享目录挂载后不必把整个 `shared-workspaces` 加进允许根。
- host 模式工具路径保持现口径（D10）。REST 文件接口仍用严格路径解析，钳在会话 workspace 内。
- 「我的工作区」总览不枚举共享目录，`resolveManagedPath` 拒绝这些路径，避免出现总览里的删除、浏览入口。
- 经验库继续挂到会话 workspace 根（D11）。文件管理对 `团队经验` 的只读规则不变。

## 6. 前端

桌面 / Web / 安卓共用页面：

- 任务栏增加「新建共享工作区」。创建后进入成员管理，创建人可添加成员。成员管理在窄屏抽屉内可用。嵌入浮窗不出现该入口。
- 共享工作区分组与个人项目、通道工作区分组并列。分组标题默认用共享名称；当前用户设置了别名时显示别名。管理员可改共享名称，所有成员看到新名称；别人的别名不变。
- **评审补充**：`cloudGroupKey`、分组标签、图标、折叠、搜索 `groupKey`、组内「新会话」必须识别 `SHARED:{id}`。空组没有可继承会话时，新会话带上该 `sharedWorkspaceId`，模式锁 CLOUD，隐藏 LOCAL。
- 分组内默认显示全部可见会话，提供「只看我创建的」。
- 共享工作区的会话行，头像左下角显示创建人头像，自己创建的也显示。个人会话和通道会话不显示。左上收藏、右下 Agent 头像保持不变。
- 新建会话时可改「其他成员的权限」，默认带出工作区当前默认值。创建后不提供修改入口。
- 只读会话保留输入框，禁用并提示只读。同时关闭停止、继续 / 忽略、权限档、模型、改 Agent、文件树写、Git 写、终端、建边路、提升、改标题、换头像、压缩。归档 / 删除仍只给创建人和管理员。文件和 Git 对只读成员只保留查看和下载。
- 未读显示数字。自己发出的消息不增加自己的未读。个人会话继续用圆点。分组角标对共享组改为未读消息合计或「有未读的会话数」，实现时选一种并在组头与会话行口径一致；聚焦「待查看」用当前用户未读数是否大于 0。
- 用户消息显示发送人。只能编辑自己发出的最后一条用户消息。吸顶条文案在共享会话改为「最新问题」，避免继续写「我的问题」。
- 队列对能打开会话的人可见，并显示入队人。删除和调整顺序只允许该条的入队人；管理员和该会话创建人可以删除任意待发送项。
- 审批 / 提问卡片只对可写成员展示可操作按钮。只读成员若收到执行过程，不出现可点的批准。
- 打开非成员或不可见会话时，提示无权访问，不要落成「会话可能已被删除」。
- Git 凭证缺失时提示配置自己的 Git 凭证，不提示去找创建人。
- 无可见文本的新图标按钮带 `aria-label` 或 `title`，文案与实际行为一致。
- 用户消息继续走 `stripPromptSectionsForDisplay`，不在新组件里另写剥离。
- 乐观回显按 `senderUserId` + 内容匹配，不能只拿「最后一条乐观消息内容相同」。

## 7. 测试

- 权限：成员、管理员、会话创建人、非成员、被移出成员，分别覆盖可见、只读、不可见。管理员能打开不可见会话并发送。创建人能打开自己设为不可见的会话。
- 会话权限创建后不可改；修改工作区默认权限不影响旧会话。
- 列表、搜索、聚焦、归档、收藏、边路列表、dashboard 不返回不可见会话，也不把共享会话漏给非成员。
- 非属主发送时，执行身份、预算、用量是发言人，不是会话创建人。队列中后一个人的消息按入队人执行。重试、压缩按点击人执行。崩溃恢复后的队列仍按入队人执行。
- 两个成员同时打开同一会话，一方发言后另一方收到消息和流式事件。只读成员收不到可操作的审批请求。
- 可写成员点「总是允许」后，规则落在自己名下，下一次自己发言可命中；不会写到会话创建人名下。
- 未读按人计算；自己的发言不增加自己的未读；正在查看时不涨未读；边路消息计入主会话行；全部已读只清当前用户。新成员加入后历史消息不是未读。
- 收藏按人隔离。个人会话收藏和未读回归不变。共享会话终态不写 `session.unread`。
- 只读成员能下载、不能上传、不能 Git 写入、不能开终端。可写成员 Git 拉取使用自己的凭证，缺失则失败。
- 容器挂载和路径准入：成员 B 运行成员 A 创建的会话时，B 的 `(B, agent)` 容器能挂上该共享目录；不能访问其他共享目录或其他用户根。`ensureWorkspaceMounted` 对共享目录不再报「仅支持通道工作区」。
- `project_key` 为 `shared-workspace-{id}`，不会变成路径末段数字。
- 创建失败回滚不删除共享目录。删除会话不删除共享目录。`workspacePath` 写接口不能指向共享目录。
- 提升边路后创建人和权限保持不变。边路列表能看到其他成员创建的边路。
- 定时任务 / 哨兵 / OpenAPI 绑定共享会话时，非创建人仍失败。`source=embed` 不能创建共享会话。
- 前端构建用 `npm run build`，后端用 `npm test`。

## 8. 变更清单

| 位置 | 改动 |
| --- | --- |
| `backend-ts/db/migration/V256__shared_workspace.sql` | 工作区、成员、会话字段、消息发送人、按人状态 |
| `backend-ts/src/shared-workspace/` | 工作区与成员 CRUD、候选人搜索 |
| `backend-ts/src/session/` | 访问判定、列表范围、已读、收藏、发送人、提升边路、分组键、`project_key` |
| `backend-ts/src/session/ws/` | 订阅鉴权、按订阅者扇出、发言人执行、队列身份、审批规则归属 |
| `backend-ts/src/file/`、`terminal.routes.ts`、`session-share.routes.ts`、`browser-replay.routes.ts`、`skill.routes.ts`、`env-variable.routes.ts` | 按读 / 写权限放行 |
| `backend-ts/src/harness/container/`、`app-container-runtime.ts`、`session.repository.ts` 挂载查询、路径沙箱 | 共享目录挂载与准入 |
| `backend-ts/src/user/git-token-resolver.ts`、界面 Git 写凭证 | 共享会话只取操作者凭证 |
| `backend-ts/src/approval-rule/` | 共享会话「总是允许」按审批人落规则 |
| `shared/contracts/src/workspace.ts` 或新建 `shared-workspace.ts` | 角色、成员权限、会话 access 下沉契约并补汉化表 |
| `desktop/src/` | 创建工作区、成员、分组、权限、创建人头像、未读数、只读输入框、发送人、队列入队人 |
| 实现时同步 | `changelog/unreleased/`、README 或对应使用说明、`skills/mao-cli/` |

## 9. 风险与限制

- 现有属主判断分散在路由、WS、文件和终端。漏改一处，成员会看到「无权操作该会话」，或者反过来个人会话被放宽。共享会话必须走统一判定，个人会话和通道会话保持原判断。
- 流式事件现在按账号发送。只改订阅校验、不改扇出，其他成员能打开会话但看不到实时输出。
- 队列消费若继续使用上一轮的 `userId`，后一个人的消息会按前一个人的技能、凭证和预算执行。
- 共享目录若误建在创建人用户根下，其他成员的容器和路径校验都进不去。
- 容器挂载若继续按 `session.user_id` 收集目录，成员跑别人的会话时 Docker 模式不可用。
- 被移出成员在刷新前仍可能留在已打开页面上。服务端拒绝其新的请求，但不保证其页面立即消失。
- 编辑最后一条用户消息会截断后续消息，这是现有行为。共享会话里只有发送人能做，但仍会影响所有成员看到的历史。
- 同一共享目录多会话并发写文件 / Git，可能互相覆盖。与通道群目录相同，靠协作约定，不引入目录锁。
- 不同 Agent 的会话共用一个 `团队经验` 链接，后一次执行会重指。与今天同一用户多会话复用项目目录相同。
- host 模式文件工具绝对路径仍可指向工作区外，这是现网口径，不是本期新开的口子。
- 二期把飞书、钉钉迁过来之前，通道群会话继续只有属主能在客户端打开。

## 10. 评审记录（2026-12-23）

对照代码核实了属主判断、列表只查本人、桌面执行不传 `executionUserId`、WS 按账号投递、队列消费身份、未读 / 收藏挂会话行、Git 凭证、容器四处通道过滤、`listWorkspacesByUserAndAgent`、`assertSafe` 的 userId 段、`deriveProjectKey`、前后端分组键、经验库符号链接、「总是允许」属主校验、回滚删目录、普通用户不能搜 `GET /v1/users`、最新迁移 V255。结论：需求与方案均可做；上文已把会导致 Docker 挂不上、项目记忆撞键、审批规则落错人、队列 / 重试串身份、以及接口和前端落点不清的问题改完。无需要求方再拍板的阻塞项。
