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
