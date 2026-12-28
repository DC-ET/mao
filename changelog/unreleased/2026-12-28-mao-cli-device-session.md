### 后端

- **新增 REST 异步发送消息与提问回答接口**：`POST /v1/sessions/:id/messages` 异步受理文本消息（排队/忙碌/预算/LOCAL 设备在线校验，拒绝时不向订阅端广播错误帧）；`GET /v1/sessions/:id` 返回 `pendingQuestions`；`GET /v1/sessions/:id/messages` 最新页把待答问题标注为 running（缺事务①行时补合成消息）；`POST /v1/sessions/:id/questions/:requestId/answer` 与 WebSocket 共用完成路径与广播副作用；`requestId` 对齐 `toolCallId`（非法字符/超长/碰撞回退 UUID）。

### 前端（桌面 / Web / 安卓）

- **待答问题刷新可恢复且不重复**：`function` 形态工具调用读取自身 `status`；历史消息忽略 `pending-ask-*` 伪消息，最新页 running 的 `ask_user_questions` 按 `requestId` 恢复提问面板并去重；等待态不再渲染常规工具卡与工具计数。

### 管理后台

- **会话详情待答问题去重**：修复 `function` 形态工具调用 `status` 解析，最新页改用共享待答叠加 helper，并从 in-flight 补丁排除 `ask_user_questions`。

### 终端 CLI（mao-cli）

- **新增 `mao device list / rename / workspaces`**：封装本人本地设备清单（含在线态）、重命名与设备工作区查询。
- **`mao session create` 默认值调整**：未显式传参时默认 `permissionLevel=PROXY`、`source=cli`，并自动探测 `~/.mao/agent-cli/device.json` 的 `currentDeviceId`（显式参数优先）。
- **新增 `mao session send / answer`**：异步发送文本消息、查询并回答待答问题，支持 `--wait` 轮询（退出码 0 完成 / 1 失败 / 3 待人工处理 / 124 超时）与仅文本消息（暂不暴露图片/本地技能）；`session get` 返回 `pendingQuestions`。

### 终端 CLI（mao-agent）

- **兼容会话待答展示**：消息 ID 类型放宽为 `number | string`，历史摘要跳过 `pending-ask-*` 伪消息、TOOL 行与空 ASSISTANT 行，并兼容字符串形态的 `toolCalls` 工具计数。
