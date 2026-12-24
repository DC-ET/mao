# 技术方案：共享工作区与工作区成员（一期）

- 日期：2026-12-23
- 状态：最终方案，待实施
- 关联：飞书 / 钉钉群聊目录共享见 [2026-12-04-feishu-group-shared-workspace-technical-design.md](./2026-12-04-feishu-group-shared-workspace-technical-design.md)。通道会话仍仅属主可在客户端打开；本期不迁成员机制。

规则只有一条：**加入共享工作区的人，共用这个目录和其中全部会话。**

## 1. 目标与范围

把「多人共用一个工作区目录、在会话里协作」做成客户端能力。一期只做客户端创建的共享工作区。飞书 / 钉钉群聊仍走现有通道工作区。

### 做什么

- 任意登录用户可创建共享工作区。创建人成为管理员，再从本实例用户中添加成员。
- 成员分管理员、成员。管理员可添加成员、改角色、改共享名称。
- 成员都能看见该工作区的全部会话，都能新建会话、打开会话、发言、审批、改文件和 Git。
- 共享会话的标题、头像写在会话行上，成员改完后所有人看到同一份。
- 共享工作区的默认名称写在工作区行上，管理员改完后作为所有成员的默认标题。任务栏别名、分组头像、折叠继续走现有个人偏好。
- 共享工作区使用按人保存的未读圆点和收藏。未读触发与个人会话相同，都是任务结束时的未读标记。
- 打开中的会话实时同步其他成员的发言和 Agent 回复。
- 执行身份、预算、用量、MCP、Git 凭证跟当前操作人。

### 不做什么

- 不做会话级读写 / 只读 / 不可见，也不做工作区级只读成员。需要「只能看不能改」时，先不要把对方加进工作区。
- 不迁移飞书、钉钉群聊，不改变现有通道会话「仅属主可在客户端打开」的行为。
- 不把个人项目转成共享工作区，不支持从 Git 仓库直接克隆出整个共享工作区。
- 不提供删除共享工作区、退出工作区、移出成员。成员加入后一期不能离开该工作区；移出成员放到后续再考虑。
- 不做 LOCAL 共享工作区。
- 不改个人会话的未读、收藏规则。
- 不做共享会话未读消息计数，不在会话行显示未读数字。
- 不做分组内「只看我创建的」。
- 不为共享工作区分组另做全员同步的别名或分组头像。
- 不为共享会话的标题、头像做按人副本。
- 不新增通知。不提供工作区级文件管理入口，「我的工作区」总览不列出共享目录。
- 不新增 mao-agent 的共享工作区管理命令。已有会话接口若被调用，仍走同一套服务端鉴权。
- 安卓壳不改；安卓继续加载桌面 Web。
- 共享会话一期不绑定定时任务、信号哨兵、OpenAPI。
- 嵌入浮窗不创建、不展示共享工作区。
- 不改管理后台会话排查。管理端仍按 `session:read` 跨用户查看。
- 不借本期把 host 模式文件工具收成工作区沙箱，也不收紧绝对路径。
- 不在本期处理「Agent 按角色可见」。若后续上线，共享会话打开 / 发言是否再校验 Agent 可见性另案。
- 不新增独立的「新建共享工作区」任务栏入口。创建和选择复用现有新建会话面板。

## 2. 决策

| # | 决策点 | 定稿 |
|---|---|---|
| D1 | 项目键 | 共享会话 `project_key` 固定为 `shared-workspace-{id}`，禁止 `deriveProjectKey` 取路径末段 |
| D2 | 分组键 | 前后端都先认 `shared_workspace_id`，键为 `SHARED:{workspaceId}`，不得掉进「临时工作区」。`SessionGroupKey.applyFilter` 必须能按该键展开 |
| D3 | 容器挂载集合 | 查询改为「是该工作区成员」，不能只查 `session.user_id = 容器用户`。`listWorkspacesByUserAndAgent` 一并改。预挂范围与通道同一口径：该 `(user, agent)` 下该用户能访问的共享会话工作区。成员 B 首次运行成员 A 创建的会话、自己在该 Agent 下还没有会话时，靠 `ensureWorkspaceMounted` 按需并入；首次并入会重建该成员该 Agent 的容器，在途 shell / pty / 任务丢失，与通道会话同一口径。刚加入、尚未打开任何会话时，容器不必预挂。文件页 REST 不依赖容器挂载；容器内工具和终端必须挂上。Docker 派发失败不回落宿主机 |
| D4 | 执行身份 | 发送、重试、编辑重发、压缩、继续 / 忽略、队列消费，一律用**本次操作人 / 入队人**作 `executionUserId`。崩溃恢复用 `lastRuntimeUserId` |
| D5 | 审批规则 | 「总是允许」写成**当前审批人**自己的 SESSION 规则；匹配继续用 `executionUserId ?? userId`。幂等查重改为 `(session_id, user_id, rule_type, rule_value)`。云端审批身份跟发言人：`cloudApprovalGate.check` 必须传 `runtimeUserId` / `executionUserId`，禁止继续传 `invocation.userId`（会话属主） |
| D6 | 定时任务 / 哨兵 / OpenAPI | 一期共享会话不支持绑定。个人会话和通道会话口径不变 |
| D7 | 嵌入 | `source=embed` 不得带 `sharedWorkspaceId`。嵌入浮窗不出现共享工作区入口 |
| D8 | 未读落库 | 共享会话不写 `session.unread`。终态若 `countsUnreadOnTerminal`，为当前全部成员 upsert `session_user_state.unread = 1`。`session_status.unread` 继续用 `countsUnreadOnTerminal`。列表把当前用户自己的未读映射到现有 `unread` 字段。正在看该会话的成员走现有终态已读，只清自己的标记 |
| D9 | 按人状态缺省 | 没有 `session_user_state` 行时，视为未读=否、未收藏。加入成员、创建会话、分叉、提升都不必预写。终态置未读、标记已读、收藏时按需 upsert |
| D10 | host 沙箱 | 隔离靠 REST 成员校验；Docker 靠挂载 + 会话 workspace 为有效根。host 模式文件工具的 `toolUserId` 改走 `runtimeUserId`，避免附件和运行时目录落到创建人目录 |
| D11 | 经验库 | 仍把 `团队经验` 符号链接挂到共享目录根。换 Agent 时重指，与今天同一用户多会话复用项目目录相同。并发不同 Agent 互相覆盖，接受。Docker 容器只挂本 Agent 经验库；链接若仍指向其他 Agent，当前容器不可见 |
| D12 | 终端 | 成员各自开自己的云端终端，不把 A 的 PTY 交给 B |
| D13 | 旁路鉴权 | 技能包下载、有效环境变量、点踩、发送文件、浏览器回放 / 直播，共享会话一律走成员判定 |
| D14 | 错误信封 | 继续 `BusinessException` + HTTP 200 业务信封。非成员统一当「无权」或「不存在」，不新造 REST 404 |
| D15 | 管理后台 | 不改。管理端会话排查仍按 `session:read` 跨用户查看 |
| D16 | 会话权限 | 成员对工作区内全部未删除会话一律可协作 |
| D17 | MCP | 共享会话的 MCP 清单、加载模式、凭据跟本次 `runtimeUserId` |
| D18 | 运行模式 | Docker / host 判定跟发言人 `runtimeUserId`。成员之间运行模式可以不同，同一共享会话先后两轮可以进不同执行面 |
| D19 | 终态投递 | 任务结束通知、预算 WARN、外推跟本次发言人（`lastRuntimeUserId ?? 操作人`）。`session_status` / `session_list_update` 对共享会话扇出给成员订阅者 |
| D20 | 未读展示 | 共享会话与个人会话一样画圆点。主会话行未读 = 当前用户对该主会话或其未归档边路的未读标记。分组角标继续数有未读的会话 |
| D21 | 正在查看 | 流式同步以该用户对该 `sessionId` 的 WS 订阅为准。打开会话会 subscribe，离开会 unsubscribe。未读已读沿用现有客户端：当前打开的会话收到终态则标已读 |
| D22 | 工作区环境变量 | 仍按 `(user_id, workspace_path)` 各管各的。共享会话检查器抽屉继续用 `session.workspace` 配置自己的变量。执行注入跟发言人。不把共享目录加进「我的工作区」 |
| D23 | Git 提交说明 | 生成提交说明的 LLM 用量记到当前操作人 |
| D24 | 名称与头像 | 共享名称、会话标题、会话头像是公共字段，成员看到同一份。任务栏别名、分组头像、折叠按人保存，沿用现有偏好。会话主头像：已设置的 `session.avatarUrl` 优先，否则用创建人头像，再否则用标题字 |

## 3. 现状

实现时要改的现网约束如下。个人会话和通道会话保持原判断。

- 云端项目在 `{workspaceRoot}/{userId}/projects/`。文档里的「共享云项目」只表示同一用户的多个会话复用目录，不是跨用户共享。前端 `isSharedCloudProject` 只认路径含 `/projects/`，与本期共享工作区不是同一概念。未指定项目时，CLOUD 会话落到 `{workspaceRoot}/{userId}/{sessionId}`。
- 会话归属是 `session.user_id`。列表、详情、消息、文件、Git、终端、分享、WS 订阅、归档、删除都要求调用人等于属主。非属主多数返回「无权操作该会话」；文件、浏览器回放、技能同步、点踩用「无权访问该会话」；定时任务 / 哨兵 / OpenAPI 把越权伪装成「会话不存在」。共享会话必须改走统一成员判定。
- 飞书 / 钉钉群会话的目录是共享的，但 `session.user_id` 仍是创建人。其他人可以在群里触发执行，客户端打不开这条会话。运行身份是 `executionUserId ?? session.userId`，技能、记忆、用量跟发言人；权限、列表仍认属主。MCP 仍绑属主。
- 桌面 WS 发送走 `executeFromEvent`，没有传入 `executionUserId`。WS 重试同样不传 `lastRuntimeUserId`。`requireOwnedSession` 要求 `session.userId === userId`。
- 流式事件用 `registry.send(userId)` 发给某一个账号的全部连接。`WsStreamingEventListener` 构造时记下单个 `userId`。订阅关系记在 `userId → sessionIds`，但 `send()` 本身不按订阅过滤。没有 `sessionId → 订阅用户` 反查。
- 消息表没有发送人列。`saveMessage` 也不接收发送人。队列行已有 `user_id`，但 `toQueueMessageVO` 不返回它；队列消费用的是收尾传入的 `userId`，不是队列行上的入队人。
- 未读是 `session.unread` 单标记，任务进入终态时置位。收藏是 `session.is_favorite`。两者都挂在会话行上。前端未读是圆点。
- 任务栏分组重命名写当前用户的 `groupAliases`，分组头像写 `groupAvatars`，折叠写 `foldedGroups`。显示名规则是个人别名优先，否则回落推导名。会话标题在 `session.title`，会话头像在 `session.avatarUrl`。
- 预算准入、终态预算 WARN、界面 Git 写操作、Git 提交说明用量都按 `session.userId`。`GitTokenResolver.resolveForSession` 允许属主或 `lastRuntimeUserId`。
- 云端审批门 `cloudApprovalGate.check` 传入 `invocation.userId`，而 agent-loop 里这个字段是会话属主。
- 任务结束通知读 `session.userId` 的偏好，收件人也是属主。
- 崩溃恢复用 `snapshot.userId` 构造 listener、通知客户端，收尾 `autoConsumeQueue(sessionId, userId)` 也传属主。执行本身已传 `lastRuntimeUserId`。
- 容器只把本人用户根挂进容器。用户根之外的会话目录，只有通道工作区会被附加挂载。`sessionWorkspacesOf`、`container-registry.ts` 的通道过滤、`ContainerMountPlanner.planSessionWorkspace`、`ensureWorkspaceMounted` 四处都按通道根判断。`listWorkspacesByUserAndAgent` 还要求 `user_id = 容器用户`。`assertSafe` 对 rw 挂载要求路径含 `/{userId}/`，通道目录靠 `sessionWorkspace: true` 豁免。
- `assertOwnedSessionWorkspace` 允许本人用户根、本人通道私聊，或本人参与过的通道群目录。
- Docker 模式容器内 `PathSandbox` 以 `{workspaceRoot}/{userId}` 为根且 `strict: true`，有效根取会话 `workspace`。host 模式文件工具 `resolveLenient` 对绝对路径几乎不拦。host 模式下非 shell 工具的 `toolUserId` 仍是会话属主。
- `GET /v1/users` 需要 `user:read`，普通用户不能用它选成员。
- 创建失败回滚 `rollbackCreatedSession` 会删除会话工作区目录。共享目录不能走这条删除。用户删除会话本身不删工作区目录。
- 边路提升 `promoteSideTaskToMainSession` 要求边路属主本人操作，并把新主会话的 `user_id` 写成操作人。边路列表按 `user_id = 当前用户` 过滤。分叉复制消息走 `INSERT ... SELECT`，不会自动带上新列。
- 分组键由后端 `session-group-key.ts` 与前端 `cloudGroupKey` 各自计算。共享路径会掉进 `CLOUD:临时工作区`。`applyFilter` 没有共享组分支。`GET /v1/sessions/groups` 只从已有会话反推分组，空组不会出现。
- 「总是允许」要求审批人等于会话属主，规则 `user_id` 写成属主。查重按会话 + 类型 + 值，不含用户。
- 工作区环境变量按 `(user_id, workspace_path)` 存储。创建接口只校验路径非空和长度。
- 当前最新迁移为 `V257__agent_role_visibility.sql`。

## 4. 数据层

新增迁移 `backend-ts/db/migration/V258__shared_workspace.sql`。落地时若 main 已超过 V257，按当时最新号顺延。

### 4.1 共享工作区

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

目录固定为 `{workspaceRoot}/shared-workspaces/{id}/`。不放在任何用户根下，也不放进 `feishu-chat` / `dingtalk-chat`。创建顺序：先插入工作区行拿到 id，再按 id 建目录并回写 `workspace_path`；建目录失败则删除该行和成员行。不初始化 Git 仓库。名称 trim 后 1–64 字，不要求唯一，界面默认用名称展示，身份用 id。路径由服务端拼接，禁止客户端传入。创建时对 `shared-workspaces` 根做与通道目录同类的符号链接 / 越界校验。

工作区不存公共头像。任务栏分组头像继续走当前用户的 `groupAvatars`。

### 4.2 会话与消息

`session` 增加：

- `shared_workspace_id BIGINT NULL`：非空表示共享工作区会话。个人会话和通道会话保持 NULL。

`session.user_id` 继续表示创建人。索引补 `idx_session_shared_workspace (shared_workspace_id, status)`。

共享会话的 `project_key` 必须写成 `shared-workspace-{id}`（D1）。`PATCH` 改 `projectKey` 对共享会话拒绝。记忆侧把该前缀视为真实项目键，按**当前运行身份用户**注入 PROJECT 记忆，不在成员之间共享记忆内容。`isRobotChannelProjectKey` 不得把 `shared-workspace-` 判成渠道键。

`message` 增加 `sender_user_id BIGINT NULL`。用户消息写入发送人；助手、工具、系统消息为空。历史消息为空，展示时不标发送人。发送人用于展示、编辑权限和乐观回显。`saveMessage` 增加可选发送人参数，所有写入用户消息的路径都要带上。分叉复制、边路提升的 `INSERT ... SELECT` 必须带上 `sender_user_id`。

边路任务、子代理创建时复制父会话的 `shared_workspace_id`、`workspace`、`project_key`。边路的 `session.user_id` 是开这条边路的人。子代理仍只读，访问资格沿父链看调用人是否是工作区成员。

共享会话禁止改 `projectKey`，也禁止把 `workspace` 改到共享目录之外。会话标题、头像继续写 `session.title`、`session.avatarUrl`。

### 4.3 按人状态

个人会话继续用 `session.unread`、`session.is_favorite`。共享工作区会话改用：

```sql
CREATE TABLE `session_user_state` (
  `id` BIGINT PRIMARY KEY AUTO_INCREMENT,
  `session_id` BIGINT NOT NULL,
  `user_id` BIGINT NOT NULL,
  `unread` TINYINT NOT NULL DEFAULT 0,
  `favorite` TINYINT NOT NULL DEFAULT 0,
  `created_at` DATETIME DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_session_user_state` (`session_id`, `user_id`),
  KEY `idx_session_user_state_user` (`user_id`, `favorite`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
```

未读是按人布尔标记。触发与个人会话相同：任务从非终态进入终态，且 `countsUnreadOnTerminal` 为真时置位。别人只发了一句、任务还没结束时，不亮点。

主会话行的未读等于：当前用户对该主会话未读，或对其任一未归档边路未读。打开某条会话只清该会话自己的未读；边路未读继续算进主会话行，直到打开该边路，或「全部已读」把当前用户这些树标为已读。与现网 `treeUnread` / 边路圆点同一口径。

补充：

- 共享会话进入终态时不写 `session.unread`（D8）。`updatePhase` 对 `shared_workspace_id` 非空的会话跳过写 `session.unread`，改为给当前全部成员 upsert `unread = 1`。`countsUnreadOnTerminal` 对共享会话仍生效。个人会话逻辑不动。
- 正在看该会话的成员收到终态后，走现有客户端已读，只清自己的标记。
- 列表富化按 `(session_id, user_id)` 批量读取当前用户的按人状态。
- 没有 `session_user_state` 行时，视为未读=否、未收藏（D9）。
- 仅主会话可收藏，与现状一致。

## 5. 权限

统一入口 `resolveSharedSessionAccess(userId, session)`，替换共享会话上的属主判断。个人会话和通道会话仍要求 `session.user_id === userId`。

共享会话只判一件事：调用人是不是该工作区的当前成员。是，则可协作；不是，则不可见。管理员与普通成员在会话读写上相同，差别只在成员管理和改共享名称。

边路任务、子代理不单独存一套权限，沿父链找到主会话后，仍只看工作区成员身份。已删除会话仍按现有「不存在」处理。

| 操作 | 成员 | 管理员 |
| --- | --- | --- |
| 列表、打开、看消息、看文件、下载、看 Git、分享、看轨迹 / 活动 / 回放 / 直播画面、导出、收藏 | 是 | 是 |
| 发言、停止、改标题、改头像、改摘要、改权限档、审批、回答提问、继续 / 忽略、压缩、改 Agent / 模型、待办写入、文件写入、Git 写入、建边路、分叉、浏览器直播输入 | 是 | 是 |
| 编辑用户消息 | 仅自己发的最后一条用户消息 | 同左 |
| 归档、恢复、删除会话 | 仅自己创建的会话 | 是 |
| 提升边路 | 仅自己创建的边路 | 是 |
| 云端终端 | 还需 `terminal:use` | 还需 `terminal:use` |
| 添加成员、改角色、改共享名称 | 否 | 是 |
| 设置自己的任务栏别名、分组头像、折叠 | 是 | 是 |
| 绑定定时任务 / 哨兵 / OpenAPI | 否 | 否 |

补充规则：

- 创建人不能被降为成员。任意管理员可以提升、降级其他管理员。
- 不能自己退出。没有删除工作区。一期不提供移出成员，成员加入后一直保留。
- 新成员加入后，下一次列表请求就能看到该工作区全部未删除会话。当时已有会话对新人默认未读=否。
- 提升边路后，新主会话的创建人仍是原边路创建人。
- 成员账号之后被禁用：不能登录，成员行保留；候选列表不再出现该账号。
- 非成员访问共享会话：与今天非属主一样拒绝。列表、搜索不得把共享会话漏给非成员。
- 任一成员可停止当前正在跑的这一轮，不要求停止人等于本轮发言人。

## 6. 后端

领域落点：`backend-ts/src/shared-workspace/`（routes / service / repository / spec）。会话访问判定放 `backend-ts/src/session/`，供路由、WS、文件、终端共用。契约枚举下沉 `shared/contracts`：`SharedWorkspaceRole`。desktop 汉化表用 `Record<契约联合, 文案>`。

错误一律走现有业务信封（D14）。

### 6.1 工作区接口

- `POST /v1/shared-workspaces`：`{ name }`。创建人写入管理员。返回 id、名称、路径、当前用户角色。
- `GET /v1/shared-workspaces`：当前用户加入的工作区，含无会话的空工作区。
- `PATCH /v1/shared-workspaces/:id`：管理员改 `name`。
- `GET /v1/shared-workspaces/:id/members`：成员可看列表，含角色、显示名、头像。
- `POST /v1/shared-workspaces/:id/members`：管理员添加成员，角色默认 `MEMBER`。已是成员则拒绝。`user.status !== 1` 的账号不能添加。
- `PATCH /v1/shared-workspaces/:id/members/:userId`：管理员改角色。不能改创建人。
- `GET /v1/shared-workspaces/member-candidates?keyword=`：登录即可搜。`keyword` trim 后至少 1 个字符，否则返回空列表；最多 20 条；只返回 `status = 1` 用户的 id、用户名、显示名、头像，不返回邮箱、角色、权限。不复用 `GET /v1/users`。路由注册时静态路径 `member-candidates` 必须写在 `/:id` 之前。

个人侧边栏别名继续走现有 `groupAliases`，键为 `SHARED:{workspaceId}`。别名只影响当前用户的显示，不改共享名称。现有 `isGroupRenameable` 只要求 key 非空，别名存储不用改结构。折叠、分组头像同样按这个键存，沿用现有偏好结构。

### 6.2 会话创建与列表

- 创建共享会话时客户端传 `sharedWorkspaceId`，不传绝对路径。服务端确认成员身份后写入工作区路径、`shared_workspace_id`、D1 的 `project_key`。客户端有两条触发路径，payload 口径相同：① 新建会话面板（`ProjectPicker`）中选中共享工作区条目后提交；② 任务栏共享分组头的「新会话」按钮（`TaskIndexPanel.onGroupNewTask`）预填 `sharedWorkspaceId` 后进入面板提交。两条路径都不传 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode`，模式锁 `CLOUD`。
- `executionMode` 必须是 `CLOUD`。传入共享目录的绝对路径但不带 `sharedWorkspaceId` 时拒绝。带了 `sharedWorkspaceId` 时忽略客户端的 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode`。
- `source=embed` 同时带 `sharedWorkspaceId` 时拒绝（D7）。
- Agent、模型仍按现有新建逻辑。
- 共享目录在创建工作区时已经存在。会话创建失败只逻辑删除会话，不删除共享目录。`rollbackCreatedSession` 见 `shared_workspace_id` 非空或路径落在 `shared-workspaces/` 下时跳过删目录。
- `assertOwnedSessionWorkspace`：共享会话改由 `sharedWorkspaceId` + 成员身份放行。其它创建路径保持现状。
- 列表、分组、搜索、聚焦、归档、收藏、边路列表、dashboard 不再只查 `user_id = 当前用户`。共享会话返回给该工作区的成员。`markOwnedTreesRead` 改为「个人属主会话 ∪ 自己是成员的共享会话」。
- 边路列表不得再加 `user_id = 当前用户`。先校验调用人是该工作区成员，再返回该父节点下的边路。`listDescendantSideTasksByRoots` 在共享树上同样不能按属主过滤。
- 分组键为 `SHARED:{workspaceId}`。后端 `SessionGroupKey.of`、`applyFilter` 与前端 `cloudGroupKey` 都必须先判断 `sharedWorkspaceId`（D2）。`applyFilter('SHARED:{id}')` 的 SQL 为 `shared_workspace_id = ?`，并继续排除 embed / signal。空工作区也要出现在任务栏分组里。`GET /v1/sessions/groups` 合并 `GET /v1/shared-workspaces` 的空组，或由前端用工作区列表补空组，两端必须一致。
- 列表返回该工作区全部未删除会话。
- 工作区内搜索和顶部搜索都能搜到别人创建的共享会话。搜索候选不得再写死 `user_id = ?`。
- 聚焦「待查看」对共享会话使用当前用户自己的未读标记。
- 收藏视图合并两类：个人会话的 `is_favorite`，以及当前用户是成员的共享会话收藏。
- `SessionVO` 增加 `sharedWorkspaceId`、`creator`（id、显示名、头像）。共享会话的 `unread` / `treeUnread` / `isFavorite` 按当前用户的按人状态填写，继续走现有布尔字段。`MessageVO` 增加 `sender`（id、显示名、头像），历史空发送人不返回该对象。队列 VO 增加 `userId` 与入队人显示名。

### 6.3 会话内操作

`session.routes.ts`、`file.routes.ts`、`terminal.routes.ts`、`session-share.routes.ts`、`browser-replay.routes.ts` 以及运行轨迹等按会话鉴权的入口，共享会话改为成员判定。WS 侧 `requireOwnedSession` 对共享会话改为同一成员判定。

下列旁路今天也在做属主判断，漏改则成员会在会话里看到文件、一点技能包或附件就失败：

- `skill.routes.ts` 技能包下载
- `env-variable.routes.ts` `GET /v1/sessions/:id/effective-env`（按**当前调用人**解析，不返回其他成员的工作区变量）
- `feedback.service.ts` 点踩列表
- `file.routes.ts` `canReadSendFile`（成员可下载该会话发出的文件）
- `file.routes.ts` `upload-incoming`（附件落到**上传人**自己的 incoming 目录；提示词侧已按 `runtimeUserId` 解析 incoming，两边必须是同一个人）
- 浏览器直播输入
- 终端 WS attach：仍校验终端是当前用户自己打开的（D12），打开前先要求是成员且具备 `terminal:use`

写文件若带 `workspacePath`，继续只走「我的工作区」受管目录。`resolveManagedPath` 必须拒绝 `shared-workspaces` 下的路径。

- 读消息时带上发送人。用户消息展示发送人。
- `PATCH .../messages/:messageId` 仍只允许编辑最后一条用户消息，并且发送人必须是当前用户。历史消息 `sender_user_id` 为空时，仅会话创建人可按旧口径编辑。编辑后的截断行为保持现状，其他正在看的成员通过同步看到截断结果。
- 改标题、改头像、改摘要：成员可做，写会话行，所有成员看到同一份。
- 归档、恢复、删除要求会话创建人或管理员。删除仍不删共享目录。
- 分享：成员可创建、查看、撤销自己有权看到的会话分享。分享页仍是既有只读分享，不把分享链接变成成员入口。
- 标记已读：共享会话把当前用户的 `session_user_state.unread` 置 0，不改 `session.unread`。`PUT /v1/sessions/read` 清当前用户自己的个人未读，以及其作为成员的共享会话树；别人的个人会话 id 继续静默跳过。
- 收藏：共享会话写 `session_user_state.favorite`，不改 `session.is_favorite`，也不刷新 `updated_at`。
- 队列删除：仅入队人或工作区管理员。调整顺序仅入队人。后端必须校验。
- 定时任务、信号哨兵、OpenAPI 绑定共享会话时直接拒绝（D6）。
- 分叉 / 建边路：成员可做。新会话复制 `shared_workspace_id`，创建人是操作人。新会话默认未读=否。

### 6.4 执行身份

- 桌面发送、重试、编辑重发、压缩、继续 / 忽略、队列消费都把**本次操作人**作为 `executionUserId` 传入 `HarnessService.execute`（D4）。`executeFromEvent` 必须增加身份参数，不能继续写死 `execute(..., null, ...)`。
- 技能、记忆、环境变量、执行期 Git 凭证、MCP（D17）使用发言人。`lastRuntimeUserId` 继续记录本次运行身份。崩溃恢复继续传 `lastRuntimeUserId`。
- 用量和预算按发言人计算。共享会话的预算准入不得再使用 `session.userId`。队列预算阻断通知发给入队人。终态预算 WARN 的 `settleWarn` 目标用户和通知人都改发言人（D19）。
- 同一会话同时只能跑一轮，后来的发送进入现有队列。队列消费必须用队列行上的 `user_id` 执行。崩溃恢复后的 `autoConsumeQueue` 对共享会话必须逐条读取队列行 `user_id`。
- 任务结束的既有通知只发给本次发言人。`delivery.service` 对共享会话必须改读发言人的偏好和收件人。会话级流式事件仍按 6.5 扇出。
- 云端审批读取本次 `executionUserId` / `runtimeUserId`，不再把 `invocation.userId` 传给 `cloudApprovalGate.check`（D5）。
- 「总是允许」：当前审批人必须是该工作区成员；规则写成该审批人自己的 SESSION 规则；查重带上 `user_id`（D5）。
- Docker / host 判定跟发言人（D18）。host 模式文件工具的 `toolUserId` 改走 `runtimeUserId`（D10）。
- Git 提交说明的 LLM 用量记操作人（D23）。界面 Git 写操作的 askpass 脚本路径也改用操作人。

### 6.5 实时同步

- 订阅前做成员校验。非成员不能订阅。
- 共享会话的会话级事件发给当前订阅了该会话的成员。个人会话保持 `registry.send(属主)`。
- 注册表增加 `sessionId → userIds` 反查。扇出时对每个订阅用户 `registry.send(userId)`，沿用「该账号全部连接都收到、客户端按 sessionId 过滤」的现状。个人会话不要改成按订阅过滤。
- `WsStreamingEventListener.send`、崩溃恢复 listener、`task-terminal.service` 的 `session_status` / `session_list_update`，共享会话都走上述扇出。
- 审批请求、提问请求发给该会话的成员订阅者。任一人处理后，结果同步给其他订阅者。
- 队列快照发给该会话的成员订阅者。
- `user_message_saved` 必须带 `senderUserId`。
- 共享会话的 `session_status.unread` 继续用 `countsUnreadOnTerminal`（D8）。客户端按现有会话逻辑处理：正在看该会话则标已读，没在看则按事件里的 `unread` 更新圆点。已读只清当前用户自己的按人标记。
- 不新增「工作区有更新」通知。未打开该会话的成员等下一次拉列表。已打开会话的消息、执行状态、审批和队列实时同步。当前用户自己的已读 / 收藏立即反映在自己的列表。会话标题、会话头像、共享名称的变更，其他成员在下一次拉取或打开会话时看到。

### 6.6 文件、Git、终端、容器

- 文件只能从会话进入。成员可浏览、下载、上传、新建目录、重命名、删除、移动、复制。文件管理仍不能直接改文件内容。
- Git 状态、差异、仓库列表、提交、拉取、推送、丢弃、切换分支、stash、fetch，成员都可做。
- Git 页继续按目录实时探测仓库。
- 界面上的 Git 拉取、推送使用操作者自己的凭证。没有凭证则失败，不回退到会话创建人或上一次运行人的凭证。`GitTokenResolver.resolveForSession` 对共享会话只解析调用人自己的凭证。
- 云端终端要求 `terminal:use` 且是成员。终端按打开人隔离（D12）。Docker 下打开终端同样要先把该共享目录挂进打开人自己的容器。
- 路径准入增加共享目录：仅当调用人是该工作区成员，且目标路径落在该工作区目录内。
- 容器附加挂载增加共享工作区目录，只挂该工作区目录，不挂 `shared-workspaces` 根。下列位置都要放行：
  1. 挂载集合：当前用户是成员、且该 `(user, agent)` 需要的共享工作区目录（D3）。`listWorkspacesByUserAndAgent` 不能只查 `session.user_id = 容器用户`。
  2. `app-container-runtime.ts` 的 `sessionWorkspacesOf` 过滤。
  3. `container-registry.ts` 的通道过滤，以及 `ensureWorkspaceMounted`「不是通道工作区就抛错」。
  4. `ContainerMountPlanner.planSessionWorkspace`：识别 `{workspaceRoot}/shared-workspaces/{id}`，校验 id 为数字、路径就是该工作区根、无符号链接逃逸。
  5. `assertSafe`：共享目录走与通道目录相同的 `sessionWorkspace: true` 豁免，并继续禁止挂上 `shared-workspaces` 根。
- 共享目录按需挂载走 `ensureWorkspaceMounted`。该 `(user, agent)` 容器第一次并入尚未挂上的共享目录时重建，在途 shell / pty / 任务丢失，与通道会话同一口径。会话附加挂载不进标准挂载指纹。
- Docker 严格沙箱以会话 `workspace` 为有效根。
- 文件页 REST 在宿主机执行，不依赖容器挂载；容器内文件工具、shell、终端必须挂上。Docker 派发失败不回落宿主机。
- host 模式工具路径保持现口径（D10）。REST 文件接口仍用严格路径解析，钳在会话 workspace 内。
- 「我的工作区」总览不枚举共享目录，`resolveManagedPath` 拒绝这些路径。
- 经验库继续挂到会话 workspace 根（D11）。文件管理对 `团队经验` 的只读规则不变。Docker 下若链接指向其他 Agent 的库，当前容器不可见。
- 共享会话检查器的环境变量抽屉继续可用（D22）。`POST /v1/user/workspace-env-variables` 对 `shared-workspaces/{id}` 路径：调用人必须是该工作区成员。列表 / 生效解析仍只返回当前用户自己的行。

## 7. 前端

桌面 / Web / 安卓共用页面。

### 7.1 创建共享工作区与新建会话

共享工作区的创建和选择复用现有新建会话面板（`ProjectPicker`），作为工作区来源的第三种类型并入现有下拉列表。

**工作区来源扩展：**

- 现有面板的 `CloudProjectOption.kind` 已有 `project` / `channel`。共享工作区作为第三种类型加入：`kind: 'shared'`，option value 为 `shared:{workspaceId}`。`cloudProjectKeyFromOptionValue` 补 `shared:` 前缀的还原分支。
- `GET /v1/shared-workspaces` 返回当前用户加入的全部工作区（含空工作区）。面板数据源合并该列表。别名、头像、图标、按会话数倒序排序的现有逻辑同样适用于共享条目。
- 选中共享条目即 `workspaceMode = 'existing'`，会话创建 payload 带 `sharedWorkspaceId`；忽略 `workspace` / `cloudProjectKey` / `gitCloneUrl` / `workspaceMode` 字段，模式锁 `CLOUD`，隐藏 LOCAL。

**新建共享工作区：**

- 在面板「新建工作区」行内表单区增加「共享」入口。用户填入共享名称后创建工作区，创建成功后直接带 `sharedWorkspaceId` 建会话；不强制跳转成员管理。
- 共享名称 trim 后 1–64 字，允许中文、空格，不要求唯一。必须新增独立的 `validateSharedWorkspaceName`，禁止改动 `validateProjectSlug`。错误提示文案也要与 slug 错误区分。
- 建区后 `workspaceMode` 在面板内切换为「已选中该共享工作区」，用户继续填写会话配置后一并提交。

**成员管理：**

- 成员管理入口收在共享分组头部或会话检查器抽屉中，管理员可随时打开。窄屏下以抽屉形式呈现。一期只做查看成员、添加成员、改角色，不提供移出。
- 嵌入浮窗不出现创建共享工作区入口，也不出现共享工作区条目（D7）。

### 7.2 任务栏分组与组内操作

- 共享工作区分组与个人项目、通道工作区分组并列。分组标题默认用共享名称；当前用户设置了别名时显示别名。管理员改共享名称后，没设别名的成员看到新名称；已设别名的成员继续看自己的别名。
- 分组头像、折叠继续走现有个人偏好。
- `cloudGroupKey`、分组标签、图标、折叠、搜索 `groupKey` 必须识别 `SHARED:{id}`。不要复用 `isSharedCloudProject`。`SHARED:{id}` 分支在 `cloudGroupKey` 里按 `sharedWorkspaceId` 判断，排在 `/projects/` 路径判断之前。
- 空工作区通过 `GET /v1/shared-workspaces` 补入分组。
- 组内「新会话」：打开面板并预选该共享工作区，带上 `sharedWorkspaceId`，模式锁 `CLOUD`，隐藏 LOCAL。
- 分组内显示全部会话。

### 7.3 会话列表与消息

- 共享工作区的会话主头像：已设置的 `session.avatarUrl` 优先；否则用创建人头像；创建人也没有头像时，回落现有标题字。个人会话和通道会话不改。左上收藏、右下 Agent 头像保持不变。
- 共享会话对成员保持现有可写输入、文件、Git、终端能力。归档 / 删除只给会话创建人和管理员。
- 未读按 D20 画圆点，与个人会话同一套列表、聚焦、分组角标逻辑。聚焦「待查看」看当前用户未读标记是否为真。收到共享会话的 `session_status` 时，按现有会话逻辑处理。
- 用户消息显示发送人。只能编辑自己发出的最后一条用户消息。吸顶条文案在共享会话改为「最新问题」。
- 队列对能打开会话的人可见，并显示入队人。删除只允许该条的入队人或管理员；调整顺序只允许入队人。
- 打开非成员会话时，提示无权访问。
- Git 凭证缺失时提示配置自己的 Git 凭证。
- 无可见文本的新图标按钮带 `aria-label` 或 `title`，文案与实际行为一致。
- 用户消息继续走 `stripPromptSectionsForDisplay`。
- 乐观回显按 `senderUserId` + 内容匹配。

## 8. 测试

- 权限：成员能打开并协作该工作区全部会话；非成员不能看见。管理员能改名、添加成员、改角色。普通成员不能管成员。任一成员可停止他人触发的执行。
- 列表、搜索、聚焦、归档、收藏、边路列表、dashboard 不把共享会话漏给非成员。
- 非属主发送时，执行身份、预算、用量、MCP、云端审批是发言人，不是会话创建人。队列中后一个人的消息按入队人执行。重试、压缩按点击人执行。崩溃恢复后的队列仍按入队人执行。崩溃恢复的流式事件其他订阅成员也能收到。
- 两个成员同时打开同一会话，一方发言后另一方收到消息和流式事件。任一方都能处理审批。任务终态的 `session_status` 双方都能收到。
- 成员 A 点「总是允许」后，规则落在自己名下；成员 B 再点同一条，B 自己名下也有规则。
- 未读按人保存；共享会话终态给当前成员置未读，不写 `session.unread`。正在看该会话的成员收到终态后标已读。边路未读计入主会话行。全部已读只清当前用户。成员 A 打开会话不清成员 B 的未读。新成员加入后历史会话不是未读。分叉 / 提升后，复制历史不是未读。
- 收藏按人隔离。个人会话收藏和未读回归不变。
- 成员改会话标题或头像后，其他成员拉到同一份。成员设置任务栏别名或分组头像后，只影响自己。
- 成员 Git 拉取使用自己的凭证，缺失则失败。提交说明用量记操作人。
- 容器挂载和路径准入：成员 B 运行成员 A 创建的会话时能挂上该共享目录；不能访问其他共享目录或其他用户根。`ensureWorkspaceMounted` 对共享目录不再报「仅支持通道工作区」。
- `project_key` 为 `shared-workspace-{id}`。`SHARED:{id}` 分组展开能列出该工作区会话。
- 创建失败回滚不删除共享目录。删除会话不删除共享目录。`workspacePath` 写接口不能指向共享目录。非成员不能给共享路径写工作区环境变量。
- 提升边路后创建人保持不变。边路列表能看到其他成员创建的边路。非创建人且非管理员不能提升别人的边路。
- 共享会话绑定定时任务 / 哨兵 / OpenAPI 失败。`source=embed` 不能创建共享会话。
- 任务结束通知只发给本轮发言人。
- 前端构建用 `npm run build`，后端用 `npm test`。

## 9. 变更清单

| 位置 | 改动 |
| --- | --- |
| `backend-ts/db/migration/V258__shared_workspace.sql` | 工作区、成员、会话 `shared_workspace_id`、消息发送人、按人状态 |
| `backend-ts/src/shared-workspace/` | 工作区创建与改名、成员添加与改角色、候选人搜索 |
| `backend-ts/src/session/` | 成员判定、列表范围、按人已读 / 收藏、发送人、`saveMessage`、提升边路、分组键、`applyFilter`、`project_key`、终态按人置未读且不写 `session.unread` |
| `backend-ts/src/session/ws/` | 订阅鉴权、按订阅者扇出、`WsStreamingEventListener`、发言人执行、队列身份、审批规则归属与按人查重 |
| `backend-ts/src/session/task-terminal.service.ts`、`notification/task/delivery.service.ts` | 终态扇出、通知 / 预算 WARN 跟发言人、`session_status.unread` 继续用 `countsUnreadOnTerminal` |
| `backend-ts/src/harness/core/crash-recovery-runner.ts` | 恢复 listener 与收尾队列按订阅扇出 / 入队人 |
| `backend-ts/src/harness/core/harness-service.ts`、`tool-dispatcher.ts`、`cloud-approval-gate.ts` | MCP 与云端审批跟运行身份；host 文件工具 `toolUserId` |
| `backend-ts/src/file/`、`terminal.routes.ts`、`session-share.routes.ts`、`browser-replay.routes.ts`、`skill.routes.ts`、`env-variable.routes.ts` | 按成员身份放行；共享路径环境变量校验成员 |
| `backend-ts/src/harness/container/`、`app-container-runtime.ts`、挂载查询、路径沙箱 | 共享目录挂载与准入 |
| `backend-ts/src/user/git-token-resolver.ts`、界面 Git 写凭证、`git-commit-message.service.ts` | 共享会话只取操作者凭证；提交说明用量记操作人 |
| `backend-ts/src/approval-rule/` | 共享会话「总是允许」按审批人落规则，查重含 `user_id` |
| `backend-ts/src/schedule/`、`signal/`、`openapi/` | 共享会话拒绝绑定 |
| `shared/contracts/` | `SharedWorkspaceRole` 下沉契约并补汉化表 |
| `desktop/src/` | `ProjectPicker` 新增共享来源、`cloudGroupKey` 加 `SHARED:{id}` 分支、`GroupIconKind` 加 shared 图标、`TaskIndexPanel.onGroupNewTask` 传 `sharedWorkspaceId`、成员管理抽屉、会话主头像默认创建人、未读圆点沿用现有逻辑、发送人、队列入队人 |
| 实现时同步 | `changelog/unreleased/`、README 或对应使用说明、`skills/mao-cli/` |

## 10. 风险与限制

- 现有属主判断分散在路由、WS、文件和终端。漏改一处，成员会看到「无权操作该会话」，或者反过来个人会话被放宽。共享会话必须走统一成员判定，个人会话和通道会话保持原判断。
- 流式事件现在按账号发送。只改订阅校验、不改 `WsStreamingEventListener` 与终态投递，其他成员能打开会话但看不到实时输出，也收不到结束状态。
- 队列消费若继续使用上一轮的 `userId`，后一个人的消息会按前一个人的技能、凭证和预算执行。
- 共享目录若误建在创建人用户根下，其他成员的容器和路径校验都进不去。
- 容器挂载若继续按 `session.user_id` 收集目录，成员跑别人的会话时 Docker 模式不可用。
- MCP、云端审批、任务通知若继续认 `session.userId`，成员 B 会用到创建人的 MCP / 审批档，结束通知也会打到创建人。
- 「总是允许」若继续按会话查重、不按人查重，后一个成员点了不会落自己的规则。
- 一期不能移出成员。加错人后，对方会一直看到并协作该工作区全部会话和文件。
- 编辑最后一条用户消息会截断后续消息。共享会话里只有发送人能做，但仍会影响所有成员看到的历史。
- 同一共享目录多会话并发写文件 / Git，可能互相覆盖。与通道群目录相同，靠协作约定，不引入目录锁。
- 任一成员可停止当前这一轮。浏览器直播同一会话只有一路，两人同时操作会互相覆盖。
- 不同 Agent 的会话共用一个 `团队经验` 链接，后一次执行会重指。Docker 下若链接指向其他 Agent 的库，当前容器看不到目标目录。
- 共享目录首次挂进某个 `(user, agent)` 容器时会重建该容器，在途 shell / pty / 任务丢失，与通道会话相同。
- 成员运行模式可以不同：同一共享会话上一轮进 Docker、下一轮进 host，取决于本轮发言人。
- host 模式文件工具绝对路径仍可指向工作区外，这是现网口径。
- 未打开该会话的成员不会收到新消息通知，要等下次拉列表才看到未读圆点。
- 创建人账号被禁用且没有其他管理员时，工作区无法再加人。一期不提供移交创建人。
- 通道群会话继续只有属主能在客户端打开。
