### 后端

- **定时任务列表瘦身，新增 `get_scheduled_task` 详情工具**：`list_scheduled_tasks` 返回的任务条目不再携带 `prompt`（以及 `userId`/`deleted` 冗余字段），避免任务提示词随任务数线性挤占上下文；需要查看某个任务的完整内容时按 id 调用新内置工具 `get_scheduled_task`（仅本人任务，LOCAL 模式不下发）。工具描述已同步引导模型「列表不含 prompt，详情用 get」。

### 前端（桌面 / Web / 安卓）

- **`get_scheduled_task` 工具卡片展示**：桌面 / Web 内嵌视图支持新工具的中文名（查询定时任务详情）、`任务 #id` 参数预览与图标。

### 管理后台

- **`get_scheduled_task` 工具卡片展示**：会话详情轨迹支持新工具的中文名、参数预览与图标。
