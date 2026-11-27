# 容器管理（container）

## 模块职责

Docker 运行模式下的用户会话容器运维：在册容器清单、单用户容器重建、hosts 规则预览。CLI 不封装（管理后台「系统设置 → 平台与运维 → 容器管理」在用）；脚本化直接调 REST。

## 端点

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| GET | `/v1/admin/containers` | `container:manage` | 在册容器 ∪ Docker 残留，补用户 / Agent 展示名；支持关键词、状态、在册、忙碌筛选（与管理后台列表同口径） |
| POST | `/v1/users/:id/container/recycle` | `container:manage` | 单用户容器重建（**Docker 模式条件注册**，非 Docker 部署该路由不存在）；body 可含 `force` / `agentId` |
| GET | `/v1/system-settings/container-hosts/preview` | 登录 | hosts 规则预览（Docker 模式条件注册），返回即将写入容器的 hosts 内容 |

## 说明

- 容器管理页位于「系统设置 → 平台与运维 → 容器管理」，列表可按筛选结果跨页「重建全部」；详见 [admin.md](admin.md#容器管理rest)。
- 主机状态页的容器计数是**运行时快照**（`mao runtime host` 的 `containers`），与容器管理清单不是同一数据源。
- 非 Docker 部署（宿主直跑）下 `recycle` 与 `container-hosts/preview` 不注册，调用得 404。