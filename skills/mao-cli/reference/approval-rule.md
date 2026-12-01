# 工具审批规则（approval-rule）

## 模块职责

LOCAL 模式工具审批里「总是允许」规则（`approval_rule`）：按命令前缀 / 精确命令 / MCP 工具名放行后续同类调用。桌面端审批卡片的「总是允许」写入会话级规则，设置页可提升为用户级规则并管理启停/编辑/删除。

规则类型：`SHELL_PREFIX`（前缀，按词边界）、`SHELL_EXACT`（精确命令）、`MCP_TOOL`（`mcp__<server>__<tool>`）。

`approval-rule list --session-id` 支持 `current`（读平台注入的 `MAO_SESSION_ID`）。服务端归一化并拒绝 denylist（系统设置 `approval.rule.denyTokens`）；`ruleValue` 上限 512 字符。

## 端点

用户端（登录态，仅本人数据）：

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/v1/approval-rules` | 清单；`scope` 默认 `USER`（`USER`/`SESSION`），`ruleType` 白名单筛选，`includeSession=1&sessionId=x` 附带该会话的 SESSION 规则，`page` / `pageSize`（默认 20） |
| POST | `/v1/approval-rules` | 新建用户级规则，body `{ ruleType, ruleValue }`，返回归一化后的 `ruleValue` |
| PATCH | `/v1/approval-rules/:id` | 启停 / 编辑值，body `{ enabled?, ruleValue? }`（重过归一化与 denylist） |
| DELETE | `/v1/approval-rules/:id` | 删除 |
| POST | `/v1/approval-rules/:id/promote` | 会话级规则提升为用户级（复制语义，同值幂等去重） |

管理端（只读）：`GET /v1/admin/approval-rules`（`approval-rule:read`），筛选 `userId` / `type` / `enabled`，分页 `page` / `size`。

## 命令

| 场景 | 命令 |
|------|------|
| 本人规则清单 | `approval-rule list [--scope USER\|SESSION] [--rule-type] [--include-session] [--session-id] [--page] [--page-size]` |
| 新建 | `approval-rule create --rule-type SHELL_PREFIX\|SHELL_EXACT\|MCP_TOOL --rule-value <值>` |
| 启停 / 改值 | `approval-rule update --id [--enabled true\|false] [--rule-value]` |
| 删除 | `approval-rule delete --id` |
| 会话级提升 | `approval-rule promote --id` |
| 管理端清单 | `approval-rule admin-list [--user-id] [--type] [--enabled] [--page] [--size]` |

```bash
mao approval-rule list --rule-type SHELL_PREFIX
mao approval-rule create --rule-type SHELL_EXACT --rule-value 'npm test'
mao approval-rule create --rule-type SHELL_PREFIX --rule-value 'git status'
mao approval-rule promote --id 8
mao approval-rule admin-list --enabled true
```

## 成功失败判断

- 成功：`code===0`，新建 / 更新返回规则 VO（含归一化后的 `ruleValue`、`enabled`、`ruleType`、`scope` 等）
- 归一化后为空、命中 denylist、超 512 字符：参数错误
- 编辑/删除非本人规则：按不存在处理