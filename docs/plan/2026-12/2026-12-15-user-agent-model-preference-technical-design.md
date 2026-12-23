# 用户级 Agent 默认模型偏好技术方案

- 状态：已实施（2026-12-15，实现 commit `b46b5706`，迁移 `V231`；`97aa549c` 桌面设置页卡片化改版；原状态：已评审，待实施）
- 日期：2026-12-15
- 一句话：新增「用户 × Agent」级模型偏好表，通道类与无人值守任务按**用户偏好优先于机器人配置**解析模型；web 输入框的显式选择永远优先且不回写偏好；管理后台可按用户代管，并带全局开关（默认开启，关闭后不再解析偏好但不删数据）。
- 撰写时基线：工作区 `main` `33b53f58`（2026-12-15）
- 关联方案：
  - [模型「客户端可选」](./2026-11/2026-11-24-llm-model-client-visible-technical-design.md)（`llm_model.client_visible`、`?scope=client`、新建态三级预填）
  - [特色模型默认绑定](./2026-11/2026-11-27-featured-model-default-binding-technical-design.md)

## 0. 评审结论（2026-12-15）

**结论：需求可行，技术方案可行；按本文修正后进入开发。**

评审已对照 `main` `33b53f58` 核实方案引用的解析链与调用点，并修正以下会影响正确性的缺口：

1. **开关配置**：`system_setting` 对 `*enabled` 键的保存校验只接受 `true` / `false`（`settings.service.ts` 的 `validateValue`），迁移值不能写 `1`；分类也不存在「模型」，应复用「Agent 与模型」，否则会落到「其他」且批量保存被 400 拒绝。
2. **群聊排队消息**：`applyFeishuBotConfig` / `applyBotConfig` 目前发生在消息**入队前**。会话忙时 A、B 的消息交错入队，后入队者会把 `session.model_id` 覆盖成自己的偏好，先入队者执行时用错模型。必须在队列消费的每一轮开始前按该行的 `botId + maoUserId` 重放一次配置。
3. **`buildContext` 取数顺序**：`runtimeUserId` 在原代码中晚于模型分支计算；偏好兜底需要先把运行身份算出来，否则只能新增参数或读到未初始化值。
4. **无人值守入口**：OpenAPI / Signal / Webhook 复用已有会话时 `session.model_id` 通常非空，仅靠 `buildContext` 空值兜底不会应用偏好；需在 `OpenRunService.run` 的会话锁内显式解析并写回。定时任务同理，且要覆盖 `message_queue` 忙碌排队后的实际执行。
5. **web 预填**：`decideNewTaskModel` 现有 `explicitModelId` 分支不能丢，需明确「手选 > 个人偏好 > 路由/上次会话显式值（仍可用）> Agent 默认 > 全局默认」，并在进入新建态/保存偏好后刷新偏好缓存。
6. **开关语义**：D10 的写回方式下，关闭开关只能阻止后续解析，不能追溯清理已落库的 `session.model_id`；本文已明确该边界（如产品要求「关闭瞬间所有会话回退」，需改为不写回或增加来源标记，另行立项）。

其余（表结构、接口形状、权限、Admin/Desktop 页面、迁移版本）经核对可行。详见对应章节。

## 1. 现状与问题

模型落到会话上有三条互相覆盖的路径，但缺一条「用户视角」：

1. **通道机器人热切换**：飞书每条消息处理前调用 `applyFeishuBotConfig(sessionId, botId)`，把会话的 `model_id` 强制写回「机器人配置的模型」，机器人未配置时用全局默认模型
   （`backend-ts/src/feishu-session.ts:65-86`，调用点 `app-feishu-handler.ts:177-186 / 232 / 246 / 278` 与钉会话适配器 `:189`）。
   钉钉同构（`backend-ts/src/dingtalk/runtime.ts:712-721`），微信在会话创建/复用前解析系统设置里的微信模型（`backend-ts/src/weixin/session.service.ts:176-190`）。
2. **运行时解析链**：`session.model_id` → `agent.default_model_id` → 全局 `is_default=1`
   （`backend-ts/src/harness/core/harness-service.ts:389-401`）。只有会话模型为空时才轮到 Agent 默认模型。
3. **客户端显式落模型**：web 新建任务按「用户手选 > Agent 默认模型 > 全局默认」预填并随创建请求落 `model_id`
   （`desktop/src/views/task/TaskView.vue:1836-1875`；服务端 `backend-ts/src/session/session.service.ts:139` 起）。

因此今天的实际效果是：

- 用户没有任何途径表达「我在这个 Agent 下想用自己的默认模型」。
- 用户在 web 里对飞书会话手动切了模型，下一条飞书消息进来又被机器人配置覆盖——这是本次需求的核心痛点。
- 机器人配置是管理员视角，可能同时绑给很多人；一个用户想换模型只能改整个机器人，影响所有人。

## 2. 目标与非目标

### 2.1 目标

1. 客户端设置页新增「模型设置」：列出当前用户可见的 Agent，逐个选择个人默认模型，或清除选择（回落到后台配置）。
2. 解析优先级：**个人偏好 → 机器人/通道配置 → 各入口既有默认链**（通道未配置模型时沿用全局默认；其余入口为 Agent 默认模型 → 系统默认，见 §5.2 的逐入口口径）。
3. 生效范围覆盖所有「未显式携带模型」的执行入口：飞书（私聊/群聊/话题群）、钉钉、微信、定时任务、OpenAPI/信号、网页浮窗。
4. 群聊按**本轮运行身份**应用偏好（默认 `execution` 模式下为发言人；`MAO_RUNTIME_IDENTITY=owner` 时为会话归属），同一会话轮次间模型可随发言者切换。
5. web 输入框的显式选择永远优先，且不回写偏好。
6. 管理后台可按用户查看/代改/清空偏好；用户与管理员读写同一份数据，无锁定。
7. 全局开关（系统设置），默认开启；关闭后解析跳过偏好、客户端页面只读并提示，已保存数据保留，重新开启即恢复。

### 2.2 非目标

- **不做「个人全局默认」**（用户已确认）：只支持逐个 Agent 配置，不引入第三层优先级。
- **不做锁定标记**：管理员要锁定就直接关闭全局开关。
- 不做模型级授权/额度控制，不改变 `client_visible` 的既有语义。
- 不改 web 会话显式选择的行为，不做「把输入框选择设为默认」的快捷入口。
- 不改 `session` 表结构、不引入 `model_source` 之类的来源标记（见 D10）。
- 不覆盖语音/文生图/决策等 `model_type != 'text'` 的模型解析。
- 不改管理后台的会话只读视图。

## 3. 决策

| # | 决策点 | 定案 | 理由 |
|---|---|---|---|
| D1 | 存储 | 新表 `user_agent_model_preference(user_id, agent_id, model_id)`，`UNIQUE(user_id, agent_id)` | 天然表达「用户 × Agent」；一行一个生效偏好 |
| D2 | 优先级 | 个人偏好 → 机器人/通道配置 → 各入口既有默认（通道未配置模型时仍为全局默认；其余入口为 Agent 默认 → 系统默认） | 用户明确要求「无条件压过机器人配置」；保留各入口存量降级顺序，避免本次顺手改变通道默认行为 |
| D3 | 群聊 | 按本轮**运行身份**取值（默认 `execution` 模式下为发言人 `executionUserId`；`MAO_RUNTIME_IDENTITY=owner` 时为会话归属），每轮消息开始前刷新会话模型 | 用户明确要求；会话执行本身串行，模型在轮次开始时确定，不会串到轮中 |
| D4 | 模型失效 | 偏好行**保留**，解析时校验 `deleted=0 && status=1 && model_type='text' && client_visible=1`；不满足则降级，页面标「原模型已不可用」 | 管理员恢复模型后偏好自动恢复，无需用户重配 |
| D5 | 生效范围 | 所有「未显式携带模型」的执行入口；web/WS 显式携带 `modelId` 的路径不变 | 语义是「我这个用户在该 Agent 下的默认模型」 |
| D6 | 开关 | 系统设置 `userModelPreference.enabled`，缺省/`true`/`1` 视为开启，`false`/`0` 关闭；关闭后用户侧只读提示、管理端编辑禁用、解析跳过，**不删数据**。开关只作用于后续解析，已写回 `session.model_id` 的模型不追溯清理（下一条通道消息 / 下一次执行按原逻辑覆盖） | 关闭即锁定；开关可回滚；不追溯清理由 D10 的写回方式决定，见 §8 |
| D7 | 权限 | 用户侧登录态即可读写自己；管理侧复用 `user:read`（查看）/ `user:write`（修改） | 与用户管理同权限点，不新增 |
| D8 | 可见范围 | 客户端列 `enabled=1 && client_visible=1` 的 Agent，并额外保留「当前已有偏好但 Agent 已停用/隐藏」的只读行；管理端列全部 `enabled=1` 的 Agent，同样保留该用户已有偏好的停用 Agent 只读行 | 客户端对齐可见性；管理端要能覆盖隐藏 Agent（机器人仍可能绑定它）；已有偏好不能让用户/管理员看不见、清不掉 |
| D9 | web 新建预填 | `touched`（本次手选）> 偏好模型（有效时）> `explicitModelId`（路由/上次会话带入且仍可用）> Agent 默认模型 > 全局默认 | 让设置页在 web 上也有感知，避免体验割裂；保留既有「上次会话模型」语义 |
| D10 | 注入方式 | 不引入会话模型来源标记；在「未显式携带模型」的入口处显式调用偏好解析并写回 `session.model_id`，`buildContext` 仅在 `model_id` 为空时兜底解析偏好；所有写回在会话锁内完成（微信按其 user lock 串行） | 改动集中、可枚举、可测；避免大改解析链与既有统计口径 |
| D11 | 迁移 | `V230__user_agent_model_preference.sql`：建表 + 插入开关设置行（`value='true'`、`category='Agent 与模型'`） | 存量无偏好，行为不变；配置格式必须符合 `settings.service.ts` 的 `*enabled` 布尔校验 |
| D12 | 数据归属 | 管理员代改与用户自改写同一行，改完下一条消息/下一次执行即生效 | 用户已确认无锁定 |

## 4. 数据模型

```sql
-- V230
CREATE TABLE `user_agent_model_preference` (
  `id`         BIGINT NOT NULL AUTO_INCREMENT,
  `user_id`    BIGINT NOT NULL,
  `agent_id`   BIGINT NOT NULL,
  `model_id`   BIGINT NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uk_user_agent` (`user_id`, `agent_id`),
  KEY `idx_agent` (`agent_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户级 Agent 默认模型偏好';

INSERT IGNORE INTO `system_setting`
  (`setting_key`, `value`, `category`, `description`, `editable`, `is_secret`) VALUES
('userModelPreference.enabled', 'true', 'Agent 与模型',
 '允许用户在客户端为每个 Agent 设置个人默认模型；关闭后配置保留但不生效', 1, 0);
```

说明：

- 不加外键，跟随现有表风格；用户/Agent/模型删除后由解析侧校验兜底。
- 不存模型名、不存后台默认快照：解析时联表取，避免三方数据漂移。
- 开关值必须用 `'true'` 而不是 `'1'`：`settings.service.ts` 的 `validateValue` 对 `*enabled` 键只接受 `true` / `false`，写 `1` 会让管理后台「按分类批量保存」直接 400；读取侧兼容 `true/1`、`false/0` 与缺省。
- `category` 必须用已存在的「Agent 与模型」（`admin/src/views/settings/SystemSettingsView.vue` 的 `TOC_GROUPS` 只声明了该分类），否则设置行会落到「其他」。

## 5. 解析规则与生效矩阵

### 5.1 解析函数

```text
resolveUserAgentModel(userId, agentId, settingsEnabled) -> modelId | null
  1. settingsEnabled = false → null
  2. Agent 不存在、deleted != 0 或 enabled != 1 → null（不把偏好应用到停用/删除的 Agent）
  3. 查 (user_id, agent_id) 偏好行；无 → null
  4. 校验模型：deleted = 0 && status = 1 && model_type = 'text' && client_visible = 1
     不满足 → null（降级，不写回、不删除）
  5. 返回 modelId
```

> `resolveForUser` 的实现应把 Agent 有效性查询和偏好查询合并为一次联表查询（避免每条飞书消息多打两次库）；`listForUser` 复用同一套有效性判断。

各入口只需把「null 则回落到原有逻辑」接上，不改变原有降级顺序。

### 5.2 生效矩阵

| 入口 | 是否显式携带模型 | 解析顺序 | 注入位置 |
|---|---|---|---|
| web 新建任务 | 是（预填/手选） | `touched` > 偏好 > `explicitModelId`（路由/上次会话带入且仍可用）> Agent 默认 > 全局默认（仅预填）；提交后以 `model_id` 为准 | `TaskView.syncNewTaskModel` |
| web/WS 发消息、会话内切模型 | 是 | 输入框选择 / 父会话 / 显式参数 | 不变 |
| 飞书私聊、群聊、话题群 | 否 | 偏好(本轮运行身份) → 机器人模型 → 全局默认 | `applyFeishuBotConfig`（到达时初始化 + 每轮执行前重放，见 §6.3） |
| 钉钉私聊、群聊 | 否 | 偏好(本轮运行身份) → 机器人模型 → 全局默认 | `runtime.applyBotConfig`（创建时 + 每轮执行前重放，见 §6.3） |
| 微信 | 否 | 偏好(用户) → 微信系统模型 → 全局默认 | `resolveWeixinModelId` |
| 定时任务 | 否 | 偏好(任务归属用户) → 会话现有模型 → Agent 默认 → 全局默认 | 执行前注入；覆盖直跑与 `message_queue` 排队（见 §6.4） |
| OpenAPI / Webhook / 信号触发 | 否 | 偏好(发起用户) → 会话现有模型 → Agent 默认 → 全局默认 | `OpenRunService.run` 会话锁内注入（见 §6.3） |
| 网页浮窗 | 否 | 会话现有模型（非空）→ 偏好（仅 `model_id` 为空）→ Agent 默认 → 全局默认 | `buildContext` 空值兜底（SDK 新会话通常为空；已有会话沿用现状） |
| 子代理 / 边路会话 | 继承 | 跟随父会话语义，不单独读偏好 | 不变 |
| `mao chat` CLI | 是 | 显式 `--model` > 配置默认 | 不变 |

说明：

- 表中的「偏好」一律受全局开关约束；开关关闭等同无偏好。
- 「显式携带」只看请求里是否带了 `modelId`，不新增会话字段；`session.model_id` 的来源不作为判定依据。
- 通道类入口的「机器人模型 → 全局默认」是现状语义：`applyFeishuBotConfig` / `applyBotConfig` 在机器人未配置模型时直接取全局默认，不取 Agent 默认。本次不改这条既有降级链；如需改成「机器人未配置 → Agent 默认」，须单独评估存量影响。

## 6. 后端实现

### 6.1 新模块

- `backend-ts/src/model/user-agent-model.repository.ts`
  - `findOne(userId, agentId)` / `listByUser(userId)` / `upsert(userId, agentId, modelId)` / `delete(userId, agentId)`
- `backend-ts/src/model/user-agent-model.service.ts`
  - `isEnabled()`：读系统设置开关
  - `resolveForUser(userId, agentId)`：§5.1 的解析 + 模型有效性校验
  - `listForUser(userId, { includeAllAgents })`：返回 Agent + 偏好 + 后台默认模型名，供两个前端复用。
    `includeAllAgents=false`（客户端）时，除 `enabled=1 && client_visible=1` 的 Agent 外，还要把「该用户已有偏好但 Agent 已停用/隐藏」的行一并返回（只读、可清除），避免用户看不见也清不掉；`includeAllAgents=true`（管理端）同样保留这些行。
  - `setPreference(operatorId, targetUserId, agentId, modelId)` / `clearPreference(...)`：
    用户侧要求 `operatorId === targetUserId`；管理侧由路由层做权限校验
  - Agent 侧校验：Agent 存在且 `enabled=1`；客户端路径额外要求 `client_visible=1`（已有偏好的隐藏 Agent 只能清空、不能新设）
  - 模型侧校验：`model_type='text'`、`status=1`、`deleted=0`、`client_visible=1`
  - `listForUser` 计算 `modelAvailable` 时按同一有效性口径（`deleted=0 && status=1 && model_type='text' && client_visible=1`）；偏好行保留但名称可按软删后为空处理，前端显示「原模型已不可用」。
- 新建 `backend-ts/src/model/user-agent-model.routes.ts`，在 `app-routes.ts` 中于 `registerUserRoutes` 之后注册；用户侧与管理员侧共用同一个 service，权限在路由层区分。

### 6.2 接口

用户侧（登录态，无需额外权限点；沿用现有 `/v1/users/me` 命名）：

```text
GET    /v1/users/me/agent-models            -> { enabled, agents: [...] }
PUT    /v1/users/me/agent-models/:agentId   body { modelId }   -> 204/200
DELETE /v1/users/me/agent-models/:agentId                      -> 204/200
```

`agents[]` 字段：`agentId`、`agentName`、`agentDefaultModelId`、`agentDefaultModelName`、
`modelId`（偏好，可为 null）、`modelName`、`modelAvailable`（偏好模型是否仍有效）、
`agentAvailable`（Agent 是否 `enabled=1 && client_visible=1`；false 时仅允许清除已有偏好）。
模型候选复用 `GET /v1/models/active?scope=client`，前端不新增字典接口。

管理侧：

```text
GET    /v1/users/:id/agent-models        （user:read）
PUT    /v1/users/:id/agent-models/:agentId （user:write）
DELETE /v1/users/:id/agent-models/:agentId （user:write）
```

返回结构与用户侧一致，但 Agent 列表为「全部启用 Agent + 该用户已有偏好的停用 Agent 只读行」，并附带 `enabled` 开关状态；
开关关闭时管理侧仍可查看，但写接口直接返回 400「功能已关闭」。用户侧同理（`enabled=false` 时写接口 400，页面只读提示）。

### 6.3 通道注入点

1. **飞书**：`createFeishuSessionHelper` 的 `applyFeishuBotConfig` 增加第三参 `executionUserId`，
   解析顺序改为 `偏好(runtimeUserFor(session, executionUserId), agent.id) ?? bot.modelId ?? 默认模型`；
   偏好命中时不要继续解析 `bot.modelId`（机器人绑定的模型被删/停用时，`getModel` 抛错不应阻断用户已配置的偏好）。
   调用点全部传当前发言人：`app-feishu-handler.ts` 的 `getOrCreateSession`、`p2pSessionControl.createSession/switchSession`、
   `threadSessionControl.getOrCreateSession`，以及 `createPinnedSessionAdapter`（签名同步加 `executionUserId`）。
   **轮次开始重放（必须）**：`AgentFeishuInboundHandler.runExecution` 在真正调用 `harnessService.execute` 前（持有会话锁时）按 `context.accountId + executionUserId` 再调用一次
   `applyFeishuBotConfig`，队列消费路径同样经过这里（`executeQueued` → `runExecution`）。因此 `AgentFeishuInboundHandler` 的 options 需新增一个 `applyBotConfig(sessionId, botId, executionUserId)` 回调（装配层从 `createFeishuSessionHelper` 注入），不能只靠 `sessionService` 的建会话回调。
   原因是当前的 `getOrCreateSession` 调用发生在消息**入队前**：群聊 A、B 在忙碌期间交错发言时，
   后入队者的偏好会覆盖 `session.model_id`，先入队者真正执行时就会用错模型。到达时调用保留，用于新会话初始化；不能作为唯一注入点。
   `runtimeUserFor` 是 `HarnessService` 的私有方法；通道 helper 应注入 `runtimeIdentityMode`，或抽一个共享的 `resolveRuntimeUserId(session, executionUserId, mode)` 工具，禁止在通道侧复制一套分叉逻辑。
2. **钉钉**：`dingtalk/runtime.ts` 的 `applyBotConfig` 增加 `userId` 参数；创建会话处同样改用偏好优先。
   `AgentDingtalkInboundHandler.runExecution` 也要在真正执行前按 `context.accountId + executionUserId` 重放一次（覆盖队列消费路径），运行身份规则同上；
   同样需要在 handler options 增加 `applyBotConfig(sessionId, botId, userId)` 回调并注入。
3. **微信**：`resolveWeixinModelId(userId, agentId)` 增加两个参数，偏好优先，其次 `weixin.modelId`，最后全局默认。
   偏好命中时直接返回，不再解析 `weixin.modelId`（机器人/系统配置指向已删除模型时也不会因 `getModel` 抛错而阻断消息）。
4. **`buildContext` 兜底**：先算 `const runtimeUserId = this.runtimeUserFor(session, executionUserId)`（现有代码中它在模型分支之后，需要前移；
   `harness-service.ts:389-401`），`session.modelId == null` 时先尝试 `resolveForUser(runtimeUserId, session.agentId)`，再落 Agent 默认 → 全局默认。
   不要直接把 `session.userId` 当作偏好主体：在默认 `execution` 模式下群聊发言者与 owner 不同，会导致与技能/路径身份分裂；
   `runtimeUserFor` 统一处理 `execution` / `owner` 两种模式。
5. **OpenAPI / Webhook / Signal（补充）**：`OpenRunService.run` 在 `withSessionLock` 内、`liveExecution` / `executeFromEvent` 前，按
   `input.userId + latest.agentId` 解析偏好并写回 `session.model_id`（无偏好或开关关闭不写）。
   原因：复用已有会话时 `session.model_id` 通常非空（可能来自上一次 web 对话或通道消息），仅靠 `buildContext` 的空值兜底不会应用偏好。
   信号哨兵走同一 `OpenRunService`（`source='SIGNAL'`），无需第二套实现。

### 6.4 定时任务

定时任务在创建它的会话上执行。需要覆盖两类执行路径：

- **直跑**：`scheduled-task.service.ts:555` 的 `executeTask`（`liveExecution` 路径）与 `:960` 附近的 `runNow` 核心（`executeFromEvent` 路径）。
- **忙碌排队**：任务触发时会话忙 → `messageQueueService.enqueue`，真正执行发生在 WS `autoConsumeQueue` 消费到 `scheduledTaskId != null` 的队列行时。

两类路径都要在会话锁内、保存用户消息/调用 `liveExecution` 前，按「任务归属用户 + 会话 `agentId`」解析偏好，有效则写回 `session.model_id`；
无偏好或开关关闭时不写，保持现状。排队路径如果只在 `executeTask` 入队前写一次，等待期间别的消息会把 `session.model_id` 覆盖，执行时用错模型。

`message_queue` 行本身带有 `userId`（`messageQueueService.enqueue` 时写入，见 `session/types.ts` 的 `MessageQueue.userId`）。`autoConsumeQueue` 消费到 `scheduledTaskId != null`（以及 `sourceType` 为 `API` / `WEBHOOK` / `SIGNAL`）的行时，直接按 `head.userId ?? session.userId` 解析偏好并写回，不需要回查任务表；这条规则同时覆盖 OpenAPI/信号触发的忙碌排队路径。

> 注意：写回会在会话列表/统计中体现为模型变更，这与「偏好即该用户在该 Agent 下的默认模型」一致。
> 若产品后续要求「改偏好不影响已有任务」，再撤回这一步即可。

### 6.5 开关

- 常量放 `settings.service.ts`（与 `weixin.modelId` 等并列），`UserAgentModelService.isEnabled()` 读取；缺省/空/`true`/`1` 为开启，`false`/`0` 为关闭。
- 迁移已写入 `category='Agent 与模型'` 的行，因此管理后台「系统设置 → 模型任务 → Agent 与模型」分组会展示该开关；不要新增不存在的「模型」分类。
- 设置保存校验已按 `*enabled` 规则强制 `true`/`false`（`validateValue`），前端开关回显兼容 `1`/`0`；迁移值必须与校验口径一致（见 §4）。
- 解析侧统一通过 `UserAgentModelService.isEnabled()` 读，不在各调用点散读 setting；开关关闭时用户/管理写接口均返回 400「功能已关闭」（用户侧页面只读是体验层，服务端仍要兜底）。

### 6.6 装配与依赖注入（补充）

新增服务需要显式接线，避免「实现写好了但入口没注入」：

- 先在应用装配层构造单例 `UserAgentModelService`（依赖 `db` / `settingService` / `agentRepo` / `modelRepo`），再注入下列各点；`app-routes.ts` 与各 domain assembly 共用同一实例。
- `app-harness-engine.ts`：`HarnessService` 构造增加可选 `userAgentModelLookup`（或收窄接口 `{ resolveForUser(userId, agentId): Promise<number | null> }`），用于 `buildContext` 空值兜底。
- `app-feishu-handler.ts`：`createFeishuSessionHelper` deps 增加 `userAgentModelService`；`assembleFeishuHandler` 的 `d` 对象透传。
- `app-feishu-handler.ts` 内的 `createDingtalkRuntime` deps 增加 `userAgentModelService`。
- `app-weixin-services.ts`：`WeixinSessionService` 构造函数增加 `userAgentModelService`。
- `app-session-services.ts`：`ScheduledTaskService` 增加 setter（如 `setUserAgentModelPreference(...)`），避免改动现有长位置参数列表；该文件就是 `ScheduledTaskService` 的唯一构造点，构造后立即注入。
- `app-openapi-services.ts`：`OpenRunService` deps 增加 `userAgentModelService` 或收窄的 resolver。
- `app-routes.ts`：注册 `registerUserAgentModelRoutes`（用户侧 `/v1/users/me/agent-models` 与管理员侧 `/v1/users/:id/agent-models` 同文件），放在 `registerUserRoutes` 之后。
- 所有单测的窄 fake 需提供可选依赖的默认行为（未注入 = 无偏好，行为与改造前一致）。

### 6.7 审计

管理员代改不走独立审计表：写 info 日志 `[user-agent-model] admin=xx target=yy agent=zz model=nn`，
与现有用户管理操作同级；后续若要操作审计再单独立项。

## 7. 前端

### 7.1 客户端设置页「模型设置」

- 路由：`desktop/src/router/index.ts` 的 `settings` 子路由新增 `model-preferences`（name `ModelPreferences`）。
- 导航：`desktop/src/views/settings/SettingsView.vue` 侧栏新增「模型设置」，建议放在「消息通知」之后
  （属于个人偏好，靠近个人信息类）。
- 新页面 `desktop/src/views/settings/ModelPreferencesView.vue`：
  - 顶部说明一行：「为每个 Agent 设置你个人的默认模型；通过飞书、钉钉、微信或定时任务触发时优先使用。」
  - 表格列：Agent 名称 / 个人默认模型（下拉，含「跟随后台默认」）/ 后台默认（Agent 默认模型名，空则「系统默认」）/ 状态提示。
  - 下拉候选来自 `GET /models/active?scope=client`；保存即调 `PUT`，清空调 `DELETE`。
  - `agentAvailable=false` 的行（Agent 已停用/隐藏的已有偏好）只读展示并禁用下拉，提供「清除偏好」按钮，便于用户清理历史配置。
  - 偏好模型失效时：该行下拉显示「原模型已不可用」占位，`modelAvailable=false` 时给出 warning 标签并引导重选。
  - 开关关闭（`enabled=false`）：整页控件禁用，顶部显示 `el-alert`「该功能需管理员开启」，仍可浏览当前配置。
  - 空态：当前没有可见 Agent 时提示「暂无可配置的 Agent」。
- 与 `desktop/src/api` 的既有封装保持一致（`api.get/put/delete`），不新造拦截器。

### 7.2 web 新建任务预填

`TaskView.syncNewTaskModel` 的决策入参增加 `preferenceModelId`（从 `GET /v1/users/me/agent-models` 或本地缓存取），
`decideNewTaskModel` 的优先级改为：

```text
touched（本次新建态手选，最高）
  > preference（有效时）
  > explicitModelId（路由 / 上次会话带入，且仍在客户端可见或等于该 Agent 默认模型）
  > agentModelId（Agent 默认）
  > 全局默认
```

- `preference` 只在全局开关 `enabled=true` 且该行 `modelAvailable=true` 时参与；开关关闭、偏好缺失、模型失效都按无偏好处理。
- **缓存刷新**：偏好缓存（按 userId）在「进入新建态」「保存/清除偏好成功」「窗口重新获得焦点」时失效重拉；否则用户刚改完设置，新建任务仍会拿旧偏好。缓存里必须保存 `enabled` 状态，开关关闭时清空偏好分支。
- 拉取失败不阻断新建：按无偏好走原有 Agent 默认 → 全局默认链（服务端 `buildContext` 仍会兜底）。

> 只改预填，不改「新建会话显式落 `model_id`」的既有机制。

### 7.3 管理后台

- `admin/src/views/user/UserDetailDrawer.vue` 的 `el-tabs` 新增「模型偏好」Tab（`name="models"`，`lazy`），
  复用同一份列表组件（管理端宽表：Agent / 个人默认模型 / Agent 默认模型 / 操作）。
- 编辑、清空直接调管理侧接口；开关关闭时禁用编辑并提示。
- 抽屉打开时按需 `loadTab('models')`，沿用现有懒加载模式（`:406`）。

### 7.4 文案

- 用户页标题：「模型设置」
- 开关关闭提示：「个人模型偏好已由管理员关闭，当前配置暂不生效。如需调整，请联系管理员。」
- 管理端关闭提示：「个人模型偏好功能已关闭：用户配置保留但不生效，管理员也不可修改。」
- 后台默认列头提示：「未设置个人偏好时，飞书/钉钉/微信通道配置的模型优先于这里的 Agent 默认模型。」

## 8. 边界与异常

- **偏好模型失效**：降级到机器人/Agent/系统默认，偏好行保留；页面标记不可用。
- **Agent 停用或删除**：没有偏好的停用 Agent 不主动展示；如果该用户已有偏好，则保留一行只读项供用户清除。软删除的 Agent 无法再展示名称，按不存在处理；管理端对停用 Agent 同口径（只读、可清除、不可新增）。已有偏好行保留（重新启用即恢复）。
- **用户被删除**：行留存但无人读取，按需在用户删除流程里级联清理（本期不做，记为后续项）。
- **群聊多人**：同一会话按本轮运行身份切换模型；执行锁保证一轮内模型不变；队列场景按 §6.3 的重放规则保证「轮到谁发言用谁的偏好」。
- **并发消息**：飞书/钉钉入站队列与会话锁已串行化；模型写入必须在每轮真正执行前（队列消费时重放），不能只在消息到达/入队时写。
- **会话列表展示**：注入点写回 `session.model_id`，因此列表/详情显示的模型与实际调用一致；群聊会话会随最后发言者变化，这是设计使然。
- **统计口径**：`llm_call` 记录实际使用的模型 id，偏好切换不会污染旧数据。
- **管理员代改**：即时生效（下一条消息/下一次执行），无需用户重新登录。
- **开关切换**：只影响后续偏好解析，不影响已落库的 `session.model_id`；关闭后通道的下一条消息、定时任务的下一次执行按原机器人/Agent 配置重新覆盖。若产品要求「关闭瞬间所有会话立即回退」，需在 D10 之外引入模型来源标记或批量清空会话模型，另行立项。
- **模型可见性变更**：管理员把偏好模型设为 `client_visible=0` 后，偏好视为失效（D4），用户会看到「原模型已不可用」。
- **仅管理端模型**：`client_visible=0` 的模型仍可作为 Agent 默认模型 / 机器人配置使用，但不能被选为个人偏好（D4/D8 的既有语义）；如产品要让用户个人选择隐藏模型，需另做模型授权/可见性细分。
- **前端缓存**：偏好缓存按「进入新建态/保存偏好/窗口聚焦」刷新；多端修改后以服务端为准，不能长期持有旧偏好。

## 9. 迁移与兼容

- `V230__user_agent_model_preference.sql`：建表 + 开关设置行（`value='true'`、`category='Agent 与模型'`）；不回填、不改存量会话。
- 存量行为：所有入口无偏好 → 解析结果与今天完全一致。
- 上线顺序：后端（表 + 接口 + 注入）→ 客户端/管理端页面 → 最后按需在后台改开关。
- 回滚：关闭开关即可让后续解析失效；数据表可保留，不影响旧逻辑（已写回 `session.model_id` 的历史状态见 §8 的边界说明）。

## 10. 验证计划

单元测试：

- `resolveForUser`：优先级、开关关闭、模型停用/隐藏/删除、Agent 停用。
- `applyFeishuBotConfig`：私聊/群聊运行身份取值、偏好缺失回落机器人模型；**队列消费重放**（A/B 交错入队）。
- `applyBotConfig`（钉钉）：同上。
- `resolveWeixinModelId`：偏好 → 微信配置 → 全局默认。
- 定时任务执行前注入：直跑/`message_queue` 排队两种路径 × 有偏好/无偏好/开关关闭。
- `OpenRunService.run`：复用会话非空 `session.model_id` 时偏好仍生效（无偏好不覆盖）。
- `decideNewTaskModel`：`preference` 参与后的 `touched > preference > explicitModelId > agentDefault` 优先级、失效降级。
- 设置校验：`userModelPreference.enabled` 只接受 `true/false`；迁移值可被管理后台按分类批量保存。
- 权限：普通用户只能读写自己的偏好；`user:read` 可查看他人、`user:write` 可代改/清空；无权限返回 403。

集成/手动：

- 管理员给用户 A 配 Agent X 的模型 M1；A 在飞书私聊 @机器人 → 新会话模型为 M1。
- 群里 A、B 分别有不同偏好，交替发言（其中至少一次在会话忙时入队）→ 每轮都按实际发言者的偏好执行。
- A 在 web 对该会话手选 M2 发消息 → 本轮用 M2；下一条飞书消息 → 回到 M1。
- 管理员把 M1 停用 → 飞书回落机器人配置；用户页显示「原模型已不可用」。
- 关闭开关 → 用户页只读提示；飞书回到机器人配置；重新开启 → 偏好恢复生效。同时验证：开关关闭前已写回 `session.model_id` 的会话不会瞬时回退（按 §8 的边界预期）。
- 管理员代改 A 的偏好 → 下一条飞书消息即生效。
- 定时任务创建者 A 的偏好变更 → 下一次执行使用新模型（直跑与排队各验证一次）。
- OpenAPI/Signal 新建或复用会话 → 未显式带模型时使用发起用户偏好；带显式模型的 web/WS 路径不受影响。

## 11. 后续项（不在本期）

- 用户删除时的偏好级联清理。
- `mao-agent` CLI 增加 `mao model-pref` 之类的读写命令。
- 操作审计表（管理员代改留痕）。
- 若产品后续希望「改偏好不影响已创建的定时任务」，撤回 §6.4 的执行前注入即可。
- 若产品要求「关闭开关后历史会话立即全部回退」，增加模型来源标记（如 `session.model_source`）与批量清理/重算，另行立项。
