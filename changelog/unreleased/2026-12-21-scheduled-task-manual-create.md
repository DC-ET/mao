### 后端

- **新增 `POST /v1/scheduled-tasks` 手动创建定时任务**：登录用户可为本人未归档主会话创建任务（`agentId` 由所选会话推导、创建即 `ACTIVE`，允许 LOCAL 会话但有设备在线提示），复用现有校验与调度逻辑；不要求 `scheduled-task:write`，未传可靠性字段走默认值。

### 前端（桌面 / Web / 安卓）

- **「设置 → 定时任务」新增「新建定时任务」入口**：新建对话框支持选择执行会话（可搜索本人活跃主会话，显示标题 + Agent 名，LOCAL 会话提示设备在线）、5 个常用频率预设（新建与编辑态都有）、创建成功提示下次触发并自动切到「启用中」。

### 终端 CLI（mao-cli）

- `mao scheduled-task create` 支持真实创建（`--session-id` 必填，支持正整数或 `current`）；新增 `mao scheduled-task preview` 预览 Cron 触发时间。
