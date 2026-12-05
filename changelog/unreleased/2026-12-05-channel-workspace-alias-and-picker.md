### 后端

- **`GET /v1/sessions/cloud-projects` 补充机器人通道工作区**：新建会话的「现有工作区」下拉此前只列 `{用户根}/projects/`，飞书 / 钉钉群聊与私聊工作区不在其中，选不到也回不到同名群目录。现在按工作区总览的同一可见性口径追加通道条目（私聊仅本人、群聊仅本人参与过），返回 `kind/channel/chatType/accountId` 与通道 projectKey，选中后新建会话落回该工作区。
- **通道工作区只带显式 workspace 建会话时补全 projectKey**：从总览「用于新任务」/ 分组「+」进入新建态只传 workspace，此前 `deriveProjectKey` 取路径尾段会得到 `private-7` / `oc_xxx`，私聊会话被归到群组、`/tasks` 私聊过滤失效。现在 `createSession` 命中通道目录且未显式传 key 时，按通道规则生成 `feishu-{botId}-private-{uid}` / `feishu-chat-{botId}-{chatId}` 等 projectKey。

### 前端（桌面 / Web / 安卓）

- **通道工作区在右侧边栏、输入区工作区芯片、新建会话配置栏统一显示任务面板里重命名后的名字**：此前这些位置按 `飞书群{botId}·{chatId 前缀}` / `飞书私聊` 推导展示，用户在左侧工作区分组重命名后不同步。现在统一读取分组别名（多端同步的同一事实源），无别名时才回落推导名；会话态私聊也会传入真实 Agent，确保 `FEISHU_PRIVATE:{agentId}` 命中。
- **新建会话「现有工作区」下拉列出飞书 / 钉钉通道工作区**：选中后同时提交通道 projectKey 与显式 workspace 路径，避免按 `projects/{key}` 解析失败；下拉名称同样优先显示分组别名。项目与通道同名时下拉值带来源前缀区分，切回空白 / Git 工作区会清掉通道 key，避免误建 `projects/{通道key}` 目录。
