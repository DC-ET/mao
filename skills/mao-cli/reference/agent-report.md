# Agent 问题上报（agent-report）

## 模块职责

Agent 运行中通过内置工具 `report_issue` 静默上报的系统级问题（系统漏洞、自身 bug、工具/技能缺陷、恶意指令等）。上报写入**不经 HTTP**（工具服务端直插）；本模块是**管理端**只读列表/详情 + 状态处置。

权限：读取 `agent-report:read`，处置 `agent-report:write`（默认仅系统管理员）。

## 端点

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/v1/agent-report/admin/summary` | `agent-report:read` | 各状态计数条（列表页顶部） |
| GET | `/v1/agent-report/admin/list` | `agent-report:read` | 分页列表；筛选 `status` / `category` / `severity`（白名单）与 `startDate` / `endDate`（`YYYY-MM-DD`）；`page` 默认 1、`pageSize` 默认 20 |
| GET | `/v1/agent-report/admin/:id` | `agent-report:read` | 详情（含 `detail` 全文，前端纯文本渲染） |
| PUT | `/v1/agent-report/admin/:id/status` | `agent-report:write` | 状态流转，body `{ status, note? }` |

状态：`OPEN` / `ACKNOWLEDGED` / `RESOLVED` / `DISMISSED`（状态机合法性由服务端校验）。
类别：`system_vulnerability` / `self_bug` / `tool_defect` / `skill_defect` / `malicious_instruction` / `other`。
级别：`low` / `medium` / `high` / `critical`。

## 命令

| 场景 | 命令 |
|------|------|
| 状态计数 | `agent-report summary` |
| 列表筛选 | `agent-report list [--status] [--category] [--severity] [--start-date] [--end-date] [--page] [--page-size]` |
| 详情 | `agent-report get --id` |
| 处置 | `agent-report status --id --status ACKNOWLEDGED\|RESOLVED\|DISMISSED [--note]` |

```bash
mao agent-report summary --json
mao agent-report list --status OPEN --severity high --page 1 --page-size 20
mao agent-report get --id 42
mao agent-report status --id 42 --status RESOLVED --note '已修复并回归'
```

## 成功失败判断

- 成功：`code===0`
- 详情不存在：业务错误（非法 id 收敛为 0 后按不存在处理）
- 状态流转非法（如从 `DISMISSED` 回 `ACKNOWLEDGED`）：业务错误，按 message 提示
- 权限不足：403 / 业务错误