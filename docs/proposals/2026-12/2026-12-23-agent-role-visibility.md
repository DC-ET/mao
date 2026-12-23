# 提案：Agent 按角色可见——岗位智能体只对对应岗位开放

> 产品定位写的是「按岗位构建的智能体」，但今天任意登录用户都能看到并选用全部「启用 + 客户端可见」的 Agent。角色已经能按岗位追加技能（`role_skill_grant`），系统指令也能按角色收可见范围；唯独 Agent 本身没有岗位边界。财务、人事、运维 Agent 一旦建出来，全员选择器里都会出现。本提案给 Agent 增加「可见角色」：未配置时行为与现在完全一致；配置后，只有命中角色的用户能在客户端看到、新建、切换到该 Agent。

- 状态：待评审
- 日期：2026-12-23
- 提案总览见 [docs/proposals/README.md](../README.md)
- 规模：中（约 2.5-3.5 人日；1 次迁移；backend 授权表 + 列表/创建/切换校验；admin Agent 表单与角色页只读反查；desktop 选择器自然变短；mao-cli 文档与 `mao agent` 说明）
- 关联：`backend-ts/src/agent/agent.service.ts`（`listAgents` 不按用户过滤）、`backend-ts/src/agent/agent.repository.ts`（`client_visible = 1`）、`backend-ts/src/session/session.service.ts`（`createSession` 只拦停用，`assertAgentSwitchable` 拦停用与 `clientVisible`）、`admin/src/views/agent/`、`docs/plan/2026-11/2026-11-24-role-skill-grant-technical-design.md`（角色=岗位的既有口径）

## 1. 背景与现状

| 现状 | 问题 |
|---|---|
| `GET /v1/agents?scope=client` 只过滤 `enabled` 与 `client_visible` | 岗位 Agent 对全员可见，选择器被无关 Agent 占满 |
| `createSession` 校验 Agent 存在且启用，不校验调用人角色 | 知道 id 就能建会话，列表隐藏不够 |
| 会话内切换走 `assertAgentSwitchable`，同样不看角色 | 运行中也能切到不该用的岗位 Agent |
| 角色技能授权是「往 Agent 上追加技能」 | 解决的是同一 Agent 上技能不同，解决不了「这个 Agent 根本不该给这个人」 |
| 系统指令已支持按角色可见 | 同类治理在指令上有、在 Agent 上没有 |
| 飞书 / 钉钉机器人绑定固定 Agent；`clientVisible=0` 时渠道仍可用 | 渠道与客户端可见性已经分叉，角色可见必须单独定义渠道口径 |

「客户端可见」是全有或全无：关掉后所有普通客户端都看不到，管理员仍能配渠道。它不能表达「只给财务角色」。

## 2. 目标 / 非目标

**目标**

1. 新增 `agent_role_visibility` 表：`(agent_id, role_id)` 唯一。某 Agent 在该表中**没有任何行**时，可见性与今天完全相同（启用且客户端可见即可）。一旦有至少一行，客户端侧视为「限制可见」，仅当用户的任一角色命中其中一行时可见。
2. 客户端列表、新建会话、会话内切换 Agent，三处使用同一判定函数 `isAgentVisibleToUser(userId, agent)`。管理员持 `agent:read` / `agent:write` 拉管理列表时不过滤。
3. 管理后台 Agent 编辑「基本信息」增加「可见角色」多选：空=全员可见（默认）；选了角色后保存为限制可见。角色页可只读看到「该角色能看到哪些限制可见 Agent」。
4. 默认 Agent 禁止改成限制可见：保存时若目标是默认 Agent 且角色列表非空，直接拒绝。避免新用户进工作台没有可用智能体。
5. 用户失去某角色后：已有会话可继续聊、可看历史；不能再新建该 Agent 的会话，也不能把其他会话切换到该 Agent。会话列表不过滤这些存量会话。
6. `mao agent list` 对普通登录态跟随客户端可见口径；`--include-disabled` 仍要求管理权限，管理口径不过滤角色。

**非目标**

- 不按角色隐藏模型、MCP、HTTP 工具。那些继续走现有绑定与权限点。
- 不把「可见角色」写回 `agent.skill_names`，也不按角色复制 Agent。
- 不改飞书 / 钉钉 / 微信 / Embed / 开放接口 / 定时任务 / 信号哨兵的 Agent 解析：这些入口继续用各自配置的 Agent，不受角色可见限制（与今天 `clientVisible=0` 时渠道仍可用同一口径）。用户从客户端打开这些渠道会话时，只要会话属主是自己，仍可打开。
- 不做部门树、用户组。岗位继续用现有 RBAC 角色；线上若只有 `ADMIN` / `USER`，需要先建岗位角色，与角色技能授权同一前提。
- 不做「拒绝名单」。要排除某人，就不把他放进可见角色。
- 不改 Android 壳；安卓继续加载桌面 Web。
- 不追溯改写已有会话的 `agent_id`。

## 3. 方案设计

### 3.1 数据

```sql
CREATE TABLE agent_role_visibility (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  agent_id   BIGINT NOT NULL,
  role_id    BIGINT NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uk_agent_role (agent_id, role_id),
  KEY idx_agent_role_role (role_id)
);
```

不在 `agent` 表加 JSON 列：角色删除、按角色反查、审计都走关系表更干净。删除角色时级联删这些行；若某 Agent 因此变成 0 行，自动回到「全员可见」。删除 Agent 时级联删行。

### 3.2 判定

```
isAgentVisibleToUser(userId, agent):
  若 agent 在 agent_role_visibility 中无行 → true
  否则 user 的 role_id 集合与这些行相交 → true
  否则 → false
```

多角色取并集，与角色技能授权一致。`ADMIN` 角色若被显式勾进某 Agent 的可见角色，该管理员在客户端也能看到；管理后台列表始终全量，不靠这条。

缓存：按 `userId` 缓存角色 id 集合、按 `agentId` 缓存可见角色集合，TTL 30s；角色成员变更、Agent 保存可见角色后主动失效。列表接口一次查出全部限制可见 Agent 的授权行，内存过滤，避免 N+1。

### 3.3 接入点

| 入口 | 行为 |
|---|---|
| `GET /v1/agents?scope=client` | 过滤掉对当前用户不可见的 Agent |
| `POST /v1/sessions`（客户端） | 不可见则 400「该 Agent 对当前账号不可用」 |
| 会话内切换 Agent | 同上，复用扩展后的 `assertAgentSwitchable` |
| 管理后台 `GET /v1/agents` | 不过滤 |
| 渠道 / 开放接口 / 定时 / 哨兵建会话 | 不过滤（见非目标） |

`createSession` 今天对客户端也没拦 `clientVisible=0`（只靠列表不展示）。本提案在客户端创建路径补上角色可见校验时，顺手把 `clientVisible=0` 一并拦掉，避免只藏列表、不藏创建。渠道内部 `createSession` 不走这道门。

### 3.4 管理后台

- Agent 表单「基本信息」：「可见角色」多选，占位「不选则全员可见」。默认 Agent 该控件禁用并说明原因。
- 角色页新增只读「可见 Agent」小节，列出限制可见且包含本角色的 Agent 名；编辑仍回 Agent 表单，避免两处可写。

## 4. 改动面（预估）

| 层 | 改动 | 量级 |
|---|---|---|
| backend DB | 新迁移建表 | ~15 行 SQL |
| backend | 判定服务 + list/create/switch 接入 + 角色删除级联 | ~180 行 |
| backend 测试 | 无行全员可见、多角色并集、失权后存量会话可继续、默认 Agent 拒绝限制、渠道创建不受限 | ~150 行 |
| admin | Agent 表单多选 + 角色页只读反查 | ~80 行 |
| desktop | 选择器吃过滤后的列表，无独立 UI | 少量 |
| mao-cli | `agent.md` / `admin.md` 补可见角色说明 | 少量 |

## 5. 验收

| 场景 | 期望 |
|---|---|
| 所有 Agent 都未配可见角色 | 客户端列表与现在完全一致 |
| 财务 Agent 仅授权「财务」角色 | 财务用户看得到；研发用户列表没有；研发用该 id 调 `POST /v1/sessions` 失败 |
| 用户同时有财务+研发角色 | 两个岗位的限制可见 Agent 都能看到 |
| 把默认 Agent 配成限制可见 | 保存失败，文案说明默认 Agent 必须全员可见 |
| 用户被移出财务角色后打开旧财务会话 | 能继续聊；新建任务选不到该 Agent |
| 飞书机器人仍绑定该财务 Agent | 已绑定用户在飞书里照常触发，不因角色被拒 |
| 管理后台 Agent 列表 | 仍显示全部 Agent，含限制可见项 |
| 回归 | `cd backend-ts && npm test`、`cd admin && npm run build`、`cd desktop && npm run build` 通过 |

## 6. 风险与回退

| 风险 | 对策 |
|---|---|
| 管理员误把常用 Agent 限制到空角色集合以外 | 空多选=全员可见；保存前展示「当前将对 N 个角色可见」 |
| 只藏列表、创建接口漏拦 | 创建与切换与列表共用同一函数，单测锁三条入口 |
| 渠道用户从飞书卡片跳进客户端后发现自己「不该」看到该 Agent | 打开已有会话不校验角色可见；只拦新建与切换 |
| 角色技能授权与角色可见被配拧 | 文档写明：先决定谁能用这个 Agent，再决定这个 Agent 上追加哪些岗位技能 |
| 回退 | 停用判定函数（视为全员可见）即可恢复旧行为；表可留 |

## 7. 待决策点

1. **渠道会话是否也按角色拦截？** 现方案不拦截，与 `clientVisible` 渠道口径一致。若要求「没权限的人在飞书里也不能用财务机器人」，要另改各通道入站，且未绑定角色的机器人会大面积拒识。
2. **`ADMIN` 角色是否在客户端自动看见全部限制可见 Agent？** 现方案否：客户端跟角色命中走，管理后台才看全量。避免管理员日常选择器被所有岗位 Agent 填满。
3. **失权后是否禁止继续向旧会话发消息？** 现方案允许继续，避免做到一半的任务被锁死。若合规要求「立刻停用」，再单独立项。
