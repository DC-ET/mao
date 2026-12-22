### 后端

- **压缩事件下发实时锚点**：`compaction_marker` WS 帧与 `onCompactionPersisted` 回调新增边界消息的 `toolCallId`（TOOL 行取 `tool_call_id`，ASSISTANT 行取最后一个工具调用 id；取不到不带字段），执行中的会话不再等 REST 接管才能落压缩分隔线。

### 前端（桌面 / Web / 安卓）

- **执行中压缩分隔线实时落位**：执行中的气泡是本地占位、没有落库 id，且整次执行的步骤长在同一条气泡里——分隔线改按 `toolCallId` 画在拥有边界调用的工具组之后（MessageBubble 段内渲染），不再漂到最新内容后面；与 REST 接管后的 `boundaryMsgId` 气泡级挂点互斥，同一事件不重复渲染。
