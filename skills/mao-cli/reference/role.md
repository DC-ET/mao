# role / permission — 角色与权限

## 用途

管理角色、给角色赋权限点、列出全部权限点。用户绑角色见 `reference/user.md` 的 `user assign-roles`。查看某角色下有哪些用户：`mao user list --role-id <id>`。查看还没有该角色的用户：`mao user list --exclude-role-id <id>`。管理后台角色列表的「成员」打开左右两栏弹窗，左栏用 `excludeRoleId`、右栏用 `roleId`。

## 命令选择

| 场景 | 命令 |
|------|------|
| 查看所有角色 | `role list` |
| 新建角色 | `role create` |
| 改角色名/描述 | `role update` |
| 删除没有成员的角色 | `role delete` |
| 给角色设权限 | `role assign-permissions` |
| 角色侧批量加成员 | `role add-users` |
| 角色侧批量移成员 | `role remove-users` |
| 查看全部角色技能授权 | `role grants` |
| 查看角色追加的系统技能 | `role skills` |
| 覆盖保存角色技能授权 | `role assign-skills` |
| 查看权限点目录 | `permission list` |

## 命令：role list

无业务参数。`GET /roles`

```bash
mao role list
```

返回角色列表，项含 `id`、`name`、`code`、`description`、`permissionIds`、`userCount`。

## 命令：role create

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--name` | 是 | 字符串 | 角色显示名 | `name` |
| `--code` | 是 | 字符串 | 角色编码（稳定标识） | `code` |
| `--description` | 否 | 字符串 | 描述 | `description` |

`POST /roles`

```bash
mao role create --name 运营 --code ops --description '运营人员'
```

## 命令：role update

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--id` | 是 | 整数 | 角色 ID | 路径 |
| `--name` | 是 | 字符串 | 新名称 | `name` |
| `--description` | 否 | 字符串 | 描述 | `description` |

`PUT /roles/{id}`

```bash
mao role update --id 2 --name 高级运营 --description '更新说明'
```

## 命令：role delete

| 参数 | 必填 | 类型 | 含义 | 后端 |
|------|------|------|------|------|
| `--id` | 是 | 整数 | 角色 ID | `DELETE /roles/{id}` |

只删除没有成员的角色。`ADMIN`（系统管理员）和 `USER`（普通用户）是预置角色，删除会被拒绝。角色下还有成员时也会被拒绝，需要先把成员移出。删除后该角色的权限、技能授权、系统指令里指向它的可见范围，以及 Agent 可见范围里指向该角色的行会一并去掉；若某 Agent 因此不再有任何有效可见角色，会回到全员可见。名称和编码可以再次使用。需要 `role:write`。管理后台角色页「可见 Agent」页签只读列出限制可见且包含本角色的 Agent。

```bash
mao role delete --id 3
```

## 命令：role assign-permissions

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--id` | 是 | 整数 | 角色 ID | 路径 |
| `--permission-ids` | 是 | 逗号分隔整数 | 权限点 ID 完整列表 | `permissionIds` |

`PUT /roles/{id}/permissions`

先用 `permission list` 取得权限 ID。

```bash
mao permission list
mao role assign-permissions --id 2 --permission-ids 1,2,3,5
```

## 命令：role add-users / remove-users

| 参数 | 必填 | 类型 | 含义 | 后端 |
|------|------|------|------|------|
| `--id` | 是 | 整数 | 角色 ID | 路径 |
| `--user-ids` | 是 | 逗号分隔整数 | 用户 ID 列表 | `userIds` |

- `role add-users`：`POST /roles/{id}/users`，幂等（已加入的跳过），返回实际新增数。
- `role remove-users`：`DELETE /roles/{id}/users`（userIds 走 DELETE body），幂等；`ADMIN` 角色带最后管理员守卫。

均需要 `role:write`。

```bash
mao role add-users --id 2 --user-ids 5,6
mao role remove-users --id 2 --user-ids 6
```

## 命令：role grants

无业务参数。`GET /role-skill-grants`（需 `role:read`），返回全部角色技能授权的全局列表。

```bash
mao role grants --json
```

## 命令：role skills

| 参数 | 必填 | 类型 | 含义 | 后端 |
|------|------|------|------|------|
| `--id` | 是 | 整数 | 角色 ID | `GET /roles/{id}/skills` |

返回该角色追加的系统技能。`agentId` 为 `0` 表示全部 Agent，其他值只对那个 Agent 生效。这些技能叠在 Agent 表单的共用技能之上，不替换共用名单。

```bash
mao role skills --id 2
```

## 命令：role assign-skills

| 参数 | 必填 | 类型 | 含义 | 后端字段 |
|------|------|------|------|----------|
| `--id` | 是 | 整数 | 角色 ID | 路径 |
| `--grants` | 是 | 逗号分隔 | `技能名` 或 `技能名@agentId`。省略 `--grants` 报错，不会清空；显式空字符串清空 | `grants` |

`PUT /roles/{id}/skills`，覆盖式保存。`@` 后面必须是非负整数，否则 CLI 不发请求。需要 `role:write`。

```bash
mao role assign-skills --id 2 --grants bigdata@12,git
mao role assign-skills --id 2 --grants ""
```

## 命令：permission list

无业务参数。`GET /permissions`

```bash
mao permission list
```

返回权限点：`id`、`name`、`code`、`description`。`GET /permissions` 需要 `role:read`。`GET /roles` 需要 `role:read` 或 `user:write`（用户表单要选角色）。新建、编辑、删除角色和保存权限集合需要 `role:write`。给用户绑角色仍是 `user:write`。

权限码按后台菜单成对出现（读进页面，写操作按钮和写接口）。当前目录：

| 分组 | 权限码 |
|------|--------|
| 能力 | `agent:read` / `agent:write`，`model:read` / `model:write`，`skill:read` / `skill:write`，`feishu-bot:read` / `feishu-bot:write`，`dingtalk-bot:read` / `dingtalk-bot:write`，`command:read` / `command:write`，`mcp:read` / `mcp:write`，`http_tool:read` / `http_tool:write` |
| 运行 | `session:read` / `session:write`，`scheduled-task:read` / `scheduled-task:write`，`llm-call:read`，`analytics:read`，`budget:read` / `budget:write` |
| 安全 | `user:read` / `user:write`，`role:read` / `role:write`，`audit:read`，`feedback:read` / `feedback:write`，`memory:read` / `memory:write`，`openapi:read` / `openapi:replay`，`signal:read`，`agent-report:read` / `agent-report:write`，`approval-rule:read` |
| 系统 | `settings:read` / `settings:write`，`container:manage` |
| 云端终端 | `terminal:use` |

`terminal:use`（0.0.97 起）授予云端终端使用权，等同于给出后端服务账号的 shell，默认只有 ADMIN 角色拥有，赋予他人前请确认信任边界。普通用户角色只有 `agent:read`、`model:read`。`mcp:read` / `mcp:write` 只覆盖管理端治理，用户自己的 `/mcp-servers/me` 仍只要求登录。`GET /mcp-servers/enabled` 同时接受 `mcp:read` 或 `agent:write`。

## 成功失败判断

- `code===0` 成功
- 赋权为覆盖式：传入的 ID 列表即最终权限集
