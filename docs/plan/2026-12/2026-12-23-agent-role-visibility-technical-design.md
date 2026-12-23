# 技术方案：Agent 按角色可见

- 状态：评审修订（2026-12-23）。需求可行，方案主路径可行；本版已按代码核对补齐不完善点（各处标注「**评审补充**」/「**评审修正**」）。
- 日期：2026-12-23
- 关联提案：[Agent 按角色可见](../../proposals/2026-12/2026-12-23-agent-role-visibility.md)
- 关联方案：[角色技能授权](../2026-11/2026-11-24-role-skill-grant-technical-design.md)、[系统指令按角色可见](../2026-11/2026-11-24-system-command-role-visibility-technical-design.md)、[模型「客户端可选」](../2026-11/2026-11-24-llm-model-client-visible-technical-design.md)
- 本轮只改方案文档，不进入功能开发。

## 评审结论（2026-12-23）

**需求可行。** 「岗位 Agent 只对对应角色开放」可以建立在现有 RBAC 角色、`client_visible`、客户端 `scope=client` 列表、以及 `POST /v1/sessions` / 会话内切换之上。未配置可见角色时保持今天的全员可见，存量零回填。渠道内部建会话、已配置自动化继续跑，与今天 `clientVisible=0` 时渠道仍可用同一口径。线上若只有 `ADMIN` / `USER`，要先建岗位角色，与角色技能授权同一前提，不是技术阻塞。

**方案主路径可行。** 关系表 `(agent_id, role_id)`、空行 = 全员可见、列表 / 创建 / 切换共用同一判定、管理口径与客户端口径分开，这几条与现网约束一致。

对照当前 `main` 后，原稿有几处会让拦截落空、误伤入口或前后端口径打架，已在正文修正：

1. **Embed 不是渠道内部入口。** SDK 与管理后台浮窗都走 `POST /v1/sessions`，且 `source` 由客户端自报（白名单含 `embed`）。按 `source=embed` 豁免等于给任意客户端开后门。Embed 必须跟桌面同一道客户端门。
2. **定时任务没有 Agent 下拉。** 设置页绑的是已有会话；会话列表按 D2 不过滤。原稿把定时任务写进「Agent 下拉跟随客户端口径」会对不上代码。
3. **桌面设置页 / 会话搜索现在请求不带 `scope` 的 `GET /v1/agents`。** 只收紧普通用户不够：带 `agent:read` 的管理员在客户端仍会拿到全量。这些页面必须改拉 `scope=client`。
4. **D9 给 `POST /v1/sessions` 补拦 `clientVisible=0` 后，Embed 今天能建「仅管理端」Agent 会话的行为会一起变。** 这是客户端门的连带结果，必须写明。
5. **Agent 的 `insert` / `updateById` 各自已开事务。** 可见角色行若写在事务外，创建成功、角色写入失败会留下全员可见的新 Agent。
6. **`PUT` 的 `visibleRoleIds: null`、管理列表 VO 的 N+1、角色下拉必须注册在 `/:id` 之前**，原稿没写死。

残留风险（接受，不在本期消除）：`GET /v1/agents/:id` 仍能按 id 读到含 `systemPrompt` 的详情；知道 id 仍能新建哨兵 / 调开放接口；删掉某 Agent 的最后一个可见角色后该 Agent 回到全员可见；角色可见不是详情保密，也不是运行时能力隔离。

## 0. 决策记录（2026-12-23 与需求方逐项确认）

| # | 议题 | 定稿 |
|---|---|---|
| D1 | 拦截入口 | 只拦客户端选用：列表、新建会话、会话内切换。飞书 / 钉钉 / 微信 / 开放接口 / 定时任务 / 信号哨兵不按角色拦截，继续用各自已配置的 Agent。**评审修正**：Embed / 管理后台浮窗走客户端 `POST /v1/sessions`，按客户端口径拦截，见 D23 |
| D2 | 失权后的旧会话 | 允许继续：可打开、可发消息、可看历史。禁止再新建该 Agent 的会话，禁止把其他会话切换到该 Agent。会话列表不过滤这些存量会话 |
| D3 | 管理员客户端口径 | 客户端不放行。`ADMIN` 角色、`agent:read`、`agent:write` 都不让客户端自动看见全部限制可见 Agent。只有管理后台，以及带管理权限且未走 `scope=client` 的列表，才看全量 |
| D4 | 空配置语义 | 授权表无有效行 = 全员可见。清空多选、或角色删光导致 0 行，都回到全员可见。不加 `visibility` 档位列 |
| D5 | 普通用户列表 | 无 `agent:read` / `agent:write` 的登录态，无论是否带 `scope=client`，都按客户端口径过滤（启用 + 客户端可见 + 角色可见）。有管理权限且未走 `scope=client` 的列表不过滤角色、不过滤 `clientVisible` |
| D6 | 自动化设置页下拉 | **评审修正**：信号哨兵、开放接口、会话搜索的 Agent 下拉跟随客户端口径。定时任务绑已有会话，没有 Agent 下拉，不改。已经配好的自动化继续跑，触发时不按角色拒绝。新建 / 改绑哨兵或开放接口时，服务端仍不按角色拒绝（与 D1 一致），只收窄下拉 |
| D7 | `GET /v1/agents/:id` | 保持今天：任意登录用户按 id 都能读详情。列表隐藏不等于详情隐藏。经验列表等同理，本次不改 |
| D8 | 边路 / 分叉 | 失权后，旧会话上的边路任务和分叉继续可用。它们继承父会话 Agent，不算重新选用 |
| D9 | 创建路径补拦 `clientVisible` | 客户端 `POST /v1/sessions` 同时拒绝 `clientVisible=0` 和角色不可见。渠道内部 `createSession` 不走这道门。**评审补充**：该 HTTP 路由上所有客户端自报来源（`web` / `embed` / `desktop` / `cli` / `android`）一律走这道门 |
| D10 | CLI 读写 | `mao agent create/update` 可写可见角色。`list` / `get` 在管理口径下展示 |
| D11 | 复制 Agent | 副本继承源 Agent 的可见角色 |
| D12 | 默认 Agent | 双向拒绝：默认 Agent 不能配成限制可见；已经限制可见的 Agent 不能设为默认。不自动清空角色，不自动改默认 |
| D13 | 角色页 | 只读列出「限制可见且包含本角色」的 Agent。编辑仍回 Agent 表单。角色页不可写可见关系 |
| D14 | CLI 部分更新 | 不传 `--visible-role-ids` = 不改；显式空 = 全员可见；传入 id 列表 = 覆盖。`create` 不传 = 全员可见。后端 `PUT` 同样：请求体没有该字段则保持，有字段则按数组覆盖。**评审补充**：`visibleRoleIds: null` 或非数组 → 400，不当成清空、也不当成不改 |
| D15 | 新建任务预填 | 预填的 Agent 若不在当前客户端可见列表中，静默回落到默认 Agent。不弹权限说明 |

未再提问、按现有惯例写入方案的实现定案：

| # | 议题 | 定稿 |
|---|---|---|
| D16 | 存储 | 新表 `agent_role_visibility`，不加 `agent.visibility` 列，不加数据库外键。删除由应用级联，与 `role_skill_grant` 相同 |
| D17 | 缓存 | 不缓存。列表一次查出全部授权行，内存过滤。角色成员或可见角色变更后，下一请求即生效 |
| D18 | 角色下拉 | 新增 `GET /v1/agents/role-options`，`agent:read` 或 `agent:write` 可调。不复用 `GET /v1/roles`（后者要 `role:read` 或 `user:write`，且带权限点） |
| D19 | VO 字段 | `visibleRoleIds` / `visibleRoleNames` 只给具备 Agent 管理权限的调用方。普通客户端列表和详情不返回角色名单 |
| D20 | 对话客户端 | `mao-agent` 拉 Agent 列表改为 `scope=client`，与桌面选择器同一口径。管理查看继续用 `mao agent list` |
| D21 | 模型偏好 | 用户侧「按 Agent 选模型」列表按角色可见过滤。已保存、但当前已不可见的偏好保留只读行，允许清除，口径对齐今天的 `clientVisible=0` |
| D22 | 判定身份 | 按登录用户 / 会话属主的角色判定。群聊执行身份不参与本判定，因为渠道入口本次不拦 |

评审补充的实现定案：

| # | 议题 | 定稿 |
|---|---|---|
| D23 | Embed | 不按 `source` 豁免。宿主页写死的 `agentId` 必须对该登录用户客户端可用（启用 + 客户端可见 + 角色可见）。已有 embed 会话按 D2 可继续打开。管理后台浮窗应配置全员可见且客户端可见的 Agent；创建失败不在 `embed.routes` 里按角色静默回落，避免换掉管理员指定的 Agent |
| D24 | 客户端页拉列表 | 桌面 / Web / 安卓上凡是「给当前用户挑 Agent」的请求一律 `scope=client`：选择器、信号哨兵、开放接口、会话搜索。管理后台继续不带 `scope` 或带 `includeDisabled` |
| D25 | 事务 | 可见角色行与 Agent 行写入同一事务。现有 `agentRepo.insert` / `updateById` 已各自开事务，角色行必须并进去，禁止先提交 Agent 再写角色 |
| D26 | 用户角色读取 | 用现有 `user_role` + `role.deleted = 0`。`PermissionService.getUserRoles` 已按未软删角色返回，可复用；不要只拿 `getUserRoleIds` 而不滤软删 |
| D27 | 列表 VO | 管理口径一次查出本页全部 Agent 的授权行和角色名，禁止在 `toVO` 里按 Agent 逐条查可见角色 |

## 1. 需求背景

产品定位是「按岗位构建的智能体」。角色已经能按岗位给 Agent 追加技能（`role_skill_grant`），系统指令也能按角色收可见范围。Agent 本身没有岗位边界。

今天任意登录用户都能看到并选用全部「启用 + 客户端可见」的 Agent。财务、人事、运维 Agent 一旦建出来，全员选择器里都会出现。「客户端可见」是全有或全无：关掉后所有普通客户端都看不到，管理员仍能配渠道。它表达不了「只给财务角色」。

知道 Agent id 还能绕过列表：`createSession` 只拦停用，不拦 `clientVisible=0`，也不看角色。会话内切换走 `assertAgentSwitchable`，拦停用和 `clientVisible`，同样不看角色。

## 2. 需求描述

给 Agent 增加「可见角色」。未配置时，行为与现在完全一致。配置后，只有命中角色的用户能在客户端看到、新建、切换到该 Agent。

### 2.1 做什么

1. 新增 `agent_role_visibility` 表。某 Agent 没有有效授权行时，可见性与今天相同。一旦有至少一行，客户端侧视为限制可见，用户任一角色命中即可。
2. 客户端列表、普通用户的 `GET /v1/agents`、新建会话、会话内切换，使用同一判定 `isAgentVisibleToUser(userId, agent)`。
3. 客户端新建会话同时拒绝 `clientVisible=0`。
4. 管理后台 Agent 表单「基本信息」增加「可见角色」多选。空 = 全员可见。默认 Agent 禁用该控件。列表状态列增加「限制可见」标签。复制 Agent 继承可见角色。
5. 角色页增加只读「可见 Agent」小节。
6. 默认 Agent 与限制可见双向互斥，保存时拒绝。
7. 用户失去角色后，旧会话可继续；不能新建、不能切换到该 Agent。边路和分叉算继续旧会话。
8. 普通用户的信号哨兵 / 开放接口 / 会话搜索下拉跟随客户端口径。已配置的自动化继续跑。**评审修正**：定时任务绑会话，不在此列。
9. 用户侧模型偏好列表按角色可见过滤；已有偏好保留只读行。
10. 新建任务预填到已不可见 Agent 时，静默回落默认 Agent。
11. `mao agent create/update` 可写 `--visible-role-ids`；管理口径 `list` / `get` 返回可见角色。`mao-agent` 改拉 `scope=client`。
12. 删除角色时清掉该角色的可见行；删除 Agent 时清掉该 Agent 的可见行。
13. 同步管理后台、桌面文档、mao-cli、CHANGELOG 碎片。
14. **评审补充**：Embed / 管理后台浮窗新建会话走同一道客户端门。桌面哨兵 / 开放接口 / 会话搜索改拉 `scope=client`。

### 2.2 不做什么

- 不按角色隐藏模型、MCP、HTTP 工具。
- 不把「可见角色」写回 `agent.skill_names`，也不按角色复制 Agent。
- 不改飞书 / 钉钉 / 微信 / 开放接口 / 定时任务 / 信号哨兵的 Agent 解析和运行时触发。用户从客户端打开自己名下的渠道会话，仍可打开。
- **评审修正**：不把 Embed 当成渠道内部入口豁免。不新增 Embed 专用建会话接口。
- 不做部门树、用户组。岗位继续用现有 RBAC 角色。线上若只有 `ADMIN` / `USER`，要先建岗位角色，与角色技能授权同一前提。
- 不做拒绝名单。
- 不改 Android 壳。安卓继续加载桌面 Web。
- 不追溯改写已有会话的 `agent_id`。
- 失权后不把旧会话改成只读，不从列表隐藏，不禁止边路和分叉。
- 不把 `GET /v1/agents/:id`、经验列表改成按角色隐藏。
- 不让管理员在客户端自动看见全部限制可见 Agent。
- 不在角色页提供可见 Agent 的写入。
- 不加可见性缓存，不加 `visibility` 档位列。
- 不改管理后台会话排查，不改渠道机器人配置页的 Agent 下拉（管理端继续全量）。
- **评审补充**：不在哨兵 / 开放接口的写入接口上按角色拒绝；不把定时任务改成选 Agent。

## 3. 现状（撰写时已核对）

| 事实 | 位置 |
|---|---|
| 客户端选择器走 `GET /v1/agents?scope=client`，只滤 `enabled` 与 `client_visible` | `desktop/src/stores/agent.ts`、`agent.repository.ts` `selectList` |
| 不带 `scope` 的 `GET /v1/agents` 返回全部启用 Agent，普通用户也能看到 `clientVisible=0` | `agent.routes.ts`；`mao agent list`、`mao-agent` `listAgents`、桌面设置页 / 会话搜索都走这条 |
| **评审补充**：桌面信号哨兵、开放接口、会话搜索请求的是不带 `scope` 的 `/agents` | `SignalWatchersView.vue`、`OpenApiView.vue`、`SessionSearchPopover.vue` |
| **评审补充**：定时任务新建绑已有会话，不拉 Agent 列表 | `ScheduledTaskEditDialog.vue` |
| `GET /v1/agents/:id` 任意登录用户可读，VO 含 `systemPrompt` | `agent.routes.ts` `toVO` |
| `createSession` 只校验 Agent 存在且启用；`enforceClientModel` 只守模型 | `session.service.ts` `createSession`；HTTP 路由传入 `{ enforceClientModel: true }` |
| **评审补充**：Embed SDK 创建会话走同一 `POST /v1/sessions`，body 带宿主配置的 `agentId` 与 `source: 'embed'` | `sdk/embed/src/core/session-manager.ts` |
| **评审补充**：`POST /v1/sessions` 的 `source` 允许客户端自报 `web` / `embed` / `desktop` / `cli` / `android` | `session.routes.ts` |
| 切换 Agent 走 `assertAgentSwitchable`：存在、启用、`clientVisible !== 0` | `session.service.ts` |
| 边路任务直接插 `SIDE_TASK`，继承父会话 `agentId`，不经 `createSession` | `streaming-ws-handler.ts` `handleCreateSideSession` |
| 飞书 / 钉钉 / 微信 / 开放接口内部 `createSession`，不经该 HTTP 路由的客户端门 | `app-feishu-messaging.ts`、`dingtalk/runtime.ts`、`weixin/session.service.ts`、`openapi/open-run.service.ts` |
| 默认 Agent 必须客户端可见；不可见 Agent 不能设为默认 | `agent.service.ts` 创建 / 更新 |
| 角色删除已级联清 `role_permission`、`role_skill_grant`、`user_command_role` | `permission.repository.ts` `softDeleteIfNoMembers` |
| 系统指令用显式 `visibility=all\|roles`，指定角色时至少勾一个；角色删光后保持「指定角色」并对所有人不可见 | `V204`、`admin-system-command.routes.ts` |
| Agent 管理权限用户才能拿 `includeDisabled` 和 `gitAllowedDomains` | `agent.routes.ts` |
| 用户模型偏好列表：客户端只列 `clientVisible=1` 的启用 Agent；已有偏好的隐藏 Agent 保留只读行 | `backend-ts/src/model/user-agent-model.service.ts` `listForUser` |
| 新建任务预填不检查 Agent 是否仍在选择器列表中 | `TaskView.vue` `resolveNewTaskDefaults` |
| **评审补充**：`agentRepo.insert` / `updateById` 已在仓储内开事务 | `agent.repository.ts` |
| **评审补充**：`GET /v1/agents/:id` 会把非数字路径当成非法 id；静态段必须先于 `/:id` 注册 | `common/request.ts` `pathId`；系统指令 `role-options` 同一写法 |
| 当前最大迁移号 `V256` | `backend-ts/db/migration/` |

系统指令选择显式档位，是因为清空多选会在不知情时变成全员可见。本需求按 D4 接受「空 = 全员可见」，因为 Agent 未配置必须等于今天的全员可见，存量不能回填；默认 Agent 又禁止被配成限制可见，工作台不会出现「谁都没有可用智能体」。

## 4. 技术选型

| 点 | 选择 | 理由 |
|---|---|---|
| 授权存储 | 关系表 `(agent_id, role_id)` | 按角色反查、删角色级联、审计都比 JSON 列干净 |
| 空语义 | 无行 = 全员可见 | 存量零迁移成本；与提案一致 |
| 多角色 | 并集 | 与权限、角色技能授权、系统指令一致 |
| 判定入口 | 只保留 `isAgentVisibleToUser` | 列表、创建、切换漏一处就会变成「看不见但建得出来」 |
| 客户端创建门 | HTTP 路由给 `createSession` 增加 `enforceClientAgent` | 与现有 `enforceClientModel` 同一手法；渠道内部调用不传该开关 |
| 管理 / 使用分口径 | 有管理权限且非 `scope=client` → 全量；否则客户端口径 | 管理后台、渠道配置、经验库反查继续拿全量 |
| 角色下拉 | Agent 域自己的 `role-options` | 只有 `agent:write`、没有 `role:read` 的账号也要能配可见角色 |
| 缓存 | 不做 | Agent 数量小；失效点多（改成员、改可见角色、删角色、删 Agent） |
| 外键 | 不加 | 与近期迁移、`role_skill_grant` 一致；Agent 是软删 |
| **评审补充**：Embed 豁免 | 不做 | `source` 可伪造；豁免会让桌面带上 `source=embed` 绕过角色门 |

## 5. 可见性规则

对用户 `U`、Agent `A`：

```text
clientUsable(A) =
  A.enabled = 1
  且 A.client_visible = 1
  且 (
    A 在 agent_role_visibility 中没有指向未软删角色的行
    或 U 的未软删角色与这些行相交
  )

isAgentVisibleToUser(U, A) = clientUsable(A)
```

补充：

- 多角色取并集。同时有财务和研发角色的用户，两个岗位的限制可见 Agent 都能看到。
- 授权行指向已软删角色时，该行不参与判定。忽略之后若有效行为 0，视为全员可见。
- `ADMIN` 只有被显式勾进可见角色时，客户端才看得到。管理列表不靠这条。
- 默认 Agent 保存后必须满足：启用、客户端可见、可见角色为空。
- 打开、续聊、边路、分叉已有会话：不调用本判定。
- 渠道 / 开放接口 / 定时 / 哨兵建会话或触发：不调用本判定。
- **评审补充**：`POST /v1/sessions`（含 Embed、mao-agent、桌面）调用本判定。

`GET /v1/agents` 口径：

| 调用方 | 参数 | 返回 |
|---|---|---|
| 任意登录用户 | `scope=client` | 客户端口径 |
| 无管理权限 | 不带 `scope` | 客户端口径（本次收紧） |
| 有 `agent:read` 或 `agent:write` | 不带 `scope` | 全部启用 Agent，含限制可见和 `clientVisible=0`；`includeDisabled=true` 时含停用 |
| 有管理权限 | `scope=client` | 仍按客户端口径。桌面选择器即使管理员登录也不放行 |

**评审补充**：客户端页面不得依赖「管理员不带 scope 也能碰巧当选择器」。管理员在桌面设置页若继续不带 `scope`，会看到全量，违反 D3 / D6。

## 6. 数据

落地文件：`backend-ts/db/migration/V257__agent_role_visibility.sql`。撰写时最大为 `V256`；若先落地了别的迁移，以当时最大号顺延，文件名与注释一起改。

```sql
CREATE TABLE IF NOT EXISTS `agent_role_visibility` (
    `id`         BIGINT PRIMARY KEY AUTO_INCREMENT,
    `agent_id`   BIGINT NOT NULL,
    `role_id`    BIGINT NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY `uk_agent_role_visibility` (`agent_id`, `role_id`),
    KEY `idx_agent_role_visibility_role` (`role_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='Agent 客户端可见角色；某 Agent 无有效行 = 全员可见';
```

存量不回填。升级后所有 Agent 都是 0 行，行为与今天一致。

级联：

- 删除角色：在现有事务里增加 `DELETE FROM agent_role_visibility WHERE role_id = ?`。若某 Agent 因此变成 0 行，自动回到全员可见。
- 删除 Agent：`deleteAgent` 增加按 `agent_id` 删行。Agent 是软删，可见行物理删除，与 `role_skill_grant.deleteByAgentId` 相同。
- 读路径忽略已软删角色，作为级联失败后的兜底。

## 7. 后端

### 7.1 判定服务

新建 `backend-ts/src/agent/agent-role-visibility.service.ts`（名称以实现时目录惯例为准）：

- `listRoleIdsByAgentIds(agentIds)`：一次查出这些 Agent 的授权行。
- `listVisibleRoleIds(agentId)` / `replaceVisibleRoles(agentId, roleIds)`。
- `listRestrictedAgentsForRole(roleId)`：角色页反查，只返回限制可见且包含该角色的 Agent。
- `isAgentVisibleToUser(userId, agent)`：实现第 5 节规则。
- `filterAgentsForClient(userId, agents)`：列表内存过滤。
- `deleteByAgentId` / `deleteByRoleId`。

用户角色从现有 `user_role` 读取，只保留 `role.deleted = 0`（D26）。

写入校验，失败则整单不写：

- `visibleRoleIds` 缺省：创建视为 `[]`；更新视为不改。
- **评审补充**：更新时该字段为 `null` 或非数组 → 400。
- 每项必须是正整数，去重。
- 每个 id 必须是未软删角色，否则 400「角色不存在或已删除」。
- 合并后的最终状态若 `isDefault=1` 且角色列表非空：400「默认 Agent 必须对全员可见」。
- 合并后的最终状态若要把限制可见 Agent 设为默认：400「限制可见的 Agent 不能设为默认，请先清空可见角色」。
- Agent 行更新与角色行替换同一事务（D25）。创建时角色行与 `agent` insert、首条提示词版本同一事务。

`createAgent` / `updateAgent` 增加 `visibleRoleIds` 参数。复制走创建接口，由前端把源 Agent 的 `visibleRoleIds` 带上。管理端编辑 / 复制先 `GET /v1/agents/:id`，详情在管理权限下带这些字段。

### 7.2 接入点

| 入口 | 行为 |
|---|---|
| `GET /v1/agents` | 按第 5 节口径过滤。管理口径 VO 带 `visibleRoleIds`、`visibleRoleNames`（角色名升序）。空限制时管理口径返回空数组，便于列表判断「限制可见」 |
| `GET /v1/agents/role-options` | 新接口，必须注册在 `/:id` 之前。返回未软删角色的 `id` / `name` / `code`。`agent:read` 或 `agent:write` |
| `GET /v1/agents/:id` | 不按角色隐藏。管理权限调用方带可见角色字段 |
| `POST /v1/agents`、`PUT /v1/agents/:id` | 接受 `visibleRoleIds`。`PUT` 未传该字段则保持原行 |
| `GET /v1/roles/:id/visible-agents` | 角色页反查。`role:read`。只读 |
| `POST /v1/sessions` | `createSession(..., { enforceClientModel: true, enforceClientAgent: true })`。`enforceClientAgent` 时：`clientVisible=0` → 400「该 Agent 不对客户端开放」；角色不可见 → 400「该 Agent 对当前账号不可用」。`agentId` 为空时先回落默认 Agent，再对解析后的 Agent 做同一校验 |
| `PATCH /v1/sessions/:id` 切 Agent | `assertAgentSwitchable(agentId, userId)` 增加角色判定，文案同上 |
| 渠道 / 开放 / 定时 / 哨兵 / 微信内部 `createSession` | 不传 `enforceClientAgent` |
| 边路 / 分叉 | 不校验角色可见 |
| `GET /v1/users/me/agent-models` | 基础列表再按 `isAgentVisibleToUser` 过滤；已有偏好的不可见 Agent 保留只读行，`agentAvailable=false` |
| `PUT /v1/users/me/agent-models/:agentId` | 客户端写入时，角色不可见与今天 `clientVisible=0` 一样拒绝 |
| **评审补充**：管理端 `GET/PUT /v1/users/:id/agent-models` | 继续 `includeAllAgents`，不按被查看用户的角色过滤 |

`assertAgentSwitchable` 现在不接收 `userId`。切换入口能拿到会话属主，把属主 id 传进去。属主以外的人本来就不能改这条会话。

`createSession` 在 `agentId` 为空时回落默认 Agent。默认 Agent 保证全员可见，回落不会踩限制可见。

**评审补充**：不要用 `body.source === 'embed'` 决定是否 `enforceClientAgent`。

### 7.3 列表过滤实现

`AgentService.listAgents` 增加调用方上下文：`userId`、是否客户端口径。客户端口径下：

1. 仓储按启用且 `client_visible=1` 取出 Agent。**评审补充**：普通用户即使不带 `scope`，路由也必须把 `clientVisibleOnly` 置真，不能只在内存里补角色过滤。
2. 一次查出这些 Agent 的授权行，以及当前用户角色。
3. 内存丢掉角色不可见项。

禁止对每个 Agent 单独查授权表。管理口径列表组装 `visibleRoleIds` / `visibleRoleNames` 时同样一次查出（D27）。今天 `toVO` 已按 Agent 拉经验与推荐问题，不要再叠加按 Agent 查可见角色。

## 8. 管理后台

### 8.1 Agent 表单

`AgentFormDialog.vue`「基本信息」、放在「客户端可见」下方：

- 标签「可见角色」。
- 多选，选项来自 `GET /v1/agents/role-options`。
- 占位「不选则全员可见」。
- 辅助文案：选了角色后，只有这些角色的用户能在客户端看到、新建、切换到该 Agent；飞书 / 钉钉等渠道绑定不受影响。Embed 浮窗走客户端创建，未命中角色的登录用户建不了新会话。
- 辅助文案补一句：不要把岗位 Agent 只授给 `USER` 这类人人都有的角色，否则等于全员可见。口径对齐角色页技能授权提示。
- 保存前展示「当前将对全员可见」或「当前将对 N 个角色可见」。
- 默认 Agent：控件禁用，说明「默认 Agent 必须对全员可见」。勾上默认时若已选角色，清空多选并提示。
- 编辑回显用详情里的 `visibleRoleIds`。
- 复制模式带上源 Agent 的可见角色。提交 payload 必须带 `visibleRoleIds`。

### 8.2 Agent 列表

状态列在「仅管理端」旁：若 `visibleRoleIds.length > 0`，增加「限制可见」标签，悬停展示角色名。

### 8.3 角色页

`RolePermissionView.vue` 右侧现有「权限」「技能」之外，增加只读 Tab「可见 Agent」：

- 列出限制可见且包含本角色的 Agent 名。
- 空态：「没有仅对该角色开放的 Agent。全员可见的 Agent 不在此列出。」
- 提供跳到 Agent 管理的说明，本页不能改可见关系。
- 该 Tab 不走技能那种「未保存离开」拦截。

删除角色确认文案补上「以及 Agent 可见范围里指向该角色的行」。现文案已包含权限、技能授权和系统指令可见范围，在同一句里追加即可。

### 8.4 管理后台浮窗

系统设置里的浮窗 Agent 下拉继续全量。保存不按角色拦截。文档写明：浮窗要给后台登录用户用时，该 Agent 必须全员可见且客户端可见；否则未命中角色的管理员打开浮窗后，新建会话会失败。

## 9. 桌面 / Web / 安卓

选择器继续只吃 `GET /v1/agents?scope=client`。服务端滤完后，列表自然变短，选择器本身不加角色 UI。

必须改的客户端行为：

1. `TaskView.vue` 进入新建态时，若预填 `agentId` 不在 `agentStore.agents` 中，改用默认 Agent；没有默认则用列表第一项。覆盖：从旧会话点新建、URL `agentId`、`lastViewedSession`。
2. **评审修正**：设置页信号哨兵、开放接口、会话搜索改为请求 `GET /v1/agents?scope=client`。不能只靠 D5 收紧普通用户：管理员在桌面不带 `scope` 仍拿全量。前端不必再按角色滤一遍。
3. 「按 Agent 选模型」页吃用户侧偏好接口，随后端列表变短。
4. 打开旧会话仍走 `GET /v1/agents/:id`，按 D7 保持可读取。会话内切换器只列出当前客户端可见 Agent；当前会话绑的 Agent 若已不可见，切换器可以继续显示当前值，但不能再从其他会话切回来。侧栏 Agent 名继续用会话 VO 的 `agentName` 兜底，不要求该 Agent 仍在选择器列表中。
5. **评审补充**：定时任务页不改。

安卓壳不改。

## 10. CLI

### 10.1 mao-cli

`skills/mao-cli/lib/commands/agent.js`：

- `create` / `update` 增加 `--visible-role-ids`。
- 不传：不写该字段。
- 显式空（`--visible-role-ids ''`）：提交 `visibleRoleIds: []`，恢复全员可见。
- `--visible-role-ids 3,4`：覆盖为这些角色。
- `create` 不传：不提交该字段，后端按全员可见。
- `update` 只改名称时不带该字段，可见角色保持不变。

`list` / `get` 不用改请求。普通登录态下列表变短；管理账号 `list --include-disabled` 仍全量，返回体带可见角色字段。

文档同步：`reference/agent.md`、`reference/admin.md`、`reference/role.md`、`reference/desktop.md`。写清：未配置 = 全员可见；限制后客户端列表 / 新建 / 切换按角色；渠道与已配置自动化不拦；失权后旧会话可继续；Embed 走客户端创建门。

### 10.2 mao-agent

`agent-cli/src/rest/rest-client.ts` 的 `listAgents` 增加 `scope=client`。`--agent <id>` 解析不到限制可见 Agent 时，维持现有「找不到 Agent」错误。已有会话的 `resume` 不靠这份列表选 Agent。`resolveAgent` 在按 id 找不到时会再拉一次列表，两次都必须带 `scope=client`，不能第二次退回全量。创建会话仍走 `POST /v1/sessions`，服务端门是最后一道。

## 11. 实现步骤

1. 迁移建表。
2. 仓储、判定服务、角色删除 / Agent 删除级联。
3. Agent 创建 / 更新写入可见角色，守默认 Agent 双向互斥；角色行并入现有仓储事务。
4. 列表按口径过滤；补 `role-options` 与角色反查接口。
5. `createSession` 客户端门、`assertAgentSwitchable` 补角色与（创建路径）`clientVisible`。
6. 用户模型偏好列表与写入跟上客户端口径。
7. 管理后台表单、列表标签、角色页只读反查、复制继承。
8. 桌面新建任务预填回落；哨兵 / 开放接口 / 会话搜索改拉 `scope=client`。
9. mao-cli 参数与 mao-agent `scope=client`。
10. 单测、admin / desktop 构建、文档与 CHANGELOG 碎片。

## 12. 落地清单

### 后端

- [ ] `V257__agent_role_visibility.sql`（或顺延后的实际编号）
- [ ] `agent_role_visibility` 仓储与判定服务
- [ ] `agent.service.ts` 创建 / 更新 / 删除接入；角色行并入 insert/update 事务
- [ ] `agent.routes.ts` 列表口径、VO 字段、`role-options`、写入字段
- [ ] `permission.repository.ts` 删角色时清可见行
- [ ] `permission.routes.ts` 角色反查
- [ ] `session.routes.ts` / `session.service.ts` 创建与切换
- [ ] `backend-ts/src/model/user-agent-model.service.ts` 列表与写入
- [ ] 对应 `*.spec.ts`（含 Embed 来源不能豁免、普通用户不带 scope 也走客户端口径、管理员 `scope=client` 仍过滤）

### 契约与前端

- [ ] `shared/contracts/src/agent.ts` 的 `AgentVO` 增加管理侧字段
- [ ] `admin/src/views/agent/AgentFormDialog.vue`
- [ ] `admin/src/views/agent/AgentListView.vue`
- [ ] `admin/src/views/permission/RolePermissionView.vue`
- [ ] `desktop/src/views/task/TaskView.vue` 预填回落
- [ ] `desktop/src/views/settings/SignalWatchersView.vue`、`OpenApiView.vue`、`desktop/src/components/search/SessionSearchPopover.vue` 改拉 `scope=client`
- [ ] 会话内切换器：不可见 Agent 不能作为切换目标（列表已过滤则只需确认）

### CLI 与文档

- [ ] `skills/mao-cli/lib/commands/agent.js`
- [ ] `agent-cli` `listAgents` 带 `scope=client`；`resolveAgent` 二次拉列表同样带上
- [ ] `skills/mao-cli/reference/agent.md`、`admin.md`、`role.md`、`desktop.md`
- [ ] `changelog/unreleased/2026-12-23-agent-role-visibility.md`
- [ ] 产品文档里「`mao agent list` 不传 scope 仍是全量」的句子，改成普通登录态跟随客户端口径

### 验证

- [ ] `cd backend-ts && npm test`（输出落盘后 grep 摘要）
- [ ] `cd admin && npm run build`
- [ ] `cd desktop && npm run build`
- [ ] `cd agent-cli && npm test`

## 13. 验收

| 场景 | 期望 |
|---|---|
| 所有 Agent 都未配可见角色 | 客户端列表与现在一致 |
| 财务 Agent 仅授权「财务」 | 财务用户看得到；研发用户列表没有；研发用该 id 调 `POST /v1/sessions` 失败，文案「该 Agent 对当前账号不可用」 |
| 研发用户对财务 Agent 发 `POST /v1/sessions` 且 `source=embed` | 同样失败。不能靠自报来源绕过 |
| 用户同时有财务 + 研发 | 两个岗位的限制可见 Agent 都能看到 |
| 把默认 Agent 配成限制可见 | 保存失败 |
| 把限制可见 Agent 设为默认 | 保存失败 |
| 用户被移出财务角色后打开旧财务会话 | 能继续聊、能开边路和分叉；新建任务选不到该 Agent；预填该 Agent 时回落默认 Agent |
| 飞书机器人仍绑定该财务 Agent | 已绑定用户在飞书里照常触发 |
| 已配置的定时任务 / 哨兵 / 开放接口指向该 Agent | 继续触发，不因角色被拒 |
| 研发用户打开哨兵 / 开放接口设置页、会话搜索 | 下拉里没有该财务 Agent |
| 管理员登录桌面后打开哨兵 / 开放接口 / 会话搜索 | 下拉同样按自己的角色过滤，不出现未授权的限制可见 Agent |
| 管理后台 Agent 列表 | 仍显示全部 Agent，限制可见项带标签 |
| 管理员用桌面客户端 | 选择器同样按自己的角色过滤，不自动看到全部岗位 Agent |
| 普通用户 `mao agent list` | 看不到限制可见且自己未命中的 Agent，也看不到 `clientVisible=0` 的 Agent |
| 管理员 `mao agent list --include-disabled` | 全量，含限制可见 |
| `mao agent update --id N --name x` 不带 `--visible-role-ids` | 可见角色不变 |
| `mao agent update --id N --visible-role-ids ''` | 恢复全员可见 |
| 复制财务 Agent | 副本仍只对财务角色可见 |
| 删除财务角色（无成员） | 该角色从各 Agent 可见行中去掉；若某 Agent 不再有任何有效行，回到全员可见 |
| Embed 宿主配置了财务 Agent | 财务用户可新建；研发用户新建失败。已有 embed 会话仍可打开 |
| 管理后台浮窗配了仅财务可见的 Agent | 未命中财务角色的管理员新建浮窗会话失败 |
| 回归 | 后端测试、admin / desktop 构建、agent-cli 测试通过 |

## 14. 风险与回退

| 风险 | 对策 |
|---|---|
| 管理员误把常用 Agent 限制到错误角色 | 空多选 = 全员可见；保存前展示将对谁可见；列表打「限制可见」标签 |
| 只藏列表、创建接口漏拦 | 创建与切换共用同一判定；单测锁列表、创建、切换三条入口，并锁 `source=embed` 不能豁免 |
| 普通用户列表收紧后，CLI 再也看不到仅管理端 Agent | 这是 D5 的目标行为。管理查看走管理权限账号 |
| 渠道用户从飞书卡片跳进客户端，发现选择器里没有该 Agent | 打开已有会话不校验角色；只拦新建与切换 |
| 角色技能授权与角色可见配拧 | 文档写明：先决定谁能用这个 Agent，再决定这个 Agent 上追加哪些岗位技能 |
| `GET /v1/agents/:id` 仍能按 id 读到详情 | 按 D7 接受。本次边界是选用，不是详情保密 |
| **评审补充**：删掉最后一个可见角色后 Agent 回到全员可见 | 删除确认文案写明。若要继续隐藏，先改可见角色或关闭客户端可见 |
| **评审补充**：知道 id 仍能新建哨兵或调用开放接口 | 按 D1 / D6 接受。本次只收窄下拉与客户端选用 |
| **评审补充**：Embed / 浮窗今天能对 `clientVisible=0` 的 Agent 建会话，落地后不能 | 这是 D9 的连带结果。宿主页与后台浮窗改为配置客户端可见且对目标用户角色可见的 Agent |
| 回退 | 停用判定函数（视为全员可见）并恢复列表过滤即可；表可留 |

## 15. 文档同步（实施时）

功能落地时同步改这些，不改历史设计与 review 文档：

- `skills/mao-cli/reference/agent.md`：列表口径、`create/update` 参数、可见角色语义
- `skills/mao-cli/reference/admin.md`：Agent 表单、角色页、删除角色级联、浮窗 Agent 须对目标用户客户端可用
- `skills/mao-cli/reference/role.md`：删除角色时清 Agent 可见行；角色页只读反查
- `skills/mao-cli/reference/desktop.md`：新建任务列表按岗位角色过滤；哨兵 / 开放接口 / 会话搜索下拉同一口径
- `changelog/unreleased/2026-12-23-agent-role-visibility.md`：后端、管理后台、前端、mao-cli、mao-agent 各写用户可见条目
