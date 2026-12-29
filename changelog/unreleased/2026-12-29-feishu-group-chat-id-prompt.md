### 后端

- **飞书群聊会话的系统提示词补上群 chatId**：会话工作区位于飞书群聊目录（`workspace/feishu-chat/{accountId}/{chatId}`）时，系统提示词「工作环境」节新增一行「飞书群聊 chatId：`oc_xxx`」，Agent 不必再从工作目录路径里反推群 ID。
