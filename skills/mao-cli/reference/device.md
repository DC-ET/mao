# 本地设备模块（device）

## 模块职责

查询与维护**本人**在本平台登记的本地执行设备：设备清单（在线态、默认工作区、可远程创建标记）、重命名显示名、查看指定设备已有工作区与默认目录。

创建指向任意设备的 LOCAL 会话见 [session.md](session.md)；在线设备全站快照属于管理端 `mao runtime online-devices`，见 [runtime.md](runtime.md)。

## 明确不包含

- 不做设备删除命令（`DELETE /v1/users/me/devices/:deviceId` 仍直接调 REST；在线设备拒绝移除）
- 不修改设备登记 / 移除逻辑或管理后台在线设备页

## 命令选择

| 场景 | 命令 |
|------|------|
| 本人设备清单与在线端 | `device list` |
| 重命名设备显示名 | `device rename <deviceId> --name ...` |
| 查看设备本地工作区与默认目录 | `device workspaces <deviceId>` |

---

## 命令：mao device list

对应 `GET /v1/users/me/devices`。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `--current-device-id` | 否 | 字符串 | 发起请求的本机设备 ID，服务端据此计算返回中的 `current` 标记 → query `deviceId` |

### 返回结果

原样输出 `{ localDevices, onlineClients }`：`localDevices` 含本人登记设备（`deviceId`、`deviceName`、`platform`、`online`、`current`、`defaultWorkspace`、可远程创建标记等）；`onlineClients` 为当前在线的其他端快照。

### 示例

```bash
mao device list --json
mao device list --current-device-id 3f2a...
```

---

## 命令：mao device rename

对应 `PATCH /v1/users/me/devices/:deviceId`，body `{ deviceName }`。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `<deviceId>` | 是 | 位置参数 | 要重命名的设备 ID |
| `--name` | 是 | 字符串 | 新显示名（1～64 字，服务端 NFC 归一化校验，失败直接透传错误） |
| `--current-device-id` | 否 | 字符串 | 用于计算返回中的 `current` 标记 → query `deviceId` |

只改显示名；重命名后服务端会同步会话设备名快照、在线连接与待审批卡片，并向在线端广播 `device_status`。

### 示例

```bash
mao device rename 3f2a... --name '办公 Mac'
```

---

## 命令：mao device workspaces

对应 `GET /v1/users/me/devices/:deviceId/local-workspaces`。

### 参数说明

| 参数 | 必填 | 类型 | 含义 |
|------|------|------|------|
| `<deviceId>` | 是 | 位置参数 | 目标设备 ID |

### 返回结果

数组元素含 `workspace`、`name`、`sessionCount`、`isDefault`、`isGit`；没有历史会话时也会包含该设备默认目录（`name: "默认目录"`，`isDefault: true`）。按设备平台剔除了跨平台历史脏路径。

### 示例

```bash
mao device workspaces 3f2a... --json
```

---

## 多设备协同（在其他设备上新建会话并发任务）

Agent 可以代替用户，在其名下其他在线本地设备上新建会话、发送任务消息，让任务在那台设备本地执行；也可以在多台设备上各建一个会话并行执行同一任务的不同部分（例如分别构建 macOS / Windows / Linux 客户端）。

流程：

1. 查在线设备：`mao device list --json`，从 `localDevices` 中筛 `online: true` 且 `canCreateLocal: true` 的设备，记下 `deviceId`、`deviceName`、`platform`。离线或 `canCreateLocal: false`（未开桌面客户端 / 未运行 `mao-agent local --serve`）的设备不能作为目标，直接告知用户，不要自行改换别的设备硬试。
2. 选该设备的工作区：`mao device workspaces <deviceId> --json`，从返回里选已有目录，或 `isDefault: true` 的默认目录（`默认目录`）。远程新建只能选该设备已有目录或默认目录，不能指定任意路径。
3. 新建会话：`mao session create --agent-id <agentId> --execution-mode LOCAL --target-device-id <deviceId> --workspace <上一步选中的目录> --json`；`agentId` 可先用 `mao agent list` 查。未显式传 `--permission-level` 时默认 `PROXY`（替我审批）；`--source` 默认 `cli`，`--current-device-id` 在本机存在 `~/.mao/agent-cli/device.json` 时自动读取，无需手传。
4. 发任务：`mao session send --id <会话 ID> --content '<任务内容>' --wait --json` 轮询到终态并取 `lastMessage`；任务较长时可调大 `--timeout`（默认 600 秒，`0` 不限时），或不带 `--wait` 先异步受理，稍后用 `mao session get --id <会话 ID>` 查状态和结果。
5. `--wait` 退出码 `3` 表示会话停在需要人工处理的状态（待回答问题或待审批）：按输出里的 `waiting` / `pendingQuestions` 区分，如实告知用户需要到目标设备（或对应端）处理（提问也可用 `mao session answer` 代答），不要反复重试或另起会话来绕过。
6. 多台设备并行时，每台设备各建各的会话再分别 `send`，最后汇总结果；不要在同一台设备上对同一任务重复建多个会话，避免重复副作用（如各跑一次 `git pull`）。

会话创建、发送与等待的完整参数与退出码见 [session.md](session.md)。
